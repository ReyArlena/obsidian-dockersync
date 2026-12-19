// Symbolic links on a real file system: one device keeps its vault in a
// folder on disk, where folders are swapped for links and back, and syncs
// with a device in memory. Wired the way the plugin wires the link index to
// the engine.

import { afterEach, describe, expect, test } from "bun:test";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { LinkIndex, LinkSource, Settled, settleLinks } from "../src/app/links";
import { SyncReport } from "../src/core/engine";
import { FileStat, VaultFs } from "../src/core/types";
import { Bytes, toBytes } from "../src/crypto/bytes";
import { Device, World } from "./support/devices";

/** Creating links needs a permission on Windows that a test run may not have. */
const CAN_LINK = process.platform !== "win32";

/** A vault in a folder on disk. It follows links, as Obsidian does on desktop. */
class DiskFs implements VaultFs, LinkSource {
	readonly trash: string[] = [];

	constructor(readonly root: string) {}

	full(path: string): string {
		return join(this.root, path);
	}

	private walk(folder: string, files: string[], folders: string[]): void {
		for (const name of readdirSync(this.full(folder))) {
			const path = folder === "" ? name : `${folder}/${name}`;
			let stat;
			try {
				stat = statSync(this.full(path));
			} catch {
				// A link that points at nothing.
				continue;
			}
			if (stat.isDirectory()) {
				folders.push(path);
				this.walk(path, files, folders);
			} else {
				files.push(path);
			}
		}
	}

	files = (): string[] => {
		const files: string[] = [];
		this.walk("", files, []);
		return files;
	};

	folders = (): string[] => {
		const folders: string[] = [];
		this.walk("", [], folders);
		return folders;
	};

	isLink = (path: string): Promise<boolean> => {
		try {
			return Promise.resolve(lstatSync(this.full(path)).isSymbolicLink());
		} catch {
			return Promise.resolve(false);
		}
	};

	exists = (path: string): Promise<boolean> => {
		try {
			statSync(this.full(path));
			return Promise.resolve(true);
		} catch {
			return Promise.resolve(false);
		}
	};

	private statNow(path: string): FileStat | null {
		try {
			const stat = statSync(this.full(path));
			return stat.isFile() ? { path, mtime: Math.floor(stat.mtimeMs), size: stat.size } : null;
		} catch {
			return null;
		}
	}

	list(): Promise<FileStat[]> {
		return Promise.resolve(this.files().map((path) => this.statNow(path)!));
	}

	stat(path: string): Promise<FileStat | null> {
		return Promise.resolve(this.statNow(path));
	}

	read(path: string): Promise<Bytes> {
		return Promise.resolve(toBytes(readFileSync(this.full(path))));
	}

	write(path: string, data: Bytes, mtime?: number): Promise<FileStat> {
		mkdirSync(dirname(this.full(path)), { recursive: true });
		writeFileSync(this.full(path), data);
		if (mtime !== undefined && mtime > 0) utimesSync(this.full(path), mtime / 1000, mtime / 1000);
		return Promise.resolve(this.statNow(path)!);
	}

	remove(path: string): Promise<void> {
		rmSync(this.full(path));
		this.trash.push(path);
		return Promise.resolve();
	}

	rename(from: string, to: string): Promise<void> {
		mkdirSync(dirname(this.full(to)), { recursive: true });
		renameSync(this.full(from), this.full(to));
		return Promise.resolve();
	}

	// What a person does to the vault.

	put(path: string, text: string): void {
		mkdirSync(dirname(this.full(path)), { recursive: true });
		writeFileSync(this.full(path), text);
	}

	/** Every file and its text, as Obsidian would show them. */
	snapshot(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const path of this.files().sort()) out[path] = readFileSync(this.full(path), "utf8");
		return out;
	}
}

/** Every file below a folder and its text, whatever the vault makes of it. */
function contents(folder: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (inside: string): void => {
		for (const name of readdirSync(join(folder, inside)).sort()) {
			const path = inside === "" ? name : `${inside}/${name}`;
			if (lstatSync(join(folder, path)).isDirectory()) walk(path);
			else out[path] = readFileSync(join(folder, path), "utf8");
		}
	};
	walk("");
	return out;
}

