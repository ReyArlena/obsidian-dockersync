import { describe, expect, test } from "bun:test";

import { pair, World } from "./support/devices";

describe("basics", () => {
	test("a new file reaches the other device, with its time", async () => {
		const { a, b } = await pair();
		a.fs.put("Notes/Idea.md", "first");
		const pushed = await a.syncClean();
		expect(pushed).toMatchObject({ pushed: 1, pulled: 0 });
		const pulled = await b.syncClean();
		expect(pulled).toMatchObject({ pushed: 0, pulled: 1 });
		expect(b.fs.snapshot()).toEqual({ "Notes/Idea.md": "first" });
		expect(b.fs.files.get("Notes/Idea.md")!.mtime).toBe(a.fs.files.get("Notes/Idea.md")!.mtime);
	});

	test("a sync with nothing to do does nothing", async () => {
		const { world, a, b } = await pair({ "a.md": "one", "b.md": "two" });
		const uploads = world.server.uploads;
		const writes = a.fs.writes + b.fs.writes;
		for (const device of [a, b, a]) {
			expect(await device.syncClean()).toMatchObject({ pushed: 0, pulled: 0 });
		}
		expect(world.server.uploads).toBe(uploads);
		expect(a.fs.writes + b.fs.writes).toBe(writes);
	});

	test("edits, deletions and renames travel", async () => {
		const { world, a, b } = await pair({ "a.md": "one", "b.md": "two", "c.md": "three" });
		a.fs.put("a.md", "one, edited");
		a.fs.delete("b.md");
		a.fs.move("c.md", "Folder/c.md");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "a.md": "one, edited", "Folder/c.md": "three" });
		expect(b.fs.trash).toEqual(["b.md"]);
	});

	test("a rename does not upload the content again", async () => {
		const { world, a, b } = await pair({ "a.md": "content" });
		const uploads = world.server.uploads;
		a.fs.move("a.md", "renamed.md");
		await world.settle();
		expect(world.server.uploads).toBe(uploads);
		expect(b.fs.snapshot()).toEqual({ "renamed.md": "content" });
		// Still the same file, with its history.
		expect(world.server.files.size).toBe(1);
	});

	test("a rename with an edit is one file when the rename was reported", async () => {
		const { world, a, b } = await pair({ "a.md": "content" });
		a.fs.move("a.md", "renamed.md");
		a.fs.put("renamed.md", "content, edited");
		a.engine.noteRename("a.md", "renamed.md");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "renamed.md": "content, edited" });
		expect(world.server.files.size).toBe(1);
	});

	test("state survives a restart", async () => {
		const { world, a, b } = await pair({ "a.md": "one" });
		await a.restart();
		await b.restart();
		expect(await a.syncClean()).toMatchObject({ pushed: 0, pulled: 0 });
		b.fs.put("a.md", "two");
		await world.settle();
		expect(a.fs.text("a.md")).toBe("two");
	});

	test("changes arrive in pages", async () => {
		const world = new World();
		const a = await world.device("Laptop");
		for (let i = 0; i < 25; i++) a.fs.put(`note ${i}.md`, `text ${i}`);
		await a.syncClean();
		world.server.pageSize = 7;
		const b = await world.device("Phone");
		expect(await b.syncClean()).toMatchObject({ pulled: 25 });
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
	});

	test("excluded paths stay on the device and are not deleted elsewhere when excluded later", async () => {
		const { world, a, b } = await pair({ "keep.md": "kept", "Private/diary.md": "synced before" });
		a.isExcluded = (path) => path.startsWith("Private/");
		a.fs.put("Private/new.md", "never uploaded");
		a.fs.delete("Private/diary.md");
		await world.settle();
		// Removing an excluded file is not a deletion for the other device.
		expect(b.fs.snapshot()).toEqual({ "keep.md": "kept", "Private/diary.md": "synced before" });
		b.fs.put("Private/diary.md", "changed elsewhere");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "keep.md": "kept", "Private/new.md": "never uploaded" });
	});

	test("a folder that is synced again catches up with what it missed", async () => {
		const { world, a, b } = await pair({ "keep.md": "kept\n", "Big/video.md": "old\n" });
		a.isExcluded = (path) => path.startsWith("Big/");
		b.fs.put("Big/video.md", "changed while the laptop left it out\n");
		b.fs.put("Big/new.md", "made while the laptop left it out\n");
		await world.settle();
		expect(a.fs.text("Big/video.md")).toBe("old\n");
		expect(a.fs.text("Big/new.md")).toBeUndefined();

		a.isExcluded = undefined;
		await a.engine.pullEverythingAgain();
		await world.settle();
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		expect(a.fs.text("Big/video.md")).toBe("changed while the laptop left it out\n");
		expect(a.copies()).toEqual([]);
	});
});

