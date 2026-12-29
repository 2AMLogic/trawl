// A stdio MCP server that exposes trawl's renderer to agent frameworks.
//
// Two tools, deliberately: `fetch_page` (the CLI's core) and `fetch_links`
// (link extraction, kept separate so an agent can crawl without pulling whole
// page bodies into its context). Nothing here clicks, types, or navigates a
// session — trawl fetches. That is on purpose even though the CLI and
// library can `--click`: a person choosing a selector to press is one thing,
// an agent pressing whatever a page it is reading tells it to is another, so
// the agent-facing surface stays read-only. `http_auth` (#245) keeps to that:
// an HTTP Basic login for the one fetch, passed as its value, never as a file
// for the server to read — that input is the CLI's `--http-auth-file` alone.
//
// Browser lifecycle is per call: every handler goes through `render()`, which
// owns its own launch/close, exactly like the CLI does. No pooling. The one
// thing kept between calls is the content of a truncated result, in memory, so
// the rest of it can be read without another render (#271, #278).

import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	DEFAULT_MAX_SCROLLS,
	FORMATS,
	WAIT_UNTIL,
	framesOmittedNotice,
	normalizeScrollOptions,
	normalizeScrollSteps,
	render,
} from "./render.mjs";
import { normalizeHttpAuth } from "./httpauth.mjs";

// Page text routinely blows past a sane tool-result budget, so each reply
// carries at most this much of it, and the rest is read in parts (#271, #278).
// Lengths count UTF-16 code units (`String.length`), and so do positions in
// page text; a link list is read by link index instead.
export const DEFAULT_MAX_CHARS = 100000;

export function maxChars(env = process.env) {
	const raw = env.TRAWL_MCP_MAX_CHARS;
	if (raw === undefined || raw === "") return DEFAULT_MAX_CHARS;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 1) {
		throw new Error(
			`TRAWL_MCP_MAX_CHARS expects a positive number, got "${raw}"`,
		);
	}
	return Math.floor(n);
}

const isSurrogate = (code) => code >= 0xd800 && code <= 0xdfff;

