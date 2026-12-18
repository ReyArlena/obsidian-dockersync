// The community plugins of this device and of the vault's other devices.
//
// This device's plugins are read from the plugin folder. They go into a
// list file of this device's own, which syncs like a settings file, and the
// list files of the other devices say what those have. Plugins themselves
// are never synced and never installed from here: a plugin another device
// has is installed by the person, in Obsidian's own browser of community
// plugins.
//
// A plugin that is installed makes up settings of its own. Where the
// settings of plugins are synced, those must not go to the server in place
// of the real ones. So every plugin folder that was seen here gets a small
// marker file. The marker goes away with the folder when the plugin is
// removed, so a folder without one is a plugin that was just installed, and
// it takes its settings from the server.

import { Platform } from "obsidian";

import { CONFIG_PREFIX, LISTS_FOLDER, settingsOwner } from "../app/config-files";
import { DeviceList, deviceOfList, ListedPlugin, listPath, PluginRow, pluginRows, readList, writeList } from "../app/plugin-list";
import { fromUtf8, utf8 } from "../crypto/bytes";
import type DockerSyncPlugin from "../main";

const FOLDERS_KEY = "dockersync-plugin-folders";
const MARKED_KEY = "dockersync-plugins-marked";
const MARKER = ".dockersync";
const MARKER_TEXT =
	"Docker Sync has seen this plugin on this device. A plugin folder without this file counts as newly installed: where the settings of plugins are synced, its settings are then taken from the server.\n";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function same(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((item) => b.has(item));
}

function settingsPath(folder: string): string {
	return `${CONFIG_PREFIX}plugins/${folder}/data.json`;
}

export class PluginLists {
	/** The community plugins of this device, without this plugin. */
	here: ListedPlugin[] = [];
	/** The lists of the other devices. */
	others: DeviceList[] = [];
	/** Goes up whenever something that is shown changed. */
	revision = 0;

	/** Folders in the plugin folder that hold an installed plugin, with the plugin's id. */
	private folders = new Map<string, string>();
	/** What the plugin folder looked like at the last look, to notice cheaply that something changed. */
	private seen = "";
	private looked = false;
	/** Plugin folders that went away: their settings files are forgotten at the next sync. */
	private gone: string[] = [];
	/** A plugin folder appeared: its settings may be on the server. */
	private arrived = false;
	/** Folders of plugins that were just installed and have not taken their settings from the server yet. */
	private fresh = new Set<string>();
	/** The fresh folders the sync that is running takes the server's settings for. */
	private settling = new Set<string>();
	/** Folders that took their settings from the server since the plugin was loaded. */
	private settled = new Set<string>();
	private refreshing: Promise<void> | null = null;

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

	/** The id of the plugin in a folder of the plugin folder, which is usually the folder's name. */
	idOf(folder: string): string {
		return this.folders.get(folder) ?? folder;
	}

	/** Every plugin any device has, with where it is installed. */
	rows(): PluginRow[] {
		return pluginRows(this.here, this.others);
	}

	/** Whether this device can run the plugin at all. */
	usable(row: PluginRow): boolean {
		return !(row.desktopOnly && Platform.isMobile);
	}

	/**
	 * Opens the plugin's page in Obsidian's own browser of community plugins,
	 * where it can be installed. An obsidian:// link is handed to the system,
	 * which gives it back to Obsidian: the vault is named, since without it
	 * the page opens in whichever vault window was used last.
	 */
	openPage(id: string): void {
		const vault = encodeURIComponent(this.plugin.app.vault.getName());
		window.open(`obsidian://show-plugin?vault=${vault}&id=${encodeURIComponent(id)}`);
	}

	/** The folders in the plugin folder, and a text that changes when plugins come, go or are switched. */
	private async glance(): Promise<{ names: string[]; key: string }> {
		const adapter = this.plugin.app.vault.adapter;
		const names = (await adapter.exists(this.dir)) ? (await adapter.list(this.dir)).folders.map((path) => path.slice(path.lastIndexOf("/") + 1)).sort() : [];
		// Obsidian writes down here which plugins are switched on.
		const switched = await adapter.stat(`${this.plugin.app.vault.configDir}/community-plugins.json`);
		return { names, key: `${names.join("\n")}\n${switched?.mtime ?? 0}` };
	}

