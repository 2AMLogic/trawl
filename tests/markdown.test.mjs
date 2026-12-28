// The Markdown converter's table rule, on HTML strings directly: no browser
// needed, so every case here runs on any checkout. The same rule through
// `render()`, with and without Readability, is in tests/render.test.mjs.

import assert from "node:assert/strict";
import { test } from "node:test";
import domino from "@mixmark-io/domino";
import { marked } from "marked";
import TurndownService from "turndown";
import { markdownConverter } from "../src/markdown.mjs";

const md = (html) => markdownConverter().turndown(html);

test("a table with a header row becomes a pipe table", () => {
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>`),
		"| A | B |\n| --- | --- |\n| 1 | 2 |",
	);
	assert.equal(
		md(`<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></tbody></table>`),
		"| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |",
	);
});

test("a table without a header row gets an empty header row", () => {
	assert.equal(
		md(`<table><tbody><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>`),
		"|  |  |\n| --- | --- |\n| A | B |\n| 1 | 2 |",
	);
	// Row headers alone (`<th scope="row">`) do not make a header row.
	assert.equal(
		md(`<table><tr><th scope="row">A</th><td>1</td></tr><tr><th scope="row">B</th><td>2</td></tr></table>`),
		"|  |  |\n| --- | --- |\n| A | 1 |\n| B | 2 |",
	);
});

test("a pipe in a cell does not end the cell", () => {
	assert.equal(
		md(`<table><tr><th>Name</th><th>Cmd</th></tr><tr><td>a | b</td><td><code>x | y</code></td></tr></table>`),
		"| Name | Cmd |\n| --- | --- |\n| a \\| b | `x \\| y` |",
	);
});

test("a GFM reader recovers backslashes and pipes in code and the following cell", () => {
	for (const count of [0, 1, 2, 3]) {
		const pattern = `foo${"\\".repeat(count)}|bar`;
		const text = `${pattern} **literal** & <end>`;
		const table = `<table><tr><th>Code</th><th>Meaning</th></tr>
			<tr><td><code>${pattern} **literal** &amp; &lt;end&gt;</code></td><td>literal pipe</td></tr></table>`;
		const doc = domino.createDocument(marked.parse(md(table)));
		const cells = doc.querySelectorAll("tbody td");
		assert.deepEqual(Array.from(cells, (cell) => cell.textContent), [text, "literal pipe"]);
		assert.equal(cells[0].querySelector("code")?.textContent, text);
	}
});

test("flattening a nested table keeps its escaped pipes within the outer cell", () => {
	const table = `<table><tr><th>Examples</th><th>Meaning</th></tr><tr><td>
		<table><tr><th>Command</th></tr><tr><td><code>a|b</code></td></tr></table>
		</td><td>literal pipe</td></tr></table>`;
	const cells = domino.createDocument(marked.parse(md(table))).querySelectorAll("tbody td");
	assert.deepEqual(Array.from(cells, (cell) => cell.textContent), [
		"| Command | | --- | | a|b |",
		"literal pipe",
	]);
});

test("a line break or block element in a cell does not break the row", () => {
	assert.equal(
		md(`<table><tr><th>A</th></tr><tr><td>one<br>two</td></tr><tr><td><p>para one</p><p>para two</p></td></tr></table>`),
		"| A |\n| --- |\n| one two |\n| para one para two |",
	);
});

test("links, inline code and emphasis inside cells are kept", () => {
	assert.equal(
		md(`<table><tr><th>Link</th><th>Code</th><th>Em</th></tr><tr><td><a href="https://example.com/x?a=1&amp;b=2">ex</a></td><td><code>npm i</code></td><td><strong>bold</strong> <em>it</em></td></tr></table>`),
		"| Link | Code | Em |\n| --- | --- | --- |\n| [ex](https://example.com/x?a=1&b=2) | `npm i` | **bold** _it_ |",
	);
});

test("a colspan cell is followed by empty cells in the row", () => {
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td colspan="2">ab</td><td>c</td></tr><tr><td>a</td><td>b</td><td>c</td></tr></table>`),
		"| A | B | C |\n| --- | --- | --- |\n| ab |  | c |\n| a | b | c |",
	);
});

test("a rowspan cell sits in its first row; the rows it spans are empty there", () => {
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th></tr><tr><td rowspan="2">a</td><td>b1</td></tr><tr><td>b2</td></tr></table>`),
		"| A | B |\n| --- | --- |\n| a | b1 |\n|  | b2 |",
	);
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th><th>C</th></tr><tr><td rowspan="2" colspan="2">ab</td><td>c1</td></tr><tr><td>c2</td></tr></table>`),
		"| A | B | C |\n| --- | --- | --- |\n| ab |  | c1 |\n|  |  | c2 |",
	);
});

test("a rowspan of zero reaches the end of its own row group", () => {
	assert.equal(
		md(`<table><thead><tr><th>Team</th><th>Person</th></tr></thead>
			<tbody><tr><td rowspan="0">Blue</td><td>Al</td></tr><tr><td>Bo</td></tr><tr><td>Cy</td></tr></tbody>
			<tbody><tr><td>Red</td><td>Dee</td></tr></tbody></table>`),
		"| Team | Person |\n| --- | --- |\n| Blue | Al |\n|  | Bo |\n|  | Cy |\n| Red | Dee |",
	);
});