// Whether position `i` falls between the two halves of one character. Out of
// range reads are NaN, so both ends of the body answer false.
function splitsPair(body, i) {
	const high = body.charCodeAt(i - 1);
	const low = body.charCodeAt(i);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

// Where the part of the page text that starts at `offset` ends. The budget
// counts code units, so the cut can land inside a surrogate pair and leave
// half a character at the end of the part: it backs off by one instead.
// Returns `offset` when not even the next character fits.
export function partEnd(body, offset, limit) {
	if (body.length - offset <= limit) return body.length;
	const end = offset + limit;
	// Not a surrogate, or the low half that completes a pair: a clean cut.
	if (!isSurrogate(body.charCodeAt(end - 1)) || splitsPair(body, end - 1)) {
		return end;
	}
	// An unpaired surrogate is better left for the next part, but not when it
	// is all this one would hold: the reader has to move on.
	return end - 1 > offset || splitsPair(body, end) ? end - 1 : end;
}

// Where the part of a link list that starts at link `offset` ends: after the
// last record that still fits whole, counting the newlines between records. A
// cut inside one can take the end off a URL and leave an address that looks
// whole but was never on the page. Returns `offset` when not even that record
// fits.
export function linkPartEnd(records, offset, limit) {
	let end = offset;
	let used = 0;
	while (end < records.length) {
		const next = used + (end > offset ? 1 : 0) + records[end].length;
		if (next > limit) break;
		used = next;
		end += 1;
	}
	return end;
}

// The length of the records joined into a body, without building it.
const joinedLength = (records) =>
	records.reduce((sum, r) => sum + r.length, Math.max(0, records.length - 1));

// The content of truncated results, kept for one server instance so reading on
// costs no render and returns the same page the first part came from. Bounded
// in both count and total length of the body and URL metadata. The least
// recently read result goes first when a new result needs room.
export const RETAINED_MAX_CHARS = 5_000_000;
export const RETAINED_MAX_RESULTS = 16;

export function createResultStore({
	maxChars = RETAINED_MAX_CHARS,
	maxResults = RETAINED_MAX_RESULTS,
} = {}) {
	// A Map iterates in insertion order: re-inserting on use keeps the least
	// recently used entry first.
	const held = new Map();
	let chars = 0;
	return {
		maxChars,
		peek(id) {
			return held.get(id);
		},
		touch(id) {
			const entry = held.get(id);
			held.delete(id);
			held.set(id, entry);
		},
		// Keep only what a continuation returns: a link list as its records
		// alone, everything else as its body. Apart from those and URLs or frame
		// labels, the renderer fields and key have fixed size bounds.
		add(id, key, { body, links, url, framesOmitted, waitUntilFallback, status, scrollsPerformed }) {
			let size = (links ? joinedLength(links) : body.length) + (url?.length ?? 0);
			for (const label of framesOmitted ?? []) size += Math.max(1, label.length);
			if (size > maxChars || maxResults < 1) return false;
			while (held.size >= maxResults || chars + size > maxChars) {
				const [oldest, entry] = held.entries().next().value;
				chars -= entry.size;
				held.delete(oldest);
			}
			const content = links ? { links } : { body };
			const result = { ...content, url, framesOmitted, waitUntilFallback, status, scrollsPerformed };
			held.set(id, { key, result, size });
			chars += size;
			return true;
		},
	};
}

// What a result was read with, the tool included, so a `result_id` answers only
// the call it came from: in particular, a result read with `http_auth` is not
// handed to a call without it, or with another login. A digest, so no password
// is kept. A boolean given as false is the same call as one that omits it.
function resultKey(name, url, { includeFrames, respectRobots, ...options }) {
	return createHash("sha256")
		.update(
			JSON.stringify([name, url, options, includeFrames === true, respectRobots === true]),
		)
		.digest("hex");
}

// Why `offset` is no place to start reading `body`, or null when it is one.
function offsetProblem(body, offset) {
	if (offset > 0 && offset >= body.length) {
		return `"offset" ${offset} is past the end: the content is ${body.length} characters long`;
	}
	if (splitsPair(body, offset)) {
		return `"offset" ${offset} falls inside a character (a UTF-16 surrogate pair); use an offset a reply gave you`;
	}
	return null;
}

// What `pagePart` needs to know to cut a result into parts. `total` and the
// offsets count what `unit` names; `length` is always in code units, the
// budget's own measure.
function textContent(body, limit) {
	return {
		unit: "characters",
		offsetsNote: "offsets count UTF-16 code units",
		total: body.length,
		length: body.length,
		slice: (start, end) => body.slice(start, end),
		end: (start) => partEnd(body, start, limit),
		offsetProblem: (offset) => offsetProblem(body, offset),
		tooSmall: (start) =>
			`TRAWL_MCP_MAX_CHARS is ${limit}, too small for the character at offset ${start}, ` +
			"which takes 2 UTF-16 code units. Set it to at least 2, or narrow the page with the `selector` argument",
		firstRange: (end, total) => `output truncated to ${end} of ${total} characters.`,
		whole: "page",
		firstAdvice: " Or raise the budget with TRAWL_MCP_MAX_CHARS, narrow the page with the " +
			"`selector` argument, or use `fetch_links` to crawl without page bodies.",
	};
}

// A link list: `href<TAB>text` records, one per link, never cut inside one.
// `records` are the ones `render()` joined into the body, and they know a link
// whose text wraps onto further lines. Without them the body's own lines stand
// in, and count such a link once per line. The advice fits either tool.
function linkContent({ body = "", links }, limit) {
	const records = links ?? (body ? body.split("\n") : []);
	return {
		unit: "links",
		offsetsNote: "offsets count links, starting at 0",
		total: records.length,
		length: joinedLength(records),
		slice: (start, end) => records.slice(start, end).join("\n"),
		end: (start) => linkPartEnd(records, start, limit),
		offsetProblem: (offset) =>
			offset > 0 && offset >= records.length
				? `"offset" ${offset} is past the end: the list is ${records.length} ` +
					`${records.length === 1 ? "link" : "links"} long`
				: null,
		tooSmall: (start) =>
			`TRAWL_MCP_MAX_CHARS is ${limit}, too small for the link at offset ${start}, ` +
			`whose record is ${records[start].length} UTF-16 code units long. Set it to at least ` +
			`${records[start].length}, or narrow the page with the \`selector\` argument`,
		whole: "list",
		firstAdvice: " Or raise the budget with TRAWL_MCP_MAX_CHARS, or narrow the page with the " +
			"`selector` argument.",
	};
}

// Which part the reply holds and, unless it is the last, the exact next call.
function partDescription(content, { name, offset, end, id }) {
	const { unit, total } = content;
	const range = `${unit} ${offset} to ${end} of ${total}`;
	if (end === total) return `${range}: this is the final part.`;
	// Page text words its first part apart; a link list names the range.
	const opening = (offset === 0 && content.firstRange?.(end, total)) || `${range}.`;
	return `${opening} To read on, call \`${name}\` with the same arguments plus "offset": ${end} ` +
		`and "result_id": "${id}" (${content.offsetsNote}).`;
}

function pagePart(content, result, { name, offset, resultId, held, results, key, limit }) {
	const { total, length } = content;
	if (resultId === undefined && length <= limit) {
		return { text: content.slice(0, total), notices: [] };
	}

	const reloaded = resultId !== undefined && !held;
	const reload = "that result_id is no longer held, so the page was fetched again";
	const problem = content.offsetProblem(offset);
	if (problem && !reloaded) throw new Error(problem);

	// If a reload invalidated the offset, offer the new snapshot from its
	// start. Check that the first part is readable before reserving a slot.
	const start = problem ? 0 : offset;
	const end = content.end(start);
	if (end === start && start < total) {
		const message = content.tooSmall(start);
		throw new Error([reloaded && reload, problem, message].filter(Boolean).join(". "));
	}

	let id = null;
	let retained = false;
	if (held) {
		id = resultId;
		results.touch(id);
		retained = true;
	} else if (length > limit) {
		id = randomBytes(8).toString("hex");
		retained = results.add(id, key, result);
	}

	let advice = "";
	if (id && !retained) {
		advice = ` This result is too large to keep within the retention limits (${results.maxChars} UTF-16 code units including URL metadata). ` +
			"Each part needs a fresh render and may differ. For one consistent copy, narrow the extraction with " +
			`\`selector\` or raise TRAWL_MCP_MAX_CHARS to fit the whole ${content.whole} in one response.`;
	} else if (reloaded && offset > 0) {
		advice = retained
			? ` For one consistent copy, pass "offset": 0 with "result_id": "${id}".`
			: ' The new content fits in one response. Call again without "offset" and "result_id" to read from the start.';
	} else if (offset === 0 && end < total) {
		advice = content.firstAdvice;
	}
	if (problem) throw new Error(`${reload}, and in the new content ${problem}.${advice}`);

	const notices = [];
	if (reloaded) {
		notices.push(
			`[trawl: reload: ${reload}. This is newly rendered content and may differ from any part you already have.]`,
		);
	}
	notices.push(`[trawl: ${partDescription(content, { name, offset, end, id })}${advice}]`);
	return {
		text: content.slice(offset, end),
		notices,
		paging: {
			offset,
			nextOffset: end < total ? end : null,
			totalLength: total,
			resultId: id,
			reloaded,
		},
	};
}

// What the renderer saw that the text alone cannot say (#232). `render()`
// reports the HTTP status, the URL the page ended at and whether the wait
// condition was downgraded, and all three were dropped here: an error page
// came back looking exactly like content, a redirect left no trace of which
// page this was, and a page read after a downgraded wait looked whole.
// `_meta` carries the raw values on every result, for a client that reads
// it; the unusual ones are repeated as one text item after the page text,
// because many clients never show `_meta` to the model. Nothing is refused
// that is returned today: an error page is still content.

// One URL as the page it names, for asking whether the page moved.
// `page.url()` is normalized (`https://example.com` comes back as
// `https://example.com/`), so a raw comparison would flag every bare origin:
// both sides go through the same parser first. The fragment is dropped,
// since it never names another document. Null for anything that does not
// parse — only a stub's URL reaches here unparsed — which adds no notice
// rather than a tool error.
function pageLocation(url) {
	if (typeof url !== "string") return null;
	try {
		const parsed = new URL(url);
		parsed.hash = "";
		return parsed.href;
	} catch {
		return null;
	}
}

// One `[trawl: …]` line per unusual thing about the load; empty for a plain
// page, which is the common case and must read exactly as it did before.
// `framesOmitted` is render()'s list of the iframes the page shows whose text
// is not in the result (#255); `format` and `includeFrames` are the call's
// own, and decide whether the line can tell the caller how to get that text.
export function loadNotices({
	requested,
	status,
	url,
	waitUntilFallback,
	framesOmitted,
	format,
	includeFrames,
}) {
	const notices = [];
	if (typeof status === "number" && status >= 400) {
		notices.push(
			`[trawl: the server answered HTTP ${status}, an error status. The page ` +
				"text is what came with it, so it may be an error page rather than " +
				"the content you asked for.]",
		);
	}
	const requestedAt = pageLocation(requested);
	const finalAt = pageLocation(url);
	if (requestedAt !== null && finalAt !== null && requestedAt !== finalAt) {
		notices.push(
			`[trawl: the page is at ${url}, not the ${requested} you asked for.]`,
		);
	}
	if (waitUntilFallback) {
		notices.push(
			`[trawl: ${waitUntilFallback.from} timed out, so the page was read at ` +
				`${waitUntilFallback.to} instead and may be incomplete. Pass ` +
				`\`wait_until\` "${waitUntilFallback.to}" with \`settle_ms\` to skip ` +
				"the wait next time.]",
		);
	}
	const frames = framesOmittedNotice(framesOmitted, {
		format,
		includeFrames,
		optIn: "`include_frames: true`",
		textFormats: '`format` "text" or "markdown"',
	});
	if (frames) notices.push(`[trawl: ${frames}]`);
	return notices;
}

// Load controls. `render()` has always accepted `waitUntil`, `settle` and
// `timeout`; only this surface's mapping and schemas were missing, so an agent
// could not reach the README's own "Pages that never go idle" recipe
// (`--wait-until domcontentloaded --settle <ms>`) and every such page waited
// out the full default timeout before the automatic retry.

// `render()`'s navigation conditions, declared in `render.mjs` next to
// `FORMATS` (it preflights `waitUntil` against them) and re-exported here so
// the existing import keeps working. The MCP surface advertises exactly these
// three — the schema enum and the rejection message both derive from this one
// list, so the two cannot drift — while `render()` and the CLI also keep
// accepting Playwright's `commit` and legacy `networkidle0`.
export { WAIT_UNTIL };

// One bound for both millisecond controls, in the spirit of
// `ROBOTS_TIMEOUT_MS`'s "one fixed, sane budget": an agent that can ask a
// stdio server for an arbitrarily long wait can hang the session. A client can
// cancel a call in flight, but not every client or agent does.
export const MAX_WAIT_MS = 600000;

// Defined once and spread into both tools. A hand-copied second definition is
// precisely how the `format` description drifted from its own enum.
const LOAD_CONTROL_PROPERTIES = {
	wait_until: {
		type: "string",
		enum: [...WAIT_UNTIL],
		// Derived from WAIT_UNTIL, like `format`'s text is from FORMATS.
		description:
			`Navigation condition to wait for: ${WAIT_UNTIL.join(", ")}. ` +
			"Defaults to networkidle, which also retries automatically with " +
			"domcontentloaded if it times out. Pass domcontentloaded together " +
			"with settle_ms for a page that holds a socket open and never goes " +
			"idle.",
	},
	settle_ms: {
		type: "number",
		minimum: 0,
		maximum: MAX_WAIT_MS,
		description:
			`Extra milliseconds to wait after navigation, 0 to ${MAX_WAIT_MS}. ` +
			"Defaults to 0. Use with wait_until=domcontentloaded to give a " +
			"client-rendered page time to paint.",
	},
	respect_robots: {
		type: "boolean",
		description:
			"Strict mode: refuse the read if robots.txt disallows the path or " +
			"cannot be fetched. Defaults to false, where robots.txt is advisory " +
			"(its Crawl-delay still applies).",
	},
	timeout_ms: {
		type: "number",
		minimum: 1,
		maximum: MAX_WAIT_MS,
		description:
			`Navigation timeout in milliseconds, 1 to ${MAX_WAIT_MS}. Defaults ` +
			"to 30000. 0 is rejected rather than read as Playwright's \"no " +
			"timeout\", which could hang this call until it is cancelled.",
	},
};

// Scroll controls, spread into both tools next to the load controls.
// Scrolling stays inside the admitted render — each step reveals content on
// the already-loaded page (a lazy loader appends more rows when it sees the
// bottom); a scroll that would open another document fails the call, the
// same way a click would.
const SCROLL_PROPERTIES = {
	scroll: {
		type: "array",
		items: { type: "string", minLength: 1 },
		description:
			'Ordered scroll steps to run on the loaded page before extraction: ' +
			'"bottom" scrolls to the page\'s current bottom (a lazy loader ' +
			"appends more rows when it sees the bottom), any other string is a " +
			"CSS selector to bring into view. Each step pauses settle_ms " +
			"afterwards. Defaults to no scrolling.",
	},
	max_scrolls: {
		type: "integer",
		minimum: 0,
		default: DEFAULT_MAX_SCROLLS,
		description:
			`Cap on scroll steps, ${DEFAULT_MAX_SCROLLS} unless raised. A ` +
			"scroll list longer than the cap is rejected before the page is " +
			"fetched.",
	},
};

// HTTP Basic auth for one fetch (#245), spread into both tools. The pair is
// the only shape: no file path, so a caller cannot have the server read a
// file of its choosing — that input is the CLI's `--http-auth-file` alone.
const HTTP_AUTH_PROPERTY = {
	http_auth: {
		type: "object",
		properties: {
			username: { type: "string" },
			password: { type: "string" },
		},
		required: ["username", "password"],
		additionalProperties: false,
		description:
			"HTTP Basic credentials for this one fetch, as " +
			'{ username, password }. They go only to the origin of `url`, and ' +
			"only when it asks; a site the page redirects to or loads from " +
			"gets nothing. Nothing is stored. A rejected login is a tool " +
			"error. The password travels in this call's arguments, which the " +
			"MCP client may keep in its transcript or logs and the model " +
			"reads: for a long-lived secret prefer the CLI's --http-auth-file.",
	},
};

const RESULT_ID = /^[0-9a-f]{16}$/;

// The continuation arguments of both tools (#271, #278). Only what `offset`
// counts differs between them.
function pagingProperties(position) {
	return {
		offset: {
			type: "integer",
			minimum: 0,
			description:
				`${position} Omit for a first read. A truncated reply gives the next ` +
				"offset: pass it with that reply's result_id and the same other " +
				"arguments.",
		},
		result_id: {
			type: "string",
			pattern: RESULT_ID.source,
			description:
				"The result_id a truncated reply gave; required with an offset " +
				"above 0. Reads on from that same render, fetching nothing. If " +
				"the server no longer holds it, the page is fetched again and " +
				"the reply says so.",
		},
	};
}

export const TOOLS = [
	{
		name: "fetch_page",
		description:
			"Render a URL in headless Chromium and return what a human would " +
			"actually see. Use this instead of a plain HTTP fetch when the page " +
			"is client-rendered and a raw fetch comes back as an empty shell.",
		inputSchema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: "Absolute URL to render (http, https, or file).",
				},
				format: {
					type: "string",
					enum: [...FORMATS],
					// Derived from FORMATS like the enum above: a hand-written list
					// here silently went stale when `markdown` was added.
					description: `Shape of the result: ${FORMATS.join(", ")}. Defaults to text.`,
				},
				selector: {
					type: "string",
					description: "CSS selector to extract instead of the whole body.",
				},
				// fetch_page alone (#287): only it can return Markdown.
				no_readability: {
					type: "boolean",
					description:
						'With format "markdown", skip the article extraction by Readability ' +
						"and convert the page, or the selector's match, as it is. " +
						"Readability can drop navigation and other content from " +
						"documentation indexes and multi-panel pages. Defaults to false. " +
						"Other formats are never filtered. Repeat it when reading on " +
						"with result_id.",
				},
				wait_for: {
					type: "string",
					description:
						"CSS selector to block on before extracting, for content that " +
						"appears after the initial paint.",
				},
				// fetch_page alone (#255): fetch_links keeps its contract.
				include_frames: {
					type: "boolean",
					description:
						"Also read the text of the page's visible iframes, with format " +
						'"text" or "markdown": each frame\'s text follows the page\'s own ' +
						"under its URL or a short label for a data: URL. Defaults to false, where those " +
						"frames are only listed in _meta.framesOmitted and named in a " +
						"notice after the page text. Reads frames the page already " +
						"loaded, and loads nothing extra.",
				},
				...pagingProperties(
					"Where to start in the page content, in UTF-16 code units from " +
						'its beginning; with format "links", the zero-based index of ' +
						"the first link to return.",
				),
				...LOAD_CONTROL_PROPERTIES,
				...SCROLL_PROPERTIES,
				...HTTP_AUTH_PROPERTY,
			},
			required: ["url"],
			additionalProperties: false,
		},
	},
	{
		name: "fetch_links",
		description:
			"Render a URL and return only its links, one per line as " +
			"'href<TAB>text'. Cheaper than fetch_page for crawling, because page " +
			"bodies never enter the context.",
		inputSchema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description: "Absolute URL to render (http, https, or file).",
				},
				selector: {
					type: "string",
					description: "CSS selector to scope link extraction to.",
				},
				...pagingProperties("The zero-based index of the first link to return."),
				...LOAD_CONTROL_PROPERTIES,
				...SCROLL_PROPERTIES,
				...HTTP_AUTH_PROPERTY,
			},
			required: ["url"],
			additionalProperties: false,
		},
	},
];

