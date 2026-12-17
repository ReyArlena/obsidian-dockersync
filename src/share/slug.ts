/**
 * The anchor of a heading on a shared page. Links to a heading and the
 * heading itself both get theirs from here, so they always match.
 */
export function headingAnchor(heading: string): string {
	const slug = heading
		.normalize("NFC")
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s+/g, "-");
	return `h-${slug}`;
}

/** What `[[Note#Heading]]` puts after the `#`: the last heading named, without block ids. */
export function subpathHeading(subpath: string): string | null {
	const parts = subpath.split("#").filter((part) => part !== "");
	const last = parts[parts.length - 1];
	if (last === undefined || last.startsWith("^")) return null;
	return last;
}

const ASSET_EXTENSIONS = new Set([
	"png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "svg",
	"mp3", "wav", "m4a", "ogg", "flac", "3gp",
	"mp4", "webm", "ogv", "mov", "mkv",
	"pdf",
]);

/** Whether the server takes a file with this extension as part of a page. */
export function isAssetExtension(extension: string): boolean {
	return ASSET_EXTENSIONS.has(extension.toLowerCase());
}

/** Address of a file embedded in a shared page, as seen from the page. */
export function assetAddress(shareId: string, name: string): string {
	return `${shareId}/a/${name}`;
}

const SHARE_ID = "[A-Za-z0-9_-]{22}";
const ASSET_NAME = "[0-9a-f]{32}\\.[a-z0-9]{1,5}";
const ASSET_ADDRESS = new RegExp(`^${SHARE_ID}/a/${ASSET_NAME}$`);
const NOTE_LINK = /^l\/[0-9a-f]{32}(#[^\s]*)?$/;

export function isAssetAddress(value: string): boolean {
	return ASSET_ADDRESS.test(value);
}

export function isNoteLink(value: string): boolean {
	return NOTE_LINK.test(value);
}
