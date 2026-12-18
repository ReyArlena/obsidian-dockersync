// The stash: copies of files of this device that sync replaced, kept for a
// while in case that was wrong. Each copy is one file whose name says when
// it was put there and which file it is a copy of.

export interface StashedFile {
	/** Name of the copy inside the stash folder. */
	name: string;
	/** When the copy was made. */
	time: number;
	/** The synced path of the file it is a copy of. */
	path: string;
}

/** Days a copy is kept. */
export const STASH_DAYS = 7;

const DAY = 24 * 60 * 60 * 1000;

/** The name a copy of `path` gets. Unlike the path it has no slashes, and the path can be read back from it. */
export function stashName(time: number, path: string): string {
	const flat = path.replace(/%/g, "%25").replace(/\//g, "%2F").replace(/\\/g, "%5C");
	return `${time} ${flat}`;
}

/** Reads a name made by `stashName`. Null for any other file. */
export function parseStashName(name: string): StashedFile | null {
	const space = name.indexOf(" ");
	const time = Number(name.slice(0, space));
	if (space < 1 || !Number.isInteger(time) || time <= 0 || space === name.length - 1) return null;
	const path = name
		.slice(space + 1)
		.replace(/%2F/g, "/")
		.replace(/%5C/g, "\\")
		.replace(/%25/g, "%");
	return { name, time, path };
}

/** When a copy made at `time` is removed. */
export function stashExpiry(time: number): number {
	return time + STASH_DAYS * DAY;
}