function requireString(args, key, { required = false } = {}) {
	const value = args?.[key];
	if (value === undefined || value === null) {
		if (required) throw new Error(`"${key}" is required`);
		return undefined;
	}
	if (typeof value !== "string" || value === "") {
		throw new Error(`"${key}" must be a non-empty string`);
	}
	return value;
}

// Absent (or an explicit null, matching `requireString`) means "not supplied";
// anything else must be in the advertised enum. The message is built from
// `allowed` so it cannot disagree with the schema.
function optionalEnum(args, key, allowed) {
	const value = args?.[key];
	if (value === undefined || value === null) return undefined;
	if (!allowed.includes(value)) {
		throw new Error(`"${key}" must be one of: ${allowed.join(", ")}`);
	}
	return value;
}

// The schema's `minimum`/`maximum` are advertisement only: `callTool` is
// called directly by tests and by any embedder, and nothing in
// `createServer` validates arguments against the advertised schema, so an
// unchecked value would reach `page.goto`. Enforce the same bounds here.
function optionalMs(args, key, { min, max = MAX_WAIT_MS }) {
	const value = args?.[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number") throw new Error(`"${key}" must be a number`);
	if (!Number.isFinite(value)) {
		throw new Error(`"${key}" must be a finite number`);
	}
	if (value < min) throw new Error(`"${key}" must be at least ${min}`);
	if (value > max) throw new Error(`"${key}" must be at most ${max}`);
	return value;
}

// Absent or null means "not supplied"; anything else must be a real boolean,
// so the string "false" cannot silently turn strict mode on.
function optionalBoolean(args, key) {
	const value = args?.[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") throw new Error(`"${key}" must be a boolean`);
	return value;
}

// Returns ONLY the keys the caller actually supplied. This is load-bearing:
// `render()` merges `{ ...DEFAULTS, ...options }`, and an object spread does
// not skip `undefined` values — so always setting these three would overwrite
// `waitUntil: "networkidle"` with `undefined` on every call that omits them.
// That would drop the default *and* silently disable the
// networkidle->domcontentloaded retry that this feature exists to reach.
// `selector`/`waitForSelector` may keep passing `undefined`: neither key is in
// `DEFAULTS`, so neither clobbers anything.
function loadControlsFor(args) {
	const waitUntil = optionalEnum(args, "wait_until", WAIT_UNTIL);
	// `settle_ms` accepts 0 (that is `render()`'s own default). `timeout_ms`
	// floors at 1 because Playwright reads 0 as "no timeout".
	const settle = optionalMs(args, "settle_ms", { min: 0 });
	const timeout = optionalMs(args, "timeout_ms", { min: 1 });
	const respectRobots = optionalBoolean(args, "respect_robots");
	return {
		...(respectRobots !== undefined && { respectRobots }),
		...(waitUntil !== undefined && { waitUntil }),
		...(settle !== undefined && { settle }),
		...(timeout !== undefined && { timeout }),
	};
}

// The scroll steps as given ("bottom" / CSS selector strings); an absent or
// null `scroll` is "not supplied", and values are validated here so a bad
// step is a tool error naming the step, before any render work.
function optionalScroll(args) {
	const value = args?.scroll;
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) {
		throw new Error(
			'"scroll" must be an array of "bottom" / CSS selector strings',
		);
	}
	return normalizeScrollSteps(value).map((s) => s.target);
}

function optionalScrollCount(args) {
	const value = args?.max_scrolls;
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		throw new Error('"max_scrolls" must be a non-negative integer');
	}
	return value;
}

