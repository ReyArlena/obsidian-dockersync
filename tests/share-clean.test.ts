import { beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { cleanTree } from "../src/share/clean";
import { assetAddress, headingAnchor, isAssetAddress, isAssetExtension, isNoteLink, subpathHeading } from "../src/share/slug";

let window: Window;

beforeAll(() => {
	window = new Window();
});

function clean(html: string): string {
	const parsed = new window.DOMParser().parseFromString(`<div id="root">${html}</div>`, "text/html");
	const root = parsed.getElementById("root");
	if (!root) throw new Error("the test markup did not parse");
	cleanTree(root as unknown as Element);
	return root.innerHTML;
}

const SHARE = "Zk3vT0sV1x8o2Qe5mB7c9A";
const PNG = "0123456789abcdef0123456789abcdef.png";

test("ordinary note content passes through", () => {
	const html =
		'<h2 id="h-plans" dir="auto">Plans</h2><p>Some <strong>bold</strong> and <em>italic</em> text with <code>code</code>.</p>' +
		'<ul class="contains-task-list"><li class="task-list-item" data-task="x">done</li></ul>' +
		"<blockquote><p>Quote</p></blockquote><table><thead><tr><th align=\"right\">A</th></tr></thead></table>";
	expect(clean(html)).toBe(html);
});

test("scripts and other active content are removed with what they hold", () => {
	expect(clean("<p>a</p><script>alert(1)</script><p>b</p>")).toBe("<p>a</p><p>b</p>");
	expect(clean('<iframe src="https://example.com">x</iframe>after')).toBe("after");
	expect(clean("<style>body{display:none}</style>text")).toBe("text");
	expect(clean('<form action="/x"><input type="text" name="q"><button>Go</button></form>')).toBe("");
	expect(clean('<object data="x"></object><embed src="x"><link rel="stylesheet" href="x"><meta http-equiv="refresh">')).toBe("");
	expect(clean("<p>a<!-- a comment -->b</p>")).toBe("<p>ab</p>");
});

test("event handlers and unknown attributes are removed", () => {
	expect(clean('<p onclick="alert(1)" data-x="1" contenteditable="true" class="k">t</p>')).toBe('<p class="k">t</p>');
	expect(clean('<img src="x" onerror="alert(1)" alt="a">')).toBe('<img alt="a" loading="lazy" referrerpolicy="no-referrer">');
	expect(clean('<div id="app" style="color: red">t</div>')).toBe('<div style="color: red">t</div>');
	expect(clean('<div style="background: url(https://example.com/x)">t</div>')).toBe("<div>t</div>");
	expect(clean('<div style="position: fixed; inset: 0">t</div>')).toBe("<div>t</div>");
});

test("elements the page has no use for are unwrapped, their content stays", () => {
	expect(clean("<article><custom-thing><p>text</p></custom-thing></article>")).toBe("<p>text</p>");
	expect(clean("<marquee>scrolling</marquee>")).toBe("scrolling");
});

test("links only lead to the web, the page itself, other notes and embedded files", () => {
	const rel = 'rel="noopener noreferrer nofollow"';
	expect(clean('<a href="https://example.com" target="_blank">x</a>')).toBe(`<a href="https://example.com" ${rel}>x</a>`);
	expect(clean('<a href="mailto:a@example.com">x</a>')).toBe(`<a href="mailto:a@example.com" ${rel}>x</a>`);
	expect(clean('<a href="#h-plans">x</a>')).toBe(`<a href="#h-plans" ${rel}>x</a>`);
	const link = "l/0123456789abcdef0123456789abcdef";
	expect(clean(`<a href="${link}#h-part">x</a>`)).toBe(`<a href="${link}#h-part" ${rel}>x</a>`);
	expect(clean(`<a href="${SHARE}/a/${PNG}">x</a>`)).toBe(`<a href="${SHARE}/a/${PNG}" ${rel}>x</a>`);

	for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>", "app://local/file", "/api/v1/me", "../x", "obsidian://open"]) {
		expect(clean(`<a href="${bad}">x</a>`)).toBe("<a>x</a>");
	}
});

test("pictures and media come from the share or a secure address", () => {
	const extra = 'loading="lazy" referrerpolicy="no-referrer"';
	expect(clean(`<img src="${SHARE}/a/${PNG}" alt="a" width="60">`)).toBe(`<img src="${SHARE}/a/${PNG}" alt="a" width="60" ${extra}>`);
	expect(clean('<img src="https://example.com/x.png">')).toBe(`<img src="https://example.com/x.png" ${extra}>`);
	expect(clean('<img src="http://example.com/x.png">')).toBe(`<img ${extra}>`);
	expect(clean('<img src="app://abc/home/someone/x.png">')).toBe(`<img ${extra}>`);
	expect(clean('<img src="data:image/svg+xml;base64,AAAA">')).toBe(`<img ${extra}>`);
	expect(clean(`<video src="${SHARE}/a/0123456789abcdef0123456789abcdef.mp4" controls="" autoplay=""></video>`)).toBe(
		`<video src="${SHARE}/a/0123456789abcdef0123456789abcdef.mp4" controls=""></video>`,
	);
});

test("checkboxes are kept and cannot be changed, other inputs go", () => {
	expect(clean('<input type="checkbox" checked="" class="task-list-item-checkbox">')).toBe(
		'<input type="checkbox" checked="" class="task-list-item-checkbox" disabled="">',
	);
	expect(clean('<input type="text" value="x">')).toBe("");
	expect(clean('<input type="image" src="https://example.com/x.png">')).toBe("");
});

test("ids are kept only for headings and footnotes", () => {
	expect(clean('<h2 id="h-my-heading">x</h2>')).toBe('<h2 id="h-my-heading">x</h2>');
	expect(clean('<li id="fn-1-66ac15f34b48ffdc">x</li>')).toBe('<li id="fn-1-66ac15f34b48ffdc">x</li>');
	expect(clean('<div id="note-title">x</div>')).toBe("<div>x</div>");
});

test("heading anchors", () => {
	expect(headingAnchor("Section two")).toBe("h-section-two");
	expect(headingAnchor("  What's new? (2026) ")).toBe("h-whats-new-2026");
	expect(headingAnchor("Überblick & Ziele")).toBe("h-überblick-ziele");
	expect(headingAnchor("日本語 の 見出し")).toBe("h-日本語-の-見出し");
	expect(subpathHeading("#Section two")).toBe("Section two");
	expect(subpathHeading("#One#Two")).toBe("Two");
	expect(subpathHeading("#^block1")).toBeNull();
	expect(subpathHeading("")).toBeNull();
});

test("addresses inside a page", () => {
	expect(assetAddress(SHARE, PNG)).toBe(`${SHARE}/a/${PNG}`);
	expect(isAssetAddress(`${SHARE}/a/${PNG}`)).toBe(true);
	expect(isAssetAddress(`${SHARE}/a/../../x.png`)).toBe(false);
	expect(isAssetAddress(`/${SHARE}/a/${PNG}`)).toBe(false);
	expect(isNoteLink("l/0123456789abcdef0123456789abcdef")).toBe(true);
	expect(isNoteLink("l/0123456789abcdef0123456789abcdef#h-x")).toBe(true);
	expect(isNoteLink("l/short")).toBe(false);
	expect(isAssetExtension("PNG")).toBe(true);
	expect(isAssetExtension("html")).toBe(false);
	expect(isAssetExtension("js")).toBe(false);
});
