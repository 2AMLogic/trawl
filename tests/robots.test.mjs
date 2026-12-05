// Parser/matcher tests for src/robots.mjs. Pure string in, verdict out —
// no network and no browser, so these always run.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { cookieHeaderFor } from "../src/cookies.mjs";
import {
	MAX_CRAWL_DELAY_MS,
	checkRobotsAllowed,
	crawlDelayMs,
	evaluateRobots,
	normalizeRobotsPath,
	parseRobotsTxt,
	productToken,
	robotsDenialMessage,
	SAFE_ERROR_CODES,
	safeErrorCode,
	selectGroup,
} from "../src/robots.mjs";
import { AWKWARD, assertNoValue, listen } from "./helpers.mjs";

const UA = "trawl/0.1.0 (+https://github.com/2AMLogic/trawl)";

function verdict(text, path, userAgent = UA) {
	return evaluateRobots(text, { userAgent, path });
}

test("extracts the product token from a full User-Agent string", () => {
	assert.equal(productToken(UA), "trawl");
	assert.equal(productToken("Trawl"), "trawl");
	assert.equal(productToken(""), "");
	assert.equal(productToken(undefined), "");
});

test("ignores comments, blank lines, and unknown directives", () => {
	const groups = parseRobotsTxt(`
# a comment

Sitemap: https://example.com/sitemap.xml
User-agent: *      # trailing comment
Host: example.com
Disallow: /private/
not a directive
`);
	assert.equal(groups.length, 1);
	assert.deepEqual(groups[0].agents, ["*"]);
	assert.deepEqual(
		groups[0].rules.map((r) => r.line),
		["Disallow: /private/"],
	);
});

test("treats directive names case-insensitively", () => {
	const groups = parseRobotsTxt("USER-AGENT: *\nDISALLOW: /x\nCRAWL-DELAY: 2");
	assert.equal(groups[0].rules[0].path, "/x");
	assert.equal(groups[0].crawlDelay, 2);
});

test("blocks a disallowed prefix and names the matched rule", () => {
	const { allowed, rule } = verdict(
		"User-agent: *\nDisallow: /private/",
		"/private/report.html",
	);
	assert.equal(allowed, false);
	assert.equal(rule, "Disallow: /private/");
});

test("allows a path no rule matches", () => {
	const { allowed, rule } = verdict(
		"User-agent: *\nDisallow: /private/",
		"/public/index.html",
	);
	assert.equal(allowed, true);
	assert.equal(rule, null);
});

test("matches against the query string as well as the path", () => {
	assert.equal(
		verdict("User-agent: *\nDisallow: /s?q=", "/s?q=secret").allowed,
		false,
	);
});

test("longest matching prefix wins", () => {
	const text = "User-agent: *\nDisallow: /a/\nAllow: /a/b/";
	assert.equal(verdict(text, "/a/x").allowed, false);
	const nested = verdict(text, "/a/b/c");
	assert.equal(nested.allowed, true);
	assert.equal(nested.rule, "Allow: /a/b/");
});

test("a longer Disallow beats a shorter Allow", () => {
	const text = "User-agent: *\nAllow: /a/\nDisallow: /a/b/";
	assert.equal(verdict(text, "/a/b/c").allowed, false);
});

test("Allow breaks a tie with Disallow of equal length", () => {
	const text = "User-agent: *\nDisallow: /docs\nAllow: /docs";
	const result = verdict(text, "/docs/intro");
	assert.equal(result.allowed, true);
	assert.equal(result.rule, "Allow: /docs");

	// Declaration order must not change the outcome.
	assert.equal(
		verdict("User-agent: *\nAllow: /docs\nDisallow: /docs", "/docs/intro")
			.allowed,
		true,
	);
});

test("an empty Disallow value allows everything", () => {
	assert.equal(verdict("User-agent: *\nDisallow:", "/anything").allowed, true);
});

test("Disallow: / blocks the whole site", () => {
	assert.equal(verdict("User-agent: *\nDisallow: /", "/").allowed, false);
});

// --- RFC 9309 §2.2.3: the `*` wildcard and the `$` end anchor ---

test("`*` matches any run of characters mid-path, including none", () => {
	const text = "User-agent: *\nDisallow: /private/*/drafts";
	assert.equal(verdict(text, "/private/x/drafts").allowed, false);
	assert.equal(verdict(text, "/private/a/b/drafts").allowed, false);
	// `*` spans `/`: RFC 9309 has no segment-scoped wildcard.
	assert.equal(verdict(text, "/private//drafts").allowed, false);
	assert.equal(verdict(text, "/private/x/other").allowed, true);
});

test("a trailing `*` is equivalent to the prefix before it", () => {
	const text = "User-agent: *\nDisallow: /fish*";
	assert.equal(verdict(text, "/fish.html").allowed, false);
	assert.equal(verdict(text, "/fishheads").allowed, false);
	assert.equal(verdict(text, "/fish").allowed, false);
	assert.equal(verdict(text, "/catfish").allowed, true);
});

test("a trailing `$` anchors the rule to the end of the path", () => {
	const text = "User-agent: *\nDisallow: /*.pdf$";
	assert.equal(verdict(text, "/docs/a.pdf").allowed, false);
	assert.equal(verdict(text, "/a.pdf").allowed, false);
	// The query string is part of the matched path, so it defeats the anchor.
	assert.equal(verdict(text, "/docs/a.pdf?x=1").allowed, true);
	assert.equal(verdict(text, "/a.pdf/more").allowed, true);
});

test("`$` is a literal character anywhere but the final position", () => {
	const text = "User-agent: *\nDisallow: /a$b";
	assert.equal(verdict(text, "/a$bc").allowed, false);
	assert.equal(verdict(text, "/ab").allowed, true);
});