// Same absent-keys discipline as `loadControlsFor`: nothing is set unless
// the caller supplied it. The over-cap check runs here too, via the same
// validator `render()` applies, so a bad call is rejected as a tool error
// and never reaches the page. Either control supplied maps both: the step
// list always as an array (empty when a cap alone was given — a cap without
// steps requests zero steps).
function scrollControlsFor(args) {
	const scroll = optionalScroll(args);
	const maxScrolls = optionalScrollCount(args);
	if (scroll === undefined && maxScrolls === undefined) return {};
	const { steps } = normalizeScrollOptions({ scroll, maxScrolls });
	return {
		scroll: steps.map((s) => s.target),
		...(maxScrolls !== undefined && { maxScrolls }),
	};
}

// HTTP Basic credentials (`http_auth`), mapped to render()'s `httpAuth`. The
// schema's shape is advertisement only (see `optionalMs`), so the pair is
// validated here by the renderer's own check: a bad one is a tool error
// naming the part at fault, never its content, before any render work.
function httpAuthFor(args) {
	const value = args?.http_auth;
	if (value === undefined || value === null) return {};
	return { httpAuth: normalizeHttpAuth(value, '"http_auth"') };
}

// Map an MCP tool call's arguments onto `render()`'s options. Kept separate
// from the handlers so the mapping is unit-testable without a browser.
export function renderOptionsFor(name, args = {}) {
	if (name !== "fetch_page" && name !== "fetch_links") {
		throw new Error(`Unknown tool "${name}"`);
	}
	const format =
		name === "fetch_page" ? requireString(args, "format") ?? "text" : "links";
	if (!FORMATS.includes(format)) {
		throw new Error(
			`Unknown format "${format}" (expected one of: ${FORMATS.join(", ")})`,
		);
	}
	// `include_frames` (#255) is fetch_page's alone, and like the load
	// controls is set only when supplied.
	const includeFrames = name === "fetch_page" ? optionalBoolean(args, "include_frames") : undefined;
	// `no_readability` (#287) is fetch_page's alone too. Only `true` is passed
	// on: `false` is the renderer's default, and leaving it out keeps it the
	// same call as an omitted flag for `result_id`.
	const noReadability = name === "fetch_page" && optionalBoolean(args, "no_readability") === true;
	return {
		url: requireString(args, "url", { required: true }),
		options: {
			format,
			selector: requireString(args, "selector"),
			...(name === "fetch_page" && {
				waitForSelector: requireString(args, "wait_for"),
			}),
			...(includeFrames !== undefined && { includeFrames }),
			...(noReadability && { readability: false }),
			...loadControlsFor(args),
			...scrollControlsFor(args),
			...httpAuthFor(args),
		},
	};
}

