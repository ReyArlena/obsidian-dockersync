// Cleans the HTML of a note before it is published: only known elements and
// attributes are kept, everything else goes.
//
// The share site forbids scripts by itself, with a Content-Security-Policy,
// so this is the second line of defence, not the only one. It is also what
// keeps Obsidian's own controls and markers out of the page.

import { isAssetAddress, isNoteLink } from "./slug";

/** Removed together with everything inside. */
const DROPPED = new Set([
	"script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "link", "meta", "base", "head",
	"form", "button", "textarea", "select", "option", "template", "noscript", "canvas", "dialog", "slot", "portal",
	"animate", "animateMotion", "animateTransform", "set", "use", "image", "feImage",
]);

const HTML = new Set([
	"a", "abbr", "b", "bdi", "bdo", "blockquote", "br", "caption", "cite", "code", "col", "colgroup", "dd", "del",
	"details", "dfn", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i",
	"img", "input", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s", "samp", "section",
	"small", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "time", "tr",
	"u", "ul", "var", "wbr", "audio", "video", "source",
]);

const SVG = new Set([
	"svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath", "defs",
	"marker", "title", "desc", "clipPath", "mask", "pattern", "linearGradient", "radialGradient", "stop", "symbol",
	"foreignObject",
]);

const MATH = new Set([
	"math", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "mfrac", "msqrt", "mroot", "msub", "msup", "msubsup",
	"munder", "mover", "munderover", "mmultiscripts", "mprescripts", "none", "mtable", "mtr", "mtd", "mstyle",
	"mpadded", "mphantom", "menclose", "merror", "semantics", "annotation",
]);

const GLOBAL = new Set(["class", "title", "lang", "dir", "role", "hidden"]);

const BY_ELEMENT: Record<string, string[]> = {
	a: ["rel"],
	img: ["alt", "width", "height", "loading", "referrerpolicy"],
	audio: ["controls", "preload"],
	video: ["controls", "preload", "width", "height"],
	source: ["type"],
	input: ["type", "checked", "disabled"],
	details: ["open", "data-callout"],
	ol: ["start", "type", "reversed"],
	li: ["value"],
	td: ["align", "colspan", "rowspan"],
	th: ["align", "colspan", "rowspan", "scope"],
	col: ["span"],
	colgroup: ["span"],
	time: ["datetime"],
	div: ["data-callout"],
};

const SVG_ATTRIBUTES = new Set([
	"viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "d", "points",
	"transform", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin",
	"stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "stroke-miterlimit", "opacity", "text-anchor",
	"dominant-baseline", "alignment-baseline", "font-size", "font-family", "font-weight", "font-style", "dx", "dy",
	"marker-start", "marker-mid", "marker-end", "markerWidth", "markerHeight", "markerUnits", "refX", "refY", "orient",
	"preserveAspectRatio", "xmlns", "clip-path", "clip-rule", "mask", "offset", "stop-color", "stop-opacity",
	"gradientUnits", "gradientTransform", "patternUnits", "textLength", "lengthAdjust", "letter-spacing",
	"aria-roledescription", "aria-label", "aria-hidden",
]);

const MATH_ATTRIBUTES = new Set([
	"display", "mathvariant", "stretchy", "fence", "separator", "lspace", "rspace", "linethickness", "columnalign",
	"rowalign", "columnspacing", "rowspacing", "columnlines", "rowlines", "frame", "displaystyle", "scriptlevel",
	"width", "height", "depth", "voffset", "accent", "accentunder", "movablelimits", "largeop", "symmetric", "minsize",
	"maxsize", "form", "notation", "encoding", "xmlns", "columnspan", "rowspan",
]);

/** Ids that the page itself links to: headings and footnotes. */
const ID = /^(h-|fn-|fnref-)[\p{L}\p{N}_-]*$/u;
const WEB_LINK = /^(https?:\/\/|mailto:)/i;
const SECURE_ADDRESS = /^https:\/\//i;
const INLINE_PICTURE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
/** Styles that could load something, or lay content over the page. */
const RISKY_STYLE = /url\s*\(|expression\s*\(|@import|javascript:|position\s*:|behavior\s*:|-moz-binding/i;

function kind(el: Element): "html" | "svg" | "math" {
	const namespace = el.namespaceURI ?? "";
	if (namespace.endsWith("/svg")) return "svg";
	if (namespace.endsWith("/MathML")) return "math";
	return "html";
}

function keepAttribute(el: Element, family: "html" | "svg" | "math", name: string, value: string): boolean {
	const tag = el.localName;
	if (name.startsWith("on")) return false;
	if (name === "id") return ID.test(value);
	if (name === "style") return !RISKY_STYLE.test(value);
	if (GLOBAL.has(name)) return true;

	if (name === "href") {
		if (family === "html" && tag === "a") {
			return WEB_LINK.test(value) || value.startsWith("#") || isNoteLink(value) || isAssetAddress(value);
		}
		return false;
	}
	if (name === "src") {
		if (family !== "html") return false;
		if (tag === "img") return SECURE_ADDRESS.test(value) || isAssetAddress(value) || INLINE_PICTURE.test(value);
		if (tag === "audio" || tag === "video" || tag === "source") return SECURE_ADDRESS.test(value) || isAssetAddress(value);
		return false;
	}

	if (family === "svg") return SVG_ATTRIBUTES.has(name);
	if (family === "math") return MATH_ATTRIBUTES.has(name);
	if (name === "data-task" && tag === "li") return true;
	return BY_ELEMENT[tag]?.includes(name) ?? false;
}

function cleanAttributes(el: Element, family: "html" | "svg" | "math"): void {
	for (const attribute of Array.from(el.attributes)) {
		if (!keepAttribute(el, family, attribute.name, attribute.value)) el.removeAttribute(attribute.name);
	}
	if (family !== "html") return;
	if (el.localName === "a" && el.hasAttribute("href")) el.setAttribute("rel", "noopener noreferrer nofollow");
	if (el.localName === "img") {
		el.setAttribute("loading", "lazy");
		el.setAttribute("referrerpolicy", "no-referrer");
	}
	if (el.localName === "input") el.setAttribute("disabled", "");
}

function known(el: Element, family: "html" | "svg" | "math"): boolean {
	if (family === "svg") return SVG.has(el.localName);
	if (family === "math") return MATH.has(el.localName);
	if (el.localName === "input") return el.getAttribute("type") === "checkbox";
	return HTML.has(el.localName);
}

/** Cleans everything inside `root`, in place. `root` itself is left as it is. */
export function cleanTree(root: Element): void {
	// Children change while they are walked, so work from a copy of the list.
	for (const node of Array.from(root.childNodes)) {
		if (node.nodeType === 3) continue;
		if (node.nodeType !== 1) {
			// Comments, processing instructions.
			node.remove();
			continue;
		}
		const el = node as Element;
		const family = kind(el);
		if (DROPPED.has(el.localName)) {
			el.remove();
			continue;
		}
		cleanTree(el);
		if (!known(el, family)) {
			// An element this page has no use for: what it holds stays.
			el.replaceWith(...Array.from(el.childNodes));
			continue;
		}
		cleanAttributes(el, family);
	}
}