test("`*` and `$` combine in one pattern", () => {
	const text = "User-agent: *\nDisallow: /archive/*/*.tar.gz$";
	assert.equal(verdict(text, "/archive/2024/backup.tar.gz").allowed, false);
	assert.equal(verdict(text, "/archive/a/b/c/x.tar.gz").allowed, false);
	assert.equal(verdict(text, "/archive/2024/backup.tar.gz.sig").allowed, true);
	// Needs a `/` after the first wildcard, which this path has no room for.
	assert.equal(verdict(text, "/archive/backup.tar.gz").allowed, true);
});

test("a longer Allow pattern overrides a shorter Disallow pattern", () => {
	const text = "User-agent: *\nDisallow: /docs/*\nAllow: /docs/*/public$";
	const allowed = verdict(text, "/docs/a/public");
	assert.equal(allowed.allowed, true);
	assert.equal(allowed.rule, "Allow: /docs/*/public$");
	assert.equal(verdict(text, "/docs/a/private").allowed, false);
});

test("Allow breaks an equal-length tie between wildcard patterns", () => {
	const text = "User-agent: *\nDisallow: /x/*/y\nAllow: /x/*/y";
	const result = verdict(text, "/x/a/y");
	assert.equal(result.allowed, true);
	assert.equal(result.rule, "Allow: /x/*/y");
});

test("`Disallow: *` matches every path; `Disallow: $` matches none", () => {
	assert.equal(
		verdict("User-agent: *\nDisallow: *", "/anything").allowed,
		false,
	);
	// An empty anchored pattern can never equal the `/` default path.
	assert.equal(verdict("User-agent: *\nDisallow: $", "/anything").allowed, true);
	assert.equal(verdict("User-agent: *\nDisallow: $", "").allowed, true);
});

// --- normalizeRobotsPath: one path in its RFC 9309 §2.2.2 form ---

test("normalizeRobotsPath decodes an escape that names an unreserved character", () => {
	// `A-Z a-z 0-9 - . _ ~`, whatever the case of the hex digits.
	assert.equal(normalizeRobotsPath("/a/%7Efile"), "/a/~file");
	assert.equal(normalizeRobotsPath("/%41%62%30%2d%2E%5f%7e"), "/Ab0-._~");
});

test("normalizeRobotsPath keeps every other escape, with uppercase hex", () => {
	// Reserved octets stay encoded, so they are never read as `/`, `*` or `$`.
	assert.equal(normalizeRobotsPath("/a%2fb"), "/a%2Fb");
	assert.equal(normalizeRobotsPath("/a%2ab%24"), "/a%2Ab%24");
	// So do a space, a control character and a non-ASCII octet.
	assert.equal(normalizeRobotsPath("/a%20b%0a%c3%a9"), "/a%20b%0A%C3%A9");
});

test("normalizeRobotsPath percent-encodes, as UTF-8, what is outside printable US-ASCII", () => {
	assert.equal(normalizeRobotsPath("/café"), "/caf%C3%A9");
	assert.equal(normalizeRobotsPath("a b"), "a%20b");
	assert.equal(normalizeRobotsPath("a\nb\x7f\u0080"), "a%0Ab%7F%C2%80");
	assert.equal(normalizeRobotsPath("😀"), "%F0%9F%98%80");
});

test("normalizeRobotsPath leaves every printable US-ASCII character as written", () => {
	// `!` to `~`, so `*`, `$`, `/`, `?`, `=` and `&` included. A `%` survives
	// here only because none of its neighbours makes a valid escape.
	let printable = "";
	for (let c = 0x21; c <= 0x7e; c++) printable += String.fromCharCode(c);
	assert.equal(normalizeRobotsPath(printable), printable);
	assert.equal(normalizeRobotsPath("/*.pdf$/s?q=a&b=c"), "/*.pdf$/s?q=a&b=c");
});

test("normalizeRobotsPath leaves a malformed escape as literal text", () => {
	assert.equal(normalizeRobotsPath("/a%G1b"), "/a%G1b");
	assert.equal(normalizeRobotsPath("/a%g1b"), "/a%g1b");
	assert.equal(normalizeRobotsPath("/a%7"), "/a%7");
	assert.equal(normalizeRobotsPath("/a%"), "/a%");
	// A lone `%` before a valid escape is literal; the escape still decodes.
	assert.equal(normalizeRobotsPath("/%%7E"), "/%~");
});

test("normalizeRobotsPath never throws and normalising twice is normalising once", () => {
	assert.equal(normalizeRobotsPath(undefined), "");
	for (const s of [null, "", 0, "%", "%%%", "\ud800", "\u0000", "é%dé", "%C3%A9%F0%9F"]) {
		const once = normalizeRobotsPath(s);
		assert.equal(typeof once, "string", String(s));
		assert.equal(normalizeRobotsPath(once), once, String(s));
	}
});

// --- RFC 9309 §2.2.2: percent-encoding is normalised on both sides ---
//
// The URL parser percent-encodes what is outside printable US-ASCII but does
// not decode an escaped unreserved character, so `new URL("https://x/a/%7Efile")`
// keeps `%7E` and `new URL("https://x/café").pathname` is `/caf%C3%A9`. Both
// the rule and the request path go through the same normalisation, so a rule
// matches however the two spell the same octets.

test("a rule spelled with a bare character also refuses its escaped spelling", () => {
	const text = "User-agent: *\nDisallow: /*~file";
	assert.equal(verdict(text, "/a/~file").allowed, false);
	assert.equal(verdict(text, "/a/%7Efile").allowed, false);
	// The hex digits of an escape are not significant.
	assert.equal(verdict(text, "/a/%7efile").allowed, false);
	assert.equal(verdict(text, "/a/xfile").allowed, true);
});

