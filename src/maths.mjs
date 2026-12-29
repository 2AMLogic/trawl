// Formulas in Markdown output (#283). Turndown reads MathML as ordinary
// inline markup: the TeX source and the HTML copy of a formula are printed
// beside it, and a fraction loses its bar. These rules write each formula once,
// as its TeX between dollar signs, or else in the plain form below.

// Stands for a line break in TeX source while Turndown collapses whitespace.
const LINE = "\uE000";

// Ready serialized markup for Turndown, which collapses whitespace before any
// rule runs. In TeX a line break ends a `%` comment, so keep those in the
// source. Indentation between MathML elements is not content: drop it.
export function prepareMaths(html) {
	return html.replace(/<math[\s>][\s\S]*?<\/math>/gi, (math) => math
		.replace(/(<annotation[\s>][^<>]*>)([^<]*)/gi, (_, tag, tex) => tag + tex.replace(/\r\n?|\n/g, LINE))
		.replace(/>[ \t]*[\r\n]\s*</g, "><"));
}

// The TeX source a formula carries, or "".
function texSource(math) {
	const annotation = Array.from(math.getElementsByTagName("annotation")).find((el) =>
		/^\s*application\/x-tex\s*$/i.test(el.getAttribute("encoding") ?? ""));
	return annotation?.textContent.replaceAll(LINE, "\n").trim() ||
		(math.getAttribute("alttext") ?? "").trim();
}

// TeX on one line, unable to end its dollar delimiters early, and in a pipe
// table free of the pipes that would end its cell. The formula stays the same.
function texLine(source, inTable) {
	// Delimiters the source already has would double ours.
	let tex = source.replace(/^(\$\$?)([^$]*)\1$/, "$2");
	// A comment runs to the end of its line: drop it before joining lines.
	// The `%` of a URL is not one.
	tex = tex
		.replace(/\\(?:url|href)\s*\{[^{}]*\}|\\[\s\S]|%[^\n]*/g, (match) => match[0] === "%" ? "" : match)
		.replace(/\s+/g, (run) => /[\r\n]/.test(run) ? " " : run)
		.trim();

	// A bare `$` can only be maths inside `\text{}`, where `\(` `\)` mean the
	// same. An unpaired one is a literal dollar.
	const dollars = (tex.match(/\\[\s\S]|\$/g) ?? []).filter((match) => match === "$").length;
	let seen = 0;
	tex = tex.replace(/\\[\s\S]|\$/g, (match) => {
		if (match !== "$") return match;
		seen++;
		if (seen === dollars && dollars % 2) return "\\$";
		return seen % 2 ? "\\(" : "\\)";
	});

	if (inTable) {
		// GFM reads `\|` in a cell as a plain `|`, so TeX's norm and bar are
		// written by name. A `|` in an array's column spec has no name, and is
		// left for the cell to escape.
		tex = tex.replace(
			/\\begin\s*\{(?:sub|d)?array\*?\}\s*\{(?:[^{}]|\{[^{}]*\})*\}|\\[\s\S]|\|/g,
			(match, offset, whole) => {
				const name = match === "|" ? "\\vert" : match === "\\|" ? "\\Vert" : null;
				if (!name) return match;
				return /^[a-z]/i.test(whole.slice(offset + match.length)) ? `${name} ` : name;
			},
		);
	}

	// A trailing backslash would escape the closing dollar.
	return /(?<!\\)(?:\\\\)*\\$/.test(tex) ? `${tex} ` : tex;
}

// --- MathML without TeX source ---------------------------------------------
//
// The plain form, as the README documents it: `a/b`, `x^2`, `x_i`, `√(y)`,
// `√[3](y)`, `matrix(a, b; c, d)` and `atop(n, k)`, with parentheses around
// any part that is more than one token.

const elements = (node) => Array.from(node.children);
const text = (node) => node.textContent.replaceAll(LINE, " ");

// Wrappers that only style or space their content.
const TRANSPARENT = new Set(["mrow", "mstyle", "mpadded", "merror", "menclose"]);

// The elements a node stands for, looking through wrappers, `<semantics>`
// (whose first child is the formula) and `<maction>`.
function unwrapped(node) {
	const children = elements(node);
	if (node.localName === "semantics" || node.localName === "maction") {
		return children.length ? unwrapped(children[0]) : [];
	}
	return TRANSPARENT.has(node.localName) && children.length
		? children.flatMap(unwrapped)
		: [node];
}

