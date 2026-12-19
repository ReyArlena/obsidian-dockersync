// Which paths of the vault are symbolic links, as far as this device has
// looked.
//
// Obsidian follows links on desktop, so to a plugin they look like normal
// files and folders. What a link points at lies outside the vault: it can be
// huge, and changes from another device would be written through the link.
// So links are never synced. This keeps the list of them, and it is asked
// again right before sync does anything to a path, because a folder can be
// swapped for a link at any time.

/** How the index looks at the vault. Knows nothing about Obsidian. */
export interface LinkSource {
	/** Whether the path itself is a symbolic link right now. False for a path that does not exist. */
	isLink(path: string): Promise<boolean>;
	/** Whether something is at the path right now, found out by looking at the disk. */
	exists(path: string): Promise<boolean>;
	/** Every folder among the notes. */
	folders(): string[];
	/** Every file among the notes. */
	files(): string[];
}

/** Links that came or went since the last look. A folder ends in a slash. */
export interface LinkChanges {
	found: string[];
	freed: string[];
}

/** What `settleLinks` found, to tell the person. */
export interface Settled {
	/** Links that are new. */
	found: string[];
	/** Those of the new links that hold synced files, which this device no longer syncs. */
	stopped: string[];
	/** Links that are gone. What is at their paths is synced again. */
	freed: string[];
}

/** What keeping up with links needs of the sync engine. */
export interface LinkEngine {
	allEntries(): { path: string; at?: string }[];
	lookAgain(matches: (path: string) => boolean, gone: (path: string) => Promise<boolean>): Promise<void>;
	pullEverythingAgain(): Promise<void>;
}

const BATCH = 64;

function isFolder(key: string): boolean {
	return key.endsWith("/");
}

/** The name of a link as it is shown: without the slash that marks a folder. */
export function linkName(key: string): string {
	return isFolder(key) ? key.slice(0, -1) : key;
}

/** Whether a path is the link, or lies in it. */
export function inLink(key: string, path: string): boolean {
	return isFolder(key) ? path.startsWith(key) : path === key;
}

export class LinkIndex {
	/** Linked folders, each with a slash at the end. */
	private folders = new Set<string>();
	private files = new Set<string>();
	private found = new Set<string>();
	private freed = new Set<string>();
	/** Folders may have come or gone since they were last looked at. */
	private stale = true;

	/** Without a source, links cannot be told apart on this device, and there are none: phones have no links. */
	constructor(private readonly source: LinkSource | null) {}

	/** Whether links can be told apart on this device at all. */
	get available(): boolean {
		return this.source !== null;
	}

	/** Every link that is known, to keep until the next start. */
	get known(): string[] {
		return [...this.folders, ...this.files].sort();
	}

	/**
	 * Takes the links that were known when the app was last open, so that
	 * the first look tells what came and went meanwhile.
	 */
	seed(known: string[]): void {
		for (const key of known) (isFolder(key) ? this.folders : this.files).add(key);
	}

	/** Whether a path is not synced because it is, or lies in, a link. */
	skipped(path: string): boolean {
		return this.files.has(path) || this.inLinkedFolder(path);
	}

	private inLinkedFolder(path: string): boolean {
		for (const folder of this.folders) if (path.startsWith(folder)) return true;
		return false;
	}

	/** Something was created, removed or renamed: a folder may have been swapped for a link. */
	touched(): void {
		this.stale = true;
	}

	/** Whether links came or went that `takeChanges` has not handed out yet. */
	get pending(): boolean {
		return this.found.size + this.freed.size > 0;
	}

	/** Whether nothing is at the path, found out by looking at the disk and not from what Obsidian last saw. */
	async missing(path: string): Promise<boolean> {
		return this.source ? !(await this.source.exists(path)) : false;
	}

	/** The links that came and went since this was last asked. */
	takeChanges(): LinkChanges {
		const changes = { found: [...this.found].sort(), freed: [...this.freed].sort() };
		this.found.clear();
		this.freed.clear();
		return changes;
	}

	private note(key: string, linked: boolean): void {
		const set = isFolder(key) ? this.folders : this.files;
		if (set.has(key) === linked) return;
		if (linked) set.add(key);
		else set.delete(key);
		// A link that came and went between two looks did neither.
		const [same, other] = linked ? [this.found, this.freed] : [this.freed, this.found];
		if (!other.delete(key)) same.add(key);
	}

	/** Forgets what is known below a linked folder: nothing in there is looked at. */
	private prune(): void {
		for (const folder of [...this.folders]) {
			const parent = [...this.folders].some((other) => other !== folder && folder.startsWith(other));
			if (parent) this.drop(folder);
		}
		for (const file of [...this.files]) if (this.inLinkedFolder(file)) this.drop(file);
	}

