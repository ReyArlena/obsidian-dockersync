import { App, Modal, Notice, Setting } from "obsidian";

import type DockerSyncPlugin from "../../main";
import { count } from "./text";

/** Asks before an unusually large deletion goes to the server and to the other devices. */
export class MassDeleteModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
		private readonly amount: number,
		private readonly closed: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		const files = count(this.amount, "file", "files");
		this.setTitle(`Delete ${files} everywhere?`);
		this.contentEl.createEl("p", {
			text: `${files} that were synced are gone from this device. That is unusually many, so nothing has been deleted on the server or on your other devices yet.`,
		});
		this.contentEl.createEl("p", {
			text: "If you deleted them on purpose, delete them everywhere. If not, bring them back.",
		});

		new Setting(this.contentEl)
			.addButton((button) =>
				button
					.setButtonText("Delete everywhere")
					.setDestructive()
					.onClick(() => {
						this.close();
						void this.plugin.manager?.syncNow({ allowMassDelete: true });
					}),
			)
			.addButton((button) =>
				button
					.setButtonText("Bring them back")
					.setCta()
					.onClick(() => {
						this.close();
						void this.restore();
					}),
			)
			.addButton((button) => button.setButtonText("Decide later").onClick(() => this.close()));
	}

	private async restore(): Promise<void> {
		const manager = this.plugin.manager;
		if (!manager) return;
		try {
			const restored = await manager.engine.restoreMissing();
			new Notice(`${count(restored, "file", "files")} brought back.`);
			await manager.syncNow();
		} catch (error) {
			new Notice(`Could not bring the files back: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	onClose(): void {
		this.contentEl.empty();
		this.closed();
	}
}
