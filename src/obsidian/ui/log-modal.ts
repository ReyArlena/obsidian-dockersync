import { App, Modal, Notice, Setting } from "obsidian";

import { SyncLog } from "../../app/log";

export class LogModal extends Modal {
	private stop: (() => void) | null = null;

	constructor(
		app: App,
		private readonly log: SyncLog,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Sync log");
		this.modalEl.addClass("dockersync-log-modal");
		const box = this.contentEl.createEl("pre", { cls: "dockersync-log" });
		const render = (): void => {
			const lines = this.log.lines();
			box.setText(lines.length > 0 ? lines.join("\n") : "Nothing has happened yet.");
			box.scrollTop = box.scrollHeight;
		};
		render();
		this.stop = this.log.watch(render);

		new Setting(this.contentEl)
			.addButton((button) =>
				button.setButtonText("Copy").onClick(async () => {
					await navigator.clipboard.writeText(this.log.lines().join("\n"));
					new Notice("Log copied.");
				}),
			)
			.addButton((button) => button.setButtonText("Clear").onClick(() => this.log.clear()));
	}

	onClose(): void {
		this.stop?.();
		this.stop = null;
		this.contentEl.empty();
	}
}
