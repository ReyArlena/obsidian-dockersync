import { expect, test } from "bun:test";

import { parseStashName, stashExpiry, stashName } from "../src/app/stash";

test("the path of a stashed file can be read back from its name", () => {
	for (const path of [".obsidian/app.json", ".obsidian/plugins/dataview/data.json", "Notes/50% done.md", "a__b/c%2Fd.md", "back\\slash.md", "plain.md"]) {
		const name = stashName(1_765_000_000_000, path);
		expect(name).not.toContain("/");
		expect(name).not.toContain("\\");
		expect(parseStashName(name)).toEqual({ name, time: 1_765_000_000_000, path });
	}
});

test("other files in the stash folder are not taken for copies", () => {
	expect(parseStashName("notes.txt")).toBeNull();
	expect(parseStashName("abc app.json")).toBeNull();
	expect(parseStashName("1765000000000 ")).toBeNull();
	expect(parseStashName(" app.json")).toBeNull();
});

test("a copy is kept for a week", () => {
	expect(stashExpiry(0)).toBe(7 * 24 * 60 * 60 * 1000);
});
