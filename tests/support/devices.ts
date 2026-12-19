import { SyncEngine, SyncOptions, SyncReport } from "../../src/core/engine";
import { VaultFs } from "../../src/core/types";
import { VaultKeys } from "../../src/crypto/format";
import { Clock, MemoryFs, MemoryRemote, MemoryServer, MemoryStore } from "./memory";

const VAULT_KEY = new Uint8Array(32).map((_, i) => i * 3 + 1);

/** One device of a test: its files, its saved state and its engine. */
export class Device {
	readonly fs: MemoryFs;
	/** The files the engine works with from the next restart on, where those are not the ones in memory. */
	vault: VaultFs | undefined;
	readonly store = new MemoryStore();
	readonly remote: MemoryRemote;
	readonly log: string[] = [];
	engine!: SyncEngine;
	isExcluded: ((path: string) => boolean) | undefined;
	maxFileSize: number | undefined;
	readonly stashed: Record<string, string> = {};
	maySync: ((path: string) => boolean | Promise<boolean>) | undefined;
	holdEdit: ((path: string) => boolean) | undefined;
	takeTheirs: ((path: string) => boolean) | undefined;
	forgetWhenMissing: ((path: string) => boolean) | undefined;

	constructor(
		readonly name: string,
		readonly world: World,
		id: number,
	) {
		this.fs = new MemoryFs(world.clock);
		this.remote = world.server.remote(id);
	}

	/** Starts the engine from the saved state, as after restarting Obsidian. */
	async restart(): Promise<void> {
		this.engine = await SyncEngine.open({
			fs: this.vault ?? this.fs,
			store: this.store,
			remote: this.remote,
			keys: await VaultKeys.from(VAULT_KEY),
			deviceName: this.name,
			isExcluded: (path) => this.isExcluded?.(path) ?? false,
			maxFileSize: () => this.maxFileSize,
			maySync: (path) => Promise.resolve(this.maySync?.(path) ?? true),
			holdOnConflict: (path) => path.startsWith(".obsidian/"),
			holdEdit: (path) => Promise.resolve(this.holdEdit?.(path) ?? false),
			takeTheirs: (path) => this.takeTheirs?.(path) ?? false,
			forgetWhenMissing: (path) => this.forgetWhenMissing?.(path) ?? false,
			stash: (path, data) => {
				this.stashed[path] = new TextDecoder().decode(data);
				return Promise.resolve();
			},
			now: this.world.clock.now,
			log: (message) => this.log.push(message),
		});
	}

	sync(options?: SyncOptions): Promise<SyncReport> {
		return this.engine.sync(options);
	}

	/** Syncs and fails the test if anything went wrong. */
	async syncClean(options?: SyncOptions): Promise<SyncReport> {
		const report = await this.sync(options);
		if (report.errors.length > 0) throw new Error(`${this.name}: ${report.errors.join("; ")}`);
		return report;
	}

	/** Paths of the files that wait for a decision on this device. */
	held(): string[] {
		return this.engine.heldFiles.map((held) => held.path);
	}

	/** Paths of the conflict copies on this device. */
	copies(): string[] {
		return [...this.fs.files.keys()].filter((path) => path.includes("(conflict, ")).sort();
	}
}

export class World {
	readonly clock = new Clock();
	readonly server = new MemoryServer();
	readonly devices: Device[] = [];

	async device(name: string): Promise<Device> {
		const device = new Device(name, this, this.devices.length + 1);
		await device.restart();
		this.devices.push(device);
		return device;
	}

	/** Syncs every device until nothing changes any more. */
	async settle(): Promise<void> {
		for (let round = 0; round < 10; round++) {
			let changed = 0;
			for (const device of this.devices) {
				const report = await device.syncClean({ allowMassDelete: true });
				changed += report.pulled + report.pushed;
			}
			if (changed === 0) return;
		}
		throw new Error("the devices did not settle");
	}
}

/** Two devices that already share the given files. */
export async function pair(files: Record<string, string> = {}): Promise<{ world: World; a: Device; b: Device }> {
	const world = new World();
	const a = await world.device("Laptop");
	const b = await world.device("Phone");
	for (const [path, text] of Object.entries(files)) a.fs.put(path, text);
	await world.settle();
	return { world, a, b };
}
