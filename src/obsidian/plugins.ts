// The community plugins of this device and of the vault's other devices.
//
// This device's plugins are read from the plugin folder. They go into a
// list file of this device's own, which syncs like a settings file, and the
// list files of the other devices say what those have. Plugins themselves
// are never synced: one that is missing here is installed from the
// community directory, by Obsidian's own installer.

import { Notice, Platform, requestUrl } from "obsidian";

import { CONFIG_PREFIX, LISTS_FOLDER } from "../app/config-files";
import { DeviceList, deviceOfList, ListedPlugin, listPath, PluginRow, pluginRows, readList, writeList } from "../app/plugin-list";
import { fromUtf8, utf8 } from "../crypto/bytes";
import type DockerSyncPlugin from "../main";

/** The list of the community directory, which is also where Obsidian reads it. */
const DIRECTORY_URL = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/HEAD/community-plugins.json";
const DIRECTORY_MAX_AGE = 10 * 60_000;
/** After a failure the directory is not asked for again sooner than this. */
const DIRECTORY_RETRY = 60_000;
const FOLDERS_KEY = "dockersync-plugin-folders";
/** How long Obsidian may take to save which plugins are switched on. */
const SAVE_DELAY = 4000;

/** What Obsidian uses to install and switch on a plugin. Not part of the public API, so any of it may be missing. */
interface PluginInternals {
	installPlugin?: (repo: string, version: string, manifest: { id: string; name: string; version: string }) => Promise<boolean>;
	enablePluginAndSave?: (id: string) => Promise<boolean>;
}

export type DirectoryState = "unknown" | "loading" | "loaded" | "failed";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function same(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((item) => b.has(item));
}

export class PluginLists {
	/** The community plugins of this device, without this plugin. */
	here: ListedPlugin[] = [];
	/** The lists of the other devices. */
	others: DeviceList[] = [];
	/** Goes up whenever something that is shown changed. */
	revision = 0;
	directoryState: DirectoryState = "unknown";

	/** Folders in the plugin folder that hold an installed plugin. */
	private folders = new Set<string>();
	/** Every folder in the plugin folder, to notice cheaply that something changed. */
	private listing = "";
	private looked = false;
	/** Plugin folders that went away: their settings files are forgotten at the next sync. */
	private gone: string[] = [];
	/** A plugin was installed: its settings may be on the server. */
	private arrived = false;
	private directory = new Map<string, string>();
	private directoryAt = 0;
	private directoryTried = 0;
	private directoryLoad: Promise<void> | null = null;
	private refreshing: Promise<void> | null = null;
	/** Ids of the plugins that are being installed. */
	readonly installing = new Set<string>();

	constructor(private readonly plugin: DockerSyncPlugin) {}

	private get dir(): string {
		return `${this.plugin.app.vault.configDir}/plugins`;
	}

	private get ownId(): string {
		return this.plugin.manifest.id;
	}

	private changed(): void {
		this.revision++;
		this.plugin.refreshViews();
	}

	/** Whether a plugin is installed in this folder of the plugin folder. */
	installedIn(folder: string): boolean {
		// Before the first look nothing is known. Nothing is left out because of that.
		return !this.looked || this.folders.has(folder);
	}

	/** Every plugin any device has, with where it is installed. */
	rows(): PluginRow[] {
		return pluginRows(this.here, this.others);
	}

	/** Whether a plugin is in the community directory. Null while that is not known. */
	listed(id: string): boolean | null {
		return this.directoryState === "loaded" ? this.directory.has(id) : null;
	}

