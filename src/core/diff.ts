import { diffComm } from "node-diff3";

export interface DiffLine {
	kind: "same" | "added" | "removed";
	text: string;
}

export type DiffPart = { kind: "lines"; lines: DiffLine[] } | { kind: "skipped"; count: number };

function split(text: string): string[] {
	const lines = text.split("\n");
	// A final line ending does not make another, empty line.
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** What turns `before` into `after`, line by line. */
export function diffLines(before: string, after: string): DiffLine[] {
	const out: DiffLine[] = [];
	for (const part of diffComm(split(before), split(after))) {
		if (part.common) {
			for (const text of part.common) out.push({ kind: "same", text });
		} else {
			for (const text of part.buffer1) out.push({ kind: "removed", text });
			for (const text of part.buffer2) out.push({ kind: "added", text });
		}
	}
	return out;
}

/** Leaves out long runs of unchanged lines, keeping a few around each change. */
export function withContext(lines: DiffLine[], context = 3): DiffPart[] {
	const keep = new Array<boolean>(lines.length).fill(false);
	lines.forEach((line, index) => {
		if (line.kind === "same") return;
		const from = Math.max(0, index - context);
		const to = Math.min(lines.length - 1, index + context);
		for (let i = from; i <= to; i++) keep[i] = true;
	});

	const parts: DiffPart[] = [];
	let skipped = 0;
	let current: DiffLine[] = [];
	const flush = (): void => {
		if (current.length > 0) parts.push({ kind: "lines", lines: current });
		current = [];
	};
	lines.forEach((line, index) => {
		if (keep[index]) {
			if (skipped > 0) {
				flush();
				parts.push({ kind: "skipped", count: skipped });
				skipped = 0;
			}
			current.push(line);
		} else {
			skipped++;
		}
	});
	flush();
	if (skipped > 0) parts.push({ kind: "skipped", count: skipped });
	return parts;
}

/** How many lines a diff adds and removes. */
export function diffStat(lines: DiffLine[]): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of lines) {
		if (line.kind === "added") added++;
		else if (line.kind === "removed") removed++;
	}
	return { added, removed };
}
