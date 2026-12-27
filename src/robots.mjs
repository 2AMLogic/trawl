// A small, dependency-free robots.txt parser and matcher.
//
// Scope is the RFC 9309 baseline: `User-agent` grouping, `Allow`/`Disallow`
// path matching (longest match wins, `Allow` breaks a tie), and `Crawl-delay`.
// Rule paths honour the §2.2.3 special characters: `*` matches any run of
// characters and a trailing `$` anchors the match to the end of the path.
// A rule path and the request path are each put in their §2.2.2 form first
// (`normalizeRobotsPath`), so two spellings of the same octets match.
//
// This is a politeness mechanism, not a security boundary. Retrieval
// failures follow RFC 9309 §2.3.1.3–4: a 4xx ("unavailable") means no
// restrictions apply, while a 5xx, network error, or timeout ("unreachable")
// means a complete disallow. A robots.txt that *was* retrieved but does not
// parse is treated as allowing everything.

import { throwIfAborted } from "./abort.mjs";

// Cap for the robots.txt fetch itself, so a hanging robots.txt cannot
// dominate an invocation that has a much larger page timeout.
export const ROBOTS_TIMEOUT_MS = 10000;

// Cap for `Crawl-delay`. Real-world robots.txt files sometimes specify
// absurd values (86400 is not rare); we clamp rather than reject so the
// tool stays polite without hanging.
export const MAX_CRAWL_DELAY_MS = 60000;

const ALLOWED = Object.freeze({ allowed: true, rule: null, crawlDelay: null });

// The product token is the leading `name` of a `name/version (comment)` UA
// string — the part robots.txt `User-agent` lines are matched against.
export function productToken(userAgent) {
	if (!userAgent) return "";
	const [token] = String(userAgent).trim().split(/[\s/]/, 1);
	return (token ?? "").toLowerCase();
}

// One `%XX` escape (two hex digits, either case) or, failing that, one code
// point: under the `u` flag a surrogate pair is a single unit.
const ESCAPE_OR_CHAR = /%[0-9A-Fa-f]{2}|[\s\S]/gu;

// RFC 3986 unreserved characters, by code point: `A-Z a-z 0-9 - . _ ~`.
function isUnreserved(code) {
	return (
		(code >= 0x41 && code <= 0x5a) ||
		(code >= 0x61 && code <= 0x7a) ||
		(code >= 0x30 && code <= 0x39) ||
		code === 0x2d ||
		code === 0x2e ||
		code === 0x5f ||
		code === 0x7e
	);
}

// A code point as percent-encoded UTF-8 with uppercase hex, as the URL parser
// writes it. An unpaired surrogate becomes U+FFFD, as it does there.
function percentEncode(ch) {
	const octets = Buffer.from(ch, "utf8").toString("hex").toUpperCase();
	return octets.replace(/../g, (byte) => `%${byte}`);
}

// Put one path in its RFC 9309 §2.2.2 form, the same way for a rule path and
// for the request path:
//   - a `%XX` escape naming an unreserved character is decoded, so a rule's
//     `~` matches a URL's `%7E` and the other way round;
//   - any other escape is kept, its hex digits uppercased. One naming a
//     reserved character stays encoded, so it is never read as the `/`, `*`
//     or `$` it names: `%2A` is a literal asterisk, never a wildcard;
//   - a character outside printable US-ASCII is percent-encoded as UTF-8, as
//     the URL parser encodes it in a request path;
//   - everything else, `*` and `$` included, is left as written. A `%` that
//     does not start a valid escape is literal text, so this never throws.
// Applying it to its own output changes nothing.
export function normalizeRobotsPath(s) {
	return String(s ?? "").replace(ESCAPE_OR_CHAR, (token) => {
		if (token[0] === "%" && token.length === 3) {
			const octet = Number.parseInt(token.slice(1), 16);
			if (isUnreserved(octet)) return String.fromCharCode(octet);
			return `%${token.slice(1).toUpperCase()}`;
		}
		const code = token.codePointAt(0);
		return code >= 0x21 && code <= 0x7e ? token : percentEncode(token);
	});
}

