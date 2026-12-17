import { App, Modal, Setting } from "obsidian";

interface Question {
	title: string;
	text: string;
	/** Label of the button that goes ahead. */
	yes: string;
	/** Whether going ahead loses something. */
	warning?: boolean;
}

class ConfirmModal extends Modal {
	private answer = false;

	constructor(
		app: App,
		private readonly question: Question,
		private readonly done: (answer: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.question.title);
		this.contentEl.createEl("p", { text: this.question.text });
		new Setting(this.contentEl)
			.addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((button) => {
				if (this.question.warning) button.setDestructive();
				else button.setCta();
				button.setButtonText(this.question.yes).onClick(() => {
					this.answer = true;
					this.close();
				});
			});
	}

	onClose(): void {
		this.contentEl.empty();
		this.done(this.answer);
	}
}

/** Asks a yes or no question. Closing the dialog counts as no. */
export function confirm(app: App, question: Question): Promise<boolean> {
	return new Promise((resolve) => new ConfirmModal(app, question, resolve).open());
}