test("a rule may spell the escape itself, in either hex case", () => {
	for (const rule of ["/*%7Efile", "/*%7efile"]) {
		const text = `User-agent: *\nDisallow: ${rule}`;
		assert.equal(verdict(text, "/a/~file").allowed, false, rule);
		assert.equal(verdict(text, "/a/%7Efile").allowed, false, rule);
		assert.equal(verdict(text, "/a/xfile").allowed, true, rule);
	}
});

test("a non-ASCII rule is matched in its UTF-8 percent-encoded form", () => {
	const text = "User-agent: *\nDisallow: /café";
	assert.equal(verdict(text, "/caf%C3%A9").allowed, false);
	assert.equal(verdict(text, "/caf%c3%a9").allowed, false);
	assert.equal(verdict(text, "/cafe").allowed, true);
});

test("a reserved escape stays distinct from the character it names", () => {
	// `%2F` is a literal `/`, not a path separator, in a rule and in a path.
	const encoded = "User-agent: *\nDisallow: /a%2Fb";
	assert.equal(verdict(encoded, "/a%2Fb").allowed, false);
	assert.equal(verdict(encoded, "/a%2fb").allowed, false);
	assert.equal(verdict(encoded, "/a/b").allowed, true);
	assert.equal(verdict("User-agent: *\nDisallow: /a/b", "/a%2Fb").allowed, true);

	// `%2A` and `%24` name a literal `*` and `$`: never a wildcard or an
	// anchor, and not the character a path writes raw.
	const star = "User-agent: *\nDisallow: /a%2Ab";
	assert.equal(verdict(star, "/a%2Ab").allowed, false);
	assert.equal(verdict(star, "/aXb").allowed, true);
	assert.equal(verdict(star, "/a*b").allowed, true);
	const dollar = "User-agent: *\nDisallow: /*.pdf%24";
	assert.equal(verdict(dollar, "/docs/a.pdf%24").allowed, false);
	assert.equal(verdict(dollar, "/docs/a.pdf$").allowed, true);
	assert.equal(verdict(dollar, "/docs/a.pdf").allowed, true);
});

test("a malformed escape is literal text and never throws", () => {
	// Only ASCII `0-9`, `A-F` and `a-f` form an escape, so `%G1` is three
	// ordinary characters: neither decoded nor case-folded.
	const text = "User-agent: *\nDisallow: /a%G1b";
	assert.equal(verdict(text, "/a%G1b").allowed, false);
	assert.equal(verdict(text, "/a%g1b").allowed, true);
	// Matching resumes after it: a valid escape that follows still decodes.
	const mixed = "User-agent: *\nDisallow: /a%G1%7E";
	assert.equal(verdict(mixed, "/a%G1~").allowed, false);
	assert.equal(verdict(mixed, "/a%G1%7e").allowed, false);
	// A trailing `%` is literal too; the URL parser keeps it as written.
	assert.equal(verdict("User-agent: *\nDisallow: /a%", "/a%").allowed, false);
	// So is `%%7E`: a literal `%` followed by an escape.
	const doubled = "User-agent: *\nDisallow: /%%7E";
	assert.equal(verdict(doubled, "/%%7E").allowed, false);
	assert.equal(verdict(doubled, "/%~").allowed, false);
});

test("a denial quotes the rule line as written, whatever its escapes", () => {
	const text = "User-agent: *\nDisallow: /*%7efile";
	const result = verdict(text, "/a/~file");
	assert.equal(result.allowed, false);
	assert.equal(result.rule, "Disallow: /*%7efile");
	assert.equal(
		robotsDenialMessage(result),
		"robots.txt disallows this path (Disallow: /*%7efile). " +
			"Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
	);
	assert.equal(
		verdict("User-agent: *\nDisallow: /café", "/caf%C3%A9").rule,
		"Disallow: /café",
	);
});

test("longest match compares the rule as written, not its normalised form", () => {
	// `/*%7efile` is ten characters and `/*~file` eight; both normalise to the
	// same pattern, so the longer one as written is the more specific rule.
	const disallowLonger = "User-agent: *\nAllow: /*~file\nDisallow: /*%7efile";
	const refused = verdict(disallowLonger, "/a/~file");
	assert.equal(refused.allowed, false);
	assert.equal(refused.rule, "Disallow: /*%7efile");

	const allowLonger = "User-agent: *\nDisallow: /*~file\nAllow: /*%7efile";
	const allowed = verdict(allowLonger, "/a/~file");
	assert.equal(allowed.allowed, true);
	assert.equal(allowed.rule, "Allow: /*%7efile");
});

test("a wildcard rule's denial message still quotes the matched rule line", () => {
	const result = verdict("User-agent: *\nDisallow: /*.pdf$", "/docs/a.pdf");
	assert.equal(result.allowed, false);
	assert.equal(result.rule, "Disallow: /*.pdf$");
	assert.equal(
		robotsDenialMessage(result),
		"robots.txt disallows this path (Disallow: /*.pdf$). " +
			"Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
	);
});

test("wildcard matching is bounded: a pathological rule cannot hang", () => {
	// `/*a*a*a*a*a*b` against a run of `a` with no `b` is the shape that makes
	// a naive `*` -> `.*` regex backtrack catastrophically: measured at 7.6s
	// for a 120-character path, growing ~4x per 20 characters. The segment
	// matcher is O(path x pattern) with no backtracking, so it returns in
	// well under a millisecond. The 1,000ms bound is ample for the matcher and
	// still fails loudly on a regex regression.
	const text = "User-agent: *\nDisallow: /*a*a*a*a*a*b";

	const smallStart = process.hrtime.bigint();
	assert.equal(verdict(text, `/${"a".repeat(120)}`).allowed, true);
	const smallMs = Number(process.hrtime.bigint() - smallStart) / 1e6;
	assert.ok(smallMs < 1000, `120-character path took ${smallMs.toFixed(1)}ms`);

	// Only reached when the bound above held, so a regressed implementation
	// fails on the 120-character case rather than hanging here.
	const bigStart = process.hrtime.bigint();
	assert.equal(verdict(text, `/${"a".repeat(100_000)}`).allowed, true);
	const bigMs = Number(process.hrtime.bigint() - bigStart) / 1e6;
	assert.ok(bigMs < 1000, `100,000-character path took ${bigMs.toFixed(1)}ms`);
});

