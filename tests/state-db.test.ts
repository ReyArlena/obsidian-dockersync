import { expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";

import { Entry } from "../src/core/types";
import { IdbStore } from "../src/obsidian/state-db";

const entry = (id: string, path: string): Entry => ({ id, path, version: 1, tag: "t", blob: "b", mtime: 5, size: 3 });

test("the sync state is kept across restarts", async () => {
	const factory = new IDBFactory();
	let store = await IdbStore.open("state", factory);
	expect(await store.load()).toEqual({ seq: 0, entries: [], conflicts: [] });

	await store.setSeq(42);
	await store.putEntry(entry("a", "a.md"));
	await store.putEntry(entry("b", "b.md"));
	await store.putEntry({ ...entry("a", "renamed.md"), version: 2, at: "here.md" });
	await store.deleteEntry("b");
	await store.addConflict({ path: "a.md", copy: "a (conflict).md", time: 1 });
	await store.addConflict({ path: "c.md", copy: "c (conflict).md", time: 2 });
	await store.removeConflict("c (conflict).md");
	store.close();

	store = await IdbStore.open("state", factory);
	expect(await store.load()).toEqual({
		seq: 42,
		entries: [{ ...entry("a", "renamed.md"), version: 2, at: "here.md" }],
		conflicts: [{ path: "a.md", copy: "a (conflict).md", time: 1 }],
	});

	// Another copy of the vault has its own state.
	const other = await IdbStore.open("other", factory);
	expect((await other.load()).entries).toEqual([]);
	other.close();

	await store.clear();
	expect(await store.load()).toEqual({ seq: 0, entries: [], conflicts: [] });
	store.close();
});