// Parse into ordered groups. Consecutive `User-agent` lines share one group;
// the first rule line closes the group's header, so a later `User-agent`
// line starts a new group.
//
// A rule's `path` and `line` are as robots.txt wrote them, for the
// longest-match comparison and the denial message; `pattern` is that path in
// its §2.2.2 form, which is what `matchRule` compares.
export function parseRobotsTxt(text) {
	const groups = [];
	let current = null;
	let inHeader = false;

	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.split("#")[0].trim();
		if (!line) continue;

		const sep = line.indexOf(":");
		if (sep === -1) continue; // not a directive; ignore rather than throw
		const name = line.slice(0, sep).trim().toLowerCase();
		const value = line.slice(sep + 1).trim();

		if (name === "user-agent" || name === "useragent") {
			if (!inHeader) {
				current = { agents: [], rules: [], crawlDelay: null };
				groups.push(current);
				inHeader = true;
			}
			current.agents.push(value.toLowerCase());
			continue;
		}

		// A rule before any `User-agent` line belongs to no group.
		if (!current) continue;
		inHeader = false;

		if (name === "allow" || name === "disallow") {
			const allow = name === "allow";
			current.rules.push({
				allow,
				path: value,
				pattern: normalizeRobotsPath(value),
				line: `${allow ? "Allow" : "Disallow"}: ${value}`,
			});
		} else if (name === "crawl-delay" || name === "crawldelay") {
			const seconds = Number(value);
			if (Number.isFinite(seconds) && seconds >= 0) {
				current.crawlDelay = seconds;
			}
		}
		// Everything else (Sitemap, Host, …) is ignored, not an error.
	}

	return groups;
}

// Pick the group that applies to `userAgent`: an exact (case-insensitive)
// product-token match wins, otherwise the `*` group, otherwise nothing.
// Groups repeating the same token are merged, per RFC 9309 §2.2.1.
export function selectGroup(groups, userAgent) {
	const token = productToken(userAgent);

	const merge = (matching) => {
		if (matching.length === 0) return null;
		return {
			agents: matching.flatMap((g) => g.agents),
			rules: matching.flatMap((g) => g.rules),
			crawlDelay:
				matching.map((g) => g.crawlDelay).find((d) => d !== null) ?? null,
		};
	};

	const specific = token ? groups.filter((g) => g.agents.includes(token)) : [];
	return merge(specific) ?? merge(groups.filter((g) => g.agents.includes("*")));
}

// Match a rule path against `path`, honouring the RFC 9309 §2.2.3 `*`
// wildcard and trailing `$` end anchor. The pattern is split on `*` and each
// literal segment is matched at its earliest possible position, left to
// right, so the cost is bounded by O(path length x pattern length) with no
// backtracking at all.
//
// Earliest-position matching is complete here because `*` is the only
// wildcard: matching a segment later than it could match only shortens the
// suffix left for the remaining segments, so it can never rescue a match that
// the earliest position rules out. That is what keeps a pattern like
// `/*a*a*a*a*a*b` bounded, rather than needing a timeout or a length cap the
// way a `*` -> `.*` regex translation would.
//
// A `$` is special only as the final character; anywhere else it is literal.
function matchesPattern(pattern, path) {
	let anchored = false;
	let p = pattern;
	if (p.endsWith("$")) {
		anchored = true;
		p = p.slice(0, -1);
	}

	const segments = p.split("*");

	// No wildcard: identical to the old literal prefix test when unanchored.
	if (segments.length === 1) {
		return anchored ? path === segments[0] : path.startsWith(segments[0]);
	}

	// The text before the first `*` is anchored to the start of the path.
	if (!path.startsWith(segments[0])) return false;
	let pos = segments[0].length;

	for (let i = 1; i < segments.length - 1; i++) {
		const at = path.indexOf(segments[i], pos);
		if (at === -1) return false;
		pos = at + segments[i].length;
	}

	// The text after the last `*`. An empty tail means the pattern ended in
	// `*`, which any remaining suffix satisfies.
	const tail = segments[segments.length - 1];
	if (tail === "") return true;
	if (anchored) return path.length - tail.length >= pos && path.endsWith(tail);
	return path.indexOf(tail, pos) !== -1;
}

