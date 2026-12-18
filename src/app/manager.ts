// Decides when to sync and reports how it is going. Knows nothing about
// Obsidian: it is handed the vault's files, a place for its state and timers.

import { EngineOptions, Progress, SyncEngine, SyncOptions, SyncReport } from "../core/engine";
import { StateStore, VaultFs } from "../core/types";
import { VaultKeys } from "../crypto/format";
import { ApiError, NetworkError, ServerClient } from "../transport/client";
import { LiveConnection, LiveState, Timers } from "../transport/live";

export type SyncState =
	/** Everything is synced, waiting for the next change. */
	| "idle"
	| "syncing"
	/** The server cannot be reached. Tried again by itself. */
	| "offline"
	/** Something else went wrong. Tried again by itself. */
	| "error"
	/** The server does not accept this device any more. */
	| "signed-out"
	| "paused";

export interface Status {
	state: SyncState;
	progress: Progress | null;
	/** When the last sync finished without errors. */
	lastSync: number | null;
	lastError: string | null;
	live: LiveState;
	/** Files changed on this device that are not uploaded yet. */
	waiting: number;
	/** Conflicts that are still open: kept as two files, or held for a decision. */
	conflicts: number;
	/** Deletions that wait for a confirmation because there are unusually many. */
	heldDeletes: number;
}

export interface ManagerOptions {
	client: ServerClient;
	vaultId: string;
	keys: VaultKeys;
	fs: VaultFs;
	store: StateStore;
	deviceName: string;
	timers: Timers;
	isExcluded?: (path: string) => boolean;
	/** Largest file in bytes that is uploaded, asked before every sync. */
	maxFileSize?: () => number | undefined;
	stash?: EngineOptions["stash"];
	mayWrite?: EngineOptions["mayWrite"];
	holdOnConflict?: EngineOptions["holdOnConflict"];
	holdEdit?: EngineOptions["holdEdit"];
	takeTheirs?: EngineOptions["takeTheirs"];
	forgetWhenMissing?: EngineOptions["forgetWhenMissing"];
	/** Called before each sync, for example to save what is open in an editor. */
	beforeSync?: () => Promise<void>;
	/** Called after every sync that reached the server, whether it did anything or not. */
	afterSync?: (report: SyncReport) => Promise<void>;
	onStatus?: (status: Status) => void;
	/** Called after every sync that did something or found a problem. */
	onReport?: (report: SyncReport) => void;
	/** The list of shared notes changed on the server. */
	onShares?: () => void;
	log?: (message: string) => void;
	now?: () => number;
	/** Whether to keep a live connection for instant updates. */
	live?: boolean;
	socket?: (url: string) => WebSocket;
	/** Milliseconds to wait after a local change, so that typing does not sync every keystroke. */
	changeDelay?: number;
	/** Milliseconds between syncs when nothing asks for one. */
	interval?: number;
	/** Milliseconds before the first retry after a failure. Doubles up to five minutes. */
	retryDelay?: number;
}

const MAX_RETRY = 5 * 60_000;
/** A change is not held back longer than this, however much typing goes on. */
const MAX_CHANGE_WAIT = 5000;

export class SyncManager {
	readonly engine: SyncEngine;
	private readonly live: LiveConnection | null;
	private readonly timers: Timers;
	private current: Status;
	private timer: unknown = null;
	private timerAt = Infinity;
	private periodic: unknown = null;
	private running: Promise<SyncReport | null> | null = null;
	private again = false;
	private failures = 0;
	private stopped = false;
	private dirty = new Set<string>();
	private firstChange: number | null = null;
	private allowMassDelete = false;

