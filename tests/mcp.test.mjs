// Unit tests for the MCP tool handlers. These drive `callTool` directly with
// an injected `render`, so no MCP client, browser, or network is needed. The
// handful of tests that do want a real render use the shared `browserOpts`
// skip guard from tests/helpers.mjs.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { AuthRejectedError, BlockedError, render } from "../src/render.mjs";
import { createBudgetStore, HOURLY_BUDGET, parseRecord } from "../src/budget.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	DEFAULT_MAX_CHARS,
	TOOLS,
	MAX_WAIT_MS,
	RETAINED_MAX_CHARS,
	RETAINED_MAX_RESULTS,
	WAIT_UNTIL,
	callTool,
	createResultStore,
	createServer as createMcpServer,
	linkPartEnd,
	loadNotices,
	maxChars,
	partEnd,
	renderOptionsFor,
} from "../src/mcp.mjs";
import { DEFAULT_MAX_SCROLLS, WAIT_UNTIL as RENDER_WAIT_UNTIL } from "../src/render.mjs";
import {
	AWKWARD,
	assertNoValue,
	binLink,
	browserOpts as opts,
	fixtureUrl as sharedFixtureUrl,
	listen,
	runBin,
	runViaBin,
	serve,
} from "./helpers.mjs";

// The loopback page below goes through render(), which keeps its pacing and
// cooldown state in $TRAWL_STATE_DIR: point it at a throwaway directory so no
// test here ever reads or writes the real ~/.cache/trawl.
process.env.TRAWL_STATE_DIR = mkdtempSync(path.join(tmpdir(), "trawl-mcp-state-"));

// A render stub that records what it was handed and replays a canned result.
function stubRender(body = "ok") {
	const calls = [];
	const fn = async (url, options) => {
		calls.push({ url, options });
		return { body, status: 200, url };
	};
	fn.calls = calls;
	return fn;
}

const text = (result) => result.content[0].text;

// --- tool advertisement -----------------------------------------------------

test("advertises exactly fetch_page and fetch_links", () => {
	assert.deepEqual(
		TOOLS.map((t) => t.name),
		["fetch_page", "fetch_links"],
	);
});

test("both tool schemas require a url", () => {
	for (const tool of TOOLS) {
		assert.equal(tool.inputSchema.type, "object");
		assert.deepEqual(tool.inputSchema.required, ["url"]);
		assert.equal(tool.inputSchema.properties.url.type, "string");
	}
});

test("fetch_page advertises the renderer's formats", () => {
	const schema = TOOLS[0].inputSchema.properties;
	assert.deepEqual(schema.format.enum, [
		"text",
		"html",
		"links",
		"title",
		"markdown",
	]);
	assert.ok(schema.selector && schema.wait_for);
});

// --- argument mapping -------------------------------------------------------

test("fetch_page defaults to text and maps wait_for to waitForSelector", () => {
	const { url, options } = renderOptionsFor("fetch_page", {
		url: "https://example.com",
		selector: "#main",
		wait_for: ".loaded",
	});
	assert.equal(url, "https://example.com");
	assert.equal(options.format, "text");
	assert.equal(options.selector, "#main");
	assert.equal(options.waitForSelector, ".loaded");
});

test("fetch_links always renders as links", () => {
	const { options } = renderOptionsFor("fetch_links", {
		url: "https://example.com",
		selector: "nav",
	});
	assert.equal(options.format, "links");
	assert.equal(options.selector, "nav");
	assert.equal(options.waitForSelector, undefined);
});

test("rejects an unsupported format", () => {
	assert.throws(
		() => renderOptionsFor("fetch_page", { url: "u", format: "yaml" }),
		/Unknown format "yaml"/,
	);
});

test("rejects a missing url", () => {
	assert.throws(() => renderOptionsFor("fetch_page", {}), /"url" is required/);
});

test("rejects a non-string url", () => {
	assert.throws(
		() => renderOptionsFor("fetch_links", { url: 42 }),
		/"url" must be a non-empty string/,
	);
});

test("rejects an unknown tool name", () => {
	assert.throws(() => renderOptionsFor("click_button", { url: "u" }), /Unknown tool/);
});

test("fetch_links ignores a supplied format and wait_for, even invalid ones", () => {
	for (const extra of [
		{ format: "html" },
		{ format: "yaml" },
		{ format: 42 },
		{ wait_for: ".loaded" },
		{ wait_for: "" },
	]) {
		const { options } = renderOptionsFor("fetch_links", { url: "u", ...extra });
		assert.equal(options.format, "links", JSON.stringify(extra));
		assert.equal("waitForSelector" in options, false, JSON.stringify(extra));
	}
});

test("reports the first fault in reading order: tool, format, url, then selector", () => {
	assert.throws(
		() => renderOptionsFor("click_button", { url: 42, format: "yaml" }),
		/Unknown tool "click_button"/,
	);
	assert.throws(
		() => renderOptionsFor("fetch_page", { format: "yaml" }),
		/Unknown format "yaml"/,
	);
	assert.throws(
		() => renderOptionsFor("fetch_page", { url: 42, format: 42 }),
		/"format" must be a non-empty string/,
	);
	for (const name of ["fetch_page", "fetch_links"]) {
		assert.throws(() => renderOptionsFor(name, { selector: "" }), /"url" is required/, name);
		assert.throws(
			() => renderOptionsFor(name, { url: 42, selector: "" }),
			/"url" must be a non-empty string/,
			name,
		);
	}
	assert.throws(
		() => renderOptionsFor("fetch_page", { url: "u", selector: "", wait_for: "" }),
		/"selector" must be a non-empty string/,
	);
});

test("a bare call maps url, format and selector, and waitForSelector only for fetch_page", () => {
	assert.deepEqual(renderOptionsFor("fetch_page", { url: "https://example.com" }), {
		url: "https://example.com",
		options: { format: "text", selector: undefined, waitForSelector: undefined },
	});
	assert.deepEqual(renderOptionsFor("fetch_links", { url: "https://example.com" }), {
		url: "https://example.com",
		options: { format: "links", selector: undefined },
	});
});

test("callTool passes the mapped options through to render", async () => {
	const render = stubRender("hello");
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com", format: "html" },
		{ render, env: {} },
	);
	assert.equal(text(result), "hello");
	assert.equal(result.isError, undefined);
	assert.deepEqual(render.calls, [
		{
			url: "https://example.com",
			options: {
				format: "html",
				selector: undefined,
				waitForSelector: undefined,
			},
		},
	]);
});

// --- load controls: wait_until / settle_ms / timeout_ms ---------------------

test("both tools advertise the three load controls", () => {
	for (const tool of TOOLS) {
		const props = tool.inputSchema.properties;
		// Enum derived from WAIT_UNTIL, like `format`'s is from FORMATS: a
		// hand-written copy here is exactly how the format list went stale.
		assert.deepEqual(props.wait_until.enum, [...WAIT_UNTIL]);
		assert.equal(props.settle_ms.type, "number");
		assert.equal(props.settle_ms.minimum, 0);
		assert.equal(props.settle_ms.maximum, MAX_WAIT_MS);
		assert.equal(props.timeout_ms.type, "number");
		// Playwright reads 0 as "no timeout"; this surface refuses it rather
		// than letting an agent hang a stdio call with no way to cancel it.
		assert.equal(props.timeout_ms.minimum, 1);
		assert.equal(props.timeout_ms.maximum, MAX_WAIT_MS);
		assert.match(props.timeout_ms.description, /no timeout/);
	}
});

test("fetch_page maps the load controls onto render's option names", () => {
	const { options } = renderOptionsFor("fetch_page", {
		url: "https://example.com",
		wait_until: "domcontentloaded",
		settle_ms: 2000,
		timeout_ms: 45000,
	});
	assert.equal(options.waitUntil, "domcontentloaded");
	assert.equal(options.settle, 2000);
	assert.equal(options.timeout, 45000);
});

test("fetch_links maps the load controls too", () => {
	const { options } = renderOptionsFor("fetch_links", {
		url: "https://example.com",
		wait_until: "load",
		settle_ms: 500,
		timeout_ms: 1,
	});
	assert.equal(options.format, "links");
	assert.equal(options.waitUntil, "load");
	assert.equal(options.settle, 500);
	assert.equal(options.timeout, 1);
});

test("both tools advertise a boolean respect_robots, off by default", () => {
	for (const tool of TOOLS) {
		const prop = tool.inputSchema.properties.respect_robots;
		assert.equal(prop.type, "boolean", `${tool.name} respect_robots`);
		assert.match(prop.description, /advisory/);
		assert.equal(tool.inputSchema.required.includes("respect_robots"), false);
	}
});

test("respect_robots maps to respectRobots for both tools, and is absent when omitted", () => {
	for (const name of ["fetch_page", "fetch_links"]) {
		const on = renderOptionsFor(name, { url: "u", respect_robots: true });
		assert.equal(on.options.respectRobots, true, name);
		const off = renderOptionsFor(name, { url: "u", respect_robots: false });
		assert.equal(off.options.respectRobots, false, name);
		const absent = renderOptionsFor(name, { url: "u" });
		assert.equal("respectRobots" in absent.options, false, name);
		const nulled = renderOptionsFor(name, { url: "u", respect_robots: null });
		assert.equal("respectRobots" in nulled.options, false, name);
		// Never a way to turn robots handling off from the agent side.
		assert.equal("ignoreRobots" in on.options, false, name);
	}
});

test("respect_robots rejects a non-boolean rather than reading it as truthy", () => {
	for (const name of ["fetch_page", "fetch_links"]) {
		for (const value of ["false", "true", 1, 0, {}]) {
			assert.throws(
				() => renderOptionsFor(name, { url: "u", respect_robots: value }),
				/"respect_robots" must be a boolean/,
				`${name} ${JSON.stringify(value)}`,
			);
		}
	}
});

// The guard for "omitting all three leaves behaviour exactly as today".
// `render()` merges `{ ...DEFAULTS, ...options }` and an object spread does
// NOT skip `undefined`, so an always-set key would overwrite
// `waitUntil: "networkidle"` with `undefined` — making `page.goto` fall back
// to Playwright's own `load` default and silently disabling the
// networkidle->domcontentloaded retry this whole feature exists to reach.
// The keys must be absent, not present-and-undefined.
test("omitting the load controls leaves the keys absent, not undefined", () => {
	for (const name of ["fetch_page", "fetch_links"]) {
		const { options } = renderOptionsFor(name, { url: "https://example.com" });
		assert.equal("waitUntil" in options, false, `${name} set waitUntil`);
		assert.equal("settle" in options, false, `${name} set settle`);
		assert.equal("timeout" in options, false, `${name} set timeout`);
	}
});

test("a partial call sets only the load controls it was given", () => {
	const { options } = renderOptionsFor("fetch_page", {
		url: "https://example.com",
		settle_ms: 1500,
	});
	assert.equal(options.settle, 1500);
	assert.equal("waitUntil" in options, false);
	assert.equal("timeout" in options, false);
});

// Mirrors `requireString`, which treats an explicit null as "not supplied".
test("an explicit null load control counts as absent", () => {
	const { options } = renderOptionsFor("fetch_page", {
		url: "u",
		wait_until: null,
		settle_ms: null,
		timeout_ms: null,
	});
	assert.equal("waitUntil" in options, false);
	assert.equal("settle" in options, false);
	assert.equal("timeout" in options, false);
});

test("settle_ms accepts 0 and both accept exactly MAX_WAIT_MS", () => {
	const zero = renderOptionsFor("fetch_page", { url: "u", settle_ms: 0 });
	assert.equal(zero.options.settle, 0);
	const max = renderOptionsFor("fetch_page", {
		url: "u",
		settle_ms: MAX_WAIT_MS,
		timeout_ms: MAX_WAIT_MS,
	});
	assert.equal(max.options.settle, MAX_WAIT_MS);
	assert.equal(max.options.timeout, MAX_WAIT_MS);
});

test("rejects a wait_until outside the enum, naming the allowed values", () => {
	assert.throws(
		() => renderOptionsFor("fetch_page", { url: "u", wait_until: "bogus" }),
		/"wait_until" must be one of: load, domcontentloaded, networkidle/,
	);
	assert.throws(
		() => renderOptionsFor("fetch_links", { url: "u", wait_until: 42 }),
		/"wait_until" must be one of: load, domcontentloaded, networkidle/,
	);
	// render() and the CLI take Playwright's `commit` and legacy
	// `networkidle0` too (#193); this surface advertises exactly three.
	for (const extra of ["commit", "networkidle0"]) {
		assert.throws(
			() => renderOptionsFor("fetch_page", { url: "u", wait_until: extra }),
			/"wait_until" must be one of: load, domcontentloaded, networkidle/,
		);
	}
});

