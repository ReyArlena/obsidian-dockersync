// The stash folder: copies of files of this device that sync replaced with
// another version. Each is kept for a week.

import { App } from "obsidian";

import { parseStashName, StashedFile, stashExpiry, stashName } from "../app/stash";
import { Bytes, toBytes } from "../crypto/bytes";

export class Stash {
	constructor(
		private readonly app: App,
		/** The folder, as a path in the vault. */
		readonly dir: string,
	) {}

	/** Keeps a copy of what `path` held. */
	async add(path: string, data: Bytes): Promise<void> {
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
		const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
		await adapter.writeBinary(`${this.dir}/${stashName(Date.now(), path)}`, copy);
	}

	/** The copies that are there, newest first. */
	async list(): Promise<StashedFile[]> {
		const adapter = this.app.vault.adapter;
		if (!(await adapter.exists(this.dir))) return [];
		const found: StashedFile[] = [];
		for (const file of (await adapter.list(this.dir)).files) {
			const copy = parseStashName(file.slice(file.lastIndexOf("/") + 1));
			if (copy) found.push(copy);
		}
		return found.sort((a, b) => b.time - a.time);
	}

	async read(copy: StashedFile): Promise<Bytes> {
		return toBytes(await this.app.vault.adapter.readBinary(`${this.dir}/${copy.name}`));
	}

	async remove(copy: StashedFile): Promise<void> {
		await this.app.vault.adapter.remove(`${this.dir}/${copy.name}`);
	}

	/** Removes the copies that were kept long enough. */
	async prune(now = Date.now()): Promise<void> {
		for (const copy of await this.list()) {
			if (stashExpiry(copy.time) < now) await this.remove(copy);
		}
	}
}