	private constructor(
		private readonly options: ManagerOptions,
		engine: SyncEngine,
	) {
		this.engine = engine;
		this.timers = options.timers;
		this.current = {
			state: "idle",
			progress: null,
			lastSync: null,
			lastError: null,
			live: "off",
			waiting: 0,
			conflicts: engine.conflicts.length + engine.heldFiles.length,
			heldDeletes: 0,
		};
		this.live =
			options.live === false
				? null
				: new LiveConnection({
						timers: options.timers,
						url: () => options.client.liveUrl(options.vaultId),
						token: () => options.client.currentToken,
						socket: options.socket,
						onChange: (seq) => {
							// Our own changes come back as a notice too.
							if (seq === null || seq > this.engine.sequence) this.schedule(250);
						},
						onShares: () => options.onShares?.(),
						onState: (live) => this.update({ live }),
						onSignedOut: () => this.signedOut(),
					});
	}

	/** Opens the saved state and starts syncing. */
	static async start(options: ManagerOptions): Promise<SyncManager> {
		const state: { manager?: SyncManager } = {};
		const engine = await SyncEngine.open({
			fs: options.fs,
			store: options.store,
			remote: options.client.vault(options.vaultId),
			keys: options.keys,
			deviceName: options.deviceName,
			isExcluded: options.isExcluded,
			maxFileSize: options.maxFileSize,
			stash: options.stash,
			mayWrite: options.mayWrite,
			holdOnConflict: options.holdOnConflict,
			holdEdit: options.holdEdit,
			takeTheirs: options.takeTheirs,
			forgetWhenMissing: options.forgetWhenMissing,
			now: options.now,
			log: options.log,
			onProgress: (progress) => state.manager?.update({ progress }),
		});
		const manager = new SyncManager(options, engine);
		state.manager = manager;
		manager.live?.start();
		manager.periodic = options.timers.setInterval(() => manager.schedule(0), options.interval ?? 5 * 60_000);
		manager.schedule(0);
		return manager;
	}

