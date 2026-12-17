// The sync state of this device, in IndexedDB. It is local to the device and
// never synced. Losing it is safe: the next sync finds that the files already
// match and adopts them again.

import { ConflictNote, Entry, StateStore, StoredState } from "../core/types";

const ENTRIES = "entries";
const CONFLICTS = "conflicts";
const META = "meta";

function done<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("the local database failed"));
	});
}

export class IdbStore implements StateStore {
	private constructor(private readonly db: IDBDatabase) {}

	static async open(name: string, factory: IDBFactory = indexedDB): Promise<IdbStore> {
		const request = factory.open(name, 1);
		request.onupgradeneeded = () => {
			const db = request.result;
			db.createObjectStore(ENTRIES, { keyPath: "id" });
			db.createObjectStore(CONFLICTS, { keyPath: "copy" });
			db.createObjectStore(META);
		};
		return new IdbStore(await done(request));
	}

	static async remove(name: string, factory: IDBFactory = indexedDB): Promise<void> {
		await done(factory.deleteDatabase(name));
	}

	close(): void {
		this.db.close();
	}

	private store(name: string, mode: IDBTransactionMode): IDBObjectStore {
		return this.db.transaction(name, mode, { durability: "relaxed" }).objectStore(name);
	}

	async load(): Promise<StoredState> {
		const seq = (await done(this.store(META, "readonly").get("seq"))) as number | undefined;
		const entries = (await done(this.store(ENTRIES, "readonly").getAll())) as Entry[];
		const conflicts = (await done(this.store(CONFLICTS, "readonly").getAll())) as ConflictNote[];
		return { seq: seq ?? 0, entries, conflicts };
	}

	async setSeq(seq: number): Promise<void> {
		await done(this.store(META, "readwrite").put(seq, "seq"));
	}

	async putEntry(entry: Entry): Promise<void> {
		await done(this.store(ENTRIES, "readwrite").put(entry));
	}

	async deleteEntry(id: string): Promise<void> {
		await done(this.store(ENTRIES, "readwrite").delete(id));
	}

	async addConflict(conflict: ConflictNote): Promise<void> {
		await done(this.store(CONFLICTS, "readwrite").put(conflict));
	}

	async removeConflict(copy: string): Promise<void> {
		await done(this.store(CONFLICTS, "readwrite").delete(copy));
	}

	/** Forgets everything, for when the device is connected to another vault. */
	async clear(): Promise<void> {
		for (const name of [ENTRIES, CONFLICTS, META]) await done(this.store(name, "readwrite").clear());
	}
}
