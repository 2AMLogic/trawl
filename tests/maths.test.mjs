// Formulas in Markdown output (#283): the converter's rules on HTML strings,
// which need no browser, then the same rules through `render()`. The fixtures
// are cut down from what KaTeX, MathJax 3 and MediaWiki write.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import domino from "@mixmark-io/domino";
import { marked } from "marked";
import { markdownConverter } from "../src/markdown.mjs";
import { render } from "../src/render.mjs";
import { browserOpts as opts, fixtureUrl as sharedFixtureUrl } from "./helpers.mjs";

process.env.TRAWL_STATE_DIR = mkdtempSync(path.join(tmpdir(), "trawl-state-"));

const md = (html) => markdownConverter().turndown(html);
const fixtureUrl = (html, name) => sharedFixtureUrl(html, name, "trawl-maths-");

const E = "<mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup>";

// KaTeX writes a formula as MathML holding its TeX, then again as HTML.
function katex(tex, { display = false, mathml = E } = {}) {
	const span = '<span class="katex"><span class="katex-mathml">' +
		`<math xmlns="http://www.w3.org/1998/Math/MathML"${display ? ' display="block"' : ""}>` +
		`<semantics><mrow>${mathml}</mrow><annotation encoding="application/x-tex">${tex}</annotation>` +
		'</semantics></math></span><span class="katex-html" aria-hidden="true">' +
		'<span class="base">KATEXHTML</span></span></span>';
	return display ? `<span class="katex-display">${span}</span>` : span;
}

// MathJax 3 draws the formula and adds assistive MathML, with no TeX. Its
// context menu puts the class on the container.
const mathjax = (mathml) =>
	'<mjx-container class="MathJax CtxtMenu_Attached_0" jax="CHTML" tabindex="0">' +
	'<mjx-math aria-hidden="true">MATHJAXVISUAL</mjx-math>' +
	`<mjx-assistive-mml unselectable="on"><math xmlns="http://www.w3.org/1998/Math/MathML">${mathml}</math>` +
	"</mjx-assistive-mml></mjx-container>";

const math = (mathml, attributes = "") => `<math${attributes}>${mathml}</math>`;

const frac = (a, b) => `<mfrac>${a}${b}</mfrac>`;
const [a, b, c, x, y, i, n] = ["a", "b", "c", "x", "y", "i", "n"].map((name) => `<mi>${name}</mi>`);
const [one, two] = ["<mn>1</mn>", "<mn>2</mn>"];
const mo = (op) => `<mo>${op}</mo>`;

// The cells of the first table a GFM reader finds in `markdown`.
const cells = (markdown) => Array.from(
	domino.createDocument(marked.parse(markdown)).querySelectorAll("tbody td"),
	(cell) => cell.textContent,
);
const table = (cell) => `<table><tr><th>F</th><th>n</th></tr><tr><td>${cell}</td><td>2</td></tr></table>`;

test("a formula with TeX source is printed once, unescaped, between dollars", () => {
	assert.equal(md(`<p>So ${katex("E = mc^2")} holds.</p>`), "So $E = mc^2$ holds.");
	assert.equal(md(`<p>So</p>${katex("E = mc^2", { display: true })}<p>holds.</p>`),
		"So\n\n$$E = mc^2$$\n\nholds.");
	assert.equal(md(`<p>${katex("\\sum_{i} a_i * [b]")}</p>`), "$\\sum_{i} a_i * [b]$");
	assert.equal(md(`<p>${katex("a&lt;b")}</p>`), "$a<b$");
});

test("alttext is TeX source when there is no annotation", () => {
	const html = math(frac(a, b), ' alttext="\\frac{a}{b}"');
	assert.equal(md(`<p>${html}</p>`), "$\\frac{a}{b}$");
	assert.equal(md(`<p>${math(x, ' alttext="$x_1$"')}</p>`), "$x_1$");
});

