import { App, Modal, Notice, Setting } from "obsidian";

import { stashExpiry } from "../../app/stash";
import type DockerSyncPlugin from "../../main";
import { ago } from "./text";
import { dateTime } from "./history-modal";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The settings files of this device that the server's replaced, with a way to get each back. */
export class StashModal extends Modal {
	private stopWatching: (() => void) | null = null;
	private shown = "";

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Replaced settings");
		this.modalEl.addClass("dockersync-shares-modal");
		this.stopWatching = this.plugin.watchStatus(() => {
			if (this.key() !== this.shown) this.render();
		});
		this.render();
		void this.plugin.refreshStash();
	}

	onClose(): void {
		this.stopWatching?.();
		this.contentEl.empty();
	}

	private key(): string {
		return this.plugin.stashed.map((copy) => copy.name).join("\n");
	}

	private render(): void {
		const { contentEl, plugin } = this;
		this.shown = this.key();
		contentEl.empty();
		const copies = plugin.stashed;
		if (copies.length === 0) {
			contentEl.createEl("p", { text: "Nothing is kept at the moment." });
			return;
		}
		contentEl.createEl("p", {
			text: "These are the settings this device had before the server's were taken. Restoring one puts it back in place, and what is there now is kept here instead. Where that kind of settings is synced, your other devices get the restored file too.",
		});
		contentEl.createEl("p", { text: `They are files in ${plugin.stashDir}. Each is removed a week after it was put there.`, cls: "setting-item-description" });
		const list = contentEl.createDiv({ cls: "dockersync-deleted" });
		for (const copy of copies) {
			const row = new Setting(list).setName(plugin.settingsFileName(copy.path)).setDesc(`Replaced ${ago(copy.time)}, kept until ${dateTime(stashExpiry(copy.time))}`);
			row.addButton((button) =>
				button.setButtonText("Restore").onClick(async () => {
					button.setDisabled(true).setButtonText("Restoring");
					try {
						await plugin.restoreStashed(copy);
					} catch (error) {
						new Notice(`Could not restore ${plugin.settingsFileName(copy.path)}: ${describe(error)}`);
						button.setDisabled(false).setButtonText("Restore");
					}
				}),
			);
		}
	}
}