test("WAIT_UNTIL is render()'s list, re-exported rather than copied", () => {
	assert.ok(WAIT_UNTIL === RENDER_WAIT_UNTIL);
});

test("rejects non-numeric and out-of-range load controls on both tools", () => {
	const cases = [
		[{ settle_ms: "2000" }, /"settle_ms" must be a number/],
		[{ settle_ms: true }, /"settle_ms" must be a number/],
		[{ settle_ms: Number.NaN }, /"settle_ms" must be a finite number/],
		[
			{ settle_ms: Number.POSITIVE_INFINITY },
			/"settle_ms" must be a finite number/,
		],
		[{ settle_ms: -1 }, /"settle_ms" must be at least 0/],
		[{ settle_ms: MAX_WAIT_MS + 1 }, /"settle_ms" must be at most 600000/],
		[{ timeout_ms: 0 }, /"timeout_ms" must be at least 1/],
		[{ timeout_ms: -5 }, /"timeout_ms" must be at least 1/],
		[{ timeout_ms: MAX_WAIT_MS + 1 }, /"timeout_ms" must be at most 600000/],
		[{ timeout_ms: "30s" }, /"timeout_ms" must be a number/],
	];
	for (const [extra, pattern] of cases) {
		for (const name of ["fetch_page", "fetch_links"]) {
			assert.throws(
				() => renderOptionsFor(name, { url: "u", ...extra }),
				pattern,
				`${name} accepted ${JSON.stringify(extra)}`,
			);
		}
	}
});

test("a rejected load control is a tool error and never reaches render", async () => {
	const render = stubRender("body");
	const bad = [
		{ wait_until: "bogus" },
		{ settle_ms: -1 },
		{ settle_ms: "2000" },
		{ settle_ms: Number.NaN },
		{ timeout_ms: 0 },
		{ timeout_ms: MAX_WAIT_MS + 1 },
	];
	for (const extra of bad) {
		for (const name of ["fetch_page", "fetch_links"]) {
			const result = await callTool(name, { url: "u", ...extra }, { render, env: {} });
			assert.equal(result.isError, true, `${name} ${JSON.stringify(extra)}`);
		}
	}
	assert.equal(render.calls.length, 0);

	// ...and the server still serves the next, valid call.
	const good = await callTool(
		"fetch_page",
		{ url: "u", wait_until: "domcontentloaded", settle_ms: 2000 },
		{ render, env: {} },
	);
	assert.equal(good.isError, undefined);
	assert.equal(text(good), "body");
	assert.deepEqual(render.calls, [
		{
			url: "u",
			options: {
				format: "text",
				selector: undefined,
				waitForSelector: undefined,
				waitUntil: "domcontentloaded",
				settle: 2000,
			},
		},
	]);
});

// --- scroll controls: scroll / max_scrolls -----------------------------------

test("both tools advertise the scroll controls", () => {
	for (const tool of TOOLS) {
		const props = tool.inputSchema.properties;
		assert.equal(props.scroll.type, "array");
		assert.deepEqual(props.scroll.items, { type: "string", minLength: 1 });
		assert.match(props.scroll.description, /bottom/);
		assert.equal(props.max_scrolls.type, "integer");
		assert.equal(props.max_scrolls.minimum, 0);
		assert.equal(props.max_scrolls.default, DEFAULT_MAX_SCROLLS);
	}
});

test("maps scroll and max_scrolls onto render's option names", () => {
	for (const name of ["fetch_page", "fetch_links"]) {
		const { options } = renderOptionsFor(name, {
			url: "https://example.com",
			scroll: ["bottom", "#more"],
			max_scrolls: 5,
		});
		assert.deepEqual(options.scroll, ["bottom", "#more"]);
		assert.equal(options.maxScrolls, 5);
	}
});

// Same absent-keys discipline as the load controls above.
test("omitting the scroll controls leaves the keys absent, not undefined", () => {
	for (const name of ["fetch_page", "fetch_links"]) {
		const { options } = renderOptionsFor(name, { url: "https://example.com" });
		assert.equal("scroll" in options, false, `${name} set scroll`);
		assert.equal("maxScrolls" in options, false, `${name} set maxScrolls`);
	}
});

// Mirrors `requireString`, which treats an explicit null as "not supplied".
test("an explicit null scroll control counts as absent", () => {
	const { options } = renderOptionsFor("fetch_page", {
		url: "u",
		scroll: null,
		max_scrolls: null,
	});
	assert.equal("scroll" in options, false);
	assert.equal("maxScrolls" in options, false);
});

// "A cap alone requests zero steps": max_scrolls without scroll is valid and
// maps to an empty step list with that cap.
test("a cap alone maps through with zero steps", () => {
	const { options } = renderOptionsFor("fetch_page", { url: "u", max_scrolls: 0 });
	assert.deepEqual(options.scroll, []);
	assert.equal(options.maxScrolls, 0);
});

test("rejects malformed scroll input, naming the allowed shapes", () => {
	const cases = [
		[{ scroll: "bottom" }, /"scroll" must be an array/],
		[{ scroll: [42] }, /scroll step 1/],
		[{ scroll: [""] }, /scroll step 1/],
		[{ scroll: [null] }, /scroll step 1/],
		[{ max_scrolls: -1 }, /"max_scrolls" must be a non-negative integer/],
		[{ max_scrolls: 1.5 }, /"max_scrolls" must be a non-negative integer/],
		[{ max_scrolls: "3" }, /"max_scrolls" must be a non-negative integer/],
		// Over the default cap of 3: rejected here, before any render work.
		[
			{ scroll: ["bottom", "bottom", "bottom", "bottom"] },
			/maxScrolls is 3/,
		],
	];
	for (const [extra, pattern] of cases) {
		for (const name of ["fetch_page", "fetch_links"]) {
			assert.throws(
				() => renderOptionsFor(name, { url: "u", ...extra }),
				pattern,
				`${name} accepted ${JSON.stringify(extra)}`,
			);
		}
	}
});

test("a rejected scroll control is a tool error and never reaches render", async () => {
	const render = stubRender("body");
	const bad = [
		{ scroll: "bottom" },
		{ scroll: [42] },
		{ scroll: ["bottom", "bottom", "bottom", "bottom"] },
		{ max_scrolls: -1 },
	];
	for (const extra of bad) {
		for (const name of ["fetch_page", "fetch_links"]) {
			const result = await callTool(name, { url: "u", ...extra }, { render, env: {} });
			assert.equal(result.isError, true, `${name} ${JSON.stringify(extra)}`);
		}
	}
	assert.equal(render.calls.length, 0);

	// ...and the server still serves the next, valid call.
	const good = await callTool(
		"fetch_page",
		{ url: "u", scroll: ["bottom"], max_scrolls: 2 },
		{ render, env: {} },
	);
	assert.equal(good.isError, undefined);
	assert.equal(text(good), "body");
	assert.deepEqual(render.calls, [
		{
			url: "u",
			options: {
				format: "text",
				selector: undefined,
				waitForSelector: undefined,
				scroll: ["bottom"],
				maxScrolls: 2,
			},
		},
	]);
});

test("reports scrollsPerformed in _meta alongside the text, for both tools", async () => {
	const calls = [];
	const render = async (url, options) => {
		calls.push({ url, options });
		return { body: "extracted", status: 200, url, scrollsPerformed: 2 };
	};
	const page = await callTool(
		"fetch_page",
		{ url: "u", scroll: ["bottom", "bottom"] },
		{ render, env: {} },
	);
	assert.equal(page.isError, undefined);
	assert.equal(text(page), "extracted");
	assert.equal(page.content.length, 1, "the count never enters the text");
	assert.equal(page._meta.scrollsPerformed, 2);

	const links = await callTool(
		"fetch_links",
		{ url: "u", scroll: ["bottom"], max_scrolls: 1 },
		{ render, env: {} },
	);
	assert.equal(text(links), "extracted");
	assert.equal(links._meta.scrollsPerformed, 2);
	assert.equal(calls.length, 2);
	// A client validating CallToolResult strictly accepts both results: the
	// count lives in the spec's `_meta` extension point. As an undocumented
	// top-level key it failed strict validation with `unrecognized_keys`,
	// which rejects the whole tool call.
	assert.doesNotThrow(() => CallToolResultSchema.strict().parse(page));
	assert.doesNotThrow(() => CallToolResultSchema.strict().parse(links));
});

// --- http_auth: HTTP Basic credentials for one fetch (#245) -----------------
//
// The mapping and the error paths run on a stub; the last test renders a
// loopback server that is behind HTTP Basic auth for real.

const SECRET = AWKWARD;
const ENCODED = Buffer.from(`alice:${SECRET}`, "utf8").toString("base64");
const noCredential = (...haystacks) => {
	for (const h of haystacks) assert.ok(!h.includes(ENCODED), "the Authorization value is in the output");
	assertNoValue(haystacks, SECRET);
};

test("both tools advertise http_auth as { username, password }, and no file to read", () => {
	for (const tool of TOOLS) {
		const prop = tool.inputSchema.properties.http_auth;
		assert.ok(prop, `${tool.name} has no http_auth`);
		assert.equal(prop.type, "object");
		assert.deepEqual(Object.keys(prop.properties), ["username", "password"]);
		assert.deepEqual(prop.required, ["username", "password"]);
		assert.equal(prop.additionalProperties, false);
		// The password is carried in the call, so the schema says where it
		// travels and that a client may keep it; the only input is the pair,
		// never a path for the server to open.
		assert.match(prop.description, /travels in this call's arguments/);
		assert.match(prop.description, /transcript or logs/);
		assert.match(prop.description, /--http-auth-file/);
		for (const key of Object.keys(tool.inputSchema.properties)) {
			assert.doesNotMatch(key, /file|path/, `${tool.name}.${key}`);
		}
	}
});

test("http_auth maps onto httpAuth for both tools, and is absent when omitted or null", () => {
	const httpAuth = { username: "alice", password: SECRET };
	for (const name of ["fetch_page", "fetch_links"]) {
		const { options } = renderOptionsFor(name, { url: "https://example.com", http_auth: httpAuth });
		assert.deepEqual(options.httpAuth, httpAuth, name);
		assert.deepEqual(Object.keys(options.httpAuth), ["username", "password"]);
		for (const args of [{ url: "https://example.com" }, { url: "https://example.com", http_auth: null }]) {
			assert.equal("httpAuth" in renderOptionsFor(name, args).options, false, `${name} ${JSON.stringify(args)}`);
		}
	}
});

test("callTool hands httpAuth to render(), and its result and _meta carry no credential", async () => {
	const render = stubRender("Behind Basic auth");
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com", http_auth: { username: "alice", password: SECRET } },
		{ render, env: {} },
	);
	assert.equal(result.isError, undefined);
	assert.equal(text(result), "Behind Basic auth");
	assert.deepEqual(render.calls[0].options.httpAuth, { username: "alice", password: SECRET });
	noCredential(JSON.stringify(result));
	assert.doesNotThrow(() => CallToolResultSchema.strict().parse(result));
});

test("a malformed http_auth is a tool error naming the part, never the value, and never reaches render", async () => {
	const render = stubRender();
	const bad = [
		[SECRET, /"http_auth" expects \{ username, password \}/],
		[{ username: "alice" }, /"http_auth": password must be a string/],
		[{ username: 7, password: SECRET }, /"http_auth": username must be a string/],
		[{ username: "alice", password: `${SECRET}\n` }, /"http_auth": password contains a control character/],
		[{ username: "", password: "" }, /"http_auth" needs a username or a password/],
		[{ username: "al:ice", password: SECRET }, /"http_auth": username must not contain ":"/],
	];
	for (const [httpAuth, expected] of bad) {
		for (const name of ["fetch_page", "fetch_links"]) {
			const result = await callTool(name, { url: "https://example.com", http_auth: httpAuth }, { render, env: {} });
			assert.equal(result.isError, true, `${name}: ${JSON.stringify(httpAuth)}`);
			assert.match(text(result), expected, `${name}: ${JSON.stringify(httpAuth)}`);
			noCredential(JSON.stringify(result));
		}
	}
	assert.equal(render.calls.length, 0);
});

