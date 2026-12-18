// Keeps track of which notes are shared, publishes their pages, and keeps
// the link in each note's properties right.
//
// The list on the server is what counts. Everything here follows it: a note
// is shared when the server says so, whatever its properties say.

import { Notice, TFile } from "obsidian";

import { Entry } from "../core/types";
import type DockerSyncPlugin from "../main";
import { ApiError, ShareInfo, VaultRemote } from "../transport/client";
import { renderNote } from "./render";

/** Wait this long after the sync that sent a note before publishing it, so a burst of typing is one page. */
const PUBLISH_DELAY = 4000;
/** Another device may be about to publish. Give it this long before doing it from here. */
const CATCH_UP_DELAY = 45_000;
const LIST_MAX_AGE = 5000;
const PROPERTY_DELAY = 1500;
const USES_KEY = "dockersync-share-uses";

export type ShareState = "published" | "out of date" | "not published yet" | "note not on this device";

export interface ShareRow {
	info: ShareInfo;
	/** Where the note is on this device, if it is. */
	path: string | null;
	state: ShareState;
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class ShareManager {
	/** Shares by the id of their note. */
	private shares = new Map<string, ShareInfo>();
	private loaded = false;
	private loadedAt = 0;
	private refreshing: Promise<void> | null = null;
	/** Ids of notes whose page is to be made again, and why it is this device that does it. */
	private due = new Map<string, "edited here" | "behind">();
	private timer: number | null = null;
	private catchUp: number | null = null;
	private working = false;
	private propertyTimers = new Map<string, number>();
	/** For every share, the other files its page shows. Kept between sessions. */
	private uses: Record<string, string[]> = {};
	private listeners = new Set<() => void>();

	constructor(private readonly plugin: DockerSyncPlugin) {
		const stored = plugin.app.loadLocalStorage(USES_KEY) as unknown;
		if (stored && typeof stored === "object") this.uses = stored as Record<string, string[]>;
	}

	/** Whether the server publishes shared notes at all. */
	get available(): boolean {
		return this.base !== null;
	}

	/** Public address of shared notes. */
	get base(): string | null {
		return this.plugin.account?.share_url ?? null;
	}

	private get remote(): VaultRemote | null {
		const { client, settings, manager } = this.plugin;
		return client && manager ? client.vault(settings.vaultId) : null;
	}

	private entryOf(file: TFile): Entry | undefined {
		return this.plugin.manager?.engine.entryAt(file.path);
	}

	/** Where each synced file is on this device, by id. */
	private paths(): Map<string, string> {
		const paths = new Map<string, string>();
		for (const entry of this.plugin.manager?.engine.allEntries() ?? []) paths.set(entry.id, entry.at ?? entry.path);
		return paths;
	}

	watch(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private changed(): void {
		for (const listener of this.listeners) listener();
	}

	/** Forgets everything, when sync stops. */
	reset(): void {
		this.shares.clear();
		this.loaded = false;
		this.due.clear();
		if (this.timer !== null) window.clearTimeout(this.timer);
		if (this.catchUp !== null) window.clearTimeout(this.catchUp);
		for (const timer of this.propertyTimers.values()) window.clearTimeout(timer);
		this.propertyTimers.clear();
		this.timer = null;
		this.catchUp = null;
		this.changed();
	}

	/** Fetches the list of shares, then puts right whatever no longer matches it. */
	refresh(): Promise<void> {
		this.refreshing ??= this.load().finally(() => (this.refreshing = null));
		return this.refreshing;
	}

	private async load(): Promise<void> {
		const remote = this.remote;
		if (!remote || !this.available) return;
		try {
			const list = await remote.shares();
			this.shares = new Map(list.map((info) => [info.file, info]));
			this.loaded = true;
			this.loadedAt = Date.now();
		} catch (error) {
			this.plugin.log.add(`could not load the shared notes: ${describe(error)}`);
			return;
		}
		for (const id of Object.keys(this.uses)) if (!this.shares.has(id)) delete this.uses[id];
		this.changed();
		this.checkProperties();
		this.findBehind();
	}

	shareOf(file: TFile): ShareInfo | null {
		const entry = this.entryOf(file);
		return (entry && this.shares.get(entry.id)) ?? null;
	}

	rows(): ShareRow[] {
		const paths = this.paths();
		const engine = this.plugin.manager?.engine;
		return [...this.shares.values()].map((info) => {
			const path = paths.get(info.file) ?? null;
			const entry = path === null ? undefined : engine?.entryAt(path);
			let state: ShareState = "published";
			if (path === null || !entry) state = "note not on this device";
			else if (info.version === 0) state = "not published yet";
			else if (entry.version > info.version) state = "out of date";
			return { info, path, state };
		});
	}

	/** Shares a note and publishes its page. Returns the public address. */
	async share(file: TFile): Promise<string> {
		const { plugin } = this;
		const remote = this.remote;
		if (!remote || !plugin.keys || !plugin.manager) throw new Error("Sync is not running.");
		if (!this.available) throw new Error("Sharing is not set up on this server.");
		if (file.extension !== "md") throw new Error("Only notes can be shared.");

		let entry = this.entryOf(file);
		if (!entry || entry.version === 0 || entry.at !== undefined) {
			// The server has to know the note before it can be shared.
			await plugin.manager.syncNow();
			entry = this.entryOf(file);
		}
		if (!entry || entry.version === 0) throw new Error("This note is not synced, so it cannot be shared. Check the exclude list.");

		const info = await remote.createShare(entry.id, await plugin.keys.linkToken(entry.id));
		this.shares.set(entry.id, info);
		this.changed();
		await this.publish(file);
		this.queueProperty(file, 0);
		return info.url;
	}

	async unshare(file: TFile): Promise<void> {
		const remote = this.remote;
		const entry = this.entryOf(file);
		if (!remote || !entry) throw new Error("Sync is not running.");
		await this.unshareById(entry.id);
		this.queueProperty(file, 0);
	}

	/** Stops sharing by the id of the note, for notes that are not on this device. */
	async unshareById(fileId: string): Promise<void> {
		const remote = this.remote;
		if (!remote) throw new Error("Sync is not running.");
		try {
			await remote.deleteShare(fileId);
		} catch (error) {
			// Unshared from another device in the meantime: the wanted result.
			if (!(error instanceof ApiError && error.status === 404)) throw error;
		}
		this.shares.delete(fileId);
		delete this.uses[fileId];
		this.saveUses();
		this.changed();
	}

	/** Makes the page of a shared note again and uploads it, unless it is the page that is there. */
	async publish(file: TFile): Promise<void> {
		const { plugin } = this;
		const remote = this.remote;
		const entry = this.entryOf(file);
		if (!remote || !plugin.keys || !entry) return;
		const info = this.shares.get(entry.id);
		if (!info) return;
		const keys = plugin.keys;

		const page = await renderNote(plugin.app, file, {
			shareId: info.id,
			maxAssetBytes: plugin.account?.max_file_bytes ?? 100 * 1024 * 1024,
			linkFor: async (target) => {
				const other = this.entryOf(target);
				return other ? keys.linkToken(other.id) : null;
			},
		});
		this.uses[entry.id] = page.uses;
		this.saveUses();
		for (const line of page.leftOut) plugin.log.add(`shared page of ${file.path}: left out ${line}`);
		if (info.version === entry.version && info.digest === page.digest) return;

		try {
			const there = new Set((await remote.share(entry.id)).assets ?? []);
			for (const [name, data] of page.assets) {
				if (!there.has(name)) await remote.uploadShareAsset(entry.id, name, data);
			}
			const published = await remote.publishShare(entry.id, {
				version: entry.version,
				title: page.title,
				html: page.html,
				assets: [...page.assets.keys()],
				digest: page.digest,
			});
			this.shares.set(entry.id, published);
			plugin.log.add(`published ${file.path}`);
		} catch (error) {
			if (error instanceof ApiError && (error.status === 409 || error.status === 404)) {
				// Another device published something newer, or the note was unshared.
				await this.refresh();
				return;
			}
			throw error;
		}
		this.changed();
	}

	// Keeping pages up to date

	/** After a sync: the notes this device just sent may have pages to make again. */
	afterSync(sent: string[]): void {
		if (!this.loaded || sent.length === 0) return;
		const paths = this.paths();
		const here = new Set(sent);
		for (const [id, info] of this.shares) {
			const path = paths.get(info.file);
			if (path === undefined) continue;
			if (here.has(path) || this.uses[id]?.some((used) => here.has(used))) this.due.set(id, "edited here");
		}
		this.schedule(PUBLISH_DELAY);
	}

	/**
	 * Pages that are older than their note and that no device has made again:
	 * the note was edited while Obsidian was closed, or by a device that went
	 * away before publishing.
	 */
	private findBehind(): void {
		const engine = this.plugin.manager?.engine;
		if (!engine) return;
		const paths = this.paths();
		let found = false;
		for (const [id, info] of this.shares) {
			const path = paths.get(id);
			const entry = path === undefined ? undefined : engine.entryAt(path);
			if (!entry || entry.version <= info.version || this.due.has(id)) continue;
			this.due.set(id, "behind");
			found = true;
		}
		if (found && this.catchUp === null) {
			// Not at the same moment on every device that notices.
			const delay = CATCH_UP_DELAY + Math.random() * CATCH_UP_DELAY;
			this.catchUp = window.setTimeout(() => {
				this.catchUp = null;
				void this.refresh().then(() => this.schedule(0, true));
			}, delay);
		}
	}

	private schedule(delay: number, withBehind = false): void {
		if (this.timer !== null) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			this.timer = null;
			void this.work(withBehind);
		}, delay);
	}