// Where in a result this call reads. Not one of `render()`'s options, so it is
// mapped apart from them, and checked before any render.
function continuationFor(args) {
	const offset = args?.offset ?? 0;
	const resultId = args?.result_id ?? undefined;
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new Error('"offset" must be a non-negative integer');
	}
	if (
		resultId !== undefined &&
		!(typeof resultId === "string" && RESULT_ID.test(resultId))
	) {
		throw new Error('"result_id" must be one a truncated reply gave (16 hex digits)');
	}
	if (offset > 0 && resultId === undefined) {
		throw new Error(
			'"offset" needs the "result_id" of the truncated reply it continues; omit "offset" to read from the start',
		);
	}
	return { offset, resultId };
}

// A single bad call must not take down the stdio server for the rest of the
// session, so every failure below comes back as a tool-level error result
// rather than a thrown exception. `deps.signal` cancels the render.
export async function callTool(name, args = {}, deps = {}) {
	const doRender = deps.render ?? render;
	const env = deps.env ?? process.env;

	try {
		const limit = maxChars(env);
		const { url, options } = renderOptionsFor(name, args);
		const { offset, resultId } = continuationFor(args);
		const results = deps.results ?? createResultStore();
		const key = resultKey(name, url, options);
		const held = resultId === undefined ? undefined : results.peek(resultId);
		if (held && held.key !== key) {
			throw new Error(
				'"result_id" is from a call to another tool or with different arguments: repeat that call, adding only "offset" and "result_id"',
			);
		}
		// A retained result is answered from memory: no render, so no request,
		// pacing wait or page-budget slot. One that is gone is an ordinary
		// render, under every rule a first read is.
		const result =
			held?.result ??
			(await doRender(url, {
				...options,
				...(deps.signal && { signal: deps.signal }),
			}));
		const content = options.format === "links"
			? linkContent(result, limit)
			: textContent(result.body ?? "", limit);
		const { text, notices: pageNotices, paging } = pagePart(content, result, {
			name,
			offset,
			resultId,
			held,
			results,
			key,
			limit,
		});
		const notices = [
			...pageNotices,
			...loadNotices({
				requested: url,
				status: result.status,
				url: result.url,
				waitUntilFallback: result.waitUntilFallback,
				framesOmitted: result.framesOmitted,
				format: options.format,
				includeFrames: options.includeFrames === true,
			}),
		];
		return {
			// The page text first and exactly as extracted. Which part of it this
			// is, and anything unusual about the load, follows as an item of its
			// own, never folded into the text, where a reader could take one for
			// the other.
			content: [
				{ type: "text", text },
				...(notices.length > 0 ? [{ type: "text", text: notices.join("\n") }] : []),
			],
			// What the renderer saw, alongside the text — the text itself
			// stays exactly the extracted content. It lives in `_meta`, the
			// spec's designated extension point: a bare top-level key is no
			// part of CallToolResult, and a client validating the result
			// strictly rejects the whole call over it (unrecognized_keys).
			_meta: {
				// How many scroll steps ran.
				scrollsPerformed: result.scrollsPerformed,
				// The main frame's HTTP status, null when there was no
				// response to read one from; the URL the page ended at, after
				// redirects; and `{ from, to }` when the wait condition was
				// downgraded, null otherwise.
				status: result.status ?? null,
				finalUrl: result.url ?? null,
				waitUntilFallback: result.waitUntilFallback ?? null,
				// Visible iframes with omitted text, identified by URL or inline
				// label (#255). Only text, markdown and html report this list.
				...(Array.isArray(result.framesOmitted) && {
					framesOmitted: result.framesOmitted,
				}),
				// Only on a part of a longer result, or a continuation (#271).
				...(paging && { paging }),
			},
		};
	} catch (err) {
		return {
			content: [{ type: "text", text: `trawl: ${err.message}` }],
			isError: true,
		};
	}
}