describe("both devices changed the same file", () => {
	test("edits to different lines are merged", async () => {
		const { world, a, b } = await pair({ "list.md": "alpha\nbravo\ncharlie\ndelta\n" });
		a.fs.put("list.md", "ALPHA\nbravo\ncharlie\ndelta\n");
		b.fs.put("list.md", "alpha\nbravo\ncharlie\ndelta\necho\n");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "list.md": "ALPHA\nbravo\ncharlie\ndelta\necho\n" });
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
		expect(a.engine.conflicts).toEqual([]);
	});

	test("the same edit on both sides is no conflict", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "two\n");
		b.fs.put("a.md", "two\n");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "two\n" });
		expect(b.fs.snapshot()).toEqual({ "a.md": "two\n" });
	});

	test("edits to the same line keep both versions", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "laptop\n");
		b.fs.put("a.md", "phone\n");
		await a.syncClean();
		const report = await b.syncClean();
		expect(report.conflicts).toHaveLength(1);
		await world.settle();

		const [copy] = b.copies();
		expect(copy).toMatch(/^a \(conflict, Phone, \d{4}-\d\d-\d\d \d\d\.\d\d\)\.md$/);
		// The version that reached the server first stays as the note.
		expect(b.fs.snapshot()).toEqual({ "a.md": "laptop\n", [copy!]: "phone\n" });
		// The copy is a normal file and reaches the other device too.
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		expect(b.engine.conflicts).toMatchObject([{ path: "a.md", copy }]);
		expect(a.engine.conflicts).toEqual([]);
	});

	test("without the common version there is nothing to merge with", async () => {
		const { world, a, b } = await pair({ "a.md": "one\ntwo\n" });
		a.fs.put("a.md", "ONE\ntwo\n");
		await a.syncClean();
		world.server.pruneHistory();
		b.fs.put("a.md", "one\ntwo\nthree\n");
		await world.settle();
		const [copy] = b.copies();
		expect(b.fs.snapshot()).toEqual({ "a.md": "ONE\ntwo\n", [copy!]: "one\ntwo\nthree\n" });
	});

	test("files that are not text are never merged", async () => {
		const { world, a, b } = await pair({ "board.canvas": '{"nodes":[]}\n' });
		a.fs.put("board.canvas", '{"nodes":[1]}\n');
		b.fs.put("board.canvas", '{"nodes":[]}\n{"edges":[]}\n');
		await a.syncClean();
		await world.settle();
		const [copy] = b.copies();
		expect(copy).toEndWith(".canvas");
		expect(b.fs.text("board.canvas")).toBe('{"nodes":[1]}\n');
		expect(b.fs.text(copy!)).toBe('{"nodes":[]}\n{"edges":[]}\n');
	});

	test("a change that arrives during a push is merged, not overwritten", async () => {
		const { world, a, b } = await pair({ "a.md": "one\ntwo\nthree\n" });
		a.fs.put("a.md", "ONE\ntwo\nthree\n");
		b.fs.put("a.md", "one\ntwo\nTHREE\n");
		// The phone's push lands between the laptop's pull and its push.
		a.remote.beforePush = async () => {
			await b.syncClean();
		};
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "ONE\ntwo\nTHREE\n" });
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
	});

	test("a push whose answer was lost is not a conflict with itself", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "two\n");
		a.remote.loseNextAnswer = true;
		expect(a.sync()).rejects.toThrow("connection lost");
		await a.syncClean();
		await world.settle();
		expect(a.copies()).toEqual([]);
		expect(b.fs.snapshot()).toEqual({ "a.md": "two\n" });
		expect(world.server.files.values().next().value!.version).toBe(2);
	});
});