// Longest matching rule wins; on an equal-length tie `Allow` beats
// `Disallow`. The length compared is the rule's path as written, `*` and
// `$` included. What is matched is `pattern`, that path in its §2.2.2 form,
// against a request path put through `normalizeRobotsPath` as well, which
// `evaluateRobots` does. An empty `Disallow:` value is the documented "allow
// everything" idiom and matches nothing.
export function matchRule(group, path) {
	if (!group) return { allowed: true, rule: null };

	let best = null;
	for (const rule of group.rules) {
		if (rule.path === "") continue;
		if (!matchesPattern(rule.pattern, path)) continue;
		if (
			best === null ||
			rule.path.length > best.path.length ||
			(rule.path.length === best.path.length && rule.allow && !best.allow)
		) {
			best = rule;
		}
	}

	if (!best) return { allowed: true, rule: null };
	return { allowed: best.allow, rule: best.line };
}

// Full evaluation of a robots.txt body against one path. Never throws:
// unparseable input yields "allowed".
export function evaluateRobots(text, { userAgent, path } = {}) {
	try {
		const group = selectGroup(parseRobotsTxt(text), userAgent);
		const { allowed, rule } = matchRule(group, normalizeRobotsPath(path || "/"));
		return { allowed, rule, crawlDelay: group?.crawlDelay ?? null };
	} catch {
		return ALLOWED;
	}
}

// Clamp a `Crawl-delay` in seconds to a bounded pre-navigation sleep in ms.
export function crawlDelayMs(seconds) {
	if (!Number.isFinite(seconds) || seconds <= 0) return 0;
	return Math.min(seconds * 1000, MAX_CRAWL_DELAY_MS);
}

// A denied verdict for a robots.txt that could not be retrieved. There is no
// matched rule — `failure` carries the cause instead, so a caller can say
// "unreachable", not "disallowed by Disallow: /".
//   kind: "server-error" (with `status`), "network-error", "read-error"
//         (body failed after headers arrived), or "timeout".
function unreachable(robotsUrl, failure) {
	return {
		allowed: false,
		rule: null,
		crawlDelay: null,
		failure: { url: robotsUrl, ...failure },
	};
}

// A short, header- and cookie-free description of a thrown fetch error.
// Node's fetch wraps the useful part (ECONNREFUSED, ENOTFOUND, …) in `cause`.
function describeError(err) {
	const cause = err?.cause;
	return (
		cause?.code ??
		cause?.message ??
		err?.code ??
		err?.message ??
		String(err ?? "unknown error")
	);
}

// Error codes that may be named in a diagnostic when the request carried
// cookies. Only a code is ever taken from such an error, and only one equal to
// an entry here: an error's message, and anything else on it, can quote the
// request's headers (Node's fetch puts an invalid `Cookie` value in its
// message whole). Matched by equality, so a code that merely contains one of
// these, or anything else, falls back to fixed text.
export const SAFE_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ECONNABORTED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"ETIMEDOUT",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EHOSTDOWN",
	"ENETDOWN",
	"EPIPE",
	"EPROTO",
	"ERR_INVALID_CHAR",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"CERT_HAS_EXPIRED",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UND_ERR_SOCKET",
	"UND_ERR_CLOSED",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"UND_ERR_HEADERS_OVERFLOW",
	"UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
]);

// The fixed detail used when no allowlisted code is available.
const REQUEST_FAILED = "request failed";

// `err.cause.code`, else `err.code`, when it is an allowlisted code; else
// `undefined`. Reads defensively: a getter that throws counts as no code.
export function safeErrorCode(err) {
	for (const read of [() => err?.cause?.code, () => err?.code]) {
		try {
			const code = read();
			if (typeof code === "string" && SAFE_ERROR_CODES.has(code)) return code;
		} catch {
			// Not a code we can use.
		}
	}
	return undefined;
}