// `inflight`, when given, holds the promise of every call still running, so a
// shutdown can wait for them. `render`, `env` and `results` (this instance's
// retained results) go to `callTool`.
export async function createServer({
	inflight,
	render,
	env,
	results = createResultStore(),
} = {}) {
	// Imported lazily so the CLI's URL path never pays to load the SDK.
	const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
	const { CallToolRequestSchema, ListToolsRequestSchema } = await import(
		"@modelcontextprotocol/sdk/types.js"
	);
	// Read rather than `import ... with { type: "json" }`: on Node 20/22 the
	// import attribute prints an ExperimentalWarning, and an MCP server should
	// not spray anything onto a client's stderr just by starting up.
	const pkg = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	);

	const server = new Server(
		{ name: "trawl", version: pkg.version },
		{ capabilities: { tools: {} } },
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: TOOLS,
	}));
	// `extra.signal` aborts on the client's `notifications/cancelled` and when
	// the server closes; the SDK then sends no response.
	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const call = callTool(request.params.name, request.params.arguments ?? {}, {
			signal: extra.signal,
			render,
			env,
			results,
		});
		inflight?.add(call);
		try {
			return await call;
		} finally {
			inflight?.delete(call);
		}
	});

	return server;
}

// How long a shutdown waits for cancelled renders to close their browsers.
export const SHUTDOWN_GRACE_MS = 10000;

