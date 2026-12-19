// The vault's files as the sync engine sees them. Notes go through the Vault
// API, so Obsidian's own picture of the vault stays right. Files Obsidian
// does not show (names that start with a dot) go through the adapter.

import { App, TAbstractFile, TFolder } from "obsidian";

import { anyConfig, ConfigChoice, configCategory, configFolders, CONFIG_PREFIX } from "../app/config-files";
import { Bytes, toBytes } from "../crypto/bytes";
import { FileStat, VaultFs } from "../core/types";

/** What the plugin did to a path itself, so the event that follows is not taken for the user's work. */
interface OwnMark {
	time: number;
	/** Modified time the file got from the plugin's write. */
	mtime?: number;
	removed?: boolean;
	renamed?: boolean;
}

const MARK_LIFETIME = 60_000;
/** The settings folder fires no events, so it is looked through again when this old. */
const CONFIG_SCAN_EVERY = 60_000;
const CONFIG_DEPTH = 6;

/** What the settings folder is synced with, if at all. */
export interface ConfigSource {
	/** The categories this device syncs. */
	choice(): ConfigChoice;
	ownPluginId: string;
	/** Finds out whether a path on this device is, or lies in, a symbolic link. Those are not synced. */
	skipLink(path: string, kind: "folder" | "file"): Promise<boolean>;
	/** Told about every settings file that is written here, by its synced path. */
	wrote?(path: string, stat: FileStat): void;
}

function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash === -1 ? "" : path.slice(0, slash);
}

function isHidden(path: string): boolean {
	return path.split("/").some((part) => part.startsWith("."));
}

function buffer(data: Bytes): ArrayBuffer {
	return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}

export class ObsidianFs implements VaultFs {
	private own = new Map<string, OwnMark>();
	private configFiles: FileStat[] = [];
	private configScanned = 0;

	constructor(
		private readonly app: App,
		private readonly config: ConfigSource | null = null,
	) {}

	/** Where a synced path is on this device. Only the settings folder differs. */
	local(path: string): string {
		return path.startsWith(CONFIG_PREFIX) ? `${this.app.vault.configDir}/${path.slice(CONFIG_PREFIX.length)}` : path;
	}

	/** Makes the next sync look through the settings folder again. */
	rescanConfig(): void {
		this.configScanned = 0;
	}

	/** Whether a create or modify event reports the plugin's own write. */
	wroteIt(path: string, mtime: number): boolean {
		return this.own.get(path)?.mtime === mtime;
	}

	/** Whether a delete event reports the plugin's own removal. */
	removedIt(path: string): boolean {
		const mark = this.own.get(path);
		if (!mark?.removed) return false;
		this.own.delete(path);
		return true;
	}

	/** Whether a rename event reports the plugin's own rename. */
	renamedIt(to: string): boolean {
		const mark = this.own.get(to);
		if (!mark?.renamed) return false;
		this.own.delete(to);
		return true;
	}

	private mark(path: string, mark: Omit<OwnMark, "time">): void {
		const now = Date.now();
		this.own.set(path, { ...mark, time: now });
		if (this.own.size > 5000) {
			for (const [key, value] of this.own) if (now - value.time > MARK_LIFETIME) this.own.delete(key);
		}
	}

	async list(): Promise<FileStat[]> {
		const files = this.app.vault.getFiles().map((file) => ({ path: file.path, mtime: file.stat.mtime, size: file.stat.size }));
		const config = this.config;
		if (!config || !anyConfig(config.choice())) return files;
		if (Date.now() - this.configScanned > CONFIG_SCAN_EVERY) {
			this.configFiles = await this.scanConfig(config);
			this.configScanned = Date.now();
		}
		return files.concat(this.configFiles);
	}

