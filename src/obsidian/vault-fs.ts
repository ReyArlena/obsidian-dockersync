// The vault's files as the sync engine sees them. Notes go through the Vault
// API, so Obsidian's own picture of the vault stays right. Files Obsidian
// does not show (names that start with a dot) go through the adapter.

import { App, TFolder } from "obsidian";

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

	constructor(private readonly app: App) {}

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

	list(): Promise<FileStat[]> {
		const files = this.app.vault.getFiles();
		return Promise.resolve(files.map((file) => ({ path: file.path, mtime: file.stat.mtime, size: file.stat.size })));
	}

	async stat(path: string): Promise<FileStat | null> {
		const file = this.app.vault.getFileByPath(path);
		if (file) return { path, mtime: file.stat.mtime, size: file.stat.size };
		// Not known to Obsidian: a hidden file, or a name that differs only in
		// upper and lower case on a file system that does not tell those apart.
		const stat = await this.app.vault.adapter.stat(path);
		return stat?.type === "file" ? { path, mtime: stat.mtime, size: stat.size } : null;
	}

	async read(path: string): Promise<Bytes> {
		const file = this.app.vault.getFileByPath(path);
		return toBytes(file ? await this.app.vault.readBinary(file) : await this.app.vault.adapter.readBinary(path));
	}

	async write(path: string, data: Bytes, mtime?: number): Promise<FileStat> {
		const { vault } = this.app;
		const options = mtime !== undefined && mtime > 0 ? { mtime } : undefined;
		const file = vault.getFileByPath(path);
		if (file) {
			await vault.modifyBinary(file, buffer(data), options);
		} else if (isHidden(path)) {
			await this.makeHiddenFolder(parentOf(path));
			await vault.adapter.writeBinary(path, buffer(data), options);
		} else {
			await this.makeFolder(parentOf(path));
			try {
				await vault.createBinary(path, buffer(data), options);
			} catch (error) {
				// There is a file that Obsidian has not noticed yet.
				if (!(await vault.adapter.exists(path))) throw error;
				await vault.adapter.writeBinary(path, buffer(data), options);
			}
		}
		const stat = await this.stat(path);
		if (!stat) throw new Error(`${path} could not be written`);
		this.mark(path, { mtime: stat.mtime });
		return stat;
	}

	async remove(path: string): Promise<void> {
		this.mark(path, { removed: true });
		const { vault } = this.app;
		const file = vault.getFileByPath(path);
		if (file) {
			// Follows the "Deleted files" setting: system trash, .trash or for ever.
			await this.app.fileManager.trashFile(file);
		} else if (await vault.adapter.exists(path)) {
			if (!(await vault.adapter.trashSystem(path))) await vault.adapter.trashLocal(path);
		}
		await this.removeEmptyFolders(parentOf(path), path);
	}

	async rename(from: string, to: string): Promise<void> {
		this.mark(to, { renamed: true });
		const { vault } = this.app;
		const file = vault.getFileByPath(from);
		if (file) {
			await this.makeFolder(parentOf(to));
			// Not through the file manager: that would rewrite links in other
			// notes, and those edits arrive from the other device on their own.
			await vault.rename(file, to);
		} else {
			await this.makeHiddenFolder(parentOf(to));
			await vault.adapter.rename(from, to);
		}
		await this.removeEmptyFolders(parentOf(from), from);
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
				await this.app.fileManager.trashFile(folder);
			} catch {
				return;
			}
			removed = current;
		}
	}
}
