// Encryption format version 1, as described in docs/FORMAT.md of the server
// repository. Checked against spec/vectors/v1.json.

import { Bytes, concat, fromBase64, fromHex, fromUtf8, randomBytes, toBase64, toHex, utf8 } from "./bytes";

export const FORMAT_VERSION = 1;
export const DEFAULT_CHUNK_SIZE = 1024 * 1024;

const NONCE_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = 8;
const MAGIC = utf8("DSB1");
const INFO_PREFIX = "dockersync/v1/";
const META_AAD = utf8("dockersync/v1/meta");

/** Thrown when data cannot be decrypted: wrong key, or changed data. */
export class DecryptError extends Error {
	constructor(message = "could not decrypt: wrong key or damaged data") {
		super(message);
		this.name = "DecryptError";
	}
}

/** What the server must not see about a file version. */
export interface Meta {
	/** Path inside the vault, with `/` separators. */
	path: string;
	/** Modified time in milliseconds since the Unix epoch. */
	mtime: number;
	/** Size of the plaintext in bytes. */
	size: number;
	/** Content tag. */
	tag: string;
	/** Fields written by newer versions are kept. */
	[extra: string]: unknown;
}

/** HKDF-SHA256 with an empty salt and the info `dockersync/v1/<label>`. */
export async function deriveKey(key: Bytes, label: Uint8Array): Promise<Bytes> {
	const material = await crypto.subtle.importKey("raw", key, "HKDF", false, ["deriveBits"]);
	const info = concat(utf8(INFO_PREFIX), label);
	const bits = await crypto.subtle.deriveBits(
		{ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info },
		material,
		256,
	);
	return new Uint8Array(bits);
}

export function aesKey(raw: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function hmacKey(raw: Bytes): Promise<CryptoKey> {
	return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

export async function seal(key: CryptoKey, nonce: Bytes, aad: Bytes, plaintext: Bytes): Promise<Bytes> {
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, key, plaintext);
	return new Uint8Array(sealed);
}

export async function open(key: CryptoKey, nonce: Bytes, aad: Bytes, sealed: Bytes): Promise<Bytes> {
	try {
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, key, sealed);
		return new Uint8Array(plain);
	} catch {
		throw new DecryptError();
	}
}

export async function hmac(key: CryptoKey, data: Bytes): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

/** Associated data of a chunk: file id, chunk index, and whether it is the last. */
function chunkAad(fileId: Bytes, index: number, last: boolean): Bytes {
	const aad = new Uint8Array(fileId.length + 5);
	aad.set(fileId, 0);
	new DataView(aad.buffer).setUint32(fileId.length, index, true);
	aad[fileId.length + 4] = last ? 1 : 0;
	return aad;
}

/** Encrypts the content of a file. `nonceFor` is only passed by tests. */
export async function encryptBlob(
	fileKey: CryptoKey,
	fileId: Bytes,
	plaintext: Bytes,
	chunkSize = DEFAULT_CHUNK_SIZE,
	nonceFor: (index: number) => Bytes = () => randomBytes(NONCE_LEN),
): Promise<Bytes> {
	// An empty file is one empty chunk, so that it still carries a tag.
	const count = Math.max(1, Math.ceil(plaintext.length / chunkSize));
	const out = new Uint8Array(HEADER_LEN + plaintext.length + count * (NONCE_LEN + TAG_LEN));
	out.set(MAGIC, 0);
	new DataView(out.buffer).setUint32(4, chunkSize, true);

	let offset = HEADER_LEN;
	for (let index = 0; index < count; index++) {
		const chunk = plaintext.subarray(index * chunkSize, (index + 1) * chunkSize);
		const nonce = nonceFor(index);
		const sealed = await seal(fileKey, nonce, chunkAad(fileId, index, index + 1 === count), chunk);
		out.set(nonce, offset);
		out.set(sealed, offset + NONCE_LEN);
		offset += NONCE_LEN + sealed.length;
	}
	return out;
}

/** Decrypts the content of a file. */
export async function decryptBlob(fileKey: CryptoKey, fileId: Bytes, blob: Bytes): Promise<Bytes> {
	if (blob.length < HEADER_LEN + NONCE_LEN + TAG_LEN) throw new DecryptError("blob is cut short or malformed");
	if (!MAGIC.every((byte, i) => blob[i] === byte)) throw new DecryptError("not a Docker Sync blob");
	const chunkSize = new DataView(blob.buffer, blob.byteOffset).getUint32(4, true);
	if (chunkSize === 0) throw new DecryptError("blob is cut short or malformed");

	const sealedSize = NONCE_LEN + chunkSize + TAG_LEN;
	const body = blob.subarray(HEADER_LEN);
	const parts: Bytes[] = [];
	let index = 0;
	for (let offset = 0; offset < body.length; offset += sealedSize, index++) {
		const chunk = body.subarray(offset, offset + sealedSize);
		if (chunk.length < NONCE_LEN + TAG_LEN) throw new DecryptError("blob is cut short or malformed");
		const last = offset + sealedSize >= body.length;
		const aad = chunkAad(fileId, index, last);
		parts.push(await open(fileKey, chunk.slice(0, NONCE_LEN), aad, chunk.slice(NONCE_LEN)));
	}
	return concat(...parts);
}

