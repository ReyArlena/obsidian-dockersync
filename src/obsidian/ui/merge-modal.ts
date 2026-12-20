import { App, Modal, Notice, Platform, Setting, setIcon, setTooltip } from "obsidian";

import { forEditing, forSaving, usesCrlf } from "../../app/merge-text";
import { confirm } from "./confirm";
import { asText } from "./diff-view";
import { MergeEditor, mergeEditor } from "./merge-editor";
import { count } from "./text";

/** Two versions of a file to put one from, and what is done with the result. */
export interface MergeSource {
	title: string;
	/** Whether the result has to be valid JSON, as a settings file must be. */
	json: boolean;
	/** This device's version and the server's. Null for one that is gone. */
	load(): Promise<{ mine: Uint8Array | null; theirs: Uint8Array | null }>;
	/** Keeps the merged text as the file's content and sends it to the server. */
	save(text: string): Promise<void>;
}

/** The narrowest dialog that shows the two versions next to each other, in pixels. */
const WIDE = 720;

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Puts one version together from two. The server's version is on the left and
 * cannot be changed. This device's is on the right: lines of the server's can
 * be taken into it, it can be typed in, and it is what gets saved.
 */
export class MergeModal extends Modal {
	private editor: MergeEditor | null = null;
	/** This device's text as the editor got it. */
	private before = "";
	private crlf = false;
	private counter: HTMLElement | null = null;
	private problem: HTMLElement | null = null;
	private wide = true;
	private saving = false;
	/** The result is saved, or the person said that it may be lost. */
	private settled = false;

	constructor(
		app: App,
		private readonly source: MergeSource,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.source.title);
		this.modalEl.addClass("dockersync-merge-modal");
		void this.load();
	}

	onClose(): void {
		this.editor?.destroy();
		this.editor = null;
		this.contentEl.empty();
	}

	/** Closing with choices or typing that were not saved asks first. */
	close(): void {
		if (this.settled || !this.editor || this.editor.text() === this.before) {
			super.close();
			return;
		}
		void confirm(this.app, {
			title: "Leave without saving?",
			text: "What you took from the server and typed here is lost. The two versions stay as they are.",
			yes: "Leave",
			warning: true,
		}).then((leave) => {
			if (!leave) return;
			this.settled = true;
			super.close();
		});
	}

	private async load(): Promise<void> {
		const { contentEl } = this;
		contentEl.setText("Loading both versions.");
		const stop = (text: string): void => {
			contentEl.empty();
			contentEl.createEl("p", { text });
			new Setting(contentEl).addButton((button) => button.setButtonText("Close").onClick(() => this.close()));
		};
		let sides: { mine: Uint8Array | null; theirs: Uint8Array | null };
		try {
			sides = await this.source.load();
		} catch (error) {
			stop(`The two versions could not be loaded: ${describe(error)}`);
			return;
		}
		if (!sides.mine || !sides.theirs) {
			stop("One of the two versions is gone, so there is nothing to merge. Choose one of them instead.");
			return;
		}
		const mine = asText(sides.mine);
		const theirs = asText(sides.theirs);
		if (mine === null || theirs === null) {
			stop("These files are not text, so they cannot be merged here. Choose one of them instead.");
			return;
		}
		this.crlf = usesCrlf(mine);
		this.before = forEditing(mine);
		const server = forEditing(theirs);
		if (this.before === server) {
			stop("The two versions are the same.");
			return;
		}
		this.draw(server, this.before);
	}

	private draw(server: string, mine: string): void {
		const { contentEl } = this;
		contentEl.empty();
		this.wide = !Platform.isPhone && contentEl.clientWidth >= WIDE;
		contentEl.createEl("p", {
			cls: "dockersync-merge-intro",
			text: this.wide
				? "The server's version is on the left. Yours is on the right and is what gets saved. The arrows on a difference take the server's lines, and you can type on the right."
				: "Lines in red are the server's, lines in green are yours. Choose on each difference, or type. What is not red gets saved.",
		});

		const bar = contentEl.createDiv({ cls: "dockersync-merge-bar" });
		this.counter = bar.createSpan({ cls: "dockersync-merge-count" });
		const step = (icon: string, text: string, to: "next" | "previous"): void => {
			const button = bar.createEl("button", { cls: "clickable-icon" });
			setIcon(button, icon);
			setTooltip(button, text);
			button.setAttribute("aria-label", text);
			button.addEventListener("click", () => this.editor?.go(to));
		};
		step("arrow-up", "Previous difference", "previous");
		step("arrow-down", "Next difference", "next");
		const all = bar.createEl("button", { cls: "dockersync-merge-all", text: "Take everything from the server" });
		all.addEventListener("click", () => this.editor?.takeAll());

		if (this.wide) {
			const heads = contentEl.createDiv({ cls: "dockersync-merge-heads" });
			heads.createDiv({ text: "Server" });
			heads.createDiv({ text: "This device: what gets saved" });
		}
		const host = contentEl.createDiv({ cls: "dockersync-merge-tool" });
		host.toggleClass("is-wide", this.wide);
		this.editor = mergeEditor({ parent: host, server, mine, wide: this.wide, changed: () => this.changed() });
		this.problem = contentEl.createDiv({ cls: "dockersync-error" });
		this.problem.hide();
		this.changed();

		new Setting(contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText("Save and send to the server")
					.setCta()
					.onClick(() => void this.save()),
			);
	}

	private changed(): void {
		this.problem?.hide();
		if (!this.editor || !this.counter) return;
		const left = this.editor.differences();
		if (left === 0) this.counter.setText(this.wide ? "Your version is the same as the server's now." : "No differences left.");
		else if (this.wide) this.counter.setText(`${count(left, "difference", "differences")} from the server's version`);
		else this.counter.setText(`${count(left, "difference", "differences")} left`);
	}

	private fail(text: string): void {
		this.problem?.setText(text);
		this.problem?.show();
	}

	private async save(): Promise<void> {
		if (this.saving || !this.editor) return;
		const text = forSaving(this.editor.text(), this.crlf);
		if (this.source.json) {
			try {
				JSON.parse(text);
			} catch (error) {
				this.fail(`The result is not valid JSON, which a settings file has to be: ${describe(error)}`);
				return;
			}
		}
		this.saving = true;
		try {
			await this.source.save(text);
			this.settled = true;
			new Notice("The merged version is saved and sent to the server.");
			this.close();
		} catch (error) {
			this.fail(`The merged version could not be saved: ${describe(error)}`);
		} finally {
			this.saving = false;
		}
	}
}
