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

// --- code blocks (#268) ----------------------------------------------------

test("a plain <pre> is fenced, with its characters and spacing unchanged", () => {
	assert.equal(md(`<pre>$ make *all*</pre>`), "```\n$ make *all*\n```");
	assert.equal(
		md(`<p>Run:</p><pre>  # one\n\n\t[a] _b_ \\ &lt;c&gt;  |\n</pre><p>Done.</p>`),
		"Run:\n\n```\n  # one\n\n\t[a] _b_ \\ <c>  |\n```\n\nDone.",
	);
	// Only one trailing newline is dropped.
	assert.equal(md(`<pre>a\n\n</pre>`), "```\na\n\n```");
});

test("highlighter markup leaves only the text, and <br> breaks the line", () => {
	assert.equal(
		md(`<div><pre><span class="k">def</span> <span class="nf">f</span>():<br>    <span>pass</span><br><br>f()</pre></div>`),
		"```\ndef f():\n    pass\n\nf()\n```",
	);
	assert.equal(md(`<pre><code>a<br>b</code></pre>`), "```\na\nb\n```");
	assert.equal(md(`<pre><span></span><code>a\nb</code></pre>`), "```\na\nb\n```");
});

test("a highlighter's block per line is a line each, and its buttons are not code", () => {
	assert.equal(
		md(`<pre><code><div><span>if x:</span></div><div><span>    </span><span>y()</span></div></code><button>Copy</button></pre>`),
		"```\nif x:\n    y()\n```",
	);
	// A newline already between or inside the blocks is not doubled.
	assert.equal(
		md(`<pre><div>a</div>\n<div>b\n</div><div><span></span><br></div><div>c<br></div></pre>`),
		"```\na\nb\n\nc\n```",
	);
	assert.equal(md(`<pre><span hidden>x</span><span style="display: none">y</span>z</pre>`), "```\nz\n```");
});

test("a block that holds backtick fences gets a longer fence", () => {
	assert.equal(md("<pre>```js\nx\n```</pre>"), "````\n```js\nx\n```\n````");
	assert.equal(md("<pre>  `````\ny</pre>"), "``````\n  `````\ny\n``````");
	// Backticks inside a line close no fence.
	assert.equal(md("<pre>a ``` b</pre>"), "```\na ``` b\n```");
});

test("the language is read from the block, its <code> or its parent", () => {
	for (const [html, language] of [
		[`<pre class="language-py"><code>x</code></pre>`, "py"],
		[`<pre class="hl lang-c++"><span>x</span></pre>`, "c++"],
		[`<pre><code class="hljs language-js">x</code></pre>`, "js"],
		[`<div class="language-js"><pre>x</pre></div>`, "js"],
		[`<div class="highlight highlight-source-shell"><pre>x</pre></div>`, "shell"],
		[`<div class="highlight-text-html-basic"><pre>x</pre></div>`, "html"],
		[`<div class="language-js"><pre class="language-ts">x</pre></div>`, "ts"],
		[`<div class="lang-en"><pre>x</pre></div>`, ""],
		[`<div class="sublanguage-js"><pre class="highlight">x</pre></div>`, ""],
	]) {
		assert.equal(md(html), `\`\`\`${language}\nx\n\`\`\``, html);
	}
});

test("a <pre> in a list item or blockquote stays a fenced block there", () => {
	for (const html of [
		`<ul><li>Run:<pre>a *b*\n\n  c</pre></li></ul>`,
		`<ol><li><pre><span>a *b*</span>\n\n  c</pre></li></ol>`,
		`<blockquote><pre>a *b*\n\n  c</pre></blockquote>`,
	]) {
		const doc = domino.createDocument(marked.parse(md(html)));
		assert.equal(doc.querySelector("li pre code, blockquote pre code")?.textContent, "a *b*\n\n  c\n", html);
	}
});

test("an inline wrapper does not trim or join the fence of the <pre> inside", () => {
	for (const tag of ["span", "code-block", "details"]) {
		assert.equal(
			md(`<p>Before</p>text <${tag}><pre>    indented\nx\n</pre></${tag}> after`).replace(/ +$/gm, ""),
			"Before\n\ntext\n\n```\n    indented\nx\n```\n\nafter",
			tag,
		);
	}
});

