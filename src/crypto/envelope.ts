// The vault key wrapped with a key derived from the passphrase. The server
// stores the envelope and cannot open it.

import { argon2id } from "hash-wasm";

import { Bytes, concat, fromBase64, fromHex, randomBytes, toBase64, toBytes, utf8 } from "./bytes";
import { DecryptError, FORMAT_VERSION, aesKey, open, seal } from "./format";
import { normalisePassphrase } from "./passphrase";

const AAD_PREFIX = utf8("dockersync/v1/vault-key");

export interface Envelope {
	v: number;
	kdf: { alg: string; m: number; t: number; p: number; salt: string };
	wrap: { alg: string; nonce: string; ct: string };
}

/** Argon2id cost: memory in KiB, passes, lanes. */
export interface KdfParams {
	m: number;
	t: number;
	p: number;
}

/** 32 MiB, 3 passes. Passphrases are generated, so this stays light enough for phones. */
export const DEFAULT_KDF: KdfParams = { m: 32 * 1024, t: 3, p: 1 };

async function wrappingKey(passphrase: string, salt: Bytes, params: KdfParams): Promise<CryptoKey> {
	const raw = await argon2id({
		password: normalisePassphrase(passphrase),
		salt,
		memorySize: params.m,
		iterations: params.t,
		parallelism: params.p,
		hashLength: 32,
		outputType: "binary",
	});
	return aesKey(toBytes(raw));
}

/** Wraps the vault key. `salt` and `nonce` are only passed by tests. */
export async function wrapKey(
	vaultKey: Bytes,
	passphrase: string,
	vaultId: string,
	params: KdfParams = DEFAULT_KDF,
	salt: Bytes = randomBytes(16),
	nonce: Bytes = randomBytes(12),
): Promise<Envelope> {
	const key = await wrappingKey(passphrase, salt, params);
	const sealed = await seal(key, nonce, concat(AAD_PREFIX, fromHex(vaultId)), vaultKey);
	return {
		v: FORMAT_VERSION,
		kdf: { alg: "argon2id", m: params.m, t: params.t, p: params.p, salt: toBase64(salt) },
		wrap: { alg: "aes-256-gcm", nonce: toBase64(nonce), ct: toBase64(sealed) },
	};
}

/** Opens an envelope. Throws `DecryptError` if the passphrase is wrong. */
export async function unwrapKey(envelope: Envelope, passphrase: string, vaultId: string): Promise<Bytes> {
	if (envelope.v !== FORMAT_VERSION) {
		throw new Error(`This vault uses encryption format ${envelope.v}. Update the plugin.`);
	}
	if (envelope.kdf?.alg !== "argon2id" || envelope.wrap?.alg !== "aes-256-gcm") {
		throw new Error("This vault uses an encryption method this version does not know. Update the plugin.");
	}
	const params = { m: envelope.kdf.m, t: envelope.kdf.t, p: envelope.kdf.p };
	const key = await wrappingKey(passphrase, fromBase64(envelope.kdf.salt), params);
	const aad = concat(AAD_PREFIX, fromHex(vaultId));
	const vaultKey = await open(key, fromBase64(envelope.wrap.nonce), aad, fromBase64(envelope.wrap.ct));
	if (vaultKey.length !== 32) throw new DecryptError();
	return vaultKey;
}
