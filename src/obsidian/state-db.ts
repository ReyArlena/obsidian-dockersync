// The sync state of this device, in IndexedDB. It is local to the device and
// never synced. Losing it is safe: the next sync finds that the files already
// match and adopts them again.

import { ConflictNote, Entry, HeldFile, StateStore, StoredState } from "../core/types";

const ENTRIES = "entries";
const CONFLICTS = "conflicts";
const META = "meta";
const HELD = "held";

function done<T>(request: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error ?? new Error("the local database failed"));
	});
}

export class IdbStore implements StateStore {
	private constructor(private readonly db: IDBDatabase) {}

	static async open(name: string, factory: IDBFactory = indexedDB): Promise<IdbStore> {
		const request = factory.open(name, 2);
		request.onupgradeneeded = () => {
			const db = request.result;
			const has = (store: string): boolean => db.objectStoreNames.contains(store);
			if (!has(ENTRIES)) db.createObjectStore(ENTRIES, { keyPath: "id" });
			if (!has(CONFLICTS)) db.createObjectStore(CONFLICTS, { keyPath: "copy" });
			if (!has(META)) db.createObjectStore(META);
			// Added with the second version of the database.
			if (!has(HELD)) db.createObjectStore(HELD, { keyPath: "path" });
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
		const held = (await done(this.store(HELD, "readonly").getAll())) as HeldFile[];
		return { seq: seq ?? 0, entries, conflicts, held };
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

	async putHeld(held: HeldFile): Promise<void> {
		await done(this.store(HELD, "readwrite").put(held));
	}

	async removeHeld(path: string): Promise<void> {
		await done(this.store(HELD, "readwrite").delete(path));
	}

	/** Forgets everything, for when the device is connected to another vault. */
	async clear(): Promise<void> {
		for (const name of [ENTRIES, CONFLICTS, META, HELD]) await done(this.store(name, "readwrite").clear());
	}
}