	/**
	 * Looks through the settings folder now and says whether anything in it
	 * differs from the last look. The folder fires no events, so this is how
	 * a changed setting is noticed.
	 */
	async configChanged(): Promise<boolean> {
		const config = this.config;
		if (!config || !anyConfig(config.choice())) return false;
		const key = (files: FileStat[]): string =>
			files
				.map((file) => `${file.path}\n${file.mtime}\n${file.size}`)
				.sort()
				.join("\n");
		const before = key(this.configFiles);
		const found = await this.scanConfig(config);
		this.configFiles = found;
		this.configScanned = Date.now();
		return key(found) !== before;
	}

	/** The settings files of the given categories that are on this device, whether they are synced or not. */
	settingsFiles(choice: ConfigChoice): Promise<FileStat[]> {
		return this.config ? this.scanConfig(this.config, choice) : Promise.resolve([]);
	}

	/** The settings files this device syncs, found by looking through the folder. */
	private async scanConfig(config: ConfigSource, choice = config.choice()): Promise<FileStat[]> {
		const adapter = this.app.vault.adapter;
		const dir = this.app.vault.configDir;
		const found: FileStat[] = [];

		const consider = async (local: string): Promise<void> => {
			const relative = local.slice(dir.length + 1);
			const category = configCategory(relative, config.ownPluginId);
			if (category === null || !choice[category] || (await config.skipLink(local, "file"))) return;
			const stat = await adapter.stat(local);
			if (stat?.type === "file") found.push({ path: CONFIG_PREFIX + relative, mtime: stat.mtime, size: stat.size });
		};
		const walk = async (folder: string, depth: number): Promise<void> => {
			if (depth > CONFIG_DEPTH || !(await adapter.exists(folder)) || (await config.skipLink(folder, "folder"))) return;
			const listing = await adapter.list(folder);
			for (const file of listing.files) await consider(file);
			for (const sub of listing.folders) {
				// Nothing in the folder can be synced: no need to look inside.
				const probe = `${sub.slice(dir.length + 1)}/x`;
				if (depth > 0 && configCategory(probe, config.ownPluginId) === null) continue;
				await walk(sub, depth + 1);
			}
		};

		try {
			for (const file of (await adapter.list(dir)).files) await consider(file);
			for (const folder of configFolders(choice, config.ownPluginId)) await walk(`${dir}/${folder}`, 0);
		} catch {
			// A folder that cannot be read is looked at again next time.
		}
		return found;
	}

	async stat(path: string): Promise<FileStat | null> {
		const local = this.local(path);
		const file = this.app.vault.getFileByPath(local);
		if (file) return { path, mtime: file.stat.mtime, size: file.stat.size };
		// Not known to Obsidian: a hidden file, or a name that differs only in
		// upper and lower case on a file system that does not tell those apart.
		const stat = await this.app.vault.adapter.stat(local);
		return stat?.type === "file" ? { path, mtime: stat.mtime, size: stat.size } : null;
	}

	async read(path: string): Promise<Bytes> {
		const local = this.local(path);
		const file = this.app.vault.getFileByPath(local);
		return toBytes(file ? await this.app.vault.readBinary(file) : await this.app.vault.adapter.readBinary(local));
	}

	async write(path: string, data: Bytes, mtime?: number): Promise<FileStat> {
		const local = this.local(path);
		const { vault } = this.app;
		// A settings file gets the time it is written at, not the time it had on
		// the device it comes from: Obsidian only loads one again that is newer
		// than what it has.
		const settings = path.startsWith(CONFIG_PREFIX);
		const options = !settings && mtime !== undefined && mtime > 0 ? { mtime } : undefined;
		const file = vault.getFileByPath(local);
		if (file) {
			await vault.modifyBinary(file, buffer(data), options);
		} else if (isHidden(local)) {
			await this.makeHiddenFolder(parentOf(local));
			await vault.adapter.writeBinary(local, buffer(data), options);
		} else {
			await this.makeFolder(parentOf(local));
			try {
				await vault.createBinary(local, buffer(data), options);
			} catch (error) {
				// There is a file that Obsidian has not noticed yet.
				if (!(await vault.adapter.exists(local))) throw error;
				await vault.adapter.writeBinary(local, buffer(data), options);
			}
		}
		const stat = await this.stat(path);
		if (!stat) throw new Error(`${path} could not be written`);
		this.mark(local, { mtime: stat.mtime });
		this.updateConfig(path, stat);
		if (settings) this.config?.wrote?.(path, stat);
		return stat;
	}

