import { App, Modal, setIcon, Setting } from "obsidian";

import type DockerSyncPlugin from "../../main";
import { LiveState } from "../../transport/live";
import { LogModal } from "./log-modal";
import { ago, bytes, count, summarise } from "./text";

const LIVE_TEXT: Record<LiveState, string> = {
	off: "Off",
	connecting: "Connecting",
	connected: "Connected, changes arrive at once",
	waiting: "Lost, trying again",
};

/** Everything about the state of sync on one page. */
export class StatusModal extends Modal {
	private stop: (() => void) | null = null;
	private tick: number | null = null;

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Sync status");
		this.modalEl.addClass("dockersync-status-modal");
		this.render();
		this.plugin.refreshAccount();
		this.stop = this.plugin.watchStatus(() => this.render());
		// Keeps "2 minutes ago" true while the page is open.
		this.tick = window.setInterval(() => this.render(), 15_000);
	}

	onClose(): void {
		this.stop?.();
		this.stop = null;
		if (this.tick !== null) window.clearInterval(this.tick);
		this.tick = null;
		this.contentEl.empty();
	}

	private render(): void {
		const { plugin, contentEl } = this;
		contentEl.empty();
		const summary = summarise(plugin);
		const status = plugin.status;

		const head = contentEl.createDiv({ cls: "dockersync-summary" });
		head.toggleClass("dockersync-attention", summary.attention);
		setIcon(head.createSpan({ cls: "dockersync-summary-icon" }), summary.icon);
		head.createSpan({ text: summary.long });

		const table = contentEl.createDiv({ cls: "dockersync-facts" });
		const row = (name: string, value: string): void => {
			table.createDiv({ cls: "dockersync-fact-name", text: name });
			table.createDiv({ cls: "dockersync-fact-value", text: value });
		};
		row("Server", plugin.settings.serverUrl || "Not set");
		row("Vault", plugin.settings.vaultLabel || "Not set");
		row("This device", plugin.device.deviceName);
		if (status) {
			const reachable = status.state === "offline" ? "Not reachable" : status.state === "signed-out" ? "Signed out" : "Connected";
			row("Server connection", status.lastSync === null && status.state !== "idle" ? summary.short : reachable);
			row("Live connection", plugin.settings.liveUpdates ? LIVE_TEXT[status.live] : "Switched off");
			row("Last sync", ago(status.lastSync));
			row("Waiting to upload", count(status.waiting, "file", "files"));
			row("Synced files", String(plugin.manager?.engine.fileCount ?? 0));
			if (status.heldDeletes > 0) row("Deletions waiting", String(status.heldDeletes));
			if (plugin.account) {
				const quota = plugin.account.quota_bytes;
				row("Storage used", quota ? `${bytes(plugin.account.used_bytes)} of ${bytes(quota)}` : bytes(plugin.account.used_bytes));
			}
			if (status.lastError) row("Last problem", status.lastError);
		}

		this.renderConflicts();

		const buttons = new Setting(contentEl);
		if (plugin.manager) {
			buttons.addButton((button) =>
				button
					.setButtonText("Sync now")
					.setCta()
					.setDisabled(plugin.settings.paused || status?.state === "syncing")
					.onClick(() => void plugin.syncNow()),
			);
			buttons.addButton((button) =>
				button.setButtonText(plugin.settings.paused ? "Resume" : "Pause").onClick(() => void plugin.setPaused(!plugin.settings.paused)),
			);
		} else {
			buttons.addButton((button) =>
				button
					.setButtonText(plugin.configured ? "Start" : "Set up")
					.setCta()
					.onClick(() => {
						this.close();
						void plugin.syncNow();
					}),
			);
		}
		buttons.addButton((button) => button.setButtonText("Log").onClick(() => plugin.show(new LogModal(this.app, plugin.log))));
		buttons.addButton((button) =>
			button.setButtonText("Settings").onClick(() => {
				this.close();
				plugin.openSettings();
			}),
		);
	}

	private renderConflicts(): void {
		const manager = this.plugin.manager;
		const conflicts = manager?.engine.conflicts ?? [];
		if (!manager || conflicts.length === 0) return;

		new Setting(this.contentEl)
			.setName("Conflicts")
			.setDesc("These notes were changed on two devices in the same place. Both versions were kept. Compare them, keep what you need and delete the copy.")
			.setHeading();
		for (const conflict of conflicts) {
			new Setting(this.contentEl)
				.setName(conflict.path)
				.setDesc(`This device's version: ${conflict.copy}`)
				.addButton((button) =>
					button.setButtonText("Open both").onClick(() => {
						this.close();
						void this.app.workspace.openLinkText(conflict.path, "", false);
						void this.app.workspace.openLinkText(conflict.copy, "", "split");
					}),
				)
				.addButton((button) =>
					button.setButtonText("Done").onClick(async () => {
						await manager.engine.dismissConflict(conflict.copy);
						this.plugin.manager?.wake();
						this.render();
					}),
				);
		}
	}
}