test("a rejected login is a tool error on both tools, free of the credential", async () => {
	const boom = async () => {
		throw new AuthRejectedError({ url: "https://example.com/page", origin: "https://example.com" });
	};
	for (const name of ["fetch_page", "fetch_links"]) {
		const result = await callTool(
			name,
			{ url: "https://example.com/page", http_auth: { username: "alice", password: SECRET } },
			{ render: boom, env: {} },
		);
		assert.equal(result.isError, true, name);
		assert.match(text(result), /^trawl: the site rejected the HTTP Basic credentials \(HTTP 401 from https:\/\/example\.com\)/);
		assert.equal(result.content.length, 1, "no page text beside the error");
		noCredential(JSON.stringify(result));
	}
});

// A loopback server behind HTTP Basic auth: only a request carrying the
// credential is served, anything else gets a 401 challenge.
async function basicAuthServer() {
	const token = `Basic ${ENCODED}`;
	const hits = [];
	const server = createServer((req, res) => {
		hits.push(req.headers.authorization ?? null);
		if (req.headers.authorization !== token) {
			res.writeHead(401, { "www-authenticate": 'Basic realm="mcp test"', "content-type": "text/html" });
			res.end("<!doctype html><title>401</title><body><h1>Unauthorized</h1></body>");
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end('<!doctype html><title>Gated</title><body><h1>Behind Basic auth</h1><a href="/next">Next</a></body>');
	});
	const { origin, close } = await listen(server);
	return { origin, hits, close };
}

test("fetch_page and fetch_links read a page behind HTTP Basic auth with http_auth; a wrong password is a tool error", opts, async () => {
	const site = await basicAuthServer();
	try {
		const page = await callTool("fetch_page", {
			url: `${site.origin}/page`,
			http_auth: { username: "alice", password: SECRET },
		});
		assert.equal(page.isError, undefined, text(page));
		assert.match(text(page), /Behind Basic auth/);
		assert.equal(page._meta.status, 200);
		assert.equal(page.content.length, 1);

		const links = await callTool("fetch_links", {
			url: `${site.origin}/page`,
			http_auth: { username: "alice", password: SECRET },
		});
		assert.equal(links.isError, undefined, text(links));
		assert.match(text(links), new RegExp(`^${site.origin.replaceAll(".", "\\.")}/next\tNext`));
		noCredential(JSON.stringify(page), JSON.stringify(links));
		// Per fetch, robots.txt then the page, each challenged and then
		// credentialed: two fetches, four pairs.
		const token = `Basic ${ENCODED}`;
		assert.deepEqual(site.hits, [null, token, null, token, null, token, null, token]);

		site.hits.length = 0;
		const rejected = await callTool("fetch_links", {
			url: `${site.origin}/page`,
			http_auth: { username: "alice", password: "not-it" },
		});
		assert.equal(rejected.isError, true);
		assert.match(text(rejected), /rejected the HTTP Basic credentials \(HTTP 401 from/);
		noCredential(JSON.stringify(rejected));
		// The wrong credential went out the same way, once per request, and
		// the refusal came back as an error, not as the 401 page's text.
		const wrong = `Basic ${Buffer.from("alice:not-it").toString("base64")}`;
		assert.deepEqual(site.hits, [null, wrong, null, wrong]);
	} finally {
		await site.close();
	}
});

// --- truncation -------------------------------------------------------------

test("leaves a body inside the budget alone", () => {
	assert.equal(partEnd("short", 0, 100), 5);
	assert.equal(partEnd("exact", 0, 5), 5);
});

test("truncates with a notice naming both lengths", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "u" },
		{ render: stubRender("x".repeat(50)), env: { TRAWL_MCP_MAX_CHARS: "10" } },
	);
	assert.equal(text(result), "x".repeat(10));
	const said = result.content[1].text;
	assert.match(said, /truncated to 10 of 50 characters/);
	assert.match(said, /TRAWL_MCP_MAX_CHARS/);
	assert.match(said, /fetch_links/);
});

test("maxChars defaults, honours the env override, and rejects garbage", () => {
	assert.equal(maxChars({}), DEFAULT_MAX_CHARS);
	assert.equal(maxChars({ TRAWL_MCP_MAX_CHARS: "" }), DEFAULT_MAX_CHARS);
	assert.equal(maxChars({ TRAWL_MCP_MAX_CHARS: "25" }), 25);
	assert.throws(
		() => maxChars({ TRAWL_MCP_MAX_CHARS: "nope" }),
		/expects a positive number/,
	);
	assert.throws(() => maxChars({ TRAWL_MCP_MAX_CHARS: "0" }), /positive number/);
});

test("a body over budget comes back truncated, not cut silently", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com" },
		{ render: stubRender("y".repeat(500)), env: { TRAWL_MCP_MAX_CHARS: "20" } },
	);
	assert.equal(result.isError, undefined);
	assert.equal(text(result), "y".repeat(20));
	assert.match(result.content[1].text, /truncated to 20 of 500 characters/);
});

test("an embedded image no longer pushes markdown page text past the budget", opts, async () => {
	const image = `data:image/png;base64,${"iVBORw0KGgo".repeat(300)}`;
	const site = await serve({
		"/page": `<!doctype html><title>Logo</title><body><img src="${image}" alt="Logo"><p>The last line of the page.</p></body>`,
	});
	try {
		const fetch = (format) =>
			callTool(
				"fetch_page",
				{ url: `${site.origin}/page`, format },
				{ env: { TRAWL_MCP_MAX_CHARS: "500" } },
			);

		// The markup is over the budget only because of the image.
		assert.match((await fetch("html")).content[1].text, /truncated to 500 of /);

		const result = await fetch("markdown");
		assert.equal(result.content.length, 1, "nothing was truncated");
		const markdown = text(result);
		assert.doesNotMatch(markdown, /iVBOR/);
		assert.match(markdown, /!\[Logo\]\(data:omitted\)/);
		assert.match(markdown, /The last line of the page\.$/);
	} finally {
		await site.close();
	}
});

// A `fetch_links` stub built the way `render()` builds its result: `body` is
// the records joined, and the records come back beside it.
function stubLinks(links) {
	const body = links.join("\n");
	return async (url) => ({ body, links, status: 200, url });
}

const budget = (chars) => ({ TRAWL_MCP_MAX_CHARS: String(chars) });

const LINKS = [
	"https://example.com/a\tA",
	"https://example.com/reports/2026/q1\tQ1 report",
	"https://example.com/c\tC",
];

