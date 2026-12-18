import { App, Modal, Setting } from "obsidian";

/** Whose version of the files that differ is used. */
export type Side = "server" | "mine";

interface Question {
	title: string;
	/** What is being decided, above the list. */
	text: string;
	/** What differs between this device and the server. */
	items: string[];
}

const SHOWN = 12;

class ChooseSideModal extends Modal {
	private answer: Side | null = null;

	constructor(
		app: App,
		private readonly question: Question,
		private readonly done: (answer: Side | null) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl, question } = this;
		this.setTitle(question.title);
		contentEl.createEl("p", { text: question.text });
		const list = contentEl.createEl("ul");
		for (const item of question.items.slice(0, SHOWN)) list.createEl("li", { text: item });
		if (question.items.length > SHOWN) list.createEl("li", { text: `and ${question.items.length - SHOWN} more` });
		contentEl.createEl("p", {
			text: "Take the server's: they replace this device's. This device's are kept for a week and can be restored here in the settings.",
		});
		contentEl.createEl("p", {
			text: "Keep this device's: they are sent to the server and replace what your other devices have.",
		});
		const choose = (side: Side): void => {
			this.answer = side;
			this.close();
		};
		new Setting(contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => button.setButtonText("Keep this device's").onClick(() => choose("mine")))
			.addButton((button) =>
				button
					.setButtonText("Take the server's")
					.setCta()
					.onClick(() => choose("server")),
			);
	}

	onClose(): void {
		this.contentEl.empty();
		this.done(this.answer);
	}
}

/** Asks whose version to use where this device and the server differ. Closing the dialog is null: nothing is to change. */
export function chooseSide(app: App, question: Question): Promise<Side | null> {
	return new Promise((resolve) => new ChooseSideModal(app, question, resolve).open());
}
