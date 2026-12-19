import { describe, expect, test } from "bun:test";

import { waitText } from "../src/obsidian/ui/text";

describe("how a wait is put into words", () => {
	test("seconds below a minute, whole minutes above, rounded up", () => {
		expect(waitText(0.2)).toBe("1 second");
		expect(waitText(40)).toBe("40 seconds");
		expect(waitText(60)).toBe("1 minute");
		expect(waitText(61)).toBe("2 minutes");
		expect(waitText(3600)).toBe("60 minutes");
	});

	test("a server that does not say how long", () => {
		expect(waitText(null)).toBe("a while");
	});
});