test("a group naming our product token wins over the wildcard group", () => {
	const text = `User-agent: *
Disallow: /

User-agent: trawl
Disallow: /private/`;
	assert.equal(verdict(text, "/public").allowed, true);
	assert.equal(verdict(text, "/private/x").allowed, false);
});

test("User-agent group matching is case-insensitive", () => {
	const text = "User-agent: *\nDisallow: /\n\nUser-agent: TRAWL\nDisallow:";
	assert.equal(verdict(text, "/anything").allowed, true);
});

test("falls back to the wildcard group when no group names us", () => {
	const text = "User-agent: googlebot\nDisallow:\n\nUser-agent: *\nDisallow: /x";
	assert.equal(verdict(text, "/x/y").allowed, false);
});

test("allows everything when no group applies at all", () => {
	const text = "User-agent: googlebot\nDisallow: /";
	assert.equal(verdict(text, "/anything").allowed, true);
});

test("consecutive User-agent lines share one group", () => {
	const text = "User-agent: trawl\nUser-agent: otherbot\nDisallow: /shared/";
	assert.equal(verdict(text, "/shared/x").allowed, false);
});

test("merges repeated groups for the same agent", () => {
	const text = `User-agent: *
Disallow: /a/

User-agent: *
Disallow: /b/`;
	assert.equal(verdict(text, "/a/x").allowed, false);
	assert.equal(verdict(text, "/b/x").allowed, false);
});

test("extracts Crawl-delay from the selected group only", () => {
	const text = `User-agent: *
Crawl-delay: 30
Disallow:

User-agent: trawl
Crawl-delay: 2
Disallow:`;
	assert.equal(verdict(text, "/").crawlDelay, 2);
	assert.equal(
		evaluateRobots(text, { userAgent: "otherbot/1.0", path: "/" }).crawlDelay,
		30,
	);
});

test("ignores a non-numeric Crawl-delay", () => {
	const result = verdict("User-agent: *\nCrawl-delay: soon", "/");
	assert.equal(result.crawlDelay, null);
});

test("clamps Crawl-delay to the documented maximum", () => {
	assert.equal(crawlDelayMs(2), 2000);
	assert.equal(crawlDelayMs(86400), MAX_CRAWL_DELAY_MS);
	assert.equal(crawlDelayMs(0), 0);
	assert.equal(crawlDelayMs(null), 0);
	assert.equal(crawlDelayMs(undefined), 0);
});

test("survives empty and garbage input without throwing", () => {
	assert.equal(verdict("", "/x").allowed, true);
	assert.equal(verdict("\x00\x01 nonsense ][", "/x").allowed, true);
	assert.equal(verdict(undefined, "/x").allowed, true);
	assert.equal(selectGroup([], UA), null);
});

test("ignores rules that appear before any User-agent line", () => {
	const text = "Disallow: /\nUser-agent: *\nDisallow:";
	assert.equal(verdict(text, "/x").allowed, true);
});

// --- checkRobotsAllowed, with fetch injected (still no network) ---

const ok = (body) => ({ ok: true, status: 200, text: async () => body });

test("fetches /robots.txt at the origin root and evaluates the path", async () => {
	const seen = [];
	const result = await checkRobotsAllowed(
		"https://example.com/private/deep/page?x=1",
		{
			userAgent: UA,
			fetch: async (url, init) => {
				seen.push([url, init.headers["User-Agent"]]);
				return ok("User-agent: *\nDisallow: /private/");
			},
		},
	);
	assert.deepEqual(seen, [["https://example.com/robots.txt", UA]]);
	assert.equal(result.allowed, false);
	assert.equal(result.rule, "Disallow: /private/");
});

test("a URL's own escapes are normalised before its path is matched", async () => {
	// The URL parser writes `café` as `%C3%A9` and leaves `%7e` as typed.
	const body = "User-agent: *\nDisallow: /*~file\nDisallow: /café";
	const check = (url) =>
		checkRobotsAllowed(url, { userAgent: UA, fetch: async () => ok(body) });
	assert.equal((await check("https://example.com/a/%7efile")).allowed, false);
	assert.equal((await check("https://example.com/café")).rule, "Disallow: /café");
	assert.equal((await check("https://example.com/a/xfile")).allowed, true);
});

// RFC 9309 §2.3.1.3: any 4xx means "unavailable" — no restrictions apply.
// 429 stays in this class; persistent throttling is separate work (#39).
for (const status of [400, 401, 403, 404, 410, 429]) {
	test(`allows everything on a ${status} robots.txt`, async () => {
		const result = await checkRobotsAllowed("https://example.com/private/x", {
			userAgent: UA,
			fetch: async () => ({
				ok: false,
				status,
				text: async () => "User-agent: *\nDisallow: /",
			}),
		});
		assert.deepEqual(result, { allowed: true, rule: null, crawlDelay: null });
	});
}

test("a 204 (empty body) is parsed, not treated as a failure", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		fetch: async () => ({ ok: true, status: 204, text: async () => "" }),
	});
	assert.deepEqual(result, { allowed: true, rule: null, crawlDelay: null });
});

test("a 200 with malformed text stays on the parser path", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		fetch: async () => ok("  nonsense ][\n<html>503</html>"),
	});
	assert.equal(result.allowed, true);
	assert.equal(result.failure, undefined);
});

