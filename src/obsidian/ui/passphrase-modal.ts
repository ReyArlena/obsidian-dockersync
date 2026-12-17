import { App, ButtonComponent, Modal, Notice, Setting } from "obsidian";

import { wrapKey } from "../../crypto/envelope";
import { generatePassphrase } from "../../crypto/passphrase";
import type DockerSyncPlugin from "../../main";

/**
 * Replaces the passphrase of the vault with a new one. The vault key stays
 * the same, so devices that are set up keep working. Only joining a new
 * device needs the new passphrase.
 */
export class PassphraseModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		const passphrase = generatePassphrase();
		const el = this.contentEl;
		this.setTitle("New passphrase");
		this.modalEl.addClass("dockersync-setup-modal");
		el.createEl("p", {
			text: "This replaces the passphrase of your vault. The old one stops working for setting up new devices. Devices that are already set up keep syncing.",
		});
		el.createDiv({ cls: "dockersync-passphrase", text: passphrase });
		el.createEl("p", {
			cls: "dockersync-warning",
			text: "It is not stored on the server and nobody can recover it for you. Save it before you go on.",
		});
		const error = el.createDiv({ cls: "dockersync-error" });
		error.hide();

		let use: ButtonComponent | null = null;
		new Setting(el).addButton((button) =>
			button.setButtonText("Copy").onClick(async () => {
				await navigator.clipboard.writeText(passphrase);
				new Notice("Passphrase copied.");
			}),
		);
		new Setting(el).setName("I have saved the passphrase").addToggle((toggle) =>
			toggle.onChange((value) => {
				use?.setDisabled(!value);
			}),
		);
		new Setting(el)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => {
				use = button;
				button
					.setButtonText("Use this passphrase")
					.setCta()
					.setDisabled(true)
					.onClick(async () => {
						const { client, device, settings } = this.plugin;
						const key = device.vaultKey;
						if (!client || !key) return;
						button.setDisabled(true).setButtonText("Saving");
						try {
							await client.setEnvelope(settings.vaultId, await wrapKey(key, passphrase, settings.vaultId));
							new Notice("The vault has a new passphrase.");
							this.close();
						} catch (problem) {
							error.setText(problem instanceof Error ? problem.message : String(problem));
							error.show();
							button.setDisabled(false).setButtonText("Use this passphrase");
						}
					});
			});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
