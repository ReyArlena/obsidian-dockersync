// What the first sync of a device will do, worked out before anything is
// written, so the person can look at it and say yes.

import { Remote, VaultFs } from "../core/types";
import { VaultKeys } from "../crypto/format";

export interface Preview {
	/** Files only this device has. */
	upload: number;
	/** Files only the server has. */
	download: number;
	/** Files that are the same on both sides. Nothing is transferred for them. */
	same: number;
	/** Files that differ. Both versions are kept. */
	conflicts: string[];
}

export function previewFirstSync(
	fs: VaultFs,
	remote: Remote,
	keys: VaultKeys,
	isExcluded: (path: string) => boolean = () => false,
): Promise<Preview> {
	return fs.list().then((files) => compare(files, fs, remote, keys, isExcluded));
}

/**
 * How the given files of this device compare with what the server has.
 * Files of the server that are excluded are left out.
 */
export async function compare(
	files: { path: string; size: number }[],
	fs: VaultFs,
	remote: Remote,
	keys: VaultKeys,
	isExcluded: (path: string) => boolean = () => false,
): Promise<Preview> {
	const local = new Map<string, { path: string; size: number }>();
	for (const stat of files) {
		if (!isExcluded(stat.path)) local.set(await keys.pathTag(stat.path), stat);
	}
	const preview: Preview = { upload: 0, download: 0, same: 0, conflicts: [] };

	for (let since = 0; ; ) {
		const page = await remote.changes(since);
		for (const record of page.changes) {
			if (record.deleted) continue;
			const meta = await keys.decryptMeta(record.id, record.meta);
			if (isExcluded(meta.path)) continue;
			const mine = local.get(record.path_tag);
			if (!mine) {
				preview.download++;
				continue;
			}
			local.delete(record.path_tag);
			if (mine.size === meta.size && (await keys.contentTag(await fs.read(mine.path))) === meta.tag) preview.same++;
			else if (mine.size === 0) preview.download++;
			else if (meta.size === 0) preview.upload++;
			else preview.conflicts.push(mine.path);
		}
		since = page.next;
		if (!page.more) break;
	}
	preview.upload += local.size;
	return preview;
}
