// The sync engine. It compares the vault with what it knew at the last sync,
// pulls what changed on the server, and pushes what changed here.
//
// The server never merges: it accepts a push only if it is based on the
// version the server has. Everything else is settled here.

import { Bytes, fromUtf8, newId, sameBytes, utf8 } from "../crypto/bytes";
import { Meta, normalisePath, VaultKeys } from "../crypto/format";
import { mergeText } from "./merge";
import { conflictPath, isMergeable, restoredPath } from "./paths";
import {
	ConflictNote,
	Entry,
	FileStat,
	HeldFile,
	PushChange,
	PushResult,
	Remote,
	RemoteRecord,
	StateStore,
	VaultFs,
} from "./types";

const MAX_ROUNDS = 6;
const BATCH_SIZE = 100;
/** Deleting at least this many files, and more than this share of the vault, needs a confirmation. */
const MASS_DELETE_MIN = 20;
const MASS_DELETE_SHARE = 0.25;

export interface EngineOptions {
	fs: VaultFs;
	store: StateStore;
	remote: Remote;
	keys: VaultKeys;
	/** Name of this device, used in the names of conflict copies. */
	deviceName: string;
	/** Paths that are not synced. */
	isExcluded?: (path: string) => boolean;
	/** Largest encrypted file in bytes that is uploaded, asked for every upload. */
	maxFileSize?: () => number | undefined;
	/**
	 * Asked right before the engine does something with a path: sends the
	 * file that is there or its deletion, or writes, renames or removes
	 * there. False leaves the path alone on both sides, like an excluded one.
	 * For what can only be found out by looking, at the moment it matters,
	 * such as a path that leads through a symbolic link.
	 */
	maySync?: (path: string) => Promise<boolean>;
	/**
	 * Files for which a conflict does not leave a second file next to the
	 * first, and is not merged: the file is held. This device's version stays
	 * as it is and is not sent, the server's is not taken, until the person
	 * decides with `resolveHeld`. For settings files, where a stray copy would
	 * confuse the app and a merge by lines could break the file.
	 */
	holdOnConflict?: (path: string) => boolean;
	/**
	 * Asked for a file that changed on this device only. True holds the file
	 * instead of sending it. For a change that may not be meant: one written
	 * by an app that had not loaded the version from the server yet.
	 */
	holdEdit?: (path: string) => Promise<boolean>;
	/**
	 * Files for which the server's version replaces this device's where the
	 * two differ, without asking. For a file that is known to hold nothing of
	 * worth, such as the settings a plugin made up when it was installed.
	 */
	takeTheirs?: (path: string) => boolean;
	/** Keeps a copy of a file that is about to be replaced, in case that was wrong. */
	stash?: (path: string, data: Bytes) => Promise<void>;
	/**
	 * Files whose disappearance from this device is not a deletion: the file
	 * is forgotten here and stays on the server. For files that go away with
	 * something else, such as a plugin's settings when the plugin is removed.
	 */
	forgetWhenMissing?: (path: string) => boolean;
	now?: () => number;
	log?: (message: string) => void;
	onProgress?: (progress: Progress) => void;
}

export interface Progress {
	phase: "scanning" | "pulling" | "pushing";
	done: number;
	total: number;
}

export interface SyncOptions {
	/** Push deletions even when there are unusually many. */
	allowMassDelete?: boolean;
}

export interface SyncReport {
	/** Changes from the server that were applied. */
	pulled: number;
	/** Changes of this device that the server accepted. */
	pushed: number;
	/** Conflicts settled by keeping both versions. */
	conflicts: ConflictNote[];
	/** Files that are held from now on: they differ and wait for a decision. */
	held: string[];
	/** Paths on this device that changes from the server wrote to or removed. */
	changed: string[];
	/** Paths of files whose new content or name this device sent to the server. */
	sent: string[];
	errors: string[];
	/** Deletions that were not pushed because there were unusually many. */
	heldDeletes: number;
}

/** How a file compares to what was known at the last sync. */
type LocalStatus =
	| { kind: "clean" }
	| { kind: "modified" }
	| { kind: "missing" }
	| { kind: "moved"; to: string; modified: boolean };

interface Scan {
	status: Map<string, LocalStatus>;
	/** Files the engine has no entry for: new on this device. */
	untracked: Set<string>;
}

interface Prepared {
	change: PushChange;
	/** The entry to keep if the change is accepted, or null for a deletion. */
	after: Omit<Entry, "version"> | null;
	entry: Entry | null;
}

const CLEAN: LocalStatus = { kind: "clean" };

function decode(data: Uint8Array): string | null {
	try {
		return fromUtf8(data);
	} catch {
		return null;
	}
}

/** Size of the encrypted blob for a plaintext of `length` bytes. */
function sealedSize(length: number): number {
	const chunk = 1024 * 1024;
	return 8 + length + Math.max(1, Math.ceil(length / chunk)) * 28;
}