	/** Looks whether plugins came, went or were switched, which costs little, and only then at all of it. */
	async check(): Promise<void> {
		try {
			if (!this.looked || (await this.glance()).key !== this.seen) await this.refresh();
		} catch {
			// Looked at again next time.
		}
	}

	/** Looks at the plugin folder and the lists again. One look runs at a time. */
	refresh(): Promise<void> {
		this.refreshing ??= this.look().finally(() => {
			this.refreshing = null;
		});
		return this.refreshing;
	}

	private async look(): Promise<void> {
		const { plugin } = this;
		const adapter = plugin.app.vault.adapter;
		const found: ListedPlugin[] = [];
		const folders = new Map<string, string>();
		const unmarked: string[] = [];
		let glance: { names: string[]; key: string };
		try {
			glance = await this.glance();
		} catch (error) {
			plugin.log.detail(`could not look through the plugin folder: ${describe(error)}`);
			return;
		}
		const enabled = await this.enabledIds();
		await Promise.all(
			glance.names.map(async (folder) => {
				try {
					const manifest = JSON.parse(await adapter.read(`${this.dir}/${folder}/manifest.json`)) as Record<string, unknown>;
					if (typeof manifest.id !== "string" || typeof manifest.version !== "string") return;
					folders.set(folder, manifest.id);
					if (manifest.id === this.ownId) return;
					found.push({
						id: manifest.id,
						name: typeof manifest.name === "string" && manifest.name !== "" ? manifest.name : manifest.id,
						version: manifest.version,
						enabled: enabled.has(manifest.id),
						desktopOnly: manifest.isDesktopOnly === true,
					});
					if (!(await adapter.exists(`${this.dir}/${folder}/${MARKER}`)) && (await this.markable(folder))) unmarked.push(folder);
				} catch {
					// A folder without a plugin in it.
				}
			}),
		);

		// What was there when the plugin last ran, so that a plugin removed or
		// installed while it was not running is noticed too.
		const names = new Set(folders.keys());
		const before = this.looked ? new Set(this.folders.keys()) : this.storedFolders();
		if (before && !same(before, names)) {
			for (const folder of before) {
				if (names.has(folder)) continue;
				this.gone.push(folder);
				// Installed again later, it is a new plugin once more.
				this.settled.delete(folder);
			}
			if ([...names].some((folder) => !before.has(folder))) this.arrived = true;
		}
		if (!before || !same(before, names)) plugin.app.saveLocalStorage(FOLDERS_KEY, [...names].sort());
		const moved = this.looked && !same(new Set(this.folders.keys()), names);
		this.folders = folders;
		this.seen = glance.key;
		this.looked = true;
		await this.sortUnmarked(unmarked);
		if (moved) {
			// Which settings files are synced follows from which plugins are installed.
			plugin.fs.rescanConfig();
			plugin.manager?.wake();
		}

		const text = (plugins: ListedPlugin[]): string => writeList({ device: 0, name: "", plugins });
		const differs = text(found) !== text(this.here);
		this.here = found;
		await this.writeOwn();
		const others = await this.loadOthers();
		if (differs || others) this.changed();
	}

	/**
	 * Whether a marker may be put into a plugin's folder. Not into a folder
	 * that is someone's working copy: one that is a link, or kept in Git.
	 * Such a plugin never counts as newly installed.
	 */
	private async markable(folder: string): Promise<boolean> {
		const path = `${this.dir}/${folder}`;
		if (await this.plugin.symlinks.probe(path, "folder")) return false;
		return !(await this.plugin.app.vault.adapter.exists(`${path}/.git`));
	}