test("a positive rowspan stops at the next row group", () => {
	assert.equal(
		md(`<table><tbody><tr><td rowspan="99">Blue</td><td>Al</td></tr><tr><td>Bo</td></tr></tbody>
			<tbody><tr><td>Red</td><td>Cy</td></tr></tbody><tfoot><tr><td>Total</td><td>3</td></tr></tfoot></table>`),
		"|  |  |\n| --- | --- |\n| Blue | Al |\n|  | Bo |\n| Red | Cy |\n| Total | 3 |",
	);
});

test("a nested table is written as a one-line table inside its cell", () => {
	const body = md(
		`<table><tr><th>A</th></tr><tr><td><table><tr><th>x</th><th>y</th></tr><tr><td>1</td><td>2</td></tr></table></td></tr></table>`,
	);
	assert.equal(body, "| A |\n| --- |\n| \\| x \\| y \\| \\| --- \\| --- \\| \\| 1 \\| 2 \\| |");
	// Every nested cell's text is still there, on the outer row's line.
	assert.match(body, /^\| .*x.*y.*1.*2.* \|$/m);
});

test("nested cells are converted once, even inside an unwrapped table", () => {
	const converter = markdownConverter();
	let conversions = 0;
	converter.addRule("count", {
		filter: "em",
		replacement: (content) => {
			conversions++;
			return `_${content}_`;
		},
	});
	const body = converter.turndown(`<table><tr><td>
		<table><tr><th>Name</th></tr><tr><td><em>Al</em></td></tr></table>
	</td></tr></table>`);
	assert.equal(body, "| Name |\n| --- |\n| _Al_ |");
	assert.equal(conversions, 1);
});

test("a layout table becomes a pipe table, losing no text", () => {
	assert.equal(
		md(`<table role="presentation"><tr><td>nav</td><td><a href="/x">home</a></td></tr><tr><td colspan="2">body</td></tr></table>`),
		"|  |  |\n| --- | --- |\n| nav | [home](/x) |\n| body |  |",
	);
});

test("a one-cell table is unwrapped: its content keeps its structure", () => {
	assert.equal(
		md(`<table><tr><td><h2>Title</h2><p>Some <b>text</b>.</p><ul><li>a</li></ul></td></tr></table>`),
		"## Title\n\nSome **text**.\n\n-   a",
	);
});

test("a caption becomes the paragraph before the table", () => {
	assert.equal(
		md(`<table><caption>Table 1: Prices</caption><tr><th>A</th></tr><tr><td>1</td></tr></table>`),
		"Table 1: Prices\n\n| A |\n| --- |\n| 1 |",
	);
	// An empty one adds nothing.
	assert.equal(
		md(`<table><caption> </caption><tr><th>A</th></tr><tr><td>1</td></tr></table>`),
		"| A |\n| --- |\n| 1 |",
	);
});

const ROTA = `<table><tr><th>Team</th><th>Person</th></tr><tr><td colspan="2" rowspan="2">Holiday</td></tr><tr></tr><tr><td>Red</td><td>Bo</td></tr></table>`;

test("a row fully covered by a rowspan counts and is kept", () => {
	assert.equal(
		md(ROTA),
		"| Team | Person |\n| --- | --- |\n| Holiday |  |\n|  |  |\n| Red | Bo |",
	);
});

test("a colspan past the browser's limit of 1000 is capped", () => {
	for (const span of [1000, 1001, 100000]) {
		const delimiter = md(`<table><tr><td colspan="${span}">a</td></tr><tr><td>b</td></tr></table>`)
			.split("\n")[1];
		assert.equal(delimiter.split("---").length - 1, 1000, `colspan=${span}`);
	}
});

test("a caption survives a single-cell unwrap and a table with no rows", () => {
	assert.equal(
		md(`<table><caption>Monthly <em>total</em></caption><tr><td>$12</td></tr></table>`),
		"Monthly _total_\n\n$12",
	);
	assert.equal(md(`<table><caption>Monthly total</caption></table>`), "Monthly total");
});

test("a table keeps its place among the page's other blocks", () => {
	assert.equal(
		md(`<h1>Heading</h1><p>Before.</p><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table><p>After.</p>`),
		"# Heading\n\nBefore.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nAfter.",
	);
});

test("every row is as wide as the widest", () => {
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr><tr><td>1</td><td>2</td><td>3</td></tr></table>`),
		"| A | B |  |\n| --- | --- | --- |\n| 1 |  |  |\n| 1 | 2 | 3 |",
	);
});

test("a table with nothing in it converts to nothing", () => {
	assert.equal(md(`<p>x</p><table></table><table><tr></tr></table><p>y</p>`), "x\n\ny");
});

test("markup without a table converts exactly as Turndown would", () => {
	const page = `<h1>Heading</h1><p>Some <em>prose</em> with a <a href="https://example.com">link</a>.</p>
		<h2>Sub</h2><ul><li>alpha</li><li>beta</li></ul><ol><li>first</li><li>second</li></ol>
		<pre><code class="language-js">const answer = 42;</code></pre><blockquote><p>Quoted.</p></blockquote>
		<p>A | pipe, a<br>break, and an <img src="/l.png" alt="Logo">.</p>`;
	const plain = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
	});
	assert.equal(md(page), plain.turndown(page));
});