export class SyncEngine {
	private readonly fs: VaultFs;
	private readonly store: StateStore;
	private readonly remote: Remote;
	private readonly keys: VaultKeys;
	private readonly options: EngineOptions;

	private entries = new Map<string, Entry>();
	/** Where each tracked file is on disk right now, to its id. */
	private where = new Map<string, string>();
	private seq = 0;
	private conflictNotes: ConflictNote[] = [];
	private held = new Map<string, HeldFile>();
	/** Renames reported from outside since the last scan. */
	private renames: [string, string][] = [];
	private warned = new Set<string>();
	private running: Promise<SyncReport> | null = null;

	private constructor(options: EngineOptions) {
		this.options = options;
		this.fs = options.fs;
		this.store = options.store;
		this.remote = options.remote;
		this.keys = options.keys;
	}

	static async open(options: EngineOptions): Promise<SyncEngine> {
		const engine = new SyncEngine(options);
		const state = await options.store.load();
		engine.seq = state.seq;
		engine.conflictNotes = [...state.conflicts];
		for (const held of state.held) engine.held.set(held.path, held);
		for (const entry of state.entries) {
			engine.entries.set(entry.id, entry);
			engine.where.set(entry.at ?? entry.path, entry.id);
		}
		return engine;
	}

	get conflicts(): readonly ConflictNote[] {
		return this.conflictNotes;
	}