	/** Forgets a link without it counting as gone. */
	private drop(key: string): void {
		(isFolder(key) ? this.folders : this.files).delete(key);
		this.found.delete(key);
	}

	/**
	 * Looks at one path right now, and at every folder above it. Returns
	 * whether the path is, or lies in, a link. This is what sync asks before
	 * it touches a path, so it never goes by what was seen earlier.
	 */
	async check(path: string): Promise<boolean> {
		const source = this.source;
		if (!source) return false;
		const parts = path.split("/");
		for (let depth = 1; depth < parts.length; depth++) {
			const folder = `${parts.slice(0, depth).join("/")}/`;
			const linked = await source.isLink(folder.slice(0, -1));
			this.note(folder, linked);
			if (linked) {
				this.prune();
				return true;
			}
		}
		const linked = await source.isLink(path);
		this.note(path, linked);
		return linked;
	}

	/**
	 * Looks at one path right now, but not above it. For the settings
	 * folder, which is walked from the top and which `refresh` does not see.
	 */
	async probe(path: string, kind: "folder" | "file"): Promise<boolean> {
		const source = this.source;
		if (!source) return false;
		if (this.inLinkedFolder(path)) return true;
		const linked = await source.isLink(path);
		const [key, other] = kind === "folder" ? [`${path}/`, path] : [path, `${path}/`];
		// What it was taken for last time, if what it points at has changed since.
		if (linked) this.drop(other);
		else this.note(other, false);
		this.note(key, linked);
		return linked;
	}

	/** Looks at every folder and file among the notes, and at every link that is known. */
	async refresh(): Promise<void> {
		await this.look(true);
	}

	/**
	 * Right before a sync: looks whether the known links still are links,
	 * and through the folders again if something was created or removed.
	 * Linked files that are new are found by `check`.
	 */
	async recheck(): Promise<void> {
		await this.look(false);
	}

	private async look(everything: boolean): Promise<void> {
		const source = this.source;
		if (!source) return;
		for (const key of this.known) {
			if (!(await source.isLink(linkName(key)))) this.note(key, false);
		}

		if (everything || this.stale) {
			// Taken down first: what happens while this runs is looked at next time.
			this.stale = false;
			// Parents before children, so nothing below a linked folder is looked at.
			const folders = source.folders().sort((a, b) => a.length - b.length);
			for (const folder of folders) {
				const key = `${folder}/`;
				if (this.inLinkedFolder(key)) continue;
				if (await source.isLink(folder)) this.note(key, true);
			}
			this.prune();
		}

		if (!everything) return;
		const files = source.files().filter((path) => !this.inLinkedFolder(path));
		for (let start = 0; start < files.length; start += BATCH) {
			const batch = files.slice(start, start + BATCH);
			const links = await Promise.all(batch.map((path) => source.isLink(path)));
			batch.forEach((path, index) => {
				if (links[index]) this.note(path, true);
			});
		}
	}
}

/**
 * Makes the engine keep up with links that came or went, between two syncs.
 * Returns null if there were none.
 *
 * What lies in a link is left out like anything on the exclude list: it
 * stays on the server and on the other devices, and what the engine knows
 * about it is kept. So when the link is gone again, a file that is still as
 * it was takes the changes made elsewhere meanwhile, and one that was
 * changed on both sides is merged.
 *
 * Obsidian does not watch what is behind a link, so what it knows of those
 * files may be out of date when the link goes. Every file there is compared
 * by its content, and the disk is asked whether it is there at all. One that
 * is not is forgotten: nothing says it was deleted on purpose, so it comes
 * back from the server instead of being deleted everywhere.
 *
 * `local` says where a synced path is on this device.
 */
export async function settleLinks(index: LinkIndex, engine: LinkEngine, local: (path: string) => string): Promise<Settled | null> {
	const { found, freed } = index.takeChanges();
	if (found.length + freed.length === 0) return null;
	const synced = found.length > 0 ? engine.allEntries().map((entry) => local(entry.at ?? entry.path)) : [];
	const stopped = found.filter((link) => synced.some((path) => inLink(link, path)));
	if (freed.length > 0) {
		await engine.lookAgain(
			(path) => freed.some((link) => inLink(link, local(path))),
			(path) => index.missing(local(path)),
		);
		// Changes to what was in the links have been passed over meanwhile.
		await engine.pullEverythingAgain();
	}
	return { found, stopped, freed };
}
