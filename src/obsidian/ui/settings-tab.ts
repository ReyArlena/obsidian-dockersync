import { App, Notice, PluginSettingTab, Setting, SettingDefinition, SettingDefinitionItem } from "obsidian";

import { PluginRow, versionsDiffer } from "../../app/plugin-list";
import type DockerSyncPlugin from "../../main";
import type { ConfigSetting } from "../../main";
import { DeviceInfo } from "../../transport/client";
import { DEFAULT_SETTINGS, FIXED_EXCLUDES } from "../settings";
import { confirm } from "./confirm";
import { DeletedModal } from "./deleted-modal";
import { SharesModal } from "./shares-modal";
import { LogModal } from "./log-modal";
import { PassphraseModal } from "./passphrase-modal";
import { ago, bytes, count, summarise } from "./text";

const INTERVALS = [1, 2, 5, 10, 15, 30, 60];

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class DockerSyncSettingTab extends PluginSettingTab {
	private excludeTimer: number | null = null;
	/** The name typed for the share property, until it is used. */
	private shareName: string | null = null;
	private shareTimer: number | null = null;
	private devices: { list: Pick<DeviceInfo, "id" | "name" | "last_seen_at">[]; current: number } | null = null;
	private devicesProblem: string | null = null;
	private devicesLoadedAt = 0;
	private pluginsLookedAt = 0;
	private shape: string;
	/** Folded away again each time the page is opened. */
	private developerOpen = false;
	private foldDeveloper: (() => void) | null = null;

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app, plugin);
		this.shape = this.currentShape();
		// Obsidian keeps the definitions it was given. They are handed over
		// again when what the page consists of changes: after setting up or
		// disconnecting, and when sync starts or stops.
		plugin.register(
			plugin.watchStatus(() => {
				const shape = this.currentShape();
				if (shape === this.shape) return;
				this.shape = shape;
				if (!plugin.client) this.devices = null;
				this.update();
			}),
		);
	}

	private currentShape(): string {
		const { plugin } = this;
		return `${plugin.configured}|${plugin.client !== null}|${plugin.vaultInfo !== null}|${plugin.shares.base}|${plugin.plugins.revision}`;
	}

	hide(): void {
		this.flushExcludes();
		this.flushShareName();
		this.developerOpen = false;
		this.foldDeveloper?.();
		super.hide();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const { plugin } = this;
		if (!plugin.configured) {
			return [
				{
					name: "This device is not set up",
					desc: "Connect it to your server to start syncing this vault.",
					render: (setting) => {
						setting.addButton((button) =>
							button
								.setButtonText("Set up")
								.setCta()
								.onClick(() => plugin.openSetup()),
						);
					},
				},
			];
		}
		return [
			...this.connection(),
			{ type: "group", heading: "Syncing", items: this.syncing() },
			{ type: "group", heading: "Not synced", items: this.notSynced() },
			{ type: "group", heading: "Obsidian settings", items: this.obsidianSettings() },
			{ type: "group", heading: "Community plugins", items: this.communityPlugins() },
			{ type: "group", heading: "Sharing", items: this.sharing() },
			{ type: "group", heading: "History", items: this.history() },
			{ type: "group", heading: "Devices", items: this.deviceRows() },
			{ type: "group", heading: "Passphrase", items: this.passphrase() },
			{ type: "group", heading: "Troubleshooting", items: this.troubleshooting() },
			this.developer(),
		];
	}

	private connection(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Status",
				searchable: false,
				render: (setting) => {
					setting.addButton((button) => button.setButtonText("Details").onClick(() => plugin.openStatus()));
					const show = (): void => void setting.setDesc(summarise(plugin).long);
					show();
					return plugin.watchStatus(show);
				},
			},
			{ name: "Server", desc: `${plugin.settings.serverUrl}, signed in as ${plugin.settings.user}` },
			{ name: "Vault", desc: plugin.settings.vaultLabel },
			{
				name: "This device",
				desc: `Signed in as "${plugin.device.deviceName}". Disconnecting signs it out and stops syncing. Your notes stay on this device and on the server.`,
				aliases: ["disconnect", "sign out"],
				render: (setting) => {
					setting.addButton((button) =>
						button
							.setButtonText("Disconnect")
							.setDestructive()
							.onClick(async () => {
								const yes = await confirm(this.app, {
									title: "Disconnect this device?",
									text: "It stops syncing and is signed out. Your notes stay here and on the server. To sync again you need your account key and the passphrase of the vault.",
									yes: "Disconnect",
									warning: true,
								});
								if (yes) await plugin.disconnect();
							}),
					);
				},
			},
		];
	}

	private syncing(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Pause syncing",
				desc: "Nothing is sent or received on this device while this is on.",
				render: (setting) => {
					setting.addToggle((toggle) => toggle.setValue(plugin.settings.paused).onChange((value) => plugin.setPaused(value)));
				},
			},
		];
	}

	/**
	 * Settings hardly anyone has a reason to touch, at the bottom of the page
	 * and folded away. Folded with a class and not by leaving the rows out, so
	 * that the search of the settings still finds them.
	 */
	private developer(): SettingDefinitionItem {
		const { plugin } = this;
		const cls = (): string => (this.developerOpen ? "dockersync-developer" : "dockersync-developer is-collapsed");
		return {
			type: "group",
			heading: "Developer settings",
			cls: cls(),
			extraButtons: [
				(button) => {
					const show = (): void => {
						button.setIcon(this.developerOpen ? "chevron-down" : "chevron-right").setTooltip(this.developerOpen ? "Hide" : "Show");
					};
					const heading = button.extraSettingsEl.closest<HTMLElement>(".setting-item-heading");
					const apply = (): void => {
						heading?.parentElement?.toggleClass("is-collapsed", !this.developerOpen);
						show();
					};
					const fold = (): void => {
						this.developerOpen = !this.developerOpen;
						apply();
					};
					// Obsidian keeps what it drew when the page is left, so it is folded by hand then.
					this.foldDeveloper = apply;
					apply();
					button.onClick(fold);
					// The whole heading folds and unfolds, not only the small arrow.
					// Set as a property: the heading may be used again when the page is drawn again.
					if (heading) {
						heading.onclick = (event) => {
							if (!button.extraSettingsEl.contains(event.target as Node)) fold();
						};
					}
				},
			],
			items: [
			{
				name: "Live updates",
				desc: "Keeps a connection to the server open, so changes from your other devices arrive within a second. Without it they arrive at the next sync.",
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(plugin.settings.liveUpdates).onChange(async (value) => {
							plugin.settings.liveUpdates = value;
							await plugin.saveSettings();
							await plugin.startSync();
						}),
					);
				},
			},
			{
				name: "Sync at least every",
				desc: "Changes on this device are sent a moment after you make them. This is how often the server is asked when nothing else happens.",
				aliases: ["interval"],
				render: (setting) => {
					setting.addDropdown((dropdown) => {
						for (const minutes of INTERVALS) dropdown.addOption(String(minutes), minutes === 1 ? "1 minute" : `${minutes} minutes`);
						dropdown.setValue(String(plugin.settings.syncInterval)).onChange(async (value) => {
							plugin.settings.syncInterval = Number(value);
							await plugin.saveSettings();
							await plugin.startSync();
						});
					});
				},
			},
			{
				name: "Largest file to sync",
				desc: "In MiB. Larger files stay on this device.",
				aliases: ["size", "limit"],
				render: (setting) => {
					if (plugin.account) {
						setting.setDesc(`In MiB. Larger files stay on this device. The server accepts files up to ${bytes(plugin.account.max_file_bytes)}.`);
					}
					setting.addText((text) => {
						text.inputEl.type = "number";
						text.inputEl.min = "1";
						text.setValue(String(plugin.settings.maxFileMb)).onChange(async (value) => {
							const size = Math.round(Number(value));
							if (!Number.isFinite(size) || size < 1) return;
							plugin.settings.maxFileMb = size;
							await plugin.saveSettings();
							plugin.manager?.wake();
						});
					});
				},
			},
			],
		};
	}

	private notSynced(): SettingDefinition[] {
		const { plugin } = this;
		const items: SettingDefinition[] = [
			{
				name: "Exclude list",
				desc: `One per line: a folder (Archive/Videos/), a file (Notes/scratch.md) or a pattern with * (*.tmp). This list is for this device only. Excluding something does not delete it anywhere. Always skipped: ${FIXED_EXCLUDES.join(", ")}`,
				aliases: ["ignore", "skip"],
				render: (setting) => {
					setting.settingEl.addClass("dockersync-wide-setting");
					setting.addTextArea((area) => {
						area.inputEl.rows = 6;
						area.inputEl.addClass("dockersync-excludes");
						area.setPlaceholder("Archive/videos/\n*.tmp");
						area.setValue(plugin.settings.excludes).onChange((value) => {
							plugin.settings.excludes = value;
							if (this.excludeTimer !== null) window.clearTimeout(this.excludeTimer);
							this.excludeTimer = window.setTimeout(() => this.flushExcludes(), 1500);
						});
					});
				},
			},
		];
		if (!plugin.symlinks.available) return items;

		const about =
			"Folders that are symbolic links are skipped unless this is on. A linked folder can point at something large outside the vault, and changes from other devices would be written through the link. Other devices receive real copies, not links.";
		items.push(
			{
				name: "Sync symlinked folders",
				desc: about,
				aliases: ["symlink", "symbolic link"],
				render: (setting) => {
					const found = plugin.symlinks.counts;
					const here =
						found.folders + found.files === 0
							? "This vault has none at the moment."
							: `This vault has ${count(found.folders, "linked folder", "linked folders")} and ${count(found.files, "linked file", "linked files")}.`;
					setting.setDesc(`${about} ${here}`);
					setting.addToggle((toggle) =>
						toggle.setValue(plugin.settings.syncSymlinkedFolders).onChange(async (value) => {
							plugin.settings.syncSymlinkedFolders = value;
							await plugin.excludesChanged();
						}),
					);
				},
			},
			{
				name: "Sync symlinked files",
				desc: "Single files that are symbolic links are skipped unless this is on.",
				aliases: ["symlink", "symbolic link"],
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(plugin.settings.syncSymlinkedFiles).onChange(async (value) => {
							plugin.settings.syncSymlinkedFiles = value;
							await plugin.excludesChanged();
						}),
					);
				},
			},
		);
		return items;
	}

	/** A switch for one part of Obsidian's settings. */
	private configToggle(key: ConfigSetting, name: string, desc: string): SettingDefinition {
		const { plugin } = this;
		return {
			name,
			desc,
			aliases: ["config", "settings sync"],
			render: (setting) => {
				setting.addToggle((control) => {
					let busy = false;
					control.setValue(plugin.settings[key]).onChange(async (value) => {
						if (busy) return;
						busy = true;
						control.setDisabled(true);
						try {
							await plugin.setConfig(key, value);
						} catch (error) {
							new Notice(`Could not change the setting: ${describe(error)}`);
							control.setValue(plugin.settings[key]);
						} finally {
							control.setDisabled(false);
							busy = false;
						}
					});
				});
			},
		};
	}

	private obsidianSettings(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Sync the settings of Obsidian",
				desc: "Chosen for each device, so a phone does not have to take what the desktop uses. Nothing is replaced without you: where this device and the server differ when you switch a part on, or a settings file is changed on two devices at once, the file waits under View conflicts until you choose. You are asked to reload Obsidian only for settings it does not pick up by itself. The layout of windows and panes is never synced.",
				searchable: false,
				render: (setting) => {
					setting.addButton((button) => button.setButtonText("View conflicts").onClick(() => plugin.openConflicts()));
				},
			},
			this.configToggle("syncCoreSettings", "Options and hotkeys", "Editor, files and links, appearance options, hotkeys, and the settings of core plugins."),
			this.configToggle("syncAppearance", "Themes and snippets", "Installed themes and CSS snippets."),
		];
	}

	private communityPlugins(): SettingDefinition[] {
		const { plugin } = this;
		const lists = plugin.plugins;
		// Whenever the page is shown, see whether the plugins are still what they were.
		if (Date.now() - this.pluginsLookedAt > 5000) {
			this.pluginsLookedAt = Date.now();
			void lists.refresh();
		}
		const items: SettingDefinition[] = [
			this.configToggle(
				"syncPluginSettings",
				"Sync the settings of community plugins",
				"The settings each community plugin keeps, for the plugins that are installed on this device. A plugin you install takes its settings from your other devices. Removing a plugin here leaves its settings on the others alone. Docker Sync's own settings are never synced.",
			),
			{
				name: "Plugins on your devices",
				desc: "Every community plugin any of your devices has. The plugins themselves are not synced: you install one in Obsidian's community plugins, which the button next to it opens. Which plugins are switched on is up to each device.",
				searchable: false,
			},
		];
		const rows = lists.rows();
		if (rows.length === 0) {
			items.push({ name: "No community plugins", desc: "None of your devices has one.", searchable: false });
		}
		for (const row of rows) items.push(this.pluginRow(row));
		return items;
	}

	private pluginRow(row: PluginRow): SettingDefinition {
		const lists = this.plugin.plugins;
		const state = (plugin: { version: string; enabled: boolean }): string => `${plugin.version}, ${plugin.enabled ? "on" : "off"}`;
		const where = [...(row.here ? [`This device ${state(row.here)}`] : []), ...row.elsewhere.map((entry) => `${entry.device} ${state(entry.plugin)}`)];
		return {
			name: row.name,
			searchable: false,
			render: (setting) => {
				setting.setDesc(
					createFragment((el) => {
						el.createDiv({ text: where.join(" \u00b7 ") });
						if (row.here && versionsDiffer(row)) el.createDiv({ text: "Not the same version everywhere. Update it under Community plugins where it is older." });
					}),
				);
				const note = (text: string): void => void setting.controlEl.createSpan({ text, cls: "dockersync-plugin-state" });
				if (row.here) return note("Installed");
				if (!lists.usable(row)) return note("Desktop only");
				setting.addButton((button) => button.setButtonText("Show in community plugins").onClick(() => lists.openPage(row.id)));
			},
		};
	}

	private sharing(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Shared notes",
				desc: "",
				aliases: ["publish", "web page", "link"],
				render: (setting) => {
					const base = plugin.shares.base;
					setting.setDesc(
						base === null
							? "Sharing is not set up on this server. Whoever runs it can switch it on."
							: `A note you share becomes a web page at ${base} that anyone with the link can read. The page is not encrypted. Share a note from its menu.`,
					);
					setting.addButton((button) =>
						button
							.setButtonText("Show")
							.setDisabled(base === null)
							.onClick(() => plugin.show(new SharesModal(this.app, plugin))),
					);
				},
			},
			{
				name: "Property for the link",
				desc: "The link of a shared note is written to this property of the note, and removed when sharing stops. Changing it by hand does not share or unshare anything: it is put back. With another name here, the links move to that property. Leave empty to keep links out of your notes.",
				aliases: ["frontmatter"],
				render: (setting) => {
					setting.addText((text) =>
						text
							.setPlaceholder(DEFAULT_SETTINGS.shareProperty)
							.setValue(this.shareName ?? plugin.settings.shareProperty)
							.onChange((value) => {
								// Used once typing has stopped: every letter would be a property of its own otherwise.
								this.shareName = value.trim();
								if (this.shareTimer !== null) window.clearTimeout(this.shareTimer);
								this.shareTimer = window.setTimeout(() => this.flushShareName(), 1500);
							}),
					);
				},
			},
		];
	}

	private history(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Keep history for",
				desc: "How long the server keeps old versions of your files and files you deleted. This is one setting for the whole vault, on all devices.",
				aliases: ["versions", "retention"],
				render: (setting) => {
					const info = plugin.vaultInfo;
					if (!info) {
						setting.setDesc("Available when the server can be reached.");
						return;
					}
					const most = plugin.account?.history_days_max ?? 365;
					const choices = [7, 14, 30, 60, 90, 180, 365, 730].filter((days) => days <= most);
					if (!choices.includes(info.history_days)) choices.push(info.history_days);
					choices.sort((a, b) => a - b);
					setting.addDropdown((dropdown) => {
						for (const days of choices) dropdown.addOption(String(days), `${days} days`);
						dropdown.setValue(String(info.history_days)).onChange(async (value) => {
							try {
								await plugin.setHistoryDays(Number(value));
							} catch (error) {
								new Notice(`Could not change the history: ${describe(error)}`);
								dropdown.setValue(String(plugin.vaultInfo?.history_days ?? info.history_days));
							}
						});
					});
				},
			},
			{
				name: "Deleted files",
				desc: "Files that were deleted on any device and can still be restored. The history of a single file is in its file menu.",
				aliases: ["restore", "trash"],
				render: (setting) => {
					setting.addButton((button) => button.setButtonText("Show").onClick(() => plugin.show(new DeletedModal(this.app, plugin))));
				},
			},
		];
	}

	private flushShareName(): void {
		if (this.shareTimer !== null) window.clearTimeout(this.shareTimer);
		this.shareTimer = null;
		const { plugin } = this;
		const name = this.shareName;
		this.shareName = null;
		if (name === null || name === plugin.settings.shareProperty) return;
		const before = plugin.settings.shareProperty;
		plugin.settings.shareProperty = name;
		void plugin.saveSettings().then(() => plugin.shares.propertyRenamed(before));
	}

	private flushExcludes(): void {
		if (this.excludeTimer === null) return;
		window.clearTimeout(this.excludeTimer);
		this.excludeTimer = null;
		void this.plugin.excludesChanged();
	}

	/** Asks the server for the devices, unless that was done a moment ago. */
	private loadDevices(force = false): void {
		const client = this.plugin.client;
		if (!client || (!force && Date.now() - this.devicesLoadedAt < 10_000)) return;
		this.devicesLoadedAt = Date.now();
		const before = JSON.stringify([this.devices, this.devicesProblem]);
		const finish = (): void => {
			// Handing the definitions over again draws the page again, so only when something changed.
			if (JSON.stringify([this.devices, this.devicesProblem]) !== before) this.update();
		};
		void client.devices().then(
			(answer) => {
				const list = answer.devices.filter((device) => !device.revoked).map(({ id, name, last_seen_at }) => ({ id, name, last_seen_at }));
				// "Last seen" moves all the time. To the minute is enough here.
				for (const device of list) if (device.last_seen_at) device.last_seen_at -= device.last_seen_at % 60_000;
				this.devices = { list, current: answer.current };
				this.devicesProblem = null;
				// What a signed-out device had installed is of no interest any more.
				void this.plugin.plugins.dropSignedOut(answer.devices);
				finish();
			},
			(error: unknown) => {
				this.devicesProblem = describe(error);
				finish();
			},
		);
	}

	private deviceRows(): SettingDefinition[] {
		const client = this.plugin.client;
		if (!client) return [{ name: "Not available", desc: "The devices are shown when sync is running.", searchable: false }];
		const devices = this.devices;
		const rows: SettingDefinition[] = [
			{
				name: "Signed-in devices",
				searchable: false,
				render: (setting) => {
					// Each time the page is shown, see whether the list is still right.
					this.loadDevices();
					if (this.devicesProblem) setting.setDesc(`The devices could not be loaded: ${this.devicesProblem}`);
					else if (!this.devices) setting.setDesc("Loading.");
					else setting.setDesc("Every device that syncs with this account. Signing one out stops it from syncing until it is set up again.");
				},
			},
		];
		if (!devices) return rows;

		for (const device of devices.list) {
			const mine = device.id === devices.current;
			rows.push({
				name: mine ? `${device.name} (this device)` : device.name,
				desc: `Last seen ${ago(device.last_seen_at)}`,
				searchable: false,
				render: (setting: Setting) => {
					if (mine) return;
					setting.addButton((button) =>
						button.setButtonText("Sign out").onClick(async () => {
							const yes = await confirm(this.app, {
								title: `Sign out "${device.name}"?`,
								text: "It stops syncing until it is set up again with the account key. The notes that are on it stay on it.",
								yes: "Sign out",
								warning: true,
							});
							if (!yes) return;
							try {
								await client.signOutDevice(device.id);
							} catch (error) {
								new Notice(`Could not sign the device out: ${describe(error)}`);
							}
							this.loadDevices(true);
						}),
					);
				},
			});
		}
		return rows;
	}

	private passphrase(): SettingDefinition[] {
		return [
			{
				name: "New passphrase",
				desc: "The passphrase is only needed to set up another device. If you lost it, or someone may have seen it, replace it here. It cannot be shown again, because it is not stored anywhere.",
				render: (setting) => {
					setting.addButton((button) => button.setButtonText("New passphrase").onClick(() => this.plugin.show(new PassphraseModal(this.app, this.plugin))));
				},
			},
		];
	}

	private troubleshooting(): SettingDefinition[] {
		const { plugin } = this;
		return [
			{
				name: "Sync log",
				desc: "What the plugin did since Obsidian was started. Kept in memory only.",
				render: (setting) => {
					setting.addButton((button) => button.setButtonText("Show log").onClick(() => plugin.show(new LogModal(this.app, plugin.log))));
				},
			},
			{
				name: "Detailed log",
				desc: "Adds more detail to the log, for finding a problem.",
				aliases: ["debug"],
				render: (setting) => {
					setting.addToggle((toggle) =>
						toggle.setValue(plugin.settings.debugLog).onChange(async (value) => {
							plugin.settings.debugLog = value;
							await plugin.saveSettings();
						}),
					);
				},
			},
			{ name: "Version", desc: `Plugin ${plugin.manifest.version}`, searchable: false },
		];
	}
}
