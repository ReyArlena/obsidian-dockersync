import { App, Modal, Notice, Setting } from "obsidian";

import { ConflictNote } from "../../core/types";
import type DockerSyncPlugin from "../../main";
import { asText, renderDiff } from "./diff-view";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One conflict: what differs between the two versions, and which to keep. */
export class ConflictModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
		private readonly conflict: ConflictNote,
		private readonly done: () => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(`Conflict in ${this.conflict.path}`);
		this.modalEl.addClass("dockersync-history-modal");
		void this.load();
	}

	onClose(): void {
		this.contentEl.empty();
		this.done();
	}

	private async load(): Promise<void> {
		const { plugin, conflict, contentEl } = this;
		contentEl.empty();
		contentEl.createEl("p", {
			text: "This file was changed on two devices in the same place. The version from the other device is the note. The version from this device was saved as a copy next to it.",
		});

		let theirs: Uint8Array<ArrayBuffer> | null = null;
		let mine: Uint8Array<ArrayBuffer> | null = null;
		try {
			if (await plugin.fs.stat(conflict.path)) theirs = await plugin.fs.read(conflict.path);
			if (await plugin.fs.stat(conflict.copy)) mine = await plugin.fs.read(conflict.copy);
		} catch (error) {
			contentEl.createEl("p", { text: `The files could not be read: ${describe(error)}` });
		}

		const body = contentEl.createDiv({ cls: "dockersync-version-body" });
		if (!mine) {
			body.setText("The copy is gone, so there is nothing left to decide.");
		} else if (!theirs) {
			body.setText("The note is gone. The copy still has this device's version.");
		} else {
			const theirText = asText(theirs);
			const myText = asText(mine);
			if (theirText === null || myText === null) {
				body.setText("These files are not text, so they cannot be compared here. Open both to compare them.");
			} else {
				body.createDiv({ cls: "dockersync-diff-note", text: "From the other device's version to this device's version:" });
				renderDiff(body.createDiv(), theirText, myText);
			}
		}

		const finish = async (work: () => Promise<void>, message: string): Promise<void> => {
			try {
				await work();
				await plugin.manager?.engine.dismissConflict(conflict.copy);
				plugin.manager?.wake();
				new Notice(message);
				this.close();
			} catch (error) {
				new Notice(`That did not work: ${describe(error)}`);
			}
		};

		const buttons = new Setting(contentEl);
		if (mine && theirs) {
			const kept = mine;
			buttons.addButton((button) =>
				button.setButtonText("Keep this device's version").onClick(() =>
					finish(async () => {
						await plugin.replaceContent(conflict.path, kept);
						await plugin.trash(conflict.copy);
					}, `Kept this device's version of ${conflict.path}.`),
				),
			);
			buttons.addButton((button) =>
				button
					.setButtonText("Keep the other version")
					.onClick(() => finish(() => plugin.trash(conflict.copy), `Kept the other device's version of ${conflict.path}.`)),
			);
		}
		buttons.addButton((button) =>
			button.setButtonText(mine && theirs ? "Keep both" : "Done").onClick(() => finish(() => Promise.resolve(), "The conflict is closed.")),
		);
		if (mine && theirs) {
			buttons.addButton((button) =>
				button.setButtonText("Open both").onClick(() => {
					this.close();
					void this.app.workspace.openLinkText(conflict.path, "", false);
					void this.app.workspace.openLinkText(conflict.copy, "", "split");
				}),
			);
		}
	}
}
