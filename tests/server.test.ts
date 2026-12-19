// The plugin's client and engine against the real server.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import { SyncEngine } from "../src/core/engine";
import { newId, randomBytes } from "../src/crypto/bytes";
import { unwrapKey, wrapKey } from "../src/crypto/envelope";
import { VaultKeys } from "../src/crypto/format";
import { ApiError, apiBase, NetworkError, ServerClient } from "../src/transport/client";
import { LiveConnection, LiveState } from "../src/transport/live";
import { fetchHttp } from "./support/http";
import { Clock, MemoryFs, MemoryStore } from "./support/memory";
import { HAVE_SERVER, RealServer, startServer } from "./support/server";

const FAST_KDF = { m: 256, t: 1, p: 1 };

test("server addresses are completed", () => {
	expect(apiBase("sync.example.com")).toBe("https://sync.example.com/api/v1");
	expect(apiBase(" http://192.0.2.10:8080/ ")).toBe("http://192.0.2.10:8080/api/v1");
	expect(apiBase("https://example.com/sync/")).toBe("https://example.com/sync/api/v1");
	expect(apiBase("https://example.com/api/v1")).toBe("https://example.com/api/v1");
});

describe.skipIf(!HAVE_SERVER)("against the real server", () => {
	let server: RealServer;
	let accountKey: string;
	const clock = new Clock();

	beforeAll(async () => {
		server = await startServer();
		accountKey = server.addUser("rey");
	});
	afterAll(async () => {
		await server?.stop();
	});

	async function signedIn(device: string): Promise<ServerClient> {
		const client = new ServerClient(fetchHttp, server.url);
		await client.signIn("rey", accountKey, device, true);
		return client;
	}

	/** A vault on the server and the passphrase that opens it. */
	async function newVault(client: ServerClient): Promise<{ id: string; passphrase: string }> {
		const id = newId();
		const passphrase = "correct horse battery staple salad tongs";
		const envelope = await wrapKey(randomBytes(32), passphrase, id, FAST_KDF);
		await client.createVault(id, "Notes", envelope);
		return { id, passphrase };
	}

	/** A device that joins a vault the way the plugin does: envelope from the server, key from the passphrase. */
	async function join(name: string, vault: { id: string; passphrase: string }) {
		const client = await signedIn(name);
		const key = await unwrapKey(await client.envelope(vault.id), vault.passphrase, vault.id);
		const fs = new MemoryFs(clock);
		const engine = await SyncEngine.open({
			fs,
			store: new MemoryStore(),
			remote: client.vault(vault.id),
			keys: await VaultKeys.from(key),
			deviceName: name,
			now: clock.now,
		});
		const sync = async () => {
			const report = await engine.sync();
			expect(report.errors).toEqual([]);
			return report;
		};
		return { client, fs, engine, sync };
	}

	test("the address is checked before anything else", async () => {
		const info = await new ServerClient(fetchHttp, server.url).info();
		expect(info).toMatchObject({ name: "dockersync", protocol: { min: 1, max: 1 } });
		await expect(new ServerClient(fetchHttp, "http://127.0.0.1:9").info()).rejects.toBeInstanceOf(NetworkError);
		await expect(new ServerClient(fetchHttp, `${server.url}/nothing-here`).info()).rejects.toThrow(
			"There is no Docker Sync server at this address.",
		);
	});

	test("signing in, and what goes wrong with it", async () => {
		const client = new ServerClient(fetchHttp, server.url);
		const wrong = client.signIn("rey", "dsk_wrong", "Laptop");
		await expect(wrong).rejects.toBeInstanceOf(ApiError);
		await expect(wrong).rejects.toMatchObject({ status: 401, code: "bad_credentials" });
		await expect(client.me()).rejects.toMatchObject({ code: "unauthorized", signedOut: true });

		const signed = await client.signIn("Rey", accountKey, "Laptop");
		expect(signed.token).toStartWith("dsd_");
		const me = await client.me();
		expect(me).toMatchObject({ user: "rey", device_id: signed.device_id, used_bytes: 0 });
		expect(me.max_file_bytes).toBeGreaterThan(0);

		const { devices, current } = await client.devices();
		expect(current).toBe(signed.device_id);
		expect(devices.find((device) => device.id === current)?.name).toBe("Laptop");
		await client.signOutDevice(current);
		await expect(client.me()).rejects.toMatchObject({ signedOut: true });
	});

	test("a device name that another device has is pointed out", async () => {
		const key = server.addUser("sam");
		const first = new ServerClient(fetchHttp, server.url);
		await first.signIn("sam", key, "Computer");

		const second = new ServerClient(fetchHttp, server.url);
		await expect(second.signIn("sam", key, "computer")).rejects.toMatchObject({ status: 409, code: "device_name_taken" });
		expect((await first.devices()).devices).toHaveLength(1);

		// The person may want it anyway.
		await second.signIn("sam", key, "computer", true);
		expect((await first.devices()).devices.map((device) => device.name)).toEqual(["Computer", "computer"]);
	});

	test("wrong account keys lock sign-in, and the answer says for how long", async () => {
		const key = server.addUser("kim");
		const client = new ServerClient(fetchHttp, server.url);
		for (let attempt = 0; attempt < 3; attempt++) {
			await expect(client.signIn("kim", "dsk_wrong", "Laptop")).rejects.toMatchObject({ code: "bad_credentials", retryAfter: null });
		}
		const locked: unknown = await client.signIn("kim", key, "Laptop").catch((error: unknown) => error);
		expect(locked).toMatchObject({ status: 429, code: "rate_limited" });
		const wait = (locked as ApiError).retryAfter ?? 0;
		expect(wait).toBeGreaterThan(0);
		expect(wait).toBeLessThanOrEqual(60);

		// Another user signs in as before.
		await signedIn("Tablet");
	});

	test("vaults: create, list, change, delete", async () => {
		const client = await signedIn("Laptop");
		const vault = await newVault(client);
		expect((await client.vaults()).map((v) => v.id)).toContain(vault.id);
		expect(await client.vaultInfo(vault.id)).toMatchObject({ label: "Notes", seq: 0, history_days: 30 });
		expect(await client.updateVault(vault.id, { history_days: 90, label: "Renamed" })).toMatchObject({
			label: "Renamed",
			history_days: 90,
		});
		await expect(client.updateVault(vault.id, { history_days: 100_000 })).rejects.toMatchObject({ code: "bad_request" });

		// A wrong passphrase does not open the vault.
		const envelope = await client.envelope(vault.id);
		await expect(unwrapKey(envelope, "not the passphrase", vault.id)).rejects.toThrow();

		await client.deleteVault(vault.id);
		await expect(client.vaultInfo(vault.id)).rejects.toMatchObject({ status: 404 });
	});

	test("two devices sync a vault through the server", async () => {
		const vault = await newVault(await signedIn("Setup"));
		const laptop = await join("Laptop", vault);
		const phone = await join("Phone", vault);

		laptop.fs.put("Notes/Idea.md", "one\ntwo\nthree\n");
		laptop.fs.put("image.bin", "\u0000\u0001 not really an image");
		expect(await laptop.sync()).toMatchObject({ pushed: 2 });
		expect(await phone.sync()).toMatchObject({ pulled: 2 });
		expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());

		// Both edit the same note in different places.
		laptop.fs.put("Notes/Idea.md", "ONE\ntwo\nthree\n");
		phone.fs.put("Notes/Idea.md", "one\ntwo\nthree\nfour\n");
		await laptop.sync();
		await phone.sync();
		await laptop.sync();
		expect(laptop.fs.text("Notes/Idea.md")).toBe("ONE\ntwo\nthree\nfour\n");
		expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());

		// Rename and delete.
		phone.fs.move("Notes/Idea.md", "Notes/Plan.md");
		phone.fs.delete("image.bin");
		await phone.sync();
		await laptop.sync();
		expect(laptop.fs.snapshot()).toEqual({ "Notes/Plan.md": "ONE\ntwo\nthree\nfour\n" });

		// The server has the history, and none of it is readable.
		const remote = laptop.client.vault(vault.id);
		const id = laptop.engine.entryAt("Notes/Plan.md")!.id;
		const versions = await remote.versions(id);
		expect(versions.map((v) => v.version)).toEqual([4, 3, 2, 1]);
		expect((await remote.deleted()).length).toBe(1);
		const stored = Buffer.from(await remote.download(versions[0]!.blob!)).toString("latin1");
		expect(stored).not.toContain("ONE");
		expect(JSON.stringify(versions)).not.toContain("Plan");

		// Nothing left to do.
		expect(await laptop.sync()).toMatchObject({ pushed: 0, pulled: 0 });
		expect(await phone.sync()).toMatchObject({ pushed: 0, pulled: 0 });
	});

	test("the same path made on two devices is settled with the real server's answers", async () => {
		const vault = await newVault(await signedIn("Setup"));
		const laptop = await join("Laptop", vault);
		const phone = await join("Phone", vault);
		laptop.fs.put("Daily.md", "laptop\n");
		phone.fs.put("daily.md", "phone\n");
		await laptop.sync();
		await phone.sync();
		await laptop.sync();
		await phone.sync();
		expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
		expect(Object.values(laptop.fs.snapshot()).sort()).toEqual(["laptop\n", "phone\n"]);
	});

	test("two notes swap names through the real server", async () => {
		const vault = await newVault(await signedIn("Setup"));
		const laptop = await join("Laptop", vault);
		const phone = await join("Phone", vault);
		await laptop.fs.write("a.md", new TextEncoder().encode("one\n"));
		await laptop.fs.write("b.md", new TextEncoder().encode("two\n"));
		await laptop.sync();
		await phone.sync();
		for (const [from, to] of [
			["a.md", "tmp.md"],
			["b.md", "a.md"],
			["tmp.md", "b.md"],
		] as const) {
			await laptop.fs.rename(from, to);
			laptop.engine.noteRename(from, to);
		}
		expect((await laptop.sync()).errors).toEqual([]);
		expect((await phone.sync()).errors).toEqual([]);
		expect(phone.fs.snapshot()).toEqual({ "a.md": "two\n", "b.md": "one\n" });
		expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
	});

	test("a large file crosses in several chunks", async () => {
		const vault = await newVault(await signedIn("Setup"));
		const laptop = await join("Laptop", vault);
		const phone = await join("Phone", vault);
		const big = new Uint8Array(2_500_000).map((_, i) => (i * 31) % 251);
		await laptop.fs.write("video.mp4", big);
		await laptop.sync();
		await phone.sync();
		expect(Buffer.from(await phone.fs.read("video.mp4")).equals(Buffer.from(big))).toBe(true);
	});

	test("a file too large for one request goes up in parts", async () => {
		const client = await signedIn("Parts");
		const vaultId = newId();
		await client.createVault(vaultId, "Parts", await wrapKey(randomBytes(32), "amber basket cedar dune ember fjord", vaultId, FAST_KDF));
		// Parts of 64 KiB, so a few hundred KiB already take several requests.
		const remote = client.vault(vaultId, 64 * 1024);
		const blob = randomBytes(300 * 1024 + 123);
		const hash = await remote.upload(blob);
		expect(await remote.download(hash)).toEqual(blob);
		// What fits in one request still goes in one.
		const small = randomBytes(1000);
		expect(await remote.download(await remote.upload(small))).toEqual(small);

		// A dropped connection in the middle costs one part, not the upload.
		let dropped = 0;
		const flaky = new ServerClient(
			async (request) => {
				if (request.method === "PUT" && request.url.endsWith("/2") && dropped++ === 0) throw new Error("connection reset");
				return fetchHttp(request);
			},
			server.url,
			client.currentToken,
		);
		const again = randomBytes(300 * 1024);
		expect(await client.vault(vaultId).download(await flaky.vault(vaultId, 64 * 1024).upload(again))).toEqual(again);
		expect(dropped).toBe(2);

		// A refusal is not tried again, and nothing half sent is left on the server.
		const big = new Uint8Array(9 * 1024 * 1024);
		const refused = await client
			.vault(vaultId, 1024 * 1024)
			.upload(big)
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ApiError);
		expect((refused as ApiError).code).toBe("too_large");
		const uploads = joinPath(server.dataDir, "vaults", vaultId, "uploads");
		expect(readdirSync(uploads)).toEqual([]);
	});

	test("the server's own export reads what the plugin wrote", async () => {
		const client = await signedIn("Setup");
		const id = newId();
		const passphrase = "anvil bucket candle dolphin ember falcon";
		// The real key derivation settings, as the plugin uses them.
		await client.createVault(id, "Export", await wrapKey(randomBytes(32), passphrase, id));
		const laptop = await join("Laptop", { id, passphrase });
		laptop.fs.put("Folder/Note.md", "exported text\n");
		laptop.fs.put("Deleted.md", "gone\n");
		await laptop.sync();
		laptop.fs.delete("Deleted.md");
		await laptop.sync();

		const out = mkdtempSync(joinPath(tmpdir(), "dockersync-export-"));
		try {
			process.env["DOCKERSYNC_PASSPHRASE"] = passphrase;
			server.run("export", "--user", "rey", "--vault", id, "--out", out);
			expect(readdirSync(out).sort()).toEqual(["Folder"]);
			expect(readFileSync(`${out}/Folder/Note.md`, "utf8")).toBe("exported text\n");
		} finally {
			delete process.env["DOCKERSYNC_PASSPHRASE"];
			rmSync(out, { recursive: true, force: true });
		}
	}, 30_000);

	test("the live connection reports changes and comes back after a drop", async () => {
		const vault = await newVault(await signedIn("Setup"));
		const laptop = await join("Laptop", vault);
		const phone = await join("Phone", vault);

		const seen: (number | null)[] = [];
		const states: LiveState[] = [];
		let sockets: WebSocket[] = [];
		const live = new LiveConnection({
			url: () => phone.client.liveUrl(vault.id),
			token: () => phone.client.currentToken,
			onChange: (seq) => seen.push(seq),
			onState: (state) => states.push(state),
			socket: (url) => {
				const socket = new WebSocket(url);
				sockets.push(socket);
				return socket;
			},
			retryDelay: 20,
			timers: globalThis,
		});
		const until = async (check: () => boolean): Promise<void> => {
			for (let i = 0; i < 200 && !check(); i++) await new Promise((wait) => setTimeout(wait, 10));
			expect(check()).toBe(true);
		};

		live.start();
		await until(() => live.current === "connected");
		expect(seen).toEqual([0]);

		laptop.fs.put("a.md", "one\n");
		await laptop.sync();
		await until(() => seen.includes(1));

		// The connection drops. It comes back by itself and reports where the vault is.
		sockets[0]!.close();
		await until(() => states.includes("waiting"));
		await until(() => live.current === "connected" && sockets.length === 2);
		expect(seen[seen.length - 1]).toBe(1);

		live.stop();
		expect(live.current).toBe("off");
		sockets = [];

		// A token the server does not know ends the connection for good.
		let signedOut = false;
		const refused = new LiveConnection({
			url: () => phone.client.liveUrl(vault.id),
			token: () => "dsd_unknown",
			onChange: () => {},
			onSignedOut: () => (signedOut = true),
			retryDelay: 20,
			timers: globalThis,
		});
		refused.start();
		await until(() => signedOut);
		expect(refused.current).toBe("off");
	});
});