const core = (node) => {
	const parts = unwrapped(node);
	return parts.length === 1 ? parts[0] : null;
};

const SCRIPTS = new Set(["msub", "msup", "msubsup", "munder", "mover", "munderover", "mmultiscripts"]);

// Operators and brackets a fraction can stand beside without parentheses.
const BEFORE_FRACTION = /^[=+\-−<>≤≥≠≈≡≅∼∝±∓→←↔⇒⇔↦∈∉⊂⊆,;:([{]$/u;
const AFTER_FRACTION = /^[=+\-−<>≤≥≠≈≡≅∼∝±∓→←↔⇒⇔↦∈∉⊂⊆,;:.)\]}]$/u;

// Whether `neighbour` would read as part of a fraction written beside it.
function joins(neighbour, separators) {
	if (!neighbour) return false;
	return !(neighbour.localName === "mo" && separators.test(text(neighbour).trim()));
}

function row(nodes) {
	const items = nodes.flatMap(unwrapped);
	let out = "";
	let scripted = false;
	items.forEach((node, i) => {
		let part = plain(node);
		if (!part) return;
		if (node.localName === "mfrac" &&
			(joins(items[i - 1], BEFORE_FRACTION) || joins(items[i + 1], AFTER_FRACTION))) {
			part = `(${part})`;
		}
		// Keep words, and whatever follows a script, apart: `x^n y`, `sin x`.
		if (/[\p{L}\p{N}]$/u.test(out) && /^[\p{L}\p{N}]/u.test(part) &&
			(scripted || /\p{L}{2}$/u.test(out) || /^\p{L}{2}/u.test(part))) {
			out += " ";
		}
		out += part;
		scripted = SCRIPTS.has(node.localName);
	});
	return out;
}

// Whether `value` is one bracketed group from end to end.
function bracketed(value) {
	if (!/^[([{].*[)\]}]$/su.test(value)) return false;
	let depth = 0;
	for (let i = 0; i < value.length; i++) {
		if ("([{".includes(value[i])) depth++;
		else if (")]}".includes(value[i]) && --depth === 0) return i === value.length - 1;
	}
	return false;
}

// A node's plain form, in parentheses unless it already reads as one thing.
function group(node) {
	if (!node) return "";
	const value = plain(node).trim();
	const name = core(node)?.localName;
	const atomic = [...value].length <= 1 || bracketed(value) ||
		name === "msqrt" || name === "mroot" ||
		((name === "mi" || name === "mn" || name === "mtext") && !/\s/.test(value));
	return atomic ? value : `(${value})`;
}

