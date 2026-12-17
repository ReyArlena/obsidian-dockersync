/** Splits `folder/name.ext` into its folder (with trailing slash), name and extension (with dot). */
export function splitPath(path: string): { dir: string; name: string; ext: string } {
	const slash = path.lastIndexOf("/");
	const dir = path.slice(0, slash + 1);
	const file = path.slice(slash + 1);
	const dot = file.lastIndexOf(".");
	// A leading dot is part of the name (".gitignore"), not an extension.
	if (dot <= 0) return { dir, name: file, ext: "" };
	return { dir, name: file.slice(0, dot), ext: file.slice(dot) };
}

function two(value: number): string {
	return String(value).padStart(2, "0");
}

/** `2026-12-17 22.41`: a date that is valid in a file name on every platform. */
export function fileDate(time: number): string {
	const date = new Date(time);
	const day = `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
	return `${day} ${two(date.getHours())}.${two(date.getMinutes())}`;
}

/** Removes what cannot be part of a file name. */
function fileSafe(text: string): string {
	const cleaned = text.replace(/[\\/:*?"<>|#^[\]]/g, " ").replace(/\s+/g, " ").trim();
	return cleaned.length > 0 ? cleaned.slice(0, 40) : "device";
}

/**
 * The name for the copy that keeps this device's version in a conflict:
 * `Note (conflict, Laptop, 2026-12-17 22.41).md`. From the second attempt on
 * a number is added, for when the name is already in use.
 */
export function conflictPath(path: string, device: string, time: number, attempt = 1): string {
	const { dir, name, ext } = splitPath(path);
	const suffix = attempt === 1 ? "" : ` ${attempt}`;
	return `${dir}${name} (conflict, ${fileSafe(device)}, ${fileDate(time)}${suffix})${ext}`;
}

/** The name for a restored file when its old name is in use: `Note (restored 2026-12-17 22.41).md`. */
export function restoredPath(path: string, time: number, attempt = 1): string {
	const { dir, name, ext } = splitPath(path);
	const suffix = attempt === 1 ? "" : ` ${attempt}`;
	return `${dir}${name} (restored ${fileDate(time)}${suffix})${ext}`;
}

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt"]);

/** Whether a file is merged line by line. Everything else is kept twice on conflict. */
export function isMergeable(path: string): boolean {
	return TEXT_EXTENSIONS.has(splitPath(path).ext.toLowerCase());
}

/**
 * Turns the exclude list of the settings into a test. One entry per line:
 * a folder (`Archive/Videos/`), a file (`Notes/scratch.md`), or a pattern
 * with `*`, which matches anything but `/`, or `**`, which matches anything.
 * An entry without a slash also matches that name in any folder.
 */
export function excludeMatcher(lines: string[]): (path: string) => boolean {
	const tests = lines
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"))
		.map((line) => {
			const folder = line.endsWith("/");
			const body = line.replace(/^\/+|\/+$/g, "");
			const anywhere = !body.includes("/");
			const pattern = body
				.split("**")
				.map((part) =>
					part
						.split("*")
						.map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
						.join("[^/]*"),
				)
				.join(".*");
			const prefix = anywhere ? "(?:^|.*/)" : "^";
			const suffix = folder ? "/.*" : "(?:/.*)?";
			return new RegExp(`${prefix}${pattern}${suffix}$`, "i");
		});
	return (path) => tests.some((test) => test.test(path));
}