interface Desk {
	world: World;
	/** A device in memory. */
	phone: Device;
	/** The files of the device on disk. */
	disk: DiskFs;
	/** A folder outside the vault, for links to point at. */
	outside: string;
	links: LinkIndex;
	/** What the plugin would have told the person, in order. */
	told: Settled[];
	/** One sync of the device on disk, with what the plugin does before and after it. */
	sync(): Promise<SyncReport>;
	/** Syncs both devices until nothing changes any more. */
	settle(): Promise<void>;
}

const made: string[] = [];

afterEach(() => {
	for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A phone in memory and a computer on disk that already share the given files. */
async function desk(files: Record<string, string>): Promise<Desk> {
	const base = mkdtempSync(join(tmpdir(), "dockersync-links-"));
	made.push(base);
	const outside = join(base, "outside");
	mkdirSync(join(base, "vault"));
	mkdirSync(outside);

	const world = new World();
	const phone = await world.device("Phone");
	const computer = await world.device("Computer");
	const disk = new DiskFs(join(base, "vault"));
	const links = new LinkIndex(disk);
	computer.vault = disk;
	computer.isExcluded = (path) => links.skipped(path);
	computer.maySync = async (path) => !(await links.check(path));
	await computer.restart();

	const told: Settled[] = [];
	const settleNow = async (): Promise<void> => {
		const settled = await settleLinks(links, computer.engine, (path) => path);
		if (settled) told.push(settled);
	};
	const sync = async (): Promise<SyncReport> => {
		await links.recheck();
		await settleNow();
		const report = await computer.syncClean({ allowMassDelete: true });
		await settleNow();
		return report;
	};
	const settle = async (): Promise<void> => {
		for (let round = 0; round < 10; round++) {
			const there = await phone.syncClean({ allowMassDelete: true });
			const here = await sync();
			if (there.pulled + there.pushed + here.pulled + here.pushed === 0) return;
		}
		throw new Error("the devices did not settle");
	};

	await links.refresh();
	for (const [path, text] of Object.entries(files)) phone.fs.put(path, text);
	await settle();
	told.length = 0;
	return { world, phone, disk, outside, links, told, sync, settle };
}

/** Swaps a folder of the vault for a link to a folder outside it that holds the given files. */
function swapForLink(d: Desk, folder: string, behind: Record<string, string>, keep = false): string {
	const target = join(d.outside, folder.replaceAll("/", "-"));
	if (keep) renameSync(d.disk.full(folder), target);
	else {
		rmSync(d.disk.full(folder), { recursive: true });
		mkdirSync(target);
	}
	for (const [path, text] of Object.entries(behind)) {
		mkdirSync(dirname(join(target, path)), { recursive: true });
		writeFileSync(join(target, path), text);
	}
	symlinkSync(target, d.disk.full(folder));
	return target;
}

describe.skipIf(!CAN_LINK)("a folder swapped for a link while syncing", () => {
	const shared = { "Notes/a.md": "one\n", "Notes/b.md": "two\n", "Notes/deep/c.md": "three\n", "d.md": "four\n" };

	test("nothing of what is behind the link is sent, and nothing is deleted elsewhere", async () => {
		const d = await desk(shared);
		// Other files behind the same names, one file gone and one new: all of it would be sent.
		const behind = { "a.md": "one, behind the link\n", "new.md": "only behind the link\n" };
		const target = swapForLink(d, "Notes", behind);
		// No event tells the plugin: it finds out when it is about to send.
		const report = await d.sync();
		expect(report).toMatchObject({ pushed: 0, pulled: 0, heldDeletes: 0 });
		await d.settle();
		expect(d.phone.fs.snapshot()).toEqual(shared);
		expect(d.phone.fs.trash).toEqual([]);
		expect(contents(target)).toEqual(behind);
		expect(d.links.known).toEqual(["Notes/"]);
		expect(d.told).toEqual([{ found: ["Notes/"], stopped: ["Notes/"], freed: [] }]);
	});

	test("changes from the other device are not written through the link", async () => {
		const d = await desk(shared);
		// The folder itself was moved out and linked back, with everything in it.
		const target = swapForLink(d, "Notes", {}, true);
		const before = contents(target);
		d.phone.fs.put("Notes/a.md", "one, edited on the phone\n");
		d.phone.fs.delete("Notes/b.md");
		d.phone.fs.put("Notes/new.md", "new on the phone\n");
		d.phone.fs.move("d.md", "Notes/d.md");
		await d.settle();
		expect(contents(target)).toEqual(before);
		// What was moved into the folder on the phone is gone here, like everything else in it.
		expect(d.disk.snapshot()).toEqual({ "Notes/a.md": "one\n", "Notes/b.md": "two\n", "Notes/deep/c.md": "three\n" });
		expect(d.disk.trash).toEqual(["d.md"]);
		expect(d.told).toEqual([{ found: ["Notes/"], stopped: ["Notes/"], freed: [] }]);
	});

	test("a folder further down is found too, and the rest of the folder above it goes on syncing", async () => {
		const d = await desk(shared);
		const target = swapForLink(d, "Notes/deep", { "c.md": "three, behind the link\n" });
		d.disk.put("Notes/a.md", "one, edited on the computer\n");
		await d.settle();
		expect(d.phone.fs.snapshot()).toEqual({ ...shared, "Notes/a.md": "one, edited on the computer\n" });
		expect(contents(target)).toEqual({ "c.md": "three, behind the link\n" });
		expect(d.links.known).toEqual(["Notes/deep/"]);
	});

	test("a file swapped for a link is not sent either", async () => {
		const d = await desk(shared);
		const target = join(d.outside, "elsewhere.md");
		writeFileSync(target, "kept outside the vault\n");
		rmSync(d.disk.full("d.md"));
		symlinkSync(target, d.disk.full("d.md"));
		d.phone.fs.put("d.md", "four, edited on the phone\n");
		await d.settle();
		expect(readFileSync(target, "utf8")).toBe("kept outside the vault\n");
		expect(d.phone.fs.text("d.md")).toBe("four, edited on the phone\n");
		expect(d.links.known).toEqual(["d.md"]);
	});

	test("a link to a folder that is noticed is skipped before anything is compared", async () => {
		const d = await desk(shared);
		swapForLink(d, "Notes", { "a.md": "behind the link\n" });
		// Obsidian reported files going and coming.
		d.links.touched();
		await d.links.recheck();
		expect(d.links.skipped("Notes/a.md")).toBe(true);
		expect(await d.sync()).toMatchObject({ pushed: 0, pulled: 0 });
	});
});

describe.skipIf(!CAN_LINK)("a link swapped back for a folder", () => {
	const shared = { "Notes/a.md": "one\n", "Notes/b.md": "two\n", "d.md": "four\n" };

	test("the folder is synced again, with what happened meanwhile, and nothing is deleted", async () => {
		const d = await desk(shared);
		swapForLink(d, "Notes", { "a.md": "behind the link\n" });
		await d.settle();
		d.phone.fs.put("Notes/b.md", "two, edited while the folder was a link\n");
		d.phone.fs.put("Notes/new.md", "made while the folder was a link\n");
		await d.settle();
		d.told.length = 0;

		// A real folder again, with one of the files in it as it was and one made here.
		rmSync(d.disk.full("Notes"));
		d.disk.put("Notes/a.md", "one\n");
		d.disk.put("Notes/here.md", "made on the computer\n");
		await d.settle();
		const all = {
			"Notes/a.md": "one\n",
			"Notes/b.md": "two, edited while the folder was a link\n",
			"Notes/new.md": "made while the folder was a link\n",
			"Notes/here.md": "made on the computer\n",
			"d.md": "four\n",
		};
		expect(d.disk.snapshot()).toEqual(all);
		expect(d.phone.fs.snapshot()).toEqual(all);
		expect(d.phone.fs.trash).toEqual([]);
		expect(d.links.known).toEqual([]);
		expect(d.told).toEqual([{ found: [], stopped: [], freed: ["Notes/"] }]);
	});

	test("notes that are as they were take what changed elsewhere meanwhile, without a second copy", async () => {
		const d = await desk(shared);
		// Moved out and linked back, and later moved back in: the same files all along.
		const target = swapForLink(d, "Notes", {}, true);
		await d.settle();
		d.phone.fs.put("Notes/a.md", "one, edited while the folder was a link\n");
		d.phone.fs.delete("Notes/b.md");
		await d.settle();
		expect(contents(target)).toEqual({ "a.md": "one\n", "b.md": "two\n" });

		rmSync(d.disk.full("Notes"));
		renameSync(target, d.disk.full("Notes"));
		await d.settle();
		const all = { "Notes/a.md": "one, edited while the folder was a link\n", "d.md": "four\n" };
		expect(d.disk.snapshot()).toEqual(all);
		expect(d.phone.fs.snapshot()).toEqual(all);
		// The note that was deleted on the phone is deleted here, now that the folder is synced again.
		expect(d.disk.trash).toEqual(["Notes/b.md"]);
	});

	test("a note changed behind the link and elsewhere is merged when the folder is real again", async () => {
		const d = await desk({ "Notes/a.md": "first line\n\nsecond line\n\nthird line\n" });
		const target = swapForLink(d, "Notes", {}, true);
		await d.settle();
		writeFileSync(join(target, "a.md"), "first line, from the computer\n\nsecond line\n\nthird line\n");
		d.phone.fs.put("Notes/a.md", "first line\n\nsecond line\n\nthird line, from the phone\n");
		await d.settle();
		rmSync(d.disk.full("Notes"));
		renameSync(target, d.disk.full("Notes"));
		await d.settle();
		const merged = "first line, from the computer\n\nsecond line\n\nthird line, from the phone\n";
		expect(d.disk.snapshot()).toEqual({ "Notes/a.md": merged });
		expect(d.phone.fs.snapshot()).toEqual({ "Notes/a.md": merged });
	});

	test("a link that is removed brings the folder back from the server", async () => {
		const d = await desk(shared);
		swapForLink(d, "Notes", {}, true);
		// Obsidian reported that the folder changed on disk. A link nobody knows of is a folder like any other.
		d.links.touched();
		await d.settle();
		rmSync(d.disk.full("Notes"));
		await d.settle();
		expect(d.disk.snapshot()).toEqual(shared);
		expect(d.phone.fs.snapshot()).toEqual(shared);
		expect(d.phone.fs.trash).toEqual([]);
	});

	test("an empty folder in place of the link brings the files back instead of deleting them", async () => {
		const d = await desk(shared);
		swapForLink(d, "Notes", {});
		await d.settle();
		rmSync(d.disk.full("Notes"));
		mkdirSync(d.disk.full("Notes"));
		await d.settle();
		expect(d.disk.snapshot()).toEqual(shared);
		expect(d.phone.fs.snapshot()).toEqual(shared);
	});
});

describe.skipIf(!CAN_LINK)("links that were there from the start", () => {
	test("a linked folder is never sent, and a file made elsewhere at its path is not written into it", async () => {
		const d = await desk({ "d.md": "four\n" });
		const target = join(d.outside, "repo");
		mkdirSync(target);
		writeFileSync(join(target, "big.md"), "not a note of this vault\n");
		symlinkSync(target, d.disk.full("Repo"));
		d.links.touched();
		d.phone.fs.put("Repo/from-phone.md", "made on the phone\n");
		await d.settle();
		expect(d.phone.fs.snapshot()).toEqual({ "d.md": "four\n", "Repo/from-phone.md": "made on the phone\n" });
		expect(contents(target)).toEqual({ "big.md": "not a note of this vault\n" });
		// A link that held nothing synced is not something to tell the person about.
		expect(d.told).toEqual([{ found: ["Repo/"], stopped: [], freed: [] }]);
	});
});
