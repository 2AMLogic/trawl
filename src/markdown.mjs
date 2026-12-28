// HTML to Markdown, for `-f markdown`. Turndown does the conversion; this
// module pins its options and handles tables (#254), plain `<pre>` code
// blocks (#268), and inline `data:` addresses in images and links (#270).

import TurndownService from "turndown";

// What is written in place of a `data:` address.
export const DATA_MARKER = "data:omitted";

// A `data:` scheme as the browser's URL parser reads it, once tabs and line
// breaks are dropped, in any letter case after leading spaces and controls.
// This also runs in the browser, so it cannot close over this module.
export function isDataUrl(address) {
	return /^[\x00-\x20]*data:/i.test(address?.replace(/[\t\n\r]/g, "") ?? "");
}

// The browser caps `colspan` here; Domino reflects whatever the page says.
const MAX_COLSPAN = 1000;

// Domino's table.rows and row.cells include descendants of nested tables.
// Visit the table's own groups in browser row order and keep each row's
// actual parent so adjacent <tbody> elements stay distinct.
function tableRows(table) {
	const children = Array.from(table.children);
	const groups = [
		...children.filter((child) => child.localName === "thead"),
		...children.filter((child) => child.localName === "tbody" || child.localName === "tr"),
		...children.filter((child) => child.localName === "tfoot"),
	];
	return groups
		.flatMap((group) => group.localName === "tr"
			? [group]
			: Array.from(group.children).filter((child) => child.localName === "tr"))
		.map((row) => ({
			group: row.parentNode,
			cells: Array.from(row.children).filter(
				(cell) => cell.localName === "td" || cell.localName === "th",
			),
		}));
}