	async remove(path: string): Promise<void> {
		const local = this.local(path);
		this.mark(local, { removed: true });
		const { vault } = this.app;
		const file = vault.getFileByPath(local);
		if (file) {
			await this.discard(file);
		} else if (await vault.adapter.exists(local)) {
			if (!(await vault.adapter.trashSystem(local))) await vault.adapter.trashLocal(local);
		}
		this.updateConfig(path, null);
		await this.removeEmptyFolders(parentOf(local), local);
	}

	/**
	 * Removes a file or folder Obsidian shows, in the way the person chose
	 * under "Deleted files": system trash, the vault's trash folder or for
	 * good. The system's trash is not available everywhere. Where moving
	 * something there fails, it goes to the vault's trash folder instead: left
	 * in place it would be taken for a new file and sent to every device.
	 */
	async discard(file: TAbstractFile): Promise<void> {
		await this.app.fileManager.trashFile(file);
		const { adapter } = this.app.vault;
		if (await adapter.exists(file.path)) await adapter.trashLocal(file.path);
	}

	async rename(from: string, to: string): Promise<void> {
		const source = this.local(from);
		const target = this.local(to);
		this.mark(target, { renamed: true });
		const { vault } = this.app;
		const file = vault.getFileByPath(source);
		if (file && !isHidden(target)) {
			await this.makeFolder(parentOf(target));
			// Not through the file manager: that would rewrite links in other
			// notes, and those edits arrive from the other device on their own.
			await vault.rename(file, target);
		} else {
			await this.makeHiddenFolder(parentOf(target));
			await vault.adapter.rename(source, target);
		}
		this.updateConfig(from, null);
		const stat = await this.stat(to);
		if (stat) this.updateConfig(to, stat);
		await this.removeEmptyFolders(parentOf(source), source);
	}

	/** Keeps the remembered list of settings files right after the plugin's own changes. */
	private updateConfig(path: string, stat: FileStat | null): void {
		if (!path.startsWith(CONFIG_PREFIX)) return;
		this.configFiles = this.configFiles.filter((file) => file.path !== path);
		if (stat) this.configFiles.push(stat);
	}

	private async makeFolder(path: string): Promise<void> {
		if (path === "" || this.app.vault.getAbstractFileByPath(path)) return;
		await this.makeFolder(parentOf(path));
		try {
			await this.app.vault.createFolder(path);
		} catch (error) {
			if (!(await this.app.vault.adapter.exists(path))) throw error;
		}
	}

	private async makeHiddenFolder(path: string): Promise<void> {
		if (path === "" || (await this.app.vault.adapter.exists(path))) return;
		await this.makeHiddenFolder(parentOf(path));
		await this.app.vault.adapter.mkdir(path);
	}

	/** A folder that sync has emptied is removed, as it was on the device the change came from. */
	private async removeEmptyFolders(path: string, gone: string): Promise<void> {
		// Obsidian may not have noticed yet that the file is gone.
		let removed = gone;
		for (let current = path; current !== ""; current = parentOf(current)) {
			const folder = this.app.vault.getAbstractFileByPath(current);
			if (!(folder instanceof TFolder) || folder.children.some((child) => child.path !== removed)) return;
			try {
				// Files Obsidian does not show count too: the folder has to be empty on disk.
				const onDisk = await this.app.vault.adapter.list(current);
				if (onDisk.folders.length > 0 || onDisk.files.some((file) => file !== removed)) return;
				await this.discard(folder);
			} catch {
				return;
			}
			removed = current;
		}
	}
}