	get status(): Status {
		return this.current;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	private update(changes: Partial<Status>): void {
		this.current = { ...this.current, ...changes };
		this.options.onStatus?.(this.current);
	}

	/** A file changed on this device. */
	noteChange(path: string): void {
		if (this.stopped || this.options.isExcluded?.(path)) return;
		this.dirty.add(path);
		this.update({ waiting: this.dirty.size });
		const now = this.now();
		this.firstChange ??= now;
		const delay = this.options.changeDelay ?? 1000;
		// Each change pushes the sync back a little, but not for ever.
		const latest = this.firstChange + MAX_CHANGE_WAIT;
		this.schedule(Math.max(0, Math.min(delay, latest - now)), true);
	}

	/** A file was renamed on this device. */
	noteRename(from: string, to: string): void {
		this.engine.noteRename(from, to);
		this.noteChange(to);
	}

	/** The app came to the foreground or the network came back. */
	wake(): void {
		if (this.stopped || this.current.state === "paused" || this.current.state === "signed-out") return;
		this.live?.reconnectNow();
		this.schedule(0);
	}

	pause(): void {
		if (this.stopped) return;
		this.clearTimer();
		this.live?.stop();
		this.update({ state: "paused", progress: null });
	}

	resume(): void {
		if (this.stopped || this.current.state !== "paused") return;
		this.update({ state: "idle" });
		this.live?.start();
		this.schedule(0);
	}

	/** Stops everything. A sync that is running finishes its current step and ends. */
	stop(): void {
		this.stopped = true;
		this.clearTimer();
		if (this.periodic !== null) this.timers.clearInterval(this.periodic as never);
		this.live?.stop();
	}

	/**
	 * Does something to the engine between two syncs: waits for a running
	 * sync, keeps the next from starting meanwhile, and syncs afterwards.
	 */
	async between<T>(work: () => Promise<T>): Promise<T> {
		while (this.running) await this.running;
		let finish: () => void = () => undefined;
		const busy: Promise<null> = new Promise<void>((resolve) => (finish = resolve)).then(() => null);
		this.running = busy;
		try {
			return await work();
		} finally {
			if (this.running === busy) this.running = null;
			finish();
			this.again = false;
			this.update({ conflicts: this.engine.conflicts.length + this.engine.heldFiles.length });
			this.schedule(0);
		}
	}

	/** Syncs now and waits for it. Returns null if the sync failed, the status says why. */
	async syncNow(options: SyncOptions = {}): Promise<SyncReport | null> {
		if (this.stopped) return null;
		if (options.allowMassDelete) this.allowMassDelete = true;
		// A sync that is already running may have started before the latest change.
		if (this.running) {
			this.again = true;
			await this.running;
		}
		this.clearTimer();
		return this.run();
	}

	private clearTimer(): void {
		if (this.timer !== null) this.timers.clearTimeout(this.timer as never);
		this.timer = null;
		this.timerAt = Infinity;
	}

	/** Asks for a sync in `delay` milliseconds. With `push`, a sync that is planned sooner is moved back. */
	private schedule(delay: number, push = false): void {
		if (this.stopped || this.current.state === "paused" || this.current.state === "signed-out") return;
		if (this.running) {
			this.again = true;
			return;
		}
		const at = this.now() + delay;
		if (this.timer !== null && !push && this.timerAt <= at) return;
		this.clearTimer();
		this.timerAt = at;
		this.timer = this.timers.setTimeout(() => {
			this.timer = null;
			this.timerAt = Infinity;
			void this.run();
		}, delay);
	}

	private run(): Promise<SyncReport | null> {
		this.running ??= this.runOnce().finally(() => {
			this.running = null;
			if (this.again) {
				this.again = false;
				this.schedule(250);
			}
		});
		return this.running;
	}

	private async runOnce(): Promise<SyncReport | null> {
		const sent = new Set(this.dirty);
		this.firstChange = null;
		this.update({ state: "syncing", progress: null });
		try {
			await this.options.beforeSync?.();
			const allow = this.allowMassDelete;
			this.allowMassDelete = false;
			const report = await this.engine.sync({ allowMassDelete: allow });
			for (const path of sent) this.dirty.delete(path);
			this.failures = 0;
			const failed = report.errors.length > 0;
			this.update({
				state: failed ? "error" : "idle",
				progress: null,
				lastSync: failed ? this.current.lastSync : this.now(),
				lastError: failed ? (report.errors[0] ?? null) : null,
				waiting: this.dirty.size,
				conflicts: this.engine.conflicts.length + this.engine.heldFiles.length,
				heldDeletes: report.heldDeletes,
			});
			for (const error of report.errors) this.options.log?.(`error: ${error}`);
			await this.options.afterSync?.(report);
			const active = report.pulled + report.pushed + report.conflicts.length + report.held.length + report.heldDeletes > 0;
			if (active || failed) this.options.onReport?.(report);
			if (failed) this.retryLater();
			return report;
		} catch (error) {
			this.failed(error);
			return null;
		}
	}

	private failed(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		// While the server is away the same failure repeats with every retry. Once is enough.
		if (message !== this.current.lastError) this.options.log?.(`sync failed: ${message}`);
		if (error instanceof ApiError && error.signedOut) {
			this.signedOut();
			return;
		}
		const offline = error instanceof NetworkError;
		this.update({ state: offline ? "offline" : "error", progress: null, lastError: message });
		this.retryLater();
	}

	private retryLater(): void {
		const first = this.options.retryDelay ?? 5000;
		const delay = Math.min(MAX_RETRY, first * 2 ** Math.min(this.failures, 10));
		this.failures++;
		this.again = false;
		// Not through schedule(): the sync that failed still counts as running here.
		this.clearTimer();
		this.timerAt = this.now() + delay;
		this.timer = this.timers.setTimeout(() => {
			this.timer = null;
			this.timerAt = Infinity;
			void this.run();
		}, delay);
	}

	private signedOut(): void {
		this.clearTimer();
		this.live?.stop();
		this.update({
			state: "signed-out",
			progress: null,
			lastError: "This device was signed out on the server. Sign in again in the settings.",
		});
	}
}
