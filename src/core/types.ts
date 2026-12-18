// What the sync engine needs from the outside world. The engine itself has no
// knowledge of Obsidian or of HTTP, so it can be tested with in-memory
// versions of these.

import { Bytes } from "../crypto/bytes";

export interface FileStat {
	path: string;
	/** Modified time in milliseconds since the Unix epoch. */
	mtime: number;
	size: number;
}

/** The files of a vault. Paths use `/` and are relative to the vault. */
export interface VaultFs {
	/** Every file that may be synced. */
	list(): Promise<FileStat[]>;
	stat(path: string): Promise<FileStat | null>;
	read(path: string): Promise<Bytes>;
	/** Creates or replaces a file, and the folders above it. */
	write(path: string, data: Bytes, mtime?: number): Promise<FileStat>;
	/** Removes a file in the way the user chose for deletions (trash). */
	remove(path: string): Promise<void>;
	/** Moves a file. The target does not exist. */
	rename(from: string, to: string): Promise<void>;
}

/** What this device knows about a file as of its last sync. */
export interface Entry {
	id: string;
	/** Path of the file on the server, as of `version`. */
	path: string;
	/** Where the file is on this device, if it was renamed here and that is not pushed yet. */
	at?: string;
	/** Version on the server that the local file is based on. */
	version: number;
	/** Content tag of that version. */
	tag: string;
	/** Blob of that version. */
	blob: string;
	/** Modified time and size of the local file when it last matched. */
	mtime: number;
	size: number;
}

/** A conflict that was settled by keeping both versions. */
export interface ConflictNote {
	/** The file that now holds the version from the other device. */
	path: string;
	/** The file that holds the version of this device. */
	copy: string;
	time: number;
}

/**
 * A file that differs between this device and the server and waits for the
 * person to say which version is kept. Until then neither side is touched.
 */
export interface HeldFile {
	path: string;
	time: number;
	/**
	 * How it came about: the file was met on both sides for the first time,
	 * it changed on both sides, or it changed here while the app had not
	 * loaded the server's version yet.
	 */
	why: "first" | "both" | "unloaded";
}

export interface StoredState {
	seq: number;
	entries: Entry[];
	conflicts: ConflictNote[];
	held: HeldFile[];
}

/** Sync state that survives a restart. Local to the device, never synced. */
export interface StateStore {
	load(): Promise<StoredState>;
	setSeq(seq: number): Promise<void>;
	putEntry(entry: Entry): Promise<void>;
	deleteEntry(id: string): Promise<void>;
	addConflict(conflict: ConflictNote): Promise<void>;
	removeConflict(copy: string): Promise<void>;
	putHeld(held: HeldFile): Promise<void>;
	removeHeld(path: string): Promise<void>;
}

/** A version of a file as the server reports it. */
export interface RemoteRecord {
	id: string;
	version: number;
	seq: number;
	deleted: boolean;
	path_tag: string;
	meta: string;
	blob: string | null;
	size: number;
	device: number | null;
	time: number;
}

export interface PushChange {
	id: string;
	base_version: number;
	deleted?: boolean;
	path_tag: string;
	meta: string;
	blob?: string;
	size?: number;
}

export type PushResult =
	| { status: "ok"; id: string; version: number; seq: number }
	| { status: "conflict"; id: string; current: RemoteRecord | null }
	| { status: "path_taken"; id: string; other: RemoteRecord }
	| { status: "invalid"; id: string; message: string };

export interface ChangesPage {
	changes: RemoteRecord[];
	next: number;
	head: number;
	more: boolean;
}

/** The server, for one vault. */
export interface Remote {
	changes(since: number): Promise<ChangesPage>;
	push(changes: PushChange[]): Promise<PushResult[]>;
	/** Stores an encrypted file and returns its hash. */
	upload(blob: Bytes): Promise<string>;
	download(hash: string): Promise<Bytes>;
	/** The kept versions of a file, newest first. */
	versions(fileId: string): Promise<RemoteRecord[]>;
}