	private async work(withBehind: boolean): Promise<void> {
		const { plugin } = this;
		if (this.working || !plugin.manager) return;
		// Not in the middle of a sync, and not while there is typing still to send.
		const status = plugin.manager.status;
		if (status.state !== "idle" || status.waiting > 0) {
			if (status.state === "idle" || status.state === "syncing") this.schedule(PUBLISH_DELAY, withBehind);
			return;
		}
		this.working = true;
		try {
			const paths = this.paths();
			for (const [id, why] of [...this.due]) {
				if (why === "behind" && !withBehind) continue;
				this.due.delete(id);
				const path = paths.get(id);
				const file = path === undefined ? null : plugin.app.vault.getFileByPath(path);
				if (!file || !this.shares.has(id)) continue;
				try {
					await this.publish(file);
				} catch (error) {
					plugin.log.add(`could not publish ${file.path}: ${describe(error)}`);
				}
			}
		} finally {
			this.working = false;
		}
	}

	private saveUses(): void {
		this.plugin.app.saveLocalStorage(USES_KEY, this.uses);
	}

	// The link in the note's properties

	private get property(): string {
		return this.plugin.settings.shareProperty.trim();
	}

	/** Looks at a note's property a little later, when it has stopped changing. */
	queueProperty(file: TFile, delay = PROPERTY_DELAY): void {
		if (file.extension !== "md" || this.property === "" || !this.available) return;
		const path = file.path;
		const waiting = this.propertyTimers.get(path);
		if (waiting !== undefined) window.clearTimeout(waiting);
		this.propertyTimers.set(
			path,
			window.setTimeout(() => {
				this.propertyTimers.delete(path);
				const now = this.plugin.app.vault.getFileByPath(path);
				if (now) void this.fixProperty(now).catch((error) => this.plugin.log.add(`could not update the share link in ${path}: ${describe(error)}`));
			}, delay),
		);
	}

