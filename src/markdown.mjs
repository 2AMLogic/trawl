// HTML to Markdown, for `-f markdown`. Turndown does the conversion; this
// module pins its options and adds the one thing it lacks: tables, which its
// defaults reduce to one paragraph per cell (#254).

import TurndownService from "turndown";

const TABLE_SECTIONS = new Set(["thead", "tbody", "tfoot"]);

// The rows of a table that are its own, each with the section it sits in,
// in document order. Not `table.rows` and `row.cells`: Turndown parses into
// domino, whose versions of both include the rows and cells of a table
// nested inside a cell.
function tableRows(table) {
	const rows = [];
	for (const child of Array.from(table.children)) {
		if (child.localName === "tr") {
			rows.push({ row: child, section: null });
		} else if (TABLE_SECTIONS.has(child.localName)) {
			for (const row of Array.from(child.children)) {
				if (row.localName === "tr") {
					rows.push({ row, section: child.localName });
				}
			}
		}
	}
	return rows;
}

function rowCells(row) {
	return Array.from(row.children).filter(
		(cell) => cell.localName === "td" || cell.localName === "th",
	);
}

// A cell's content on one line. A pipe table cell cannot hold a line break
// (`<br>`) or a block element (`<p>`, a list, a nested table), so their
// Markdown is joined with a space; an unescaped pipe would end the cell, so
// every pipe is escaped, including the one inside a code span or a link.
function cellLine(turndown, cell) {
	return turndown
		.turndown(cell)
		.replace(/[ \t]*\n+[ \t]*/g, " ")
		.replaceAll("|", "\\|")
		.trim();
}

// The rows of a table as a grid, one array of strings per row. A cell with
// `colspan` sits in its first column followed by empty ones; a cell with
// `rowspan` sits in its first row, and the rows it spans hold an empty cell
// in that column. Markdown has no merged cells, and this keeps every row
// the width of the table.
function tableGrid(turndown, rows) {
	const grid = [];
	const spanned = new Set();
	let width = 0;
	rows.forEach(({ row }, r) => {
		const line = [];
		let c = 0;
		for (const cell of rowCells(row)) {
			while (spanned.has(`${r}:${c}`)) c++;
			while (line.length < c) line.push("");
			const columns = cell.colSpan || 1;
			line.push(cellLine(turndown, cell));
			for (let i = 1; i < columns; i++) line.push("");
			for (let i = 1; i < (cell.rowSpan || 1); i++) {
				for (let j = 0; j < columns; j++) spanned.add(`${r + i}:${c + j}`);
			}
			c += columns;
		}
		grid.push(line);
		width = Math.max(width, line.length);
	});
	return { grid, width };
}

const pipeRow = (cells) => `| ${cells.join(" | ")} |`;

// A table as a GFM pipe table: a header row, a delimiter row, then the body.
// Markdown requires the header, so a table without one gets an empty header
// row. A `<caption>` becomes the paragraph before the table. A one-cell
// table is page layout, not data (Readability unwraps those too): its
// content is returned as-is, so a page wrapped in one keeps its structure.
function tableMarkdown(turndown, table) {
	const rows = tableRows(table).filter(({ row }) => rowCells(row).length > 0);
	if (rows.length === 0) return "";
	if (rows.length === 1 && rowCells(rows[0].row).length === 1) {
		return turndown.turndown(rowCells(rows[0].row)[0]);
	}

	const { grid, width } = tableGrid(turndown, rows);
	const lines = grid.map((line) =>
		pipeRow(line.concat(Array(width - line.length).fill(""))),
	);
	const first = rows[0];
	const header =
		first.section === "thead" ||
		rowCells(first.row).every((cell) => cell.localName === "th");
	if (!header) lines.unshift(pipeRow(Array(width).fill("")));
	lines.splice(1, 0, pipeRow(Array(width).fill("---")));

	const caption = Array.from(table.children).find(
		(child) => child.localName === "caption",
	);
	const text = lines.join("\n");
	const title = caption ? turndown.turndown(caption).trim() : "";
	return title ? `${title}\n\n${text}` : text;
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
	// The rule converts each cell itself, through the same service, rather
	// than reading Turndown's conversion of the table: that has already
	// flattened the rows into one run of text.
	turndown.addRule("table", {
		filter: "table",
		replacement: (_content, table) => `\n\n${tableMarkdown(turndown, table)}\n\n`,
	});
	return turndown;
}
