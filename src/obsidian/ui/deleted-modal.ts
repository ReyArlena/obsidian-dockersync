import { App, Modal, Notice, Setting } from "obsidian";

import { lastContent, listDeleted, Version } from "../../app/history";
import type DockerSyncPlugin from "../../main";
import { dateTime } from "./history-modal";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Files that were deleted and that the server still keeps, with a way to get them back. */
export class DeletedModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Deleted files");
		this.modalEl.addClass("dockersync-deleted-modal");
		void this.load();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async load(): Promise<void> {
		const { plugin, contentEl } = this;
		contentEl.empty();
		const client = plugin.client;
		const keys = plugin.keys;
		if (!plugin.manager || !client || !keys) {
			contentEl.createEl("p", { text: "Deleted files are available while sync is running." });
			return;
		}
		const loading = contentEl.createEl("p", { text: "Loading." });
		let deleted: Version[];
		let days = 30;
		try {
			await plugin.loadDeviceNames();
			deleted = await listDeleted(client.vault(plugin.settings.vaultId), keys);
			days = plugin.vaultInfo?.history_days ?? days;
		} catch (error) {
			loading.setText(`The deleted files could not be loaded: ${describe(error)}`);
			return;
		}
		loading.remove();

		contentEl.createEl("p", {
			text:
				deleted.length === 0
					? `Nothing was deleted in the last ${days} days.`
					: `Deleted files are kept for ${days} days. Restoring one brings it back on all your devices.`,
		});
		const list = contentEl.createDiv({ cls: "dockersync-deleted" });
		for (const version of deleted) {
			const path = version.meta?.path;
			if (!path) continue;
			const row = new Setting(list)
				.setName(path)
				.setDesc(`Deleted ${dateTime(version.record.time)} on ${plugin.deviceName(version.record.device)}`);
			row.addButton((button) =>
				button.setButtonText("Restore").onClick(async () => {
					button.setDisabled(true).setButtonText("Restoring");
					try {
						const remote = client.vault(plugin.settings.vaultId);
						const last = await lastContent(remote, keys, version.record.id);
						if (!last) throw new Error("The server no longer has the content of this file.");
						const manager = plugin.manager;
						if (!manager) throw new Error("Sync is not running.");
						const restored = await manager.engine.revive(version.record, path, last.data);
						manager.noteChange(restored);
						new Notice(restored === path ? `${path} is back.` : `${path} is back as ${restored}.`);
						row.settingEl.remove();
					} catch (error) {
						new Notice(`Could not restore ${path}: ${describe(error)}`);
						button.setDisabled(false).setButtonText("Restore");
					}
				}),
			);
		}
	}
}
