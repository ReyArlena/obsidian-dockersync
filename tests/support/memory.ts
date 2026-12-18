// In-memory versions of what the engine needs, so that sync between several
// devices can be tested without Obsidian and without a server.

import { Bytes, fromUtf8, toHex, utf8 } from "../../src/crypto/bytes";
import {
	ChangesPage,
	ConflictNote,
	HeldFile,
	Entry,
	FileStat,
	PushChange,
	PushResult,
	Remote,
	RemoteRecord,
	StateStore,
	StoredState,
	VaultFs,
} from "../../src/core/types";

/** A clock that never returns the same time twice, shared by the devices of a test. */
export class Clock {
	private time = 1_765_000_000_000;

	now = (): number => {
		this.time += 1;
		return this.time;
	};

	advance(ms: number): void {
		this.time += ms;
	}
}

export class MemoryFs implements VaultFs {
	readonly files = new Map<string, { data: Bytes; mtime: number }>();
	/** Paths removed through `remove`, as a trash would keep them. */
	readonly trash: string[] = [];
	/** Operations the engine performed, to check that it does no needless work. */
	writes = 0;

	/**
	 * Acts like the file systems of macOS, Windows and phones: `Note.md` and
	 * `note.md` are one file, which keeps the name it was given.
	 */
	ignoreCase = false;

	constructor(private readonly clock: Clock) {}

	/** The name the file at `path` really has, if there is one. */
	private actual(path: string): string | undefined {
		if (this.files.has(path)) return path;
		if (!this.ignoreCase) return undefined;
		const wanted = path.toLowerCase();
		for (const name of this.files.keys()) if (name.toLowerCase() === wanted) return name;
		return undefined;
	}

	list(): Promise<FileStat[]> {
		return Promise.resolve([...this.files.keys()].map((path) => this.statNow(path)!));
	}

	stat(path: string): Promise<FileStat | null> {
		return Promise.resolve(this.statNow(path));
	}

	read(path: string): Promise<Bytes> {
		const file = this.files.get(this.actual(path) ?? path);
		if (!file) return Promise.reject(new Error(`no such file: ${path}`));
		return Promise.resolve(file.data.slice());
	}

	write(path: string, data: Bytes, mtime?: number): Promise<FileStat> {
		this.writes++;
		this.files.set(this.actual(path) ?? path, { data: data.slice(), mtime: mtime ?? this.clock.now() });
		return Promise.resolve(this.statNow(path)!);
	}

	remove(path: string): Promise<void> {
		const name = this.actual(path);
		if (name === undefined) return Promise.reject(new Error(`no such file: ${path}`));
		this.files.delete(name);
		this.trash.push(name);
		return Promise.resolve();
	}

	rename(from: string, to: string): Promise<void> {
		const name = this.actual(from);
		const file = name === undefined ? undefined : this.files.get(name);
		if (name === undefined || !file) return Promise.reject(new Error(`no such file: ${from}`));
		const taken = this.actual(to);
		// Changing only the case of a name is a rename like any other.
		if (taken !== undefined && taken !== name) return Promise.reject(new Error(`already exists: ${to}`));
		this.files.delete(name);
		this.files.set(to, file);
		return Promise.resolve();
	}

	private statNow(path: string): FileStat | null {
		const file = this.files.get(this.actual(path) ?? path);
		return file ? { path, mtime: file.mtime, size: file.data.length } : null;
	}

	// What a person does to the vault.

	put(path: string, text: string): void {
		this.files.set(this.actual(path) ?? path, { data: utf8(text), mtime: this.clock.now() });
	}

	text(path: string): string | undefined {
		const file = this.files.get(path);
		return file ? fromUtf8(file.data) : undefined;
	}

	delete(path: string): void {
		this.files.delete(path);
	}

	move(from: string, to: string): void {
		const file = this.files.get(from);
		const taken = this.actual(to);
		if (!file || (taken !== undefined && taken !== from)) throw new Error(`cannot move ${from} to ${to}`);
		this.files.delete(from);
		this.files.set(to, file);
	}

	/** Every file and its text, sorted by path. */
	snapshot(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const path of [...this.files.keys()].sort()) out[path] = fromUtf8(this.files.get(path)!.data);
		return out;
	}
}

export class MemoryStore implements StateStore {
	state: StoredState = { seq: 0, entries: [], conflicts: [], held: [] };

	load(): Promise<StoredState> {
		return Promise.resolve(structuredClone(this.state));
	}

	setSeq(seq: number): Promise<void> {
		this.state.seq = seq;
		return Promise.resolve();
	}

	putEntry(entry: Entry): Promise<void> {
		this.state.entries = this.state.entries.filter((other) => other.id !== entry.id);
		this.state.entries.push(structuredClone(entry));
		return Promise.resolve();
	}

	deleteEntry(id: string): Promise<void> {
		this.state.entries = this.state.entries.filter((entry) => entry.id !== id);
		return Promise.resolve();
	}

	addConflict(conflict: ConflictNote): Promise<void> {
		this.state.conflicts.push(conflict);
		return Promise.resolve();
	}

	removeConflict(copy: string): Promise<void> {
		this.state.conflicts = this.state.conflicts.filter((note) => note.copy !== copy);
		return Promise.resolve();
	}

	putHeld(held: HeldFile): Promise<void> {
		this.state.held = this.state.held.filter((other) => other.path !== held.path);
		this.state.held.push(held);
		return Promise.resolve();
	}

	removeHeld(path: string): Promise<void> {
		this.state.held = this.state.held.filter((held) => held.path !== path);
		return Promise.resolve();
	}
}

/**
 * A server in memory that follows the rules of docs/PROTOCOL.md: a push is
 * accepted only on the version the client saw, and two live files cannot
 * share a path tag.
 */
