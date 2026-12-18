import { App, Modal, Notice, Setting } from "obsidian";

import { assemble, MergeBlock, mergeBlocks, MergeChoice } from "../../core/diff";
import { asText } from "./diff-view";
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

const CHOICES: [MergeChoice, string][] = [
	["mine", "This device's"],
	["theirs", "The server's"],
	["both", "Both"],
];
/** How many unchanged lines are shown around a difference. */
const CONTEXT = 3;

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Puts one version together from two: for each place where they differ,
 * this device's lines, the server's or both. The result can be edited by
 * hand before it is saved.
 */
export class MergeModal extends Modal {
	private blocks: MergeBlock[] = [];
	private choices: MergeChoice[] = [];
	private ending = false;
	private result: HTMLTextAreaElement | null = null;
	private problem: HTMLElement | null = null;
	private saving = false;

	constructor(
		app: App,
		private readonly source: MergeSource,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.source.title);
		this.modalEl.addClass("dockersync-history-modal");
		void this.load();
	}

	onClose(): void {
		this.contentEl.empty();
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
		this.blocks = mergeBlocks(mine, theirs);
		this.choices = this.blocks.filter((block) => block.kind === "differs").map(() => "theirs");
		this.ending = mine.endsWith("\n") || theirs.endsWith("\n");
		if (this.choices.length === 0) {
			stop("The two versions are the same.");
			return;
		}
		this.draw();
	}

	private draw(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("p", {
			text: `The two versions differ in ${count(this.choices.length, "place", "places")}. Choose for each whose lines are kept. The result below can be edited before it is saved.`,
		});

		const list = contentEl.createDiv({ cls: "dockersync-merge" });
		let index = 0;
		this.blocks.forEach((block, position) => {
			if (block.kind === "same") this.drawSame(list, block.lines, position === 0, position === this.blocks.length - 1);
			else this.drawDifference(list, block, index++);
		});

		contentEl.createDiv({ cls: "dockersync-merge-label", text: "Result" });
		const result = contentEl.createEl("textarea", { cls: "dockersync-merge-result" });
		result.rows = 10;
		result.spellcheck = false;
		result.value = assemble(this.blocks, this.choices, this.ending);
		this.result = result;
		contentEl.createDiv({ cls: "dockersync-diff-note", text: "Choosing again above replaces what was typed here." });
		this.problem = contentEl.createDiv({ cls: "dockersync-error" });
		this.problem.hide();

		new Setting(contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) =>
				button
					.setButtonText("Save and send to the server")
					.setCta()
					.onClick(() => void this.save()),
			);
	}

	/** Lines both versions have: a few next to each difference, the rest counted. */
	private drawSame(list: HTMLElement, lines: string[], first: boolean, last: boolean): void {
		const box = list.createDiv({ cls: "dockersync-diff" });
		const line = (text: string): void => {
			box.createDiv({ cls: "dockersync-diff-line" }).createSpan({ cls: "dockersync-diff-text", text: text === "" ? " " : text });
		};
		const head = first ? 0 : CONTEXT;
		const tail = last ? 0 : CONTEXT;
		if (lines.length <= head + tail + 1) {
			lines.forEach(line);
			return;
		}
		lines.slice(0, head).forEach(line);
		const skipped = lines.length - head - tail;
		box.createDiv({ cls: "dockersync-diff-skip", text: count(skipped, "unchanged line", "unchanged lines") });
		lines.slice(lines.length - tail).forEach(line);
	}

	private drawDifference(list: HTMLElement, block: Extract<MergeBlock, { kind: "differs" }>, index: number): void {
		const el = list.createDiv({ cls: "dockersync-merge-block" });
		const head = el.createDiv({ cls: "dockersync-merge-head" });
		head.createSpan({ text: `Difference ${index + 1} of ${this.choices.length}` });
		const buttons = new Map<MergeChoice, HTMLElement>();
		const group = head.createDiv({ cls: "dockersync-merge-choices" });
		const sides = el.createDiv({ cls: "dockersync-merge-sides" });
		const panes = new Map<Exclude<MergeChoice, "both">, HTMLElement>();

		const show = (): void => {
			const choice = this.choices[index];
			for (const [key, button] of buttons) button.toggleClass("mod-cta", key === choice);
			for (const [key, pane] of panes) pane.toggleClass("is-chosen", choice === key || choice === "both");
		};
		const choose = (choice: MergeChoice): void => {
			this.choices[index] = choice;
			show();
			if (this.result) this.result.value = assemble(this.blocks, this.choices, this.ending);
			this.problem?.hide();
		};
		for (const [choice, label] of CHOICES) {
			const button = group.createEl("button", { text: label });
			button.addEventListener("click", () => choose(choice));
			buttons.set(choice, button);
		}
		const pane = (side: "mine" | "theirs", label: string, lines: string[]): void => {
			const box = sides.createDiv({ cls: "dockersync-merge-side" });
			box.createDiv({ cls: "dockersync-merge-label", text: label });
			if (lines.length === 0) box.createDiv({ cls: "dockersync-diff-skip", text: "No lines here" });
			else box.createEl("pre", { cls: "dockersync-merge-lines", text: lines.join("\n") });
			box.addEventListener("click", () => choose(side));
			panes.set(side, box);
		};
		pane("mine", "This device", block.mine);
		pane("theirs", "Server", block.theirs);
		show();
	}

	private fail(text: string): void {
		this.problem?.setText(text);
		this.problem?.show();
	}

	private async save(): Promise<void> {
		if (this.saving || !this.result) return;
		const text = this.result.value;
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
			new Notice("The merged version is saved and sent to the server.");
			this.close();
		} catch (error) {
			this.fail(`The merged version could not be saved: ${describe(error)}`);
		} finally {
			this.saving = false;
		}
	}
}
