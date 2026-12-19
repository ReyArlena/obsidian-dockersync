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
		await expect(a.sync()).rejects.toThrow("connection lost");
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
		await expect(a.sync()).rejects.toThrow("offline");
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

	test("a settings file changed on two devices is held until the person decides", async () => {
		const app = ".obsidian/app.json";
		const { world, a, b } = await pair({ [app]: '{"a":1}', "note.md": "one\n" });
		a.fs.put(app, '{"a":2}');
		b.fs.put(app, '{"a":3}');
		await a.syncClean();
		const report = await b.syncClean();
		expect(report).toMatchObject({ held: [app], conflicts: [], changed: [], pushed: 0 });
		expect(b.engine.heldFiles).toMatchObject([{ path: app, why: "both" }]);
		// Neither side is touched, however often the devices sync.
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":2}');
		expect(b.fs.text(app)).toBe('{"a":3}');
		expect(b.copies()).toEqual([]);
		expect(b.stashed).toEqual({});
		expect(new TextDecoder().decode((await b.engine.theirs(app))!)).toBe('{"a":2}');

		// It is still held after a restart, and other files sync meanwhile.
		await b.restart();
		expect(b.held()).toEqual([app]);
		b.fs.put("note.md", "two\n");
		await world.settle();
		expect(a.fs.text("note.md")).toBe("two\n");

		// The server moves on: the decision is then about its newest version.
		a.fs.put(app, '{"a":4}');
		await world.settle();
		expect(b.fs.text(app)).toBe('{"a":3}');
		expect(new TextDecoder().decode((await b.engine.theirs(app))!)).toBe('{"a":4}');

		await b.engine.resolveHeld(app, "theirs");
		expect(b.held()).toEqual([]);
		expect(b.fs.text(app)).toBe('{"a":4}');
		expect(b.stashed).toEqual({ [app]: '{"a":3}' });
		const after = await b.syncClean();
		expect(after.pushed).toBe(0);
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":4}');
	});

	test("this device's version of a held file is sent when the person chooses it", async () => {
		const app = ".obsidian/app.json";
		const { world, a, b } = await pair({ [app]: '{"a":1}' });
		a.fs.put(app, '{"a":2}');
		b.fs.put(app, '{"a":3}');
		await a.syncClean();
		await b.syncClean();
		await b.engine.resolveHeld(app, "mine");
		const report = await b.syncClean();
		expect(report.sent).toEqual([app]);
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":3}');
		expect(b.fs.text(app)).toBe('{"a":3}');
		expect(b.held()).toEqual([]);
		expect(a.held()).toEqual([]);

		// If the server moved on before the choice arrived, the file is held again.
		a.fs.put(app, '{"a":5}');
		b.fs.put(app, '{"a":6}');
		await a.syncClean();
		await b.syncClean();
		a.fs.put(app, '{"a":7}');
		await a.syncClean();
		await b.engine.resolveHeld(app, "mine");
		await b.syncClean();
		expect(b.held()).toEqual([app]);
		expect(a.fs.text(app)).toBe('{"a":7}');
		expect(b.fs.text(app)).toBe('{"a":6}');
	});

	test("a held file can be decided with a merged version", async () => {
		const app = ".obsidian/app.json";
		const { world, a, b } = await pair({ [app]: '{"a":1}' });
		a.fs.put(app, '{"a":2}');
		b.fs.put(app, '{"a":3}');
		await a.syncClean();
		await b.syncClean();
		await b.engine.resolveHeld(app, "mine", new TextEncoder().encode('{"a":23}'));
		expect(b.stashed).toEqual({ [app]: '{"a":3}' });
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":23}');
		expect(b.fs.text(app)).toBe('{"a":23}');
		expect(b.held()).toEqual([]);
	});

	test("a device that joins with settings of its own keeps them until the person decides", async () => {
		const app = ".obsidian/app.json";
		const { world, a } = await pair({ [app]: '{"a":1}', ".obsidian/hotkeys.json": "{}" });
		const c = await world.device("Tablet");
		c.fs.put(app, '{"a":9}');
		c.fs.put(".obsidian/hotkeys.json", "{}");
		const report = await c.syncClean();
		expect(report.held).toEqual([app]);
		// Only what was written on this device counts as changed on it.
		expect(report.changed).toEqual([]);
		expect(c.engine.heldFiles).toMatchObject([{ path: app, why: "first" }]);
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":1}');
		expect(c.fs.text(app)).toBe('{"a":9}');

		await c.engine.resolveHeld(app, "mine");
		await world.settle();
		expect(a.fs.text(app)).toBe('{"a":9}');
		expect(c.held()).toEqual([]);
	});

	test("a held file needs no decision once both sides are the same", async () => {
		const app = ".obsidian/app.json";
		const { world, a, b } = await pair({ [app]: '{"a":1}' });
		a.fs.put(app, '{"a":2}');
		b.fs.put(app, '{"a":3}');
		await a.syncClean();
		await b.syncClean();
		expect(b.held()).toEqual([app]);
		// Changed by hand to what the server has.
		b.fs.put(app, '{"a":2}');
		await world.settle();
		expect(b.held()).toEqual([]);
		// Or the other device arrives at what this one has.
		a.fs.put(app, '{"a":4}');
		b.fs.put(app, '{"a":5}');
		await a.syncClean();
		await b.syncClean();
		expect(b.held()).toEqual([app]);
		a.fs.put(app, '{"a":5}');
		await world.settle();
		expect(b.held()).toEqual([]);
		expect(a.fs.text(app)).toBe('{"a":5}');
	});

	test("a held file that is deleted on the server goes away with the server's version", async () => {
		const snippet = ".obsidian/snippets/look.css";
		const { world, a, b } = await pair({ [snippet]: "a {}\n", "note.md": "one\n" });
		a.fs.put(snippet, "a { color: red }\n");
		b.fs.put(snippet, "a { color: blue }\n");
		await a.syncClean();
		await b.syncClean();
		expect(b.held()).toEqual([snippet]);
		a.fs.delete(snippet);
		await world.settle();
		expect(b.fs.text(snippet)).toBe("a { color: blue }\n");
		expect(await b.engine.theirs(snippet)).toBeNull();
		await b.engine.resolveHeld(snippet, "theirs");
		await world.settle();
		expect(b.fs.text(snippet)).toBeUndefined();
		expect(a.fs.text(snippet)).toBeUndefined();
		expect(b.held()).toEqual([]);
	});

	test("a change that may not be meant is held instead of sent", async () => {
		const settings = ".obsidian/plugins/dataview/data.json";
		const { world, a, b } = await pair({ [settings]: '{"v":1}' });
		a.fs.put(settings, '{"v":2}');
		await world.settle();
		// The plugin on the phone had not loaded that yet and writes what it has in memory.
		b.holdEdit = (path) => path === settings;
		b.fs.put(settings, '{"v":1}');
		const report = await b.syncClean();
		expect(report).toMatchObject({ held: [settings], pushed: 0 });
		expect(b.engine.heldFiles).toMatchObject([{ path: settings, why: "unloaded" }]);
		await world.settle();
		expect(a.fs.text(settings)).toBe('{"v":2}');
		await b.engine.resolveHeld(settings, "theirs");
		expect(b.fs.text(settings)).toBe('{"v":2}');
		b.holdEdit = undefined;
		await world.settle();
		expect(a.fs.text(settings)).toBe('{"v":2}');
	});

	test("files that are forgotten are met again as if for the first time", async () => {
		const { a, b } = await pair({ ".obsidian/app.json": '{"a":1}', "note.md": "one\n" });
		a.fs.put(".obsidian/app.json", '{"a":2}');
		b.fs.put(".obsidian/app.json", '{"a":3}');
		await a.syncClean();
		await b.syncClean();
		expect(b.held()).toEqual([".obsidian/app.json"]);

		// Forgetting a file also ends its wait for a decision.
		expect(await b.engine.forget((path) => path.startsWith(".obsidian/"))).toBe(1);
		expect(b.held()).toEqual([]);
		await b.engine.pullEverythingAgain();
		const report = await b.syncClean();
		expect(report.held).toEqual([".obsidian/app.json"]);
		expect(b.engine.heldFiles).toMatchObject([{ why: "first" }]);
		expect(b.fs.text(".obsidian/app.json")).toBe('{"a":3}');
		expect(a.fs.text(".obsidian/app.json")).toBe('{"a":2}');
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

		// Installed again, it starts with settings it made up. The server's are taken without asking.
		b.fs.put(settings, '{"default":true}');
		b.takeTheirs = (path) => path === settings;
		await b.engine.pullEverythingAgain();
		const again = await b.syncClean();
		expect(again).toMatchObject({ held: [], changed: [settings] });
		await world.settle();
		expect(b.fs.text(settings)).toBe('{"real":true}');
		expect(a.fs.text(settings)).toBe('{"real":true}');
		expect(b.stashed).toEqual({ [settings]: '{"default":true}' });
		b.takeTheirs = undefined;

		// Removed and installed again without settings: they come back from the server.
		b.fs.delete(settings);
		await b.syncClean();
		await b.engine.pullEverythingAgain();
		await world.settle();
		expect(b.fs.text(settings)).toBe('{"real":true}');
	});

	test("the server's version is taken without asking where that is wanted", async () => {
		const settings = ".obsidian/plugins/dataview/data.json";
		const { world, a, b } = await pair({ [settings]: '{"v":1}' });
		a.fs.put(settings, '{"v":2}');
		b.fs.put(settings, '{"v":3}');
		b.takeTheirs = (path) => path === settings;
		await a.syncClean();
		const report = await b.syncClean();
		expect(report).toMatchObject({ held: [], pushed: 0, changed: [settings] });
		await world.settle();
		expect(b.fs.text(settings)).toBe('{"v":2}');
		expect(a.fs.text(settings)).toBe('{"v":2}');
		expect(b.stashed).toEqual({ [settings]: '{"v":3}' });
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
		b.maySync = (path) => !path.startsWith("Linked/");
		a.fs.put("Linked/inside.md", "would go through a link on the phone\n");
		a.fs.put("normal.md", "fine\n");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "a.md": "one\n", "normal.md": "fine\n" });
		// And nothing is deleted elsewhere because of it.
		expect(a.fs.text("Linked/inside.md")).toBe("would go through a link on the phone\n");
	});

	test("what is behind a path that may no longer be touched is not sent, and what is missing there is no deletion", async () => {
		const files: Record<string, string> = { "c.md": "three\n" };
		for (let i = 0; i < 24; i++) files[`Linked/${i}.md`] = `note ${i}\n`;
		const { world, a, b } = await pair(files);
		// The folder was swapped for a link on the phone, and other files are behind the same names.
		b.maySync = (path) => !path.startsWith("Linked/");
		b.fs.put("Linked/0.md", "from behind the link\n");
		b.fs.put("Linked/new.md", "also from behind the link\n");
		for (let i = 1; i < 24; i++) b.fs.delete(`Linked/${i}.md`);
		// Not held back as a large deletion either: there is no deletion.
		expect(await b.syncClean()).toMatchObject({ pushed: 0, heldDeletes: 0 });
		await world.settle();
		expect(a.fs.snapshot()).toEqual(files);
		expect(a.fs.trash).toEqual([]);
		expect(world.server.files.size).toBe(25);
	});

	test("changes from elsewhere are not written where the path may no longer be touched", async () => {
		const { world, a, b } = await pair({ "Linked/a.md": "one\n", "Linked/b.md": "two\n", "c.md": "three\n" });
		b.maySync = (path) => !path.startsWith("Linked/");
		a.fs.put("Linked/a.md", "edited\n");
		a.fs.delete("Linked/b.md");
		a.fs.move("c.md", "renamed.md");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "Linked/a.md": "one\n", "Linked/b.md": "two\n", "renamed.md": "three\n" });
		expect(b.fs.trash).toEqual([]);
	});

	test("files that are missing are not brought back to where the path may not be touched", async () => {
		const { a } = await pair({ "Linked/a.md": "one\n", "b.md": "two\n" });
		a.maySync = (path) => !path.startsWith("Linked/");
		a.fs.delete("Linked/a.md");
		a.fs.delete("b.md");
		expect(await a.engine.restoreMissing()).toBe(1);
		expect(a.fs.snapshot()).toEqual({ "b.md": "two\n" });
	});

	test("files that were out of reach are looked at again: one that is gone comes back, one that is there is compared", async () => {
		const { world, a, b } = await pair({ "Linked/gone.md": "one\n", "Linked/same.md": "two\n", "Linked/mine.md": "first\n\nsecond\n\nthird\n", "c.md": "four\n" });
		b.isExcluded = (path) => path.startsWith("Linked/");
		b.fs.delete("Linked/gone.md");
		b.fs.delete("c.md");
		// Changed here without a new time or size, as when Obsidian has not noticed the change.
		const mine = b.fs.files.get("Linked/mine.md")!;
		b.fs.files.set("Linked/mine.md", { data: new TextEncoder().encode("FIRST\n\nsecond\n\nthird\n"), mtime: mine.mtime });
		a.fs.put("Linked/same.md", "two, edited\n");
		a.fs.put("Linked/mine.md", "first\n\nsecond\n\nTHIRD\n");
		await world.settle();

		b.isExcluded = undefined;
		await b.engine.lookAgain(
			(path) => path.startsWith("Linked/"),
			(path) => Promise.resolve(!b.fs.files.has(path)),
		);
		await b.engine.pullEverythingAgain();
		await world.settle();
		const all = { "Linked/gone.md": "one\n", "Linked/same.md": "two, edited\n", "Linked/mine.md": "FIRST\n\nsecond\n\nTHIRD\n" };
		// What is gone from there is back, the change made here is merged, and
		// the file that was deleted where it was in reach is deleted.
		expect(b.fs.snapshot()).toEqual(all);
		expect(a.fs.snapshot()).toEqual(all);
		expect(b.copies()).toEqual([]);
	});

	test("a file moved elsewhere to where this device may not write is gone here", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n", "b.md": "two\n" });
		b.maySync = (path) => !path.startsWith("Linked/");
		a.fs.move("a.md", "Linked/a.md");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "b.md": "two\n" });
		expect(b.fs.trash).toEqual(["a.md"]);
		// It stays where it was moved to on the other device.
		expect(a.fs.snapshot()).toEqual({ "Linked/a.md": "one\n", "b.md": "two\n" });
	});

	test("a file moved elsewhere to where this device may not write stays here if it was edited here", async () => {
		const { world, a, b } = await pair({ "a.md": "one\n" });
		b.maySync = (path) => !path.startsWith("Linked/");
		a.fs.move("a.md", "Linked/a.md");
		b.fs.put("a.md", "one, edited on the phone\n");
		await world.settle();
		expect(b.fs.snapshot()).toEqual({ "a.md": "one, edited on the phone\n" });
		expect(b.fs.trash).toEqual([]);
		// The edit reaches the other device as a file of its own.
		expect(a.fs.snapshot()).toEqual({ "Linked/a.md": "one\n", "a.md": "one, edited on the phone\n" });
		expect(world.server.files.size).toBe(2);
	});
});