	/**
	 * Folders without a marker are plugins that were just installed, if the
	 * settings of plugins are synced: those wait for their settings from the
	 * server. Otherwise the folders are marked as seen right away, so that
	 * what is in them counts as the person's own when syncing is switched on.
	 */
	private async sortUnmarked(unmarked: string[]): Promise<void> {
		const { plugin } = this;
		// On the first run every plugin that is there is one the person already uses.
		const first = plugin.app.loadLocalStorage(MARKED_KEY) !== true;
		const wait = plugin.settings.syncPluginSettings && plugin.configured && !first;
		const fresh = new Set<string>();
		for (const folder of unmarked) {
			// One that took its settings already is not new a second time, also where its marker could not be written.
			if (wait && !this.settled.has(folder)) fresh.add(folder);
			else await this.mark(folder);
		}
		for (const folder of fresh) if (!this.fresh.has(folder)) plugin.log.add(`${this.idOf(folder)} was installed: its settings are taken from the server if it has them`);
		this.fresh = fresh;
		if (first) plugin.app.saveLocalStorage(MARKED_KEY, true);
	}

	private async mark(folder: string): Promise<void> {
		try {
			await this.plugin.app.vault.adapter.write(`${this.dir}/${folder}/${MARKER}`, MARKER_TEXT);
		} catch (error) {
			this.plugin.log.detail(`could not mark the folder of ${folder}: ${describe(error)}`);
		}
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

	/** Writes this device's list, if it differs from what is there. */
	private async writeOwn(): Promise<void> {
		const { plugin } = this;
		const device = plugin.device.deviceId;
		if (!plugin.configured || device === null) return;
		const path = listPath(this.ownId, device);
		const text = writeList({ device, name: plugin.device.deviceName, plugins: this.here });
		try {
			if ((await plugin.fs.stat(path)) && fromUtf8(await plugin.fs.read(path)) === text) return;
			await plugin.fs.write(path, utf8(text));
			plugin.manager?.wake();
		} catch (error) {
			plugin.log.add(`could not write this device's list of plugins: ${describe(error)}`);
		}
	}

	/** Reads the lists of the other devices. Returns whether they changed. */
	async loadOthers(): Promise<boolean> {
		const { plugin } = this;
		const adapter = plugin.app.vault.adapter;
		const folder = plugin.fs.local(`${CONFIG_PREFIX}plugins/${this.ownId}/${LISTS_FOLDER}`);
		const lists: DeviceList[] = [];
		if (plugin.configured) {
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

	// Settings of plugins that come and go

	/**
	 * Right before a sync. A plugin that was removed takes its settings file
	 * along, which must not be taken for a deletion. A plugin that was
	 * installed may have settings on the server, and what it made up itself
	 * meanwhile gives way to them.
	 */
	async beforeSync(): Promise<void> {
		const { plugin } = this;
		await this.check();
		const engine = plugin.manager?.engine;
		this.settling = new Set();
		if (!engine) return;
		let pull = this.arrived;
		this.arrived = false;
		const forget = new Set(this.gone.map(settingsPath));
		this.gone = [];
		if (plugin.settings.syncPluginSettings && this.fresh.size > 0) {
			this.settling = new Set(this.fresh);
			// Whatever was known about the settings of an earlier installation is out of date.
			for (const folder of this.settling) forget.add(settingsPath(folder));
			pull = true;
		}
		if (forget.size > 0) await engine.forget((path) => forget.has(path));
		if (pull) {
			plugin.fs.rescanConfig();
			await engine.pullEverythingAgain();
		}
	}

	/** Whether the server's version of a file is taken without asking: the settings of a plugin that was just installed. */
	takesTheirs(path: string): boolean {
		const owner = path.startsWith(CONFIG_PREFIX) ? settingsOwner(path.slice(CONFIG_PREFIX.length)) : null;
		return owner !== null && this.settling.has(owner);
	}

	/** After a sync that reached the server: the plugins that were just installed have what the server had for them. */
	async afterSync(): Promise<void> {
		const done = this.settling;
		this.settling = new Set();
		for (const folder of done) {
			this.settled.add(folder);
			this.fresh.delete(folder);
			await this.mark(folder);
		}
	}

	/** Whether a settings file belongs to a plugin that took its settings from the server a while ago. */
	justInstalled(path: string): boolean {
		const owner = path.startsWith(CONFIG_PREFIX) ? settingsOwner(path.slice(CONFIG_PREFIX.length)) : null;
		return owner !== null && this.settled.has(owner);
	}
}