// The text of a `<pre>` as its reader sees it. Highlighter markup leaves only
// its text, `<br>` is a line break, and so is the edge of a block element (some
// highlighters wrap each line in a `<div>` with no newline). Buttons and
// hidden elements are not code. render.mjs also writes this function into the
// page, so it may not close over this module.
export function preText(pre) {
	let text = "";
	let blockEnded = false;
	const append = (value) => {
		if (!value) return;
		if (blockEnded && !value.startsWith("\n") && !text.endsWith("\n")) text += "\n";
		blockEnded = false;
		text += value;
	};
	const walk = (node) => {
		for (const child of Array.from(node.childNodes)) {
			if (child.nodeType === 3) append(child.nodeValue);
			if (child.nodeType !== 1) continue;
			const name = child.localName;
			const hidden = child.hasAttribute("hidden") ||
				/(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(child.getAttribute("style") ?? "");
			if (hidden || name === "button" || name === "script" || name === "style") continue;
			if (name === "br") {
				append("\n");
				continue;
			}
			const block = name === "div" || name === "p" || name === "li" || name === "tr";
			if (block && text && !text.endsWith("\n")) text += "\n";
			walk(child);
			if (block && text) blockEnded = true;
		}
	};
	walk(pre);
	return text;
}

// The language a code block's classes name, or "". The block and its `<code>`
// come first, then its parent; `data-wrapper-class` is the parent's class,
// recorded by render.mjs before it moves or rewrites the block. `lang-` is not
// read from a parent, where it usually names the page's human language.
function preLanguage(pre) {
	const code = Array.from(pre.children).find((child) => child.localName === "code");
	const own = /(?:^|\s)(?:(?:language|lang|highlight-source)-([\w#+.-]+)|highlight-text-([\w#+]+))/;
	const parent = /(?:^|\s)(?:(?:language|highlight-source)-([\w#+.-]+)|highlight-text-([\w#+]+))/;
	const sources = [
		[pre.getAttribute("class"), own],
		[code?.getAttribute("class"), own],
		[pre.getAttribute("data-wrapper-class") ?? pre.parentNode.getAttribute?.("class"), parent],
	];
	for (const [classes, pattern] of sources) {
		const match = classes?.match(pattern);
		if (match) return match[1] ?? match[2];
	}
	return "";
}

// An inline code span holding `text`, delimited by a backtick run it lacks.
function codeSpan(text) {
	const runs = new Set(text.match(/`+/g));
	let delimiter = "`";
	while (runs.has(delimiter)) delimiter += "`";
	const space = /^`|^ .*?[^ ].* $|`$/.test(text) ? " " : "";
	return `${delimiter}${space}${text}${space}${delimiter}`;
}

// A backtick span preserves backslashes literally. Before a pipe, adding a
// table escape can leave an even run that GFM readers split. Use inline HTML
// for this case, encoding punctuation so the code stays literal.
function htmlCode(text) {
	const literal = text.replace(/[\p{P}\p{S}]/gu, (c) => `&#${c.codePointAt(0)};`);
	return `<code>${literal}</code>`;
}

// A cell's content on one line. A pipe table cell cannot hold a line break
// (`<br>`) or a block element (`<p>`, a list, a nested table), so their
// Markdown is joined with a space. Skip existing backslash escapes so a
// nested table's escaped pipes stay escaped when its rows are flattened.
function cellLine(content) {
	return content
		.replace(/[ \t]*\n+[ \t]*/g, " ")
		.replace(/\\[\s\S]|\|/g, (match) => match === "|" ? "\\|" : match)
		.trim();
}

// The rows of a table as a grid, one array of strings per row. A cell with
// `colspan` sits in its first column followed by empty ones; a cell with
// `rowspan` sits in its first row, and the rows it spans hold an empty cell
// in that column. Markdown has no merged cells, and this keeps every row
// the width of the source table. Every row contributes to its dimensions
// and spans. The output includes selected rows with cells or spans.
function tableGrid(rows, converted, selectedRows) {
	const grid = [];
	let coveredUntil = [];
	let width = 0;
	let height = 0;
	rows.forEach((row, r) => {
		const { group, cells } = row;
		// A zero rowspan lasts until the group changes. Track only the end
		// of each column's span, even if the declared height is enormous.
		if (group !== rows[r - 1]?.group) coveredUntil = [];
		const line = [];
		const skipCovered = () => {
			while (coveredUntil[line.length] > r) line.push("");
		};
		for (const cell of cells) {
			skipCovered();
			const end = cell.rowSpan === 0 ? Infinity : r + cell.rowSpan;
			const span = Math.min(cell.colSpan || 1, MAX_COLSPAN);
			for (let i = 0; i < span; i++) {
				coveredUntil[line.length] = end;
				line.push(i === 0 ? cellLine(converted.get(cell) ?? "") : "");
			}
		}
		// Columns still covered to the right of the last cell.
		for (let i = line.length; i < coveredUntil.length; i++) {
			if (coveredUntil[i] > r) while (line.length <= i) line.push("");
		}
		if (line.length === 0) return;
		height++;
		width = Math.max(width, line.length);
		if (!selectedRows || selectedRows[r]) grid.push({ ...row, line });
	});
	return { grid, width, height };
}

const pipeRow = (cells) => `| ${cells.join(" | ")} |`;

// A table as a GFM pipe table: a header row, a delimiter row, then the body.
// Markdown requires the header, so a table without one gets an empty header
// row.
function pipeTable(grid, width) {
	const lines = grid.map(({ line }) =>
		pipeRow(line.concat(Array(width - line.length).fill(""))),
	);
	const [first] = grid;
	const header =
		first.group.localName === "thead" ||
		(first.cells.length > 0 && first.cells.every((cell) => cell.localName === "th"));
	if (!header) lines.unshift(pipeRow(Array(width).fill("")));
	lines.splice(1, 0, pipeRow(Array(width).fill("---")));

	return lines.join("\n");
}

// Whether a table is one row by one column, and so unwrapped, not drawn.
function isOneCell(table) {
	const { width, height } = tableGrid(tableRows(table), new Map());
	return width === 1 && height === 1;
}

// Whether `node` ends up inside a pipe-table cell, at any depth. `oneCell`
// caches each table's shape, so a column of code blocks measures it once.
function inPipeTable(node, oneCell) {
	for (let el = node.parentNode; el; el = el.parentNode) {
		if (el.nodeName !== "TD" && el.nodeName !== "TH") continue;
		const table = el.closest("table");
		if (!table) continue;
		if (!oneCell.has(table)) oneCell.set(table, isOneCell(table));
		if (!oneCell.get(table)) return true;
	}
	return false;
}

function tableMarkdown(table, converted, selectedRows) {
	const caption = Array.from(table.children).find((child) => child.localName === "caption");
	const title = converted.get(caption);
	const { grid, width, height } = tableGrid(tableRows(table), converted, selectedRows);
	if (grid.length === 0) return title ?? "";
	// Unwrap a one-row, one-column source table so layout keeps its structure.
	const body = width === 1 && height === 1
		? converted.get(grid[0].cells[0])
		: pipeTable(grid, width);
	return [title, body].filter(Boolean).join("\n\n");
}

export function markdownConverter(selectedRows) {
	// Turndown's defaults are setext headings and 4-space-indented code; both
	// lose information the moment output is re-parsed, so pin the ATX/fenced
	// forms every Markdown consumer expects.
	const turndown = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
	});
	// A `data:` address carries the file itself, often thousands of characters
	// that mean nothing to a reader. Swap in the marker, then let Turndown's
	// own rule write the image or link, with its alt text and title.
	for (const [tag, attribute, defaultRule] of [
		["IMG", "src", "image"],
		["A", "href", "inlineLink"],
	]) {
		turndown.addRule(`${defaultRule}Data`, {
			filter: (node) => node.nodeName === tag
				&& isDataUrl(node.getAttribute(attribute)),
			replacement: (content, node, options) => {
				node.setAttribute(attribute, DATA_MARKER);
				return options.rules[defaultRule].replacement(content, node, options);
			},
		});
	}
	turndown.addRule("tableCodeWithBackslashPipe", {
		filter: (node) => node.nodeName === "CODE" && node.parentNode.nodeName !== "PRE"
			&& node.textContent.includes("\\|") && node.closest("td, th"),
		replacement: (_content, node) => htmlCode(node.textContent),
	});
	// Turndown's own rule fences only a `<pre>` whose first child is `<code>`,
	// and reads only that child. This one reads the whole block.
	const oneCell = new WeakMap();
	turndown.addRule("preBlock", {
		filter: "pre",
		replacement: (content, pre) => {
			const text = preText(pre).replace(/\n$/, "");
			// No text, but perhaps an image: keep what Turndown made of it.
			if (!text.trim()) return `\n\n${content}\n\n`;
			// A pipe-table cell cannot hold a fence, or a line break.
			if (inPipeTable(pre, oneCell)) {
				const line = text.replace(/\n/g, " ");
				return `\n\n${line.includes("\\|") ? htmlCode(line) : codeSpan(line)}\n\n`;
			}
			// Longer than any backtick fence in the block, so none closes it.
			let ticks = 2;
			for (const [, run] of text.matchAll(/^ {0,3}(`+)/gm)) ticks = Math.max(ticks, run.length);
			const fence = "`".repeat(ticks + 1);
			return `\n\n${fence}${preLanguage(pre)}\n${text}\n${fence}\n\n`;
		},
	});
	// Turndown treats a custom element, `<span>` or `<details>` as inline and
	// trims its content when the text has outer whitespace, which a code block
	// inside it does. Keep the fence on lines of its own.
	turndown.addRule("inlineAroundPre", {
		filter: (node) => !node.isBlock && node.getElementsByTagName("pre").length > 0,
		replacement: (content) => `\n\n${content}\n\n`,
	});
	// Turndown visits children first. Save each replacement before it joins
	// the cells, so nested tables need only one conversion per descendant.
	const converted = new WeakMap();
	turndown.addRule("tableContent", {
		filter: ["td", "th", "caption"],
		replacement: (content, node) => {
			converted.set(node, content.replace(/^\n+/, "").trimEnd());
			return "";
		},
	});
	turndown.addRule("table", {
		filter: "table",
		replacement: (_content, table) => {
			// A selection describes the outer table of this fragment in browser
			// row order. Tables inside its cells are converted in full.
			const selection = selectedRows && !table.parentElement.closest("table") ? selectedRows : undefined;
			return `\n\n${tableMarkdown(table, converted, selection)}\n\n`;
		},
	});
	return turndown;
}
