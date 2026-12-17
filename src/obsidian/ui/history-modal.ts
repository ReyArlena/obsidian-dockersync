import { App, Modal, Notice, Setting, TFile } from "obsidian";

import { listVersions, readVersion, Version } from "../../app/history";
import { Bytes } from "../../crypto/bytes";
import type DockerSyncPlugin from "../../main";
import { asText, renderDiff, renderText } from "./diff-view";
import { bytes } from "./text";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function dateTime(time: number): string {
	return new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** The versions of one file that the server still has, with what changed since and a way back. */
export class HistoryModal extends Modal {
	private versions: Version[] = [];
	private selected = 0;
	private mode: "changes" | "content" = "changes";
	private cache = new Map<number, Bytes>();
	private listEl!: HTMLElement;
	private detailEl!: HTMLElement;
	/** Counts selections, so a slow download does not overwrite a later choice. */
	private shown = 0;

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
		private readonly file: TFile,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(`History of ${this.file.basename}`);
		this.modalEl.addClass("dockersync-history-modal");
		const layout = this.contentEl.createDiv({ cls: "dockersync-history" });
		this.listEl = layout.createDiv({ cls: "dockersync-versions" });
		this.detailEl = layout.createDiv({ cls: "dockersync-version-detail" });
		void this.load();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async load(): Promise<void> {
		const { plugin } = this;
		const manager = plugin.manager;
		const entry = manager?.engine.entryAt(this.file.path);
		if (!manager || !plugin.client || !plugin.keys) {
			this.detailEl.setText("History is available while sync is running.");
			return;
		}
		if (!entry) {
			this.detailEl.setText("This file has not been synced yet, so it has no history.");
			return;
		}
		this.detailEl.setText("Loading.");
		try {
			await plugin.loadDeviceNames();
			this.versions = await listVersions(plugin.client.vault(plugin.settings.vaultId), plugin.keys, entry.id);
		} catch (error) {
			this.detailEl.setText(`The history could not be loaded: ${describe(error)}`);
			return;
		}
		this.renderList();
		await this.show(0);
	}

	private renderList(): void {
		this.listEl.empty();
		this.versions.forEach((version, index) => {
			const row = this.listEl.createDiv({ cls: "dockersync-version" });
			row.toggleClass("is-selected", index === this.selected);
			row.createDiv({ cls: "dockersync-version-time", text: dateTime(version.record.time) });
			const what = version.record.deleted ? "Deleted" : index === 0 ? "Latest" : bytes(version.meta?.size ?? 0);
			row.createDiv({ cls: "dockersync-version-meta", text: `${what} · ${this.plugin.deviceName(version.record.device)}` });
			row.addEventListener("click", () => void this.show(index));
		});
	}

	private async content(index: number): Promise<Bytes> {
		const cached = this.cache.get(index);
		if (cached) return cached;
		const { plugin } = this;
		const version = this.versions[index];
		if (!version || !plugin.client || !plugin.keys) throw new Error("Sync is not running.");
		const data = await readVersion(plugin.client.vault(plugin.settings.vaultId), plugin.keys, version.record);
		this.cache.set(index, data);
		return data;
	}

	private async show(index: number): Promise<void> {
		const turn = ++this.shown;
		this.selected = index;
		this.renderList();
		const version = this.versions[index];
		const el = this.detailEl;
		el.empty();
		if (!version) {
			el.setText("The server has no versions of this file.");
			return;
		}
		if (version.record.deleted) {
			el.setText("The file was deleted here. Choose an earlier version to bring its content back.");
			return;
		}
		el.setText("Loading.");

		let data: Bytes;
		let current: Bytes;
		try {
			data = await this.content(index);
			current = await this.plugin.fs.read(this.file.path);
		} catch (error) {
			if (turn === this.shown) el.setText(`This version could not be loaded: ${describe(error)}`);
			return;
		}
		if (turn !== this.shown) return;
		el.empty();

		const text = asText(data);
		const now = asText(current);
		const same = data.length === current.length && data.every((byte, i) => byte === current[i]);
		const bar = new Setting(el).setName(dateTime(version.record.time)).setDesc(
			same ? "This is what the file contains now." : `From ${this.plugin.deviceName(version.record.device)}, ${bytes(data.length)}.`,
		);
		const body = el.createDiv({ cls: "dockersync-version-body" });
		const draw = (): void => {
			if (text === null || now === null) {
				body.setText("This file is not text, so it cannot be shown here. It can still be restored.");
			} else if (this.mode === "changes") {
				body.empty();
				body.createDiv({ cls: "dockersync-diff-note", text: "From this version to the file as it is now:" });
				renderDiff(body.createDiv(), text, now);
			} else {
				renderText(body, text);
			}
		};
		if (text !== null && now !== null) {
			bar.addButton((button) =>
				button.setButtonText(this.mode === "changes" ? "Show content" : "Show changes").onClick(() => {
					this.mode = this.mode === "changes" ? "content" : "changes";
					button.setButtonText(this.mode === "changes" ? "Show content" : "Show changes");
					draw();
				}),
			);
		}
		bar.addButton((button) =>
			button
				.setButtonText("Restore this version")
				.setCta()
				.setDisabled(same)
				.onClick(async () => {
					button.setDisabled(true);
					try {
						await this.plugin.replaceContent(this.file.path, data);
						new Notice(`${this.file.basename} is back to the version of ${dateTime(version.record.time)}.`);
						this.close();
					} catch (error) {
						new Notice(`Could not restore: ${describe(error)}`);
						button.setDisabled(false);
					}
				}),
		);
		draw();
	}
}
