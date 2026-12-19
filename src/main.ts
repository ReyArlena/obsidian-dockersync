import { Menu, Modal, Notice, Platform, Plugin, TAbstractFile, TextFileView, TFile } from "obsidian";

import { categoryOf, ConfigCategory, ConfigChoice, CONFIG_PREFIX, settingsOwner } from "./app/config-files";
import { LinkIndex, linkName, settleLinks } from "./app/links";
import { SyncLog } from "./app/log";
import { Status, SyncManager } from "./app/manager";
import { SyncReport } from "./core/engine";
import { excludeMatcher } from "./core/paths";
import { ConflictNote } from "./core/types";
import { Bytes, sameBytes } from "./crypto/bytes";
import { VaultKeys } from "./crypto/format";
import { DeviceStore } from "./obsidian/device";
import { obsidianHttp } from "./obsidian/http";
import { PluginLists } from "./obsidian/plugins";
import { DEFAULT_SETTINGS, FIXED_EXCLUDES, readSettings, Settings } from "./obsidian/settings";
import { Stash } from "./obsidian/stash";
import { IdbStore } from "./obsidian/state-db";
import { linkSource } from "./obsidian/symlinks";
import { RawEvents, Unloaded } from "./obsidian/unloaded";
import { confirm } from "./obsidian/ui/confirm";
import { ConflictsModal } from "./obsidian/ui/conflicts-modal";
import { DeletedModal } from "./obsidian/ui/deleted-modal";
import { HistoryModal } from "./obsidian/ui/history-modal";
import { LogModal } from "./obsidian/ui/log-modal";
import { MassDeleteModal } from "./obsidian/ui/mass-delete-modal";
import { DockerSyncSettingTab } from "./obsidian/ui/settings-tab";
import { SetupModal } from "./obsidian/ui/setup-modal";
import { SharesModal } from "./obsidian/ui/shares-modal";
import { StatusModal } from "./obsidian/ui/status-modal";
import { StatusView } from "./obsidian/ui/status-view";
import { ObsidianFs } from "./obsidian/vault-fs";
import { ShareManager } from "./share/shares";
import { Account, ServerClient, VaultInfo } from "./transport/client";

const MIB = 1024 * 1024;

