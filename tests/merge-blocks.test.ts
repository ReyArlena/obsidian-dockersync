import { expect, test } from "bun:test";

import { assemble, mergeBlocks } from "../src/core/diff";

test("two versions are split into what is the same and what differs", () => {
	const mine = "one\ntwo\nmine\nfour\n";
	const theirs = "one\ntwo\ntheirs\nfour\nfive\n";
	expect(mergeBlocks(mine, theirs)).toEqual([
		{ kind: "same", lines: ["one", "two"] },
		{ kind: "differs", theirs: ["theirs"], mine: ["mine"] },
		{ kind: "same", lines: ["four"] },
		{ kind: "differs", theirs: ["five"], mine: [] },
	]);
	expect(mergeBlocks("same\n", "same\n")).toEqual([{ kind: "same", lines: ["same"] }]);
});

test("the chosen lines of each difference make the merged text", () => {
	const mine = "one\nmine\nfour\n";
	const theirs = "one\ntheirs\nfour\nfive\n";
	const blocks = mergeBlocks(mine, theirs);
	// Each side alone gives that side back.
	expect(assemble(blocks, ["mine", "mine"], true)).toBe(mine);
	expect(assemble(blocks, ["theirs", "theirs"], true)).toBe(theirs);
	expect(assemble(blocks, ["mine", "theirs"], true)).toBe("one\nmine\nfour\nfive\n");
	// Both: this device's lines, then the server's.
	expect(assemble(blocks, ["both", "mine"], true)).toBe("one\nmine\ntheirs\nfour\n");
	// A difference nobody chose for is the server's.
	expect(assemble(blocks, [], true)).toBe(theirs);
});

test("the merged text ends like the versions it is made from", () => {
	const blocks = mergeBlocks('{"a":1}', '{"a":2}');
	expect(assemble(blocks, ["mine"], false)).toBe('{"a":1}');
	expect(assemble(blocks, ["theirs"], true)).toBe('{"a":2}\n');
	expect(assemble(mergeBlocks("gone\n", ""), ["theirs"], true)).toBe("");
	// Line endings of Windows stay with their lines.
	expect(assemble(mergeBlocks("a\r\nb\r\n", "a\r\nc\r\n"), ["mine"], true)).toBe("a\r\nb\r\n");
});
