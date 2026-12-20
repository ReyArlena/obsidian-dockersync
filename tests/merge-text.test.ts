import { describe, expect, test } from "bun:test";
import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";

import { forEditing, forSaving, usesCrlf } from "../src/app/merge-text";

/** The differences the merge tool shows between two texts, found the way it finds them. */
function differences(server: string, mine: string) {
	return Chunk.build(Text.of(server.split("\n")), Text.of(mine.split("\n")));
}

describe("line endings in the merge tool", () => {
	test("a file keeps the line endings it had", () => {
		const windows = "one\r\ntwo\r\nthree\r\n";
		expect(usesCrlf(windows)).toBe(true);
		expect(forEditing(windows)).toBe("one\ntwo\nthree\n");
		expect(forSaving(forEditing(windows), usesCrlf(windows))).toBe(windows);

		const unix = "one\ntwo\n";
		expect(usesCrlf(unix)).toBe(false);
		expect(forSaving(forEditing(unix), usesCrlf(unix))).toBe(unix);
	});

	test("a file with both kinds goes by most of its lines", () => {
		expect(usesCrlf("one\r\ntwo\r\nthree\n")).toBe(true);
		expect(usesCrlf("one\r\ntwo\nthree\n")).toBe(false);
		expect(usesCrlf("no line break at all")).toBe(false);
	});

	test("lines the server ends differently are still the same lines", () => {
		expect(differences(forEditing("one\r\ntwo\r\n"), forEditing("one\ntwo\n"))).toHaveLength(0);
		expect(differences(forEditing("one\r\ntwo\r\n"), forEditing("one\nTWO\n"))).toHaveLength(1);
	});
});
