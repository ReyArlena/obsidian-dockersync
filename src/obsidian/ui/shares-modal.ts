import { App, Modal, Notice, Setting } from "obsidian";

import type DockerSyncPlugin from "../../main";
import { confirm } from "./confirm";
import { dateTime } from "./history-modal";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Every shared note of the vault: where its page is, whether it is current, and a way to stop. */
export class SharesModal extends Modal {
	private stopWatching: (() => void) | null = null;

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Shared notes");
		this.modalEl.addClass("dockersync-shares-modal");
		this.stopWatching = this.plugin.shares.watch(() => this.render());
		this.render();
		void this.plugin.shares.refresh();
	}

	onClose(): void {
		this.stopWatching?.();
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl, plugin } = this;
		const shares = plugin.shares;
		contentEl.empty();
		if (!plugin.manager) {
			contentEl.createEl("p", { text: "Shared notes are available while sync is running." });
			return;
		}
		if (!shares.available) {
			contentEl.createEl("p", { text: "Sharing is not set up on this server. Whoever runs it can switch it on." });
			return;
		}
		const rows = shares.rows();
		contentEl.createEl("p", {
			text:
				rows.length === 0
					? "No notes are shared. To share one, use \u201cShare as web page\u201d in its menu."
					: "Anyone with the link can read these notes. Their pages are stored on the server without encryption.",
		});
		const list = contentEl.createDiv({ cls: "dockersync-deleted" });
		for (const row of rows) {
			const name = row.path ?? "A note that is not on this device";
			const when = row.info.version === 0 ? "" : `, ${dateTime(row.info.updated_at)}`;
			const setting = new Setting(list).setName(name).setDesc(`${row.state.charAt(0).toUpperCase()}${row.state.slice(1)}${when}`);
			setting.addExtraButton((button) =>
				button
					.setIcon("copy")
					.setTooltip("Copy link")
					.onClick(() => void shares.copyLink(row.info.url)),
			);
			setting.addExtraButton((button) =>
				button
					.setIcon("external-link")
					.setTooltip("Open page")
					.onClick(() => window.open(row.info.url)),
			);
			if (row.path !== null && row.state !== "published") {
				const path = row.path;
				setting.addButton((button) =>
					button.setButtonText("Publish now").onClick(async () => {
						const file = this.app.vault.getFileByPath(path);
						if (!file) return;
						button.setDisabled(true);
						try {
							await shares.publish(file);
						} catch (error) {
							new Notice(`Could not publish: ${describe(error)}`);
						}
						this.render();
					}),
				);
			}
			setting.addButton((button) =>
				button.setButtonText("Stop sharing").onClick(async () => {
					const sure = await confirm(this.app, {
						title: "Stop sharing?",
						text: `The page of ${name} is taken down and its link stops working. The note itself is not changed.`,
						yes: "Stop sharing",
						warning: true,
					});
					if (!sure) return;
					try {
						await shares.unshareById(row.info.file);
						const file = row.path === null ? null : this.app.vault.getFileByPath(row.path);
						if (file) shares.queueProperty(file, 0);
					} catch (error) {
						new Notice(`Could not stop sharing: ${describe(error)}`);
					}
				}),
			);
		}
	}
}
