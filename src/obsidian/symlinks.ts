// How the vault is looked at to find symbolic links.
//
// Telling a link from a file needs Node, which only desktop has. Phones
// have no links, so there is nothing to tell apart there.

import { App, FileSystemAdapter, Platform } from "obsidian";

import { LinkSource } from "../app/links";

interface NodeFs {
	promises: {
		lstat(path: string): Promise<{ isSymbolicLink(): boolean }>;
		stat(path: string): Promise<unknown>;
	};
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

/** The vault as the link index looks at it, or null where links cannot be told apart. */
export function linkSource(app: App): LinkSource | null {
	const adapter = app.vault.adapter;
	const fs = adapter instanceof FileSystemAdapter ? nodeFs() : null;
	if (!fs || !(adapter instanceof FileSystemAdapter)) return null;
	return {
		isLink: async (path) => {
			try {
				return (await fs.promises.lstat(adapter.getFullPath(path))).isSymbolicLink();
			} catch {
				// Nothing is there.
				return false;
			}
		},
		exists: async (path) => {
			try {
				await fs.promises.stat(adapter.getFullPath(path));
				return true;
			} catch {
				return false;
			}
		},
		folders: () => app.vault.getAllFolders(false).map((folder) => folder.path),
		files: () => app.vault.getFiles().map((file) => file.path),
	};
}
