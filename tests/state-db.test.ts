import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

import { Entry } from "../src/core/types";
import { IdbStore } from "../src/obsidian/state-db";

const entry = (id: string, path: string): Entry => ({ id, path, version: 1, tag: "t", blob: "b", mtime: 5, size: 3 });

test("the sync state is kept across restarts", async () => {
	const factory = new IDBFactory();
	let store = await IdbStore.open("state", factory);
	expect(await store.load()).toEqual({ seq: 0, entries: [], conflicts: [], held: [] });

	await store.setSeq(42);
	await store.putEntry(entry("a", "a.md"));
	await store.putEntry(entry("b", "b.md"));
	await store.putEntry({ ...entry("a", "renamed.md"), version: 2, at: "here.md" });
	await store.deleteEntry("b");
	await store.addConflict({ path: "a.md", copy: "a (conflict).md", time: 1 });
	await store.addConflict({ path: "c.md", copy: "c (conflict).md", time: 2 });
	await store.removeConflict("c (conflict).md");
	await store.putHeld({ path: ".obsidian/app.json", time: 3, why: "both" });
	await store.putHeld({ path: ".obsidian/hotkeys.json", time: 4, why: "first" });
	await store.removeHeld(".obsidian/hotkeys.json");
	store.close();

	store = await IdbStore.open("state", factory);
	expect(await store.load()).toEqual({
		seq: 42,
		entries: [{ ...entry("a", "renamed.md"), version: 2, at: "here.md" }],
		conflicts: [{ path: "a.md", copy: "a (conflict).md", time: 1 }],
		held: [{ path: ".obsidian/app.json", time: 3, why: "both" }],
	});

	// Another copy of the vault has its own state.
	const other = await IdbStore.open("other", factory);
	expect((await other.load()).entries).toEqual([]);
	other.close();

	await store.clear();
	expect(await store.load()).toEqual({ seq: 0, entries: [], conflicts: [], held: [] });
	store.close();
});

test("a database from before files could be held is taken over", async () => {
	const factory = new IDBFactory();
	// As the first version of the plugin made it.
	await new Promise<void>((resolve, reject) => {
		const request = factory.open("old", 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore("entries", { keyPath: "id" });
			request.result.createObjectStore("conflicts", { keyPath: "copy" });
			request.result.createObjectStore("meta");
		};
		request.onsuccess = () => {
			const db = request.result;
			const write = db.transaction(["entries", "meta"], "readwrite");
			write.objectStore("entries").put(entry("a", "a.md"));
			write.objectStore("meta").put(7, "seq");
			write.oncomplete = () => {
				db.close();
				resolve();
			};
		};
		request.onerror = () => reject(request.error ?? new Error("could not make the old database"));
	});

	const store = await IdbStore.open("old", factory);
	expect(await store.load()).toEqual({ seq: 7, entries: [entry("a", "a.md")], conflicts: [], held: [] });
	await store.putHeld({ path: ".obsidian/app.json", time: 1, why: "both" });
	expect((await store.load()).held).toHaveLength(1);
	store.close();
});