describe("delete, rename and create against each other", () => {
	test("an edit wins over a deletion on the other device", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.delete("a.md");
		b.fs.put("a.md", "edited\n");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "edited\n" });
		expect(b.fs.snapshot()).toEqual({ "a.md": "edited\n" });
	});

	test("an edit wins over a deletion that it has not seen", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "edited\n");
		b.fs.delete("a.md");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "edited\n" });
		expect(b.fs.snapshot()).toEqual({ "a.md": "edited\n" });
	});

	test("deleted on both devices stays deleted", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n", "b.md": "two\n" });
		a.fs.delete("a.md");
		b.fs.delete("a.md");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "b.md": "two\n" });
		expect(b.fs.snapshot()).toEqual({ "b.md": "two\n" });
	});

	test("a rename on one device and an edit on the other both apply", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.move("a.md", "renamed.md");
		b.fs.put("a.md", "edited\n");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "renamed.md": "edited\n" });
		expect(b.fs.snapshot()).toEqual({ "renamed.md": "edited\n" });

		// And the other way round: the edit reaches the server first.
		a.fs.put("renamed.md", "edited again\n");
		b.fs.move("renamed.md", "final.md");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "final.md": "edited again\n" });
		expect(b.fs.snapshot()).toEqual({ "final.md": "edited again\n" });
		expect(world.server.files.size).toBe(1);
	});

	test("renamed differently on both devices: the first one wins", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.move("a.md", "laptop.md");
		b.fs.move("a.md", "phone.md");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "laptop.md": "one\n" });
		expect(b.fs.snapshot()).toEqual({ "laptop.md": "one\n" });
	});

	test("the same new file on both devices is one file", async () => {
		const { world, a, b } = await pair();
		a.fs.put("Daily/2026-12-17.md", "# Today\n");
		b.fs.put("Daily/2026-12-17.md", "# Today\n");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "Daily/2026-12-17.md": "# Today\n" });
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
		expect(world.server.files.size).toBe(1);
	});

	test("different new files at one path are both kept", async () => {
		const { world, a, b } = await pair();
		a.fs.put("Daily.md", "laptop\n");
		b.fs.put("Daily.md", "phone\n");
		await a.syncClean();
		await world.settle();
		const [copy] = b.copies();
		expect(b.fs.snapshot()).toEqual({ "Daily.md": "laptop\n", [copy!]: "phone\n" });
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
	});

	test("an empty new file gives way to one with content", async () => {
		const { world, a, b } = await pair();
		a.fs.put("Daily.md", "written\n");
		b.fs.put("Daily.md", "");
		await a.syncClean();
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "Daily.md": "written\n" });

		// And when the empty one reached the server first, the content still wins.
		a.fs.put("Other.md", "");
		b.fs.put("Other.md", "written\n");
		await a.syncClean();
		await world.settle();
		expect(a.fs.text("Other.md")).toBe("written\n");
		expect(b.copies()).toEqual([]);
	});

	test("a path that differs only in case counts as the same path", async () => {
		const { world, a, b } = await pair();
		a.fs.put("Note.md", "laptop\n");
		b.fs.put("note.md", "phone\n");
		await a.syncClean();
		await world.settle();
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		const paths = Object.keys(a.fs.snapshot());
		expect(paths).toHaveLength(2);
		expect(paths).toContain("Note.md");
		expect(new Set(paths.map((path) => path.toLowerCase())).size).toBe(2);
	});

	test("two notes that swap names", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n", "b.md": "two\n", "c.md": "three\n" });
		// As it happens in Obsidian: three renames, each of them reported.
		for (const [from, to] of [
			["a.md", "tmp.md"],
			["b.md", "a.md"],
			["tmp.md", "b.md"],
		] as const) {
			a.fs.move(from, to);
			a.engine.noteRename(from, to);
		}
		await a.syncClean();
		await world.settle();
		const swapped = { "a.md": "two\n", "b.md": "one\n", "c.md": "three\n" };
		expect(a.fs.snapshot()).toEqual(swapped);
		expect(b.fs.snapshot()).toEqual(swapped);
		// The notes kept their histories: each is the same file under the other's name.
		expect(a.engine.entryAt("a.md")?.version).toBe(2);
		expect(b.fs.trash).toEqual([]);

		// Three go round, while the other device edits one of them.
		for (const [from, to] of [
			["a.md", "tmp.md"],
			["c.md", "a.md"],
			["b.md", "c.md"],
			["tmp.md", "b.md"],
		] as const) {
			b.fs.move(from, to);
			b.engine.noteRename(from, to);
		}
		a.fs.put("c.md", "three, edited\n");
		await a.syncClean();
		await world.settle();
		const turned = { "a.md": "three, edited\n", "b.md": "two\n", "c.md": "one\n" };
		expect(a.fs.snapshot()).toEqual(turned);
		expect(b.fs.snapshot()).toEqual(turned);
	});

	test("a rename that only changes the case of a name, where the file system ignores case", async () => {
		const { world, a, b } = await pair({ "Note.md": "text\n", "Folder/Other.md": "more\n" });
		b.fs.ignoreCase = true;
		// Made on the device that tells the names apart, applied on the one that does not.
		a.fs.move("Note.md", "note.md");
		await a.syncClean();
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "Folder/Other.md": "more\n", "note.md": "text\n" });
		expect(b.fs.trash).toEqual([]);
		// And the other way round, with an edit on the far side at the same time.
		b.fs.move("Folder/Other.md", "Folder/OTHER.md");
		a.fs.put("Folder/Other.md", "more, edited\n");
		await a.syncClean();
		await world.settle();
		const after = { "Folder/OTHER.md": "more, edited\n", "note.md": "text\n" };
		expect(a.fs.snapshot()).toEqual(after);
		expect(b.fs.snapshot()).toEqual(after);
	});

	test("a new file whose name is taken in another case, where the file system ignores case", async () => {
		const { world, a, b } = await pair();
		b.fs.ignoreCase = true;
		a.fs.put("Plan.md", "from the laptop\n");
		await a.syncClean();
		// Written on the phone before it heard of the laptop's file.
		b.fs.put("plan.md", "from the phone\n");
		await world.settle();
		// Both texts are kept, under names that differ in more than case.
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		expect(Object.values(b.fs.snapshot()).sort()).toEqual(["from the laptop\n", "from the phone\n"]);
		expect(new Set(Object.keys(b.fs.snapshot()).map((path) => path.toLowerCase())).size).toBe(2);
	});

	test("a file replaced by a new one under the same name", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n", "b.md": "two\n" });
		// On the laptop a.md is deleted and b.md takes its name.
		a.fs.delete("a.md");
		a.fs.move("b.md", "a.md");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "two\n" });
		expect(b.fs.snapshot()).toEqual({ "a.md": "two\n" });
	});

	test("two files that swap names", async () => {
		const { world, a, b } = await pair({ "a.md": "was a\n", "b.md": "was b\n" });
		a.fs.move("a.md", "tmp.md");
		a.fs.move("b.md", "a.md");
		a.fs.move("tmp.md", "b.md");
		await world.settle();
		// No content is lost, and both devices agree.
		expect(Object.values(a.fs.snapshot()).sort()).toEqual(["was a\n", "was b\n"]);
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
	});
});