test("MathML without TeX keeps fractions, scripts and roots apart", () => {
	const cases = [
		[frac(a, b), "a/b"],
		[frac(`<mrow>${a}${mo("+")}${b}</mrow>`, c), "(a+b)/c"],
		[`${x}${mo("=")}${frac(a, b)}`, "x=a/b"],
		[`${frac(one, two)}${x}`, "(1/2)x"],
		[`<msup>${x}${two}</msup>`, "x^2"],
		[`<msup>${x}<mrow>${n}${mo("+")}${one}</mrow></msup>`, "x^(n+1)"],
		[`<msub>${x}${i}</msub>`, "x_i"],
		[`<msubsup>${x}${i}${two}</msubsup>`, "x_i^2"],
		[`<msup><mrow>${frac(a, b)}</mrow>${two}</msup>`, "(a/b)^2"],
		[`<msup>${x}${n}</msup>${y}`, "x^n y"],
		[`<msqrt>${y}</msqrt>`, "√(y)"],
		[`<mroot>${y}<mn>3</mn></mroot>`, "√[3](y)"],
		[`<munderover>${mo("∑")}<mrow>${i}${mo("=")}${one}</mrow>${n}</munderover>${i}`, "∑_(i=1)^n i"],
		[`<mi>sin</mi>${mo("&#x2061;")}${x}`, "sin x"],
		[`<msup>${x}${mo("′")}</msup>`, "x′"],
		[`<mfrac linethickness="0">${n}${i}</mfrac>`, "atop(n, i)"],
		[`<mtable><mtr><mtd>${one}</mtd><mtd>${two}</mtd></mtr><mtr><mtd>${a}</mtd><mtd>${b}</mtd></mtr></mtable>`,
			"matrix(1, 2; a, b)"],
		[`<mfenced>${a}${b}</mfenced>`, "(a,b)"],
		[`<mmultiscripts>${x}${one}${two}<mprescripts/>${a}<none/></mmultiscripts>`, "_ax_1^2"],
		[`<semantics><mrow>${a}</mrow><annotation encoding="other">noise</annotation></semantics>`, "a"],
	];
	for (const [mathml, plain] of cases) {
		assert.equal(md(`<p>${math(mathml)}</p>`), `\`${plain}\``, mathml);
	}
	assert.equal(md(`<p>f</p>${math(`\n  <msup>\n ${x}\n ${two}\n </msup>\n`, ' display="block"')}`), "f\n\n`x^2`");
});

test("the drawn copy of a formula is not printed beside its MathML", () => {
	assert.equal(md(`<p>${katex("x")} ${mathjax(`<msup>${x}${two}</msup>`)}</p>`), "$x$ `x^2`");
	const mathjax2 = `<span class="MathJax"><nobr aria-hidden="true">DRAWN</nobr>` +
		`<span class="MJX_Assistive_MathML">${math(x)}</span></span>`;
	assert.equal(md(`<p>${mathjax2}</p>`), "`x`");
	// With no MathML beside it, the drawing is all there is.
	assert.equal(md('<p><span class="katex"><span class="katex-html">x2</span></span></p>'), "x2");
});

test("Wikipedia's fallback image does not repeat its formula", () => {
	const image = '<img class="mwe-math-fallback-image-inline" src="x.svg" alt="{\\displaystyle x}">';
	const both = `<span class="mwe-math-element">${math(x, ' alttext="{\\displaystyle x}"')}${image}</span>`;
	assert.equal(md(`<p>${both}</p>`), "${\\displaystyle x}$");
	// Readability drops the hidden MathML and keeps the image: its alt is TeX.
	assert.equal(md(`<p><span class="mwe-math-element">${image}</span></p>`), "${\\displaystyle x}$");
	// A formula elsewhere in the paragraph is not this image's MathML.
	assert.equal(md(`<p>${math(y)} <span>${image}</span></p>`), "`y` ${\\displaystyle x}$");
});

test("a formula does not break a heading, list item, link or table", () => {
	const display = katex("x", { display: true });
	assert.equal(md(`<h2>On ${display}</h2>`), "## On $$x$$");
	assert.equal(md(`<ul><li>${display}</li></ul>`), "-   $$x$$");
	assert.equal(md(`<p><a href="https://example.com/">${display}</a></p>`), "[$$x$$](https://example.com/)");
	assert.deepEqual(cells(md(table(display))), ["$$x$$", "2"]);
});

test("TeX in a table cell keeps the columns and its bars and norms", () => {
	const written = (tex) => cells(md(table(katex(tex))));
	assert.deepEqual(written("\\|x\\|"), ["$\\Vert x\\Vert$", "2"]);
	assert.deepEqual(written("P(A|B)"), ["$P(A\\vert B)$", "2"]);
	// A line break then a bar. This reader knows no maths, so read the source.
	assert.match(md(table(katex("a \\\\| b"))), /\| \$a \\\\\\vert b\$ \| 2 \|$/);
	// An array's column line has no name, so the cell escapes it.
	assert.deepEqual(written("\\begin{array}{c|c}1\\end{array}"), ["$\\begin{array}{c|c}1\\end{array}$", "2"]);
	assert.deepEqual(cells(md(table(math(`${mo("|")}${x}${mo("|")}`)))), ["|x|", "2"]);
	// Outside a table nothing needs rewriting.
	assert.equal(md(`<p>${katex("\\|x\\| |y|")}</p>`), "$\\|x\\| |y|$");
});

test("TeX cannot end its delimiters early", () => {
	assert.equal(md(`<p>${katex("\\text{if $x$}")}</p>`), "$\\text{if \\(x\\)}$");
	assert.equal(md(`<p>${katex("\\$5 $")}</p>`), "$\\$5 \\$$");
	assert.equal(md(`<p>${katex("x\\ ")}</p>`), "$x\\ $");
	assert.equal(md(`<p>${katex("a\n\n# b\n- c")}</p>`), "$a # b - c$");
	assert.equal(md(`<p>${math(x, ' alttext="a&#10;&#10;b"')}</p>`), "$a b$");
});

