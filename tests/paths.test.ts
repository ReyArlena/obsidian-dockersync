import { expect, test } from "bun:test";

import { diffLines, diffStat, withContext } from "../src/core/diff";
import { mergeText } from "../src/core/merge";
import { conflictPath, excludeMatcher, isMergeable, splitPath } from "../src/core/paths";

test("paths are split into folder, name and extension", () => {
	expect(splitPath("Folder/Sub/Note.md")).toEqual({ dir: "Folder/Sub/", name: "Note", ext: ".md" });
	expect(splitPath("archive.tar.gz")).toEqual({ dir: "", name: "archive.tar", ext: ".gz" });
	expect(splitPath("Folder/.gitignore")).toEqual({ dir: "Folder/", name: ".gitignore", ext: "" });
	expect(splitPath("README")).toEqual({ dir: "", name: "README", ext: "" });
});

test("conflict copies are named after the device and the time", () => {
	const time = new Date(2026, 11, 17, 22, 41).getTime();
	expect(conflictPath("Folder/Note.md", "Rey's Phone", time)).toBe(
		"Folder/Note (conflict, Rey's Phone, 2026-12-17 22.41).md",
	);
	expect(conflictPath("Note.md", "a/b:c*?", time, 2)).toBe("Note (conflict, a b c, 2026-12-17 22.41 2).md");
	expect(conflictPath("data", "", time)).toBe("data (conflict, device, 2026-12-17 22.41)");
});

test("only plain text is merged", () => {
	expect(isMergeable("a.md")).toBe(true);
	expect(isMergeable("Folder/a.TXT")).toBe(true);
	expect(isMergeable("board.canvas")).toBe(false);
	expect(isMergeable("data.json")).toBe(false);
	expect(isMergeable("image.png")).toBe(false);
});

test("exclude list: folders, files and patterns, one per line", () => {
	const excluded = excludeMatcher([
		"Archive/Videos/",
		"Notes/scratch.md",
		"*.tmp",
		".git/",
		"Private/**/secret*.md",
		"",
		"# a comment",
	]);
	const yes = [
		"Archive/Videos/a.mp4",
		"Archive/Videos/2026/b.mp4",
		"archive/videos/c.mp4",
		"Notes/scratch.md",
		"x.tmp",
		"Deep/Folder/y.tmp",
		".git/config",
		"Project/.git/HEAD",
		"Private/a/b/secret plans.md",
	];
	const no = [
		"Archive/Videos.md",
		"Archive/Photos/a.jpg",
		"Notes/scratch.md.bak",
		"Other/Notes/scratch.md",
		"x.tmp.md",
		"gitlog.md",
		"Private/a/public.md",
	];
	for (const path of yes) expect([path, excluded(path)]).toEqual([path, true]);
	for (const path of no) expect([path, excluded(path)]).toEqual([path, false]);
	expect(excludeMatcher([])("anything.md")).toBe(false);
});

test("three-way merge", () => {
	const base = "one\ntwo\nthree\n";
	expect(mergeText(base, "ONE\ntwo\nthree\n", "one\ntwo\nTHREE\n")).toEqual({ clean: true, text: "ONE\ntwo\nTHREE\n" });
	expect(mergeText(base, "one\ntwo\nthree\nfour\n", "zero\none\ntwo\nthree\n")).toEqual({
		clean: true,
		text: "zero\none\ntwo\nthree\nfour\n",
	});
	// One side unchanged, or both the same.
	expect(mergeText(base, base, "new\n")).toEqual({ clean: true, text: "new\n" });
	expect(mergeText(base, "new\n", base)).toEqual({ clean: true, text: "new\n" });
	expect(mergeText(base, "same\n", "same\n")).toEqual({ clean: true, text: "same\n" });
	// The same line changed differently.
	expect(mergeText(base, "one\nTWO\nthree\n", "one\n2\nthree\n").clean).toBe(false);
	// Deleting a line on one side and editing another on the other.
	const long = "one\ntwo\nthree\nfour\n";
	expect(mergeText(long, "one\nthree\nfour\n", "one\ntwo\nthree\nFOUR\n")).toEqual({
		clean: true,
		text: "one\nthree\nFOUR\n",
	});
	// Changes to lines right next to each other count as the same place.
	expect(mergeText(base, "one\nthree\n", "one\ntwo\nTHREE\n").clean).toBe(false);
});

test("merge keeps lines apart when the text has no final newline", () => {
	const merged = mergeText("one\ntwo", "zero\none\ntwo", "one\ntwo\nthree");
	expect(merged).toEqual({ clean: true, text: "zero\none\ntwo\nthree" });
	expect(mergeText("", "mine\n", "").text).toBe("mine\n");
});

test("line diff", () => {
	const before = "one\ntwo\nthree\n";
	const after = "one\n2\nthree\nfour\n";
	const lines = diffLines(before, after);
	expect(lines).toEqual([
		{ kind: "same", text: "one" },
		{ kind: "removed", text: "two" },
		{ kind: "added", text: "2" },
		{ kind: "same", text: "three" },
		{ kind: "added", text: "four" },
	]);
	expect(diffStat(lines)).toEqual({ added: 2, removed: 1 });
	expect(diffLines("same\n", "same\n")).toEqual([{ kind: "same", text: "same" }]);
	expect(diffLines("", "new\n")).toEqual([{ kind: "added", text: "new" }]);
	expect(diffLines("old", "")).toEqual([{ kind: "removed", text: "old" }]);
});

test("a diff of a long note shows the changes and a little around them", () => {
	const before = Array.from({ length: 40 }, (_, i) => `line ${i}`);
	const after = [...before];
	after[20] = "changed";
	const parts = withContext(diffLines(before.join("\n"), after.join("\n")), 2);
	expect(parts.map((part) => (part.kind === "skipped" ? part.count : part.lines.map((line) => line.text)))).toEqual([
		18,
		["line 18", "line 19", "line 20", "changed", "line 21", "line 22"],
		17,
	]);
	expect(withContext(diffLines("a\nb\n", "a\nb\n"))).toEqual([{ kind: "skipped", count: 2 }]);
});