test("a long link list is cut after a whole link, and the notice counts links apart from the content", async () => {
	// Room for the first link and the start of the second's URL, where a cut
	// at the limit left `https://example.com/repo` — an address that was
	// never on the page.
	for (const [name, args] of [["fetch_links", {}], ["fetch_page", { format: "links" }]]) {
		const result = await callTool(
			name,
			{ url: "u", ...args },
			{ render: stubLinks(LINKS), env: budget(LINKS[0].length + 10) },
		);
		assert.equal(result.isError, undefined, name);
		assert.equal(text(result), LINKS[0], name);
		const said = result.content[1].text;
		assert.match(said, /^\[trawl: links 0 to 1 of 3\. To read on, call/, name);
		assert.ok(said.includes(`call \`${name}\` with the same arguments plus "offset": 1 and "result_id": "`), said);
		assert.match(said, /TRAWL_MCP_MAX_CHARS/, name);
		assert.match(said, /selector/, name);
		assert.doesNotMatch(said, name === "fetch_page" ? /fetch_links/ : /fetch_page/);
		assert.deepEqual(result._meta.paging, {
			offset: 0,
			nextOffset: 1,
			totalLength: 3,
			resultId: result._meta.paging.resultId,
			reloaded: false,
		});
		assert.match(result._meta.paging.resultId, /^[0-9a-f]{16}$/);
	}
});

test("a part's budget counts the newlines between records, to the exact unit", async () => {
	const two = LINKS[0].length + 1 + LINKS[1].length;
	for (const [limit, expected] of [[two, 2], [two - 1, 1]]) {
		const result = await callTool("fetch_links", { url: "u" }, { render: stubLinks(LINKS), env: budget(limit) });
		assert.equal(text(result), LINKS.slice(0, expected).join("\n"), `limit ${limit}`);
		assert.equal(result._meta.paging.nextOffset, expected, `limit ${limit}`);
	}
	assert.equal(linkPartEnd(LINKS, 0, two), 2);
	assert.equal(linkPartEnd(LINKS, 0, two - 1), 1);
	assert.equal(linkPartEnd(LINKS, 1, LINKS[1].length - 1), 1);
	assert.equal(linkPartEnd([], 0, 1), 0);
});

test("a link list that arrived without its records is read a whole line at a time", async () => {
	const result = await callTool(
		"fetch_links",
		{ url: "u" },
		{
			render: stubRender(LINKS.join("\n")),
			env: budget(LINKS[0].length + 10),
		},
	);
	assert.equal(text(result), LINKS[0]);
	assert.equal(result._meta.paging.totalLength, 3);
});

test("truncated page text never ends in half a surrogate pair", async () => {
	const over = (body, chars) =>
		callTool(
			"fetch_page",
			{ url: "u" },
			{ render: stubRender(body), env: budget(chars) },
		);

	// The limit lands between the two halves of an emoji, and on a low half
	// that had no high half to begin with.
	for (const body of ["ab\u{1F600}cd", "ab\uDE00cd"]) {
		const result = await over(body, 3);
		assert.equal(text(result), "ab");
		assert.match(
			result.content[1].text,
			new RegExp(`^\\[trawl: output truncated to 2 of ${body.length} characters\\.`),
		);
	}

	// A pair that fits is kept whole.
	assert.equal(text(await over("ab\u{1F600}cd", 4)), "ab\u{1F600}");
});

test("output within the budget comes back as is, from both tools", async () => {
	const links = [
		"https://example.com/a\tFirst line\nsecond line",
		"https://example.com/b\tB",
	];
	const body = links.join("\n");
	const cases = [
		["fetch_links", {}, stubLinks(links)],
		["fetch_page", { format: "links" }, stubLinks(links)],
		["fetch_page", {}, stubRender(body)],
	];
	for (const [name, args, render] of cases) {
		const result = await callTool(
			name,
			{ url: "u", ...args },
			{ render, env: budget(body.length) },
		);
		assert.equal(text(result), body, name);
	}
});

// --- reading the rest of a truncated page (#271) ----------------------------

// A render stub whose page changes on every call, so content from memory and
// content from a fresh render cannot pass for each other.
function changingRender(bodyFor = (n) => `${n}`.repeat(25)) {
	const calls = [];
	const fn = async (url, options) => {
		calls.push({ url, options });
		return { body: bodyFor(calls.length, options), status: 200, url };
	};
	fn.calls = calls;
	return fn;
}

// One `trawl mcp` server instance, driven through a real MCP client.
async function withMcp(options, run) {
	const server = await createMcpServer(options);
	const client = new Client({ name: "test", version: "0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
	try {
		await run((args, name = "fetch_page") => client.callTool({ name, arguments: args }));
	} finally {
		await client.close();
	}
}

// The next call as the reply spells it out to a client that reads only text.
function advertised(result) {
	const m = /"offset": (\d+) and "result_id": "([0-9a-f]{16})"/.exec(result.content[1]?.text ?? "");
	return m && { offset: Number(m[1]), result_id: m[2] };
}

// Follow the advertised positions from a first read to the final part.
async function readAll(call, args) {
	const parts = [await call(args)];
	let next = advertised(parts[0]);
	while (next) {
		const part = await call({ ...args, ...next });
		assert.ok(!part.isError, part.content[0].text);
		parts.push(part);
		const after = advertised(part);
		if (after) assert.ok(after.offset > next.offset, "the position must advance");
		next = after;
	}
	return parts;
}

const joined = (parts) => parts.map(text).join("");

// Whitespace at the cuts, blank lines, text that looks like trawl's own
// notice, and emoji that cross a nominal cut.
const OVERSIZED =
	"  lead \n\n[trawl: not a notice]\n\t\u{1F642}ab\u{1F642}\u{1F642} tail  \n\n";

test("both tools advertise offset and result_id", () => {
	for (const tool of TOOLS) {
		const { offset, result_id } = tool.inputSchema.properties;
		assert.equal(offset.type, "integer", tool.name);
		assert.equal(offset.minimum, 0, tool.name);
		assert.equal(result_id.type, "string", tool.name);
		assert.equal(result_id.pattern, "^[0-9a-f]{16}$", tool.name);
	}
	const [page, links] = TOOLS.map((t) => t.inputSchema.properties.offset.description);
	assert.match(page, /UTF-16 code units/);
	assert.match(page, /format "links".*zero-based index/);
	assert.match(links, /zero-based index/);
});

test("following the advertised positions reproduces the content exactly, from one render", async () => {
	for (let limit = 2; limit <= OVERSIZED.length; limit++) {
		const render = changingRender(() => OVERSIZED);
		await withMcp({ render, env: budget(limit) }, async (call) => {
			const parts = await readAll(call, { url: "https://example.com/" });
			assert.equal(joined(parts), OVERSIZED, `limit ${limit}`);
			let offset = 0;
			for (const [i, part] of parts.entries()) {
				const last = i === parts.length - 1;
				assert.ok(text(part).length <= limit);
				// Neither end of a part is half of a character.
				assert.doesNotMatch(text(part), /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
				if (limit < OVERSIZED.length) {
					const end = offset + text(part).length;
					assert.deepEqual(part._meta.paging, {
						offset,
						nextOffset: last ? null : end,
						totalLength: OVERSIZED.length,
						resultId: parts[0]._meta.paging.resultId,
						reloaded: false,
					});
					assert.equal(/this is the final part/.test(part.content[1].text), last);
					offset = end;
				}
			}
		});
		assert.equal(render.calls.length, 1, `limit ${limit}`);
	}
});

test("a read that fits is unchanged: one item and no paging", async () => {
	const result = await callTool("fetch_page", { url: "u" }, { render: stubRender("abc"), env: budget(3) });
	assert.deepEqual(result.content, [{ type: "text", text: "abc" }]);
	assert.equal(result._meta.paging, undefined);
});

test("a continuation carries the first read's load metadata and notices", async () => {
	let calls = 0;
	const render = async (url) => {
		calls++;
		return {
			body: "0123456789",
			status: 404,
			url: `${url}moved`,
			waitUntilFallback: { from: "networkidle", to: "domcontentloaded" },
			scrollsPerformed: 2,
			framesOmitted: ["https://example.com/frame"],
		};
	};
	await withMcp({ render, env: budget(4) }, async (call) => {
		const [first, second] = await readAll(call, { url: "https://example.com/" });
		const { paging: _a, ...meta } = first._meta;
		const { paging: _b, ...later } = second._meta;
		assert.deepEqual(later, meta);
		const loadLines = (r) => r.content[1].text.split("\n").slice(1);
		assert.equal(loadLines(first).length, 4);
		assert.deepEqual(loadLines(second), loadLines(first));
	});
	assert.equal(calls, 1);
});

test("interleaved reads of one URL with different options each return their own content", async () => {
	const render = changingRender((n, o) => `${o.selector ?? "body"}:${n}:`.repeat(4));
	await withMcp({ render, env: budget(7) }, async (call) => {
		const url = "https://example.com/";
		const variants = [{ url }, { url, selector: "#a" }, { url, selector: "#b" }, { url }];
		const firsts = [];
		for (const args of variants) firsts.push(await call(args));
		for (const [i, args] of variants.entries()) {
			const parts = [firsts[i]];
			for (let next = advertised(parts[0]); next; next = advertised(parts.at(-1))) {
				parts.push(await call({ ...args, ...next }));
			}
			assert.equal(joined(parts), `${args.selector ?? "body"}:${i + 1}:`.repeat(4));
		}
	});
	assert.equal(render.calls.length, 4);
});

test("a result_id answers only the arguments it came from, so a login's content stays with the login", async () => {
	const render = changingRender((n, o) => (o.httpAuth ? "secret".repeat(5) : "public".repeat(5)));
	const url = "https://example.com/";
	const http_auth = { username: "u", password: "right" };
	await withMcp({ render, env: budget(6) }, async (call) => {
		const next = advertised(await call({ url, http_auth }));
		for (const args of [
			{ url },
			{ url, http_auth: { username: "u", password: "wrong" } },
			{ url, http_auth: { username: "v", password: "right" } },
			{ url: `${url}other`, http_auth },
			{ url, http_auth, selector: "#a" },
			{ url, http_auth, format: "markdown" },
		]) {
			for (const offset of [0, next.offset]) {
				const result = await call({ ...args, ...next, offset });
				assert.equal(result.isError, true, JSON.stringify(args));
				assert.doesNotMatch(JSON.stringify(result), /secret|right/);
				assert.match(text(result), /different arguments/);
			}
		}
		assert.equal(render.calls.length, 1);
		// An explicit false is the call that omitted it.
		const same = await call({ url, http_auth, respect_robots: false, include_frames: false, ...next });
		assert.equal(text(same), "secret");
	});
	assert.equal(render.calls.length, 1);
});

test("another server instance does not hold the result, and renders it anew", async () => {
	const render = changingRender();
	let next;
	await withMcp({ render, env: budget(10) }, async (call) => {
		next = advertised(await call({ url: "u" }));
	});
	await withMcp({ render, env: budget(10) }, async (call) => {
		const result = await call({ url: "u", ...next });
		assert.equal(text(result), "2".repeat(10));
		assert.equal(result._meta.paging.reloaded, true);
	});
});

test("the retained-result limit drops the least recently read, and reading on then reloads and says so", async () => {
	assert.equal(RETAINED_MAX_RESULTS, 16);
	assert.equal(RETAINED_MAX_CHARS, 5_000_000);
	const render = changingRender((n) => String.fromCharCode(64 + n).repeat(25));
	await withMcp({ render, env: budget(10) }, async (call) => {
		const ids = [];
		const read = async (i) => ids.push(advertised(await call({ url: `u${i}` })));
		for (let i = 0; i < RETAINED_MAX_RESULTS; i++) await read(i);
		// Reading the oldest makes the second oldest the one to go.
		assert.equal(text(await call({ url: "u0", ...ids[0] })), "A".repeat(10));
		await read(RETAINED_MAX_RESULTS);
		assert.equal((await call({ url: "u0", ...ids[0] }))._meta.paging.reloaded, false);
		assert.equal(render.calls.length, RETAINED_MAX_RESULTS + 1);

		const gone = await call({ url: "u1", ...ids[1] });
		assert.equal(render.calls.length, RETAINED_MAX_RESULTS + 2);
		assert.ok(!gone.isError);
		assert.equal(text(gone), "R".repeat(10));
		assert.match(gone.content[1].text, /^\[trawl: reload: .*may differ/);
		assert.equal(gone._meta.paging.reloaded, true);
		assert.notEqual(gone._meta.paging.resultId, ids[1].result_id);
		const restart = /"offset": 0 with "result_id": "([0-9a-f]{16})"/.exec(notice(gone));
		assert.equal(restart?.[1], gone._meta.paging.resultId);
		const copy = await readAll(call, { url: "u1", offset: 0, result_id: restart[1] });
		assert.equal(joined(copy), "R".repeat(25));
		// The reload is retained in turn, so its own parts cost nothing more.
		const rest = await call({ url: "u1", ...advertised(gone) });
		assert.equal(text(rest), "R".repeat(5));
		assert.equal(rest._meta.paging.reloaded, false);
		assert.equal(render.calls.length, RETAINED_MAX_RESULTS + 2);
	});
});

test("the retention limit includes the final URL and every omitted frame label", async () => {
	const body = "abcdef";
	const url = "https://example.com/redirected";
	const framesOmitted = ["https://example.com/frame", "inline frame 2"];
	const size = body.length + url.length + framesOmitted.join("").length;

	for (const maxChars of [body.length, size - 1, size]) {
		let calls = 0;
		const render = async () => {
			calls++;
			return { body, url, framesOmitted };
		};
		const results = createResultStore({ maxChars });
		await withMcp({ render, env: budget(3), results }, async (call) => {
			const first = await call({ url });
			const last = await call({ url, ...advertised(first) });
			assert.equal(text(last), "def");
			assert.equal(last._meta.paging.reloaded, maxChars < size);
			assert.equal(calls, maxChars < size ? 2 : 1);
		});
	}
});

test("evicting a result frees its full size and keeps the more recently read result", async () => {
	// Each entry costs 26 units (25 body + 1 URL), so exactly two fit.
	const render = changingRender();
	const results = createResultStore({ maxChars: 52 });
	await withMcp({ render, env: budget(10), results }, async (call) => {
		const a = advertised(await call({ url: "a" }));
		const b = advertised(await call({ url: "b" }));
		assert.equal(text(await call({ url: "a", ...a })), "1".repeat(10));
		const c = advertised(await call({ url: "c" }));
		assert.equal(text(await call({ url: "a", ...a })), "1".repeat(10));
		assert.equal(text(await call({ url: "c", ...c })), "3".repeat(10));
		assert.equal(render.calls.length, 3);
		assert.equal((await call({ url: "b", ...b }))._meta.paging.reloaded, true);
		assert.equal(render.calls.length, 4);
	});
});

test("a result too large to retain explains how to get a consistent copy", async () => {
	const render = changingRender((n) => String(n).repeat(12));
	const results = createResultStore({ maxChars: 10 });
	await withMcp({ render, env: budget(3), results }, async (call) => {
		const parts = await readAll(call, { url: "u" });
		assert.equal(joined(parts), "111222333444");
		assert.equal(render.calls.length, 4);
		const invalid = await call({ url: "u", offset: 20, result_id: parts[0]._meta.paging.resultId });
		assert.equal(invalid.isError, true);
		for (const message of [...parts.map(notice), text(invalid)]) {
			assert.match(message, /too large to keep/);
			assert.match(message, /each part.*(?:render|fetch)/i);
			assert.match(message, /selector/);
			assert.match(message, /TRAWL_MCP_MAX_CHARS.*(?:whole|entire|one response)/);
			assert.doesNotMatch(message, /call again without "offset" and "result_id"/i);
		}
	});
});

test("a failed read with no usable result ID preserves the cached page", async () => {
	const render = changingRender((n) => n === 1 ? "abc" : "🙂xy");
	const results = createResultStore({ maxResults: 1 });
	await withMcp({ render, env: budget(1), results }, async (call) => {
		const a = advertised(await call({ url: "a" }));
		for (const args of [{}, { offset: 99, result_id: "0123456789abcdef" }]) {
			const failed = await call({ url: "b", ...args });
			assert.equal(failed.isError, true);
			assert.match(text(failed), /TRAWL_MCP_MAX_CHARS/);
			assert.equal(text(await call({ url: "a", ...a })), "b");
		}
		assert.equal(render.calls.length, 3);
	});
});

test("rejected continuations leave the least recently read result first for eviction", async () => {
	const render = changingRender(() => "ab🙂cd");
	const results = createResultStore({ maxResults: 2 });
	await withMcp({ render, env: budget(1), results }, async (call) => {
		const a = advertised(await call({ url: "a" }));
		const b = advertised(await call({ url: "b" }));
		for (const args of [{ selector: "other" }, { offset: 99 }, { offset: 3 }, { offset: 2 }]) {
			assert.equal((await call({ url: "a", ...a, ...args })).isError, true);
		}
		await call({ url: "c" });
		assert.equal((await call({ url: "b", ...b }))._meta.paging.reloaded, false);
		assert.equal(render.calls.length, 3);
		assert.equal((await call({ url: "a", ...a }))._meta.paging.reloaded, true);
	});
});

test("invalid continuation inputs are tool errors, before any render", async () => {
	const render = changingRender(() => "ab\u{1F642}cdefgh");
	await withMcp({ render, env: budget(4) }, async (call) => {
		const url = "https://example.com/";
		const next = advertised(await call({ url }));
		const cases = [
			[{ offset: -1 }, /non-negative integer/],
			[{ offset: 1.5 }, /non-negative integer/],
			[{ offset: "4" }, /non-negative integer/],
			[{ offset: 4 }, /needs the "result_id"/],
			[{ result_id: "nope" }, /16 hex digits/],
			[{ result_id: 7 }, /16 hex digits/],
			[{ ...next, offset: 10 }, /past the end: the content is 10 characters/],
			[{ ...next, offset: 3 }, /inside a character/],
		];
		for (const [args, expected] of cases) {
			const result = await call({ url, ...args });
			assert.equal(result.isError, true, JSON.stringify(args));
			assert.match(text(result), expected);
		}
		assert.equal(render.calls.length, 1);
		// Nulls and a zero offset are a plain first read.
		const plain = await call({ url, offset: null, result_id: null });
		assert.equal(text(plain), "ab\u{1F642}");
		assert.equal(text(await call({ url, offset: 0 })), "ab\u{1F642}");
	});
});

test("a budget too small for the next character is an error, not a position that repeats", async () => {
	const render = changingRender(() => "a\u{1F642}b");
	await withMcp({ render, env: budget(1) }, async (call) => {
		const first = await call({ url: "u" });
		assert.equal(text(first), "a");
		const stuck = await call({ url: "u", ...advertised(first) });
		assert.equal(stuck.isError, true);
		assert.match(text(stuck), /TRAWL_MCP_MAX_CHARS is 1, too small .* offset 1.* at least 2/);
		assert.doesNotMatch(text(stuck), /"offset"/);
	});
});

test("an unpaired surrogate neither stalls nor gets lost", () => {
	for (const body of ["ab\uDE00cd", "ab\uD800cd", "\uDE00\uDE00\uD800"]) {
		for (let limit = 1; limit <= body.length; limit++) {
			let out = "";
			for (let at = 0; at < body.length; ) {
				const end = partEnd(body, at, limit);
				assert.ok(end > at, `limit ${limit} at ${at}`);
				out += body.slice(at, end);
				at = end;
			}
			assert.equal(out, body);
		}
	}
});

test("a reload whose new content ends before the offset says so and keeps what it fetched", async () => {
	const render = changingRender((n) => (n === 1 ? "a".repeat(30) : "b".repeat(15)));
	await withMcp(
		{ render, env: budget(10), results: createResultStore({ maxResults: 1 }) },
		async (call) => {
			const id = advertised(await call({ url: "u" })).result_id;
			// A server that never held it: the same id shape, nothing behind it.
			const gone = id.replace(/./, id[0] === "0" ? "1" : "0");
			const result = await call({ url: "u", offset: 20, result_id: gone });
			assert.equal(result.isError, true);
			assert.match(text(result), /fetched again.*past the end: the content is 15/);
			const again = /"offset": 0 with "result_id": "([0-9a-f]{16})"/.exec(text(result));
			const start = await call({ url: "u", offset: 0, result_id: again[1] });
			assert.equal(text(start), "b".repeat(10));
			assert.equal(render.calls.length, 2);
		},
	);
});

test("a reload whose render fails is an ordinary tool error", async () => {
	let calls = 0;
	const render = async () => {
		calls++;
		throw new Error("boom");
	};
	const result = await callTool(
		"fetch_page",
		{ url: "u", offset: 5, result_id: "0123456789abcdef" },
		{ render, env: {} },
	);
	assert.equal(calls, 1);
	assert.equal(result.isError, true);
	assert.equal(text(result), "trawl: boom");
});

// The real renderer's admission (cooldown, then budget) with no browser and no
// network: it reserves the slot and then fails at browser resolution, which
// stands in for a finished load.
test("a retained continuation uses no page-budget slot; a reload is budgeted like any render", async () => {
	const stateDir = mkdtempSync(path.join(tmpdir(), "trawl-mcp-budget-"));
	const origin = "https://example.test";
	const budgetStore = createBudgetStore({ stateDir });
	const attempts = () =>
		parseRecord(readFileSync(budgetStore.statePathFor(origin), "utf8")).attempts.length;
	const admitted = async (url, options) => {
		try {
			await render(url, {
				...options,
				stateDir,
				pacing: false,
				executablePath: path.join(stateDir, "no-such-chrome"),
				fetch: async () => new Response("User-agent: *\nAllow: /\n"),
			});
		} catch (err) {
			if (!/Chromium binary not found/.test(err.message)) throw err;
			return { body: "0123456789", status: 200, url };
		}
		assert.fail("expected the render to stop at browser resolution");
	};
	await withMcp({ render: admitted, env: budget(4) }, async (call) => {
		const url = `${origin}/page`;
		const next = advertised(await call({ url }));
		assert.equal(attempts(), 1);
		assert.equal(text(await call({ url, ...next })), "4567");
		assert.equal(attempts(), 1);

		// A reload takes a slot.
		const unknown = { offset: 4, result_id: "0123456789abcdef" };
		assert.equal((await call({ url, ...unknown }))._meta.paging.reloaded, true);
		assert.equal(attempts(), 2);

		// Exhaust the hour: the retained result still reads, a reload is refused.
		mkdirSync(budgetStore.dir, { recursive: true });
		const now = Date.now();
		writeFileSync(
			budgetStore.statePathFor(origin),
			JSON.stringify({
				version: 1,
				attempts: Array.from({ length: HOURLY_BUDGET }, (_, i) => now - (HOURLY_BUDGET - i)),
			}),
		);
		assert.equal(text(await call({ url, ...next })), "4567");
		const refused = await call({ url, ...unknown });
		assert.equal(refused.isError, true);
		assert.match(text(refused), /used its hourly budget/);
		assert.equal(attempts(), HOURLY_BUDGET);
	});
});

test("against a real page, the parts add up to the whole text", opts, async () => {
	const site = await serve({
		"/": `<meta charset="utf-8"><pre>${"line \u{1F642} of the page\n".repeat(200)}</pre>`,
	});
	try {
		const url = `${site.origin}/`;
		const whole = text(await callTool("fetch_page", { url }, { env: {} }));
		await withMcp({ env: budget(997) }, async (call) => {
			const parts = await readAll(call, { url });
			assert.ok(parts.length > 3);
			assert.equal(joined(parts), whole);
		});
	} finally {
		await site.close();
	}
});

// --- reading the rest of a truncated link list (#278) -----------------------

const LINK_CALLS = [
	["fetch_links", {}],
	["fetch_page", { format: "links" }],
];

// Records of uneven length, some wrapping onto further lines.
const MANY = [
	"https://example.com/a\tA",
	"https://example.com/b\tFirst line\nsecond line\n\nfourth",
	"https://example.com/c\t",
	"https://example.com/d\t[trawl: not a notice] \u{1F642}",
	"https://example.com/e\tEpsilon",
	"https://example.com/f\tF",
];
const LONGEST = Math.max(...MANY.map((r) => r.length));

// A link render whose list changes on every call, or per `listFor`.
function changingLinks(listFor = (n) => MANY.map((r) => `${r}${n}`)) {
	const calls = [];
	const fn = async (url, options) => {
		calls.push({ url, options });
		const links = listFor(calls.length, options);
		return { body: links.join("\n"), links, status: 200, url };
	};
	fn.calls = calls;
	return fn;
}

test("following a link list's advertised positions returns every record in order, from one render", async () => {
	const body = MANY.join("\n");
	for (const [name, args] of LINK_CALLS) {
		for (let limit = LONGEST; limit <= body.length; limit++) {
			const render = changingLinks(() => MANY);
			await withMcp({ render, env: budget(limit) }, async (call) => {
				const parts = await readAll((a) => call(a, name), { url: "u", ...args });
				assert.equal(parts.map(text).join("\n"), body, `${name}, limit ${limit}`);
				if (limit === body.length) {
					assert.equal(parts[0].content.length, 1);
					assert.equal(parts[0]._meta.paging, undefined);
					return;
				}
				let offset = 0;
				for (const [i, part] of parts.entries()) {
					const last = i === parts.length - 1;
					const end = linkPartEnd(MANY, offset, limit);
					assert.equal(text(part), MANY.slice(offset, end).join("\n"));
					assert.ok(text(part).length <= limit);
					assert.deepEqual(part._meta.paging, {
						offset,
						nextOffset: last ? null : end,
						totalLength: MANY.length,
						resultId: parts[0]._meta.paging.resultId,
						reloaded: false,
					});
					assert.match(part.content[1].text, new RegExp(`^\\[trawl: links ${offset} to ${end} of ${MANY.length}[.:]`));
					assert.equal(/this is the final part/.test(part.content[1].text), last);
					offset = end;
				}
				assert.equal(offset, MANY.length);
			});
			assert.equal(render.calls.length, 1, `${name}, limit ${limit}`);
		}
	}
});

test("a link too long for the budget is an error naming its length, not a skipped or cut record", async () => {
	const links = ["x://a\tshort", `x://b\t${"long ".repeat(20)}`, "x://c\tC"];
	for (const [name, args] of LINK_CALLS) {
		const render = changingLinks(() => links);
		await withMcp({ render, env: budget(20) }, async (call) => {
			const first = await call({ url: "u", ...args }, name);
			assert.equal(text(first), links[0]);
			const stuck = await call({ url: "u", ...args, ...advertised(first) }, name);
			assert.equal(stuck.isError, true);
			assert.match(text(stuck), new RegExp(`too small for the link at offset 1, whose record is ${links[1].length} .*TRAWL_MCP_MAX_CHARS|TRAWL_MCP_MAX_CHARS.*offset 1, whose record is ${links[1].length} `));
			assert.doesNotMatch(text(stuck), /x:\/\/|"offset"/);
			// The snapshot is untouched: the records after it can still be read.
			const after = await call({ url: "u", ...args, ...advertised(first), offset: 2 }, name);
			assert.equal(text(after), links[2]);
		});
		assert.equal(render.calls.length, 1);
		const none = await callTool(name, { url: "u", ...args }, { render, env: budget(5) });
		assert.equal(none.isError, true);
		assert.match(text(none), new RegExp(`TRAWL_MCP_MAX_CHARS is 5, too small .* offset 0, whose record is ${links[0].length} `));
	}
});

test("invalid link continuation inputs are tool errors, before any render", async () => {
	for (const [name, args] of LINK_CALLS) {
		const render = changingLinks(() => LINKS);
		await withMcp({ render, env: budget(LINKS[1].length) }, async (call) => {
			const url = "u";
			const next = advertised(await call({ url, ...args }, name));
			const cases = [
				[{ offset: -1 }, /non-negative integer/],
				[{ offset: 1.5 }, /non-negative integer/],
				[{ offset: "1" }, /non-negative integer/],
				[{ offset: 1 }, /needs the "result_id"/],
				[{ result_id: "nope" }, /16 hex digits/],
				[{ result_id: "0123456789ABCDEF" }, /16 hex digits/],
				[{ result_id: 7 }, /16 hex digits/],
				[{ ...next, offset: LINKS.length }, /past the end: the list is 3 links long/],
				[{ ...next, offset: 99 }, /past the end/],
			];
			for (const [extra, expected] of cases) {
				const result = await call({ url, ...args, ...extra }, name);
				assert.equal(result.isError, true, JSON.stringify(extra));
				assert.match(text(result), expected);
			}
			const plain = await call({ url, ...args, offset: 0, result_id: null }, name);
			assert.equal(text(plain), LINKS[0]);
			assert.equal(render.calls.length, 2);
		});
	}
});

test("an empty link list reads at offset zero, with or without a result_id", async () => {
	for (const [name, args] of LINK_CALLS) {
		const render = changingLinks(() => []);
		const plain = await callTool(name, { url: "u", ...args, offset: 0 }, { render, env: budget(1) });
		assert.deepEqual(plain.content, [{ type: "text", text: "" }]);
		const gone = await callTool(
			name,
			{ url: "u", ...args, offset: 0, result_id: "0123456789abcdef" },
			{ render, env: budget(1) },
		);
		assert.equal(gone.isError, undefined);
		assert.equal(text(gone), "");
		assert.match(gone.content[1].text, /reload: .*may differ[^]*links 0 to 0 of 0: this is the final part/);
		assert.deepEqual(gone._meta.paging, {
			offset: 0,
			nextOffset: null,
			totalLength: 0,
			resultId: null,
			reloaded: true,
		});
	}
});

test("a link result_id answers only the tool and arguments it came from, without rendering or echoing a login", async () => {
	const render = changingLinks(() => LINKS);
	const url = "https://example.com/";
	const http_auth = { username: "u", password: "right" };
	await withMcp({ render, env: budget(LINKS[1].length) }, async (call) => {
		for (const [i, [name, args]] of LINK_CALLS.entries()) {
			const [otherName, otherArgs] = LINK_CALLS[1 - i];
			const base = { url, ...args, http_auth };
			const next = advertised(await call(base, name));
			const renders = render.calls.length;
			const cases = [
				[{ url, ...otherArgs, http_auth }, otherName],
				[{ url, http_auth }, "fetch_page"],
				[{ url, http_auth, format: "markdown" }, "fetch_page"],
				[{ ...base, url: `${url}other` }, name],
				[{ ...base, selector: "#a" }, name],
				[{ url, ...args }, name],
				[{ ...base, http_auth: { username: "u", password: "wrong" } }, name],
				[{ ...base, http_auth: { username: "v", password: "right" } }, name],
			];
			for (const [other, tool] of cases) {
				const result = await call({ ...other, ...next }, tool);
				assert.equal(result.isError, true, `${tool} ${JSON.stringify(other)}`);
				assert.match(text(result), /different arguments/);
				assert.doesNotMatch(JSON.stringify(result), /right|wrong|example\.com/);
			}
			assert.equal(render.calls.length, renders);
			assert.equal(text(await call({ ...base, ...next }, name)), LINKS[1]);
		}
		// A page-text ID is no more use to a link list.
		const page = advertised(await call({ url }, "fetch_page"));
		for (const [name, args] of LINK_CALLS) {
			const result = await call({ url, ...args, ...page }, name);
			assert.match(text(result), /different arguments/);
		}
	});
	assert.equal(render.calls.length, 3);
});

test("link lists and page text share the retained-result limit, and a dropped list is fetched again", async () => {
	for (const [name, args] of LINK_CALLS) {
		const render = changingLinks();
		const results = createResultStore({ maxResults: 1 });
		await withMcp({ render, env: budget(LONGEST + 1), results }, async (call) => {
			const first = advertised(await call({ url: "a", ...args }, name));
			await call({ url: "b" }, "fetch_page");
			const gone = await call({ url: "a", ...args, ...first }, name);
			assert.equal(render.calls.length, 3);
			assert.equal(gone.isError, undefined);
			assert.equal(text(gone).split("\t")[0], "https://example.com/b");
			assert.match(gone.content[1].text, /^\[trawl: reload: .*may differ/);
			assert.equal(gone._meta.paging.reloaded, true);
			assert.notEqual(gone._meta.paging.resultId, first.result_id);
			const restart = /"offset": 0 with "result_id": "([0-9a-f]{16})"/.exec(notice(gone));
			assert.equal(restart?.[1], gone._meta.paging.resultId);
			const copy = await readAll((a) => call(a, name), { url: "a", ...args, offset: 0, result_id: restart[1] });
			assert.equal(copy.map(text).join("\n"), MANY.map((r) => `${r}3`).join("\n"));
			assert.equal(render.calls.length, 3);
		});
	}
});

test("a reload whose new link list ends before the offset gives recovery advice", async () => {
	const unknown = { offset: 4, result_id: "0123456789abcdef" };
	for (const [name, args] of LINK_CALLS) {
		// The new list is still too long for one reply: restart from its ID.
		const render = changingLinks(() => LINKS);
		await withMcp({ render, env: budget(LINKS[1].length) }, async (call) => {
			const result = await call({ url: "u", ...args, ...unknown }, name);
			assert.equal(result.isError, true);
			assert.match(text(result), /fetched again.*past the end: the list is 3 links long/);
			const again = /"offset": 0 with "result_id": "([0-9a-f]{16})"/.exec(text(result));
			const start = await call({ url: "u", ...args, offset: 0, result_id: again[1] }, name);
			assert.equal(text(start), LINKS[0]);
		});
		assert.equal(render.calls.length, 1);

		// The new list fits: there is nothing to restart from.
		const fits = await callTool(name, { url: "u", ...args, ...unknown }, { render, env: {} });
		assert.equal(fits.isError, true);
		assert.match(text(fits), /fetched again.*past the end.*fits in one response/);

		// The new list's first link is over the budget as well.
		const results = createResultStore();
		const stuck = await callTool(name, { url: "u", ...args, ...unknown }, { render, env: budget(5), results });
		assert.equal(stuck.isError, true);
		assert.match(text(stuck), /fetched again.*past the end.*TRAWL_MCP_MAX_CHARS is 5/);
		assert.doesNotMatch(text(stuck), /"result_id"/);
	}
});

test("the retention limit counts a link list's records, separators and URL", async () => {
	const url = "https://example.com/redirected";
	const size = LINKS.join("\n").length + url.length;
	for (const maxChars of [size - 1, size]) {
		let calls = 0;
		const render = async () => {
			calls++;
			return { body: LINKS.join("\n"), links: LINKS, url };
		};
		const results = createResultStore({ maxChars });
		await withMcp({ render, env: budget(LINKS[1].length), results }, async (call) => {
			const first = await call({ url }, "fetch_links");
			const second = await call({ url, ...advertised(first) }, "fetch_links");
			assert.equal(text(second), LINKS[1]);
			assert.equal(second._meta.paging.reloaded, maxChars < size);
			assert.equal(calls, maxChars < size ? 2 : 1);
			if (maxChars < size) {
				for (const message of [notice(first), notice(second)]) {
					assert.match(message, /too large to keep/);
					assert.match(message, /each part.*render/i);
					assert.match(message, /selector/);
					assert.match(message, /TRAWL_MCP_MAX_CHARS.*whole list in one response/);
				}
			}
		});
	}
});

// --- what the text alone cannot say: status, final URL, wait downgrade ------
//
// `render()` reports all three and the handler dropped them, so an error page
// read like content, a redirect left no trace of which page this was, and a
// page read after a downgraded wait looked whole (#232). The values ride in
// `_meta`; the unusual ones are also a second text item after the page text,
// for the clients that never show `_meta` to the model.

// A render stub built the way `render()` builds its result, for a plain page.
const stubResult = (overrides = {}) => async (url) => ({
	body: "page text",
	status: 200,
	url,
	screenshot: null,
	waitUntilFallback: null,
	scrollsPerformed: 0,
	...overrides,
});

const BOTH_TOOLS = ["fetch_page", "fetch_links"];
const notice = (result) => result.content[1]?.text;

test("both tools return status, finalUrl and waitUntilFallback in _meta", async () => {
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "https://example.com/" }, { render: stubResult(), env: {} });
		assert.equal(result.isError, undefined, name);
		assert.deepEqual(
			result._meta,
			{
				scrollsPerformed: 0,
				status: 200,
				finalUrl: "https://example.com/",
				waitUntilFallback: null,
			},
			name,
		);
	}
});

test("a result that omits them reports null in _meta, not an error", async () => {
	const bare = async () => ({ body: "body" });
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "u" }, { render: bare, env: {} });
		assert.equal(result.isError, undefined, name);
		assert.deepEqual(result.content, [{ type: "text", text: "body" }], name);
		assert.deepEqual(
			result._meta,
			{ scrollsPerformed: undefined, status: null, finalUrl: null, waitUntilFallback: null },
			name,
		);
	}
});