// Fetch `<origin>/robots.txt` and evaluate it for `url`.
//
// Per RFC 9309 §2.3.1.3–4:
//   - 2xx: the body is parsed and evaluated.
//   - 4xx (404, 410, 429, …) and any other non-5xx status: no restrictions.
//   - 5xx, a network error, a timeout (headers or body), or a failed body
//     read: complete disallow, reported via `failure` with no matched rule.
// Redirects are followed (Node fetch's default); the final response decides.
//
// The request carries the User-Agent and, when `cookie` is given, that string
// as its `Cookie` header: a ready header (src/cookies.mjs `cookieHeaderFor`),
// never a cookie list, so this module stays cookie-agnostic. It is a secret
// and goes nowhere but the header, as given: `cookieHeaderFor` has already
// put non-ASCII in as UTF-8 bytes, one per char, like Chromium's page request,
// so it must not be encoded again here. Node's fetch drops the
// header on a cross-origin redirect, and a robots `Set-Cookie` is not stored:
// both are fine for a robots.txt probe (fewer cookies leave the origin).
// The `--profile` path builds the same header from the context's jar. When a
// `Cookie` header was sent, a failure's `detail` is an allowlisted error code
// (SAFE_ERROR_CODES) or the fixed "request failed", never text taken from the
// error; without one it is described as it always was. When a `Cookie` header
// was sent and the response came from another origin after a redirect, a
// denied verdict also carries `crossOriginRedirect: true` (no URL), so the
// refusal can say the cookies did not go along; without a header, or without
// such a redirect, the verdict is exactly as before.
//
// `gate`, if given, wraps the moment the request is sent: it is called with a
// `start` function and must call it (once) and return its result. This is how
// cross-run pacing (src/pacing.mjs) waits *before* the fetch. The timeout
// clock only starts when `start` is called, so time spent waiting for a turn
// is never mistaken for an unreachable robots.txt; an error the gate throws
// before starting (e.g. pacing lock contention) propagates as-is rather than
// being reported as a network failure.
//
// `signal` is the caller's cancel. It ends the fetch too, but it is not the
// robots timeout: it rejects with AbortError and never becomes an
// "unreachable" verdict, which advisory mode would step over on its way to
// requesting the page.
//
// `authorization`, if given, is the ready `Authorization` header value that
// answers an HTTP Basic challenge from the page's own origin (#245): a ready
// header, like `cookie`, so this module stays credential-agnostic. The first
// request carries none, like the browser's page request and like curl; only a
// `401` whose `WWW-Authenticate` offers `Basic`, answered by this origin (a
// redirect to another origin is not answered), is retried once with it — the
// same request, like a redirect hop, so it is not paced separately and the
// timeout keeps running. Whatever the retry returns decides the verdict, a
// second `401` included (a 4xx: no restrictions). Node's fetch drops the
// header on a cross-origin redirect, as for `Cookie`. With an Authorization
// header sent, a failure's `detail` is allowlisted as it is for a cookie.
export async function checkRobotsAllowed(url, options = {}) {
	const {
		userAgent,
		timeout = ROBOTS_TIMEOUT_MS,
		fetch: fetchImpl = globalThis.fetch,
		gate = (start) => start(),
		cookie,
		authorization,
		signal,
	} = options;

	let target;
	try {
		target = new URL(url);
	} catch {
		return ALLOWED;
	}
	if (typeof fetchImpl !== "function") return ALLOWED;

	// Built from the origin, so userinfo in the page URL (which Node's fetch
	// refuses outright) is neither sent nor echoed into a diagnostic.
	const robotsUrl = `${target.origin}/robots.txt`;
	const sendsCookie = typeof cookie === "string" && cookie !== "";
	const sendsAuth = typeof authorization === "string" && authorization !== "";
	// With a secret in the request, an error is described by an allowlisted
	// code or fixed text only: Node's fetch quotes header values in messages.
	const detailOf = (err) =>
		sendsCookie || sendsAuth ? (safeErrorCode(err) ?? REQUEST_FAILED) : describeError(err);
	const controller = new AbortController();
	let timer;
	let started = false;
	// Set once a response shows a cross-origin redirect after a Cookie header
	// was sent (see `redirectedElsewhere`); marks a denial, never an allow.
	let crossOrigin = false;
	const denied = (verdict) => (crossOrigin ? { ...verdict, crossOriginRedirect: true } : verdict);
	const timedOut = () => unreachable(robotsUrl, { kind: "timeout", timeout });
	const requestInit = () => ({
		redirect: "follow",
		signal: signal
			? AbortSignal.any([controller.signal, signal])
			: controller.signal,
	});
	const start = () => {
		throwIfAborted(signal);
		started = true;
		timer = setTimeout(() => controller.abort(), timeout);
		const headers = userAgent ? { "User-Agent": userAgent } : {};
		if (sendsCookie) headers.Cookie = cookie;
		return fetchImpl(robotsUrl, { headers, ...requestInit() });
	};
	// The second request of `response`'s Basic challenge, with the credential;
	// null when this response is not one to answer.
	const answer = async (response) => {
		if (!sendsAuth) return null;
		const at = challengedAt(response, { origin: target.origin, robotsUrl });
		if (!at) return null;
		const headers = userAgent ? { "User-Agent": userAgent } : {};
		headers.Authorization = authorization;
		return fetchImpl(at, { headers, ...requestInit() });
	};

	let text;
	try {
		let response;
		try {
			response = await gate(start);
			// A rejected promise from the retry is read like the first request's.
			response = (await answer(response)) ?? response;
		} catch (err) {
			throwIfAborted(signal);
			if (!started) throw err;
			if (controller.signal.aborted) return timedOut();
			return unreachable(robotsUrl, {
				kind: "network-error",
				detail: detailOf(err),
			});
		}
		if (!response) {
			return unreachable(robotsUrl, {
				kind: "network-error",
				detail: "no response",
			});
		}

		if (sendsCookie && redirectedElsewhere(response, robotsUrl)) crossOrigin = true;
		const status = Number(response.status);
		if (!response.ok) {
			if (status >= 500 && status <= 599) {
				return denied(unreachable(robotsUrl, { kind: "server-error", status }));
			}
			return ALLOWED;
		}

		try {
			text = await response.text();
		} catch (err) {
			throwIfAborted(signal);
			if (controller.signal.aborted) return denied(timedOut());
			return denied(
				unreachable(robotsUrl, {
					kind: "read-error",
					status,
					detail: detailOf(err),
				}),
			);
		}
	} finally {
		clearTimeout(timer);
	}

	const verdict = evaluateRobots(text, {
		userAgent,
		path: `${target.pathname}${target.search}`,
	});
	return verdict.allowed ? verdict : denied(verdict);
}

