// When syncs happen and what the status says, against the real server.

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { ManagerOptions, Status, SyncManager } from "../src/app/manager";
import { SyncReport } from "../src/core/engine";
import { newId, randomBytes } from "../src/crypto/bytes";
import { wrapKey } from "../src/crypto/envelope";
import { VaultKeys } from "../src/crypto/format";
import { ServerClient } from "../src/transport/client";
import { Http } from "../src/transport/http";
import { fetchHttp } from "./support/http";
import { Clock, MemoryFs, MemoryStore } from "./support/memory";
import { HAVE_SERVER, RealServer, startServer } from "./support/server";

async function until(check: () => boolean, what = "condition"): Promise<void> {
	for (let i = 0; i < 400 && !check(); i++) await new Promise((wait) => setTimeout(wait, 10));
	if (!check()) throw new Error(`timed out waiting for: ${what}`);
}

const pause = (ms: number): Promise<void> => new Promise((wait) => setTimeout(wait, ms));

describe.skipIf(!HAVE_SERVER)("sync manager", () => {
	let server: RealServer;
	let accountKey: string;
	const clock = new Clock();
	const managers: SyncManager[] = [];

	beforeAll(async () => {
		server = await startServer();
		accountKey = server.addUser("rey");
	});
	afterEach(() => {
		for (const manager of managers.splice(0)) manager.stop();
	});
	afterAll(async () => {
		await server?.stop();
	});

	async function newVault(): Promise<{ id: string; key: Uint8Array<ArrayBuffer> }> {
		const client = new ServerClient(fetchHttp, server.url);
		await client.signIn("rey", accountKey, "Setup", true);
		const id = newId();
		const key = randomBytes(32);
		await client.createVault(id, "Notes", await wrapKey(key, "some words to wrap the key with", id, { m: 256, t: 1, p: 1 }));
		return { id, key };
	}

	async function device(name: string, vault: { id: string; key: Uint8Array<ArrayBuffer> }, extra: Partial<ManagerOptions> = {}) {
		const net = { down: false };
		const http: Http = (request) => (net.down ? Promise.reject(new Error("network is down")) : fetchHttp(request));
		const client = new ServerClient(http, server.url);
		const signed = await client.signIn("rey", accountKey, name, true);
		const fs = new MemoryFs(clock);
		const store = new MemoryStore();
		const statuses: Status[] = [];
		const reports: SyncReport[] = [];
		const start = async (): Promise<SyncManager> => {
			const manager = await SyncManager.start({
				client,
				vaultId: vault.id,
				keys: await VaultKeys.from(vault.key),
				fs,
				store,
				deviceName: name,
				timers: globalThis,
				onStatus: (status) => statuses.push(status),
				onReport: (report) => reports.push(report),
				changeDelay: 40,
				retryDelay: 30,
				interval: 60_000,
				...extra,
			});
			managers.push(manager);
			return manager;
		};
		const manager = await start();
		await until(() => manager.status.lastSync !== null || manager.status.state !== "syncing", `${name} first sync`);
		return { client, fs, manager, statuses, reports, net, deviceId: signed.device_id, start };
	}

	test("a change reaches the other device by itself", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault);
		const phone = await device("Phone", vault);
		await until(() => phone.manager.status.live === "connected", "live connection");

		laptop.fs.put("Note.md", "written on the laptop\n");
		laptop.manager.noteChange("Note.md");
		expect(laptop.manager.status.waiting).toBe(1);

		await until(() => phone.fs.text("Note.md") === "written on the laptop\n", "the note on the phone");
		expect(laptop.manager.status).toMatchObject({ state: "idle", waiting: 0, lastError: null });
		expect(laptop.statuses.some((status) => status.state === "syncing")).toBe(true);
		expect(laptop.reports).toHaveLength(1);
		expect(phone.reports).toHaveLength(1);

		// The laptop's own change coming back as a notice does not start another sync.
		await pause(150);
		expect(laptop.reports).toHaveLength(1);
	});

	test("typing is collected into one sync", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault);
		for (let i = 0; i < 8; i++) {
			laptop.fs.put("Note.md", `draft ${i}\n`);
			laptop.manager.noteChange("Note.md");
			await pause(10);
		}
		await until(() => laptop.manager.status.state === "idle" && laptop.manager.status.waiting === 0, "the upload");
		expect(laptop.reports.map((report) => report.pushed)).toEqual([1]);
	});

	test("without the live connection the timer still syncs", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault, { live: false });
		const phone = await device("Phone", vault, { live: false, interval: 60 });
		expect(phone.manager.status.live).toBe("off");
		laptop.fs.put("Note.md", "one\n");
		await laptop.manager.syncNow();
		await until(() => phone.fs.text("Note.md") === "one\n", "the note on the phone");
	});

	test("offline is noticed, and syncing picks up again by itself", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault, { live: false });
		const phone = await device("Phone", vault, { live: false });

		laptop.net.down = true;
		laptop.fs.put("Note.md", "written offline\n");
		expect(await laptop.manager.syncNow()).toBeNull();
		expect(laptop.manager.status).toMatchObject({ state: "offline", waiting: 0 });
		expect(laptop.manager.status.lastError).toContain("Could not reach the server");
		await pause(100);
		expect(laptop.manager.status.state).toBe("offline");
		expect(laptop.fs.text("Note.md")).toBe("written offline\n");

		laptop.net.down = false;
		await until(() => laptop.manager.status.state === "idle", "the retry");
		expect(laptop.manager.status.lastError).toBeNull();
		await phone.manager.syncNow();
		expect(phone.fs.text("Note.md")).toBe("written offline\n");
	});

	test("a device that was signed out on the server stops and says so", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault);
		const phone = await device("Phone", vault);
		await laptop.client.signOutDevice(phone.deviceId);

		phone.fs.put("Note.md", "never uploaded\n");
		expect(await phone.manager.syncNow()).toBeNull();
		expect(phone.manager.status.state).toBe("signed-out");
		expect(phone.manager.status.live).toBe("off");
		const count = phone.statuses.length;
		phone.manager.noteChange("Note.md");
		phone.manager.wake();
		await pause(150);
		expect(phone.statuses.filter((status) => status.state === "syncing").length).toBe(
			phone.statuses.slice(0, count).filter((status) => status.state === "syncing").length,
		);
		expect(phone.fs.text("Note.md")).toBe("never uploaded\n");
	});

	test("pausing stops syncing until it is resumed", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault);
		const phone = await device("Phone", vault);
		phone.manager.pause();
		expect(phone.manager.status).toMatchObject({ state: "paused", live: "off" });

		laptop.fs.put("Note.md", "one\n");
		await laptop.manager.syncNow();
		phone.fs.put("Phone.md", "two\n");
		phone.manager.noteChange("Phone.md");
		await pause(150);
		expect(phone.fs.text("Note.md")).toBeUndefined();

		phone.manager.resume();
		await until(() => phone.fs.text("Note.md") === "one\n", "the note after resuming");
		await until(() => phone.manager.status.state === "idle" && phone.manager.status.waiting === 0, "the upload");
		await laptop.manager.syncNow();
		expect(laptop.fs.text("Phone.md")).toBe("two\n");
	});

	test("a large deletion waits for a yes", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault, { live: false });
		const phone = await device("Phone", vault, { live: false });
		for (let i = 0; i < 30; i++) laptop.fs.put(`note ${i}.md`, `text ${i}\n`);
		await laptop.manager.syncNow();
		await phone.manager.syncNow();

		for (let i = 0; i < 25; i++) laptop.fs.delete(`note ${i}.md`);
		await laptop.manager.syncNow();
		expect(laptop.manager.status).toMatchObject({ state: "idle", heldDeletes: 25 });
		await phone.manager.syncNow();
		expect(phone.fs.files.size).toBe(30);

		await laptop.manager.syncNow({ allowMassDelete: true });
		expect(laptop.manager.status.heldDeletes).toBe(0);
		await phone.manager.syncNow();
		expect(phone.fs.files.size).toBe(5);
	});

	test("a settings file that differs is counted as a conflict until it is decided", async () => {
		const settings = ".obsidian/app.json";
		const hold: Partial<ManagerOptions> = { live: false, holdOnConflict: (path) => path.startsWith(".obsidian/") };
		const vault = await newVault();
		const laptop = await device("Laptop", vault, hold);
		const synced: number[] = [];
		const phone = await device("Phone", vault, { ...hold, afterSync: (report) => Promise.resolve(void synced.push(report.pushed)) });
		laptop.fs.put(settings, '{"a":1}');
		await laptop.manager.syncNow();
		await phone.manager.syncNow();
		laptop.fs.put(settings, '{"a":2}');
		phone.fs.put(settings, '{"a":3}');
		await laptop.manager.syncNow();
		await phone.manager.syncNow();
		expect(phone.manager.status.conflicts).toBe(1);
		expect(phone.reports.at(-1)?.held).toEqual([settings]);
		expect(laptop.fs.text(settings)).toBe('{"a":2}');

		// The decision is made between two syncs, and a sync follows by itself.
		const before = synced.length;
		await phone.manager.between(() => phone.manager.engine.resolveHeld(settings, "mine"));
		expect(phone.manager.status.conflicts).toBe(0);
		await until(() => synced.length > before, "the sync after the decision");
		expect(synced.at(-1)).toBe(1);
		await laptop.manager.syncNow();
		expect(laptop.fs.text(settings)).toBe('{"a":3}');
		expect(laptop.manager.status.conflicts).toBe(0);
	});

	test("state survives a restart of the app", async () => {
		const vault = await newVault();
		const laptop = await device("Laptop", vault, { live: false });
		laptop.fs.put("Note.md", "one\n");
		await laptop.manager.syncNow();
		laptop.manager.stop();
		const again = await laptop.start();
		await until(() => again.status.lastSync !== null, "the first sync after the restart");
		expect(laptop.reports.map((report) => report.pushed)).toEqual([1]);
		expect(again.engine.fileCount).toBe(1);
	});
});
