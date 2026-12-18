// The same test vectors the server's Rust implementation is checked against.

import { describe, expect, test } from "bun:test";

import vectors from "../spec/vectors/v1.json";
import { fromBase64, fromHex, toBase64, toHex, utf8 } from "../src/crypto/bytes";
import { Envelope, unwrapKey, wrapKey } from "../src/crypto/envelope";
import {
	DecryptError,
	Meta,
	VaultKeys,
	aesKey,
	decryptBlob,
	decryptMeta,
	deriveKey,
	encryptBlob,
	encryptMeta,
} from "../src/crypto/format";
import { normalisePassphrase } from "../src/crypto/passphrase";

const vaultKey = fromHex(vectors.vault_key);
const sub = vectors.sub_keys;

describe("test vectors", () => {
	test("sub-keys", async () => {
		for (const label of ["meta", "content", "tag", "path", "link"] as const) {
			expect(toHex(await deriveKey(vaultKey, utf8(label)))).toBe(sub[label]);
		}
	});

	test("file keys and link tokens", async () => {
		const keys = await VaultKeys.from(vaultKey);
		for (const item of vectors.file_keys) {
			const label = new Uint8Array([...utf8("file/"), ...fromHex(item.file_id)]);
			expect(toHex(await deriveKey(fromHex(sub.content), label))).toBe(item.key);
			expect(await keys.linkToken(item.file_id)).toBe(item.link_token);
		}
	});

	test("passphrase normalisation", () => {
		for (const item of vectors.passphrases) {
			expect(normalisePassphrase(item.input)).toBe(item.normalised);
		}
	});

	test("envelopes open and are written the same way", async () => {
		for (const item of vectors.envelopes) {
			const envelope: Envelope = item.envelope;
			expect(toHex(await unwrapKey(envelope, item.passphrase, vectors.vault_id))).toBe(vectors.vault_key);

			const params = { m: envelope.kdf.m, t: envelope.kdf.t, p: envelope.kdf.p };
			const again = await wrapKey(
				vaultKey,
				item.passphrase,
				vectors.vault_id,
				params,
				fromBase64(envelope.kdf.salt),
				fromBase64(envelope.wrap.nonce),
			);
			expect(again).toEqual(envelope);
			await expect(unwrapKey(envelope, "six words that are wrong ones", vectors.vault_id)).rejects.toThrow(DecryptError);
		}
	});

	test("content tags", async () => {
		const keys = await VaultKeys.from(vaultKey);
		for (const item of vectors.content_tags) {
			expect(await keys.contentTag(fromBase64(item.plaintext))).toBe(item.tag);
		}
	});

	test("blobs decrypt and are written the same way", async () => {
		const keys = await VaultKeys.from(vaultKey);
		for (const item of vectors.blobs) {
			const fileId = fromHex(item.file_id);
			const key = await keys.fileKey(item.file_id);
			const plain = await decryptBlob(key, fileId, fromBase64(item.blob));
			expect(toBase64(plain)).toBe(item.plaintext);

			const nonces = item.nonces.map(fromHex);
			const again = await encryptBlob(key, fileId, plain, item.chunk_size, (index) => nonces[index]!);
			expect(toBase64(again)).toBe(item.blob);
		}
	});

	test("metadata decrypts", async () => {
		const metaKey = await aesKey(fromHex(sub.meta));
		for (const item of vectors.metas) {
			const fileId = fromHex(item.file_id);
			const meta = await decryptMeta(metaKey, fileId, item.encrypted);
			expect(meta).toEqual(item.meta as Meta);
			// JSON key order may differ between implementations, so compare by decrypting.
			const again = await encryptMeta(metaKey, fileId, meta, fromHex(item.nonce));
			expect(await decryptMeta(metaKey, fileId, again)).toEqual(item.meta as Meta);
		}
	});
});

describe("tampering", () => {
	test("a blob does not decrypt for another file or after a change", async () => {
		const keys = await VaultKeys.from(vaultKey);
		const [a, b] = ["01".repeat(16), "02".repeat(16)];
		const key = await keys.fileKey(a);
		const plain = new Uint8Array(48).map((_, i) => i);
		const blob = await encryptBlob(key, fromHex(a), plain, 16);
		expect(await decryptBlob(key, fromHex(a), blob)).toEqual(plain);

		await expect(decryptBlob(key, fromHex(b), blob)).rejects.toThrow(DecryptError);
		// Last chunk removed.
		await expect(decryptBlob(key, fromHex(a), blob.slice(0, blob.length - 44))).rejects.toThrow(DecryptError);
		const flipped = blob.slice();
		flipped[20]! ^= 1;
		await expect(decryptBlob(key, fromHex(a), flipped)).rejects.toThrow(DecryptError);
		await expect(decryptBlob(key, fromHex(a), utf8("nope"))).rejects.toThrow(DecryptError);
	});

	test("round trip through VaultKeys, including a large file", async () => {
		const keys = await VaultKeys.from(vaultKey);
		const id = "0f".repeat(16);
		for (const size of [0, 1, 1024 * 1024, 2 * 1024 * 1024 + 7]) {
			const plain = new Uint8Array(size).map((_, i) => i * 31);
			expect(await keys.decryptBlob(id, await keys.encryptBlob(id, plain))).toEqual(plain);
		}
		const meta: Meta = { path: "a/b.md", mtime: 5, size: 3, tag: "t" };
		expect(await keys.decryptMeta(id, await keys.encryptMeta(id, meta))).toEqual(meta);
		await expect(keys.decryptMeta("0e".repeat(16), await keys.encryptMeta(id, meta))).rejects.toThrow(DecryptError);
	});

	test("paths that differ only in case or Unicode form share a tag", async () => {
		const keys = await VaultKeys.from(vaultKey);
		const tag = await keys.pathTag("Notes/Caf\u00e9.md");
		expect(await keys.pathTag("notes/cafe\u0301.MD")).toBe(tag);
		expect(await keys.pathTag("Notes/Cafe.md")).not.toBe(tag);
	});
});
