import { WORDS } from "./wordlist";

export const PASSPHRASE_WORDS = 6;

/**
 * Lowercases the passphrase and joins its words with single spaces, so extra
 * spaces, hyphens or capitals typed by the user do not matter.
 */
export function normalisePassphrase(passphrase: string): string {
	return passphrase
		.split(/[^A-Za-z]+/)
		.filter((word) => word.length > 0)
		.map((word) => word.toLowerCase())
		.join(" ");
}

/** A uniformly random index below `limit`. */
function randomIndex(limit: number): number {
	// Reject the top of the range, which would favour low indexes.
	const ceiling = Math.floor(0x1_0000_0000 / limit) * limit;
	const buffer = new Uint32Array(1);
	for (;;) {
		crypto.getRandomValues(buffer);
		const value = buffer[0]!;
		if (value < ceiling) return value % limit;
	}
}

/** Six random words, about 77 bits. Strong enough that nobody has to choose one. */
export function generatePassphrase(words = PASSPHRASE_WORDS): string {
	return Array.from({ length: words }, () => WORDS[randomIndex(WORDS.length)]!).join(" ");
}

/** Why a typed passphrase cannot be right, or null if it looks plausible. */
export function passphraseProblem(passphrase: string): string | null {
	const words = normalisePassphrase(passphrase).split(" ").filter(Boolean);
	if (words.length !== PASSPHRASE_WORDS) {
		return `The passphrase has ${PASSPHRASE_WORDS} words, this has ${words.length}.`;
	}
	const unknown = words.filter((word) => !WORDS.includes(word));
	if (unknown.length > 0) return `Not a word of the passphrase list: ${unknown.join(", ")}`;
	return null;
}
