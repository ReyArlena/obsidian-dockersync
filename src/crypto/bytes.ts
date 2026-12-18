/** Bytes backed by a plain ArrayBuffer, which is what WebCrypto accepts. */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8(text: string): Bytes {
	return encoder.encode(text);
}

/** Decodes UTF-8. Throws if the bytes are not valid UTF-8. */
export function fromUtf8(data: Uint8Array): string {
	return decoder.decode(data);
}

export function concat(...parts: Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function randomBytes(length: number): Bytes {
	return crypto.getRandomValues(new Uint8Array(length));
}

export function toHex(data: Uint8Array): string {
	let out = "";
	for (const byte of data) out += byte.toString(16).padStart(2, "0");
	return out;
}

export function fromHex(text: string): Bytes {
	if (text.length % 2 !== 0 || !/^[0-9a-f]*$/.test(text)) throw new Error("invalid hex");
	const out = new Uint8Array(text.length / 2);
	for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
	return out;
}

export function toBase64(data: Uint8Array): string {
	let binary = "";
	// In pieces: spreading a large array into one call overflows the stack.
	for (let i = 0; i < data.length; i += 0x8000) {
		binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export function fromBase64(text: string): Bytes {
	const binary = atob(text);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** A copy backed by its own ArrayBuffer, for bytes that came from elsewhere. */
export function toBytes(data: ArrayBuffer | ArrayBufferView): Bytes {
	if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
	const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	return new Uint8Array(view);
}

/** 16 random bytes as 32 hex characters: a new vault or file id. */
export function newId(): string {
	return toHex(randomBytes(16));
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
