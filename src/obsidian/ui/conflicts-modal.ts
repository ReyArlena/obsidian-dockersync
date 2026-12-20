import { App, Modal, Notice, Setting } from "obsidian";

import { ConflictNote, HeldFile } from "../../core/types";
import { utf8 } from "../../crypto/bytes";
import type DockerSyncPlugin from "../../main";
import type { Side } from "../../main";
import { confirm } from "./confirm";
import { MergeModal } from "./merge-modal";

const WHY: Record<HeldFile["why"], string> = {
	first: "Differs between this device and the server.",
	both: "Changed on this device and on another one.",
	unloaded: "Changed on this device before the version from the server was loaded.",
};

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Every file that differs between this device and the server in a way sync
 * does not settle by itself, with a choice for each: this device's version,
 * the server's, or a merge of the two.
 */
export class ConflictsModal extends Modal {
	private stop: (() => void) | null = null;
	private busy = false;
	private shown = "";

	constructor(
		app: App,
		private readonly plugin: DockerSyncPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle("Conflicts");
		this.modalEl.addClass("dockersync-conflicts-modal");
		this.render();
		this.stop = this.plugin.watchStatus(() => this.render());
	}

	onClose(): void {
		this.stop?.();
		this.stop = null;
		this.contentEl.empty();
	}

	private render(): void {
		const { plugin, contentEl } = this;
		const engine = plugin.manager?.engine;
		const held = engine?.heldFiles ?? [];
		const notes = engine?.conflicts ?? [];
		// The status changes all the time while syncing. The page is only drawn again for what it shows.
		const key = JSON.stringify([engine !== undefined, held, notes, this.busy]);
		if (key === this.shown) return;
		this.shown = key;
		contentEl.empty();

		if (!engine) {
			contentEl.createEl("p", { text: "Conflicts are shown while sync is running." });
			return;
		}
		const total = held.length + notes.length;
		if (total === 0) {
			contentEl.createEl("p", {
				text: "Nothing needs a decision. A file that differs between this device and the server in a way sync cannot settle by itself is listed here.",
			});
			return;
		}
		contentEl.createEl("p", {
			text: "These files differ between this device and the server. For each, choose which version is kept, or merge the two.",
		});

		if (total > 1) {
			new Setting(contentEl)
				.setName(`All ${total}`)
				.addButton((button) =>
					button
						.setButtonText("Use this device's for all")
						.setDisabled(this.busy)
						.onClick(() => void this.decideAll("mine", held, notes)),
				)
				.addButton((button) =>
					button
						.setButtonText("Use the server's for all")
						.setDisabled(this.busy)
						.onClick(() => void this.decideAll("theirs", held, notes)),
				);
		}
		for (const file of held) this.heldRow(file);
		for (const note of notes) this.noteRow(note);

		contentEl.createEl("p", {
			cls: "dockersync-diff-note",
			text: `A version that is replaced on this device is kept for a week in ${plugin.stashDir}. The second file of a note goes to the trash once you have chosen.`,
		});
	}

	/** Runs one decision, with nothing else clickable meanwhile. */
	private async act(work: () => Promise<void>, done: string): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		this.render();
		try {
			await work();
			new Notice(done);
		} catch (error) {
			new Notice(`That did not work: ${describe(error)}`, 10_000);
		} finally {
			this.busy = false;
			this.render();
		}
	}

	/** The three ways to decide, the same for every kind of conflict. */
	private choices(setting: Setting, merge: () => void, decide: (side: Side) => void): void {
		setting
			.addButton((button) => button.setButtonText("Merge").setTooltip("Put a version together from both").setDisabled(this.busy).onClick(merge))
			.addButton((button) =>
				button
					.setButtonText("Use this device's")
					.setTooltip("Sent to the server and from there to your other devices")
					.setDisabled(this.busy)
					.onClick(() => decide("mine")),
			)
			.addButton((button) =>
				button
					.setButtonText("Use the server's")
					.setTooltip("Replaces this device's version")
					.setDisabled(this.busy)
					.onClick(() => decide("theirs")),
			);
	}

	private heldRow(file: HeldFile): void {
		const { plugin } = this;
		const name = plugin.settingsFileName(file.path);
		const reload = plugin.unloaded.needsReload(file.path) ? " Taking the server's version, or a merged one, reloads Obsidian." : "";
		const setting = new Setting(this.contentEl).setName(name).setDesc(`${WHY[file.why]}${reload}`);
		setting.settingEl.addClass("dockersync-conflict");
		this.choices(
			setting,
			() =>
				plugin.show(
					new MergeModal(this.app, {
						title: `Merge ${name}`,
						json: file.path.endsWith(".json"),
						load: async () => ({
							mine: (await plugin.fs.stat(file.path)) ? await plugin.fs.read(file.path) : null,
							theirs: (await plugin.manager?.engine.theirs(file.path)) ?? null,
						}),
						save: (text) => plugin.decideHeld([file.path], "mine", utf8(text)),
					}),
				),
			(side) =>
				void this.act(
					() => plugin.decideHeld([file.path], side),
					side === "mine" ? `This device's version of ${name} is sent to the server.` : `The server's version of ${name} was taken.`,
				),
		);
	}

	private noteRow(note: ConflictNote): void {
		const { plugin } = this;
		const setting = new Setting(this.contentEl)
			.setName(note.path)
			.setDesc(`Changed on two devices in the same place. This device's version is kept as ${note.copy}.`);
		setting.settingEl.addClass("dockersync-conflict");
		const read = async (path: string): Promise<Uint8Array | null> => ((await plugin.fs.stat(path)) ? plugin.fs.read(path) : null);
		this.choices(
			setting,
			() =>
				plugin.show(
					new MergeModal(this.app, {
						title: `Merge ${note.path}`,
						json: false,
						load: async () => ({ mine: await read(note.copy), theirs: await read(note.path) }),
						save: (text) => plugin.decideConflict(note, "mine", utf8(text)),
					}),
				),
			(side) =>
				void this.act(
					() => plugin.decideConflict(note, side),
					side === "mine" ? `This device's version of ${note.path} was kept.` : `The server's version of ${note.path} was kept.`,
				),
		);
		setting.addButton((button) =>
			button
				.setButtonText("Keep both")
				.setTooltip("Both files stay as they are")
				.setDisabled(this.busy)
				.onClick(() => void this.act(() => plugin.decideConflict(note, "both"), `Both versions of ${note.path} are kept.`)),
		);
	}

	private async decideAll(side: Side, held: readonly HeldFile[], notes: readonly ConflictNote[]): Promise<void> {
		const total = held.length + notes.length;
		const mine = side === "mine";
		const yes = await confirm(this.app, {
			title: mine ? `Use this device's version of all ${total} files?` : `Use the server's version of all ${total} files?`,
			text: mine
				? "This device's versions are sent to the server and replace what your other devices have."
				: `The server's versions replace this device's. This device's settings files are kept for a week in ${this.plugin.stashDir}, its versions of the notes go to the trash.`,
			yes: mine ? "Use this device's" : "Use the server's",
			warning: true,
		});
		if (!yes) return;
		await this.act(
			async () => {
				// Notes first: deciding settings may end with a reload.
				for (const note of notes) await this.plugin.decideConflict(note, side);
				if (held.length > 0)
					await this.plugin.decideHeld(
						held.map((file) => file.path),
						side,
					);
			},
			mine ? "This device's versions are sent to the server." : "The server's versions were taken.",
		);
	}
}