test("a 404 and a 503 each add a notice naming the status, as content rather than an error", async () => {
	for (const status of [404, 503]) {
		for (const name of BOTH_TOOLS) {
			const result = await callTool(name, { url: "https://example.com/" }, { render: stubResult({ status }), env: {} });
			const what = `${name} ${status}`;
			assert.equal(result.isError, undefined, what);
			assert.equal(result.content.length, 2, what);
			// The page text is untouched and still first: an error page is
			// still content.
			assert.equal(text(result), "page text", what);
			assert.match(notice(result), new RegExp(`HTTP ${status}\\b`), what);
			assert.equal(result._meta.status, status);
		}
	}
});

test("a redirect adds a notice with the final URL", async () => {
	for (const name of BOTH_TOOLS) {
		const result = await callTool(
			name,
			{ url: "https://example.com/start" },
			{ render: stubResult({ url: "https://example.com/final" }), env: {} },
		);
		assert.equal(result.isError, undefined, name);
		assert.equal(text(result), "page text", name);
		assert.ok(notice(result).includes("https://example.com/final"), name);
		assert.equal(result._meta.finalUrl, "https://example.com/final", name);
	}
});

test("URL spelling alone adds no notice", async () => {
	// `page.url()` normalizes what was asked for — a bare origin gains its
	// slash, the host is lowercased, a default port is dropped — and a
	// fragment never names another document. Each pair is one page, so one
	// content item.
	const samePage = [
		["https://example.com", "https://example.com/"],
		["https://example.com/page#top", "https://example.com/page#section-2"],
		["https://example.com/page#top", "https://example.com/page"],
		["https://EXAMPLE.com/a/b?x=1", "https://example.com/a/b?x=1"],
		["https://example.com:443/", "https://example.com/"],
	];
	for (const [requested, finalUrl] of samePage) {
		for (const name of BOTH_TOOLS) {
			const result = await callTool(name, { url: requested }, { render: stubResult({ url: finalUrl }), env: {} });
			const what = `${name} ${requested} -> ${finalUrl}`;
			assert.equal(result.isError, undefined, what);
			assert.deepEqual(result.content, [{ type: "text", text: "page text" }], what);
			assert.equal(result._meta.finalUrl, finalUrl, what);
		}
	}
});

