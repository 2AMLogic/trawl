// HTML to Markdown, for `-f markdown`. Turndown does the conversion; this
// module pins its options, adds the one thing it lacks: tables, which its
// defaults reduce to one paragraph per cell (#254), and leaves inline `data:`
// payloads out of images and links (#270).

import TurndownService from "turndown";

// What is written in place of a `data:` address.
const DATA_MARKER = "data:omitted";

// A `data:` scheme as the browser's URL parser reads it, once tabs and line
// breaks are dropped: in any letter case, after leading spaces and controls.
const DATA_SCHEME = /^[\x00-\x20]*data:/i;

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
				line.push(i === 0 ? cellLine(converted.get(cell)) : "");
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
				&& DATA_SCHEME.test(node.getAttribute(attribute)?.replace(/[\t\n\r]/g, "") ?? ""),
			replacement: (content, node, options) => {
				node.setAttribute(attribute, DATA_MARKER);
				return options.rules[defaultRule].replacement(content, node, options);
			},
		});
	}
	// A backtick span preserves backslashes literally. Before a pipe, adding
	// a table escape can leave an even run that GFM readers split. Use inline
	// HTML for this case, encoding punctuation so the code stays literal.
	turndown.addRule("tableCodeWithBackslashPipe", {
		filter: (node) => node.nodeName === "CODE" && node.parentNode.nodeName !== "PRE"
			&& node.textContent.includes("\\|") && node.closest("td, th"),
		replacement: (_content, node) => {
			const literal = node.textContent.replace(/[\p{P}\p{S}]/gu, (c) => `&#${c.codePointAt(0)};`);
			return `<code>${literal}</code>`;
		},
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
