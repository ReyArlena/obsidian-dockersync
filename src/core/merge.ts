import { diff3Merge } from "node-diff3";

export interface MergeResult {
	/** False if both sides changed the same lines. */
	clean: boolean;
	text: string;
}

/** Splits into lines, each keeping its line ending. */
function lines(text: string): string[] {
	const out: string[] = [];
	let start = 0;
	for (;;) {
		const end = text.indexOf("\n", start);
		if (end === -1) break;
		out.push(text.slice(start, end + 1));
		start = end + 1;
	}
	if (start < text.length) out.push(text.slice(start));
	return out;
}

/**
 * Three-way merge by lines. `base` is the version both sides started from.
 * Changes to different lines are combined. When the same lines were changed
 * differently the merge is not clean and `text` should not be used.
 */
export function mergeText(base: string, mine: string, theirs: string): MergeResult {
	if (mine === theirs) return { clean: true, text: mine };
	if (mine === base) return { clean: true, text: theirs };
	if (theirs === base) return { clean: true, text: mine };

	const regions = diff3Merge(lines(mine), lines(base), lines(theirs), { excludeFalseConflicts: true });
	const merged: string[] = [];
	for (const region of regions) {
		if (region.ok) merged.push(...region.ok);
		else return { clean: false, text: mine };
	}
	return { clean: true, text: joinLines(merged) };
}

/**
 * Joins merged lines. A line without an ending is only valid as the last
 * line: when both sides appended to such a line it can end up in the middle.
 */
function joinLines(parts: string[]): string {
	let out = "";
	parts.forEach((line, index) => {
		out += line;
		if (index < parts.length - 1 && !line.endsWith("\n")) out += "\n";
	});
	return out;
}
