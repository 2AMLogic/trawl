// HTML to Markdown, for `-f markdown`. Turndown does the conversion; this
// module pins its options and adds the one thing it lacks: tables, which its
// defaults reduce to one paragraph per cell (#254).

import TurndownService from "turndown";

// Marks a row that is in the markup only so the spans around it resolve: it
// takes its place in the grid and is left out of the output. `--selector`
// sets it on the rows it did not match.
export const UNSELECTED_ROW = "data-trawl-unselected";

// The browser caps `colspan` here; Domino reflects whatever the page says.
const MAX_COLSPAN = 1000;

// Domino's table.rows and row.cells include descendants of nested tables.
// Keep each row's actual parent so adjacent <tbody> elements stay distinct.
function tableRows(table) {
	const children = Array.from(table.children);
	return children
		.flatMap((child) => child.localName === "tr" ? [child] : Array.from(child.children))
		.filter((row) => row.localName === "tr")
		.map((row) => ({
			selected: !row.hasAttribute(UNSELECTED_ROW),
			group: row.parentNode,
			cells: Array.from(row.children).filter(
				(cell) => cell.localName === "td" || cell.localName === "th",
			),
		}));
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
// the width of the table. Every row is walked, so that spans are counted
// against the source; a row is returned if it is selected and either has
// cells or is covered by a span from above.
function tableGrid(rows, converted) {
	const grid = [];
	let coveredUntil = [];
	let width = 0;
	rows.forEach((row, r) => {
		const { group, cells, selected } = row;
		// A zero rowspan lasts until the group changes. Track only the end
		// of each column's span, even if the declared height is enormous.
		if (group !== rows[r - 1]?.group) coveredUntil = [];
		const line = [];
		const skipCovered = () => {
			while (coveredUntil[line.length] > r) line.push("");
		};
		let offset = 0;
		for (const cell of cells) {
			skipCovered();
			if (cell === cells[0]) offset = line.length;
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
		if (!selected || line.length === 0) return;
		grid.push({ ...row, offset, line });
		width = Math.max(width, line.length);
	});
	return { grid, width };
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

function tableMarkdown(table, converted) {
	const caption = Array.from(table.children).find((child) => child.localName === "caption");
	const title = converted.get(caption);
	const { grid, width } = tableGrid(tableRows(table), converted);
	if (grid.length === 0) return title ?? "";
	// Unwrap a single cell so a page wrapped in one keeps its structure.
	const [first] = grid;
	const body = grid.length === 1 && first.cells.length === 1 && first.offset === 0
		? converted.get(first.cells[0])
		: pipeTable(grid, width);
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