// RFC 9309 §2.3.1.4: a server error means "unreachable" — complete disallow.
for (const status of [500, 502, 503, 599]) {
	test(`denies everything on a ${status} robots.txt, with no fictitious rule`, async () => {
		const result = await checkRobotsAllowed("https://example.com/public/x", {
			userAgent: UA,
			fetch: async () => ({
				ok: false,
				status,
				// Even a permissive body must not be consulted.
				text: async () => "User-agent: *\nDisallow:",
			}),
		});
		assert.equal(result.allowed, false);
		assert.equal(result.rule, null);
		assert.deepEqual(result.failure, {
			url: "https://example.com/robots.txt",
			kind: "server-error",
			status,
		});
	});
}

test("denies on a network error and names the cause", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		fetch: async () => {
			// The shape Node's fetch actually throws.
			throw new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			});
		},
	});
	assert.equal(result.allowed, false);
	assert.equal(result.rule, null);
	assert.equal(result.failure.kind, "network-error");
	assert.equal(result.failure.detail, "ECONNREFUSED");
	assert.equal(result.failure.status, undefined);
});

test("denies on a plain thrown error", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		fetch: async () => {
			throw new Error("boom");
		},
	});
	assert.equal(result.allowed, false);
	assert.equal(result.failure.kind, "network-error");
	assert.equal(result.failure.detail, "boom");
});

test("denies when the robots.txt fetch times out awaiting headers", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		timeout: 10,
		fetch: (_url, init) =>
			new Promise((_resolve, reject) => {
				init.signal.addEventListener("abort", () =>
					reject(new Error("aborted")),
				);
			}),
	});
	assert.equal(result.allowed, false);
	assert.equal(result.rule, null);
	assert.deepEqual(result.failure, {
		url: "https://example.com/robots.txt",
		kind: "timeout",
		timeout: 10,
	});
});

test("denies when the robots.txt body read times out", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		timeout: 10,
		fetch: async (_url, init) => ({
			ok: true,
			status: 200,
			text: () =>
				new Promise((_resolve, reject) => {
					init.signal.addEventListener("abort", () =>
						reject(new Error("aborted")),
					);
				}),
		}),
	});
	assert.equal(result.allowed, false);
	assert.equal(result.rule, null);
	assert.equal(result.failure.kind, "timeout");
});

test("denies when the body read fails after a 2xx", async () => {
	const result = await checkRobotsAllowed("https://example.com/private/x", {
		userAgent: UA,
		fetch: async () => ({
			ok: true,
			status: 200,
			text: async () => {
				throw new Error("terminated");
			},
		}),
	});
	assert.equal(result.allowed, false);
	assert.equal(result.rule, null);
	assert.deepEqual(result.failure, {
		url: "https://example.com/robots.txt",
		kind: "read-error",
		status: 200,
		detail: "terminated",
	});
});

test("clears its timer once the fetch settles", async () => {
	// A leaked 10s timer would hold the event loop open; settle fast and make
	// sure nothing aborts afterwards.
	let signal;
	await checkRobotsAllowed("https://example.com/x", {
		timeout: 20,
		fetch: async (_url, init) => {
			signal = init.signal;
			return ok("");
		},
	});
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(signal.aborted, false);
});

test("never sends userinfo from the page URL to robots.txt", async () => {
	const seen = [];
	await checkRobotsAllowed("https://user:secret@example.com/x", {
		fetch: async (url) => {
			seen.push(url);
			return ok("");
		},
	});
	assert.deepEqual(seen, ["https://example.com/robots.txt"]);
});

// --- the `gate` hook (cross-run pacing waits here, before the fetch) ---

test("gate wraps the fetch: nothing is sent until it calls start()", async () => {
	const events = [];
	const result = await checkRobotsAllowed("https://example.com/x", {
		fetch: async () => {
			events.push("fetch");
			return ok("User-agent: *\nCrawl-delay: 2\n");
		},
		gate: async (start) => {
			events.push("gate");
			await new Promise((resolve) => setTimeout(resolve, 5));
			events.push("start");
			return start();
		},
	});
	assert.deepEqual(events, ["gate", "start", "fetch"]);
	assert.equal(result.allowed, true);
	assert.equal(result.crawlDelay, 2);
});

test("time spent waiting in the gate does not count against the robots timeout", async () => {
	const result = await checkRobotsAllowed("https://example.com/x", {
		timeout: 20,
		fetch: async (_url, init) => {
			assert.equal(init.signal.aborted, false);
			return ok("");
		},
		gate: async (start) => {
			await new Promise((resolve) => setTimeout(resolve, 60));
			return start();
		},
	});
	assert.equal(result.allowed, true);
	assert.equal(result.failure, undefined);
});

test("an error from the gate before start() propagates instead of reading as a network error", async () => {
	let fetched = false;
	await assert.rejects(
		checkRobotsAllowed("https://example.com/x", {
			fetch: async () => {
				fetched = true;
				return ok("");
			},
			gate: async () => {
				throw new Error("pacing: gave up");
			},
		}),
		/pacing: gave up/,
	);
	assert.equal(fetched, false);
});

test("a fetch failure inside the gate is still a network-error verdict", async () => {
	const result = await checkRobotsAllowed("https://example.com/x", {
		fetch: async () => {
			throw new Error("boom");
		},
		gate: (start) => start(),
	});
	assert.equal(result.allowed, false);
	assert.equal(result.failure.kind, "network-error");
});

// --- robotsDenialMessage ---

test("a matched-rule denial keeps the existing wording", () => {
	assert.equal(
		robotsDenialMessage({ allowed: false, rule: "Disallow: /x" }),
		"robots.txt disallows this path (Disallow: /x). Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
	);
});

