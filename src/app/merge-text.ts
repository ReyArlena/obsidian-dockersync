// Line endings in the merge tool. Its editor works with one kind, so a file
// that ends its lines the way Windows does is changed on the way in and
// changed back on the way out.

/** Whether the text ends its lines the way Windows does, going by most of them. */
export function usesCrlf(text: string): boolean {
	const crlf = text.split("\r\n").length - 1;
	const all = text.split("\n").length - 1;
	return crlf > all - crlf;
}

/** The text with every line ending as the editor has them. */
export function forEditing(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

/** The edited text with the line endings the file had. */
export function forSaving(text: string, crlf: boolean): string {
	return crlf ? text.replace(/\n/g, "\r\n") : text;
}