export async function encryptMeta(
	metaKey: CryptoKey,
	fileId: Bytes,
	meta: Meta,
	nonce: Bytes = randomBytes(NONCE_LEN),
): Promise<string> {
	const sealed = await seal(metaKey, nonce, concat(META_AAD, fileId), utf8(JSON.stringify(meta)));
	return toBase64(concat(nonce, sealed));
}

export async function decryptMeta(metaKey: CryptoKey, fileId: Bytes, encoded: string): Promise<Meta> {
	let raw: Bytes;
	try {
		raw = fromBase64(encoded);
	} catch {
		throw new DecryptError("metadata is not valid base64");
	}
	if (raw.length < NONCE_LEN + TAG_LEN) throw new DecryptError("metadata is cut short");
	const plain = await open(metaKey, raw.slice(0, NONCE_LEN), concat(META_AAD, fileId), raw.slice(NONCE_LEN));
	const meta: unknown = JSON.parse(fromUtf8(plain));
	if (!isMeta(meta)) throw new DecryptError("metadata has an unexpected shape");
	return meta;
}

function isMeta(value: unknown): value is Meta {
	if (typeof value !== "object" || value === null) return false;
	const meta = value as Record<string, unknown>;
	return (
		typeof meta.path === "string" &&
		typeof meta.mtime === "number" &&
		typeof meta.size === "number" &&
		typeof meta.tag === "string"
	);
}

/** The keys of one vault, and everything that is done with them. */
export class VaultKeys {
	private fileKeys = new Map<string, CryptoKey>();

	private constructor(
		private readonly metaKey: CryptoKey,
		private readonly contentKey: Bytes,
		private readonly tagKey: CryptoKey,
		private readonly pathKey: CryptoKey,
		private readonly linkKey: CryptoKey,
	) {}

	static async from(vaultKey: Bytes): Promise<VaultKeys> {
		const [meta, content, tag, path, link] = await Promise.all(
			["meta", "content", "tag", "path", "link"].map((label) => deriveKey(vaultKey, utf8(label))),
		);
		return new VaultKeys(
			await aesKey(meta!),
			content!,
			await hmacKey(tag!),
			await hmacKey(path!),
			await hmacKey(link!),
		);
	}

	/** The key that encrypts the content of one file. */
	async fileKey(fileId: string): Promise<CryptoKey> {
		let key = this.fileKeys.get(fileId);
		if (!key) {
			key = await aesKey(await deriveKey(this.contentKey, concat(utf8("file/"), fromHex(fileId))));
			// Keys are cheap to derive again, so the cache only has to cover a burst.
			if (this.fileKeys.size >= 512) this.fileKeys.clear();
			this.fileKeys.set(fileId, key);
		}
		return key;
	}

	async encryptBlob(fileId: string, plaintext: Bytes): Promise<Bytes> {
		return encryptBlob(await this.fileKey(fileId), fromHex(fileId), plaintext);
	}

	async decryptBlob(fileId: string, blob: Bytes): Promise<Bytes> {
		return decryptBlob(await this.fileKey(fileId), fromHex(fileId), blob);
	}

	encryptMeta(fileId: string, meta: Meta): Promise<string> {
		return encryptMeta(this.metaKey, fromHex(fileId), meta);
	}

	decryptMeta(fileId: string, encoded: string): Promise<Meta> {
		return decryptMeta(this.metaKey, fromHex(fileId), encoded);
	}

	/** Two versions with the same tag have the same content. */
	async contentTag(plaintext: Bytes): Promise<string> {
		return toHex(await hmac(this.tagKey, plaintext));
	}

	/** Lets the server refuse two files at one path without learning the path. */
	async pathTag(path: string): Promise<string> {
		return toHex(await hmac(this.pathKey, utf8(normalisePath(path))));
	}

	/** What share pages use to link to a note. */
	async linkToken(fileId: string): Promise<string> {
		return toHex((await hmac(this.linkKey, fromHex(fileId))).subarray(0, 16));
	}
}

/** Paths that differ only in case or Unicode form count as the same path. */
export function normalisePath(path: string): string {
	return path.normalize("NFC").toLowerCase();
}