// True when `response` arrived from another origin than `robotsUrl` after a
// redirect (other host, other port, or http -> https). Reads defensively: a
// response without `redirected` / `url`, or one that throws, is no redirect.
function redirectedElsewhere(response, robotsUrl) {
	try {
		if (response.redirected !== true) return false;
		const final = response.url;
		if (typeof final !== "string" || final === "") return false;
		return new URL(final).origin !== new URL(robotsUrl).origin;
	} catch {
		return false;
	}
}

// The challenges of a `WWW-Authenticate` value, one per comma-separated
// element. A quoted parameter value can hold a comma (`Basic realm="a, b"`),
// so a split on every comma would invent a second challenge.
function authChallenges(value) {
	const challenges = [];
	let current = "";
	let quoted = false;
	for (let i = 0; i < value.length; i++) {
		const ch = value[i];
		if (quoted && ch === "\\") {
			current += ch + (value[i + 1] ?? "");
			i++;
			continue;
		}
		if (ch === '"') quoted = !quoted;
		if (ch === "," && !quoted) {
			challenges.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	challenges.push(current);
	return challenges;
}

// True when a `WWW-Authenticate` header value offers HTTP Basic: one of its
// challenges has the scheme `Basic`, followed by whitespace or nothing
// (RFC 9110 §11.6.1: `challenge = auth-scheme [ 1*SP ( token68 / #auth-param ) ]`).
// `Negotiate, Basic realm="x"` does; a `Bearer` challenge whose realm merely
// says "Basic" does not.
export function offersBasicAuth(value) {
	if (typeof value !== "string") return false;
	return authChallenges(value).some((c) => /^[\t ]*basic(?:[\t ]|$)/i.test(c));
}

// Where a Basic challenge of `response` came from, when it is one to answer:
// a `401` that offers `Basic`, to a request that ended at `origin` — a
// redirect to another origin is that origin's challenge, not the page's.
// Else null. Reads defensively: a response without status or headers, or one
// that throws, is no challenge. `response.headers` is a `Headers` or a plain
// map, since tests pass either.
function challengedAt(response, { origin, robotsUrl }) {
	try {
		if (Number(response?.status) !== 401) return null;
		const { headers } = response;
		const value =
			typeof headers?.get === "function"
				? headers.get("www-authenticate")
				: headers?.["www-authenticate"] ?? headers?.["WWW-Authenticate"];
		if (!offersBasicAuth(value)) return null;
		const url = typeof response.url === "string" && response.url !== "" ? response.url : robotsUrl;
		const at = new URL(url);
		return at.origin === origin ? at.href : null;
	} catch {
		return null;
	}
}

// Turn a denied robots verdict into an error message. A matched rule and a
// robots.txt that could not be retrieved are different situations and say
// so: the latter names the cause and says why it is a full disallow. When the
// request carried no cookies it also says so — the usual reason a site that
// loads fine in a browser still fails here. Pass `{ sentCookies: true }` when
// it did (a matching --cookies header, or a profile's jar), where that note
// would be false, and `{ profile: true }` on the `--profile` path, where the
// note says no cookie from the profile went along instead. A verdict marked
// `crossOriginRedirect` (see `checkRobotsAllowed`) gets a fixed hint that the
// cookies did not follow the redirect, but only when robots.txt could not be
// retrieved: a matched rule is a plain disallow and never carries it. Nothing here ever names a cookie.
export function robotsDenialMessage(verdict, { sentCookies = false, profile = false } = {}) {
	// Only strict mode (--respect-robots / respectRobots) ever refuses; the
	// default read proceeds. Say which switch produced this refusal.
	const override = "Refused because strict robots mode is on (--respect-robots, respectRobots, respect_robots); leave it off to read the page anyway.";
	const redirectHint = verdict?.failure && verdict?.crossOriginRedirect
		? "The robots.txt request was redirected to another origin, and cookies " +
			"are not sent across a cross-origin redirect, so a cookie-gated " +
			"robots.txt there was requested without them. "
		: "";
	const failure = verdict?.failure;
	if (!failure) {
		return `robots.txt disallows this path (${verdict?.rule}). ${redirectHint}${override}`;
	}
	const where = failure.url ?? "robots.txt";
	let cause;
	switch (failure.kind) {
		case "server-error":
			cause = `${where} returned HTTP ${failure.status} (server error)`;
			break;
		case "timeout":
			cause = `${where} timed out after ${failure.timeout}ms`;
			break;
		case "read-error":
			cause = `reading the body of ${where} failed (${failure.detail})`;
			break;
		default:
			cause = `${where} could not be fetched (network error: ${failure.detail})`;
	}
	const cookieNote = sentCookies
		? ""
		: profile
			? "No cookie from the profile matched robots.txt, so the request " +
				"carried none, and a cookie-gated robots.txt can fail here even " +
				"when the page itself would load. "
			: "The robots.txt request " +
				"sends no browser-profile cookies, so a cookie-gated robots.txt can " +
				"fail here even when the page itself would load. ";
	return (
		`robots.txt is unreachable: ${cause}. RFC 9309 treats an unreachable ` +
		`robots.txt as disallowing the whole site. ${cookieNote}${redirectHint}${override}`
	);
}