export class MemoryServer {
	seq = 0;
	readonly files = new Map<string, RemoteRecord>();
	readonly history = new Map<string, RemoteRecord[]>();
	readonly blobs = new Map<string, Bytes>();
	pageSize = 1000;
	uploads = 0;

	/** A connection to this server for one device. */
	remote(device: number): MemoryRemote {
		return new MemoryRemote(this, device);
	}

	/** Forgets old versions, as the server does after the history period. */
	pruneHistory(): void {
		const kept = new Set<string>();
		for (const [id, record] of this.files) {
			this.history.set(id, [record]);
			if (record.blob) kept.add(record.blob);
		}
		for (const hash of [...this.blobs.keys()]) if (!kept.has(hash)) this.blobs.delete(hash);
	}
}

export class MemoryRemote implements Remote {
	/** Set to make every call fail, as when the network is down. */
	offline = false;
	/** Called before each push, to let a test slip another device's change in. */
	beforePush: (() => Promise<void>) | null = null;
	/** Makes the next push succeed on the server but fail for the caller. */
	loseNextAnswer = false;

	constructor(
		private readonly server: MemoryServer,
		private readonly device: number,
	) {}

	private check(): void {
		if (this.offline) throw new Error("offline");
	}

	changes(since: number): Promise<ChangesPage> {
		this.check();
		const all = [...this.server.files.values()].filter((r) => r.seq > since).sort((a, b) => a.seq - b.seq);
		const changes = all.slice(0, this.server.pageSize);
		const next = changes.length > 0 ? changes[changes.length - 1]!.seq : Math.min(since, this.server.seq);
		return Promise.resolve(structuredClone({ changes, next, head: this.server.seq, more: all.length > changes.length }));
	}

	async push(changes: PushChange[]): Promise<PushResult[]> {
		this.check();
		if (this.beforePush) {
			const hook = this.beforePush;
			this.beforePush = null;
			await hook();
		}
		const results = this.applyBatch(changes);
		if (this.loseNextAnswer) {
			this.loseNextAnswer = false;
			throw new Error("connection lost");
		}
		return structuredClone(results);
	}

	/** As the real server does it: one by one, except that files which trade paths go together. */
	private applyBatch(changes: PushChange[]): PushResult[] {
		const { server } = this;
		const results = changes.map((change) => this.apply(change));
		const blocked = (): number[] => results.flatMap((result, index) => (result.status === "path_taken" ? [index] : []));
		// A path may have come free further down the list.
		for (let progress = true; progress; ) {
			progress = false;
			for (const index of blocked()) {
				results[index] = this.apply(changes[index]!);
				progress ||= results[index].status === "ok";
			}
		}
		let ring = blocked();
		for (;;) {
			for (let before = -1; before !== ring.length; ) {
				before = ring.length;
				const ids = new Set(ring.map((index) => changes[index]!.id));
				ring = ring.filter((index) => {
					const result = results[index]!;
					return result.status === "path_taken" && ids.has(result.other.id);
				});
			}
			if (ring.length < 2) return results;
			const saved = { files: new Map(server.files), history: new Map(server.history), seq: server.seq };
			for (const index of ring) {
				const id = changes[index]!.id;
				server.files.set(id, { ...server.files.get(id)!, path_tag: `moving ${id}` });
			}
			const outcomes = ring.map((index) => this.apply(changes[index]!));
			if (outcomes.every((outcome) => outcome.status === "ok")) {
				ring.forEach((index, at) => (results[index] = outcomes[at]!));
				return results;
			}
			server.files.clear();
			for (const [id, record] of saved.files) server.files.set(id, record);
			server.history.clear();
			for (const [id, records] of saved.history) server.history.set(id, records);
			server.seq = saved.seq;
			ring = ring.filter((_, at) => outcomes[at]!.status === "ok");
		}
	}

	private apply(change: PushChange): PushResult {
		const { server } = this;
		const id = change.id;
		const current = server.files.get(id) ?? null;
		if (change.base_version !== (current?.version ?? 0)) return { status: "conflict", id, current };
		if (!current && change.deleted) return { status: "invalid", id, message: "cannot delete a file the server does not have" };
		if (!change.deleted) {
			if (!change.blob || !server.blobs.has(change.blob)) {
				return { status: "invalid", id, message: "blob has not been uploaded" };
			}
			const other = [...server.files.values()].find((r) => !r.deleted && r.id !== id && r.path_tag === change.path_tag);
			if (other) return { status: "path_taken", id, other };
		}
		const record: RemoteRecord = {
			id,
			version: (current?.version ?? 0) + 1,
			seq: ++server.seq,
			deleted: change.deleted ?? false,
			path_tag: change.path_tag,
			meta: change.meta,
			blob: change.deleted ? null : change.blob!,
			size: change.size ?? 0,
			device: this.device,
			time: Date.now(),
		};
		server.files.set(id, record);
		server.history.set(id, [record, ...(server.history.get(id) ?? [])]);
		return { status: "ok", id, version: record.version, seq: record.seq };
	}

	async upload(blob: Bytes): Promise<string> {
		this.check();
		const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", blob)));
		this.server.blobs.set(hash, blob.slice());
		this.server.uploads++;
		return hash;
	}

	download(hash: string): Promise<Bytes> {
		this.check();
		const blob = this.server.blobs.get(hash);
		return blob ? Promise.resolve(blob.slice()) : Promise.reject(new Error("blob not found"));
	}

	versions(fileId: string): Promise<RemoteRecord[]> {
		this.check();
		return Promise.resolve(structuredClone(this.server.history.get(fileId) ?? []));
	}
}
