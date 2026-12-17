import { diffLines, diffStat, withContext } from "../../core/diff";
import { count } from "./text";

/** Bytes as text, or null if they are not text. */
export function asText(data: Uint8Array): string | null {
	// Text has no zero bytes. Checking the start is enough to tell.
	if (data.subarray(0, 8000).includes(0)) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		return null;
	}
}

/** Shows what turns `before` into `after`. Returns whether the two differ. */
export function renderDiff(el: HTMLElement, before: string, after: string): boolean {
	el.empty();
	const lines = diffLines(before, after);
	const stat = diffStat(lines);
	if (stat.added + stat.removed === 0) {
		el.createDiv({ cls: "dockersync-diff-note", text: "No differences." });
		return false;
	}
	el.createDiv({
		cls: "dockersync-diff-note",
		text: `${count(stat.added, "line", "lines")} added, ${count(stat.removed, "line", "lines")} removed`,
	});
	const box = el.createDiv({ cls: "dockersync-diff" });
	for (const part of withContext(lines)) {
		if (part.kind === "skipped") {
			box.createDiv({ cls: "dockersync-diff-skip", text: `${count(part.count, "unchanged line", "unchanged lines")}` });
			continue;
		}
		for (const line of part.lines) {
			const row = box.createDiv({ cls: `dockersync-diff-line dockersync-diff-${line.kind}` });
			row.createSpan({ cls: "dockersync-diff-mark", text: line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " " });
			// An empty line still needs a height.
			row.createSpan({ cls: "dockersync-diff-text", text: line.text === "" ? " " : line.text });
		}
	}
	return true;
}

/** Shows text as it is. */
export function renderText(el: HTMLElement, text: string): void {
	el.empty();
	el.createEl("pre", { cls: "dockersync-preview-text", text });
}
