// The editor of the merge tool, on CodeMirror's merge view. Obsidian's own
// editor is CodeMirror, so this one behaves like it: undo, selection, touch.
// The merge view finds the differences, colours them, lines the two sides up,
// folds what is the same, and has the button that takes the server's lines.

import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, MergeView, unifiedMergeView } from "@codemirror/merge";
import { EditorState, Extension } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { setIcon, setTooltip } from "obsidian";

export interface MergeEditor {
	/** This device's text as it is now, with what was taken and typed. */
	text(): string;
	/** How many places differ from the server's text. */
	differences(): number;
	/** Makes this device's text the server's. */
	takeAll(): void;
	/** Moves to the next or the previous difference. */
	go(to: "next" | "previous"): void;
	destroy(): void;
}

export interface MergeEditorOptions {
	parent: HTMLElement;
	server: string;
	mine: string;
	/** Whether there is room for the two versions next to each other. */
	wide: boolean;
	/** Called when the text or the differences changed. */
	changed(): void;
}

/** How much of the text around a difference stays in view, and how much has to be the same to fold it away. */
const FOLD = { margin: 3, minSize: 6 };
const TAKE = "Use the server's lines here";

function editing(changed: () => void): Extension {
	return [
		history(),
		keymap.of([...defaultKeymap, ...historyKeymap]),
		EditorView.updateListener.of((update) => {
			if (update.docChanged || update.transactions.some((transaction) => transaction.effects.length > 0)) changed();
		}),
	];
}

function look(parent: HTMLElement): Extension {
	const dark = parent.ownerDocument.body.classList.contains("theme-dark");
	return [EditorView.lineWrapping, EditorView.darkTheme.of(dark), EditorView.contentAttributes.of({ spellcheck: "false", autocapitalize: "off" })];
}

/** The server's version on the left, this device's on the right, and between them a button on each difference. */
function sideBySide(options: MergeEditorOptions): MergeEditor {
	const { parent } = options;
	const take = (): HTMLElement => {
		const button = createEl("button", { cls: "clickable-icon dockersync-merge-take" });
		setIcon(button, "chevrons-right");
		setTooltip(button, TAKE);
		button.setAttribute("aria-label", TAKE);
		return button;
	};
	const shared = [look(parent), lineNumbers()];
	const view = new MergeView({
		a: { doc: options.server, extensions: [shared, EditorState.readOnly.of(true), EditorView.editable.of(false)] },
		b: { doc: options.mine, extensions: [shared, editing(() => options.changed())] },
		parent,
		root: parent.ownerDocument,
		revertControls: "a-to-b",
		renderRevertControl: take,
		gutter: true,
		collapseUnchanged: FOLD,
	});
	return {
		text: () => view.b.state.doc.toString(),
		differences: () => view.chunks.length,
		takeAll: () => {
			view.b.dispatch({ changes: { from: 0, to: view.b.state.doc.length, insert: view.a.state.doc.toString() }, userEvent: "input.merge" });
		},
		go: (to) => {
			(to === "next" ? goToNextChunk : goToPreviousChunk)(view.b);
			view.b.focus();
		},
		destroy: () => view.destroy(),
	};
}

/** One column for a narrow screen: the server's lines above this device's, and two buttons on each difference. */
function oneColumn(options: MergeEditorOptions): MergeEditor {
	const { parent } = options;
	const button = (type: "accept" | "reject", action: (event: MouseEvent) => void): HTMLElement => {
		const el = createEl("button", {
			text: type === "accept" ? "Keep mine" : "Take the server's",
			cls: type === "accept" ? "dockersync-merge-keep" : "dockersync-merge-take",
		});
		el.addEventListener("mousedown", action);
		return el;
	};
	const view = new EditorView({
		doc: options.mine,
		parent,
		root: parent.ownerDocument,
		extensions: [
			look(parent),
			editing(() => options.changed()),
			unifiedMergeView({
				original: options.server,
				gutter: true,
				syntaxHighlightDeletions: false,
				mergeControls: button,
				collapseUnchanged: FOLD,
			}),
		],
	});
	return {
		text: () => view.state.doc.toString(),
		differences: () => getChunks(view.state)?.chunks.length ?? 0,
		takeAll: () => {
			view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: getOriginalDoc(view.state).toString() }, userEvent: "input.merge" });
		},
		go: (to) => {
			(to === "next" ? goToNextChunk : goToPreviousChunk)(view);
		},
		destroy: () => view.destroy(),
	};
}

export function mergeEditor(options: MergeEditorOptions): MergeEditor {
	return options.wide ? sideBySide(options) : oneColumn(options);
}