	/**
	 * The property got another name in the settings. This server's links
	 * leave the property that had them, and are written to the new one.
	 */
	async propertyRenamed(before: string): Promise<void> {
		const { app } = this.plugin;
		const name = this.property;
		const base = this.base;
		before = before.trim();
		if (before !== "" && before !== name && base !== null) {
			for (const file of app.vault.getMarkdownFiles()) {
				const value: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[before];
				if (typeof value !== "string" || !value.startsWith(`${base}/`)) continue;
				const url = this.loaded ? this.shareOf(file)?.url : undefined;
				try {
					await app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
						delete frontmatter[before];
						if (name !== "" && url !== undefined) frontmatter[name] = url;
					});
				} catch (error) {
					this.plugin.log.add(`could not move the share link in ${file.path}: ${describe(error)}`);
				}
			}
		}
		this.checkProperties();
	}

	private checkProperties(): void {
		if (this.property === "" || !this.loaded) return;
		const { app } = this.plugin;
		const base = this.base;
		for (const file of app.vault.getMarkdownFiles()) {
			const value: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[this.property];
			const mine = typeof value === "string" && base !== null && value.startsWith(`${base}/`);
			if (mine || this.shareOf(file)) this.queueProperty(file);
		}
	}

	/**
	 * Makes the property say what the server says: the link if the note is
	 * shared, nothing if it is not. A value that is not one of this server's
	 * links is somebody's own and is left alone unless the note is shared.
	 */
	private async fixProperty(file: TFile): Promise<void> {
		const { app } = this.plugin;
		const name = this.property;
		const base = this.base;
		if (name === "" || base === null || !this.loaded || !this.plugin.manager) return;

		const current: unknown = app.metadataCache.getFileCache(file)?.frontmatter?.[name];
		let info = this.shareOf(file);
		if (info) {
			if (current === info.url) return;
		} else {
			const mine = typeof current === "string" && current.startsWith(`${base}/`);
			if (!mine) return;
			// It may have been shared a moment ago on another device.
			if (Date.now() - this.loadedAt > LIST_MAX_AGE) await this.refresh();
			info = this.shareOf(file);
			if (info && current === info.url) return;
		}
		const url = info?.url;
		await app.fileManager.processFrontMatter(file, (frontmatter: Record<string, unknown>) => {
			if (url === undefined) delete frontmatter[name];
			else frontmatter[name] = url;
		});
	}

	/** Copies the link of a shared note. */
	async copyLink(url: string): Promise<void> {
		await navigator.clipboard.writeText(url);
		new Notice("Link copied.");
	}
}