// Resolves true once every call in `inflight` has finished, false if
// `graceMs` passes first.
export async function drain(inflight, graceMs = SHUTDOWN_GRACE_MS) {
	let timer;
	const late = new Promise((resolve) => {
		timer = setTimeout(resolve, graceMs, false);
	});
	const done = Promise.allSettled(inflight).then(() => true);
	try {
		return await Promise.race([done, late]);
	} finally {
		clearTimeout(timer);
	}
}

export async function runMcpServer(argv = []) {
	if (argv.length > 0) {
		throw new Error(`mcp takes no arguments, got: ${argv.join(" ")}`);
	}

	const { StdioServerTransport } = await import(
		"@modelcontextprotocol/sdk/server/stdio.js"
	);
	const inflight = new Set();
	const server = await createServer({ inflight });
	await server.connect(new StdioServerTransport());

	// Stay up until the client hangs up or we're killed. The SDK's stdio
	// transport doesn't surface stdin EOF as a close, so watch for it too —
	// otherwise the await below never settles and Node warns on the way out.
	await new Promise((resolve) => {
		server.onclose = resolve;
		process.stdin.once("end", resolve);
		process.stdin.once("close", resolve);
	});
	// Closing aborts the signal of every call in flight, but does not wait for
	// them to close their browsers; wait here, and no longer than the grace
	// period. Exiting is the backstop: Playwright kills its browsers on exit.
	await server.close().catch(() => {});
	if (!(await drain(inflight))) process.exit(0);
	return 0;
}