	/** The files that wait for the person to say which version is kept. */
	get heldFiles(): readonly HeldFile[] {
		return [...this.held.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
	}

	get fileCount(): number {
		return this.entries.size;
	}

	/** The server's sequence number up to which this device has everything. */
	get sequence(): number {
		return this.seq;
	}

	/**
	 * Brings a deleted file back with the given content, as the next version
	 * of the same file, so its history continues. Returns the path it was
	 * written to, which differs from `path` when that is in use.
	 */
	async revive(deleted: RemoteRecord, path: string, data: Bytes): Promise<string> {
		const known = this.entries.get(deleted.id);
		if (known) return known.at ?? known.path;
		if (!(await this.allowed(path))) throw new Error("its folder is not synced on this device");
		let target = path;
		for (let attempt = 1; this.where.has(target) || (await this.fs.stat(target)); attempt++) {
			target = restoredPath(path, this.now(), attempt);
		}
		await this.fs.write(target, data);
		// With no tag the file counts as changed, and the next sync pushes it
		// on top of the deletion.
		await this.setEntry({ id: deleted.id, path, at: target, version: deleted.version, tag: "", blob: "", mtime: -1, size: -1 });
		return target;
	}

	/** Forgets conflicts whose copy is gone: deleting the copy is how a conflict is closed. */
	private async pruneConflicts(): Promise<void> {
		for (const note of [...this.conflictNotes]) {
			if (!(await this.fs.stat(note.copy))) await this.dismissConflict(note.copy);
		}
	}

	/**
	 * Makes the next sync look at every file on the server again. Needed when
	 * the set of synced files grew, because changes to files that were left
	 * out have been passed over.
	 */
	async pullEverythingAgain(): Promise<void> {
		this.seq = 0;
		await this.store.setSeq(0);
	}

	/**
	 * Forgets what is known about the files that match, without touching
	 * them. At the next sync they are met as if for the first time, which
	 * together with `pullEverythingAgain` compares each with the server's.
	 * Not while a sync is running.
	 */
	async forget(matches: (path: string) => boolean): Promise<number> {
		let forgotten = 0;
		for (const entry of [...this.entries.values()]) {
			if (!matches(entry.path) && !matches(entry.at ?? entry.path)) continue;
			await this.dropEntry(entry);
			await this.release(entry.at ?? entry.path);
			forgotten++;
		}
		return forgotten;
	}

	/**
	 * Looks again at files that were out of reach for a while, without going
	 * by what was known of them. One that `gone` says is not there is
	 * forgotten, so that its absence does not count as a deletion: the next
	 * sync brings it back if the server still has it. Every other one is
	 * compared by its content at the next sync, whatever its time and size
	 * say. Not while a sync is running.
	 */
	async lookAgain(matches: (path: string) => boolean, gone: (path: string) => Promise<boolean>): Promise<void> {
		for (const entry of [...this.entries.values()]) {
			const here = entry.at ?? entry.path;
			if (!matches(here)) continue;
			if (await gone(here)) {
				await this.dropEntry(entry);
				await this.release(here);
			} else {
				await this.setEntry({ ...entry, mtime: -1, size: -1 });
			}
		}
	}

	/**
	 * What the server has for a held file, or null if the file is deleted
	 * there. The entry of a held file always follows the server's version.
	 */
	async theirs(path: string): Promise<Bytes | null> {
		const entry = this.entryAt(path);
		return entry?.blob ? this.fetch(entry) : null;
	}

	/**
	 * Decides a held file. With "mine" this device's version, or `merged` if
	 * given, is sent at the next sync. With "theirs" the server's version
	 * replaces this device's, which goes to the stash. Not while a sync is
	 * running.
	 */
	async resolveHeld(path: string, side: "mine" | "theirs", merged?: Bytes): Promise<void> {
		const entry = this.entryAt(path);
		const stat = await this.fs.stat(path);
		const mine = stat ? await this.fs.read(path) : null;
		if (side === "mine") {
			if (merged && !(mine && sameBytes(mine, merged))) {
				if (mine) await this.options.stash?.(path, mine);
				await this.fs.write(path, merged);
			}
			this.log(`${path}: ${merged ? "the merged version" : "this device's version"} was chosen and is sent`);
		} else if (entry) {
			if (mine) await this.options.stash?.(path, mine);
			if (entry.blob) {
				const written = await this.fs.write(path, await this.fetch(entry));
				await this.setEntry({ ...entry, mtime: written.mtime, size: written.size });
			} else {
				// Deleted on the server.
				if (stat) await this.fs.remove(path);
				await this.dropEntry(entry);
			}
			this.log(`${path}: the server's version was chosen`);
		}
		await this.release(path);
	}

	private async hold(path: string, why: HeldFile["why"], report: SyncReport): Promise<void> {
		if (this.held.has(path)) return;
		const held: HeldFile = { path, why, time: this.now() };
		this.held.set(path, held);
		await this.store.putHeld(held);
		report.held.push(path);
		this.log(`${path} differs between this device and the server and waits for a decision`);
	}

	private async release(path: string): Promise<void> {
		if (!this.held.delete(path)) return;
		await this.store.removeHeld(path);
	}

	/** Lets go of held files that need no decision any more: gone, or the same on both sides. */
	private async pruneHeld(): Promise<void> {
		for (const held of [...this.held.values()]) {
			const entry = this.entryAt(held.path);
			if (!entry) {
				await this.release(held.path);
				continue;
			}
			const stat = await this.fs.stat(held.path);
			if (stat && (await this.matches(entry, stat))) await this.release(held.path);
		}
	}

	/** Every synced file this device knows. */
	allEntries(): Entry[] {
		return [...this.entries.values()];
	}

	/**
	 * Brings back the files that are synced but missing on this device, for
	 * when a large deletion was not meant. Returns how many came back.
	 */
	async restoreMissing(): Promise<number> {
		let restored = 0;
		for (const entry of [...this.entries.values()]) {
			const here = entry.at ?? entry.path;
			if (this.excluded(here) || !entry.blob || (await this.fs.stat(here)) || !(await this.allowed(here))) continue;
			const stat = await this.fs.write(here, await this.fetch(entry), entry.mtime > 0 ? entry.mtime : undefined);
			await this.setEntry({ ...entry, mtime: stat.mtime, size: stat.size });
			restored++;
		}
		return restored;
	}

	/** The entry of the file at a path, if it is synced. */
	entryAt(path: string): Entry | undefined {
		const id = this.where.get(path);
		return id ? this.entries.get(id) : undefined;
	}

	/** Tells the engine a file was renamed, so it is not seen as deleted and created. */
	noteRename(from: string, to: string): void {
		this.renames.push([from, to]);
	}

	async dismissConflict(copy: string): Promise<void> {
		this.conflictNotes = this.conflictNotes.filter((note) => note.copy !== copy);
		await this.store.removeConflict(copy);
	}

	/** Runs one sync. A call while a sync is running returns that sync. */
	sync(options: SyncOptions = {}): Promise<SyncReport> {
		this.running ??= this.run(options).finally(() => {
			this.running = null;
		});
		return this.running;
	}

	private excluded(path: string): boolean {
		return this.options.isExcluded?.(path) ?? false;
	}

	/** Whether the path may be touched, found out by looking right now. */
	private async allowed(path: string): Promise<boolean> {
		return (await this.options.maySync?.(path)) ?? true;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private log(message: string): void {
		this.options.log?.(message);
	}

	private async run(options: SyncOptions): Promise<SyncReport> {
		const report: SyncReport = { pulled: 0, pushed: 0, conflicts: [], held: [], changed: [], sent: [], errors: [], heldDeletes: 0 };
		for (let round = 1; round <= MAX_ROUNDS; round++) {
			this.options.onProgress?.({ phase: "scanning", done: 0, total: 0 });
			let scan = await this.scan();
			if ((await this.pull(scan, report)) > 0) scan = await this.scan();
			const again = await this.push(scan, options, report);
			if (!again) {
				await this.pruneConflicts();
				await this.pruneHeld();
				return report;
			}
		}
		report.errors.push("Some changes could not be settled yet. They are tried again on the next sync.");
		return report;
	}

	// Local state

	private async setEntry(entry: Entry): Promise<void> {
		const previous = this.entries.get(entry.id);
		if (previous) {
			const old = previous.at ?? previous.path;
			if (this.where.get(old) === entry.id) this.where.delete(old);
		}
		if (entry.at === undefined || entry.at === entry.path) delete entry.at;
		this.entries.set(entry.id, entry);
		this.where.set(entry.at ?? entry.path, entry.id);
		await this.store.putEntry(entry);
	}

	private async dropEntry(entry: Entry): Promise<void> {
		const here = entry.at ?? entry.path;
		if (this.where.get(here) === entry.id) this.where.delete(here);
		this.entries.delete(entry.id);
		await this.store.deleteEntry(entry.id);
	}

	/** Whether the file still has the content of the entry. Reads it only if size or time changed. */
	private async matches(entry: Entry, stat: FileStat): Promise<boolean> {
		if (stat.mtime === entry.mtime && stat.size === entry.size) return true;
		if (entry.tag === "") return false;
		const tag = await this.keys.contentTag(await this.fs.read(stat.path));
		if (tag !== entry.tag) return false;
		// Same content with a new time, for example after a copy of the vault.
		await this.setEntry({ ...entry, mtime: stat.mtime, size: stat.size });
		return true;
	}

	private async applyRenameHints(): Promise<void> {
		const hints = this.renames;
		this.renames = [];
		for (const [from, to] of hints) {
			const id = this.where.get(from);
			const entry = id ? this.entries.get(id) : undefined;
			// Renames the engine made itself are already recorded.
			if (entry && !this.where.has(to)) await this.setEntry({ ...entry, at: to });
		}
	}

	/** Compares every file with what was known at the last sync. */
	private async scan(): Promise<Scan> {
		await this.applyRenameHints();
		const listed = new Map<string, FileStat>();
		for (const stat of await this.fs.list()) {
			if (!this.excluded(stat.path)) listed.set(stat.path, stat);
		}

		const status = new Map<string, LocalStatus>();
		const missing: Entry[] = [];
		for (const entry of [...this.entries.values()]) {
			const here = entry.at ?? entry.path;
			if (this.excluded(here)) {
				status.set(entry.id, CLEAN);
				continue;
			}
			const stat = listed.get(here);
			if (!stat) {
				missing.push(entry);
				continue;
			}
			listed.delete(here);
			const same = await this.matches(entry, stat);
			if (entry.at) status.set(entry.id, { kind: "moved", to: entry.at, modified: !same });
			else status.set(entry.id, same ? CLEAN : { kind: "modified" });
		}

		const untracked = new Set(listed.keys());
		await this.findRespelled(missing, untracked, listed, status);
		await this.findRenames(
			missing.filter((entry) => !status.has(entry.id)),
			untracked,
			listed,
			status,
		);
		for (const entry of missing) {
			if (status.has(entry.id)) continue;
			if (this.options.forgetWhenMissing?.(entry.path)) {
				await this.dropEntry(entry);
				this.log(`${entry.path} is gone from this device and stays on the server`);
			} else {
				status.set(entry.id, { kind: "missing" });
			}
		}
		return { status, untracked };
	}

	/**
	 * A file that is gone and a new file whose name differs only in case are
	 * one file, whatever is in it: to the server the two spellings are one
	 * path, and so they are to the file systems of macOS, Windows and phones.
	 */
	private async findRespelled(
		missing: Entry[],
		untracked: Set<string>,
		listed: Map<string, FileStat>,
		status: Map<string, LocalStatus>,
	): Promise<void> {
		if (missing.length === 0 || untracked.size === 0) return;
		const spelled = new Map<string, string[]>();
		for (const path of untracked) {
			const key = normalisePath(path);
			spelled.set(key, [...(spelled.get(key) ?? []), path]);
		}
		for (const entry of missing) {
			const found = spelled.get(normalisePath(entry.at ?? entry.path)) ?? [];
			const to = found[0];
			const stat = to === undefined ? undefined : listed.get(to);
			if (found.length !== 1 || to === undefined || !stat) continue;
			spelled.delete(normalisePath(to));
			const same = await this.matches(entry, stat);
			// `matches` may have noted a new time for the file.
			await this.setEntry({ ...(this.entries.get(entry.id) ?? entry), at: to });
			untracked.delete(to);
			status.set(entry.id, { kind: "moved", to, modified: !same });
		}
	}

	/**
	 * A file that is gone and a new file with the same content are one file
	 * that was renamed, for example while Obsidian was closed.
	 */
	private async findRenames(
		missing: Entry[],
		untracked: Set<string>,
		listed: Map<string, FileStat>,
		status: Map<string, LocalStatus>,
	): Promise<void> {
		if (missing.length === 0 || untracked.size === 0) return;
		const sizes = new Set(missing.map((entry) => entry.size));
		const byTag = new Map<string, string[]>();
		for (const path of untracked) {
			const stat = listed.get(path);
			if (!stat || stat.size === 0 || !sizes.has(stat.size)) continue;
			const tag = await this.keys.contentTag(await this.fs.read(path));
			byTag.set(tag, [...(byTag.get(tag) ?? []), path]);
		}
		const wanted = new Map<string, number>();
		for (const entry of missing) wanted.set(entry.tag, (wanted.get(entry.tag) ?? 0) + 1);

		for (const entry of missing) {
			const candidates = byTag.get(entry.tag) ?? [];
			// Only when there is no doubt which file became which.
			if (candidates.length !== 1 || wanted.get(entry.tag) !== 1) continue;
			const to = candidates[0]!;
			await this.setEntry({ ...entry, at: to });
			untracked.delete(to);
			status.set(entry.id, { kind: "moved", to, modified: false });
		}
	}

	/** The status of one file right now, in case it changed since the scan. */
	private async recheck(entry: Entry, scan: Scan): Promise<LocalStatus> {
		const known = scan.status.get(entry.id) ?? CLEAN;
		if (known.kind !== "clean") return known;
		const stat = await this.fs.stat(entry.at ?? entry.path);
		if (!stat) return { kind: "missing" };
		return (await this.matches(entry, stat)) ? CLEAN : { kind: "modified" };
	}

	/** A path next to `path` that is not in use, for a conflict copy. */
	private async freePath(path: string): Promise<string> {
		for (let attempt = 1; ; attempt++) {
			const candidate = conflictPath(path, this.options.deviceName, this.now(), attempt);
			if (!this.where.has(candidate) && !(await this.fs.stat(candidate))) return candidate;
		}
	}

	/**
	 * The name of the file that is at `path` on this device, or null if there
	 * is none. Where the file system ignores case (macOS, Windows, phones) the
	 * file can be spelled differently from `path`, and it may be a synced file
	 * that the engine knows under that other spelling.
	 */
	private async nameOf(path: string, scan: Scan): Promise<string | null> {
		if (!(await this.fs.stat(path))) return null;
		if (scan.untracked.has(path)) return path;
		// A synced file that is gone is not what is at its path now.
		const id = this.where.get(path);
		if (id !== undefined && scan.status.get(id)?.kind !== "missing") return path;
		// Rare from here on, so looking through every file is fine.
		const files = await this.fs.list();
		if (files.some((file) => file.path === path)) return path;
		const key = normalisePath(path);
		return files.find((file) => normalisePath(file.path) === key)?.path ?? path;
	}

	/**
	 * Moves whatever is at `path` aside, so another file can take the path.
	 * Not the file named `except`: that is the one about to be renamed to
	 * `path`, when only the case of its name changes.
	 */
	private async vacate(path: string, scan: Scan, except?: string): Promise<void> {
		const name = await this.nameOf(path, scan);
		if (name === null || name === except) return;
		const aside = await this.freePath(path);
		await this.fs.rename(name, aside);
		const id = this.where.get(name);
		const entry = id ? this.entries.get(id) : undefined;
		if (entry) {
			const before = scan.status.get(entry.id);
			const modified = before?.kind === "modified" || (before?.kind === "moved" && before.modified);
			await this.setEntry({ ...entry, at: aside });
			scan.status.set(entry.id, { kind: "moved", to: aside, modified: modified ?? false });
		} else {
			scan.untracked.delete(name);
			scan.untracked.add(aside);
		}
		this.log(`moved ${name} aside to ${aside}`);
	}

	/** Saves this device's version of a file next to it and notes the conflict. */
	private async keepCopy(path: string, mine: Bytes, scan: Scan, report: SyncReport): Promise<void> {
		const copy = await this.freePath(path);
		await this.fs.write(copy, mine);
		scan.untracked.add(copy);
		const note: ConflictNote = { path, copy, time: this.now() };
		this.conflictNotes.push(note);
		report.conflicts.push(note);
		await this.store.addConflict(note);
		this.log(`conflict in ${path}: this device's version is kept as ${copy}`);
	}

	// Pulling

	private async fetch(record: { id: string; blob: string | null }): Promise<Bytes> {
		if (!record.blob) throw new Error("the server sent a file without content");
		return this.keys.decryptBlob(record.id, await this.remote.download(record.blob));
	}

	/** Applies everything that changed on the server. Returns how many changes were applied. */
	private async pull(scan: Scan, report: SyncReport): Promise<number> {
		let applied = 0;
		// The sequence number is only moved past changes that were applied, so a
		// failed one is fetched again next time.
		let failedAt: number | null = null;
		for (let since = this.seq; ; ) {
			const page = await this.remote.changes(since);
			let done = 0;
			for (const record of page.changes) {
				this.options.onProgress?.({ phase: "pulling", done: done++, total: page.changes.length });
				try {
					if (await this.applyRemote(record, scan, report)) applied++;
				} catch (error) {
					failedAt ??= record.seq;
					report.errors.push(`Could not apply a change from the server: ${describe(error)}`);
				}
			}
			since = page.next;
			const safe = failedAt === null ? since : Math.min(since, failedAt - 1);
			if (safe > this.seq) {
				this.seq = safe;
				await this.store.setSeq(safe);
			}
			if (!page.more) break;
		}
		report.pulled += applied;
		return applied;
	}

	/** Applies one version from the server. Returns false if there was nothing to do. */
	private async applyRemote(record: RemoteRecord, scan: Scan, report: SyncReport): Promise<boolean> {
		const entry = this.entries.get(record.id);
		if (entry && record.version <= entry.version) return false;
		const meta = await this.keys.decryptMeta(record.id, record.meta);

		if (!entry) {
			if (record.deleted || this.excluded(meta.path)) return false;
			if (!(await this.allowed(meta.path))) return false;
			if (await this.install(record, meta, scan, report)) report.changed.push(meta.path);
			return true;
		}
		const here = entry.at ?? entry.path;
		if (this.excluded(here) || !(await this.allowed(here))) return false;

		const status = await this.recheck(entry, scan);
		const edited = status.kind === "modified" || (status.kind === "moved" && status.modified);
		const pathChanged = !record.deleted && meta.path !== entry.path;
		// Moved, on another device, to where this device may not write: to this
		// device the file is gone, as if it had been deleted there.
		const out = pathChanged && !(await this.allowed(meta.path));

		if (record.deleted || out) {
			if (status.kind === "missing") {
				await this.dropEntry(entry);
			} else if (!edited) {
				await this.fs.remove(here);
				await this.dropEntry(entry);
				report.changed.push(here);
				if (out) this.log(`${here} was moved to ${meta.path} on another device, which is not synced here: it is removed from this device`);
			} else if (out) {
				// Edited here meanwhile: the edit stays, as a file of its own.
				await this.dropEntry(entry);
				scan.untracked.add(here);
				this.log(`${here} was moved to ${meta.path} on another device, which is not synced here: this device's version stays as a new file`);
			} else {
				// Edited here after the version that was deleted elsewhere: the
				// edit wins. With no tag the file counts as changed and is pushed.
				await this.setEntry({ ...entry, version: record.version, tag: "", blob: "" });
				scan.status.set(entry.id, status);
			}
			return true;
		}

		const contentChanged = record.blob !== entry.blob;
		let target = meta.path;
		let dirty = false;

		if (status.kind === "missing") {
			// Deleted here, changed elsewhere: the change wins and the file comes back.
			if (!(await this.allowed(target))) return false;
			await this.vacate(target, scan);
			await this.fs.write(target, await this.fetch(record), meta.mtime);
		} else {
			// A rename made here stays, unless the file was renamed elsewhere too.
			if (status.kind === "moved" && !pathChanged) target = here;
			if (here !== target) {
				await this.vacate(target, scan, here);
				await this.fs.rename(here, target);
			}
			if (!contentChanged) dirty = edited;
			else if (edited) dirty = await this.settle(entry, target, record, meta, scan, report);
			else await this.fs.write(target, await this.fetch(record), meta.mtime);
		}

		const stat = await this.fs.stat(target);
		if (!stat) throw new Error(`${target} disappeared while it was being synced`);
		// A held file was not written to, whatever the server has now.
		const untouched = dirty && this.held.has(target);
		if ((pathChanged || contentChanged || status.kind === "missing") && !untouched) report.changed.push(target);
		await this.setEntry({
			id: record.id,
			path: meta.path,
			at: target,
			version: record.version,
			tag: meta.tag,
			blob: record.blob ?? "",
			// Without a matching time and size the next scan compares the content.
			mtime: dirty ? -1 : stat.mtime,
			size: dirty ? -1 : stat.size,
		});
		if (target !== meta.path) scan.status.set(record.id, { kind: "moved", to: target, modified: dirty });
		else scan.status.set(record.id, dirty ? { kind: "modified" } : CLEAN);
		return true;
	}

	/**
	 * Brings a file to this device that it does not have yet. Returns whether
	 * that wrote to the device: not if the file was already there as it is on
	 * the server, or is kept as it is here.
	 */
	private async install(record: RemoteRecord, meta: Meta, scan: Scan, report: SyncReport): Promise<boolean> {
		const path = meta.path;
		const clean = async (stat: FileStat): Promise<void> => {
			await this.setEntry({
				id: record.id,
				path,
				version: record.version,
				tag: meta.tag,
				blob: record.blob ?? "",
				mtime: stat.mtime,
				size: stat.size,
			});
			scan.untracked.delete(path);
			scan.status.set(record.id, CLEAN);
		};

		// The file in the way may be spelled differently where case is ignored.
		const name = await this.nameOf(path, scan);
		if (name !== null && name !== path && !this.where.has(name)) {
			// Not synced yet: it takes the spelling of the file it meets.
			await this.fs.rename(name, path);
			scan.untracked.delete(name);
			scan.untracked.add(path);
		}
		const occupant = name === null ? null : await this.fs.stat(path);
		if (occupant && name !== null && this.where.has(name)) {
			await this.vacate(path, scan);
		} else if (occupant) {
			// A file was made at the same path on this device and on another.
			const mine = await this.fs.read(path);
			if ((await this.keys.contentTag(mine)) === meta.tag) {
				await clean(occupant);
				return false;
			}
			const edit = async (): Promise<boolean> => {
				// With a time and size that match nothing, the next scan sees an edit.
				await clean({ path, mtime: -1, size: -1 });
				scan.status.set(record.id, { kind: "modified" });
				return false;
			};
			const theirs = await this.fetch(record);
			// Theirs is empty: treat this device's file as an edit of it.
			if (theirs.length === 0 && mine.length > 0) return edit();
			if (mine.length > 0) {
				if (this.options.takeTheirs?.(path)) {
					await this.options.stash?.(path, mine);
					this.log(`${path} differs from the server's, which was taken`);
				} else if (this.options.holdOnConflict?.(path)) {
					// The entry follows the server's version, and the file counts as changed here.
					await this.hold(path, "first", report);
					return edit();
				} else {
					await this.keepCopy(path, mine, scan, report);
				}
			}
			await clean(await this.fs.write(path, theirs, meta.mtime));
			return true;
		}
		await clean(await this.fs.write(path, await this.fetch(record), meta.mtime));
		return true;
	}

	/**
	 * A file changed both here and on the server. Merges text when the changes
	 * do not overlap, otherwise keeps this device's version as a copy. Returns
	 * whether the file now differs from the server's version.
	 */
	private async settle(
		entry: Entry,
		path: string,
		record: RemoteRecord,
		meta: Meta,
		scan: Scan,
		report: SyncReport,
	): Promise<boolean> {
		const mine = await this.fs.read(path);
		if ((await this.keys.contentTag(mine)) === meta.tag) return false;
		if (this.held.has(path)) return true;
		if (this.options.takeTheirs?.(path)) {
			await this.options.stash?.(path, mine);
			await this.fs.write(path, await this.fetch(record), meta.mtime);
			this.log(`${path} changed on two devices: the server's was taken`);
			return false;
		}
		if (this.options.holdOnConflict?.(path)) {
			await this.hold(path, "both", report);
			return true;
		}
		const theirs = await this.fetch(record);

		if (isMergeable(path)) {
			const base = await this.fetchBase(entry);
			const baseText = base ? decode(base) : null;
			const mineText = decode(mine);
			const theirText = decode(theirs);
			if (baseText !== null && mineText !== null && theirText !== null) {
				const merged = mergeText(baseText, mineText, theirText);
				if (merged.clean) {
					const data = utf8(merged.text);
					if (sameBytes(data, theirs)) {
						await this.fs.write(path, theirs, meta.mtime);
						return false;
					}
					if (!sameBytes(data, mine)) {
						await this.options.stash?.(path, mine);
						await this.fs.write(path, data);
					}
					this.log(`merged changes from another device into ${path}`);
					return true;
				}
			}
		}

		await this.keepCopy(path, mine, scan, report);
		await this.fs.write(path, theirs, meta.mtime);
		return false;
	}

	/** The content both sides started from, if the server still has it. */
	private async fetchBase(entry: Entry): Promise<Bytes | null> {
		if (!entry.blob) return null;
		try {
			return await this.fetch(entry);
		} catch {
			return null;
		}
	}

	// Pushing

	/** Pushes what changed on this device. Returns whether another round is needed. */
	private async push(scan: Scan, options: SyncOptions, report: SyncReport): Promise<boolean> {
		let deletions: Entry[] = [];
		const writes: { entry: Entry | null; path: string }[] = [];
		for (const entry of [...this.entries.values()]) {
			const status = scan.status.get(entry.id);
			const here = entry.at ?? entry.path;
			if (!status || status.kind === "clean" || this.excluded(here)) continue;
			// Looked at now: a file that is gone, or that differs, may be one whose
			// folder was swapped for a link since the scan.
			if (!(await this.allowed(here))) continue;
			// Held files stay as they are on both sides.
			if (this.held.has(here)) continue;
			if (status.kind === "modified" && (await this.options.holdEdit?.(here))) {
				await this.hold(here, "unloaded", report);
				continue;
			}
			if (status.kind === "missing") deletions.push(entry);
			else writes.push({ entry, path: status.kind === "moved" ? status.to : entry.path });
		}
		for (const path of scan.untracked) writes.push({ entry: null, path });

		const many = deletions.length >= MASS_DELETE_MIN && deletions.length > this.entries.size * MASS_DELETE_SHARE;
		if (many && !options.allowMassDelete) {
			report.heldDeletes = deletions.length;
			deletions = [];
		}

		const total = deletions.length + writes.length;
		let done = 0;
		let again = false;
		let batch: Prepared[] = [];
		const flush = async (): Promise<void> => {
			if (batch.length === 0) return;
			const sent = batch;
			batch = [];
			const results = await this.remote.push(sent.map((item) => item.change));
			for (let i = 0; i < sent.length; i++) {
				const result = results[i];
				if (!result) throw new Error("the server answered with fewer results than changes");
				if (await this.finish(sent[i]!, result, scan, report)) again = true;
			}
		};
		const add = async (prepared: Prepared | null): Promise<void> => {
			this.options.onProgress?.({ phase: "pushing", done: done++, total });
			if (prepared) batch.push(prepared);
			if (batch.length >= BATCH_SIZE) await flush();
		};

		// Deletions first: they free paths that renames in the same batch may want.
		for (const entry of deletions) await add(await this.prepareDelete(entry));
		for (const write of writes) {
			try {
				await add(await this.prepareWrite(write.entry, write.path, report));
			} catch (error) {
				report.errors.push(`Could not upload ${write.path}: ${describe(error)}`);
			}
		}
		await flush();
		return again;
	}

	private async prepareDelete(entry: Entry): Promise<Prepared> {
		const meta: Meta = { path: entry.path, mtime: this.now(), size: 0, tag: entry.tag };
		return {
			entry,
			after: null,
			change: {
				id: entry.id,
				base_version: entry.version,
				deleted: true,
				path_tag: await this.keys.pathTag(entry.path),
				meta: await this.keys.encryptMeta(entry.id, meta),
			},
		};
	}

	private async prepareWrite(entry: Entry | null, path: string, report: SyncReport): Promise<Prepared | null> {
		// Asked again for every file: sending many can take long.
		if (!(await this.allowed(path))) return null;
		const stat = await this.fs.stat(path);
		if (!stat) return null;
		const limit = this.options.maxFileSize?.();
		if (limit !== undefined && sealedSize(stat.size) > limit) {
			if (!this.warned.has(path)) report.errors.push(`${path} is larger than the server allows and is not synced.`);
			this.warned.add(path);
			return null;
		}

		const data = await this.fs.read(path);
		const tag = await this.keys.contentTag(data);
		if (entry && tag === entry.tag && path === entry.path) {
			// Nothing changed after all.
			await this.setEntry({ ...entry, mtime: stat.mtime, size: stat.size });
			return null;
		}

		const id = entry?.id ?? newId();
		let blob = entry && tag === entry.tag ? entry.blob : "";
		if (!blob) blob = await this.remote.upload(await this.keys.encryptBlob(id, data));
		const meta: Meta = { path, mtime: stat.mtime, size: data.length, tag };
		return {
			entry,
			after: { id, path, tag, blob, mtime: stat.mtime, size: stat.size },
			change: {
				id,
				base_version: entry?.version ?? 0,
				path_tag: await this.keys.pathTag(path),
				meta: await this.keys.encryptMeta(id, meta),
				blob,
				size: sealedSize(data.length),
			},
		};
	}

	/** Handles the server's answer to one change. Returns whether another round is needed. */
	private async finish(prepared: Prepared, result: PushResult, scan: Scan, report: SyncReport): Promise<boolean> {
		const { entry, after, change } = prepared;
		const accept = async (version: number): Promise<void> => {
			if (after) await this.setEntry({ ...after, version });
			else if (entry) await this.dropEntry(entry);
			if (after) scan.untracked.delete(after.path);
			scan.status.set(change.id, CLEAN);
			report.pushed++;
			if (after) report.sent.push(after.path);
		};

		switch (result.status) {
			case "ok":
				await accept(result.version);
				// Sequence numbers have no gaps: when ours is the next one, there
				// is nothing in between left to pull.
				if (result.seq === this.seq + 1) {
					this.seq = result.seq;
					await this.store.setSeq(this.seq);
				}
				return false;

			case "conflict": {
				const current = result.current;
				if (!current) {
					// The server does not have this file at all. Offer it as new.
					if (!after && entry) await this.dropEntry(entry);
					else if (entry) await this.setEntry({ ...entry, version: 0, tag: "", blob: "" });
					return after !== null;
				}
				// The answer to an earlier push was lost: this is our own change.
				if (current.meta === change.meta && (current.blob ?? undefined) === change.blob) {
					await accept(current.version);
					return false;
				}
				if (await this.applyRemote(current, scan, report)) report.pulled++;
				return true;
			}

			case "path_taken": {
				const other = this.entries.get(result.other.id);
				if (!other || other.version < result.other.version) {
					// A file this device has not pulled yet has the path.
					if (await this.applyRemote(result.other, scan, report)) report.pulled++;
					return true;
				}
				const pending = scan.status.get(other.id);
				if (pending && pending.kind !== "clean") return true;
				// Two files really want the same path. This one steps aside.
				if (after) await this.vacate(after.path, scan);
				return true;
			}

			case "invalid":
				report.errors.push(`The server refused a change to ${after?.path ?? entry?.path}: ${result.message}`);
				// A blob the server does not have is uploaded again next time.
				if (entry && after) await this.setEntry({ ...entry, blob: "", tag: "" });
				return false;
		}
	}
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
