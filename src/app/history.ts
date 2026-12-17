// Reading the history the server keeps: older versions of a file and files
// that were deleted. Everything is decrypted here, on the device.

import { Bytes } from "../crypto/bytes";
import { Meta, VaultKeys } from "../crypto/format";
import { Remote, RemoteRecord } from "../core/types";

export interface Version {
	record: RemoteRecord;
	/** Path, size and time of this version. Null if it cannot be read with this key. */
	meta: Meta | null;
}

async function readMeta(keys: VaultKeys, record: RemoteRecord): Promise<Meta | null> {
	try {
		return await keys.decryptMeta(record.id, record.meta);
	} catch {
		return null;
	}
}

/** The versions of a file the server still has, newest first. */
export async function listVersions(remote: Remote, keys: VaultKeys, fileId: string): Promise<Version[]> {
	const records = await remote.versions(fileId);
	return Promise.all(records.map(async (record) => ({ record, meta: await readMeta(keys, record) })));
}

/** The content of one version. */
export async function readVersion(remote: Remote, keys: VaultKeys, record: RemoteRecord): Promise<Bytes> {
	if (!record.blob) throw new Error("This version has no content.");
	return keys.decryptBlob(record.id, await remote.download(record.blob));
}

/** The deleted files that can still be brought back, most recently deleted first. */
export async function listDeleted(remote: { deleted(): Promise<RemoteRecord[]> }, keys: VaultKeys): Promise<Version[]> {
	const records = await remote.deleted();
	return Promise.all(records.map(async (record) => ({ record, meta: await readMeta(keys, record) })));
}

/** What a deleted file last contained. */
export async function lastContent(remote: Remote, keys: VaultKeys, fileId: string): Promise<{ version: Version; data: Bytes } | null> {
	for (const version of await listVersions(remote, keys, fileId)) {
		if (version.record.deleted || !version.record.blob) continue;
		return { version, data: await readVersion(remote, keys, version.record) };
	}
	return null;
}