test("a downgraded wait adds a notice that the page may be incomplete", async () => {
	const waitUntilFallback = { from: "networkidle", to: "domcontentloaded" };
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "https://example.com/" }, { render: stubResult({ waitUntilFallback }), env: {} });
		assert.equal(result.isError, undefined, name);
		assert.equal(text(result), "page text", name);
		assert.match(notice(result), /networkidle timed out/, name);
		assert.match(notice(result), /domcontentloaded/, name);
		assert.match(notice(result), /may be incomplete/, name);
		assert.deepEqual(result._meta.waitUntilFallback, waitUntilFallback, name);
	}
});

test("a null status, as for a load with no response to read one from, adds no status notice", async () => {
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "file:///tmp/page.html" }, { render: stubResult({ status: null }), env: {} });
		assert.equal(result.isError, undefined, name);
		assert.equal(result.content.length, 1, name);
		assert.equal(result._meta.status, null, name);
	}
});

test("negative control: a plain 200 with no redirect and no fallback is yesterday's result", async () => {
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "https://example.com/page" }, { render: stubResult(), env: {} });
		assert.deepEqual(
			result,
			{
				content: [{ type: "text", text: "page text" }],
				_meta: {
					scrollsPerformed: 0,
					status: 200,
					finalUrl: "https://example.com/page",
					waitUntilFallback: null,
				},
			},
			name,
		);
	}
});

test("the notice is not charged to the character budget, nor cut by it", async () => {
	const requested = "https://example.com/missing";
	for (const name of BOTH_TOOLS) {
		// Lines of ten, so that one whole link fits the budget of ten.
		const body = Array(50).fill("z".repeat(10)).join("\n");
		const result = await callTool(name, { url: requested }, { render: stubResult({ body, status: 404 }), env: budget(10) });
		// The budget fell on the content alone...
		assert.equal(text(result), "z".repeat(10), name);
		// ...and the notice came through whole, long past the budget. The
		// line naming the part comes first.
		const whole = loadNotices({ requested, status: 404, url: requested, waitUntilFallback: null }).join("\n");
		assert.ok(whole.length > 10);
		const lines = notice(result).split("\n");
		assert.equal(lines.slice(1).join("\n"), whole, name);
	}
});

test("several unusual facts at once are one item, one line each", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com/start" },
		{
			render: stubResult({
				status: 503,
				url: "https://example.com/final",
				waitUntilFallback: { from: "networkidle", to: "domcontentloaded" },
			}),
			env: {},
		},
	);
	assert.equal(result.isError, undefined);
	assert.equal(text(result), "page text");
	const lines = notice(result).split("\n");
	assert.equal(lines.length, 3);
	assert.match(lines[0], /HTTP 503/);
	assert.ok(lines[1].includes("https://example.com/final"));
	assert.match(lines[2], /may be incomplete/);
	// Every line is marked as trawl's own, like the truncation notice.
	assert.ok(lines.every((line) => line.startsWith("[trawl: ") && line.endsWith("]")));
});

test("results with and without a notice, from both tools, pass strict CallToolResult validation", async () => {
	for (const name of BOTH_TOOLS) {
		const plain = await callTool(name, { url: "https://example.com/page" }, { render: stubResult(), env: {} });
		const unusual = await callTool(
			name,
			{ url: "https://example.com/start" },
			{
				render: stubResult({
					status: 503,
					url: "https://example.com/final",
					waitUntilFallback: { from: "networkidle", to: "domcontentloaded" },
				}),
				env: {},
			},
		);
		assert.equal(plain.content.length, 1, name);
		assert.deepEqual(unusual.content.map((c) => c.type), ["text", "text"], name);
		assert.doesNotThrow(() => CallToolResultSchema.strict().parse(plain), name);
		assert.doesNotThrow(() => CallToolResultSchema.strict().parse(unusual), name);
	}
});

