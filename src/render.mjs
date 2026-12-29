// Render a URL in headless Chromium and extract it in a requested shape.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";
import { AbortError, throwIfAborted } from "./abort.mjs";
import { ensureProfileDir, resolveExecutablePath } from "./browser.mjs";
import {
	BudgetError,
	BudgetUnavailableError,
	createBudgetStore,
} from "./budget.mjs";
import {
	CookieParseError,
	addCookiesFailure,
	browserWouldReject,
	cookieHeaderFor,
	filterCookies,
	parseCookies,
	plural,
} from "./cookies.mjs";
import {
	COOLDOWN_STATUSES,
	CooldownError,
	createCooldownStore,
} from "./cooldown.mjs";
import { DATA_MARKER, isDataUrl, markdownConverter, preText } from "./markdown.mjs";
import { createPacer, validateMinInterval } from "./pacing.mjs";
import {
	ROBOTS_TIMEOUT_MS,
	checkRobotsAllowed,
	crawlDelayMs,
	robotsDenialMessage,
} from "./robots.mjs";
import { defaultStateDir, stateOrigin, isLoopbackOrigin, realSleep } from "./state.mjs";
import { basicAuthorization, normalizeHttpAuth } from "./httpauth.mjs";

// The public cookie surface, re-exported so a library caller can build the
// list `{ cookies: [...] }` wants without a second entry point: the `exports`
// map has one entry, and a `./cookies` subpath would expose every helper in
// `cookies.mjs` rather than these four. The budget errors ride along the
// same way: a library caller needs to tell "the origin is over its page
// budget" (BudgetError) apart from "the budget state is unusable"
// (BudgetUnavailableError). AbortError is what a `{ signal }` caller gets.
export {
	AbortError,
	BudgetError,
	BudgetUnavailableError,
	CookieParseError,
	CooldownError,
	browserWouldReject,
	filterCookies,
	parseCookies,
};

const REDACTED = "[redacted]";
const REDACT_HEADERS = new Set([
	"cookie",
	"set-cookie",
	"authorization",
	"proxy-authorization",
]);

// Blank credential values in a parsed HAR (mutates and returns it): the
// Cookie / Set-Cookie / Authorization / Proxy-Authorization headers
// (case-insensitive name) and every request/response cookies[] value. Names
// are kept so the trace stays readable.
export function redactHar(har) {
	for (const entry of har?.log?.entries ?? []) {
		for (const part of [entry?.request, entry?.response]) {
			for (const h of part?.headers ?? []) {
				if (REDACT_HEADERS.has(String(h?.name).toLowerCase())) h.value = REDACTED;
			}
			for (const c of part?.cookies ?? []) c.value = REDACTED;
		}
	}
	return har;
}

// Rewrite a HAR file in place with credentials redacted. Fails closed: if the
// file cannot be read, parsed or rewritten it is deleted and the error thrown,
// so a requested redaction never leaves an unredacted HAR behind.
export function redactHarFile(path) {
	try {
		const har = redactHar(JSON.parse(readFileSync(path, "utf8")));
		writeFileSync(path, JSON.stringify(har, null, 2));
	} catch (err) {
		try {
			rmSync(path, { force: true });
		} catch {}
		throw new Error(
			`could not redact HAR ${path} (file removed): ${err instanceof Error ? err.message : err}`,
		);
	}
}

export const FORMATS = ["text", "html", "links", "title", "markdown"];

// The advertised navigation conditions, in Playwright's order. The MCP
// surface's enum (src/mcp.mjs) is this list exactly, and so is the
// `--wait-until` line in the CLI's help: one declaration, like `FORMATS`.
export const WAIT_UNTIL = ["load", "domcontentloaded", "networkidle"];

// What the preflight actually lets through. `waitUntil` has always been
// forwarded to `page.goto()` unchanged, which also takes Playwright's
// `commit` and its legacy `networkidle0` alias for `networkidle`, so a check
// against `WAIT_UNTIL` alone would have broken inputs that work. Neither is
// advertised; both keep working.
const ACCEPTED_WAIT_UNTIL = [...WAIT_UNTIL, "commit", "networkidle0"];

// Validated before any network or browser work, like the format check in
// `render()`; the CLI calls it with its own flag name.
export function validateWaitUntil(value, label = "waitUntil") {
	if (typeof value !== "string" || !ACCEPTED_WAIT_UNTIL.includes(value)) {
		throw new Error(
			`${label} expects one of: ${ACCEPTED_WAIT_UNTIL.join(", ")}, got "${value}"`,
		);
	}
	return value;
}

// A duration option, `timeout` or `settle`: a finite number >= 0. `0` is
// valid for both — Playwright reads it as "no timeout", and it is `settle`'s
// own default. A numeric string is not: the value reaches Playwright as
// given, and its timeouts are typed `number`.
function validateDuration(value, label) {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(
			`${label} expects a non-negative number of milliseconds, got "${value}"`,
		);
	}
	return value;
}

const DEFAULTS = {
	format: "text",
	waitUntil: "networkidle",
	settle: 0,
	timeout: 30000,
	viewport: { width: 1280, height: 2000 },
	readability: true,
	authCheck: true,
};

// Thrown instead of returning a body when the rendered page looks like a
// login/auth wall rather than the content the caller asked for. A distinct
// `name` (and the CLI's dedicated exit code 3) lets a calling agent tell
// "the page needs a human to sign in" apart from every other failure mode
// instead of silently treating the login-wall HTML as real content.
export class AuthWallError extends Error {
	constructor(reasons, url) {
		super(
			`page appears to be behind a login wall (matched: ${reasons.join("; ")}). ` +
				"This page needs an authenticated browser session — ask your user to " +
				"sign in with `trawl login <origin> --profile <dir>`, then retry with " +
				"--profile <dir> (or pass --no-auth-check if this isn't actually a login wall).",
		);
		this.name = "AuthWallError";
		this.reasons = reasons;
		this.url = url;
	}
}

// Thrown instead of returning a body when the origin asked for — the one
// `httpAuth` is bound to — answers the request that carried the supplied
// HTTP Basic credentials with `401` (#245). Distinct from AuthWallError:
// that one is a guess from the shape of a rendered page, this one is the
// server's own answer to credentials, and it stands whether or not the `401`
// body has a sign-in form. A distinct `name` (and the CLI's exit code 6) lets
// a calling agent tell "fix the credentials" apart from "ask a user to sign
// in". Only the credentialed origin can raise it: a `401` from anywhere else
// — no credentials supplied, or a redirect to another origin, which received
// none — is an ordinary error response, rendered as before.
export class AuthRejectedError extends Error {
	constructor({ url, origin }) {
		super(
			`the site rejected the HTTP Basic credentials (HTTP 401 from ${origin}). ` +
				"Nothing was read: check the username and password. If the site signs " +
				"in through an HTML form rather than HTTP Basic auth, use `trawl login " +
				"<origin> --profile <dir>` and --profile <dir> instead.",
		);
		this.name = "AuthRejectedError";
		this.url = url;
		this.origin = origin;
		this.status = 401;
	}
}

// Thrown instead of returning a body when the main-frame response was a
// denial the caller should not treat as content: an HTTP 403 on the page
// itself, or a served-with-200 page carrying an explicit anti-bot challenge
// signal. Recorded against the origin as a cooldown (src/cooldown.mjs), so a
// loop of calls stops at the first one. A distinct `name` (and the CLI's
// exit code 22, curl --fail style) lets a calling agent tell "this origin
// blocked us" apart from a successful read of a blocked-access explainer.
export class BlockedError extends Error {
	constructor(reasons, { url, status } = {}) {
		super(
			`page was blocked (HTTP ${status ?? "unknown"}; matched: ` +
				`${reasons.join("; ")}). The origin was put on a cooldown, so the ` +
				"next call to it refuses until that expires — wait it out, or pass " +
				"--ignore-cooldown (ignoreCooldown: true) to request it anyway. " +
				"A signed-in profile (`trawl login <origin> --profile <dir>`, then " +
				"--profile <dir>) may get through where an anonymous fetch is " +
				"blocked.",
		);
		this.name = "BlockedError";
		this.reasons = reasons;
		this.url = url;
		this.status = status ?? null;
	}
}

// A navigation that Chromium handled as a download (#256). The resolved URL
// can carry credentials anywhere, including its path. Keep it on the error
// for library callers and omit it from the message shared by the CLI and MCP.
export class DownloadError extends Error {
	constructor({ url, status, headers, redirected } = {}) {
		const contentType = declaredType(headers?.["content-type"]);
		const size = declaredBytes(headers?.["content-length"]);
		const details = [
			status >= 400 ? `HTTP ${status}` : null,
			contentType,
			size === null ? null : formatSize(size),
			isAttachment(headers?.["content-disposition"]) ? "Content-Disposition: attachment" : null,
		].filter(Boolean);
		const description = redirected ? "redirects to a download" : "is a download";
		const metadata = details.length ? ` (${details.join(", ")})` : "";
		const advice = /^file:/i.test(url)
			? "open the local file where it is"
			: "fetch the file directly from the URL you requested";
		super(`the URL ${description}${metadata}, so ${advice}.`);
		this.name = "DownloadError";
		this.url = url ?? null;
		this.status = status ?? null;
		this.contentType = contentType;
		this.size = size;
	}
}

// A media type: two RFC 9110 tokens (lowercased already) around a slash.
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;

// The media type a Content-Type header declares — `text/csv; charset=UTF-8`
// is `text/csv` — or null without one. The value is the server's text: what
// is not printable ASCII is dropped first, so no control character or escape
// code can reach the message, and only a real media type is quoted —
// anything else is not a type to name.
function declaredType(value) {
	if (typeof value !== "string") return null;
	const type = value
		.split(";")[0]
		.trim()
		.toLowerCase()
		.replace(/[^\x20-\x7e]/g, "");
	return type.length <= 100 && MEDIA_TYPE.test(type) ? type : null;
}

// What a Content-Length header declares, in bytes, or null when the server
// did not declare a usable one: absent (a chunked body), or not a plain
// non-negative integer. An unknown size is left out of the message, never
// shown as 0 or undefined.
function declaredBytes(value) {
	if (typeof value !== "string" || !/^\s*\d+\s*$/.test(value)) return null;
	const bytes = Number(value);
	return Number.isSafeInteger(bytes) ? bytes : null;
}