	/** Looks at the plugin folder and the lists again. One look runs at a time. */
	refresh(): Promise<void> {
		this.refreshing ??= this.look().finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	private async look(): Promise<void> {
		const adapter = this.plugin.app.vault.adapter;
		const found: ListedPlugin[] = [];
		const folders = new Set<string>();
		let names: string[] = [];
		try {
			if (await adapter.exists(this.dir)) names = (await adapter.list(this.dir)).folders.map((path) => path.slice(path.lastIndexOf("/") + 1));
		} catch (error) {
			this.plugin.log.detail(`could not look through the plugin folder: ${describe(error)}`);
			return;
		}
		const enabled = await this.enabledIds();
		await Promise.all(
			names.map(async (folder) => {
				try {
					const manifest = JSON.parse(await adapter.read(`${this.dir}/${folder}/manifest.json`)) as Record<string, unknown>;
					if (typeof manifest.id !== "string" || typeof manifest.version !== "string") return;
					folders.add(folder);
					if (manifest.id === this.ownId) return;
					found.push({
						id: manifest.id,
						name: typeof manifest.name === "string" && manifest.name !== "" ? manifest.name : manifest.id,
						version: manifest.version,
						enabled: enabled.has(manifest.id),
						desktopOnly: manifest.isDesktopOnly === true,
					});
				} catch {
					// A folder without a plugin in it.
				}
			}),
		);

		// What was there when the plugin last ran, so that a plugin removed or
		// installed while it was not running is noticed too.
		const before = this.looked ? this.folders : this.storedFolders();
		if (before && !same(before, folders)) {
			for (const folder of before) if (!folders.has(folder)) this.gone.push(folder);
			if ([...folders].some((folder) => !before.has(folder))) this.arrived = true;
		}
		if (!before || !same(before, folders)) this.plugin.app.saveLocalStorage(FOLDERS_KEY, [...folders].sort());
		const moved = this.looked && !same(this.folders, folders);
		this.folders = folders;
		this.listing = [...names].sort().join("\n");
		this.looked = true;
		if (moved) {
			// Which settings files are synced follows from which plugins are installed.
			this.plugin.fs.rescanConfig();
			this.plugin.manager?.wake();
		}

		const text = (plugins: ListedPlugin[]): string => writeList({ device: 0, name: "", plugins });
		const differs = text(found) !== text(this.here);
		this.here = found;
		await this.writeOwn();
		const others = await this.loadOthers();
		if (differs || others) this.changed();
	}

	private storedFolders(): Set<string> | null {
		const stored = this.plugin.app.loadLocalStorage(FOLDERS_KEY) as unknown;
		return Array.isArray(stored) ? new Set(stored.filter((item): item is string => typeof item === "string")) : null;
	}

	/** The ids of the plugins that are switched on, from Obsidian's own list of them. */
	private async enabledIds(): Promise<Set<string>> {
		try {
			const list = JSON.parse(await this.plugin.app.vault.adapter.read(`${this.plugin.app.vault.configDir}/community-plugins.json`)) as unknown;
			return new Set(Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
		} catch {
			return new Set();
		}
	}

	private get ownPath(): string | null {
		const device = this.plugin.device.deviceId;
		return device === null ? null : listPath(this.ownId, device);
	}

	/** Writes this device's list, if it is shared and differs from what is there. */
	private async writeOwn(): Promise<void> {
		const { plugin } = this;
		const path = this.ownPath;
		const device = plugin.device.deviceId;
		if (!plugin.settings.syncPluginList || !plugin.configured || path === null || device === null) return;
		const text = writeList({ device, name: plugin.device.deviceName, plugins: this.here });
		try {
			if ((await plugin.fs.stat(path)) && fromUtf8(await plugin.fs.read(path)) === text) return;
			await plugin.fs.write(path, utf8(text));
			plugin.manager?.wake();
		} catch (error) {
			plugin.log.add(`could not write this device's list of plugins: ${describe(error)}`);
		}
	}

	/** Takes this device's list away, before it stops sharing it. */
	async removeOwn(): Promise<void> {
		const { plugin } = this;
		const path = this.ownPath;
		if (path === null) return;
		try {
			const local = plugin.fs.local(path);
			if (!(await plugin.app.vault.adapter.exists(local))) return;
			await plugin.app.vault.adapter.remove(local);
			plugin.fs.rescanConfig();
			// While the list is still synced, so that the other devices lose it too.
			await plugin.manager?.syncNow();
		} catch (error) {
			plugin.log.add(`could not remove this device's list of plugins: ${describe(error)}`);
		}
	}

	/** Reads the lists of the other devices. Returns whether they changed. */
	async loadOthers(): Promise<boolean> {
		const { plugin } = this;
		const adapter = plugin.app.vault.adapter;
		const folder = plugin.fs.local(`${CONFIG_PREFIX}plugins/${this.ownId}/${LISTS_FOLDER}`);
		const lists: DeviceList[] = [];
		if (plugin.settings.syncPluginList) {
			try {
				const files = (await adapter.exists(folder)) ? (await adapter.list(folder)).files : [];
				for (const file of files) {
					const device = deviceOfList(file.slice(file.lastIndexOf("/") + 1));
					if (device === null || device === plugin.device.deviceId) continue;
					const list = readList(await adapter.read(file));
					// The name of the file is what counts: it is what the server knows the device by.
					if (list) lists.push({ ...list, device });
				}
			} catch (error) {
				plugin.log.detail(`could not read the lists of plugins: ${describe(error)}`);
			}
		}
		lists.sort((a, b) => a.device - b.device);
		const before = JSON.stringify(this.others);
		this.others = lists;
		return JSON.stringify(lists) !== before;
	}

	/** After a sync brought lists from other devices. */
	async listsArrived(): Promise<void> {
		if (await this.loadOthers()) this.changed();
	}

	/**
	 * Removes the lists of devices that were signed out. Their plugins
	 * would be shown for ever otherwise. A device the server does not name
	 * is left alone: it may have signed in a moment ago.
	 */
	async dropSignedOut(devices: { id: number; revoked: boolean }[]): Promise<void> {
		const { plugin } = this;
		if (!plugin.settings.syncPluginList) return;
		const revoked = new Set(devices.filter((device) => device.revoked).map((device) => device.id));
		let removed = 0;
		for (const list of this.others) {
			if (!revoked.has(list.device)) continue;
			try {
				await plugin.app.vault.adapter.remove(plugin.fs.local(listPath(this.ownId, list.device)));
				removed++;
			} catch (error) {
				plugin.log.detail(`could not remove the list of a signed-out device: ${describe(error)}`);
			}
		}
		if (removed === 0) return;
		plugin.log.add(`removed the plugin lists of ${removed} signed-out ${removed === 1 ? "device" : "devices"}`);
		plugin.fs.rescanConfig();
		plugin.manager?.wake();
		await this.listsArrived();
	}

	/**
	 * Right before a sync. A plugin that was removed takes its settings file
	 * along, which must not be taken for a deletion, and a plugin that was
	 * installed may have settings on the server.
	 */
	async beforeSync(): Promise<void> {
		const { plugin } = this;
		const adapter = plugin.app.vault.adapter;
		try {
			const names = (await adapter.exists(this.dir)) ? (await adapter.list(this.dir)).folders.map((path) => path.slice(path.lastIndexOf("/") + 1)) : [];
			if (!this.looked || names.sort().join("\n") !== this.listing) await this.refresh();
		} catch {
			// Looked at again before the next sync.
		}
		const engine = plugin.manager?.engine;
		if (!engine) return;
		if (this.gone.length > 0) {
			const paths = new Set(this.gone.map((folder) => `${CONFIG_PREFIX}plugins/${folder}/data.json`));
			this.gone = [];
			await engine.forget((path) => paths.has(path));
		}
		if (this.arrived) {
			this.arrived = false;
			plugin.fs.rescanConfig();
			await engine.pullEverythingAgain();
		}
	}

	// Installing

	/** Loads the community directory, unless that was done a while ago. */
	loadDirectory(): Promise<void> {
		if (this.directoryState === "loaded" && Date.now() - this.directoryAt < DIRECTORY_MAX_AGE) return Promise.resolve();
		if (this.directoryState === "failed" && Date.now() - this.directoryTried < DIRECTORY_RETRY) return Promise.resolve();
		this.directoryLoad ??= this.fetchDirectory().finally(() => {
			this.directoryLoad = null;
		});
		return this.directoryLoad;
	}

	private async fetchDirectory(): Promise<void> {
		const before = this.directoryState;
		const first = before !== "loaded";
		if (first) this.directoryState = "loading";
		this.directoryTried = Date.now();
		try {
			const list = (await requestUrl({ url: DIRECTORY_URL })).json as unknown;
			if (!Array.isArray(list)) throw new Error("the list has an unknown form");
			const directory = new Map<string, string>();
			for (const item of list as unknown[]) {
				if (typeof item !== "object" || item === null) continue;
				const { id, repo } = item as { id?: unknown; repo?: unknown };
				if (typeof id === "string" && typeof repo === "string") directory.set(id, repo);
			}
			this.directory = directory;
			this.directoryAt = Date.now();
			this.directoryState = "loaded";
		} catch (error) {
			this.plugin.log.add(`could not load the community directory: ${describe(error)}`);
			this.directoryState = first ? "failed" : "loaded";
		}
		if (this.directoryState !== before) this.changed();
	}

	/** Whether this device can run the plugin at all. */
	usable(row: PluginRow): boolean {
		return !(row.desktopOnly && Platform.isMobile);
	}

	/** Opens the plugin's page in Obsidian's own browser of community plugins. */
	openPage(id: string): void {
		window.open(`obsidian://show-plugin?id=${encodeURIComponent(id)}`);
	}

	/**
	 * Installs a plugin that another device has, in the version that device
	 * has, and switches it on. With the settings of plugins synced, the
	 * plugin's settings are fetched before it starts. Where Obsidian's
	 * installer cannot be used, the plugin's page is opened instead.
	 */
	async install(row: PluginRow): Promise<void> {
		const { plugin } = this;
		if (this.installing.has(row.id)) return;
		this.installing.add(row.id);
		this.changed();
		try {
			await this.loadDirectory();
			const repo = this.directory.get(row.id);
			if (this.directoryState === "loaded" && repo === undefined) {
				new Notice(`${row.name} is not in the community directory. It has to be installed by hand.`, 10_000);
				return;
			}
			const internals = (plugin.app as unknown as { plugins?: PluginInternals }).plugins;
			if (repo === undefined || typeof internals?.installPlugin !== "function") {
				this.openPage(row.id);
				return;
			}
			// Obsidian tells the person how the installation goes.
			const installed = await internals.installPlugin(repo, row.newest, { id: row.id, name: row.name, version: row.newest });
			if (!installed) {
				this.openPage(row.id);
				return;
			}
			plugin.log.add(`installed ${row.name} ${row.newest} from the community directory`);
			await this.refresh();
			// Its settings first, so that it starts with them.
			if (plugin.settings.syncPluginSettings && !plugin.settings.paused) await plugin.manager?.syncNow();
			if (typeof internals.enablePluginAndSave === "function") await internals.enablePluginAndSave(row.id);
			else new Notice(`${row.name} is installed. Switch it on under Community plugins.`, 10_000);
			await this.refresh();
			// Obsidian writes down a moment later that the plugin is switched on.
			window.setTimeout(() => {
				if (plugin.manager) void this.refresh();
			}, SAVE_DELAY);
		} catch (error) {
			new Notice(`Could not install ${row.name}: ${describe(error)}`, 10_000);
		} finally {
			this.installing.delete(row.id);
			this.changed();
		}
	}
}
