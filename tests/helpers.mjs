// Shared scaffolding for the tests in this directory.
//
// `npm test` globs `tests/*.test.mjs`, so this module is imported rather than
// collected as a test file — the same arrangement as `tests/selfsigned.mjs`.
//
// Helpers that used to be copy-pasted per test file live here instead, so the
// rules CLAUDE.md calls load-bearing (the browser skip guard, and running the
// CLI through its bin symlink) are each stated once. Where the old copies had
// drifted, the stronger variant won: `runBin` always gets both a timeout and
// a per-call env merge, `assertNoValue` always checks every encoding, and the
// fixture servers' `close` destroys lingering keep-alive sockets before
// `close()` — the one copy that did, which none of the others could afford
// to skip.
//
// Anything that writes to the filesystem takes its mkdtemp prefix from the
// caller, so temp-dir names stay per-test-file and remain debuggable.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveExecutablePath } from "../src/browser.mjs";

// --- the browser skip guard -------------------------------------------------

// Tests that need a browser skip cleanly when none is installed, so
// `npm test` is always runnable (CLAUDE.md: "a green local run does not
// always mean the render path was exercised"). CI installs Chromium to keep
// them meaningful.
let executablePath = null;
let detected = true;
try {
	executablePath = resolveExecutablePath();
} catch {
	detected = false;
}

/** True when a Chromium binary resolves on this host. */
export const haveBrowser = detected;

/**
 * The binary `haveBrowser` was decided from, or null without one. A test that
 * overrides $HOME for a subprocess passes it as $TRAWL_EXECUTABLE_PATH, so the
 * child resolves the browser the guard resolved instead of looking under the
 * temp HOME — where Playwright's cache is not (findCachedShell reads homedir).
 */
export const browserExecutablePath = executablePath;

/** `node --test` options object: pass as a test's second argument. */
export const browserOpts = {
	skip: haveBrowser ? false : "no Chromium binary installed",
};

// --- temp files and fixtures ------------------------------------------------

/** A fresh temp directory named after `prefix`. */
export function tempDir(prefix) {
	return mkdtempSync(path.join(tmpdir(), prefix));
}

/** A path to `name` inside a fresh temp directory. Nothing is written. */
export function tmpFile(name, prefix) {
	return path.join(tempDir(prefix), name);
}

/** Writes `html` into a fresh temp directory and returns its file:// URL. */
export function fixtureUrl(html, name, prefix) {
	const file = tmpFile(name, prefix);
	writeFileSync(file, html);
	return pathToFileURL(file).href;
}

/** Writes `text` to `dir/name` and returns the path. */
export function writeSource(dir, name, text) {
	const file = path.join(dir, name);
	writeFileSync(file, text);
	return file;
}

/** A Netscape cookie file body from rows of tab-separated fields. */
export function netscape(lines) {
	return `# Netscape HTTP Cookie File\n${lines.map((l) => l.join("\t")).join("\n")}\n`;
}

// --- running the CLI the way a PATH install does ----------------------------

export const CLI_PATH = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

/**
 * A `trawl` symlink to src/cli.mjs in a temp directory of its own.
 *
 * CLAUDE.md makes this path load-bearing: a bin symlink plus its exec bit is
 * how npm installs the `bin`, and is the shape that hid two shipped bugs that
 * `node src/cli.mjs` could not see.
 */