function script(sub, sup) {
	const low = group(sub);
	const high = group(sup);
	// Primes and degrees are written where they stand, as `f′`.
	const raised = !high ? "" : /^\(?[′″‴⁗°']+\)?$/u.test(high) ? high.replace(/[()]/g, "") : `^${high}`;
	return `${low ? `_${low}` : ""}${raised}`;
}

function plain(node) {
	const [first, second, third] = elements(node);
	switch (node.localName) {
		case "mi":
		case "mn":
		case "mo":
			// Function application, invisible times, separator and plus.
			return text(node).trim()
				.replace(/\u2061/g, " ")
				.replace(/[\u2062\u2063]/g, "")
				.replace(/\u2064/g, "+");
		case "mtext":
			return text(node).replace(/\s+/g, " ");
		case "ms":
			return `"${text(node).trim()}"`;
		case "mspace":
			return " ";
		case "mphantom":
		case "none":
		case "annotation":
		case "annotation-xml":
			return "";
		case "mglyph":
			return node.getAttribute("alt") ?? "";
		case "mfrac": {
			const line = node.getAttribute("linethickness");
			return line && /^0(?:\.0*)?[a-z%]*$/i.test(line)
				? `atop(${row(first ? [first] : [])}, ${row(second ? [second] : [])})`
				: `${group(first)}/${group(second)}`;
		}
		case "msqrt":
			return `√(${row(elements(node))})`;
		case "mroot":
			return `√[${row(second ? [second] : [])}](${row(first ? [first] : [])})`;
		case "msub":
		case "munder":
			return group(first) + script(second);
		case "msup":
		case "mover":
			return group(first) + script(undefined, second);
		case "msubsup":
		case "munderover":
			return group(first) + script(second, third);
		case "mmultiscripts": {
			const [base, ...rest] = elements(node);
			const split = rest.findIndex((el) => el.localName === "mprescripts");
			const pairs = (list) => list
				.flatMap((el, i) => i % 2 ? [] : [script(el, list[i + 1])])
				.join("");
			const after = split < 0 ? rest : rest.slice(0, split);
			const before = split < 0 ? [] : rest.slice(split + 1);
			return pairs(before) + group(base) + pairs(after);
		}
		case "mtable": {
			const rows = elements(node).map((tr) =>
				elements(tr).map((cell) => row(elements(cell))).join(", "));
			return `matrix(${rows.join("; ")})`;
		}
		case "mfenced": {
			const separators = [...(node.getAttribute("separators") ?? ",").replace(/\s/g, "")];
			const inner = elements(node).map((child, i) =>
				(i ? separators[Math.min(i, separators.length) - 1] ?? "" : "") + row([child]));
			return `${node.getAttribute("open") ?? "("}${inner.join("")}${node.getAttribute("close") ?? ")"}`;
		}
		default: {
			if (!node.children.length) return text(node).trim();
			const parts = unwrapped(node);
			return row(parts[0] === node ? elements(node) : parts);
		}
	}
}

// --- the Turndown rules ----------------------------------------------------

// The HTML drawing of a formula sits beside the MathML that readers are given:
// KaTeX's `katex-html`, and what MathJax draws beside its assistive MathML.
const MATHML_COPY = ".katex-mathml, mjx-assistive-mml, .MJX_Assistive_MathML";
const DRAWN_IN = ".katex, mjx-container, .MathJax, .MathJax_CHTML, .MathJax_SVG";

function isDrawnCopy(node) {
	const parent = node.parentNode;
	if (!parent.matches?.(DRAWN_IN) && !node.matches(".katex-html")) return false;
	if (node.matches(MATHML_COPY)) return false;
	return Array.from(parent.children).some((sibling) =>
		sibling.matches(MATHML_COPY) && sibling.getElementsByTagName("math").length > 0);
}

// Where a blank line would break the Markdown around the formula.
const ONE_LINE = "h1, h2, h3, h4, h5, h6, a, em, i, strong, b, del, s, strike, sup, sub";

const isDisplay = (math) =>
	math.getAttribute("display") === "block" || math.getAttribute("mode") === "display";

// Wikipedia draws each formula as an image too, with the TeX as its alt text.
const isFallbackImage = (node) => node.nodeName === "IMG" &&
	/(?:^|\s)mwe-math-fallback-image/.test(node.getAttribute("class") ?? "") &&
	Boolean(node.getAttribute("alt")?.trim());

// `codeSpan` and `inPipeTable` are the converter's own.
export function addMathRules(turndown, { codeSpan, inPipeTable }) {
	const written = (node, body, display) =>
		display && !node.parentNode.closest(ONE_LINE) ? `\n\n${body}\n\n` : body;
	const tex = (node, source, display) => {
		const dollars = display ? "$$" : "$";
		const line = texLine(source, inPipeTable(node));
		// Nothing but a comment: a bare pair of dollars would open a formula.
		return line ? written(node, `${dollars}${line}${dollars}`, display) : "";
	};
	turndown.addRule("math", {
		filter: (node) => node.localName === "math",
		replacement: (content, math) => {
			const source = texSource(math);
			if (source) return tex(math, source, isDisplay(math));
			const form = plain(math).replace(/\s+/g, " ").trim();
			// A code span keeps `_`, `^` and `*` from being read as Markdown.
			return form ? written(math, codeSpan(form), isDisplay(math)) : content;
		},
	});
	turndown.addRule("drawnMath", {
		filter: isDrawnCopy,
		replacement: () => "",
	});
	turndown.addRule("mathFallbackImage", {
		filter: isFallbackImage,
		replacement: (_content, img) => {
			// The MathML beside it, where Readability left it, is the formula.
			const parent = img.parentNode;
			if (parent.matches(".mwe-math-element") && parent.getElementsByTagName("math").length) return "";
			return tex(img, img.getAttribute("alt").trim(), /-display(?:\s|$)/.test(img.getAttribute("class")));
		},
	});
}