test("an existing stub's unparsable URL adds neither a notice nor an error", async () => {
	// `stubRender` answers an unparsable "u" with the same string as the final
	// URL and omits waitUntilFallback, as the stubs in this file always have.
	for (const name of BOTH_TOOLS) {
		const result = await callTool(name, { url: "u" }, { render: stubRender("body"), env: {} });
		assert.equal(result.isError, undefined, name);
		assert.deepEqual(result.content, [{ type: "text", text: "body" }], name);
		assert.deepEqual(
			result._meta,
			{ scrollsPerformed: undefined, status: 200, finalUrl: "u", waitUntilFallback: null },
			name,
		);
	}
});

// --- iframes (#255) ----------------------------------------------------------
//
// `render()` reports the iframes the page shows whose text it left out, for
// the page-content formats. `fetch_page` carries the list in `_meta` and the
// advisory in the notice item, and `include_frames` opts their text in;
// `fetch_links` has no frame surface at all.

const FRAMES = ["http://127.0.0.1:1/frame", "http://127.0.0.1:2/other-frame"];

test("fetch_page advertises a boolean include_frames; fetch_links does not", () => {
	const [page, links] = TOOLS;
	assert.equal(page.inputSchema.properties.include_frames.type, "boolean");
	assert.equal(links.inputSchema.properties.include_frames, undefined);
});

test("include_frames maps onto includeFrames for fetch_page, set only when supplied", () => {
	const bare = renderOptionsFor("fetch_page", { url: "u" }).options;
	assert.ok(!("includeFrames" in bare));
	for (const [given, mapped] of [
		[true, true],
		[false, false],
		[null, undefined],
	]) {
		const { options } = renderOptionsFor("fetch_page", { url: "u", include_frames: given });
		if (mapped === undefined) assert.ok(!("includeFrames" in options));
		else assert.equal(options.includeFrames, mapped);
	}
});

test("fetch_links ignores include_frames, even an invalid one", () => {
	const { options } = renderOptionsFor("fetch_links", { url: "u", include_frames: "yes" });
	assert.ok(!("includeFrames" in options));
});

test("a non-boolean include_frames is a tool error that never reaches render", async () => {
	const render = stubRender();
	const result = await callTool("fetch_page", { url: "u", include_frames: "true" }, { render, env: {} });
	assert.equal(result.isError, true);
	assert.match(text(result), /"include_frames" must be a boolean/);
	assert.equal(render.calls.length, 0);
});

test("callTool hands include_frames to render() as includeFrames", async () => {
	const render = stubRender();
	await callTool("fetch_page", { url: "u", include_frames: true }, { render, env: {} });
	assert.equal(render.calls[0].options.includeFrames, true);
});

test("omitted frames ride in _meta and as one notice after the page text, which keeps no frame text", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com/" },
		{ render: stubResult({ framesOmitted: FRAMES }), env: {} },
	);
	assert.equal(result.isError, undefined);
	// The page text is still first and still exactly the page's own.
	assert.equal(text(result), "page text");
	assert.deepEqual(result._meta.framesOmitted, FRAMES);
	assert.equal(result.content.length, 2);
	assert.equal(
		notice(result),
		"[trawl: 2 iframes with text were not read (http://127.0.0.1:1/frame, " +
			"http://127.0.0.1:2/other-frame). Pass `include_frames: true` to include their text.]",
	);
	// One frame reads in the singular.
	const one = await callTool(
		"fetch_page",
		{ url: "https://example.com/" },
		{ render: stubResult({ framesOmitted: FRAMES.slice(0, 1) }), env: {} },
	);
	assert.equal(
		notice(one),
		"[trawl: 1 iframe with text was not read (http://127.0.0.1:1/frame). Pass " +
			"`include_frames: true` to include their text.]",
	);
});

test("the frame advice follows the call: html names the text formats, an opted-in read has none to give", async () => {
	const cases = [
		// HTML keeps its serialization, flag or not: the text needs a format.
		["html", {}, "Pass `include_frames: true` with `format` \"text\" or \"markdown\" to include their text."],
		["html", { include_frames: true }, "Pass `include_frames: true` with `format` \"text\" or \"markdown\" to include their text."],
		// Opted in for a format that carries text, a frame left out is one the
		// render could not read: said so, with no advice to repeat.
		["text", { include_frames: true }, null],
		["markdown", { include_frames: true }, null],
	];
	for (const [format, args, advice] of cases) {
		const result = await callTool(
			"fetch_page",
			{ url: "https://example.com/", format, ...args },
			{ render: stubResult({ framesOmitted: FRAMES }), env: {} },
		);
		assert.equal(result.isError, undefined, format);
		assert.deepEqual(result._meta.framesOmitted, FRAMES, format);
		const line = notice(result);
		assert.ok(line.includes(`2 iframes with text`), `${format}: ${line}`);
		if (advice) assert.ok(line.includes(advice), `${format}: ${line}`);
		else assert.equal(line, "[trawl: 2 iframes with text could not be read (http://127.0.0.1:1/frame, http://127.0.0.1:2/other-frame).]");
	}
});

test("no frames left out means no notice and no extra item; an empty list is still in _meta", async () => {
	const empty = await callTool(
		"fetch_page",
		{ url: "https://example.com/" },
		{ render: stubResult({ framesOmitted: [] }), env: {} },
	);
	assert.deepEqual(empty.content, [{ type: "text", text: "page text" }]);
	assert.deepEqual(empty._meta.framesOmitted, []);
	// A render that reports nothing at all — a stub, or a links/title result —
	// adds no key, so yesterday's _meta is unchanged.
	const bare = await callTool("fetch_page", { url: "u" }, { render: stubResult(), env: {} });
	assert.ok(!("framesOmitted" in bare._meta));
	assert.deepEqual(bare.content, [{ type: "text", text: "page text" }]);
});

test("the frame line joins the other load notices: one item, one line each, each trawl's own", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com/start" },
		{
			render: stubResult({
				status: 404,
				url: "https://example.com/final",
				framesOmitted: FRAMES.slice(0, 1),
			}),
			env: {},
		},
	);
	const lines = notice(result).split("\n");
	assert.equal(lines.length, 3);
	assert.match(lines[0], /HTTP 404/);
	assert.ok(lines[1].includes("https://example.com/final"));
	assert.match(lines[2], /1 iframe with text was not read/);
	assert.ok(lines.every((line) => line.startsWith("[trawl: ") && line.endsWith("]")));
	assert.deepEqual(result._meta.framesOmitted, FRAMES.slice(0, 1));
});

test("a result carrying the frame notice passes strict CallToolResult validation", async () => {
	for (const args of [{}, { include_frames: true }, { format: "html" }]) {
		const result = await callTool(
			"fetch_page",
			{ url: "https://example.com/", ...args },
			{ render: stubResult({ framesOmitted: FRAMES }), env: {} },
		);
		assert.equal(result.isError, undefined);
		assert.doesNotThrow(() => CallToolResultSchema.strict().parse(result), JSON.stringify(args));
	}
});

test("the frame notice is not charged to the character budget, nor cut by it", async () => {
	const result = await callTool(
		"fetch_page",
		{ url: "https://example.com/" },
		{ render: stubResult({ body: "z".repeat(500), framesOmitted: FRAMES }), env: budget(10) },
	);
	assert.equal(text(result), "z".repeat(10));
	assert.match(notice(result), /truncated to 10 of 500 characters/);
	const whole = loadNotices({
		requested: "https://example.com/",
		status: 200,
		url: "https://example.com/",
		waitUntilFallback: null,
		framesOmitted: FRAMES,
		format: "text",
	}).join("\n");
	assert.equal(notice(result).split("\n").slice(1).join("\n"), whole);
	assert.ok(whole.length > 10);
});

const FRAME_PARENT = (other) => `<!doctype html><title>Outer</title>
<h1>Outer heading</h1><iframe src="/frame" width="300" height="100"></iframe>
<p>Between</p><iframe src="${other}/other-frame" width="300" height="100"></iframe><p>After</p>`;

test("fetch_page exposes only the inline frame identifier in its notice and metadata", opts, async () => {
	const site = await serve({
		"/": '<p>Parent</p><iframe src="data:text/plain,InsideFrameOnly"></iframe>',
	});
	try {
		const result = await callTool("fetch_page", { url: site.origin });
		assert.equal(text(result), "Parent");
		assert.deepEqual(result._meta.framesOmitted, ["data: (iframe 1)"]);
		assert.ok(notice(result).includes("data: (iframe 1)"));
		assert.doesNotMatch(JSON.stringify(result), /InsideFrameOnly/);
		assert.doesNotThrow(() => CallToolResultSchema.strict().parse(result));
	} finally {
		await site.close();
	}
});

test("against a real page, fetch_page reports the frames it left out, and include_frames reads them in", opts, async () => {
	const other = await serve({ "/other-frame": "<p>Other origin frame text.</p>" });
	const site = await serve({
		"/frame": "<h2>Frame heading</h2><p>Frame one text.</p>",
		"/": FRAME_PARENT(other.origin),
	});
	try {
		const plain = await callTool("fetch_page", { url: `${site.origin}/` });
		assert.equal(plain.isError, undefined);
		assert.match(text(plain), /Outer heading/);
		assert.doesNotMatch(text(plain), /Frame one text|Other origin frame text/);
		assert.deepEqual(plain._meta.framesOmitted, [`${site.origin}/frame`, `${other.origin}/other-frame`]);
		assert.match(notice(plain), /2 iframes with text were not read/);
		assert.ok(notice(plain).includes(`${other.origin}/other-frame`));
		assert.doesNotThrow(() => CallToolResultSchema.strict().parse(plain));

		const read = await callTool("fetch_page", { url: `${site.origin}/`, include_frames: true });
		assert.equal(read.isError, undefined);
		assert.equal(read.content.length, 1);
		assert.deepEqual(read._meta.framesOmitted, []);
		assert.match(text(read), new RegExp(`--- frame: ${site.origin}/frame ---\\nFrame heading`));
		assert.match(text(read), new RegExp(`--- frame: ${other.origin}/other-frame ---\\nOther origin frame text\\.`));

		// fetch_links never looks at frames.
		const links = await callTool("fetch_links", { url: `${site.origin}/` });
		assert.equal(links.content.length, 1);
		assert.ok(!("framesOmitted" in links._meta));
	} finally {
		await site.close();
		await other.close();
	}
});

// --- no_readability (#287) --------------------------------------------------