export function binLink(prefix = "trawl-bin-") {
	const dir = tempDir(prefix);
	const link = path.join(dir, "trawl");
	symlinkSync(CLI_PATH, link);
	return { dir, link, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * One `execFile` for both spawn helpers: `env` is merged over `process.env`,
 * and the 60s timeout means a hung `trawl` fails one test instead of hanging
 * the whole `node --test` run: a signal-killed child resolves with `code: 124`
 * (the `timeout(1)` convention) and `signal` set, never a silent `code: 0`.
 * `opts` overrides the execFile options (e.g. a shorter `timeout` to test the
 * kill path) without touching the default.
 */
function execFileResult(file, args, env, opts) {
	return new Promise((resolve) => {
		execFile(
			file,
			args,
			{ env: { ...process.env, ...env }, timeout: 60000, ...opts },
			(err, stdout, stderr) => {
				resolve({
					code: err?.code ?? (err?.signal ? 124 : 0),
					signal: err?.signal ?? null,
					stdout,
					stderr,
				});
			},
		);
	});
}

/**
 * Executes the bin symlink *directly* — shebang plus exec bit, the way a PATH
 * lookup runs an npm-installed `trawl` — rather than `node src/cli.mjs`.
 * Resolves by the shared `execFileResult` contract.
 */
export function runBin(link, args, env, opts = {}) {
	return execFileResult(link, args, env, opts);
}

/** `binLink()` + `runBin()` + cleanup, for callers that need no other use of the link. */
export async function runViaBin(args, env, prefix) {
	const { link, cleanup } = binLink(prefix);
	try {
		return await runBin(link, args, env);
	} finally {
		cleanup();
	}
}

/**
 * Spawns `node src/cli.mjs` directly — a real process for its stdout/stderr,
 * but deliberately NOT the bin-symlink shape: that is `runBin`'s job, and the
 * two must stay distinct so the symlink path keeps its own coverage.
 *
 * `opts.entry` runs `node <entry>` instead of `node src/cli.mjs`, which
 * cli.test.mjs's symlink-coverage tests need; it is not an execFile option, so
 * it is stripped before the rest of `opts` apply. Resolves by the shared
 * `execFileResult` contract.
 */
export function runCli(args, env = {}, opts = {}) {
	const { entry = CLI_PATH, ...execOpts } = opts;
	return execFileResult(process.execPath, [entry, ...args], env, execOpts);
}

// --- credential-leak assertions ---------------------------------------------

// A value with every character JSON or URL encoding rewrites, so an echo in
// any encoding differs from the raw value and a plain `includes` would miss it.
export const AWKWARD = 'aw"KW\\rd/V4l+u3=Zq-77Xk';

/**
 * Asserts no haystack carries `value` in any form an error could encode it
 * in — raw, URI-encoded, JSON, `escape()`d, its first 8 characters, or any
 * 6+ character run of it.
 *
 * This exists to prove credential values never leak into error text, so the
 * list is the union of every variant the per-file copies used to check.
 */
export function assertNoValue(haystacks, value = AWKWARD) {
	const forms = [
		value,
		encodeURIComponent(value),
		JSON.stringify(value),
		escape(value),
		value.slice(0, 8),
	];
	for (let i = 0; i + 6 <= value.length; i++) forms.push(value.slice(i, i + 6));
	for (const h of haystacks) {
		for (const f of forms) {
			assert.ok(!h.includes(f), `leaked ${JSON.stringify(f)} in ${JSON.stringify(h)}`);
		}
	}
}

/** Everywhere an error can carry text, as strings. */
export function errorText(err) {
	return [String(err?.message), String(err?.stack), String(err?.cause ?? ""), JSON.stringify(err)];
}

// --- observing cross-run pacing ---------------------------------------------

// Spacing is asserted on recorded starts rather than on arrival gaps: a fresh
// Node process's first fetch() takes 100-200ms (more under load) to reach the
// server, so arrival gaps between a cold and a warm request can be shorter
// than the interval the gate correctly enforced. Any tolerance on arrival
// gaps would be a guess about that latency.
//
// Instead the server snapshots the state file as each request arrives. The
// gate writes `lastRequestAt` before sending, and the next request cannot
// record until the interval has passed, so the snapshot is exactly that
// request's recorded start (as long as it arrives within one interval of
// being sent). Spacing is then asserted on recorded starts with no tolerance,
// plus the causal check that each request arrived no earlier than its
// recorded start.

/**
 * The recorded start of the last gated request, or null if none yet. One
 * origin per test, so the pacing dir holds at most one state file (`.tmp`
 * files are in-flight writes, renamed atomically into place).
 */
export function recordedStart(stateDir) {
	const dir = path.join(stateDir, "pacing");
	let files;
	try {
		files = readdirSync(dir).filter((f) => f.endsWith(".json"));
	} catch {
		return null;
	}
	if (files.length !== 1) return null;
	try {
		return JSON.parse(readFileSync(path.join(dir, files[0]), "utf8")).lastRequestAt ?? null;
	} catch {
		return null;
	}
}

/**
 * Every consecutive pair of gated requests started at least `minGapMs` apart
 * (by recorded start, exact), and none reached the server before it was
 * recorded. See the section comment above for why not arrival gaps.
 */
export function assertSpaced(hits, minGapMs) {
	for (const h of hits) {
		assert.equal(typeof h.recorded, "number", `${h.path} arrived with no recorded start`);
		assert.ok(h.at >= h.recorded, `${h.path} arrived before its recorded start`);
	}
	for (let i = 1; i < hits.length; i++) {
		const gap = hits[i].recorded - hits[i - 1].recorded;
		assert.ok(
			gap >= minGapMs,
			`${hits[i - 1].path} -> ${hits[i].path} started only ${gap}ms apart ` +
				`(want >= ${minGapMs})` +
				(gap === 0 ? "; the earlier request arrived after the later one was recorded" : ""),
		);
	}
}

// --- loopback fixture servers -----------------------------------------------

/**
 * The listen/address/close trailer every bespoke fixture server needs:
 * an ephemeral loopback port, an `origin` for it, and a `close` that
 * destroys lingering keep-alive sockets first, so a held-open connection
 * cannot keep the server (and the test run) alive past close.
 */
export async function listen(server) {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		origin: `http://127.0.0.1:${server.address().port}`,
		close: () => {
			server.closeAllConnections?.();
			return new Promise((resolve) => server.close(resolve));
		},
	};
}

/**
 * Serves fixed bodies per path, logging when each path was hit and — given
 * `stateDir` — the recorded start of the request that hit it. A route value
 * is a string body (`text/plain` for `.txt` paths, `text/html` otherwise) or
 * a `(req, res)` handler. Anything unlisted is a 404. Each hit records the
 * pathname as `path` and the raw `req.url` as `url`, so callers choose
 * whether a query string belongs to the hit.
 */
export async function serve(routes, { stateDir } = {}) {
	const hits = [];
	const server = createServer((req, res) => {
		const url = new URL(req.url, "http://127.0.0.1");
		hits.push({
			path: url.pathname,
			url: req.url,
			at: Date.now(),
			recorded: stateDir ? recordedStart(stateDir) : null,
		});
		const route = routes[url.pathname];
		if (route === undefined) {
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("not found");
			return;
		}
		if (typeof route === "function") return route(req, res);
		const type = url.pathname.endsWith(".txt") ? "text/plain" : "text/html";
		res.writeHead(200, { "content-type": type });
		res.end(route);
	});
	const { origin, close } = await listen(server);
	return {
		origin,
		hits,
		count: (p) => hits.filter((h) => h.path === p).length,
		close,
	};
}

// An absence check has to wait: a request the browser let out could still be
// in flight when render() settles. Poll the server log for a bounded window
// and fail the moment `path` shows up.
export async function assertNeverRequested(s, path, windowMs = 400) {
	const saw = () => s.hits.filter((h) => h.path === path).map((h) => h.url).join(", ");
	const deadline = Date.now() + windowMs;
	while (Date.now() < deadline) {
		assert.equal(saw(), "", `server saw ${saw()}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.equal(saw(), "", `server saw ${saw()}`);
}

// --- a fake filesystem for the profile directory ----------------------------

/**
 * The filesystem seam `trawl login` and `trawl cookies import` create a
 * profile directory through, over a tree in which every ancestor of
 * `profileDir` exists except those named in `missing`. Nothing at or below
 * `profileDir` exists yet.
 *
 * Every call is recorded in order: `exists` holds each path checked, `mkdir`
 * each call as `[dir, options]` and `chmod` each as `[dir, mode]`. mkdir
 * answers the way a recursive `mkdirSync` does — the path it created, or
 * `undefined` when the directory was already there — because a command reads
 * that return value to chmod only what it created, and a double that ignored
 * it could not tell the two apart. Spread `deps` into the command's `deps`.
 */
export function fakeProfileFs(profileDir, { missing = [] } = {}) {
	const onDisk = new Set();
	for (let dir = path.dirname(profileDir); ; dir = path.dirname(dir)) {
		if (!missing.includes(dir)) onDisk.add(dir);
		if (path.dirname(dir) === dir) break;
	}
	const exists = [];
	const mkdir = [];
	const chmod = [];
	return {
		exists,
		mkdir,
		chmod,
		deps: {
			existsSync: (dir) => {
				exists.push(dir);
				return onDisk.has(dir);
			},
			mkdirSync: (dir, options) => {
				mkdir.push([dir, options]);
				if (onDisk.has(dir)) return undefined;
				onDisk.add(dir);
				return dir;
			},
			chmodSync: (dir, mode) => chmod.push([dir, mode]),
		},
	};
}