describe("safety", () => {
	test("a mass deletion is held until it is confirmed", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 40; i++) files[`note ${i}.md`] = `text ${i}`;
		const { world, a, b } = await pair(files);
		for (let i = 0; i < 30; i++) a.fs.delete(`note ${i}.md`);

		const held = await a.syncClean();
		expect(held).toMatchObject({ heldDeletes: 30, pushed: 0 });
		await b.syncClean();
		expect(Object.keys(b.fs.snapshot())).toHaveLength(40);

		const confirmed = await a.syncClean({ allowMassDelete: true });
		expect(confirmed).toMatchObject({ heldDeletes: 0, pushed: 30 });
		await world.settle();
		expect(Object.keys(b.fs.snapshot())).toHaveLength(10);
	});

	test("a few deletions go through without asking", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 40; i++) files[`note ${i}.md`] = `text ${i}`;
		const { a } = await pair(files);
		for (let i = 0; i < 5; i++) a.fs.delete(`note ${i}.md`);
		expect(await a.syncClean()).toMatchObject({ heldDeletes: 0, pushed: 5 });
	});

	test("nothing is lost when the connection drops", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "two\n");
		a.fs.put("new.md", "new\n");
		a.remote.offline = true;
		expect(a.sync()).rejects.toThrow("offline");
		expect(a.fs.snapshot()).toEqual({ "a.md": "two\n", "new.md": "new\n" });
		a.remote.offline = false;
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "a.md": "two\n", "new.md": "new\n" });
	});

	test("an empty vault joining a full one downloads and deletes nothing", async () => {
		const { world, a } = await pair({ "a.md": "one\n", "Folder/b.md": "two\n" });
		const c = await world.device("Tablet");
		const report = await c.syncClean();
		expect(report).toMatchObject({ pulled: 2, pushed: 0 });
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "one\n", "Folder/b.md": "two\n" });
		expect(c.fs.snapshot()).toEqual(a.fs.snapshot());
	});

	test("a device that already has the same files adopts them without transfers", async () => {
		const { world, a } = await pair({ "a.md": "one\n", "b.md": "two\n" });
		const c = await world.device("Tablet");
		c.fs.put("a.md", "one\n");
		c.fs.put("b.md", "two, but different here\n");
		const uploads = world.server.uploads;
		await world.settle();
		const [copy] = c.copies();
		expect(c.fs.snapshot()).toEqual({ "a.md": "one\n", "b.md": "two\n", [copy!]: "two, but different here\n" });
		expect(a.fs.snapshot()).toEqual(c.fs.snapshot());
		// Only the copy was uploaded.
		expect(world.server.uploads).toBe(uploads + 1);
	});

	test("a file larger than the server allows stays on the device, and says so once", async () => {
		const { world, a, b } = await pair({ "a.md": "small\n" });
		a.maxFileSize = 2000;
		a.fs.put("big.bin", "x".repeat(5000));
		const report = await a.sync();
		expect(report.errors).toEqual(["big.bin is larger than the server allows and is not synced."]);
		expect((await a.sync()).errors).toEqual([]);
		await b.syncClean();
		expect(b.fs.snapshot()).toEqual({ "a.md": "small\n" });
		// Once it fits, it goes up.
		a.maxFileSize = undefined;
		await world.settle();
		expect(Object.keys(b.fs.snapshot())).toEqual(["a.md", "big.bin"]);
	});

	test("the local version is stashed before a merge replaces it", async () => {
		const { world, a, b } = await pair({ "a.md": "one\ntwo\nthree\n" });
		a.fs.put("a.md", "ONE\ntwo\nthree\n");
		b.fs.put("a.md", "one\ntwo\nTHREE\n");
		await a.syncClean();
		await world.settle();
		expect(b.stashed).toEqual({ "a.md": "one\ntwo\nTHREE\n" });
		expect(a.stashed).toEqual({});
	});

	test("files deleted by mistake can be brought back instead of deleted everywhere", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 40; i++) files[`note ${i}.md`] = `text ${i}`;
		const { world, a, b } = await pair(files);
		for (let i = 0; i < 30; i++) a.fs.delete(`note ${i}.md`);
		expect(await a.syncClean()).toMatchObject({ heldDeletes: 30 });
		expect(await a.engine.restoreMissing()).toBe(30);
		expect(await a.syncClean()).toMatchObject({ heldDeletes: 0, pushed: 0 });
		await world.settle();
		expect(a.fs.snapshot()).toEqual(files);
		expect(b.fs.snapshot()).toEqual(files);
	});

	test("a deleted file is brought back as the same file, with its history", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n", "b.md": "two\n" });
		a.fs.put("a.md", "one, edited\n");
		await world.settle();
		const id = a.engine.entryAt("a.md")!.id;
		a.fs.delete("a.md");
		await world.settle();
		expect(b.fs.text("a.md")).toBeUndefined();

		const tombstone = world.server.files.get(id)!;
		expect(tombstone.deleted).toBe(true);
		expect(await b.engine.revive(tombstone, "a.md", new TextEncoder().encode("one, edited\n"))).toBe("a.md");
		await world.settle();
		expect(a.fs.snapshot()).toEqual({ "a.md": "one, edited\n", "b.md": "two\n" });
		expect(world.server.files.get(id)).toMatchObject({ deleted: false, version: 4 });
		expect(world.server.files.size).toBe(2);

		// When the old name is taken, the file comes back under another one.
		a.fs.delete("b.md");
		await world.settle();
		const other = [...world.server.files.values()].find((record) => record.deleted)!;
		b.fs.put("b.md", "a new note with the old name\n");
		const restored = await b.engine.revive(other, "b.md", new TextEncoder().encode("two\n"));
		expect(restored).toMatch(/^b \(restored \d{4}-\d\d-\d\d \d\d\.\d\d\)\.md$/);
		await world.settle();
		expect(a.fs.text(restored)).toBe("two\n");
		expect(a.fs.text("b.md")).toBe("a new note with the old name\n");
	});

	test("deleting the copy closes the conflict", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		a.fs.put("a.md", "laptop\n");
		b.fs.put("a.md", "phone\n");
		await a.syncClean();
		await world.settle();
		expect(b.engine.conflicts).toHaveLength(1);
		b.fs.delete(b.copies()[0]!);
		await world.settle();
		expect(b.engine.conflicts).toEqual([]);
		await b.restart();
		expect(b.engine.conflicts).toEqual([]);
		expect(a.copies()).toEqual([]);
	});

	test("a settings file changed on two devices leaves no second file behind", async () => {
		const { world, a, b } = await pair({ ".obsidian/app.json": '{"a":1}', "note.md": "one\n" });
		a.fs.put(".obsidian/app.json", '{"a":2}');
		b.fs.put(".obsidian/app.json", '{"a":3}');
		await a.syncClean();
		const report = await b.syncClean();
		expect(report).toMatchObject({ replaced: [".obsidian/app.json"], conflicts: [], changed: [".obsidian/app.json"] });
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ ".obsidian/app.json": '{"a":2}', "note.md": "one\n" });
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		// This device's version is not lost.
		expect(b.stashed).toEqual({ ".obsidian/app.json": '{"a":3}' });
		expect(b.engine.conflicts).toEqual([]);

		// The same when a device joins with settings of its own.
		const c = await world.device("Tablet");
		c.fs.put(".obsidian/app.json", '{"a":9}');
		await world.settle();
		expect(c.fs.snapshot()).toEqual(a.fs.snapshot());
		expect(c.stashed).toEqual({ ".obsidian/app.json": '{"a":9}' });
	});

	test("this device's settings are kept where the person chose that", async () => {
		const { world, a, b } = await pair({ ".obsidian/app.json": '{"a":1}', ".obsidian/hotkeys.json": "{}" });
		// A device that joins with settings of its own, and wants to keep them.
		const c = await world.device("Tablet");
		c.fs.put(".obsidian/app.json", '{"a":9}');
		c.fs.put(".obsidian/hotkeys.json", '{"k":1}');
		c.keepMine = (path) => path === ".obsidian/app.json";
		const report = await c.syncClean();
		expect(report.replaced).toEqual([".obsidian/hotkeys.json"]);
		expect(report.sent).toEqual([".obsidian/app.json"]);
		// Only what was written on this device counts as changed on it.
		expect(report.changed).toEqual([".obsidian/hotkeys.json"]);
		await world.settle();
		// The chosen file went to the others, the other one came from the server as usual.
		expect(a.fs.snapshot()).toEqual({ ".obsidian/app.json": '{"a":9}', ".obsidian/hotkeys.json": "{}" });
		expect(b.fs.snapshot()).toEqual(a.fs.snapshot());
		expect(c.fs.snapshot()).toEqual(a.fs.snapshot());
		expect(c.stashed).toEqual({ ".obsidian/hotkeys.json": '{"k":1}' });

		// The same for a file this device already synced, changed on two devices.
		a.fs.put(".obsidian/app.json", '{"a":10}');
		c.fs.put(".obsidian/app.json", '{"a":11}');
		await a.syncClean();
		await world.settle();
		expect(a.fs.text(".obsidian/app.json")).toBe('{"a":11}');
		expect(b.fs.text(".obsidian/app.json")).toBe('{"a":11}');
		expect(Object.keys(c.stashed)).toEqual([".obsidian/hotkeys.json"]);
	});

	test("files that are forgotten are met again as if for the first time", async () => {
		const { world, a, b } = await pair({ ".obsidian/app.json": '{"a":1}', "note.md": "one\n" });
		// Settings sync was off on the phone for a while, and both sides moved on.
		b.isExcluded = (path) => path.startsWith(".obsidian/");
		a.fs.put(".obsidian/app.json", '{"a":2}');
		b.fs.put(".obsidian/app.json", '{"a":3}');
		await world.settle();
		expect(b.fs.text(".obsidian/app.json")).toBe('{"a":3}');

		// Switched on again: the server's wins, as for a device that joins.
		b.isExcluded = undefined;
		expect(await b.engine.forget((path) => path.startsWith(".obsidian/"))).toBe(1);
		await b.engine.pullEverythingAgain();
		const report = await b.syncClean();
		expect(report.replaced).toEqual([".obsidian/app.json"]);
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ ".obsidian/app.json": '{"a":2}', "note.md": "one\n" });
		expect(a.fs.snapshot()).toEqual(b.fs.snapshot());
		expect(b.stashed).toEqual({ ".obsidian/app.json": '{"a":3}' });
	});

	test("the settings of a plugin that is removed stay on the server", async () => {
		const settings = ".obsidian/plugins/dataview/data.json";
		const { world, a, b } = await pair({ [settings]: '{"real":true}', "note.md": "one\n" });
		b.forgetWhenMissing = (path) => path.endsWith("/data.json");

		// Removing the plugin on the phone takes its settings file along.
		b.fs.delete(settings);
		const report = await b.syncClean();
		expect(report.pushed).toBe(0);
		await world.settle();
		expect(a.fs.text(settings)).toBe('{"real":true}');
		expect(b.fs.text(settings)).toBeUndefined();

		// Installed again, it starts with settings of its own. The server's are taken.
		b.fs.put(settings, '{"default":true}');
		await b.engine.pullEverythingAgain();
		await world.settle();
		expect(b.fs.text(settings)).toBe('{"real":true}');
		expect(a.fs.text(settings)).toBe('{"real":true}');
		expect(b.stashed).toEqual({ [settings]: '{"default":true}' });

		// Removed and installed again without settings: they come back from the server.
		b.fs.delete(settings);
		await b.syncClean();
		await b.engine.pullEverythingAgain();
		await world.settle();
		expect(b.fs.text(settings)).toBe('{"real":true}');
	});

	test("the report names what changed on this device", async () => {
		const { a, b } = await pair({ "a.md": "one\n", "b.md": "two\n", "c.md": "three\n" });
		a.fs.put("a.md", "edited\n");
		a.fs.delete("b.md");
		a.fs.move("c.md", "renamed.md");
		a.fs.put("new.md", "new\n");
		expect((await a.syncClean()).changed).toEqual([]);
		expect((await b.syncClean()).changed.sort()).toEqual(["a.md", "b.md", "new.md", "renamed.md"]);
	});

	test("a path that may not be written is left alone", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		b.mayWrite = (path) => !path.startsWith("Linked/");
		a.fs.put("Linked/inside.md", "would go through a link on the phone\n");
		a.fs.put("normal.md", "fine\n");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "a.md": "one\n", "normal.md": "fine\n" });
		// And nothing is deleted elsewhere because of it.
		expect(a.fs.text("Linked/inside.md")).toBe("would go through a link on the phone\n");
	});
});
