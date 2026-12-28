// HTML to Markdown, for `-f markdown`. Turndown does the conversion; this
// module pins its options and adds the one thing it lacks: tables, which its
// defaults reduce to one paragraph per cell (#254).

import TurndownService from "turndown";

// Domino's table.rows and row.cells include descendants of nested tables.
// Keep each row's actual parent so adjacent <tbody> elements stay distinct.
function tableRows(table) {
	const children = Array.from(table.children);
	return children
		.flatMap((child) => child.localName === "tr" ? [child] : Array.from(child.children))
		.filter((row) => row.localName === "tr")
		.map((row) => ({
			group: row.parentNode,
			cells: Array.from(row.children).filter(
				(cell) => cell.localName === "td" || cell.localName === "th",
			),
		}))
		.filter(({ cells }) => cells.length > 0);
}

// A cell's content on one line. A pipe table cell cannot hold a line break
// (`<br>`) or a block element (`<p>`, a list, a nested table), so their
// Markdown is joined with a space; an unescaped pipe would end the cell, so
// every pipe is escaped, including the one inside a code span or a link.
function cellLine(content) {
	return content
		.replace(/[ \t]*\n+[ \t]*/g, " ")
		.replaceAll("|", "\\|")
		.trim();
}

// The rows of a table as a grid, one array of strings per row. A cell with
// `colspan` sits in its first column followed by empty ones; a cell with
// `rowspan` sits in its first row, and the rows it spans hold an empty cell
// in that column. Markdown has no merged cells, and this keeps every row
// the width of the table.
function tableGrid(rows, converted) {
	const grid = [];
	let coveredUntil = [];
	let width = 0;
	rows.forEach(({ group, cells }, r) => {
		// A zero rowspan lasts until the group changes. Track only the end
		// of each column's span, even if the declared height is enormous.
		if (group !== rows[r - 1]?.group) coveredUntil = [];
		const line = [];
		for (const cell of cells) {
			while (coveredUntil[line.length] > r) line.push("");
			const end = cell.rowSpan === 0 ? Infinity : r + cell.rowSpan;
			for (let i = 0; i < (cell.colSpan || 1); i++) {
				coveredUntil[line.length] = end;
				line.push(i === 0 ? cellLine(converted.get(cell)) : "");
			}
		}
		grid.push(line);
		width = Math.max(width, line.length);
	});
	return { grid, width };
}

const pipeRow = (cells) => `| ${cells.join(" | ")} |`;

// A table as a GFM pipe table: a header row, a delimiter row, then the body.
// Markdown requires the header, so a table without one gets an empty header
// row.
function pipeTable(rows, converted) {
	const { grid, width } = tableGrid(rows, converted);
	const lines = grid.map((line) =>
		pipeRow(line.concat(Array(width - line.length).fill(""))),
	);
	const first = rows[0];
	const header =
		first.group.localName === "thead" ||
		first.cells.every((cell) => cell.localName === "th");
	if (!header) lines.unshift(pipeRow(Array(width).fill("")));
	lines.splice(1, 0, pipeRow(Array(width).fill("---")));

	return lines.join("\n");
}

function tableMarkdown(table, converted) {
	const caption = Array.from(table.children).find((child) => child.localName === "caption");
	const title = converted.get(caption);
	const rows = tableRows(table);
	if (rows.length === 0) return title ?? "";
	// Unwrap a single cell so a page wrapped in one keeps its structure.
	const body = rows.length === 1 && rows[0].cells.length === 1
		? converted.get(rows[0].cells[0])
		: pipeTable(rows, converted);
	return [title, body].filter(Boolean).join("\n\n");
}

export function markdownConverter() {
	// Turndown's defaults are setext headings and 4-space-indented code; both
	// lose information the moment output is re-parsed, so pin the ATX/fenced
	// forms every Markdown consumer expects.
	const turndown = new TurndownService({
		headingStyle: "atx",
		codeBlockStyle: "fenced",
		bulletListMarker: "-",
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
		replacement: (_content, table) => `\n\n${tableMarkdown(table, converted)}\n\n`,
	});
	return turndown;
}
