// Turns a note into the HTML that is published: rendered by Obsidian, then
// changed so it works as a page on its own, then cleaned.

import { App, Component, MarkdownRenderer, parseLinktext, TFile } from "obsidian";

import { Bytes, toBytes, toHex, utf8 } from "../crypto/bytes";
import { cleanTree } from "./clean";
import { assetAddress, headingAnchor, isAssetExtension, subpathHeading } from "./slug";

export interface RenderOptions {
	shareId: string;
	/** The link token of a note, or null if it cannot be linked to (not synced). */
	linkFor: (file: TFile) => Promise<string | null>;
	/** Larger files are left out of the page. */
	maxAssetBytes: number;
}

export interface RenderedNote {
	title: string;
	html: string;
	/** Embedded files by the name they are published under. */
	assets: Map<string, Bytes>;
	/** Paths of the other files the page shows: when one changes, so does the page. */
	uses: string[];
	/** Changes when the page would. */
	digest: string;
	/** What could not be put on the page, in words for the person. */
	leftOut: string[];
}

/** What Obsidian adds for its own interface, which has no place on a page. */
const OBSIDIAN_ONLY = [
	"pre.frontmatter",
	".frontmatter-container",
	".metadata-container",
	".copy-code-button",
	".collapse-indicator",
	".heading-collapse-indicator",
	".list-collapse-indicator",
	".markdown-embed-link",
	".embed-title",
	".edit-block-button",
	".callout-fold",
	".mod-header",
	".mod-footer",
].join(", ");

const HARD_WAIT = 8000;
const SOFT_WAIT = 2500;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/** Embeds, maths, diagrams and code colours arrive after the first render. */
async function settle(el: HTMLElement): Promise<void> {
	const start = Date.now();
	let last = "";
	let same = 0;
	for (;;) {
		const waited = Date.now() - start;
		const hard = el.querySelector(".internal-embed:not(.is-loaded), .math:not(.is-loaded)") !== null;
		const soft = el.querySelector("pre:not(.frontmatter) > code[class*='language-']:not(.is-loaded), .mermaid:empty") !== null;
		const now = String(el.childElementCount) + ":" + String(el.textContent.length) + ":" + String(el.querySelectorAll("*").length);
		same = now === last ? same + 1 : 0;
		last = now;
		if ((!hard || waited > HARD_WAIT) && (!soft || waited > SOFT_WAIT) && same >= 3) return;
		if (waited > HARD_WAIT + 1000) return;
		await sleep(120);
	}
}

interface MathJaxLike {
	tex2mml?: (tex: string, options: { display: boolean }) => string;
}

/** Maths as MathML, which browsers draw themselves: no scripts or extra fonts needed. */
function convertMath(el: HTMLElement): void {
	const mathJax = (window as unknown as { MathJax?: MathJaxLike }).MathJax;
	for (const holder of Array.from(el.querySelectorAll<HTMLElement>(".math"))) {
		const tex = holder.querySelector("mjx-math[data-latex]")?.getAttribute("data-latex");
		if (tex === null || tex === undefined) continue;
		const display = holder.hasClass("math-block");
		let math: Element | null = null;
		try {
			const markup = mathJax?.tex2mml?.(tex, { display });
			if (markup) math = new DOMParser().parseFromString(markup, "text/html").body.querySelector("math");
		} catch {
			math = null;
		}
		holder.empty();
		if (math) holder.appendChild(activeDocument.importNode(math, true));
		else holder.createEl("code", { text: tex });
	}
}

/** Folding callouts become `details`, which fold without a script. */
function convertCallouts(el: HTMLElement): void {
	for (const callout of Array.from(el.querySelectorAll<HTMLElement>(".callout.is-collapsible"))) {
		const title = callout.querySelector(":scope > .callout-title");
		const content = callout.querySelector<HTMLElement>(":scope > .callout-content");
		if (!title) continue;
		const details = createEl("details", { cls: "callout" });
		details.setAttribute("data-callout", callout.getAttribute("data-callout") ?? "note");
		if (!callout.hasClass("is-collapsed")) details.setAttribute("open", "");
		const summary = details.createEl("summary", { cls: "callout-title" });
		summary.append(...Array.from(title.childNodes));
		if (content) {
			content.removeAttribute("style");
			details.appendChild(content);
		}
		callout.replaceWith(details);
	}
}

