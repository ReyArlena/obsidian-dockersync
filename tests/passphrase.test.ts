import { expect, test } from "bun:test";

import { generatePassphrase, passphraseProblem } from "../src/crypto/passphrase";
import { WORDS } from "../src/crypto/wordlist";

test("the wordlist is the EFF large list without hyphenated words", () => {
	expect(WORDS.length).toBe(7772);
	expect(new Set(WORDS).size).toBe(WORDS.length);
	expect(WORDS.every((word) => /^[a-z]+$/.test(word))).toBe(true);
});

test("generated passphrases are six different-looking words from the list", () => {
	const seen = new Set<string>();
	for (let i = 0; i < 200; i++) {
		const passphrase = generatePassphrase();
		const words = passphrase.split(" ");
		expect(words.length).toBe(6);
		expect(words.every((word) => WORDS.includes(word))).toBe(true);
		expect(passphraseProblem(passphrase)).toBeNull();
		seen.add(passphrase);
	}
	expect(seen.size).toBe(200);
});

test("typing mistakes are explained", () => {
	expect(passphraseProblem("one two three")).toContain("has 3");
	expect(passphraseProblem("abacus abdomen abdominal abide abiding zzzz")).toContain("zzzz");
	expect(passphraseProblem(" Abacus abdomen-abdominal abide ABIDING ability ")).toBeNull();
});