test("fetch_page advertises an optional boolean no_readability; fetch_links does not", async () => {
	const server = await createMcpServer({ render: stubRender() });
	const client = new Client({ name: "test", version: "0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
	try {
		const { tools } = await client.listTools();
		const [page, links] = tools.map((t) => t.inputSchema);
		assert.equal(page.properties.no_readability.type, "boolean");
		assert.ok(!page.required.includes("no_readability"));
		assert.equal(links.properties.no_readability, undefined);
	} finally {
		await client.close();
	}
});

test("no_readability maps onto readability: false only when true", () => {
	const bare = renderOptionsFor("fetch_page", { url: "u" });
	assert.ok(!("readability" in bare.options));
	for (const given of [false, null]) {
		assert.deepEqual(renderOptionsFor("fetch_page", { url: "u", no_readability: given }), bare);
	}
	const { options } = renderOptionsFor("fetch_page", { url: "u", no_readability: true });
	assert.equal(options.readability, false);
});

test("fetch_links ignores no_readability, even an invalid one", () => {
	for (const given of [true, "true"]) {
		const { options } = renderOptionsFor("fetch_links", { url: "u", no_readability: given });
		assert.ok(!("readability" in options));
	}
});

test("a non-boolean no_readability is a tool error that never reaches render", async () => {
	const render = stubRender();
	for (const no_readability of ["true", "false", 0, 1, {}]) {
		const result = await callTool("fetch_page", { url: "u", no_readability }, { render, env: {} });
		assert.equal(result.isError, true, JSON.stringify(no_readability));
		assert.match(text(result), /"no_readability" must be a boolean/);
	}
	assert.equal(render.calls.length, 0);
});

test("a result_id keeps to the no_readability setting it was read with", async () => {
	const render = changingRender((n, o) => (o.readability === false ? "whole-page" : "article-only"));
	const url = "https://example.com/";
	const enabled = [{ no_readability: true }];
	const defaults = [{}, { no_readability: false }, { no_readability: null }];
	await withMcp({ render, env: budget(6) }, async (call) => {
		for (const [same, other, body] of [
			[defaults, enabled, "article-only"],
			[enabled, defaults, "whole-page"],
		]) {
			for (const startedWith of same) {
				const first = await call({ url, format: "markdown", ...startedWith });
				const next = advertised(first);
				const rendered = render.calls.length;
				for (const extra of other) {
					const result = await call({ url, format: "markdown", ...extra, ...next });
					assert.equal(result.isError, true, JSON.stringify(extra));
					assert.match(text(result), /different arguments/);
				}
				for (const extra of same) {
					const result = await call({ url, format: "markdown", ...extra, ...next });
					assert.equal(result.isError, undefined, JSON.stringify(extra));
					assert.equal(text(first) + text(result), body);
				}
				assert.equal(render.calls.length, rendered);
			}
		}
	});
});

// An article Readability extracts, with page chrome around it that it drops.
const CHROME_PAGE = `<!doctype html><title>Chrome fixture</title>
<nav><a href="https://example.com/nav">Site navigation</a></nav>
<main id="scope">
<aside class="sidebar">Sidebar index</aside>
<article><h1>Heading</h1>
<p>${"A sentence of article prose, long enough for Readability to keep it. ".repeat(12)}</p>
<p>Main content marker.</p></article>
</main>
<footer>Footer chrome</footer>`;

test("against a real page, no_readability keeps what Readability drops, within the selector", opts, async () => {
	const url = fixtureUrl(CHROME_PAGE, "chrome.html");
	const read = async (extra) => {
		const result = await callTool("fetch_page", { url, format: "markdown", ...extra });
		assert.equal(result.isError, undefined, text(result));
		return text(result);
	};
	const omitted = await read({});
	assert.equal(await read({ no_readability: false }), omitted);
	assert.match(omitted, /Main content marker/);
	assert.doesNotMatch(omitted, /Site navigation|Sidebar index|Footer chrome/);

	const whole = await read({ no_readability: true });
	for (const marker of [/Site navigation/, /Sidebar index/, /Main content marker/, /Footer chrome/]) {
		assert.match(whole, marker);
	}

	const scoped = await read({ no_readability: true, selector: "#scope" });
	assert.match(scoped, /Sidebar index/);
	assert.match(scoped, /Main content marker/);
	assert.doesNotMatch(scoped, /Site navigation|Footer chrome/);
});

// --- error translation ------------------------------------------------------

test("a render failure becomes a tool error, not a throw", async () => {
	const boom = async () => {
		throw new Error("net::ERR_NAME_NOT_RESOLVED at http://nope.invalid/");
	};
	const result = await callTool(
		"fetch_page",
		{ url: "http://nope.invalid/" },
		{ render: boom, env: {} },
	);
	assert.equal(result.isError, true);
	assert.match(text(result), /ERR_NAME_NOT_RESOLVED/);
});

test("a blocked page becomes a tool error on both tools", async () => {
	const boom = async () => {
		throw new BlockedError(
			["main-frame HTTP 403"],
			{ url: "http://blocked.invalid/", status: 403 },
		);
	};
	for (const name of ["fetch_page", "fetch_links"]) {
		const result = await callTool(name, { url: "http://blocked.invalid/" }, { render: boom, env: {} });
		assert.equal(result.isError, true);
		assert.match(text(result), /blocked/);
		assert.match(text(result), /HTTP 403/);
	}
});

test("a missing browser becomes a tool error carrying the install hint", async () => {
	const boom = async () => {
		const err = new Error("No Chromium binary found (looked in ...).");
		err.name = "NoBrowserError";
		throw err;
	};
	const result = await callTool("fetch_links", { url: "u" }, { render: boom, env: {} });
	assert.equal(result.isError, true);
	assert.match(text(result), /No Chromium binary found/);
});

test("bad arguments become a tool error, not a throw", async () => {
	const render = stubRender();
	for (const args of [
		{},
		{ url: "u", format: "yaml" },
		{ url: "u", wait_until: "bogus" },
		{ url: "u", timeout_ms: 0 },
	]) {
		const result = await callTool("fetch_page", args, { render, env: {} });
		assert.equal(result.isError, true);
	}
	// The failures were rejected before any browser work happened.
	assert.equal(render.calls.length, 0);
});

test("the handler survives a failure and serves the next call", async () => {
	let first = true;
	const flaky = async (url) => {
		if (first) {
			first = false;
			throw new Error("transient");
		}
		return { body: "second call fine", status: 200, url };
	};
	const bad = await callTool("fetch_page", { url: "u" }, { render: flaky, env: {} });
	assert.equal(bad.isError, true);
	const good = await callTool("fetch_page", { url: "u" }, { render: flaky, env: {} });
	assert.equal(good.isError, undefined);
	assert.equal(text(good), "second call fine");
});

// --- process lifecycle ------------------------------------------------------

const CLI = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

test("`trawl mcp` stays up until stdin closes, then exits 0", async () => {
	const child = spawn(process.execPath, [CLI, "mcp"], {
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (c) => {
		stderr += c;
	});

	const exited = new Promise((resolve) => child.once("exit", resolve));
	// Still running with stdin held open.
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(child.exitCode, null, `exited early: ${stderr}`);

	child.stdin.end();
	assert.equal(await exited, 0);
	// Nothing error-shaped on the way out (a Node ExperimentalWarning on older
	// runtimes is not this test's business).
	assert.doesNotMatch(stderr, /trawl:|Error/);
});

test("`trawl mcp --help` and `-h` print the usage and exit 0 without starting the server", async () => {
	// Help is a CLI action, answered before the server or its stdio transport
	// is loaded: the same text `trawl --help` prints, and nothing on stderr.
	// Through the bin symlink, the way a PATH install runs it. A server that
	// did start would stay up until runBin's timeout ended the run.
	const { link, cleanup } = binLink("trawl-mcp-");
	try {
		const plain = await runBin(link, ["--help"]);
		assert.equal(plain.code, 0, plain.stderr);
		for (const alias of ["--help", "-h"]) {
			const { code, stdout, stderr } = await runBin(link, ["mcp", alias]);
			assert.equal(code, 0, `trawl mcp ${alias}: ${stderr}`);
			assert.equal(stdout, plain.stdout, `trawl mcp ${alias}`);
			assert.equal(stderr, "", `trawl mcp ${alias}`);
		}
	} finally {
		cleanup();
	}
});

test("`trawl mcp` still rejects any other arguments instead of silently serving", async () => {
	// Only the bare alias is help: anything alongside it is refused the same
	// way as any other argument, and nothing reaches stdout.
	const { link, cleanup } = binLink("trawl-mcp-");
	try {
		for (const args of [["-f", "links"], ["--help", "extra"], ["extra", "-h"], ["--help", "--help"]]) {
			const { code, stdout, stderr } = await runBin(link, ["mcp", ...args], {}, { timeout: 15000 });
			assert.equal(code, 1, `trawl mcp ${args.join(" ")}: ${stderr}`);
			assert.equal(stdout, "", `trawl mcp ${args.join(" ")} wrote to stdout`);
			assert.match(stderr, /mcp takes no arguments/);
		}
	} finally {
		cleanup();
	}
});

// --- against a real browser -------------------------------------------------

const SPA = `<!doctype html>
<title>Fixture</title>
<div id="root"></div>
<script>
  document.getElementById("root").innerHTML =
    '<h1>Hydrated</h1><a href="https://example.com/a">First</a>';
</script>`;

const fixtureUrl = (html, name) => sharedFixtureUrl(html, name, "trawl-mcp-test-");

test("fetch_page renders a real JS-built page", opts, async () => {
	const result = await callTool("fetch_page", {
		url: fixtureUrl(SPA, "spa.html"),
	});
	assert.equal(result.isError, undefined);
	assert.match(text(result), /Hydrated/);
});

test("fetch_page honours format and selector against a real page", opts, async () => {
	const url = fixtureUrl(SPA, "spa.html");
	const html = await callTool("fetch_page", { url, format: "html" });
	assert.match(text(html), /<h1>Hydrated<\/h1>/);

	const title = await callTool("fetch_page", { url, format: "title" });
	assert.equal(text(title), "Fixture");

	const scoped = await callTool("fetch_page", {
		url: fixtureUrl(
			`<!doctype html><div id="a">alpha</div><div id="b">beta</div>`,
			"two.html",
		),
		selector: "#b",
	});
	assert.equal(text(scoped).trim(), "beta");
});

// Content inside an open shadow root is part of the page (#253), and
// fetch_page reads it through the same extraction the CLI does.
test("fetch_page returns content inside open shadow roots", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html>
<title>Components</title>
<my-card>
  <template shadowrootmode="open">
    <style>p { color: blue }</style>
    <p>Shadow intro</p>
    <slot></slot>
    <p hidden>Hidden shadow</p>
    <p>Shadow outro</p>
  </template>
  <a href="/light-link">Slotted light</a>
</my-card>`,
		"components.html",
	);
	const shown = ["Shadow intro", "Slotted light", "Shadow outro"];
	const page = text(await callTool("fetch_page", { url }));
	assert.deepEqual(page.split("\n").filter(Boolean), shown);

	const html = text(await callTool("fetch_page", { url, format: "html" }));
	for (const marker of [...shown, "Hidden shadow"]) assert.ok(html.includes(marker), marker);

	const markdown = text(await callTool("fetch_page", { url, format: "markdown" }));
	for (const marker of shown) assert.ok(markdown.includes(marker), marker);
	assert.ok(!markdown.includes("Hidden shadow"));

	const scoped = text(await callTool("fetch_page", { url, selector: "my-card" }));
	assert.deepEqual(scoped.split("\n").filter(Boolean), shown);
});

test("fetch_links returns the same list as -f links", opts, async () => {
	const url = fixtureUrl(SPA, "spa.html");
	const viaTool = await callTool("fetch_links", { url });
	const viaFormat = await callTool("fetch_page", { url, format: "links" });
	assert.match(text(viaTool), /https:\/\/example\.com\/a\tFirst/);
	assert.equal(text(viaTool), text(viaFormat));
});

test("fetch_links scopes a selector list the way -f links does", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html>
		<title>Links</title>
		<nav><a href="https://example.com/nav">Nav link</a></nav>
		<footer><a href="https://example.com/footer">Footer link</a></footer>`,
		"links.html",
	);
	const expected = "https://example.com/nav\tNav link\nhttps://example.com/footer\tFooter link";
	const viaTool = await callTool("fetch_links", { url, selector: "nav, footer" });
	const viaFormat = await callTool("fetch_page", {
		url,
		format: "links",
		selector: "nav, footer",
	});
	assert.equal(viaTool.isError, undefined);
	assert.equal(text(viaTool), expected);
	assert.equal(text(viaTool), text(viaFormat));

	// Through the bin symlink, the way a PATH install runs `trawl -f links`.
	const cli = await runViaBin(["-f", "links", "-s", "nav, footer", url], {}, "trawl-mcp-links-");
	assert.equal(cli.code, 0, cli.stderr);
	assert.equal(cli.stdout, `${expected}\n`);
});

test("against a real page, a 404 and a redirect each add their notice and a plain page adds none", opts, async () => {
	// A loopback origin is exempt from the pacing floor and the page budget,
	// so the three loads cost no waits. The real `page.url()` is what the
	// requested URL is compared against, normalized.
	const site = await serve({
		"/robots.txt": "User-agent: *\nAllow: /\n",
		"/start": (req, res) => {
			res.writeHead(302, { location: "/final" });
			res.end();
		},
		"/final": "<!doctype html><title>Final</title><p>landed</p>",
	});
	try {
		const missing = await callTool("fetch_links", { url: `${site.origin}/missing` });
		assert.equal(missing.isError, undefined);
		assert.equal(missing._meta.status, 404);
		assert.match(notice(missing), /HTTP 404/);

		const redirected = await callTool("fetch_page", { url: `${site.origin}/start` });
		assert.equal(redirected.isError, undefined);
		assert.equal(redirected._meta.status, 200);
		assert.equal(redirected._meta.finalUrl, `${site.origin}/final`);
		assert.match(text(redirected), /landed/);
		assert.ok(notice(redirected).includes(`${site.origin}/final`));

		const plain = await callTool("fetch_page", { url: `${site.origin}/final` });
		assert.equal(plain.isError, undefined);
		assert.equal(plain.content.length, 1);
		// A real render of a page-content format reports the frame list too,
		// empty for a page without iframes (#255).
		assert.deepEqual(plain._meta, {
			scrollsPerformed: 0,
			status: 200,
			finalUrl: `${site.origin}/final`,
			waitUntilFallback: null,
			framesOmitted: [],
		});
	} finally {
		await site.close();
	}
});
