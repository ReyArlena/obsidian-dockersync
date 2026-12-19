// Connects this device: server and account, then a vault to create or join,
// then a look at what the first sync will do.

import { App, ButtonComponent, Modal, Notice, Setting } from "obsidian";

import { Preview, previewFirstSync } from "../../app/preview";
import { newId, randomBytes } from "../../crypto/bytes";
import { unwrapKey, wrapKey } from "../../crypto/envelope";
import { DecryptError, VaultKeys } from "../../crypto/format";
import { generatePassphrase, passphraseProblem } from "../../crypto/passphrase";
import type DockerSyncPlugin from "../../main";
import { ApiError, ServerClient, VaultInfo } from "../../transport/client";
import { obsidianHttp } from "../http";
import { count, waitText } from "./text";

function describe(error: unknown): string {
	if (error instanceof ApiError) {
		if (error.code === "bad_credentials") return "Wrong user name or account key.";
		if (error.code === "rate_limited") {
			return `Too many wrong account keys for this user name. Try again in ${waitText(error.retryAfter)}.`;
		}
	}
	return error instanceof Error ? error.message : String(error);
}

export class SetupModal extends Modal {
	private client: ServerClient | null = null;
	private server: string;
	private user: string;
	private accountKey = "";
	private deviceName: string;
	private deviceId: number | null = null;
	/** The device name the person was told is in use already. Connecting with it again keeps it. */
	private nameInUse: string | null = null;
	private vault: { id: string; label: string; key: Uint8Array<ArrayBuffer> } | null = null;
	private finished = false;
	private errorEl: HTMLElement | null = null;

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
		this.server = plugin.settings.serverUrl;
		this.user = plugin.settings.user;
		this.deviceName = plugin.device.deviceName;
	}

	onOpen(): void {
		this.modalEl.addClass("dockersync-setup-modal");
		if (this.plugin.configured) this.showAlreadySetUp();
		else this.showServer();
	}

	onClose(): void {
		this.contentEl.empty();
		// A sign-in that was not finished would stay on the server's device list.
		if (!this.finished && this.client && this.deviceId !== null) {
			void this.client.signOutDevice(this.deviceId).catch(() => undefined);
		}
	}

	private start(title: string, intro?: string): HTMLElement {
		this.setTitle(title);
		this.contentEl.empty();
		if (intro) this.contentEl.createEl("p", { text: intro });
		return this.contentEl;
	}

	private addError(): void {
		this.errorEl = this.contentEl.createDiv({ cls: "dockersync-error" });
		this.errorEl.hide();
	}

	private fail(message: string): void {
		if (!this.errorEl) return;
		this.errorEl.setText(message);
		this.errorEl.show();
	}

	/** Runs a step while its button shows that it is busy. */
	private async busy(button: ButtonComponent, label: string, work: () => Promise<void>): Promise<void> {
		const before = button.buttonEl.textContent ?? "";
		button.setDisabled(true).setButtonText(label);
		this.errorEl?.hide();
		try {
			await work();
		} catch (error) {
			this.fail(describe(error));
		} finally {
			if (button.buttonEl.isConnected) button.setDisabled(false).setButtonText(before);
		}
	}

	private showAlreadySetUp(): void {
		const el = this.start(
			"This device is set up",
			`It syncs "${this.plugin.settings.vaultLabel}" with ${this.plugin.settings.serverUrl}. To connect it to another server or vault, disconnect it first in the settings.`,
		);
		new Setting(el).addButton((button) =>
			button
				.setButtonText("Open settings")
				.setCta()
				.onClick(() => {
					this.close();
					this.plugin.openSettings();
				}),
		);
	}

	// Step 1: the server and the account

	private showServer(): void {
		const el = this.start("Connect to your server", "You need the address of your server, your user name and your account key. The key was shown when the user was created on the server.");

		new Setting(el)
			.setName("Server address")
			.setDesc("For example https://sync.example.com")
			.addText((text) => {
				text.setPlaceholder("https://").setValue(this.server).onChange((value) => (this.server = value));
				text.inputEl.type = "url";
			});
		new Setting(el).setName("User name").addText((text) => {
			text.setValue(this.user).onChange((value) => (this.user = value));
			text.inputEl.autocapitalize = "off";
		});
		new Setting(el)
			.setName("Account key")
			.setDesc("Starts with dsk_. It is used once to sign this device in and is not kept.")
			.addText((text) => {
				text.setValue(this.accountKey).onChange((value) => (this.accountKey = value));
				text.inputEl.type = "password";
			});
		new Setting(el)
			.setName("Name of this device")
			.setDesc("Shown in the device list and in the names of conflict copies.")
			.addText((text) => text.setValue(this.deviceName).onChange((value) => (this.deviceName = value)));

		this.addError();
		new Setting(el).addButton((button) =>
			button
				.setButtonText("Connect")
				.setCta()
				.onClick(() => this.busy(button, "Connecting", () => this.connect())),
		);
	}

	private async connect(): Promise<void> {
		const server = this.server.trim();
		const user = this.user.trim();
		const deviceName = this.deviceName.trim();
		if (!server || !user || !this.accountKey.trim() || !deviceName) {
			this.fail("Fill in all four fields.");
			return;
		}
		const client = new ServerClient(obsidianHttp, server);
		await client.info();
		let signed;
		try {
			signed = await client.signIn(user, this.accountKey.trim(), deviceName, this.nameInUse === deviceName);
		} catch (error) {
			if (!(error instanceof ApiError) || error.code !== "device_name_taken") throw error;
			this.nameInUse = deviceName;
			this.fail(
				`Another of your devices is already called "${deviceName}". Give this one a different name so you can tell them apart, or press Connect again to use it anyway.`,
			);
			return;
		}
		this.accountKey = "";
		this.client = client;
		this.deviceId = signed.device_id;
		this.user = signed.user;
		this.server = server;
		this.deviceName = deviceName;
		await this.showVaults();
	}

	// Step 2: the vault

	private async showVaults(): Promise<void> {
		const client = this.client;
		if (!client) return;
		const vaults = await client.vaults();
		const el = this.start("Choose a vault", vaults.length > 0 ? "Join a vault that is already on the server, or create a new one for this vault." : "There is no vault on the server yet. Create one for this vault.");

		for (const vault of vaults) {
			new Setting(el)
				.setName(vault.label)
				.setDesc(`Created ${new Date(vault.created_at).toLocaleDateString()}`)
				.addButton((button) => button.setButtonText("Join").onClick(() => this.showJoin(vault)));
		}

		let label = this.app.vault.getName();
		new Setting(el)
			.setName("New vault")
			.setDesc("The name it has on the server.")
			.addText((text) => text.setValue(label).onChange((value) => (label = value)))
			.addButton((button) => {
				if (vaults.length === 0) button.setCta();
				button.setButtonText("Create").onClick(() => {
					if (label.trim()) this.showCreate(label.trim());
				});
			});
		this.addError();
	}

	private showJoin(vault: VaultInfo): void {
		const el = this.start(`Join "${vault.label}"`, "Enter the passphrase of this vault: the six words that were shown when it was created.");
		let passphrase = "";
		const input = el.createEl("textarea", { cls: "dockersync-passphrase-input", attr: { rows: "2", spellcheck: "false", autocapitalize: "off", autocomplete: "off" } });
		input.addEventListener("input", () => (passphrase = input.value));
		this.addError();

		new Setting(el)
			.addButton((button) => button.setButtonText("Back").onClick(() => void this.showVaults()))
			.addButton((button) =>
				button
					.setButtonText("Unlock")
					.setCta()
					.onClick(() =>
						this.busy(button, "Unlocking", async () => {
							const problem = passphraseProblem(passphrase);
							if (problem) {
								this.fail(problem);
								return;
							}
							const client = this.client;
							if (!client) return;
							const envelope = await client.envelope(vault.id);
							let key: Uint8Array<ArrayBuffer>;
							try {
								key = await unwrapKey(envelope, passphrase, vault.id);
							} catch (error) {
								if (!(error instanceof DecryptError)) throw error;
								this.fail("That passphrase does not open this vault. Check the words and their order.");
								return;
							}
							this.vault = { id: vault.id, label: vault.label, key };
							await this.showPreview();
						}),
					),
			);
		input.focus();
	}

	private showCreate(label: string): void {
		const passphrase = generatePassphrase();
		const el = this.start("Save your passphrase", "Your notes are encrypted on this device before they are sent. This passphrase is what opens them on your other devices.");
		el.createDiv({ cls: "dockersync-passphrase", text: passphrase });
		const warning = el.createEl("p", { cls: "dockersync-warning" });
		warning.setText("It is not stored on the server and nobody can recover it for you. Save it in a password manager or write it down before you go on.");

		let saved = false;
		let create: ButtonComponent | null = null;
		new Setting(el).addButton((button) =>
			button.setButtonText("Copy").onClick(async () => {
				await navigator.clipboard.writeText(passphrase);
				new Notice("Passphrase copied.");
			}),
		);
		new Setting(el).setName("I have saved the passphrase").addToggle((toggle) =>
			toggle.onChange((value) => {
				saved = value;
				create?.setDisabled(!saved);
			}),
		);
		this.addError();
		new Setting(el)
			.addButton((button) => button.setButtonText("Back").onClick(() => void this.showVaults()))
			.addButton((button) => {
				create = button;
				button
					.setButtonText("Create vault")
					.setCta()
					.setDisabled(true)
					.onClick(() =>
						this.busy(button, "Creating", async () => {
							const client = this.client;
							if (!client || !saved) return;
							const id = newId();
							const key = randomBytes(32);
							await client.createVault(id, label, await wrapKey(key, passphrase, id));
							this.vault = { id, label, key };
							await this.showPreview();
						}),
					);
			});
	}

	// Step 3: what the first sync will do

	private async showPreview(): Promise<void> {
		const { client, vault } = this;
		if (!client || !vault) return;
		const el = this.start("First sync", "Checking what is on this device and on the server.");
		const keys = await VaultKeys.from(vault.key);
		await this.plugin.symlinks.refresh();
		let preview: Preview;
		try {
			preview = await previewFirstSync(this.plugin.fs, client.vault(vault.id), keys, this.plugin.isExcluded);
		} catch (error) {
			this.addError();
			this.fail(describe(error));
			new Setting(el).addButton((button) => button.setButtonText("Try again").onClick(() => void this.showPreview()));
			return;
		}

		this.start("First sync", `This is what happens when "${vault.label}" starts syncing on this device. Nothing has been changed yet.`);
		const list = el.createEl("ul", { cls: "dockersync-preview" });
		const line = (text: string): void => void list.createEl("li", { text });
		line(`${count(preview.upload, "file", "files")} to upload from this device`);
		line(`${count(preview.download, "file", "files")} to download from the server`);
		if (preview.same > 0) line(`${count(preview.same, "file is", "files are")} the same on both sides already`);
		if (preview.conflicts.length > 0) {
			line(`${count(preview.conflicts.length, "file differs", "files differ")}. Both versions are kept, this device's as a copy next to the note:`);
			const names = list.createEl("ul");
			for (const path of preview.conflicts.slice(0, 10)) names.createEl("li", { text: path });
			if (preview.conflicts.length > 10) names.createEl("li", { text: `and ${preview.conflicts.length - 10} more` });
		}
		el.createEl("p", { text: "Nothing is deleted by the first sync." });

		this.addError();
		new Setting(el)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText("Start syncing")
					.setCta()
					.onClick(() => this.busy(button, "Starting", () => this.finish())),
			);
	}

	private async finish(): Promise<void> {
		const { client, vault, plugin } = this;
		if (!client || !vault) return;
		await plugin.stopSync();
		await plugin.resetState();
		plugin.device.deviceName = this.deviceName;
		plugin.device.deviceId = this.deviceId;
		plugin.device.token = client.currentToken;
		plugin.device.vaultKey = vault.key;
		plugin.settings.serverUrl = this.server;
		plugin.settings.user = this.user;
		plugin.settings.vaultId = vault.id;
		plugin.settings.vaultLabel = vault.label;
		plugin.settings.paused = false;
		await plugin.saveSettings();
		this.finished = true;
		this.close();
		await plugin.startSync();
		new Notice("This device is set up. The first sync has started.");
	}
}