test("a TeX comment does not take the next line with it", () => {
	assert.equal(md(`<p>${katex("a % note\n+ b")}</p>`), "$a + b$");
	assert.equal(md(`<p>${katex("50\\% % note\nx")}</p>`), "$50\\% x$");
	assert.equal(md(`<p>${katex("\\url{a%20b}")}</p>`), "$\\url{a%20b}$");
	assert.equal(md(`<p>a ${katex("% only a note")}b</p>`), "a b");
});

test("ordinary dollar signs are unchanged", () => {
	const html = '<p>Costs $5, or $$10 for x_1.</p><p class="katex">$y$</p>';
	assert.equal(md(html), "Costs $5, or $$10 for x\\_1.\n\n$y$");
});

// --- through render() --------------------------------------------------------

const PROSE = ("<p>This paragraph is long enough, with commas, clauses, and words, " +
	"that Readability takes the article for one worth keeping.</p>").repeat(6);

const article = (body, rest = "") => `<!doctype html><meta charset="utf-8"><title>Maths</title>
<body><article>${PROSE}${body}${PROSE}</article>${rest}</body>`;

const PAGE = article(`
<h2>On ${katex("h")}</h2>
<p>Inline ${katex("E = mc^2")} here.</p>
<div>${katex("E = mc^2", { display: true })}</div>
<ul><li>Item ${katex("l")}</li></ul>
${table(katex("\\|t\\|"))}
<p>Jax ${mathjax(`<msup>${x}${two}</msup>`)} and plain ${math(frac(a, b), ' id="plain"')}.</p>
<p>Costs $5.</p>`);

const markdown = async (url, options) =>
	(await render(url, { format: "markdown", ...options })).body;

const count = (body, part) => body.split(part).length - 1;

for (const readability of [true, false]) {
	test(`render prints each formula once with readability ${readability}`, opts, async () => {
		const body = await markdown(fixtureUrl(PAGE, "maths.html"), { readability });
		for (const part of [
			"## On $h$", "Inline $E = mc^2$ here.", "\n\n$$E = mc^2$$\n\n", "Item $l$",
			"| $\\Vert t\\Vert$ | 2 |", "Jax `x^2` and plain `a/b`.", "Costs $5.",
		]) assert.equal(count(body, part), 1, `${part} in:\n${body}`);
		assert.equal(count(body, "E = mc^2"), 2, body);
		assert.doesNotMatch(body, /KATEXHTML|MATHJAXVISUAL/);
	});
}

test("--selector reads a formula named directly or through its wrapper", opts, async () => {
	const url = fixtureUrl(PAGE, "maths.html");
	for (const readability of [true, false]) {
		const read = async (selector) =>
			(await markdown(url, { selector, readability })).replace(/^# Maths\n\n/, "");
		assert.equal(await read(".katex-display math"), "$$E = mc^2$$");
		assert.equal(await read(".katex-display"), "$$E = mc^2$$");
		assert.equal(await read("#plain"), "`a/b`");
		assert.equal(await read("mjx-container"), "`x^2`");
	}
});

// The formulas sit inside the article, so Readability keeps them.
const SHADOW = article('<div id="host"></div>') + `<script>
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
	${JSON.stringify(`<p>Shadow ${katex("s % note\n+ 1")} and ${mathjax(`<msqrt>${y}</msqrt>`)} and ${katex("d", { display: true })}</p>${math(frac(a, b), ' id="inner"')}`)};
</script>`;

test("formulas in an open shadow root keep their TeX source", opts, async () => {
	const url = fixtureUrl(SHADOW, "shadow-maths.html");
	for (const readability of [true, false]) {
		const body = await markdown(url, { readability });
		for (const part of ["Shadow $s + 1$ and `√(y)` and", "$$d$$", "`a/b`"]) {
			assert.equal(count(body, part), 1, `${part} in:\n${body}`);
		}
		assert.doesNotMatch(body, /KATEXHTML|MATHJAXVISUAL/);
	}
	assert.equal(await markdown(url, { selector: "#inner", readability: false }), "`a/b`");
});

test("--include-frames writes a frame's formulas the same way", opts, async () => {
	const frame = article(`<p>Framed ${katex("f % note\n+ 1")} here.</p>`);
	const url = fixtureUrl(
		`<!doctype html><title>Outer</title><p>Outer</p><iframe srcdoc="${frame.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`,
		"framed-maths.html",
	);
	for (const readability of [true, false]) {
		const body = await markdown(url, { readability, includeFrames: true });
		assert.equal(count(body, "Framed $f + 1$ here."), 1, body);
		assert.doesNotMatch(body, /KATEXHTML/);
	}
});