test("each retrieval failure names robots.txt, its cause, cookies, and the override", () => {
	const url = "https://example.com/robots.txt";
	const cases = [
		[{ kind: "server-error", status: 503 }, /returned HTTP 503 \(server error\)/],
		[{ kind: "network-error", detail: "ENOTFOUND" }, /network error: ENOTFOUND/],
		[{ kind: "timeout", timeout: 10000 }, /timed out after 10000ms/],
		[{ kind: "read-error", status: 200, detail: "terminated" }, /reading the body of .* failed \(terminated\)/],
	];
	for (const [failure, cause] of cases) {
		const message = robotsDenialMessage({
			allowed: false,
			rule: null,
			failure: { url, ...failure },
		});
		assert.match(message, /^robots\.txt is unreachable: /);
		assert.ok(message.includes(url), message);
		assert.match(message, cause);
		assert.doesNotMatch(message, /disallows this path/);
		assert.match(message, /no browser-profile cookies/);
		assert.match(message, /Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\.$/);
	}
});

// --- the Cookie header (#79) ---

test("a cookie string is sent as the Cookie header, and only when given", async () => {
	const seen = [];
	const fetch = async (_url, init) => {
		seen.push(init.headers);
		return ok("User-agent: *\nDisallow:\n");
	};
	await checkRobotsAllowed("https://example.com/", { userAgent: UA, fetch, cookie: "a=1; b=2" });
	await checkRobotsAllowed("https://example.com/", { userAgent: UA, fetch });
	await checkRobotsAllowed("https://example.com/", { userAgent: UA, fetch, cookie: "" });
	assert.deepEqual(seen, [
		{ "User-Agent": UA, Cookie: "a=1; b=2" },
		{ "User-Agent": UA },
		{ "User-Agent": UA },
	]);
});

test("a cookie never reaches the verdict or the denial message", async () => {
	const secret = "s3cr3t-c00kie-VALUE";
	const verdicts = [
		await checkRobotsAllowed("https://example.com/", {
			cookie: `k=${secret}`,
			fetch: async () => ({ ok: false, status: 503, text: async () => "" }),
		}),
		await checkRobotsAllowed("https://example.com/", {
			cookie: `k=${secret}`,
			fetch: async () => {
				throw new Error("boom");
			},
		}),
	];
	for (const v of verdicts) {
		assert.equal(v.allowed, false);
		const message = robotsDenialMessage(v, { sentCookies: true });
		assert.ok(!JSON.stringify(v).includes(secret));
		assert.ok(!message.includes(secret), message);
		assert.doesNotMatch(message, /no browser-profile cookies/);
		assert.match(message, /^robots\.txt is unreachable: .*Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\.$/);
	}
});

// --- the Cookie header goes out as UTF-8 bytes, encoded once (#89) ---

test("checkRobotsAllowed sends a ready byte-string cookie header unchanged and does not throw", async () => {
	let raw;
	const server = createServer((req, res) => {
		raw = req.rawHeaders;
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("User-agent: *\nDisallow:\n");
	});
	const { origin, close } = await listen(server);
	try {
		const url = `${origin}/page`;
		for (const [value, hex] of [
			["snow\u2603man", "736e6f77e298836d616e"],
			["caf\u00e9", "636166c3a9"],
		]) {
			raw = undefined;
			const v = await checkRobotsAllowed(url, { cookie: cookieHeaderFor([{ name: "p", value, domain: "127.0.0.1", path: "/" }], `${new URL(url).origin}/robots.txt`) });
			assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: null });
			const header = raw[raw.findIndex((h) => h.toLowerCase() === "cookie") + 1];
			assert.equal(Buffer.from(header, "latin1").toString("hex"), `703d${hex}`);
		}
	} finally {
		await close();
	}
});

test("without sentCookies the cookie note is kept verbatim", () => {
	const verdict = { allowed: false, rule: null, failure: { url: "https://e.com/robots.txt", kind: "server-error", status: 503 } };
	assert.equal(robotsDenialMessage(verdict), robotsDenialMessage(verdict, { sentCookies: false }));
	assert.equal(
		robotsDenialMessage(verdict, { sentCookies: true }),
		"robots.txt is unreachable: https://e.com/robots.txt returned HTTP 503 (server error). RFC 9309 treats an unreachable robots.txt as disallowing the whole site. Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
	);
});

// --- #87: with a Cookie header sent, a failure is a code or fixed text ---

// `AWKWARD` and `assertNoValue` are shared (tests/helpers.mjs): every
// character JSON or URL encoding rewrites, so an echo in any encoding differs
// from the raw value; any 6-character run of it counts as a leak.

// Errors that quote the header everywhere an error can carry text.
function quotingErrors(header) {
	const quoted = `Headers.append: "${header}" is an invalid header value.`;
	const withStack = new TypeError(quoted);
	withStack.stack = `TypeError: ${quoted}\n    at ${header}`;
	return [
		new TypeError(quoted),
		withStack,
		new TypeError("fetch failed", { cause: new Error(quoted) }),
		new TypeError("fetch failed", { cause: quoted }),
		Object.assign(new TypeError("fetch failed"), { header, headers: { cookie: header }, code: header }),
		Object.assign(new TypeError("fetch failed"), { cause: { code: header, message: header } }),
		// A code that contains an allowlisted one is not that code.
		Object.assign(new TypeError("fetch failed"), { cause: { code: `ECONNREFUSED ${header}` } }),
		header, // a thrown string
		{ message: header, toString: () => header },
	];
}

test("with a cookie sent, the failure detail is fixed text, whatever the error says", async () => {
	const header = `k=${AWKWARD}`;
	for (const err of quotingErrors(header)) {
		for (const where of ["fetch", "body"]) {
			const fetch =
				where === "fetch"
					? async () => {
							throw err;
						}
					: async () => ({ ok: true, status: 200, text: async () => Promise.reject(err) });
			const v = await checkRobotsAllowed("https://example.com/", { cookie: header, fetch });
			assert.equal(v.allowed, false);
			assert.equal(v.failure.kind, where === "fetch" ? "network-error" : "read-error");
			assert.equal(v.failure.detail, "request failed");
			const message = robotsDenialMessage(v, { sentCookies: true });
			assert.ok(message.includes("(network error: request failed)") || message.includes("failed (request failed)"), message);
			assertNoValue([JSON.stringify(v), message]);
		}
	}
});

