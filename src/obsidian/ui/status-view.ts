import { setIcon, setTooltip } from "obsidian";

import type DockerSyncPlugin from "../../main";
import { summarise } from "./text";

/** The status bar item (desktop) and the ribbon icon (desktop and phones). */
export class StatusView {
	private readonly bar: HTMLElement;
	private readonly barIcon: HTMLElement;
	private readonly barText: HTMLElement;
	private readonly ribbon: HTMLElement;
	private shown = "";

	constructor(private readonly plugin: DockerSyncPlugin) {
		// Phones have no status bar. Obsidian still hands out an element there.
		this.bar = plugin.addStatusBarItem();
		this.bar.addClass("dockersync-status", "mod-clickable");
		this.barIcon = this.bar.createSpan({ cls: "dockersync-status-icon" });
		this.barText = this.bar.createSpan({ cls: "dockersync-status-text" });
		plugin.registerDomEvent(this.bar, "click", () => plugin.openStatus());

		this.ribbon = plugin.addRibbonIcon("cloud", "Sync status", () => plugin.openStatus());
		this.ribbon.addClass("dockersync-ribbon");
		this.render();
	}

	render(): void {
		const summary = summarise(this.plugin);
		const key = `${summary.icon}|${summary.short}|${summary.attention}`;
		// The tooltip carries a time, so it is set even when nothing else changed.
		setTooltip(this.bar, summary.long, { placement: "top" });
		setTooltip(this.ribbon, summary.long, { placement: "right" });
		if (key === this.shown) return;
		this.shown = key;

		setIcon(this.barIcon, summary.icon);
		this.barText.setText(summary.short);
		setIcon(this.ribbon, summary.icon);
		for (const el of [this.bar, this.ribbon]) {
			el.toggleClass("dockersync-attention", summary.attention);
			el.toggleClass("dockersync-busy", summary.icon === "refresh-cw");
		}
	}
}