// A byte count the way a person reads it: exact bytes up to 10 KB, then one
// decimal in binary units, as `ls -lh` prints them.
function formatSize(bytes) {
	if (bytes < 10 * 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
	const units = ["KB", "MB", "GB", "TB"];
	let value = bytes;
	let unit = -1;
	do {
		value /= 1024;
		unit += 1;
	} while (value >= 1024 && unit < units.length - 1);
	return `${value.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}

// A `Content-Disposition: attachment` header, the one way a text/html (or
// any renderable) body is made a download rather than a page.
const isAttachment = (value) =>
	typeof value === "string" && /^\s*attachment\b/i.test(value);

// Thrown when a click step cannot run: its selector never became visible,
// its `waitFor` never appeared, or the click tried to navigate the page away.
// `step` is 1-based so it matches the order the caller wrote the steps in.
export class ClickError extends Error {
	constructor(message, { step, selector, waitFor } = {}) {
		super(message);
		this.name = "ClickError";
		this.step = step;
		this.selector = selector;
		this.waitFor = waitFor;
	}
}

// Thrown when a scroll step cannot run: its selector never matched within
// the timeout, the page would not scroll, or the scroll tried to navigate
// the page away. `step` counts the caller's scroll steps from 1, the same
// way ClickError's `step` counts click steps; `selector` carries the step's
// target ("bottom" or the CSS selector as given).
export class ScrollError extends Error {
	constructor(message, { step, selector, cause } = {}) {
		super(message, cause ? { cause } : undefined);
		this.name = "ScrollError";
		this.step = step;
		this.selector = selector;
	}
}

// Accepts `click` as a string, or an array of strings and/or
// `{ selector, waitFor }` objects, and returns `[{ selector, waitFor }]`.
// Pure, so the CLI and library callers fail the same way on bad input, and
// before any network or browser work.
export function normalizeClickSteps(click) {
	if (click === undefined || click === null) return [];
	const list = Array.isArray(click) ? click : [click];
	return list.map((step, i) => {
		const where = `click step ${i + 1}`;
		const obj = typeof step === "string" ? { selector: step } : step;
		if (!obj || typeof obj !== "object") {
			throw new Error(
				`${where}: expected a CSS selector string or { selector, waitFor }`,
			);
		}
		const { selector, waitFor } = obj;
		if (typeof selector !== "string" || selector.trim() === "") {
			throw new Error(`${where}: selector must be a non-empty CSS selector`);
		}
		if (
			waitFor !== undefined &&
			waitFor !== null &&
			(typeof waitFor !== "string" || waitFor.trim() === "")
		) {
			throw new Error(`${where}: waitFor must be a non-empty CSS selector`);
		}
		return waitFor ? { selector, waitFor } : { selector };
	});
}

// One scroll step: `"bottom"` scrolls the document to its current bottom;
// anything else is a CSS selector whose first match is brought into view.
// Pure, so the CLI, the MCP server and library callers fail the same way on
// bad input, and before any network or browser work.
export function normalizeScrollSteps(scroll) {
	if (scroll === undefined || scroll === null) return [];
	const list = Array.isArray(scroll) ? scroll : [scroll];
	return list.map((step, i) => {
		if (typeof step !== "string" || step.trim() === "") {
			throw new Error(
				`scroll step ${i + 1}: expected "bottom" or a non-empty CSS selector`,
			);
		}
		return { target: step.trim() === "bottom" ? "bottom" : step };
	});
}

// The cap on scroll steps when the caller didn't set one. Low on purpose:
// each step costs a settle pause, and scrolling on is the caller's explicit
// request, step by step — not something to run until exhaustion.
export const DEFAULT_MAX_SCROLLS = 3;

// Validate the scroll surface as a whole: steps normalized, the cap a
// non-negative integer, and no list longer than the cap. Returns
// `{ steps, maxScrolls }` with the default cap applied — pure, so the CLI and
// the MCP server preflight exactly what render() enforces. A cap with no
// steps is valid and bounds nothing: it requests zero steps.
export function normalizeScrollOptions({ scroll, maxScrolls } = {}) {
	const steps = normalizeScrollSteps(scroll);
	const cap = maxScrolls ?? DEFAULT_MAX_SCROLLS;
	if (!Number.isInteger(cap) || cap < 0) {
		throw new Error(
			`maxScrolls must be a non-negative integer, got ${String(maxScrolls)}`,
		);
	}
	if (steps.length > cap) {
		throw new Error(
			`scroll lists ${steps.length} steps but maxScrolls is ${cap}; ` +
				"raise maxScrolls or drop steps",
		);
	}
	return { steps, maxScrolls: cap };
}

// The least a click step pauses after its click (and `waitFor`), whatever
// `settle` says. Click handlers often navigate on a short timer or after a
// microtask hop; this floor gives such a navigation time to reach the route
// below while its step is still the current one, so it fails the run naming
// the right step instead of racing the end of the run. Same idea as the 1s
// floor on the networkidle fallback.
const CLICK_SETTLE_FLOOR_MS = 250;

const isTimeout = (err) =>
	err?.name === "TimeoutError" || /Timeout .*exceeded/.test(err?.message ?? "");

// How Playwright reports a navigation that became a download: `page.goto()`
// rejects with "Download is starting" on every browser it drives (it matches
// that text itself, in its own agent-facing navigate()). The message comes
// with a call log in terminal dim codes whenever stdout is a TTY, so it is
// recognised and never shown: see DownloadError. Only the failure reason, the
// whole first line, is matched: the call log below it quotes the caller's URL.
const isDownloadStart = (err) =>
	/^(?:page\.goto: )?Download is starting(?:\n|$)/.test(err?.message ?? "");

// The context-level navigation guard shared by click and scroll steps: a
// step that tries to load a different top-level document (a link, a form
// submit, a popup or `target=_blank`, a script that sets `location` a moment
// later) is aborted before the request leaves and fails the run, so a run
// still makes exactly one page request and every request trawl makes stays
// paced.
//
// The route stays on the context for the rest of the run, through
// extraction and the screenshot, until the context closes: an interaction
// can navigate any number of milliseconds after it ran, and a guard that
// ended with the steps would let that request out and hand back the other
// page. The caller runs `checkNavigation` once more right before it returns
// results, so a navigation stopped at any point after any step fails the
// run. (Routing turns Playwright's HTTP cache off for the requests the page
// makes after this point; the document and its first subresources have
// already loaded, so that costs close to nothing.)
//
// `steps` is the combined click-then-scroll descriptor list; each entry
// carries the `index`/`count` it reports itself with (its own list's, so
// "scroll step 1 of 2" counts --scroll flags the way "click step 2 of 3"
// counts --click flags).
function installNavGuard(context, steps) {
	// The step now running (1-based across the combined list), and the first
	// top-level navigation it set off: its URL and the step that was running
	// when it was stopped.
	let current = 0;
	let blocked = null;
	const handler = (route) => {
		const request = route.request();
		let topLevel = false;
		if (request.isNavigationRequest()) {
			try {
				topLevel = request.frame().parentFrame() === null;
			} catch {
				// A popup's first navigation is sent before its frame exists, so
				// `frame()` throws. That is a new top-level page: block it.
				topLevel = true;
			}
		}
		if (!topLevel) return route.fallback();
		blocked ??= { url: request.url(), step: current };
		// "aborted", not "blockedbyclient": the latter makes Chromium commit
		// its own error page over the loaded document, which would then be
		// extracted as an empty body.
		return route.abort("aborted");
	};
	const checkNavigation = () => {
		if (!blocked) return;
		const { url, step } = blocked;
		const s = steps[step - 1] ?? {};
		if (s.kind === "scroll") {
			throw new ScrollError(
				`scroll step ${s.index} of ${s.count} ("${s.target}"): the ` +
					`scroll tried to navigate to ${url}; trawl scrolls only to ` +
					"reveal content on the loaded page — fetch that URL directly " +
					"instead",
				{ step: s.index, selector: s.target },
			);
		}
		const { selector, waitFor } = s;
		throw new ClickError(
			`click step ${s.index} of ${s.count} ("${selector}"): the click ` +
				`tried to navigate to ${url}; trawl clicks only to reveal content ` +
				"on the loaded page — fetch that URL directly instead",
			{ step: s.index, selector, waitFor },
		);
	};
	return {
		checkNavigation,
		// Mark the combined-list step now executing, so a navigation blocked
		// while it runs is reported against it.
		begin: (step) => {
			current = step;
		},
		route: () => context.route("**/*", handler),
	};
}

// Press each step's element in order, on the page that is already loaded.
// A click only presses an element already on the page: a click that tries to
// load a different top-level document is aborted before the request leaves
// and fails the run, through the shared nav guard above.
async function runClickSteps(page, guard, steps, { timeout, settle }) {
	const ms = timeout > 0 ? `${timeout}ms` : "the timeout";
	for (let i = 0; i < steps.length; i++) {
		const { selector, waitFor } = steps[i];
		const step = i + 1;
		guard.begin(step);
		const label = `click step ${step} of ${steps.length} ("${selector}")`;
		// The first match in document order, so a selector that matches
		// several buttons presses one instead of tripping strict mode.
		const target = page.locator(selector).first();
		try {
			await target.waitFor({ state: "visible", timeout });
			await target.click({ timeout });
		} catch (err) {
			if (!isTimeout(err)) throw err;
			throw new ClickError(
				`${label}: no visible, clickable element matched within ${ms}`,
				{ step, selector, waitFor },
			);
		}
		guard.checkNavigation();
		if (waitFor) {
			try {
				await page
					.locator(waitFor)
					.first()
					.waitFor({ state: "visible", timeout });
			} catch (err) {
				// A navigation stopped while waiting is the better explanation
				// for a `waitFor` that never appeared.
				guard.checkNavigation();
				if (!isTimeout(err)) throw err;
				throw new ClickError(
					`${label}: "${waitFor}" did not appear within ${ms} after the click`,
					{ step, selector, waitFor },
				);
			}
		}
		await page.waitForTimeout(Math.max(settle, CLICK_SETTLE_FLOOR_MS));
		// Again after the wait and settle: a handler that navigates a
		// moment after the click must fail the run, never pass silently.
		guard.checkNavigation();
	}
	guard.checkNavigation();
}

// Resolves after two animation frames (scroll events are dispatched before
// the first), or after a short cap where frames are throttled.
const SCROLL_FLUSH = () =>
	new Promise((resolve) => {
		const cap = setTimeout(resolve, 250);
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				clearTimeout(cap);
				resolve();
			}),
		);
	});

// Scroll the loaded page step by step, each followed by the render settle
// delay: a lazy loader appends more rows once it sees the page bottom, so
// the next `bottom` step has to come after the appended rows have moved it.
// `"bottom"` scrolls the document to its current bottom; anything else is a
// CSS selector whose first match is brought into view — a target already in
// view completes without scrolling and still counts as a performed step. A
// step that cannot run (a selector that never matched within `timeout`)
// fails the run naming the step and selector; one that would load a
// different top-level document is stopped before the request leaves and
// fails the run, exactly as a click would. Exported for the unit test of
// the message-less-failure wording below — that shape is not reachable
// through a real Playwright call.
export async function runScrollSteps(page, guard, steps, stepOffset, { timeout, settle }) {
	const ms = timeout > 0 ? `${timeout}ms` : "the timeout";
	for (let i = 0; i < steps.length; i++) {
		const { target, index, count } = steps[i];
		guard.begin(stepOffset + i + 1);
		const label = `scroll step ${index} of ${count} ("${target}")`;
		try {
			if (target === "bottom") {
				await page.evaluate(() =>
					window.scrollTo(0, document.documentElement.scrollHeight),
				);
			} else {
				// The first match in document order, like a click's locator.
				await page
					.locator(target)
					.first()
					.scrollIntoViewIfNeeded({ timeout });
			}
			// Let the browser deliver the scroll event before the settle
			// delay: a synchronous loader appends rows in that handler, and
			// the next step must aim at the bottom those rows made.
			await page.evaluate(SCROLL_FLUSH);
		} catch (err) {
			if (!isTimeout(err)) {
				// A selector Playwright cannot parse, or a page that went
				// away: still names the step and target, cause preserved. A
				// rejection without a `message` stringifies to the value
				// itself, so the error names the step instead of crashing
				// before the ScrollError is built.
				throw new ScrollError(
					`${label}: ${String(err?.message ?? err).split("\n")[0]}`,
					{ step: index, selector: target, cause: err },
				);
			}
			// Only a selector step can get here: the bottom target goes
			// through page.evaluate, which takes no timeout, so there is no
			// bottom-specific wording.
			throw new ScrollError(
				`${label}: no element matched, or it could not be scrolled into view, within ${ms}`,
				{ step: index, selector: target, cause: err },
			);
		}
		guard.checkNavigation();
		await page.waitForTimeout(settle);
		// Again after the settle: a handler that navigates a moment
		// after the scroll must fail the run, never pass silently.
		guard.checkNavigation();
	}
	guard.checkNavigation();
}

// Heuristics only — deliberately biased toward false positives over silently
// returning login-wall HTML as if it were the page. A caller that knows
// better has `--no-auth-check` / `authCheck: false`.
const AUTH_TEXT_MAX_CHARS = 200;
const AUTH_KEYWORDS = [
	"sign in",
	"log in",
	"login",
	"authenticate",
	"continue with",
];
// Prefix match against the pathname, so `/login`, `/login/`, and
// `/login?next=/` all count but `/blog/login-tips` does not.
const AUTH_PATH_RE = /^\/(login|log-in|signin|sign-in|oauth2?|auth)(?:\/|$)/i;
const AUTH_HOST_SUFFIXES = [
	"accounts.google.com",
	"appleid.apple.com",
	"login.microsoftonline.com",
	"login.live.com",
];

// Pure and browser-free so it's unit-testable without Chromium: given the
// signals a rendered page can offer, decide whether it looks like an auth
// wall and why. Returns the list of matched reasons (empty = not a wall).
export function detectAuthWall({ text, hasPasswordField, url } = {}) {
	const reasons = [];

	const trimmed = (text ?? "").trim();
	if (trimmed && trimmed.length < AUTH_TEXT_MAX_CHARS) {
		const lower = trimmed.toLowerCase();
		const keyword = AUTH_KEYWORDS.find((kw) => lower.includes(kw));
		if (keyword) {
			reasons.push(`tiny text (${trimmed.length} chars) contains "${keyword}"`);
		}
	}

	if (hasPasswordField) {
		reasons.push("page has a form with a password field");
	}

	if (url) {
		try {
			const { hostname, pathname } = new URL(url);
			const hostHit = AUTH_HOST_SUFFIXES.find(
				(suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
			);
			if (hostHit) {
				reasons.push(`URL matches a known auth provider (${hostHit})`);
			} else if (AUTH_PATH_RE.test(pathname)) {
				reasons.push(`URL path looks like a login page (${pathname})`);
			}
		} catch {
			// Not a parseable absolute URL (shouldn't happen for page.url(), but
			// this check is purely advisory — never let it throw).
		}
	}

	return reasons;
}

// Probes the live page for the signals `detectAuthWall` needs. Kept separate
// from `detectAuthWall` so the decision logic stays testable without a
// browser, while this half is exercised by the render() end-to-end tests.
async function probeAuthWall(page) {
	const text = await page
		.locator("body")
		.innerText()
		.catch(() => "");
	const hasPasswordField =
		(await page.$('form input[type="password"]').catch(() => null)) !== null;
	return detectAuthWall({ text, hasPasswordField, url: page.url() });
}

// The one challenge interstitial trawl recognises, deliberately narrow: the
// document title exactly "Just a moment..." (Cloudflare's managed-challenge
// interstitial) together with at least one element of its challenge machinery
// — its form/stage containers, a `cf-chl-*` widget id, or a script loaded
// from `/cdn-cgi/challenge-platform`. Both halves must match, so an ordinary
// article *discussing* blocked access (which may quote the title or the
// markup, but as text) never qualifies, and neither does a stray title. A
// miss fails open — the page renders as today — never closed.
const CHALLENGE_TITLE = "just a moment...";
const CHALLENGE_TITLE_DISPLAY = "Just a moment...";
const CHALLENGE_SELECTOR =
	"#challenge-form, #challenge-stage, #challenge-running, [id^='cf-chl'], " +
	"script[src*='/cdn-cgi/challenge-platform']";

// Pure and browser-free so it's unit-testable without Chromium: given the
// signals a rendered page can offer, decide whether it is a challenge
// interstitial and why. Returns the list of matched reasons (empty = not one).
export function detectChallenge({ title, markerCount } = {}) {
	const titleHit = (title ?? "").trim().toLowerCase() === CHALLENGE_TITLE;
	if (!titleHit || !markerCount) return [];
	return [
		`document title is "${CHALLENGE_TITLE_DISPLAY}"`,
		`${markerCount} challenge element${markerCount === 1 ? " matches" : "s match"} ` +
			"(a challenge-form/stage/running container, a cf-chl-* id, or a " +
			"/cdn-cgi/challenge-platform script)",
	];
}

// Probes the live page for the signals `detectChallenge` needs. Same split as
// `probeAuthWall`: this half is exercised by the render() end-to-end tests.
async function probeChallenge(page) {
	const title = await page.title().catch(() => "");
	let markerCount = 0;
	try {
		markerCount = await page.locator(CHALLENGE_SELECTOR).count();
	} catch {
		// No usable DOM to probe (an unusual page object, a torn-down frame):
		// a failed probe never blocks a render.
		markerCount = 0;
	}
	return detectChallenge({ title, markerCount });
}

// Identify ourselves honestly by default, and link somewhere an operator can
// read what this is and block it if they want. Only a fallback: an explicit
// `userAgent` option (or the CLI's -A/--user-agent) still wins outright.
let cachedUserAgent = null;
export async function defaultUserAgent() {
	if (cachedUserAgent) return cachedUserAgent;
	let version = "0";
	try {
		const { default: pkg } = await import("../package.json", {
			with: { type: "json" },
		});
		version = pkg.version;
	} catch {
		// Packaged oddly or read-restricted — the link matters more than the
		// exact version.
	}
	cachedUserAgent = `trawl/${version} (+https://github.com/2AMLogic/trawl)`;
	return cachedUserAgent;
}

// Readability ships a browser-ready build alongside its Node entry point; we
// inject that file into the page rather than pulling a second DOM
// implementation (jsdom) into Node just to re-parse markup Chromium already
// parsed correctly.
const require = createRequire(import.meta.url);
const READABILITY_PATH = require.resolve("@mozilla/readability/Readability.js");

// --- open shadow roots (#253) ---------------------------------------------
//
// `innerText`, `innerHTML` and Readability's document clone all walk the light
// DOM only, so a page built from web components rendered as next to empty in
// `-f text`, `-f html` and `-f markdown`, while `-f links` (whose CSS engine
// pierces open roots) saw it all. What a person sees is the *flat tree*: an
// open shadow root's content stands in for its host's light children, and a
// `<slot>` shows the nodes assigned to it (or its fallback content when none
// are) exactly where the slot sits. Unassigned light children and everything
// in a closed root are not rendered at all.
//
// The in-page readers use a plain copy of the flat tree when a scope needs
// shadow content or slot assignment. An ordinary light-DOM scope uses its
// own text or markup directly. Playwright serializes the readers into the
// page, so they may not close over this module.

// Which of `elements` hold an open shadow root in their composed subtree — the
// element itself or any element below it, through light children and open
// roots alike. `evaluateAll` passes the match list; `evaluate`, one element.
function openShadowRoots(elements) {
	const single = !Array.isArray(elements);
	const list = single ? [elements] : elements;
	// Named controls can hide DOM properties on a form. Use the Element
	// prototype for both reading and traversal.
	const shadowRootOf = (element) => Reflect.get(Element.prototype, "shadowRoot", element);
	const childrenOf = (element) => Reflect.get(Element.prototype, "children", element);
	const results = list.map((root) => {
		const stack = [root];
		while (stack.length) {
			const element = stack.pop();
			if (shadowRootOf(element)) return true;
			for (const child of childrenOf(element)) stack.push(child);
		}
		return false;
	});
	return single ? results[0] : results;
}

// The flat tree of `el` (or, for `kind: "article"`, of the document's body)
// as a plain copy, read the way `mode.kind` wants:
//   - "text": `innerText` of the visible content, read from a layout.
//   - "html": `innerHTML` of everything, as markup.
//   - "markdown": the visible element copy, with `<script>` and `<style>` left out.
//   - "article": a document clone with that body, ready for Readability.
function readComposed(el, mode) {
	const HTML = "http://www.w3.org/1999/xhtml";
	const kind = mode.kind;
	// `innerText` falls back to an element's textContent when the element is
	// not rendered; a scope that is hidden gets the same, everything in.
	const rendered = kind !== "text" || Element.prototype.checkVisibility.call(el);
	// Text is the only kind read from a layout, so the only one whose copy is
	// built in the live document — and inserted into it just long enough to
	// be read, never painted. Every other copy goes to an inert document,
	// where no custom element constructor runs and nothing loads.
	const live = kind === "text" && rendered;
	// Markup is markup: the "html" copy keeps hidden content, and so does
	// text read as textContent. The rest keep what a person can see.
	const visible = kind === "markdown" || live;
	const markdown = kind === "markdown" || kind === "article";
	const doc = el.ownerDocument;
	const out = live ? doc : doc.implementation.createHTMLDocument("");

	// What innerText reads off a layout, carried over as inline styles so the
	// copy lays out like the original did, whatever stylesheet said so.
	const CARRIED = ["display", "visibility", "white-space", "text-transform"];
	// What the live copy must not carry. It is inserted into the page for a
	// moment, and an attribute that starts a load can still fire its handler
	// once the copy is gone (a broken <img> does); a style attribute is what
	// the carried styles replace. A copy that is only ever read has no use
	// for an inline event handler or an autofocus either.
	const LOADING = new Set("img iframe embed object video audio input image use".split(" "));
	const URL_ATTRS = new Set("src srcset srcdoc poster data href alt loading".split(" "));

	const typeOf = (node) => Reflect.get(Node.prototype, "nodeType", node);
	const nameOf = (node) => Reflect.get(Element.prototype, "localName", node);
	const nsOf = (node) => Reflect.get(Element.prototype, "namespaceURI", node);
	const attrsOf = (node) => Reflect.get(Element.prototype, "attributes", node);
	const childrenOf = (node) => Reflect.get(Node.prototype, "childNodes", node);
	const isElement = (node, name) =>
		typeOf(node) === 1 && nsOf(node) === HTML && (name === undefined || nameOf(node) === name);
	const isCheckbox = (node) => isElement(node, "input") && node.type === "checkbox";
	const isMath = (node) =>
		nsOf(node) === "http://www.w3.org/1998/Math/MathML" && nameOf(node) === "math";

	// One element's shell: same name and attributes, no children. A custom
	// element's constructor must not run in the page — `cloneNode` runs it,
	// and it would attach a fresh shadow root over the one being read — so
	// the live copy stands such a host in as a <div> laid out like it. (An
	// `is` attribute is harmless: only creation upgrades through it.)
	function shell(node) {
		const name = nameOf(node);
		const custom = nsOf(node) === HTML && name.includes("-");
		const copy = out.createElementNS(nsOf(node), live && custom ? "div" : name);
		for (const attr of attrsOf(node)) {
			const inert =
				attr.name === "style" ||
				attr.name === "autofocus" ||
				attr.name.startsWith("on") ||
				(LOADING.has(name) && URL_ATTRS.has(attr.name));
			if (live && inert) continue;
			copy.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
		}
		// Markdown reports a checkbox as it stands, not as the page wrote it.
		if (markdown && isCheckbox(node)) copy.toggleAttribute("checked", node.checked);
		if (live) {
			const computed = doc.defaultView.getComputedStyle(node);
			for (const prop of CARRIED) {
				copy.style.setProperty(prop, computed.getPropertyValue(prop), "important");
			}
		}
		return copy;
	}

	// `node` at its place in the flat tree.
	function render(node, parent, parentContentsStyle) {
		if (typeOf(node) === 3) {
			if (parentContentsStyle) {
				// A display: contents parent has no box to test. Its text
				// can still have a layout, even through a slot.
				if (parentContentsStyle.visibility !== "visible") return;
				const range = doc.createRange();
				range.selectNodeContents(node);
				if (!range.getClientRects().length) return;
			}
			parent.append(out.createTextNode(node.data));
			return;
		}
		if (typeOf(node) !== 1) {
			// A comment is markup too; nothing else in a tree is.
			if (typeOf(node) === 8 && !visible) parent.append(out.createComment(node.data));
			return;
		}
		let contentsStyle;
		if (visible) {
			// Script and style text is not page content, whatever a page's
			// CSS does to the elements; nor is anything a person cannot see.
			if (isElement(node, "script") || isElement(node, "style")) return;
			// A styled checkbox often hides the input, which still has a state.
			if (
				!(markdown && isCheckbox(node)) &&
				!Element.prototype.checkVisibility.call(node, { visibilityProperty: true })
			) {
				contentsStyle = doc.defaultView.getComputedStyle(node);
				if (contentsStyle.display !== "contents") return;
			}
		}
		// A formula is copied whole: the browser's own MathML style hides the
		// TeX source held in its <annotation> (#283).
		if (markdown && isMath(node)) {
			parent.append(out.importNode(node, true));
			return;
		}
		if (isElement(node, "slot")) {
			const assigned = HTMLSlotElement.prototype.assignedNodes.call(node);
			for (const child of assigned.length ? assigned : childrenOf(node)) {
				render(child, parent, contentsStyle);
			}
			return;
		}
		// A template's children live in its content fragment; the inert
		// document copies the whole thing in one go, nothing runs there.
		if (!visible && isElement(node, "template")) {
			parent.append(out.importNode(node, true));
			return;
		}
		const copy = shell(node);
		if (mode.rowSources && isElement(node, "tr")) mode.rowSources.set(copy, node);
		parent.append(copy);
		fill(node, copy, contentsStyle);
	}

	// The children of `node` as rendered: a host's light children are reached
	// only through its slots, so its shadow root stands in for them.
	function fill(node, copy, contentsStyle) {
		const shadow = Reflect.get(Element.prototype, "shadowRoot", node);
		for (const child of childrenOf(shadow ?? node)) render(child, copy, contentsStyle);
	}

	if (kind === "article") {
		// Readability's own README documents running it against a live
		// `document`, so hand it the DOM the browser already built (cloned —
		// `parse()` mutates it), with the body swapped for its flat tree.
		const clone = doc.cloneNode(true);
		if (doc.body && clone.body) {
			const body = out.createDocumentFragment();
			for (const child of childrenOf(doc.body)) render(child, body);
			clone.body.replaceChildren(body);
		}
		return clone;
	}

	// The scope element itself is copied as-is, hidden or not.
	if (markdown && isMath(el)) return out.importNode(el, true);
	const copy = shell(el);
	fill(el, copy);
	if (kind === "markdown") return copy;
	if (kind === "text" && !rendered) return copy.textContent;
	if (!live) return copy.innerHTML;
	doc.documentElement.append(copy);
	try {
		return copy.innerText ?? "";
	} finally {
		copy.remove();
	}
}

// Ready a document clone's code blocks for Readability, which otherwise drops
// highlighter spans whose class looks like page chrome (`hljs-comment`), turns
// `<br><br>` into a paragraph and may remove the wrapper that names the
// language. Each block becomes its text, inside its `<code>` if it has one.
// Written into the page like the readers above.
function flattenPreBlocks(root, preText) {
	for (const pre of root.querySelectorAll("pre")) {
		// The parent may be a form, whose named controls hide its methods.
		const parent = pre.parentElement;
		const wrapper = parent && Element.prototype.getAttribute.call(parent, "class");
		if (wrapper) pre.setAttribute("data-wrapper-class", wrapper);
		const text = preText(pre);
		// A block with no text may hold an image; leave it alone.
		if (!text.trim()) continue;
		const code = Array.from(pre.children).find((child) => child.localName === "code");
		const holder = code ? code.cloneNode(false) : pre;
		holder.textContent = text;
		if (code) pre.replaceChildren(holder);
	}
}

// MathJax gives each formula a `CtxtMenu_Attached_0` class for its right-click
// menu. Readability takes "menu" for page chrome and drops the formula (#283).
function keepFormulas(root) {
	for (const el of root.querySelectorAll('[class*="CtxtMenu_"]')) {
		if (!el.querySelector("math")) continue;
		el.setAttribute("class", el.getAttribute("class").replace(/\S*CtxtMenu_\S*/g, ""));
	}
}

// Re-parsing HTML turns an attribute's NUL into U+FFFD. Check the original
// address on a detached copy so a real U+FFFD in a relative URL stays intact.
function omitNullDataUrls(root, isDataUrl, marker) {
	const descendants = Element.prototype.querySelectorAll.call(root, "img[src], a[href]");
	for (const el of [root, ...descendants]) {
		const attribute = el.localName === "img" ? "src" : el.localName === "a" ? "href" : null;
		if (!attribute) continue;
		const address = el.getAttribute(attribute);
		if (address?.includes("\0") && isDataUrl(address)) el.setAttribute(attribute, marker);
	}
}

// Readability can remove a short inline src or replace it with any attribute
// that resembles a filename. Track the original images through its reparses.
// Accept a promoted lazy source, but keep the marker if it chose metadata
// such as a title or dropped src because there was also a responsive srcset.
function parseMarkdownArticle(doc, isDataUrl, marker) {
	const inline = "data-trawl-inline";
	for (const img of doc.querySelectorAll("img")) {
		img.toggleAttribute(inline, isDataUrl(img.getAttribute("src")));
	}
	// Single-address lazy loaders use data-src, data-lazy-src, data-original
	// and similar source attributes. A srcset is a list of alternatives.
	const sourceAttribute = /^data-(?:(?:[\w-]+-)?src|original|lazy|lazyload|echo)$/;
	// Readability's single-file lazy source rule. A flag such as data-lazy="true"
	// or a list of candidates cannot supply the replacement src.
	const singleSource = /^\s*\S+\.(?:jpg|jpeg|png|webp)\S*\s*$/;
	const base = doc.baseURI;
	const serializer = (root) => {
		for (const img of root.querySelectorAll(`img[${inline}]`)) {
			const src = img.getAttribute("src");
			let destination = marker;
			if (src && !isDataUrl(src)) {
				// Readability copied a filename into src. Its last matching
				// attribute wins, but only a deferred source can supply the URL.
				const source = Array.from(img.attributes).findLast(
					({ name, value }) => sourceAttribute.test(name) && singleSource.test(value),
				);
				if (source) destination = URL.parse(source.value, base)?.href ?? marker;
			}
			img.setAttribute("src", destination);
			img.removeAttribute(inline);
		}
		return root.innerHTML;
	};
	const article = new Readability(doc, { keepClasses: true, serializer }).parse();
	return article && { title: article.title ?? "", content: article.content ?? "" };
}

function markdownMarkup(element, outer, omitNullDataUrls) {
	const property = outer ? "outerHTML" : "innerHTML";
	const html = Reflect.get(Element.prototype, property, element);
	if (!html.includes("\0")) return html;
	const detached = element.ownerDocument.implementation.createHTMLDocument();
	const copy = detached.importNode(element, true);
	omitNullDataUrls(copy);
	return Reflect.get(Element.prototype, property, copy);
}

// Where the relative addresses in the live page's markup resolve from, for the
// converter. It is read from the page's own document, as the markup may be a
// detached copy. A `#fragment` moves only under a `<base href>` that names
// another address. Written into the page like the readers above.
function documentBase() {
	// Named elements can hide a document's properties.
	const url = Reflect.get(Node.prototype, "baseURI", document);
	// Nothing resolves against a `data:` address, and it holds the whole page.
	if (url.startsWith("data:")) return undefined;
	const fragments = url !== Reflect.get(Document.prototype, "documentURI", document) &&
		Document.prototype.querySelector.call(document, "base[href]") !== null;
	return { url, fragments };
}

// Record on each list item the state of its own checkbox, for the converter:
// markup carries only the initial `checked`, and Readability removes inputs.
// `root` is a copy of the page's DOM, which keeps the live state. Written into
// the page like the readers above.
function markTasks(root) {
	const top = Reflect.get(Node.prototype, "nodeType", root) === 9 ? root.documentElement : root;
	// Only annotations derived from the cloned inputs may reach Readability.
	for (const item of Element.prototype.querySelectorAll.call(top, "li[data-trawl-task]")) {
		item.removeAttribute("data-trawl-task");
	}
	for (const box of Element.prototype.querySelectorAll.call(top, "input[type=checkbox i]")) {
		const item = box.closest("li, table");
		if (item?.localName !== "li" || item.hasAttribute("data-trawl-task")) continue;
		item.setAttribute("data-trawl-task", box.checked ? "x" : " ");
	}
}

// Outside Readability the inputs survive. Serialize their live state on
// the detached copy so the converter can read the checkboxes directly.
function syncBoxes(copy) {
	for (const box of copy.querySelectorAll("input[type=checkbox i]")) {
		box.toggleAttribute("checked", box.checked);
	}
}

// Only copy a live scope when it has checkbox state to serialize.
function taskCopy(el, syncBoxes) {
	if (!Element.prototype.querySelector.call(el, "input[type=checkbox i]")) return el;
	const copy = document.implementation.createHTMLDocument("").importNode(el, true);
	syncBoxes(copy);
	return copy;
}

// Every match of `scope`, joined with a newline: Playwright's own getter for a
// match with no open shadow root below it, the flat tree for one with.
async function readScope(page, scope, kind) {
	const locator = page.locator(scope);
	const count = await locator.count();
	if (count === 0) return "";
	const composed = await locator.evaluateAll(openShadowRoots);
	const parts = [];
	for (let i = 0; i < count; i++) {
		const el = locator.nth(i);
		parts.push(
			composed[i]
				? await el.evaluate(readComposed, { kind })
				: kind === "text"
					? await el.innerText()
					: await el.innerHTML(),
		);
	}
	return parts.join("\n");
}

// The in-page half of `readDocument`; `flat` is the flat-tree pair above.
function readInPage({ selector, frameNumber, format, parseArticle }, flat) {
	const result = {};
	const composed = (el) => Boolean(el) && flat.isComposed(el);
	if (frameNumber !== undefined) {
		// A hidden body's own innerText falls back to textContent. Reading
		// from the rendered root excludes it and doesn't wait for a body.
		const root = document.documentElement;
		if (!root || getComputedStyle(root).display === "none") return null;
		let text = composed(root) ? flat.read(root, { kind: "text" }) : root.innerText;
		if (root.localName === "svg") {
			// Standalone SVGs have no innerText. Only rendered text elements
			// count, not titles, descriptions or shapes.
			text = Array.from(root.querySelectorAll("text"))
				.filter((el) =>
					el.getClientRects().length && getComputedStyle(el).visibility === "visible"
				)
				.map((el) => el.textContent)
				.join("\n");
		}
		if (!text?.trim()) return null;
		// Data URLs contain the document. Send only a label, and for an
		// omitted frame send only the identifier, across the browser boundary.
		result.url = document.URL.startsWith("data:") ? `data: (iframe ${frameNumber})` : document.URL;
		if (format === "text" || (format === "markdown" && !document.body)) result.text = text;
		if (format !== "markdown" || !document.body) return result;
	}

	if (parseArticle) {
		try {
			// Readability's clone would walk the light DOM only; a document
			// with an open shadow root gets its flat tree instead.
			const doc = composed(document.documentElement)
				? flat.read(document.documentElement, { kind: "article" })
				: document.cloneNode(true);
			const el = selector ? doc.querySelector(selector) : doc.body;
			if (el) {
				flat.prepare(doc);
				if (el !== doc.body && el !== doc.documentElement) doc.body.replaceChildren(el);
				const article = flat.parse(doc);
				if (article?.content) result.article = article;
			}
		} catch {
			// A page Readability cannot parse still has its original markup.
		}
	}
	// The main document's fallback uses Playwright selectors. For a frame
	// keep the fallback here too, before a navigation can replace the DOM.
	if (frameNumber !== undefined && !result.article) {
		const body = composed(document.body)
			? flat.read(document.body, { kind: "markdown" })
			: document.body;
		result.html = flat.markup(flat.withTasks(body));
		result.base = flat.base();
	}
	return result;
}

// One self-contained source for `evaluate`: an in-page function cannot close
// over this module, so the functions it calls are written into it. A second
// call to install them would let a navigation land in between.
function withFlatTree(reader) {
	const marker = JSON.stringify(DATA_MARKER);
	return new Function(
		`return (arg) => {
			const isDataUrl = ${isDataUrl};
			const omit = (root) => (${omitNullDataUrls})(root, isDataUrl, ${marker});
			return (${reader})(arg, {
				isComposed: ${openShadowRoots},
				read: ${readComposed},
				isDataUrl,
				markup: (element, outer = false) => (${markdownMarkup})(element, outer, omit),
				base: ${documentBase},
				prepare: (doc) => {
					(${flattenPreBlocks})(doc, ${preText});
					(${markTasks})(doc);
					(${keepFormulas})(doc);
					// Readability can reparse the body when it retries article extraction.
					if (doc.body) omit(doc.body);
				},
				parse: (doc) => (${parseMarkdownArticle})(doc, isDataUrl, ${marker}),
				syncBoxes: ${syncBoxes},
				withTasks: (el) => (${taskCopy})(el, ${syncBoxes}),
			});
		};`,
	)();
}

const READ_IN_PAGE = withFlatTree(readInPage);

// A frame may navigate between Playwright calls. Take its URL, rendered text
// and any Markdown source in one evaluation of the same live document.
async function readDocument(page, { selector, frameNumber, format, readability }) {
	let parseArticle = format === "markdown" && readability !== false;
	if (parseArticle) {
		// Even with bypassCSP, injection can fail (e.g. in a sandboxed frame).
		// In that case use the unfiltered markup.
		try {
			await page.addScriptTag({ path: READABILITY_PATH });
		} catch {
			parseArticle = false;
		}
	}

	return await page.evaluate(READ_IN_PAGE, { selector, frameNumber, format, parseArticle });
}

// Group selected rows and sections at their table's first match. Pass each
// table with its source rows intact so the converter can resolve spans and
// dimensions, with the selected rows recorded separately from the HTML.
function scopedMarkdownParts(elements, flat) {
	const parts = [];
	const tables = new Map();
	const rowTags = new Set(["tr", "tbody", "thead", "tfoot"]);
	const markup = [];
	// A scope inside a shadow root can contain a slot even without a
	// shadow host of its own. Resolve the slot in the original document.
	const composed = (el) =>
		Node.prototype.getRootNode.call(el) instanceof ShadowRoot || flat.isComposed(el);
	// Build in a detached document so cloning selected markup has no
	// effect on the live page.
	const detached = document.implementation.createHTMLDocument();
	const flushMarkup = () => {
		if (markup.length) parts.push({ html: markup.splice(0).join("\n") });
	};
	for (const el of elements) {
		const table = rowTags.has(el.localName) ? el.closest("table") : null;
		if (!table?.rows) {
			const scope = flat.withTasks(composed(el) ? flat.read(el, { kind: "markdown" }) : el);
			if (el.localName === "pre") {
				// The converter needs the <pre> itself to fence it, and the
				// class of the parent left behind to name its language.
				const block = detached.importNode(scope, true);
				const parent = el.parentElement;
				const wrapper = parent && Element.prototype.getAttribute.call(parent, "class");
				if (wrapper) block.setAttribute("data-wrapper-class", wrapper);
				markup.push(flat.markup(block, true));
				continue;
			}
			// These elements carry their meaning on the selected node itself.
			// A directly selected data image has no children either: keep the
			// tag so the converter can write its alt text and the marker.
			const kept = "table, li, sup, sub, del, s, strike, dl, dt, dd, details, summary, " +
				// A formula, and the wrappers that tell its drawn copy apart.
				"math, mjx-container, .MathJax, .MathJax_CHTML, .MathJax_SVG";
			const keep = Element.prototype.matches.call(scope, kept)
				|| (scope.localName === "img" && flat.isDataUrl(scope.getAttribute("src")));
			markup.push(flat.markup(scope, keep));
			continue;
		}
		if (!tables.has(table)) {
			flushMarkup();
			const rows = new Set();
			tables.set(table, rows);
			parts.push({ table, rows });
		}
		const rows = tables.get(table);
		if (el.localName === "tr") rows.add(el);
		else for (const row of el.rows) rows.add(row);
	}
	flushMarkup();
	const base = flat.base();
	return parts.map(({ html, table, rows }) => {
		if (!table) return { html, base };
		// Flattening can omit hidden rows. Match the copied rows to the
		// selected source nodes before clearing the other cells.
		const rowSources = new WeakMap();
		const flatten = composed(table);
		const copy = flatten
			? flat.read(table, { kind: "markdown", rowSources })
			: detached.importNode(table, true);
		const selectedRows = flatten
			? Array.from(copy.rows, (row) => rows.has(rowSources.get(row)))
			: Array.from(table.rows, (row) => rows.has(row));
		flat.syncBoxes(copy);
		copy.caption?.remove();
		// Unmatched cells only contribute their positions and spans.
		Array.from(copy.rows).forEach((row, index) => {
			if (!selectedRows[index]) for (const cell of row.cells) cell.replaceChildren();
		});
		return { html: flat.markup(copy, true), selectedRows, base };
	});
}

const SCOPED_MARKDOWN_PARTS = withFlatTree(scopedMarkdownParts);

function toMarkdown({ article, html, text, selectedRows, base }) {
	const turndown = markdownConverter(selectedRows, Boolean(article), base);
	// The browser serializes a <pre>'s first newline as it is, and parsing the
	// markup again drops one, so double it to keep a leading blank line.
	const convert = (markup) =>
		turndown.turndown(markup.replace(/<pre(\s[^<>]*)?>\n/g, "$&\n")).trim();
	if (!article) return html === undefined ? text : convert(html);

	const body = convert(article.content);
	if (!article.title) return body;
	// Readability strips a heading that duplicates the document title.
	const heading = `# ${article.title}`;
	return body.split("\n", 1)[0] === heading
		? body
		: `${heading}\n\n${body}`.trim();
}

async function extractMarkdown(page, { selector, readability }) {
	if (readability !== false) {
		const result = await readDocument(page, { selector, format: "markdown", readability })
			.catch(() => null);
		if (result?.article) return toMarkdown(result);
	}

	// Either --no-readability, or Readability found nothing article-like.
	// Convert the scoped markup verbatim to keep sparse pages from rendering as "".
	const parts = await page.locator(selector ?? "body").evaluateAll(SCOPED_MARKDOWN_PARTS);
	return parts.map(toMarkdown).filter(Boolean).join("\n\n");
}

// One record per link, `href<TAB>text`, returned unjoined: the text keeps
// newlines of its own (an anchor around block elements), so once joined the
// list cannot be split back into records with confidence. `render()` joins
// them into the body and passes the records along.
async function extractLinks(page, selector) {
	// Evaluate the user's selector intact so Playwright captures the intended
	// scope. With no selector, keep the original query and its shadow-root order.
	const locator = page.locator(selector ?? "body a[href]");
	return locator.evaluateAll((elements, scoped) => {
		let anchors = elements;
		if (scoped && elements.length) {
			const scopes = new Set(elements);
			const root = elements.length === 1 ? elements[0] : document.documentElement;
			const stack = [{ element: root, inScope: false }];
			anchors = [];
			// Visit each element once, in document order, even when scopes overlap
			// or Playwright ranks them by proximity. A host's light children come
			// before its open shadow children, so push the latter onto the stack first.
			while (stack.length) {
				const { element, inScope } = stack.pop();
				const selected = inScope || scopes.has(element);
				// Named controls can hide DOM properties on a form. Use the
				// Element prototype for both matching and reading its children.
				if (selected && Element.prototype.matches.call(element, "a[href]")) {
					anchors.push(element);
				}
				const shadowRoot = Reflect.get(Element.prototype, "shadowRoot", element);
				const children = Reflect.get(Element.prototype, "children", element);
				for (const siblings of [shadowRoot?.children ?? [], children]) {
					for (let i = siblings.length - 1; i >= 0; i--) {
						stack.push({ element: siblings[i], inScope: selected });
					}
				}
			}
		}
		return anchors.map((a) => {
			let href = a.href;
			if (typeof href !== "string") {
				// SVG anchors expose an SVGAnimatedString.
				href = a.getAttribute("href");
				try {
					href = new URL(href, a.baseURI).href;
				} catch {
					// HTML anchors also keep the literal href for an invalid URL.
				}
			}
			return `${href}\t${(a.innerText ?? a.textContent).trim()}`;
		});
	}, selector != null);
}

async function extract(page, { format, selector, readability }) {
	const scope = selector ?? "body";

	if (format === "title") return await page.title();

	if (format === "markdown") {
		return await extractMarkdown(page, { selector, readability });
	}

	// The records themselves rather than a body; see the caller.
	if (format === "links") {
		return extractLinks(page, selector);
	}

	// `text` and `html` both operate on element matches. A page can legitimately
	// contain more than one match (embedded documents produce multiple <body>
	// elements, for instance), so collect them all rather than tripping
	// Playwright's strict mode on an ambiguous locator.
	return await readScope(page, scope, format);
}

// --- iframes (#255) ----------------------------------------------------------
//
// `text`, `markdown` and `html` all read the main document only, so a page
// that put its document, form or viewer in an iframe came back looking
// nearly empty while the browser showed the content. Nothing here loads a
// frame: the page's own iframes are read as they stand once the page has
// been read, so a frame read makes no request of its own, needs no pacing,
// budget or robots decision, and cannot change which page was fetched.

// The formats that look at frames at all. `text` and `markdown` can append
// a frame's text (`includeFrames`); `html` keeps its serialization and only
// reports. `links` and `title` keep their contracts and never look.
const FRAME_FORMATS = new Set(["text", "html", "markdown"]);

// The smallest iframe that counts as shown. Hidden helpers are 0×0 or 1×1,
// and `clientWidth`/`clientHeight` exclude the default 2px border, so a
// 1×1 iframe measures 1 here, not 5.
const MIN_FRAME_EDGE_PX = 2;

// Match the caller's selector as given. Appending a descendant query can
// change which elements Playwright captures. A detached child ends only
// its own branch of the traversal.
async function shownFrames(root, selector) {
	const scopes = selector ? await root.locator(selector).elementHandles().catch(() => []) : null;
	const handles = await root.locator("iframe").elementHandles().catch(() => []);
	const frames = [];
	for (const handle of handles) {
		const shown = await handle
			.evaluate(
				(el, { scopes, minEdge }) => {
					if (getComputedStyle(el).visibility !== "visible" ||
						el.clientWidth < minEdge || el.clientHeight < minEdge) return false;
					if (!scopes) return true;
					// Walk through each shadow host, as Playwright's iframe query does.
					// A form control named "parentNode" can mask the DOM property.
					let node = el;
					while (node) {
						if (scopes.includes(node)) return true;
						node = node instanceof ShadowRoot
							? node.host
							: Reflect.get(Node.prototype, "parentNode", node);
					}
					return false;
				},
				{ scopes, minEdge: MIN_FRAME_EDGE_PX },
			)
			.catch(() => false);
		if (!shown) continue;
		const frame = await handle.contentFrame().catch(() => null);
		if (!frame) continue;
		frames.push(frame, ...(await shownFrames(frame)));
	}
	return frames;
}

// A frame that disappeared or has no rendered text contributes nothing.
async function readFrames(page, { format, selector, readability, includeFrames }) {
	if (!FRAME_FORMATS.has(format)) return null;
	const append = includeFrames === true && format !== "html";
	const framesOmitted = [];
	const sections = [];
	const frames = await shownFrames(page, selector);
	for (const [index, frame] of frames.entries()) {
		const result = await readDocument(frame, {
			frameNumber: index + 1,
			format: append ? format : null,
			readability,
		}).catch(() => null);
		if (!result) continue;
		if (!append) {
			framesOmitted.push(result.url);
			continue;
		}
		try {
			const content = format === "text" ? result.text : toMarkdown(result);
			if (content.trim()) sections.push(`--- frame: ${result.url} ---\n${content}`);
		} catch {
			// The frame had text, but its Markdown conversion failed.
			framesOmitted.push(result.url);
		}
	}
	return { framesOmitted, sections };
}

// The page's own text, then each frame's section after it, a blank line
// between. Without a section the text is returned exactly as extracted —
// the default output, byte for byte; a blank part (an empty page, a frame
// that converted to nothing) leaves no gap of its own.
function withFrameSections(text, sections = []) {
	if (sections.length === 0) return text;
	return [text, ...sections].filter((part) => part.trim() !== "").join("\n\n");
}

// The one advisory for the frames a result leaves out (#255), or null when
// it leaves out none. Shared by the CLI (its stderr line) and the MCP server
// (its notice item) so the two cannot drift. `optIn` names the surface's own
// opt-in and `textFormats` its spellings of the two formats that can carry
// frame text; both are read only when the opt-in would change the result.
// With `includeFrames` already on for a format that carries text, what is
// left is the frames the render failed to read, and no advice applies.
export function framesOmittedNotice(
	urls,
	{ format, includeFrames, optIn, textFormats } = {},
) {
	if (!urls?.length) return null;
	const n = urls.length;
	const list = ` (${urls.join(", ")})`;
	if (includeFrames === true && format !== "html") {
		return `${plural(n, "iframe")} with text could not be read${list}.`;
	}
	const how = format === "html" ? `${optIn} with ${textFormats}` : optIn;
	return (
		`${plural(n, "iframe")} with text ${n === 1 ? "was" : "were"} not read${list}. ` +
		`Pass ${how} to include their text.`
	);
}

export async function render(url, options = {}) {
	const opts = { ...DEFAULTS, ...options };
	// `md` is an alias, not a format: normalize here so library callers get the
	// same spelling latitude the CLI gives, and FORMATS stays canonical.
	if (opts.format === "md") opts.format = "markdown";
	if (!FORMATS.includes(opts.format)) {
		throw new Error(
			`Unknown format "${opts.format}" (expected one of: ${FORMATS.join(", ")})`,
		);
	}

	// Validated up front, before any network or browser work — even when
	// pacing is off, a nonsensical value is a caller bug worth surfacing.
	// Passed to the pacer only when it was actually supplied, so an omitted
	// value gets the pacer's default floor and its jitter.
	if (opts.minIntervalMs !== undefined) {
		validateMinInterval(opts.minIntervalMs, "minIntervalMs");
	}

	// The load controls, for the same reason: an unknown `waitUntil` or a
	// nonsensical `timeout`/`settle` is a caller bug that Playwright would
	// only reject at navigation — after this call has reserved a budget slot,
	// fetched robots.txt and launched a browser. `0` stays valid for both
	// durations.
	validateWaitUntil(opts.waitUntil);
	validateDuration(opts.timeout, "timeout");
	validateDuration(opts.settle, "settle");

	// The caller's cancel. Every wait below answers to it: the ones trawl owns
	// take the signal, and the browser's end because the context is closed
	// under them.
	const signal = opts.signal ?? undefined;
	if (signal !== undefined && !(signal instanceof AbortSignal)) {
		throw new Error("signal expects an AbortSignal");
	}

	// Validated here for the same reason: a malformed click list is a caller
	// bug, and must not cost a robots.txt request or a browser launch. The
	// scroll surface gets the same treatment: a malformed or over-cap list,
	// or an invalid cap, is rejected before the first request. `maxScrolls`
	// alone (no `scroll`) is valid — a cap without steps requests zero steps.
	const clickSteps = normalizeClickSteps(opts.click);
	const { steps: scrollSteps } = normalizeScrollOptions({
		scroll: opts.scroll,
		maxScrolls: opts.maxScrolls,
	});

	const userAgent = opts.userAgent ?? (await defaultUserAgent());

	// One state directory for everything trawl remembers between runs:
	// `stateDir`, else the legacy `pacingStateDir` — a stand-in for the
	// whole directory when `stateDir` is absent (the pacer alone honours it
	// separately, below) — else $TRAWL_STATE_DIR /
	// ${XDG_CACHE_HOME:-~/.cache}/trawl.
	const stateDir =
		opts.stateDir ?? opts.pacingStateDir ?? defaultStateDir();

	// HTTP Basic auth for this one fetch (#245): `{ username, password }`,
	// validated here like the click list above, so a malformed credential is
	// a caller bug that costs no request. It is bound to the origin of the
	// URL asked for (scheme, host and port), so it needs an http(s) URL.
	const httpAuth =
		opts.httpAuth === undefined || opts.httpAuth === null
			? null
			: normalizeHttpAuth(opts.httpAuth);
	if (httpAuth && stateOrigin(url) === null) {
		throw new Error("httpAuth needs an http(s) URL: the credential is bound to the URL's origin");
	}

	// Per-origin cooldowns (src/cooldown.mjs): a main-frame block (403/429/503,
	// or a challenge page served with 200) seen by any earlier run refuses
	// this one with a CooldownError until it expires — checked here, before
	// robots.txt or any browser work, and again right before each explicit
	// page request. `ignoreCooldown` skips the refusal only; responses are
	// still recorded. Non-http(s) URLs never touch it. Only the requested
	// origin is admitted: a redirect to another origin is not intercepted,
	// though a block there is recorded against it.
	const origin = stateOrigin(url);
	const cooldown = origin ? createCooldownStore({ stateDir }) : null;
	// Also the last look at `signal` before a request: nothing is sent, and on
	// this first call nothing is reserved, for a caller that has cancelled.
	const admit = (checkOpts) => {
		throwIfAborted(signal);
		if (!cooldown) return;
		if (opts.ignoreCooldown) cooldown.read(origin);
		else cooldown.check(origin, checkOpts);
	};
	admit();

	// Rolling per-origin page budgets (src/budget.mjs): every render() call
	// is one admitted attempt — the robots probe, the page navigation, its
	// subresources and the networkidle-fallback retry all belong to it —
	// counted per requested origin against a rolling hour and a rolling
	// day, shared across CLI, library and MCP callers of the same state
	// directory. Reserved here, after the cooldown check and before the
	// first robots or page request, so a refused call makes zero requests.
	// `ignoreBudget` skips the refusal only: the attempt is still recorded,
	// and no pacing or cooldown override turns the budget off. Non-http(s)
	// URLs never touch it — and neither does a loopback origin (#164): the
	// budget protects third-party sites, and `localhost`, `127.0.0.0/8` and
	// `[::1]` (literal match, no DNS) are the caller's own machine. A
	// loopback render neither reserves a slot nor records an attempt.
	const loopback = origin ? isLoopbackOrigin(origin) : false;
	const budget = origin && !loopback ? createBudgetStore({ stateDir }) : null;
	await budget?.reserve(origin, { enforce: !opts.ignoreBudget });

	// Cross-run pacing (src/pacing.mjs): every explicit request this call
	// makes to an http(s) origin — the robots.txt fetch, the page navigation,
	// and the networkidle-fallback navigation — waits its turn behind the last
	// request any trawl process made to the same origin. Browser subresources
	// and redirects are not gated. Non-http(s) URLs never touch the state dir.
	// `pacing: false` turns this off and keeps only the in-run Crawl-delay
	// sleep below.
	const pacer =
		opts.pacing !== false && origin
			? createPacer({
					origin,
					stateDir: opts.pacingStateDir ?? stateDir,
					// Omitted → the pacer's own default floor plus its 0–500 ms
					// jitter; an explicit value (validated above) is used
					// exactly as given. A loopback origin (#164) has no
					// default floor: omitted means 0 ms, with no jitter — an
					// explicit value and any Crawl-delay still gate as given,
					// so the pacer itself stays in place.
					minIntervalMs: loopback
						? (opts.minIntervalMs ?? 0)
						: opts.minIntervalMs,
				})
			: null;
	// The Crawl-delay that applies to the page navigation, as learned from
	// this run's robots.txt. `undefined` until (unless) robots.txt is fetched.
	let navCrawlDelayMs;

	// robots.txt is advisory by default (#140, #143): trawl does not gate a
	// user-directed read of one page. We still consult it for http(s) URLs, so
	// a matching group's `Crawl-delay` paces the read, but a matching
	// `Disallow` or an unreachable robots.txt (5xx, network error, timeout,
	// RFC 9309 §2.3.1.4) does not stop it. `respectRobots: true` is the strict
	// opt-in: either of those refuses the read before any page navigation.
	// `ignoreRobots` is accepted and does nothing (including next to
	// `respectRobots`, which still means strict); it used to skip the request.
	// Errors from the pacing and cooldown gates propagate in both modes: they
	// are thrown by their own gates, outside the verdict branch below.
	//
	// Which cookies the request carries depends on the path (#79):
	//   - no cookies, no profile: none; Node fetch, before any browser work.
	//   - `cookies` without `profileDir`: still Node fetch before the launch,
	//     with a `Cookie` header of just the cookies that match
	//     `<origin>/robots.txt` (none match: no header at all).
	//   - `profileDir`: Node fetch, with a `Cookie` header built from the
	//     persistent context's jar (`context.cookies`), so the browser launches
	//     first (see `checkRobots` in the `try` below).
	// Either way the header is trawl's, not the browser's: a cross-origin
	// redirect drops it (Node fetch), a `Set-Cookie` on the robots.txt
	// response is not stored, and the request is not in a `--har`.
	//
	// With `httpAuth`, the request also carries the credential, but only to
	// answer a Basic challenge from this same origin, as the browser's page
	// request does (src/robots.mjs `authorization`). A robots.txt behind the
	// same HTTP Basic auth as the page is thus read, and its rules and
	// Crawl-delay apply; one that answers `401` again is a 4xx, so allowed.
	const authorization = httpAuth ? basicAuthorization(httpAuth) : undefined;
	const strictRobots = opts.respectRobots === true;
	const robotsCheck = origin !== null;
	const robotsViaProfile = robotsCheck && Boolean(opts.profileDir);
	const checkRobots = async ({ fetch, cookie, sentCookies, profile = false }) => {
		const verdict = await checkRobotsAllowed(url, {
			userAgent,
			// Deliberately NOT coupled to `opts.timeout`. Playwright's convention
			// — which `--timeout` inherits — is that `0` means "no timeout". While
			// a robots timeout failed open, borrowing the page budget here made
			// `--timeout 0` (and any implausibly small value) silently skip the
			// check; now that a timeout is a full disallow (RFC 9309 §2.3.1.4),
			// the same coupling would instead refuse every such run.
			// `ROBOTS_TIMEOUT_MS` bounds this fetch independently at 10s — one
			// fixed, sane budget.
			timeout: ROBOTS_TIMEOUT_MS,
			fetch,
			signal,
			...(cookie && { cookie }),
			...(authorization && { authorization }),
			// Paced on the Crawl-delay stored by an earlier run (if any), since
			// this run hasn't learned the current policy yet. A failed fetch
			// records the attempt but keeps the stored delay.
			// The cooldown is re-checked after the pacing wait, in case another
			// process recorded one meanwhile.
			...(pacer && {
				gate: (start) =>
					pacer.gate(start, { admit: () => admit(), signal }),
			}),
		});
		if (!verdict.allowed && strictRobots) {
			throw new Error(robotsDenialMessage(verdict, { sentCookies, profile }));
		}
		// An unretrieved robots.txt (`failure`) taught us no policy: keep the
		// delay an earlier run stored. A retrieved one, a matching Disallow
		// included, carries its group's Crawl-delay, which still applies.
		if (verdict.failure) return;
		navCrawlDelayMs = crawlDelayMs(verdict.crawlDelay);
		// Without pacing, honoring `Crawl-delay` means spacing the two requests
		// this run makes — robots.txt, then the page. With pacing, the gate in
		// front of the navigation enforces the same gap (and more).
		if (!pacer && navCrawlDelayMs > 0) {
			await realSleep(navCrawlDelayMs, signal);
		}
	};
	if (robotsCheck && !robotsViaProfile) {
		// A secret: it goes into the request header and nowhere else. Always a
		// value Node's fetch accepts (cookies that cannot go in a header are left
		// out, non-ASCII is sent as the same UTF-8 bytes Chromium sends), and
		// with it set a failure is described by an allowlisted code or fixed
		// text only, never the error's message.
		const cookie =
			opts.cookies?.length > 0
				? cookieHeaderFor(opts.cookies, `${new URL(url).origin}/robots.txt`)
				: undefined;
		await checkRobots({ fetch: opts.fetch, cookie, sentCookies: Boolean(cookie) });
	}

	// A Crawl-delay learned this run, else the one an earlier run stored.
	// Read when navigating, since on the `profileDir` path robots.txt is only
	// fetched after the launch.
	const navPolicy = () =>
		navCrawlDelayMs !== undefined
			? { crawlDelayMs: navCrawlDelayMs }
			: { useStoredDelay: true };
	// Each explicit page request re-checks the cooldown last thing before it
	// is sent (after any pacing wait). For the networkidle-fallback retry this
	// is what stops a retry straight into the block the first attempt saw.
	const navigate = async (page, waitUntil, checkOpts) => {
		const start = () => page.goto(url, { waitUntil, timeout: opts.timeout });
		const gateAdmit = () => admit(checkOpts);
		if (pacer) {
			return pacer.gate(start, { ...navPolicy(), admit: gateAdmit, signal });
		}
		gateAdmit();
		return start();
	};
	// One navigation, with a download reported as what it is. Chromium
	// answers a navigation that is a file — a PDF or CSV by Content-Type,
	// anything with `Content-Disposition: attachment` — by starting the
	// download instead, and goto() rejects with Playwright's bare "Download is
	// starting" and its call log. The response has arrived by then
	// (`mainFrameResponse`, kept by onResponse below), so the failure is
	// described from it. The status checks that follow a successful goto()
	// apply here first, so a 403, or a 401 that rejected the supplied Basic
	// credentials, is still a BlockedError / AuthRejectedError whatever the
	// body's content type — as an HTML denial is, and for the same reason: the
	// body is a refusal, not a file to fetch. Neither is retried.
	const navigateTo = async (waitUntil, checkOpts) => {
		mainFrameResponse = null;
		try {
			return await navigate(page, waitUntil, checkOpts);
		} catch (err) {
			if (!isDownloadStart(err)) throw err;
			// A followed redirect's own response says nothing about the file;
			// when that is all that arrived, the download is described without
			// details. A 3xx the browser did not follow (a 300 with no
			// `Location`) is the file's own response and is kept.
			const last = mainFrameResponse;
			const file = last && !last.request().redirectedTo() ? last : null;
			const status = file?.status() ?? null;
			const at = file?.url() ?? null;
			if (httpAuth && status === 401 && stateOrigin(at) === origin) {
				throw new AuthRejectedError({ url: at, origin });
			}
			if (status === 403) {
				throw new BlockedError(["main-frame HTTP 403"], { url: at, status: 403 });
			}
			throw new DownloadError({
				url: at ?? url,
				status,
				headers: file?.headers() ?? {},
				redirected: file !== null && file.request().redirectedFrom() !== null,
			});
		}
	};

	const executablePath = resolveExecutablePath(opts.executablePath, {
		profileDir: opts.profileDir,
	});
	// Test seam, deliberately undocumented: lets a test stand in for
	// Playwright's `chromium` without a real browser.
	const browserType = opts.browserType ?? chromium;

	const contextOptions = {
		viewport: opts.viewport,
		userAgent,
		// Never save a download. trawl renders pages and has no way to hand a
		// file back, and with Playwright's default a URL that turned out to be
		// a file was written in full to a temporary directory for the life of
		// the context before the run failed. Refused, nothing is written
		// anywhere, and the navigation still fails as a download
		// (DownloadError, below).
		acceptDownloads: false,
		// Readability is injected into the page as an inline <script>, which
		// a nonce/hash-based `script-src` blocks outright — github.com and
		// MDN both do this, and the rejection killed the whole render. Scope
		// the bypass to exactly the path that needs it: every other format
		// reads the DOM without injecting anything, so they keep the page's
		// own CSP enforced.
		...(opts.format === "markdown" &&
			opts.readability !== false && { bypassCSP: true }),
		// Bodies are embedded (base64) rather than written as sidecar files
		// so a single `.har` is self-contained and imports cleanly into
		// Chrome DevTools. `mode: "full"` keeps timings and request bodies;
		// "minimal" would drop them.
		...(opts.har && {
			recordHar: {
				path: opts.har,
				content: opts.harOmitContent ? "omit" : "embed",
				mode: "full",
			},
		}),
		// HTTP Basic auth for this one fetch (#245). Playwright answers a
		// challenge from `origin` — the origin of the URL asked for, scheme,
		// host and port — and only from `origin`, with the credential, once
		// per request; the first request goes without it, as a browser's and
		// curl's do. A redirect or a subresource to any other origin that
		// challenges gets nothing, on any retry. Chromium forgets the pair
		// with the context: nothing is written to a profile, and a later
		// `--profile` run without the credential is challenged again (tested
		// against Chrome Headless Shell 160). A HAR can keep the header once
		// the same origin's later requests carry it up front, which is what
		// `--har-redact` blanks. Built here, key by key: a caller's object
		// never reaches Playwright, so it cannot carry an `origin` of its own.
		...(httpAuth && { httpCredentials: { ...httpAuth, origin } }),
	};

	// A plain `browser.launch()` starts from a blank profile every time, so
	// nothing a human does in one run (signing in, accepting a cookie banner)
	// is visible to the next. `--profile <dir>` trades that isolation for
	// persistence: `launchPersistentContext` keeps cookies/localStorage on
	// disk under `dir`, so a session established once — by hand, or via
	// `trawl login` — is reused by every later render() call against the same
	// directory. Only `context` exists on this path; there is no separate
	// `browser` handle to close.
	let browser;
	// Declared out here so the `finally` can close the context even if
	// navigation throws — see the teardown comment below.
	let context;
	// Set immediately before the successful return, so the teardown can tell
	// "nothing went wrong" from "an error is already propagating".
	let ok = false;
	let page;
	// The main frame's latest navigation response is kept here first,
	// whatever the cooldown store: a navigation that turns out to be a file
	// download rejects goto() without returning its response, and this is
	// where the download's content type and size come from (DownloadError).
	// Then, for the cooldown, every main-frame navigation response's block —
	// a 403/429/503 status (or a 2xx) — is recorded as it arrives, before
	// goto() resolves, so a navigation that then times out waiting for
	// networkidle, or a run that fails later on, still leaves the cooldown
	// behind. Iframes and subresources are ignored, and robots.txt is fetched
	// outside the page (Node fetch, with the jar's cookies on a profile), so
	// neither ever lands here.
	const seenResponses = new WeakSet();
	let mainFrameResponse = null;
	const onResponse = (response) => {
		try {
			const request = response.request();
			if (!request.isNavigationRequest()) return;
			if (request.frame() !== page.mainFrame()) return;
			if (seenResponses.has(response)) return;
			seenResponses.add(response);
			mainFrameResponse = response;
			if (!cooldown) return;
			const status = response.status();
			const at = stateOrigin(response.url());
			if (COOLDOWN_STATUSES.has(status)) {
				cooldown.recordFailure(at, {
					status,
					retryAfter: response.headers()["retry-after"],
				});
			} else if (status >= 200 && status < 300) {
				cooldown.recordSuccess(at);
			}
		} catch {
			// Advisory bookkeeping: it must never take the render down.
		}
	};
	// Once the page exists, an abort closes the context, which rejects whatever
	// Playwright call is pending on it. Not before: a `newPage()` that is
	// pending when its context closes never settles, so the setup calls are
	// left to finish and the signal is checked after them. Playwright's close()
	// returns at once when a close is already under way, so the listener and
	// the teardown share one promise: the teardown must not redact a HAR that
	// is not written yet.
	let closing;
	const closeContext = () => (closing ??= context?.close());
	const onAbort = () => closeContext()?.catch(() => {});
	try {
		if (opts.profileDir) {
			// A profile holds sessions: create it as privately as login does.
			ensureProfileDir(opts.profileDir);
			// Creates nothing now; fails clearly on a path that is not a directory.
			mkdirSync(opts.profileDir, { recursive: true });
			context = await browserType.launchPersistentContext(opts.profileDir, {
				executablePath,
				headless: true,
				...contextOptions,
			});
		} else {
			browser = await browserType.launch({ executablePath, headless: true });
			context = await browser.newContext(contextOptions);
		}
		// An abort during the launch: the `finally` closes what the launch went
		// on to produce.
		throwIfAborted(signal);
		// `cookies`: an already-parsed, already-filtered list (src/cookies.mjs),
		// added before the first page exists, so the first request carries
		// them. On the ephemeral path they die with the context; with
		// `profileDir` too they are written to that profile. Passed as-is:
		// session cookies (`expires: -1`) stay session cookies. A rejection is
		// reported with a fixed message only, never the browser's text, which
		// can quote the cookie; the `finally` still closes everything.
		if (opts.cookies?.length > 0) {
			try {
				await context.addCookies(opts.cookies);
			} catch (err) {
				const known = addCookiesFailure(err);
				throw new Error(
					`could not add cookies to the browser; the page was not fetched${known ? ` (${known})` : ""}`,
				);
			}
		}
		// The `profileDir` path's robots check, with the profile's cookies:
		// after `addCookies`, so it uses the jar the page will. A denial, or an
		// error from the pacing/cooldown gate, throws from here and the
		// `finally` closes the context.
		if (robotsViaProfile) {
			// The jar's cookies for robots.txt as a plain header, so they go out
			// as the same UTF-8 bytes the page request sends. `context.cookies`
			// already applied the browser's URL rules (its loopback `Secure`
			// exception included), so `jar: true` leaves `Secure` to it; a
			// partitioned cookie goes only if its partition is this site's own.
			const robotsUrl = `${new URL(url).origin}/robots.txt`;
			const cookie = cookieHeaderFor(await context.cookies(robotsUrl), robotsUrl, { jar: true });
			await checkRobots({ fetch: opts.fetch, cookie, sentCookies: Boolean(cookie), profile: true });
		}
		page = await context.newPage();
		page.on("response", onResponse);
		// No await between the check and the listener, so no abort slips past
		// both of them.
		throwIfAborted(signal);
		signal?.addEventListener("abort", onAbort, { once: true });

		// `networkidle` never fires on a page that deliberately keeps a socket
		// open — a websocket, an SSE stream, a long-poll — and that describes a
		// lot of real SPAs (claude.ai among them). The default footgun: the page
		// has usually painted long before the timeout, but the caller sees a
		// bare navigation-timeout failure with no indication the content was
		// ever reachable. On a `networkidle` timeout specifically, retry once
		// against the much cheaper `domcontentloaded` condition instead of
		// failing outright; `waitUntilFallback` on the result says this happened
		// so a caller (the CLI included) can surface it rather than pretend the
		// default just worked.
		let response;
		let waitUntilFallback = null;
		try {
			response = await navigateTo(opts.waitUntil);
		} catch (err) {
			if (opts.waitUntil !== "networkidle" || !/Timeout .*exceeded/.test(err.message)) {
				throw err;
			}
			response = await navigateTo("domcontentloaded", {
				retrySuppressed: true,
			});
			waitUntilFallback = { from: "networkidle", to: "domcontentloaded" };
		}

		// The credentialed origin answered the main frame with `401` while
		// `httpAuth` was supplied. Playwright answers its Basic challenge with
		// the credentials once (httpCredentials above), so a `401` that is still
		// the main frame's response is the retried request's: the credential was
		// rejected, and the body is the server's refusal, not the page. Refused
		// at once — before a `waitForSelector` could time out on the refusal, and
		// before the auth-wall check, which would read a `401` page with a
		// sign-in form as a wall to `trawl login` past. Only this origin's `401`:
		// one from a redirect target, which received no credentials, is an error
		// response like any other.
		if (httpAuth && response?.status() === 401 && stateOrigin(response.url()) === origin) {
			throw new AuthRejectedError({ url: page.url(), origin });
		}

		if (opts.waitForSelector) {
			await page.waitForSelector(opts.waitForSelector, {
				timeout: opts.timeout,
			});
		}
		// Some frameworks paint after the network goes idle; `--settle` buys
		// them a fixed grace period. A downgraded wait condition fires far
		// earlier than `networkidle` would have, so floor the grace period at
		// 1s even when the caller didn't ask for one — otherwise the retry
		// above just trades a clean timeout for a race against unfinished JS.
		const settle = waitUntilFallback
			? Math.max(opts.settle, 1000)
			: opts.settle;
		if (settle > 0) await page.waitForTimeout(settle);

		// A main-frame HTTP 403 is a block: refuse it before anything the
		// caller could mistake for content — including auth-wall detection,
		// which judges shape, not permission. The denial itself was already
		// recorded against the responding origin by `onResponse`, so the next
		// call refuses before any request. Nothing has been written anywhere
		// at this point: stdout stays empty and an existing -o file survives.
		if (response?.status() === 403) {
			throw new BlockedError(["main-frame HTTP 403"], {
				url: page.url(),
				status: 403,
			});
		}

		// Checked before extraction returns anything the caller could mistake for
		// real content: a caller that only looks at exit code + stdout must not
		// see a login page reported the same way as a successful fetch. Probes
		// the *full* page regardless of `--selector`, since the wall is usually
		// outside whatever the caller scoped extraction to.
		//
		// Check on load, after the clicks, and after the scrolls. Either
		// interaction can reveal a wall before the next action or extraction.
		const checkAuth = async () => {
			if (opts.authCheck === false) return;
			const reasons = await probeAuthWall(page);
			if (reasons.length > 0) throw new AuthWallError(reasons, page.url());
		};
		// Check for challenges after auth walls so a sign-in wall that also
		// carries challenge markers keeps its AuthWallError.
		const checkChallenge = async () => {
			const reasons = await probeChallenge(page);
			if (reasons.length === 0) return;
			// A served-with-200 challenge records a 403-equivalent block
			// against the responding origin — synchronously, like every
			// recordFailure, so the next admission (including a navigation's
			// networkidle fallback) refuses.
			const at = cooldown ? stateOrigin(page.url()) : null;
			if (at) cooldown.recordFailure(at, { status: 403 });
			throw new BlockedError(reasons, {
				url: page.url(),
				status: response?.status() ?? null,
			});
		};
		await checkAuth();
		await checkChallenge();

		// Click steps run after load, `waitForSelector` and `settle`, in the
		// order given; each waits for its element to be visible, clicks it,
		// waits for its own `waitFor` if any, then `settle` again. Scroll
		// steps then run on the same loaded page, each followed by `settle`
		// again, so lazy content is in the DOM before extraction. One
		// navigation guard covers both, and stays on through extraction and
		// the screenshot; a blocked navigation names whichever step was
		// running when its request was stopped.
		let checkInteractionNav = null;
		if (clickSteps.length > 0 || scrollSteps.length > 0) {
			const clickDescriptors = clickSteps.map((c, i) => ({
				kind: "click",
				...c,
				index: i + 1,
				count: clickSteps.length,
			}));
			const scrollDescriptors = scrollSteps.map((s, i) => ({
				kind: "scroll",
				...s,
				index: i + 1,
				count: scrollSteps.length,
			}));
			const guard = installNavGuard(context, [
				...clickDescriptors,
				...scrollDescriptors,
			]);
			await guard.route();
			if (clickSteps.length > 0) {
				await runClickSteps(page, guard, clickSteps, {
					timeout: opts.timeout,
					settle,
				});
				await checkAuth();
				await checkChallenge();
			}
			if (scrollSteps.length > 0) {
				await runScrollSteps(page, guard, scrollDescriptors, clickSteps.length, {
					timeout: opts.timeout,
					settle,
				});
				await checkAuth();
				await checkChallenge();
			}
			checkInteractionNav = guard.checkNavigation;
		}

		// `links` is the one format that comes back as its records instead of a
		// body: a caller that has to cut a long list short — the MCP character
		// budget (src/mcp.mjs) — needs the boundaries to leave every link it
		// returns whole, and they cannot be recovered from the joined text.
		const extracted = await extract(page, opts);
		const links = Array.isArray(extracted) ? extracted : undefined;
		// Frames (#255) are read after the page, from the same loaded DOM.
		// A frame section follows the page's own text, so that text keeps its
		// place at the top of the body and nothing of it is displaced.
		const frames = links ? null : await readFrames(page, opts);
		const body = links ? links.join("\n") : withFrameSections(extracted, frames?.sections);

		// Screenshots ride along on the same navigation as the text output —
		// one page load, both artifacts. Playwright writes and PNG-encodes the
		// file itself when given a `path`.
		let screenshot = null;
		if (opts.screenshot) {
			await page.screenshot({
				path: opts.screenshot,
				fullPage: !!opts.fullPage,
			});
			screenshot = opts.screenshot;
		}

		// Last word on the interaction guard: a navigation a click or scroll
		// set off late — during the auth probe, extraction or the screenshot
		// — was stopped by the route (the page above is still the original),
		// but the run must still fail rather than report success.
		checkInteractionNav?.();

		// The probes above ignore Playwright errors, so an abort that landed
		// in one must not pass for success.
		throwIfAborted(signal);
		ok = true;
		return {
			body,
			status: response?.status() ?? null,
			url: page.url(),
			screenshot,
			waitUntilFallback,
			// Every scroll step that ran, counted once each — including a
			// target already in view. 0 without scrolling. runScrollSteps
			// throws on any failed step, so reaching this return implies all
			// of them ran: the requested count is the performed count.
			scrollsPerformed: scrollSteps.length,
			// Only for `format: "links"`: the records `body` was joined from.
			...(links && { links }),
			// URLs or inline labels in iframe order for text, html and markdown.
			...(frames && { framesOmitted: frames.framesOmitted }),
		};
	} catch (err) {
		// Whatever the closing browser made the pending step report (a
		// ClickError, a ScrollError, "target closed") is the cancel's doing.
		throwIfAborted(signal);
		throw err;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		// Land the cooldown writes before anything else can fail: a block
		// (403/429/503 or a served-with-200 challenge) this run saw must be on
		// disk for the next one, whatever happened.
		page?.off("response", onResponse);
		await cooldown?.flush();
		// A recorded HAR is only flushed to disk when the *context* closes, so
		// close it explicitly and first — `browser.close()` alone would lose the
		// trace of exactly the runs worth tracing (a goto that timed out, a host
		// that never resolved).
		let closeError;
		if (context) {
			try {
				await closeContext();
			} catch (err) {
				// Swallow a teardown failure only when an error is already
				// propagating: it must not mask the error that got us here. On the
				// success path there is nothing to mask, and closing the context is
				// where the HAR is written — a HAR that could not be written has to
				// surface, the same way a `--output` file that cannot be written
				// does. Rethrow *after* the browser is closed, so a failed HAR
				// write never leaks the browser process.
				if (ok) closeError = err;
			}
		}
		// Only set on the ephemeral (non-`--profile`) path — see the comment
		// above `context`.
		if (browser) await browser.close();
		if (closeError) {
			// The context failed to close, so the HAR may be partial or absent;
			// never leave an unredacted one when redaction was requested.
			if (opts.har && opts.harRedact) rmSync(opts.har, { force: true });
			throw closeError;
		}
		if (opts.har && opts.harRedact && context) {
			if (ok) redactHarFile(opts.har);
			else {
				try {
					redactHarFile(opts.har);
				} catch {
					// An error is already propagating; the unredacted file is gone.
				}
			}
		}
	}
}