test("with a cookie sent, an allowlisted code is kept, read from cause first", async () => {
	const header = `k=${AWKWARD}`;
	const run = (err) =>
		checkRobotsAllowed("https://example.com/", {
			cookie: header,
			fetch: async () => {
				throw err;
			},
		});
	const cases = [
		[new TypeError(`fetch failed ${header}`, { cause: Object.assign(new Error(header), { code: "ECONNREFUSED" }) }), "ECONNREFUSED"],
		[Object.assign(new Error(header), { code: "UND_ERR_SOCKET" }), "UND_ERR_SOCKET"],
		[Object.assign(new Error(header), { code: "ENOTFOUND", cause: { code: "ECONNRESET" } }), "ECONNRESET"],
		// cause.code not allowlisted: falls through to err.code.
		[Object.assign(new Error(header), { code: "EAI_AGAIN", cause: { code: header } }), "EAI_AGAIN"],
	];
	for (const [err, code] of cases) {
		const v = await run(err);
		assert.equal(v.failure.detail, code);
		const message = robotsDenialMessage(v, { sentCookies: true });
		assert.ok(message.includes(`(network error: ${code})`), message);
		assertNoValue([JSON.stringify(v), message]);
	}
});

test("safeErrorCode reads defensively: throwing getters and odd shapes are no code", () => {
	const throwing = (key) =>
		Object.defineProperty(new Error("x"), key, {
			get() {
				throw new Error(`getter k=${AWKWARD}`);
			},
		});
	assert.equal(safeErrorCode(throwing("code")), undefined);
	assert.equal(safeErrorCode(throwing("cause")), undefined);
	const causeThrows = Object.assign(throwing("cause"), { code: "ECONNRESET" });
	assert.equal(safeErrorCode(causeThrows), "ECONNRESET");
	const proxy = new Proxy({}, { get() { throw new Error(AWKWARD); } });
	assert.equal(safeErrorCode(proxy), undefined);
	for (const odd of [undefined, null, 0, "ECONNREFUSED", { code: 1 }, { code: ["ECONNREFUSED"] }, { code: "econnrefused" }]) {
		assert.equal(safeErrorCode(odd), undefined);
	}
	assert.ok(SAFE_ERROR_CODES.has("ECONNREFUSED") && SAFE_ERROR_CODES.has("UND_ERR_SOCKET"));
	for (const code of SAFE_ERROR_CODES) assert.match(code, /^[A-Z][A-Z0-9_]+$/);
});

test("with a cookie sent, a throwing getter on the error does not escape", async () => {
	for (const key of ["message", "cause", "code"]) {
		const err = Object.defineProperty(new Error("x"), key, {
			get() {
				throw new Error(`getter k=${AWKWARD}`);
			},
		});
		const v = await checkRobotsAllowed("https://example.com/", {
			cookie: `k=${AWKWARD}`,
			fetch: async () => {
				throw err;
			},
		});
		assert.equal(v.failure.detail, "request failed");
	}
});

test("without a cookie the error is described as before (cookie-less runs unchanged)", async () => {
	const cases = [
		[new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }), "ECONNREFUSED"],
		[new TypeError("fetch failed", { cause: new Error("bad port") }), "bad port"],
		[Object.assign(new Error("boom"), { code: "NOT_ALLOWLISTED" }), "NOT_ALLOWLISTED"],
		[new Error("boom"), "boom"],
	];
	for (const cookie of [undefined, ""]) {
		for (const [err, detail] of cases) {
			const v = await checkRobotsAllowed("https://example.com/", {
				...(cookie !== undefined && { cookie }),
				fetch: async () => {
					throw err;
				},
			});
			assert.equal(v.failure.detail, detail);
		}
	}
});

// --- #93: the cookie note on --profile, and the plain wording pinned ---

test("the plain-path cookie note is byte-identical; --profile gets its own fixed note", () => {
	const verdict = { allowed: false, rule: null, failure: { url: "https://e.com/robots.txt", kind: "server-error", status: 503 } };
	const head = "robots.txt is unreachable: https://e.com/robots.txt returned HTTP 503 (server error). RFC 9309 treats an unreachable robots.txt as disallowing the whole site. ";
	assert.equal(
		robotsDenialMessage(verdict),
		`${head}The robots.txt request sends no browser-profile cookies, so a cookie-gated robots.txt can fail here even when the page itself would load. Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.`,
	);
	assert.equal(
		robotsDenialMessage(verdict, { profile: true }),
		`${head}No cookie from the profile matched robots.txt, so the request carried none, and a cookie-gated robots.txt can fail here even when the page itself would load. Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.`,
	);
	// With cookies sent there is no note on either path.
	assert.equal(robotsDenialMessage(verdict, { sentCookies: true, profile: true }), `${head}Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.`);
	// A matched rule never had a note.
	assert.equal(
		robotsDenialMessage({ allowed: false, rule: "Disallow: /" }, { profile: true }),
		"robots.txt disallows this path (Disallow: /). Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
	);
});

// --- #93: a cross-origin redirect drops the Cookie header; say so ---

const REDIRECT_HINT =
	"The robots.txt request was redirected to another origin, and cookies are not sent across a cross-origin redirect, so a cookie-gated robots.txt there was requested without them. ";

