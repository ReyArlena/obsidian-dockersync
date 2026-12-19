// Settings files that sync wrote and that the running app has not loaded.
//
// Obsidian loads some settings files again by itself when they change on
// disk: its options, appearance and hotkeys, themes and snippets, and the
// settings of plugins that ask to be told. With everything else the app
// goes on with what it has in memory until it is reloaded, and sooner or
// later writes that back over the new file. Sent to the server, that would
// undo on every device what another device changed.
//
// So those files are remembered here, until the app starts again. The
// person is asked to reload, and a file that changes meanwhile is not sent:
// the engine holds it for a decision.

import { EventRef, Events } from "obsidian";

import { categoryOf, CONFIG_PREFIX, settingsOwner } from "../app/config-files";
import { FileStat } from "../core/types";
import type DockerSyncPlugin from "../main";

const KEY = "dockersync-unloaded";
/** How long Obsidian may take to notice that a file was written. */
const NOTICE_WAIT = 2500;
/** Settings files Obsidian itself loads again when they change. */
const LOADED_AGAIN = new Set(["app.json", "appearance.json", "hotkeys.json", "types.json"]);

interface Written {
	mtime: number;
	size: number;
}

/** What tells whether a plugin loads its settings again. Not part of the public API, so any of it may be missing. */
interface PluginInternals {
	plugins?: { plugins?: Record<string, { onExternalSettingsChange?: unknown } | undefined> };
	internalPlugins?: { plugins?: Record<string, { enabled?: boolean; instance?: { onExternalSettingsChange?: unknown } } | undefined> };
}

/** Obsidian tells whoever listens about every path that changed on disk, hidden ones and folders too. Not in the typings. */
export type RawEvents = Events & { on(name: "raw", callback: (path: string) => void): EventRef };

export class Unloaded {
	private files = new Map<string, Written>();
	/** When Obsidian last noticed a change to a file in the settings folder, by the file's place on this device. */
	private noticed = new Map<string, number>();
	/** Whether Obsidian noticed the settings file this plugin wrote last. Null until that was seen once. */
	private notices: boolean | null = null;
	/** Files that were written and that Obsidian has not been seen to notice yet, by their place on this device. */
	private waiting = new Map<string, { path: string; timer: number }>();

	constructor(private readonly plugin: DockerSyncPlugin) {}

	/** Called once when the plugin is loaded. */
	start(): void {
		const { app } = this.plugin;
		// While Obsidian starts, everything is being loaded from disk.
		if (app.workspace.layoutReady) this.restore();
		else this.save();
		const config = `${app.vault.configDir}/`;
		this.plugin.registerEvent(
			(app.vault as unknown as RawEvents).on("raw", (local) => {
				if (typeof local !== "string" || !local.startsWith(config)) return;
				this.noticed.set(local, Date.now());
				const waiting = this.waiting.get(local);
				if (waiting) this.sawNotice(local, waiting.path);
			}),
		);
		this.plugin.register(() => {
			// What still waits stays guarded: whether it was loaded is not known.
			for (const { timer } of this.waiting.values()) window.clearTimeout(timer);
			this.waiting.clear();
		});
	}

	get size(): number {
		return this.files.size;
	}

	private restore(): void {
		const stored = this.plugin.app.loadLocalStorage(KEY) as unknown;
		if (!Array.isArray(stored)) return;
		for (const item of stored as unknown[]) {
			if (!Array.isArray(item)) continue;
			const [path, mtime, size] = item as unknown[];
			if (typeof path === "string" && typeof mtime === "number" && typeof size === "number") this.files.set(path, { mtime, size });
		}
	}

	private save(): void {
		this.plugin.app.saveLocalStorage(
			KEY,
			[...this.files].map(([path, written]) => [path, written.mtime, written.size]),
		);
	}

	/** Whether Obsidian, or the plugin the file belongs to, loads this settings file again when it changes. */
	private loadedAgain(relative: string): boolean {
		const internals = this.plugin.app as unknown as PluginInternals;
		const parts = relative.split("/");
		if (parts.length === 1) {
			if (LOADED_AGAIN.has(relative)) return true;
			// The settings of a core plugin.
			const core = internals.internalPlugins?.plugins?.[relative.replace(/\.json$/, "")];
			if (!core) return false;
			return core.enabled === false || typeof core.instance?.onExternalSettingsChange === "function";
		}
		if (parts[0] === "themes" || parts[0] === "snippets") return true;
		const owner = settingsOwner(relative);
		const running = internals.plugins?.plugins;
		if (owner === null || !running) return false;
		const instance = running[this.plugin.plugins.idOf(owner)];
		// A plugin that is not running loads the file when it starts.
		return !instance || typeof instance.onExternalSettingsChange === "function";
	}

	/** Whether the app has to be reloaded for a new version of this file to take effect. */
	needsReload(path: string): boolean {
		const category = categoryOf(path, this.plugin.manifest.id);
		if (category === null || category === "plugin-list") return false;
		return this.notices === false || !this.loadedAgain(path.slice(CONFIG_PREFIX.length));
	}

	/**
	 * A settings file was written by sync. Until Obsidian is seen to notice
	 * the file it counts as not loaded, also where Obsidian would load it by
	 * itself: not every system tells Obsidian about a file a plugin wrote.
	 */
	wrote(path: string, stat: FileStat): void {
		const category = categoryOf(path, this.plugin.manifest.id);
		// The lists of plugins are only shown: nothing has to be loaded for them.
		if (category === null || category === "plugin-list") return;
		const local = this.plugin.fs.local(path);
		this.stopWaiting(local);
		if (!this.loadedAgain(path.slice(CONFIG_PREFIX.length))) {
			this.add(path, stat);
			return;
		}
		// Obsidian may have noticed the file before this was called.
		if ((this.noticed.get(local) ?? 0) >= Date.now() - 1000) {
			this.sawNotice(local, path);
			return;
		}
		this.files.set(path, { mtime: stat.mtime, size: stat.size });
		this.save();
		const timer = window.setTimeout(() => {
			this.waiting.delete(local);
			if (this.notices !== false) this.plugin.log.detail("Obsidian does not notice the settings files sync writes, so it has to be reloaded for them");
			this.notices = false;
			this.plugin.askForReload();
		}, NOTICE_WAIT);
		this.waiting.set(local, { path, timer });
	}

	/** Obsidian noticed a file sync wrote, so it, or the plugin the file belongs to, loads it. */
	private sawNotice(local: string, path: string): void {
		this.stopWaiting(local);
		this.notices = true;
		if (this.files.delete(path)) this.save();
	}

	private stopWaiting(local: string): void {
		const waiting = this.waiting.get(local);
		if (!waiting) return;
		window.clearTimeout(waiting.timer);
		this.waiting.delete(local);
	}

	private add(path: string, stat: FileStat): void {
		this.files.set(path, { mtime: stat.mtime, size: stat.size });
		this.save();
		this.plugin.askForReload();
	}

	/** Whether a file that sync wrote, and that the app has not loaded, changed since. */
	async changedSince(path: string): Promise<boolean> {
		const written = this.files.get(path);
		if (!written) return false;
		const stat = await this.plugin.fs.stat(path);
		return stat !== null && (stat.mtime !== written.mtime || stat.size !== written.size);
	}

	/** The file is as the app has it again, for example because the person chose this device's version. */
	forget(path: string): void {
		this.stopWaiting(this.plugin.fs.local(path));
		if (this.files.delete(path)) this.save();
	}
}