/**
 * An embedded note is a block, but Obsidian puts it in a `span` inside a
 * paragraph. A browser reading that as a page would end the paragraph at the
 * first block inside and tear the embed apart.
 */
function blockEmbeds(el: HTMLElement): void {
	for (const embed of Array.from(el.querySelectorAll<HTMLElement>("span.markdown-embed"))) {
		const block = createDiv();
		for (const attribute of Array.from(embed.attributes)) block.setAttribute(attribute.name, attribute.value);
		block.append(...Array.from(embed.childNodes));
		embed.replaceWith(block);
		const paragraph = block.parentElement;
		if (paragraph?.localName !== "p") continue;
		const holder = createDiv();
		holder.append(...Array.from(paragraph.childNodes));
		paragraph.replaceWith(holder);
	}
}

function anchorHeadings(el: HTMLElement): void {
	const used = new Set<string>();
	for (const heading of Array.from(el.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"))) {
		// The headings of an embedded note belong to that note.
		if (heading.closest(".markdown-embed")) continue;
		const base = headingAnchor(heading.getAttribute("data-heading") ?? heading.textContent);
		let id = base;
		for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
		used.add(id);
		heading.id = id;
	}
}

function leaveOut(el: Element, text: string): void {
	el.replaceWith(createSpan({ cls: "left-out", text }));
}

class Rendering {
	readonly assets = new Map<string, Bytes>();
	readonly uses = new Set<string>();
	readonly leftOut: string[] = [];

	constructor(
		private readonly app: App,
		private readonly file: TFile,
		private readonly options: RenderOptions,
	) {}

	/** The file an embed or link inside `el` points at, seen from the note it is written in. */
	private resolve(linktext: string, el: Element): { target: TFile | null; subpath: string } {
		const { path, subpath } = parseLinktext(linktext);
		let source = this.file.path;
		// Inside an embedded note, links are relative to that note.
		const outer = el.parentElement?.closest(".markdown-embed[src]");
		if (outer) {
			const embedded = this.resolve(outer.getAttribute("src") ?? "", outer).target;
			if (embedded) source = embedded.path;
		}
		if (path === "") {
			const here = this.app.vault.getFileByPath(source);
			return { target: here, subpath };
		}
		return { target: this.app.metadataCache.getFirstLinkpathDest(path, source), subpath };
	}

	/** Takes a file into the page and returns its address there, or null if it cannot be. */
	private async take(file: TFile): Promise<string | null> {
		if (!isAssetExtension(file.extension)) {
			this.leftOut.push(`${file.name}: this kind of file cannot be shown on a page`);
			return null;
		}
		if (file.stat.size > this.options.maxAssetBytes) {
			this.leftOut.push(`${file.name}: too large`);
			return null;
		}
		const data = toBytes(await this.app.vault.readBinary(file));
		const hash = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)));
		const name = `${hash.slice(0, 32)}.${file.extension.toLowerCase()}`;
		this.assets.set(name, data);
		this.uses.add(file.path);
		return assetAddress(this.options.shareId, name);
	}

	async embeds(el: HTMLElement): Promise<void> {
		for (const embed of Array.from(el.querySelectorAll<HTMLElement>(".internal-embed"))) {
			if (!embed.isConnected) continue;
			const label = embed.getAttribute("alt") ?? embed.getAttribute("src") ?? "";
			const { target } = this.resolve(embed.getAttribute("src") ?? "", embed);
			if (!target) {
				leaveOut(embed, label);
				continue;
			}
			if (embed.hasClass("markdown-embed")) {
				this.uses.add(target.path);
				continue;
			}
			const media = embed.querySelector("img, audio, video");
			const address = await this.take(target);
			if (address === null) {
				leaveOut(embed, target.name);
			} else if (media) {
				media.setAttribute("src", address);
				if (media.localName !== "img") media.setAttribute("controls", "");
			} else {
				// A PDF or another file that Obsidian shows in a viewer of its own.
				const link = createEl("a", { cls: "file-link", text: target.name });
				link.setAttribute("href", address);
				embed.replaceWith(link);
			}
		}
		// Whatever else still points into the app or at an insecure address.
		for (const media of Array.from(el.querySelectorAll("img, audio, video, source"))) {
			const src = media.getAttribute("src") ?? "";
			if (src.startsWith(`${this.options.shareId}/a/`) || /^https:\/\//i.test(src)) continue;
			if (media.localName === "source") media.remove();
			else if (media.localName === "img" && src.startsWith("data:image/")) continue;
			else leaveOut(media, media.getAttribute("alt") ?? "");
		}
		for (const frame of Array.from(el.querySelectorAll("iframe"))) {
			const src = frame.getAttribute("src") ?? "";
			if (!/^https:\/\//i.test(src)) {
				frame.remove();
				continue;
			}
			const link = createEl("a", { cls: "external-link", text: src });
			link.setAttribute("href", src);
			frame.replaceWith(link);
		}
	}

	async links(el: HTMLElement): Promise<void> {
		for (const link of Array.from(el.querySelectorAll<HTMLAnchorElement>("a"))) {
			link.removeAttribute("target");
			link.removeAttribute("aria-label");
			if (link.hasClass("tag")) {
				link.removeAttribute("href");
				continue;
			}
			if (!link.hasClass("internal-link")) continue;

			const { target, subpath } = this.resolve(link.getAttribute("data-href") ?? link.getAttribute("href") ?? "", link);
			const heading = subpathHeading(subpath);
			const anchor = heading === null ? "" : `#${encodeURIComponent(headingAnchor(heading))}`;
			let href: string | null = null;
			if (target && target.path === this.file.path && !link.closest(".markdown-embed")) {
				href = anchor === "" ? "#" : anchor;
			} else if (target && target.extension === "md") {
				const token = await this.options.linkFor(target);
				if (token !== null) href = `l/${token}${anchor}`;
			}
			if (href === null) {
				// A note that does not exist, or a file that is not a note.
				link.replaceWith(createSpan({ cls: "no-link", text: link.textContent }));
			} else {
				link.setAttribute("href", href);
			}
		}
	}
}

