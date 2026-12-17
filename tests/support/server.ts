// Starts the real server for a test. The tests that use it are skipped when
// there is no server binary: build one in a checkout of the server next to
// this repository (`cargo build`), or point DOCKERSYNC_BIN at one.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_BIN = resolve(import.meta.dir, "../../../obsidian-dockersync-server/target/debug/dockersync");
export const SERVER_BIN = process.env["DOCKERSYNC_BIN"] ?? DEFAULT_BIN;
export const HAVE_SERVER = existsSync(SERVER_BIN);

function freePort(): Promise<number> {
	return new Promise((done, fail) => {
		const probe = createServer();
		probe.on("error", fail);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => done(port));
		});
	});
}

export interface RealServer {
	url: string;
	/** The folder the server keeps its data in. */
	dataDir: string;
	/** Creates a user and returns its account key. */
	addUser(name: string): string;
	/** Runs a command of the server's own tool on the same data. */
	run(...args: string[]): string;
	stop(): Promise<void>;
}

export async function startServer(): Promise<RealServer> {
	const data = mkdtempSync(join(tmpdir(), "dockersync-test-"));
	const port = await freePort();
	const settings = { DOCKERSYNC_DATA: data, DOCKERSYNC_LISTEN: `127.0.0.1:${port}`, DOCKERSYNC_LOG: "warn", DOCKERSYNC_MAX_FILE_MB: "8" };
	const child = spawn(SERVER_BIN, ["serve"], {
		env: { ...process.env, ...settings },
		stdio: ["ignore", "inherit", "inherit"],
	});
	const url = `http://127.0.0.1:${port}`;

	const run = (...args: string[]): string => {
		// The environment as it is now, so a test can set a variable for one command.
		const result = spawnSync(SERVER_BIN, args, { env: { ...process.env, ...settings }, encoding: "utf8" });
		if (result.status !== 0) throw new Error(`dockersync ${args.join(" ")} failed: ${result.stderr}`);
		return result.stdout;
	};

	for (let attempt = 0; ; attempt++) {
		try {
			if ((await fetch(`${url}/api/v1/info`)).ok) break;
		} catch {
			// Not listening yet.
		}
		if (attempt > 100 || child.exitCode !== null) throw new Error("the server did not start");
		await new Promise((wait) => setTimeout(wait, 50));
	}

	return {
		url,
		dataDir: data,
		run,
		addUser(name) {
			const key = /dsk_\S+/.exec(run("user", "add", name))?.[0];
			if (!key) throw new Error("no account key in the output");
			return key;
		},
		async stop() {
			const exited = new Promise((done) => child.once("exit", done));
			child.kill();
			await exited;
			rmSync(data, { recursive: true, force: true });
		},
	};
}