function defaultDeviceName(): string {
	if (Platform.isPhone) return "Phone";
	if (Platform.isTablet) return "Tablet";
	return "Computer";
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A notice with a button that does something about it. */
function actionNotice(text: string, label: string, action: () => void): void {
	const fragment = createFragment((el) => {
		el.createDiv({ text });
		el.createEl("button", { text: label, cls: "mod-cta dockersync-notice-button" }).addEventListener("click", () => {
			notice.hide();
			action();
		});
	});
	const notice = new Notice(fragment, 20_000);
}

/** The settings toggles, and the part of the settings folder each one stands for. */
export const CONFIG_SETTINGS = {
	syncCoreSettings: "core",
	syncAppearance: "appearance",
	syncPluginSettings: "plugin-settings",
} as const satisfies Record<string, ConfigCategory>;

export type ConfigSetting = keyof typeof CONFIG_SETTINGS;

/** Which version of a file that differs is kept. */
export type Side = "mine" | "theirs";

/** How often the settings folder is looked through for changes made on this device. */
const CONFIG_WATCH_EVERY = 30_000;
/** How long after a folder changed on disk the folders are looked through for links. */
const LINK_LOOK_DELAY = 1500;
/** How often the folders are looked through for links without any sign of a change. */
const LINK_LOOK_EVERY = 5 * 60_000;

export default class DockerSyncPlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	device!: DeviceStore;
	readonly log = new SyncLog();
	readonly symlinks = new LinkIndex(linkSource(this.app));
	readonly fs = new ObsidianFs(this.app, {
		choice: () => this.configChoice,
		ownPluginId: this.manifest.id,
		skipLink: (path, kind) => this.symlinks.probe(path, kind),
		wrote: (path, stat) => this.unloaded.wrote(path, stat),
	});

	readonly shares = new ShareManager(this);
	readonly plugins = new PluginLists(this);
	readonly unloaded = new Unloaded(this);

	manager: SyncManager | null = null;
	client: ServerClient | null = null;
	account: Account | null = null;
	vaultInfo: VaultInfo | null = null;
	/** The vault's keys while sync is running, for reading history. */
	keys: VaultKeys | null = null;
	private deviceNames = new Map<number, string>();
	/** Why sync could not be started, if it could not. */
	problem: string | null = null;
	starting = false;

	private store: IdbStore | null = null;
	private statusView: StatusView | null = null;
	private listeners = new Set<() => void>();
	private readonly fixedExcludes = excludeMatcher(FIXED_EXCLUDES);
	private userExcludes: (path: string) => boolean = () => false;
	private massDeleteOpen = false;
	private lastWake = 0;
	private chain: Promise<void> = Promise.resolve();
	private modals = new Set<Modal>();
	private reloadNotice: Notice | null = null;
	/** Notes the plugin is saving itself right before a sync. */
	private saving = new Set<string>();
	private stashStore: Stash | null = null;
	private linkLook: number | null = null;
	private linksLooked = 0;

	async onload(): Promise<void> {
		this.settings = readSettings(await this.loadData());
		this.device = new DeviceStore(this.app, defaultDeviceName());
		this.symlinks.seed(this.device.links);
		this.log.debug = this.settings.debugLog;
		this.applyExcludes();
		this.unloaded.start();

		this.statusView = new StatusView(this);
		this.addSettingTab(new DockerSyncSettingTab(this.app, this));

		this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.syncNow() });
		this.addCommand({ id: "show-status", name: "Show sync status", callback: () => this.openStatus() });
		this.addCommand({ id: "show-conflicts", name: "Show conflicts", callback: () => this.openConflicts() });
		this.addCommand({ id: "show-log", name: "Show sync log", callback: () => this.show(new LogModal(this.app, this.log)) });
		this.addCommand({
			id: "toggle-pause",
			name: "Pause or resume syncing",
			checkCallback: (checking) => {
				if (!this.manager) return false;
				if (!checking) void this.setPaused(!this.settings.paused);
				return true;
			},
		});
		this.addCommand({ id: "set-up", name: "Set up this device", callback: () => this.openSetup() });
		this.addCommand({
			id: "show-history",
			name: "Show version history of the current file",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.manager) return false;
				if (!checking) this.show(new HistoryModal(this.app, this, file));
				return true;
			},
		});
		this.addCommand({
			id: "show-deleted",
			name: "Show deleted files",
			checkCallback: (checking) => {
				if (!this.manager) return false;
				if (!checking) this.show(new DeletedModal(this.app, this));
				return true;
			},
		});
		this.addCommand({
			id: "share-note",
			name: "Share the current note as a web page",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md" || !this.manager || !this.shares.available || this.shares.shareOf(file)) return false;
				if (!checking) void this.shareNote(file);
				return true;
			},
		});
		this.addCommand({
			id: "copy-share-link",
			name: "Copy the share link of the current note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				const share = file && this.manager ? this.shares.shareOf(file) : null;
				if (!share) return false;
				if (!checking) void this.shares.copyLink(share.url);
				return true;
			},
		});
		this.addCommand({
			id: "stop-sharing",
			name: "Stop sharing the current note",
			checkCallback: (checking) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || !this.manager || !this.shares.shareOf(file)) return false;
				if (!checking) void this.stopSharing(file);
				return true;
			},
		});
		this.addCommand({
			id: "show-shares",
			name: "Show shared notes",
			checkCallback: (checking) => {
				if (!this.manager) return false;
				if (!checking) this.show(new SharesModal(this.app, this));
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!(file instanceof TFile) || !this.manager) return;
				menu.addItem((item) =>
					item
						.setTitle("Show sync history")
						.setIcon("history")
						.onClick(() => this.show(new HistoryModal(this.app, this, file))),
				);
				this.addShareItems(menu, file);
			}),
		);
		this.registerEvent(
			this.app.metadataCache.on("changed", (file) => {
				if (this.manager) this.shares.queueProperty(file);
			}),
		);

		this.registerEvent(this.app.vault.on("create", (file) => this.onCreate(file)));
		this.registerEvent(this.app.vault.on("modify", (file) => this.onModify(file)));
		this.registerEvent(this.app.vault.on("delete", (file) => this.onDelete(file)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onRename(file, oldPath)));
		this.registerEvent((this.app.vault as unknown as RawEvents).on("raw", (path) => this.onDiskChange(path)));
		// Typing counts as a change right away, without waiting for Obsidian to save the note.
		this.registerEvent(
			this.app.workspace.on("editor-change", (_editor, info) => {
				if (info.file) this.manager?.noteChange(info.file.path);
			}),
		);
		this.registerInterval(window.setInterval(() => void this.watchConfig(), CONFIG_WATCH_EVERY));
		this.registerDomEvent(window, "online", () => this.wake(true));
		this.registerDomEvent(window, "focus", () => this.wake(false));
		this.registerDomEvent(activeDocument, "visibilitychange", () => {
			if (activeDocument.visibilityState === "visible") this.wake(false);
		});

		// Before the layout is ready Obsidian is still finding the vault's files.
		this.app.workspace.onLayoutReady(() => void this.startSync());
	}

	onunload(): void {
		// A dialog left open would go on working with a plugin that is gone.
		for (const modal of [...this.modals]) modal.close();
		this.reloadNotice?.hide();
		this.reloadNotice = null;
		if (this.linkLook !== null) window.clearTimeout(this.linkLook);
		this.linkLook = null;
		this.manager?.stop();
		this.manager = null;
		this.store?.close();
		this.store = null;
	}

	// Settings

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
		this.log.debug = this.settings.debugLog;
	}

	get configured(): boolean {
		return this.settings.serverUrl !== "" && this.settings.vaultId !== "" && !!this.device.token && !!this.device.vaultKey;
	}

	private applyExcludes(): void {
		this.userExcludes = excludeMatcher(this.settings.excludes.split("\n"));
	}

	/** The parts of Obsidian's settings folder that this device syncs. */
	get configChoice(): ConfigChoice {
		return {
			core: this.settings.syncCoreSettings,
			appearance: this.settings.syncAppearance,
			"plugin-settings": this.settings.syncPluginSettings,
			// Which plugins each device has is always shared: the lists are small and only shown.
			"plugin-list": true,
		};
	}

	isExcluded = (path: string): boolean => this.excludedWith(path, this.configChoice);

	/** Whether a path is left out, if the given parts of the settings folder were synced. */
	private excludedWith(path: string, choice: ConfigChoice): boolean {
		if (path.startsWith(CONFIG_PREFIX)) {
			const relative = path.slice(CONFIG_PREFIX.length);
			const category = categoryOf(path, this.manifest.id);
			if (category === null || !choice[category]) return true;
			// The settings of a plugin are only kept where the plugin is.
			const owner = settingsOwner(relative);
			if (category === "plugin-settings" && owner !== null && !this.plugins.installedIn(owner)) return true;
			// The exclude list names settings files by their synced path.
			if (category !== "plugin-list" && this.userExcludes(path)) return true;
			return this.symlinks.skipped(this.fs.local(path));
		}
		return this.fixedExcludes(path) || this.userExcludes(path) || this.symlinks.skipped(path);
	}

	/**
	 * Looks whether a path is a symbolic link or leads through one, right
	 * before sync does anything there. Not from what was seen earlier: a
	 * folder can be swapped for a link at any time.
	 */
	private maySync = async (path: string): Promise<boolean> => !(await this.symlinks.check(this.fs.local(path)));

	/**
	 * Something changed on disk. A folder that is swapped for a link, or a
	 * link for a folder, shows in no other way when the same files are behind
	 * it: no file is created, changed or removed as far as Obsidian can tell.
	 */
	private onDiskChange(path: unknown): void {
		if (typeof path !== "string" || !this.manager || !this.symlinks.available) return;
		// The settings folder changes all the time. Links in it are found when it is looked through.
		if (path.split("/").some((part) => part.startsWith("."))) return;
		if (this.app.vault.getAbstractFileByPath(path) instanceof TFile) return;
		this.symlinks.touched();
		if (this.linkLook !== null) return;
		this.linkLook = window.setTimeout(() => {
			this.linkLook = null;
			void this.lookForLinks();
		}, LINK_LOOK_DELAY);
	}

	private async lookForLinks(): Promise<void> {
		await this.symlinks.recheck();
		// The sync that follows stops syncing what is in a new link, and tells the person.
		if (this.symlinks.pending) this.manager?.wake();
	}

	/** Keeps up with links that came or went, and tells the person what that means. */
	private async settleLinks(look: boolean): Promise<void> {
		const engine = this.manager?.engine;
		if (!engine || !this.symlinks.available) return;
		if (look) {
			// Now and then without a sign of a change too: not every swap is reported.
			const now = Date.now();
			if (now - this.linksLooked > LINK_LOOK_EVERY) {
				this.linksLooked = now;
				this.symlinks.touched();
			}
			await this.symlinks.recheck();
		}
		const settled = await settleLinks(this.symlinks, engine, (path) => this.fs.local(path));
		if (!settled) return;
		this.device.links = this.symlinks.known;
		for (const link of settled.found) this.log.add(`${linkName(link)} is a symbolic link and is not synced`);
		for (const link of settled.stopped) {
			new Notice(
				`"${linkName(link)}" is a symbolic link now and is no longer synced on this device. Nothing was removed from the server or from your other devices.`,
				20_000,
			);
		}
		for (const link of settled.freed) this.log.add(`${linkName(link)} is not a symbolic link any more and is synced again`);
		if (settled.freed.length > 0) this.fs.rescanConfig();
	}

	/** After the exclude list changed, or which settings are synced. */
	async excludesChanged(): Promise<void> {
		this.applyExcludes();
		this.fs.rescanConfig();
		await this.saveSettings();
		if (!this.manager) return;
		// Files that are synced again may have changed on the server meanwhile.
		await this.manager.engine.pullEverythingAgain();
		this.manager.wake();
	}

	/** What a settings file is called when it is shown to the person. */
	settingsFileName(path: string): string {
		const relative = path.startsWith(CONFIG_PREFIX) ? path.slice(CONFIG_PREFIX.length) : path;
		const owner = settingsOwner(relative);
		if (owner === null) return relative;
		const id = this.plugins.idOf(owner);
		const name = this.plugins.here.find((plugin) => plugin.id === id)?.name ?? owner;
		return `Settings of ${name}`;
	}

	/**
	 * Switches syncing of one part of Obsidian's settings on or off. Where
	 * this device and the server differ after switching it on, the files are
	 * held until the person says whose are used.
	 */
	async setConfig(key: ConfigSetting, on: boolean): Promise<void> {
		const plugins = CONFIG_SETTINGS[key] === "plugin-settings";
		// Every plugin that is here now is one the person uses: none of them counts as newly installed.
		if (plugins && on) await this.plugins.refresh();
		this.settings[key] = on;
		await this.excludesChanged();
		if (plugins) await this.plugins.refresh();
		this.statusChanged();
	}

	get maxFileBytes(): number {
		const own = this.settings.maxFileMb * MIB;
		return this.account ? Math.min(own, this.account.max_file_bytes) : own;
	}

	// Status

	get status(): Status | null {
		return this.manager?.status ?? null;
	}

	/** Calls `listener` whenever the status changes. Returns a function that stops it. */
	watchStatus(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private statusChanged(): void {
		this.statusView?.render();
		for (const listener of this.listeners) listener();
	}

	/** Draws again what shows the state of the plugin, after something other than sync changed. */
	refreshViews(): void {
		this.statusChanged();
	}

	// Starting and stopping

	/** Starts syncing if the device is set up. One start or stop runs at a time. */
	startSync(): Promise<void> {
		return this.inTurn(async () => {
			await this.stopNow();
			if (!this.configured) {
				this.statusChanged();
				return;
			}
			const key = this.device.vaultKey;
			if (!key) return;
			this.starting = true;
			this.problem = null;
			this.statusChanged();
			try {
				await this.symlinks.refresh();
				await this.stashFolder.prune().catch(() => undefined);
				await this.plugins.refresh();
				const client = new ServerClient(obsidianHttp, this.settings.serverUrl, this.device.token);
				this.client = client;
				this.store = await IdbStore.open(this.device.databaseName);
				this.keys = await VaultKeys.from(key);
				this.manager = await SyncManager.start({
					client,
					vaultId: this.settings.vaultId,
					keys: this.keys,
					fs: this.fs,
					store: this.store,
					deviceName: this.device.deviceName,
					timers: window,
					isExcluded: this.isExcluded,
					maxFileSize: () => this.maxFileBytes,
					maySync: this.maySync,
					// No two devices write the same list of plugins, so those never wait for a decision.
					holdOnConflict: (path) => path.startsWith(CONFIG_PREFIX) && !this.isList(path),
					holdEdit: (path) => this.unloaded.changedSince(path),
					takeTheirs: (path) => this.isList(path) || this.plugins.takesTheirs(path),
					// Removing a plugin takes its settings file along. That is not a deletion.
					forgetWhenMissing: (path) => categoryOf(path, this.manifest.id) === "plugin-settings",
					stash: (path, data) => this.stash(path, data),
					beforeSync: async () => {
						await this.settleLinks(true);
						await this.plugins.beforeSync();
						await this.saveOpenNotes();
					},
					afterSync: async () => {
						await this.plugins.afterSync();
						// A link that the sync itself came across.
						await this.settleLinks(false);
					},
					onStatus: () => this.statusChanged(),
					onReport: (report) => this.onReport(report),
					onShares: () => void this.shares.refresh(),
					log: (message) => this.log.add(message),
					live: this.settings.liveUpdates,
					interval: this.settings.syncInterval * 60_000,
				});
				if (this.settings.paused) this.manager.pause();
				this.log.add(`started, ${this.manager.engine.fileCount} files known`);
				void this.loadAccount(client);
			} catch (error) {
				this.problem = describe(error);
				this.log.add(`could not start: ${this.problem}`);
			} finally {
				this.starting = false;
				this.statusChanged();
			}
		});
	}

	stopSync(): Promise<void> {
		return this.inTurn(() => this.stopNow());
	}

	private inTurn(work: () => Promise<void>): Promise<void> {
		const next = this.chain.then(work, work);
		this.chain = next.catch(() => undefined);
		return next;
	}

	private stopNow(): Promise<void> {
		this.manager?.stop();
		this.manager = null;
		this.client = null;
		this.account = null;
		this.vaultInfo = null;
		this.keys = null;
		this.shares.reset();
		this.store?.close();
		this.store = null;
		this.statusChanged();
		return Promise.resolve();
	}

	private async loadAccount(client: ServerClient): Promise<void> {
		try {
			const account = await client.me();
			const vaultInfo = await client.vaultInfo(this.settings.vaultId);
			if (this.client !== client) return;
			this.account = account;
			this.vaultInfo = vaultInfo;
			void this.shares.refresh();
			void this.loadDeviceNames().catch(() => undefined);
			if (vaultInfo.label !== this.settings.vaultLabel) {
				this.settings.vaultLabel = vaultInfo.label;
				await this.saveSettings();
			}
			this.statusChanged();
		} catch {
			// The next sync reports what is wrong.
		}
	}

	/** Asks the server again how much storage is used. */
	refreshAccount(): void {
		if (this.client) void this.loadAccount(this.client);
	}

	/** Forgets the sign-in and the local sync state. The files stay as they are. */
	async disconnect(): Promise<void> {
		const client = this.client;
		const deviceId = this.device.deviceId;
		await this.stopSync();
		if (client && deviceId !== null) {
			try {
				await client.signOutDevice(deviceId);
			} catch {
				// The server may be out of reach. The sign-in is forgotten here either way.
			}
		}
		this.device.signOut();
		await this.resetState();
		this.settings.vaultId = "";
		this.settings.vaultLabel = "";
		this.settings.paused = false;
		await this.saveSettings();
		this.statusChanged();
	}

	/** Empties the local sync state, before the device is connected to a vault. */
	async resetState(): Promise<void> {
		const store = await IdbStore.open(this.device.databaseName);
		try {
			await store.clear();
		} finally {
			store.close();
		}
	}

	// History

	/** Learns the names of the account's devices, which versions and deletions are shown with. */
	async loadDeviceNames(): Promise<void> {
		if (!this.client) return;
		const answer = await this.client.devices();
		this.deviceNames = new Map(answer.devices.map((device) => [device.id, device.name]));
		await this.plugins.dropSignedOut(answer.devices);
	}

	deviceName(id: number | null): string {
		if (id === null) return "the server";
		if (id === this.device.deviceId) return "this device";
		return this.deviceNames.get(id) ?? "another device";
	}

	/** Replaces what a file contains, as an edit that syncs like any other. */
	async replaceContent(path: string, data: Bytes): Promise<void> {
		await this.fs.write(path, data);
		this.manager?.noteChange(path);
	}

	/** Moves a file to the trash, as a deletion that syncs like any other. */
	async trash(path: string): Promise<void> {
		const file = this.app.vault.getFileByPath(path);
		if (file) await this.fs.discard(file);
		this.manager?.noteChange(path);
	}

	/** Sets for how many days the server keeps old versions and deleted files. */
	async setHistoryDays(days: number): Promise<void> {
		if (!this.client) return;
		this.vaultInfo = await this.client.updateVault(this.settings.vaultId, { history_days: days });
		this.statusChanged();
	}

	// Sharing

	private addShareItems(menu: Menu, file: TFile): void {
		if (file.extension !== "md" || !this.shares.available) return;
		const share = this.shares.shareOf(file);
		if (!share) {
			menu.addItem((item) =>
				item
					.setTitle("Share as web page")
					.setIcon("globe")
					.onClick(() => void this.shareNote(file)),
			);
			return;
		}
		menu.addItem((item) =>
			item
				.setTitle("Copy share link")
				.setIcon("link")
				.onClick(() => void this.shares.copyLink(share.url)),
		);
		menu.addItem((item) =>
			item
				.setTitle("Stop sharing")
				.setIcon("globe-lock")
				.onClick(() => void this.stopSharing(file)),
		);
	}

	async shareNote(file: TFile): Promise<void> {
		const sure = await confirm(this.app, {
			title: `Share ${file.basename}?`,
			text: "Anyone with the link can read this note, with the pictures and notes it embeds. The page is stored on the server without encryption, and it is updated when you change the note.",
			yes: "Share",
		});
		if (!sure) return;
		const notice = new Notice(`Publishing ${file.basename}.`, 0);
		try {
			const url = await this.shares.share(file);
			await navigator.clipboard.writeText(url).catch(() => undefined);
			new Notice(`${file.basename} is shared. The link is copied.`, 8000);
		} catch (error) {
			new Notice(`Could not share ${file.basename}: ${describe(error)}`, 10_000);
		} finally {
			notice.hide();
		}
	}

	async stopSharing(file: TFile): Promise<void> {
		const sure = await confirm(this.app, {
			title: "Stop sharing?",
			text: `The page of ${file.basename} is taken down and its link stops working. The note itself is not changed.`,
			yes: "Stop sharing",
			warning: true,
		});
		if (!sure) return;
		try {
			await this.shares.unshare(file);
			new Notice(`${file.basename} is no longer shared.`);
		} catch (error) {
			new Notice(`Could not stop sharing: ${describe(error)}`, 10_000);
		}
	}

	// Actions

	async syncNow(): Promise<void> {
		if (!this.manager) {
			if (this.configured) await this.startSync();
			else this.openSetup();
			return;
		}
		if (this.settings.paused) {
			new Notice("Syncing is paused.");
			return;
		}
		// Asked for by hand: look at the settings folder now, not at what was last seen there.
		this.fs.rescanConfig();
		await this.manager.syncNow();
	}

	async setPaused(paused: boolean): Promise<void> {
		this.settings.paused = paused;
		await this.saveSettings();
		if (paused) this.manager?.pause();
		else this.manager?.resume();
		this.statusChanged();
	}

	/** Opens a dialog that is closed again when the plugin is switched off. */
	show(modal: Modal): void {
		this.modals.add(modal);
		const close = modal.onClose.bind(modal);
		modal.onClose = () => {
			this.modals.delete(modal);
			close();
		};
		modal.open();
	}

	openStatus(): void {
		if (this.configured || this.manager) this.show(new StatusModal(this.app, this));
		else this.openSetup();
	}

	openSetup(): void {
		this.show(new SetupModal(this.app, this));
	}

	openSettings(): void {
		// Not part of the public API, so it may be missing.
		const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		setting?.open();
		setting?.openTabById(this.manifest.id);
	}

	private wake(now: boolean): void {
		if (!now && Date.now() - this.lastWake < 20_000) return;
		this.lastWake = Date.now();
		// Settings may have been changed while the app was in the background.
		this.fs.rescanConfig();
		this.symlinks.touched();
		if (this.manager) void this.plugins.refresh();
		this.manager?.wake();
	}

	private isList(path: string): boolean {
		return categoryOf(path, this.manifest.id) === "plugin-list";
	}

	private onReport(report: SyncReport): void {
		if (report.pulled + report.pushed > 0) {
			this.log.add(`synced: ${report.pulled} from the server, ${report.pushed} to the server`);
		}
		const look = (): void => this.openConflicts();
		if (report.conflicts.length === 1) {
			const conflict = report.conflicts[0];
			actionNotice(`"${conflict?.path}" was changed on two devices. Both versions were kept.`, "View conflicts", look);
		} else if (report.conflicts.length > 1) {
			actionNotice(`${report.conflicts.length} files were changed on two devices. Both versions were kept.`, "View conflicts", look);
		}
		if (report.held.length > 0) {
			const names = report.held.map((path) => this.settingsFileName(path)).join(", ");
			actionNotice(`Settings differ between this device and the server: ${names}. Nothing is changed until you choose which to keep.`, "View conflicts", look);
		}
		if (report.changed.some((path) => this.isList(path))) void this.plugins.listsArrived();
		const settings = report.changed.filter((path) => path.startsWith(CONFIG_PREFIX) && !this.isList(path));
		if (settings.length > 0) {
			this.log.add(`settings changed on another device: ${settings.map((path) => path.slice(CONFIG_PREFIX.length)).join(", ")}`);
		}
		for (const path of settings) {
			if (this.plugins.justInstalled(path)) new Notice(`${this.settingsFileName(path)}: taken from your other devices.`, 8000);
		}
		this.shares.afterSync(report.sent);
		if (report.heldDeletes > 0 && !this.massDeleteOpen) {
			this.massDeleteOpen = true;
			this.show(new MassDeleteModal(this.app, this, report.heldDeletes, () => (this.massDeleteOpen = false)));
		}
	}

	/** Notices settings changed on this device, which Obsidian has no event for. */
	private async watchConfig(): Promise<void> {
		if (!this.manager || this.settings.paused || activeDocument.visibilityState !== "visible") return;
		await this.plugins.check();
		if (await this.fs.configChanged()) this.manager?.wake();
	}

	/**
	 * Settings that Obsidian or a plugin only loads when it starts were
	 * written, so the person is asked to reload, once.
	 */
	askForReload(): void {
		if (this.reloadNotice) return;
		const fragment = createFragment((el) => {
			el.createDiv({ text: "Settings from another device are in place. Reload Obsidian to use them." });
			const button = el.createEl("button", { text: "Reload now", cls: "mod-cta dockersync-notice-button" });
			button.addEventListener("click", () => void this.reload());
		});
		this.reloadNotice = new Notice(fragment, 0);
	}

	/** Reloads Obsidian, as its own "Reload app without saving" command does. */
	async reload(): Promise<void> {
		const manager = this.manager;
		// A plugin that was just installed may have written the settings it
		// made up over the ones from the server meanwhile. Those are put back.
		const madeUp = manager?.engine.heldFiles.filter((held) => held.why === "unloaded" && this.plugins.justInstalled(held.path)) ?? [];
		if (manager && madeUp.length > 0) {
			try {
				await manager.between(async () => {
					for (const held of madeUp) await manager.engine.resolveHeld(held.path, "theirs");
				});
			} catch (error) {
				this.log.add(`could not put settings back before reloading: ${describe(error)}`);
			}
		}
		window.location.reload();
	}

	// Conflicts

	/** Opens the list of conflicts, unless it is open already. */
	openConflicts(): void {
		for (const modal of this.modals) if (modal instanceof ConflictsModal) return;
		this.show(new ConflictsModal(this.app, this));
	}

	/**
	 * Decides settings files that are held: this device's version, the
	 * server's, or for one file a version merged from both. Reloads Obsidian
	 * afterwards if a file was written that is not loaded otherwise.
	 */
	async decideHeld(paths: string[], side: Side, merged?: Bytes): Promise<void> {
		const manager = this.manager;
		if (!manager) throw new Error("Sync is not running.");
		const written = side === "theirs" || merged !== undefined;
		const reload = written && paths.some((path) => this.unloaded.needsReload(path));
		await manager.between(async () => {
			for (const path of paths) {
				await manager.engine.resolveHeld(path, side, merged);
				// The file is as the app has it, so what it writes from now on is meant.
				if (!written) this.unloaded.forget(path);
			}
		});
		this.fs.rescanConfig();
		if (!reload) return;
		// A merged version goes to the server first: after the reload it is a change like any other.
		if (merged !== undefined && !this.settings.paused) await manager.syncNow();
		await this.reload();
	}

	/**
	 * Closes a conflict that was settled by keeping both files: with this
	 * device's version, the other device's, a version merged from both, or by
	 * leaving both files as they are.
	 */
	async decideConflict(conflict: ConflictNote, keep: Side | "both", merged?: Bytes): Promise<void> {
		const manager = this.manager;
		if (!manager) throw new Error("Sync is not running.");
		await this.saveOpenNotes();
		// Between two syncs, so that none works with a note that is half replaced.
		await manager.between(async () => {
			if (keep !== "both") {
				const content = merged ?? (keep === "mine" ? await this.fs.read(conflict.copy) : null);
				if (content !== null) {
					// The note may have been worked on since the conflict.
					const current = (await this.fs.stat(conflict.path)) ? await this.fs.read(conflict.path) : null;
					if (current !== null && !sameBytes(current, content)) await this.stash(conflict.path, current);
					await this.replaceContent(conflict.path, content);
				}
				await this.trash(conflict.copy);
			}
			await manager.engine.dismissConflict(conflict.copy);
		});
	}

		// Vault events

	private onCreate(file: TAbstractFile): void {
		// Folders count too: swapping one for a link shows as it going and coming.
		this.symlinks.touched();
		if (!(file instanceof TFile) || !this.manager || this.fs.wroteIt(file.path, file.stat.mtime)) return;
		const path = file.path;
		// A new file may be a link, which has to be known before it is synced.
		void this.symlinks.check(path).then(() => this.manager?.noteChange(path));
	}

	private onModify(file: TAbstractFile): void {
		if (!(file instanceof TFile) || this.fs.wroteIt(file.path, file.stat.mtime)) return;
		// The sync that asked for the save is about to pick the change up.
		if (this.saving.has(file.path)) return;
		this.manager?.noteChange(file.path);
	}

	private onDelete(file: TAbstractFile): void {
		this.symlinks.touched();
		if (!(file instanceof TFile) || this.fs.removedIt(file.path)) return;
		this.manager?.noteChange(file.path);
	}

	private onRename(file: TAbstractFile, oldPath: string): void {
		this.symlinks.touched();
		if (!(file instanceof TFile) || this.fs.renamedIt(file.path)) return;
		this.manager?.noteRename(oldPath, file.path);
	}

	/** Writes what is typed but not saved yet, so a sync works with what is on the screen. */
	private async saveOpenNotes(): Promise<void> {
		const views: TextFileView[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof TextFileView && leaf.view.file) views.push(leaf.view);
		});
		for (const view of views) {
			const file = view.file;
			if (!file) continue;
			try {
				if (view.getViewData() === (await this.app.vault.cachedRead(file))) continue;
				this.saving.add(file.path);
				await view.save();
			} catch (error) {
				this.log.detail(`could not save ${file.path} before syncing: ${describe(error)}`);
			} finally {
				this.saving.delete(file.path);
			}
		}
	}

	// Stash

	/** The folder that holds what sync replaced on this device, as a path in the vault. */
	get stashDir(): string {
		return `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/stash`;
	}

	private get stashFolder(): Stash {
		this.stashStore ??= new Stash(this.app, this.stashDir);
		return this.stashStore;
	}

	/** Keeps a copy of a file that sync is about to replace. */
	private async stash(path: string, data: Bytes): Promise<void> {
		try {
			await this.stashFolder.add(path, data);
			this.log.detail(`kept a copy of ${path} in the stash before it was replaced`);
		} catch (error) {
			this.log.add(`could not stash ${path}: ${describe(error)}`);
		}
	}
}