/** Renders a note the way it is published. */
export async function renderNote(app: App, file: TFile, options: RenderOptions): Promise<RenderedNote> {
	const text = await app.vault.cachedRead(file);
	const title = file.basename;
	// Attached to the page, because diagrams measure themselves, but out of sight.
	const holder = activeDocument.body.createDiv({ cls: "dockersync-render" });
	holder.setAttribute("aria-hidden", "true");
	const el = holder.createDiv({ cls: "markdown-rendered" });
	const component = new Component();
	component.load();
	try {
		await MarkdownRenderer.render(app, text, el, file.path, component);
		await settle(el);

		for (const extra of Array.from(el.querySelectorAll(OBSIDIAN_ONLY))) extra.remove();
		convertMath(el);
		convertCallouts(el);
		anchorHeadings(el);
		const rendering = new Rendering(app, file, options);
		await rendering.embeds(el);
		await rendering.links(el);
		blockEmbeds(el);
		for (const table of Array.from(el.querySelectorAll("table"))) {
			if (table.parentElement?.hasClass("table-wrap")) continue;
			const wrap = createDiv({ cls: "table-wrap" });
			table.replaceWith(wrap);
			wrap.appendChild(table);
		}
		// The page has the title above the note already.
		const first = el.firstElementChild;
		if (first?.localName === "h1" && first.textContent.trim() === title) first.remove();

		cleanTree(el);
		const html = el.innerHTML.trim();
		const names = [...rendering.assets.keys()].sort();
		const digest = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8([title, html, ...names].join("\n"))))).slice(0, 40);
		return { title, html, assets: rendering.assets, uses: [...rendering.uses], digest, leftOut: rendering.leftOut };
	} finally {
		component.unload();
		holder.remove();
	}
}
