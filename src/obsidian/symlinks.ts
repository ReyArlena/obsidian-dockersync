// Finds the files and folders of the vault that are symbolic links.
//
// Obsidian follows links on desktop, so to a plugin they look like normal
// files. A linked folder can point at something huge outside the vault, and
// changes arriving from another device would be written through the link. So
// links are skipped unless the person switches them on. Phones have no
// links, and telling a link from a file needs Node, which only desktop has.

import { App, FileSystemAdapter, Platform } from "obsidian";

interface NodeFs {
	promises: { lstat(path: string): Promise<{ isSymbolicLink(): boolean }> };
}

function nodeFs(): NodeFs | null {
	if (!Platform.isDesktopApp) return null;
	try {
		const load = (window as unknown as { require?: (name: string) => unknown }).require;
		return (load?.("fs") as NodeFs | undefined) ?? null;
	} catch {
		return null;
	}
}

export class SymlinkIndex {
	private readonly fs: NodeFs | null;
	private folders: string[] = [];
	private files = new Set<string>();
	syncFolders = false;
	syncFiles = false;

	constructor(private readonly app: App) {
		this.fs = this.app.vault.adapter instanceof FileSystemAdapter ? nodeFs() : null;
	}

	/** Whether links can be told apart on this device at all. */
	get available(): boolean {
		return this.fs !== null;
	}

	/** How many links there are among the notes. The settings folder is not counted. */
	get counts(): { folders: number; files: number } {
		const config = `${this.app.vault.configDir}/`;
		return {
			folders: this.folders.filter((folder) => !folder.startsWith(config)).length,
			files: [...this.files].filter((file) => !file.startsWith(config)).length,
		};
	}

	/** Whether a path is skipped because it is, or lies in, a link that is not synced. */
	skipped(path: string): boolean {
		if (!this.syncFiles && this.files.has(path)) return true;
		return !this.syncFolders && this.folders.some((folder) => path.startsWith(folder));
	}

	private async isLink(path: string): Promise<boolean> {
		const adapter = this.app.vault.adapter;
		if (!this.fs || !(adapter instanceof FileSystemAdapter)) return false;
		try {
			return (await this.fs.promises.lstat(adapter.getFullPath(path))).isSymbolicLink();
		} catch {
			return false;
		}
	}

	private inLinkedFolder(path: string): boolean {
		return this.folders.some((folder) => path.startsWith(folder));
	}

	/**
	 * Finds out whether one path is a link, and remembers it if so. For the
	 * settings folder, which `refresh` does not see.
	 */
	async probe(path: string, kind: "folder" | "file"): Promise<boolean> {
		if (!this.fs) return false;
		if (this.inLinkedFolder(path) || this.files.has(path)) return true;
		if (!(await this.isLink(path))) return false;
		if (kind === "folder") this.folders.push(`${path}/`);
		else this.files.add(path);
		return true;
	}

	/** Looks at every folder and file of the vault. */
	async refresh(): Promise<void> {
		if (!this.fs) return;
		// What was found in the settings folder stays: Obsidian does not list that folder.
		const config = `${this.app.vault.configDir}/`;
		const folders: string[] = this.folders.filter((folder) => folder.startsWith(config));
		const kept = [...this.files].filter((file) => file.startsWith(config));
		// Parents before children, so nothing below a linked folder is looked at.
		const all = this.app.vault.getAllFolders(false).sort((a, b) => a.path.length - b.path.length);
		for (const folder of all) {
			const prefix = `${folder.path}/`;
			if (folders.some((linked) => prefix.startsWith(linked))) continue;
			if (await this.isLink(folder.path)) folders.push(prefix);
		}
		this.folders = folders;

		const files = new Set<string>(kept);
		const paths = this.app.vault
			.getFiles()
			.map((file) => file.path)
			.filter((path) => !this.inLinkedFolder(path));
		for (let start = 0; start < paths.length; start += 64) {
			const batch = paths.slice(start, start + 64);
			const links = await Promise.all(batch.map((path) => this.isLink(path)));
			batch.forEach((path, index) => {
				if (links[index]) files.add(path);
			});
		}
		this.files = files;
	}

	/** Looks at one new file, and at the folders above it. */
	async check(path: string): Promise<void> {
		if (!this.fs || this.inLinkedFolder(path)) return;
		const parts = path.split("/");
		for (let depth = 1; depth < parts.length; depth++) {
			const folder = parts.slice(0, depth).join("/");
			if (await this.isLink(folder)) {
				this.folders.push(`${folder}/`);
				return;
			}
		}
		if (await this.isLink(path)) this.files.add(path);
		else this.files.delete(path);
	}
}