// Two local servers (two ports, so two origins). `a` redirects /robots.txt to
// `to(a, b)`; `b` serves a robots.txt that answers 503 without `gate=open`,
// or `body` with it. Records each robots request's Cookie header.
async function redirectRig({ to, body = "User-agent: *\nDisallow:\n" }) {
	const seen = [];
	const handler = (name) => (req, res) => {
		seen.push({ at: name, url: req.url, cookie: req.headers.cookie ?? null });
		if (name === "a" && req.url === "/robots.txt") {
			res.writeHead(301, { location: to(origins) });
			return res.end();
		}
		const open = (req.headers.cookie ?? "").split("; ").includes("gate=open");
		res.writeHead(open ? 200 : 503, { "content-type": "text/plain" });
		res.end(open ? body : "busy");
	};
	const a = createServer(handler("a"));
	const b = createServer(handler("b"));
	const [la, lb] = await Promise.all([listen(a), listen(b)]);
	const origins = { a: la.origin, b: lb.origin };
	return {
		...origins,
		seen,
		close: () => Promise.all([la.close(), lb.close()]),
	};
}

test("a cookie-carrying robots.txt redirected to another origin is refused with a fixed hint", async () => {
	const rig = await redirectRig({ to: (o) => `${o.b}/robots.txt` });
	try {
		const v = await checkRobotsAllowed(`${rig.a}/page`, { userAgent: UA, cookie: "gate=open" });
		// The second hop went without the header (Node fetch), so the gate shut.
		assert.deepEqual(
			rig.seen.map((s) => [s.at, s.cookie]),
			[["a", "gate=open"], ["b", null]],
		);
		assert.deepEqual(v, {
			allowed: false,
			rule: null,
			crawlDelay: null,
			failure: { url: `${rig.a}/robots.txt`, kind: "server-error", status: 503 },
			crossOriginRedirect: true,
		});
		const message = robotsDenialMessage(v, { sentCookies: true });
		assert.equal(
			message,
			`robots.txt is unreachable: ${rig.a}/robots.txt returned HTTP 503 (server error). RFC 9309 treats an unreachable robots.txt as disallowing the whole site. ${REDIRECT_HINT}Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.`,
		);
		// Fixed text: the final URL is not named.
		assert.ok(!message.includes(rig.b), message);
		assert.equal(robotsDenialMessage(v, { sentCookies: true, profile: true }), message);
	} finally {
		await rig.close();
	}
});

test("a matched-rule denial after a cross-origin redirect carries no hint", async () => {
	const rig = await redirectRig({ to: (o) => `${o.b}/robots.txt` });
	try {
		const v = await checkRobotsAllowed(`${rig.a}/page`, {
			userAgent: UA,
			cookie: "x=1",
			fetch: async (url, init) => {
				const r = await fetch(url, init);
				// The real redirect's `redirected` and `url`, with a disallowing
				// robots.txt in place of `b`'s 503.
				return { ok: true, status: 200, redirected: r.redirected, url: r.url, text: async () => "User-agent: *\nDisallow: /\n" };
			},
		});
		assert.equal(v.crossOriginRedirect, true);
		assert.equal(
			robotsDenialMessage(v, { sentCookies: true }),
			"robots.txt disallows this path (Disallow: /). Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.",
		);
	} finally {
		await rig.close();
	}
});

test("no hint without a Cookie header: the verdict and message are as before", async () => {
	const rig = await redirectRig({ to: (o) => `${o.b}/robots.txt` });
	try {
		for (const cookie of [undefined, ""]) {
			const v = await checkRobotsAllowed(`${rig.a}/page`, { userAgent: UA, ...(cookie !== undefined && { cookie }) });
			assert.deepEqual(v, {
				allowed: false,
				rule: null,
				crawlDelay: null,
				failure: { url: `${rig.a}/robots.txt`, kind: "server-error", status: 503 },
			});
			assert.doesNotMatch(robotsDenialMessage(v), /redirected/);
		}
	} finally {
		await rig.close();
	}
});

test("a same-origin redirect keeps the Cookie header and gets no hint", async () => {
	const rig = await redirectRig({ to: (o) => `${o.a}/real-robots.txt`, body: "User-agent: *\nDisallow: /page\n" });
	try {
		const v = await checkRobotsAllowed(`${rig.a}/page`, { userAgent: UA, cookie: "gate=open" });
		assert.deepEqual(
			rig.seen.map((s) => [s.at, s.url, s.cookie]),
			[
				["a", "/robots.txt", "gate=open"],
				["a", "/real-robots.txt", "gate=open"],
			],
		);
		assert.deepEqual(v, { allowed: false, rule: "Disallow: /page", crawlDelay: null });
		// Allowed through a cross-origin redirect: nothing to hint at.
		const ok2 = await checkRobotsAllowed(`${rig.a}/other`, { userAgent: UA, cookie: "gate=open" });
		assert.deepEqual(ok2, { allowed: true, rule: null, crawlDelay: null });
	} finally {
		await rig.close();
	}
});

test("the redirect check reads defensively: odd or throwing responses get no hint", async () => {
	const responses = [
		{ ok: false, status: 503, text: async () => "" },
		{ ok: false, status: 503, redirected: true, text: async () => "" },
		{ ok: false, status: 503, redirected: true, url: "", text: async () => "" },
		{ ok: false, status: 503, redirected: true, url: "not a url", text: async () => "" },
		{ ok: false, status: 503, redirected: "yes", url: "https://other.example/robots.txt", text: async () => "" },
		{ ok: false, status: 503, redirected: true, url: "https://example.com/elsewhere", text: async () => "" },
		Object.defineProperty({ ok: false, status: 503, text: async () => "" }, "redirected", {
			get() {
				throw new Error("k=s3cr3t");
			},
		}),
	];
	for (const response of responses) {
		const v = await checkRobotsAllowed("https://example.com/", { cookie: "k=1", fetch: async () => response });
		assert.equal(v.allowed, false);
		assert.equal(v.crossOriginRedirect, undefined);
	}
	// http -> https on the same host is another origin.
	const v = await checkRobotsAllowed("http://example.com/", {
		cookie: "k=1",
		fetch: async () => ({ ok: false, status: 503, redirected: true, url: "https://example.com/robots.txt", text: async () => "" }),
	});
	assert.equal(v.crossOriginRedirect, true);
});