test("a <pre> in a pipe-table cell leaves the rows and columns intact", () => {
	const body = md(`<table><tr><th>Cmd</th><th>Note</th></tr><tr><td><pre><span>a | b</span>\n  c \`d\`</pre></td><td><pre><code>e\\|f<br>g</code></pre></td></tr></table>`);
	assert.equal(body.split("\n").length, 3);
	const cells = domino.createDocument(marked.parse(body)).querySelectorAll("tbody td");
	assert.deepEqual(Array.from(cells, (cell) => cell.querySelector("code")?.textContent), ["a | b   c `d`", "e\\|f g"]);
	// A one-cell table nested in a pipe table is still flattened into its cell.
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th></tr><tr><td><table><tr><td><pre>a\nb</pre></td></tr></table></td><td>c</td></tr></table>`),
		"| A | B |\n| --- | --- |\n| `a b` | c |",
	);
});

test("a <pre> in a one-cell table is fenced: the table is unwrapped", () => {
	assert.equal(md(`<table><tr><td><pre>a *b*\nc</pre></td></tr></table>`), "```\na *b*\nc\n```");
});

test("a <pre> holding only an image keeps the image", () => {
	assert.equal(md(`<pre><img src="/d.png" alt="diagram"></pre>`), "![diagram](/d.png)");
});

// --- inline data (#270) ------------------------------------------------------

const BASE64 = `data:image/png;base64,${"iVBORw0KGgo".repeat(300)}`;
const URL_ENCODED = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h9"/></svg>')}`;

test("an image with a data: address keeps its alt text and title, not its payload", () => {
	for (const src of [BASE64, URL_ENCODED]) {
		assert.equal(md(`<p>a <img src='${src}' alt="Logo"> b</p>`), "a ![Logo](data:omitted) b");
		assert.equal(md(`<img src='${src}' alt="Logo" title="t">`), '![Logo](data:omitted "t")');
		assert.equal(md(`<p>a</p><img src='${src}'>`), "a\n\n![](data:omitted)");
	}
});

test("a link to a data: address keeps its text, not its payload", () => {
	for (const href of [BASE64, URL_ENCODED, "data:text/plain,hello%20world"]) {
		assert.equal(md(`<a href='${href}'>down <em>load</em></a>`), "[down _load_](data:omitted)");
	}
});

test("a data: scheme is recognised however the browser would read it", () => {
	for (const address of [
		"DATA:text/plain,x",
		"  DaTa:text/plain,x",
		"&#9;&#10; data:text/plain,x",
		"&#1;data:text/plain,x",
		"da&#10;ta&#9;:text/plain,x",
	]) {
		assert.equal(md(`<a href="${address}">t</a>`), "[t](data:omitted)", address);
		assert.equal(md(`<img src="${address}" alt="a">`), "![a](data:omitted)", address);
	}
});

test("data: addresses are left out of table cells and linked images", () => {
	assert.equal(
		md(`<table><tr><th><img src="${BASE64}" alt="Logo"></th><th><a href=" DATA:text/plain,x">dl</a></th></tr></table>`),
		"| ![Logo](data:omitted) | [dl](data:omitted) |\n| --- | --- |",
	);
	assert.equal(
		md(`<a href="/home"><img src="${BASE64}" alt="Logo"></a>`),
		"[![Logo](data:omitted)](/home)",
	);
	assert.equal(
		md(`<a href="  DATA:text/plain,x"><img src="/n.png" alt="n"></a>`),
		"[![n](/n.png)](data:omitted)",
	);
	assert.equal(
		md(`<a href="${URL_ENCODED.replaceAll('"', "&quot;")}"><img src="${BASE64}"></a>`),
		"[![](data:omitted)](data:omitted)",
	);
});

test("other image and link addresses convert as Turndown converts them", () => {
	const plain = new TurndownService();
	for (const address of [
		"https://example.com/a_(1).png",
		"/data:not-a-scheme",
		"./data.png",
		"metadata:x",
		"page?u=data:text/plain,x",
		"a b.png",
	]) {
		for (const html of [
			`<a href="${address}" title='say "x"'>t</a>`,
			`<img src="${address}" alt="a_b" title="t">`,
		]) {
			assert.equal(md(html), plain.turndown(html), html);
		}
	}
});

// Superscripts, subscripts, strikethrough and task checkboxes (#269).

test("superscripts and subscripts keep their own notation, and a footnote its link", () => {
	const body = md(`<p>10<sup>6</sup> H<sub>2</sub>O 106 <sup><a href="#fn">1</a></sup></p>`);
	assert.equal(body, "10<sup>6</sup> H<sub>2</sub>O 106 <sup>[1](#fn)</sup>");
	const doc = domino.createDocument(marked.parse(body));
	assert.equal(doc.querySelector("sup a")?.getAttribute("href"), "#fn");
});

test("<del>, <s> and <strike> are struck through", () => {
	for (const tag of ["del", "s", "strike"]) {
		assert.equal(md(`<p><${tag}>5</${tag}> 7</p>`), "~~5~~ 7", tag);
	}
});

test("struck text stays struck where tildes would not parse", () => {
	// `~~~5 min~~` at the start of a line would open a code fence.
	assert.equal(md(`<p><del>~5 min</del></p><p>after</p>`), "<del>~5 min</del>\n\nafter");
	assert.equal(md(`<p><s>a</s><s>b</s></p>`), "~~a~~<del>b</del>");
	assert.equal(md(`<p><del><s>once</s></del></p>`), "~~once~~");
	assert.equal(md(`<del><p>a</p><p>b</p></del>`), "<del>\n\na\n\nb\n\n</del>");
	assert.equal(md(`<del><pre>x</pre></del>`), "<del>\n\n```\nx\n```\n\n</del>");
	assert.equal(md(`<p>a<del><img></del>b</p>`), "ab");
});

test("neighboring text cannot open a fence or leave literal strike delimiters", () => {
	for (const [before, value, after] of [["~", "5", " days"], ["Was", "$5", " USD"], ["", "5", "~"]]) {
		const body = md(`<p>${before}<del>${value}</del>${after}</p><p>Next paragraph</p>`);
		const doc = domino.createDocument(marked.parse(body));
		assert.equal(doc.querySelector("del")?.textContent, value, body);
		assert.equal(doc.querySelector("p + p")?.textContent, "Next paragraph", body);
	}
});

test("a footnote inside inline code keeps its destination", () => {
	const body = md(`<code>x<sup><a href="#fn">1</a></sup></code>`);
	const link = domino.createDocument(marked.parse(body)).querySelector("code sup a");
	assert.equal(link?.getAttribute("href"), "#fn", body);
	assert.equal(link.textContent, "1");
});

test("a page attribute alone cannot mark a task", () => {
	assert.equal(md(`<ul><li data-trawl-task="x">Ordinary</li></ul>`), "-   Ordinary");
});

test("inline code with a superscript or struck text keeps both", () => {
	const body = md(`<p><code>x<sup>2</sup> <s>*a*</s> a|b</code></p>`);
	const code = domino.createDocument(marked.parse(body)).querySelector("code");
	assert.equal(code.textContent, "x2 *a* a|b");
	assert.equal(code.querySelector("sup")?.textContent, "2");
	assert.equal(code.querySelector("del")?.textContent, "*a*");
});

test("a list item with a checkbox is marked with its state", () => {
	assert.equal(
		md(`<ul><li><input type=checkbox checked> Done</li><li><label><input type=CHECKBOX>Open</label></li><li>Plain [x]</li><li>Late <input type=checkbox checked></li></ul>`),
		"-   [x] Done\n-   [ ] Open\n-   Plain \\[x\\]\n-   [x] Late",
	);
	// GFM reads these as task items.
	const body = md(`<ol><li><input type=checkbox checked> Done</li><li><input type=checkbox> Open</li></ol>`);
	const boxes = domino.createDocument(marked.parse(body)).querySelectorAll("li input");
	assert.deepEqual(Array.from(boxes, (box) => box.hasAttribute("checked")), [true, false]);
});

test("a checkbox marks only the list item that owns it", () => {
	assert.equal(
		md(`<ul><li>Parent<ul><li><input type=checkbox> Child</li></ul></li></ul><p><input type=checkbox>loose</p>`),
		"-   Parent\n    -   [ ] Child\n\nloose",
	);
	assert.match(md(`<ul><li><input type=checkbox><ul><li>child</li></ul></li></ul>`), /^- {3}\[ \]\n\s*\n {4}- {3}child$/);
});

test("the notation survives inside a pipe table", () => {
	assert.equal(
		md(`<table><tr><th>A</th><th>B</th></tr><tr><td>10<sup>6</sup> H<sub>2</sub>O <del>5</del> 7</td><td><ul><li><input type=checkbox checked> Task</li><li><input type=checkbox> Task</li></ul></td></tr></table>`),
		"| A | B |\n| --- | --- |\n| 10<sup>6</sup> H<sub>2</sub>O ~~5~~ 7 | -   [x] Task -   [ ] Task |",
	);
});

test("a data: link written inside inline code leaves its payload out", () => {
	const body = md(`<code>x<sup><a href="${BASE64}">1</a></sup></code>`);
	assert.doesNotMatch(body, /iVBOR/);
	const link = domino.createDocument(marked.parse(body)).querySelector("code sup a");
	assert.equal(link?.getAttribute("href"), "data:omitted", body);
});

test("relative addresses resolve against the page's base; others stay as written", () => {
	const convert = (html, fragments = false) =>
		markdownConverter(undefined, false, { url: "https://example.org/a/b/page", fragments }).turndown(html);
	assert.equal(
		convert(`<p><a href="../guide.html">G</a> <img src="img/a.svg" alt="A"> <a href="//cdn.test/x">P</a> <code><a href="/c">c<sup>1</sup></a></code></p>`),
		"[G](https://example.org/a/guide.html) ![A](https://example.org/a/b/img/a.svg) [P](https://cdn.test/x) <code>[c<sup>1</sup>](https://example.org/c)</code>",
	);
	const asWritten = `<p><a href="#frag">F</a> <a href="mailto:a@b.test">M</a> <a href="TEL:+1555">T</a> <a href="http://[bad">B</a> <a href="https://example.com">E</a> <img src="data:image/png;base64,AAAA" alt="D"></p>`;
	assert.equal(
		convert(asWritten),
		"[F](#frag) [M](mailto:a@b.test) [T](TEL:+1555) [B](http://[bad) [E](https://example.com) ![D](data:omitted)",
	);
	// A `<base href>` naming another address takes a fragment with it.
	assert.equal(convert(`<a href="#frag">F</a>`, true), "[F](https://example.org/a/b/page#frag)");
});

test("a summary is a bold paragraph, apart from the details body", () => {
	assert.equal(md(`<details><summary>Heading</summary>body text</details>`), "**Heading**\n\nbody text");
	assert.equal(
		md(`<p>before</p>\n<details>\n  <summary>Heading</summary>\n  body text\n</details>\n<p>after</p>`),
		"before\n\n**Heading**\n\nbody text\n\nafter",
	);
	assert.equal(md(`<details><summary><h3>Heading</h3></summary>body</details>`), "### Heading\n\nbody");
	assert.equal(md(`<details><summary>S</summary><pre>code</pre></details>`), "**S**\n\n```\ncode\n```");
});

test("definition terms are bold and definitions are list items", () => {
	assert.equal(
		md(`<dl>\n <dt>T1</dt>\n <dt><b>T2</b></dt>\n <dd>D1</dd>\n <dd>D2</dd>\n</dl>`),
		"**T1**\n\n**T2**\n\n-   D1\n\n-   D2",
	);
	// Partly bold already: asterisks would not pair up around it.
	assert.equal(md(`<dl><dt>a <b>b</b></dt></dl>`), "<strong>a **b**</strong>");
});

test("lists, code and nested definition lists stay inside their definition", () => {
	const body = md(`<dl><dt>Outer</dt><dd><ul><li>one</li></ul></dd><dd><dl><dt>Inner</dt><dd><pre>x = 1</pre>
		<dl><dt>Deepest</dt><dd>value</dd></dl></dd></dl></dd></dl>`);
	const doc = domino.createDocument(marked.parse(body));
	const items = doc.body.querySelector("ul").children;
	assert.equal(items[0].querySelector("ul > li").textContent.trim(), "one", body);
	const inner = items[1];
	assert.equal(inner.querySelector("strong").textContent, "Inner", body);
	assert.equal(inner.querySelector("ul > li > pre").textContent.trim(), "x = 1", body);
	const deepest = Array.from(inner.getElementsByTagName("p")).find((p) => p.textContent === "Deepest");
	assert.equal(deepest.nextElementSibling.textContent.trim(), "value", body);
	// Nothing fell into an indented code block on the way down.
	assert.equal(doc.querySelectorAll("pre").length, 1, body);
});

test("details and definition lists in a pipe-table cell keep the table and their structure", () => {
	const body = md(`<table><tr><th>A</th><th>B</th></tr><tr>
		<td><details><summary>S</summary>B</details></td>
		<td><dl><dt>T1</dt><dt>T2</dt><dd>D1</dd><dd>D2</dd><dt>U</dt><dd>E</dd></dl></td></tr></table>`);
	assert.equal(body, "| A | B |\n| --- | --- |\n| **S** B | **T1** **T2** : D1 : D2 **U** : E |");
});
