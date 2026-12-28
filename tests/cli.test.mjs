import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import {
	defaultProfileDir,
	defaultWaitForUser,
	isMainModule,
	main,
	parseArgs,
	parseLoginArgs,
	parseViewport,
	runLogin,
} from "../src/cli.mjs";
import {
	assertSpaced,
	binLink,
	browserOpts as opts,
	CLI_PATH,
	fakeProfileFs,
	fixtureUrl as sharedFixtureUrl,
	runBin,
	runCli as runCliEntry,
	serve,
	tempDir,
} from "./helpers.mjs";

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

// Spawned CLIs inherit this, so cross-run pacing state (src/pacing.mjs) never
// lands in the real ~/.cache/trawl.
process.env.TRAWL_STATE_DIR = tempDir("trawl-state-");

test("collects a bare url as a positional", () => {
	assert.deepEqual(parseArgs(["https://example.com"])._, [
		"https://example.com",
	]);
});

test("expands short aliases", () => {
	const args = parseArgs(["https://example.com", "-f", "html", "-s", "#main"]);
	assert.equal(args["--format"], "html");
	assert.equal(args["--selector"], "#main");
});

test("accepts --flag=value", () => {
	assert.equal(parseArgs(["--format=links", "u"])["--format"], "links");
});

test("treats boolean flags as booleans", () => {
	assert.equal(parseArgs(["-S", "u"])["--show-status"], true);
});

test("treats --ignore-robots as a boolean", () => {
	assert.equal(parseArgs(["--ignore-robots", "u"])["--ignore-robots"], true);
	assert.equal(parseArgs(["u"])["--ignore-robots"], undefined);
});

test("treats --respect-robots as a boolean, independent of --ignore-robots", () => {
	assert.equal(parseArgs(["--respect-robots", "u"])["--respect-robots"], true);
	assert.equal(parseArgs(["u"])["--respect-robots"], undefined);
	const both = parseArgs(["--respect-robots", "--ignore-robots", "u"]);
	assert.equal(both["--respect-robots"], true);
	assert.equal(both["--ignore-robots"], true);
	assert.throws(() => parseArgs(["--respect-robots=1", "u"]), /Unknown option/);
});

test("keeps the url positional even after valued flags", () => {
	const args = parseArgs(["--timeout", "5000", "https://example.com"]);
	assert.deepEqual(args._, ["https://example.com"]);
	assert.equal(args["--timeout"], "5000");
});

test("rejects an unknown option", () => {
	assert.throws(() => parseArgs(["--nope", "u"]), /Unknown option: --nope/);
});

test("rejects a valued flag with no value", () => {
	assert.throws(
		() => parseArgs(["https://example.com", "--format"]),
		/--format requires a value/,
	);
});

test("takes a file path for --har", () => {
	const args = parseArgs(["https://example.com", "--har", "out.har"]);
	assert.equal(args["--har"], "out.har");
	assert.deepEqual(args._, ["https://example.com"]);
});

test("treats --har-omit-content as a boolean", () => {
	const args = parseArgs(["https://example.com", "--har-omit-content"]);
	assert.equal(args["--har-omit-content"], true);
	assert.deepEqual(args._, ["https://example.com"]);
});

test("does not mistake a negative-looking value for a flag", () => {
	assert.equal(parseArgs(["-A", "-weird-ua", "u"])["--user-agent"], "-weird-ua");
});

test("takes a path for --screenshot", () => {
	assert.equal(
		parseArgs(["u", "--screenshot", "out.png"])["--screenshot"],
		"out.png",
	);
});

test("treats --full-page as a boolean", () => {
	assert.equal(parseArgs(["u", "--full-page"])["--full-page"], true);
});

test("takes a WxH value for --viewport", () => {
	assert.equal(
		parseArgs(["u", "--viewport", "1280x800"])["--viewport"],
		"1280x800",
	);
});

test("parses a well-formed --viewport into width/height", () => {
	assert.deepEqual(parseViewport("1280x800"), { width: 1280, height: 800 });
});

for (const bad of ["1280", "1280x", "x800", "1280X800", "1280x800px", ""]) {
	test(`rejects malformed --viewport ${JSON.stringify(bad)}`, () => {
		assert.throws(
			() => parseViewport(bad),
			new Error(
				`--viewport expects <width>x<height>, e.g. 1280x800, got "${bad}"`,
			),
		);
	});
}

for (const bad of ["0x600", "1280x0", "0x0"]) {
	test(`rejects a non-positive --viewport dimension ${bad}`, () => {
		assert.throws(
			() => parseViewport(bad),
			new Error(
				`--viewport expects <width>x<height>, e.g. 1280x800, got "${bad}"`,
			),
		);
	});
}

test("treats --no-readability as a boolean flag", () => {
	const args = parseArgs(["u", "-f", "md", "--no-readability"]);
	assert.equal(args["--no-readability"], true);
	assert.deepEqual(args._, ["u"]);
});

test("treats --include-frames as a boolean flag", () => {
	// It takes no value: the URL after it is still the URL, not its operand.
	const args = parseArgs(["--include-frames", "u", "-f", "markdown"]);
	assert.equal(args["--include-frames"], true);
	assert.equal(args["--format"], "markdown");
	assert.deepEqual(args._, ["u"]);
});

test("takes a directory for --profile", () => {
	const args = parseArgs(["u", "--profile", "/tmp/my-profile"]);
	assert.equal(args["--profile"], "/tmp/my-profile");
	assert.deepEqual(args._, ["u"]);
});

test("treats --no-auth-check as a boolean flag", () => {
	const args = parseArgs(["u", "--no-auth-check"]);
	assert.equal(args["--no-auth-check"], true);
	assert.equal(parseArgs(["u"])["--no-auth-check"], undefined);
});

// --- `trawl login` (#22) ---
//
// The browser lifecycle is injected via `deps`, so these exercise the real
// argument-validation and orchestration logic without launching a (headed)
// Chromium — which this environment usually can't do anyway (no display, and
// the cached `chrome-headless-shell` binary can't run headed at all).

test("login requires a URL", async () => {
	await assert.rejects(
		() => runLogin([], { env: { TRAWL_PROFILE_DIR: "/tmp/whatever" } }),
		/trawl login requires a URL/,
	);
});

test("login rejects more than one positional", async () => {
	await assert.rejects(
		() => runLogin(["https://a.example", "https://b.example"], { env: {} }),
		/Expected one URL, got 2/,
	);
});

// #24: `trawl login` used to require --profile/TRAWL_PROFILE_DIR and throw
// otherwise, forcing the operator to invent a path before they understood
// what it was for. It now defaults to a fixed directory under homedir() —
// this is an intentional behavior change from the old "throws" contract.
test("login with no --profile/TRAWL_PROFILE_DIR defaults to defaultProfileDir()", async () => {
	const mkdirCalls = [];
	const stderrLines = [];
	const context = {
		newPage: async () => ({ goto: async () => {} }),
		closed: false,
		close: async function () {
			this.closed = true;
		},
	};
	const deps = {
		env: {},
		mkdirSync: (dir, options) => {
			mkdirCalls.push([dir, options]);
			return dir;
		},
		chmodSync: () => {},
		existsSync: () => false,
		launchPersistentContext: async (dir, launchOptions) => {
			mkdirCalls.push(["launch", dir, launchOptions]);
			return context;
		},
		waitForUser: async () => {},
		resolveHeadedExecutablePath: () => "/fake/chrome",
		recordProfileBrowser: () => {},
		stderr: (s) => stderrLines.push(s),
	};

	const code = await runLogin(["https://example.com"], deps);

	assert.equal(code, 0);
	// The mkdirSync call (not the launchPersistentContext call) proves which
	// directory was actually used — mirrors the TRAWL_PROFILE_DIR-fallback
	// assertion pattern below.
	// (A missing parent such as ~/.trawl is created first, so look for the
	// profile directory itself rather than the first call.)
	const mkdirCall = mkdirCalls.find((c) => c[0] === defaultProfileDir());
	assert.ok(mkdirCall, "expected mkdirSync to create the default profile dir");
	const stderrText = stderrLines.join("");
	assert.ok(
		stderrText.includes(`session to:\n  ${defaultProfileDir()}`),
		`expected stderr to mention ${defaultProfileDir()}, got: ${stderrText}`,
	);
	assert.match(stderrText, /no --profile\/TRAWL_PROFILE_DIR given/);
});

function fakeLoginDeps({ profileDir, exists = false } = {}) {
	// Without an explicit --profile, the profile is $TRAWL_PROFILE_DIR.
	const dir = profileDir ?? "/tmp/env-profile";
	const mkdirCalls = [];
	const chmodCalls = [];
	const resolverCalls = [];
	const resolverOpts = [];
	const recorded = [];
	const stdoutLines = [];
	const stderrLines = [];
	const page = { goto: async () => {} };
	const gotoCalls = [];
	page.goto = async (url) => gotoCalls.push(url);
	const context = {
		newPage: async () => page,
		closed: false,
		close: async function () {
			this.closed = true;
		},
	};
	return {
		deps: {
			env: profileDir ? {} : { TRAWL_PROFILE_DIR: "/tmp/env-profile" },
			stdout: (s) => stdoutLines.push(s),
			// Only the profile directory is missing; every ancestor of it exists.
			existsSync: (p) => exists || p !== dir,
			mkdirSync: (dir, options) => {
				mkdirCalls.push([dir, options]);
				return dir;
			},
			chmodSync: (dir, mode) => chmodCalls.push([dir, mode]),
			launchPersistentContext: async (dir, launchOptions) => {
				mkdirCalls.push(["launch", dir, launchOptions]);
				return context;
			},
			waitForUser: async () => {},
			resolveHeadedExecutablePath: (explicit, opts) => {
				resolverCalls.push(explicit);
				resolverOpts.push(opts);
				return explicit ?? "/fake/chrome";
			},
			recordProfileBrowser: (dir, exe) => recorded.push([dir, exe]),
			stderr: (s) => stderrLines.push(s),
		},
		recorded,
		resolverCalls,
		resolverOpts,
		mkdirCalls,
		chmodCalls,
		stdoutLines,
		stderrLines,
		gotoCalls,
		context,
	};
}

test("login navigates to the given origin and closes the context on completion", async () => {
	const { deps, gotoCalls, context, stderrLines } = fakeLoginDeps({
		profileDir: "/tmp/explicit-profile",
	});

	const code = await runLogin(
		["https://example.com", "--profile", "/tmp/explicit-profile"],
		deps,
	);

	assert.equal(code, 0);
	assert.deepEqual(gotoCalls, ["https://example.com"]);
	assert.equal(context.closed, true);
	assert.match(stderrLines.join(""), /A browser window has opened at https:\/\/example\.com/);
	assert.match(stderrLines.join(""), /Session saved to \/tmp\/explicit-profile/);
});

test("login falls back to TRAWL_PROFILE_DIR when --profile is not given", async () => {
	const { deps, mkdirCalls } = fakeLoginDeps();

	await runLogin(["https://example.com"], deps);

	// The mkdirSync call (not the launchPersistentContext call) proves which
	// directory was actually used.
	const mkdirCall = mkdirCalls.find((c) => c[0] !== "launch");
	assert.equal(mkdirCall[0], "/tmp/env-profile");
});

test("login tolerates the user already having closed the browser window", async () => {
	const { deps, context } = fakeLoginDeps({ profileDir: "/tmp/explicit-profile" });
	// Simulate the window already being gone by the time we try to close it.
	context.close = async () => {
		throw new Error("Target page, context or browser has been closed");
	};

	const code = await runLogin(
		["https://example.com", "--profile", "/tmp/explicit-profile"],
		deps,
	);
	assert.equal(code, 0);
});

test("main() dispatches `trawl login <origin>` to runLogin", async () => {
	// Not a real render: proves `main()` special-cases "login" the same way it
	// special-cases "mcp", by observing runLogin's own validation error rather
	// than trying to fetch a URL.
	await assert.rejects(
		() => main(["login"]),
		/trawl login requires a URL/,
	);
});

// Entry-point detection (#14).
//
// npm installs `bin` as a symlink and the shebang re-execs as `node <symlink>`,
// so process.argv[1] is the symlink, not this file. The guard used to match on
// the "cli.mjs" suffix, which is false for every global install — `trawl
// --help` printed nothing and exited 0. These tests run the CLI THROUGH A
// SYMLINK, which is the shape nothing else in the suite covers: every other
// test imports the module or spawns `node src/cli.mjs`, and both of those pass
// even with the bug present.

// `runCli` is the shared spawn helper (tests/helpers.mjs): `node <entry>` —
// still not the bin-symlink shape `runBin` covers. The adapter keeps this
// file's `(entry, args)` call shape and injects `entry` through the shared
// helper's `opts`.
const runCli = (entry, args = []) => runCliEntry(args, {}, { entry });

test("isMainModule() resolves a symlinked entry back to this module", () => {
	const { dir, link, cleanup } = binLink();
	try {
		// The exact comparison the shebang path makes for a global install.
		assert.equal(isMainModule(link, pathToFileURL(CLI_PATH).href), true);
		// An unrelated entry is still correctly "not main".
		assert.equal(isMainModule(dir, pathToFileURL(CLI_PATH).href), false);
		// A missing argv[1] must not throw.
		assert.equal(isMainModule(undefined, pathToFileURL(CLI_PATH).href), false);
	} finally {
		cleanup();
	}
});

test("runs when invoked through a bin symlink, not just by real path", async () => {
	const { link, cleanup } = binLink();
	try {
		const viaLink = await runCli(link, ["--help"]);
		// The bug was silence-with-exit-0, so assert on real output, not the code.
		assert.ok(
			viaLink.stdout.length > 0,
			"CLI produced no stdout when run through a symlink",
		);
		assert.match(viaLink.stdout, /curl for the JavaScript web/);

		// And it behaves identically to invoking the real path.
		const viaReal = await runCli(CLI_PATH, ["--help"]);
		assert.equal(viaLink.stdout, viaReal.stdout);
		assert.equal(viaLink.code, viaReal.code);
	} finally {
		cleanup();
	}
});

test("a symlinked CLI reports the same version as the real path", async () => {
	const { link, cleanup } = binLink();
	try {
		const { stdout, code } = await runCli(link, ["--version"]);
		assert.equal(code, 0);
		assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
	} finally {
		cleanup();
	}
});

test("through the bin: --version prints the package version and nothing else", async () => {
	// `runBin` executes the link itself — shebang and exec bit, as a PATH
	// lookup does — rather than `node <link>`. The version is the whole of
	// stdout, with nothing on stderr from the way package.json is read.
	const { link, cleanup } = binLink();
	try {
		const { code, stdout, stderr } = await runBin(link, ["--version"]);
		assert.equal(code, 0, stderr);
		assert.equal(stdout, `${PKG.version}\n`);
		assert.equal(stderr, "");
	} finally {
		cleanup();
	}
});

// --- auth-wall exit code, end-to-end through the real CLI process (#22) ---

const fixtureUrl = (html, name) => sharedFixtureUrl(html, name, "trawl-cli-fixture-");

test("exits 3 and reports a login wall for a tiny sign-in page", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html><title>Gated</title><body>Sign in</body>`,
		"wall.html",
	);
	const { code, stdout, stderr } = await runCli(CLI_PATH, [url]);
	assert.equal(code, 3);
	assert.equal(stdout, "");
	assert.match(stderr, /login wall/);
	assert.match(stderr, /"sign in"/);
});

test("--no-auth-check exits 0 for the same login-wall page", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html><title>Gated</title><body>Sign in</body>`,
		"wall2.html",
	);
	const { code, stdout } = await runCli(CLI_PATH, [url, "--no-auth-check"]);
	assert.equal(code, 0);
	assert.match(stdout, /Sign in/);
});

// --- cross-run pacing flags (#38) ---

test("takes a millisecond value for --min-interval", () => {
	assert.equal(parseArgs(["u", "--min-interval", "250"])["--min-interval"], "250");
	assert.equal(parseArgs(["u", "--min-interval=0"])["--min-interval"], "0");
});

test("treats --no-pacing as a boolean flag", () => {
	const args = parseArgs(["--no-pacing", "u"]);
	assert.equal(args["--no-pacing"], true);
	assert.deepEqual(args._, ["u"]);
});

test("--help documents the pacing flags and the state dir", async () => {
	const { stdout } = await runCli(CLI_PATH, ["--help"]);
	assert.match(stdout, /--min-interval <ms>/);
	assert.match(stdout, /--no-pacing/);
	assert.match(stdout, /TRAWL_STATE_DIR/);
});

test("treats --ignore-budget as a boolean flag", () => {
	const args = parseArgs(["https://example.com", "--ignore-budget"]);
	assert.equal(args["--ignore-budget"], true);
	assert.deepEqual(args._, ["https://example.com"]);
});

test("--help documents the budget flag, the values, and exit code 5", async () => {
	const { stdout } = await runCli(CLI_PATH, ["--help"]);
	assert.match(stdout, /--ignore-budget/);
	assert.match(stdout, /60 per rolling hour, 200 per rolling\s+day/);
	assert.match(stdout, /5 origin used up its page budget/);
});

// `serve` logs when each path was requested and, given `stateDir`, the
// recorded start of the request that hit it; `assertSpaced` checks consecutive
// gated requests started >= minGapMs apart. Both are shared
// (tests/helpers.mjs), along with `runBin` and `binLink` — see the section
// comment there for why spacing is asserted on recorded starts rather than on
// arrival gaps.

const NO_SUCH_CHROME = join(tmpdir(), "trawl-no-such-chrome");

test("rejects a bad --min-interval before making any request", async () => {
	const s = await serve({ "/robots.txt": "" });
	try {
		for (const bad of ["-1", "abc", "", "60001", "Infinity"]) {
			const { code, stderr } = await runCli(CLI_PATH, [`${s.origin}/`, "--min-interval", bad]);
			assert.equal(code, 1);
			assert.match(stderr, /--min-interval expects/);
		}
	} finally {
		await s.close();
	}
	assert.equal(s.hits.length, 0);
});

// --- load-control preflight (#193): --wait-until, --timeout, --settle ---
//
// A malformed value for any of these — an unknown condition, or a blank or
// non-numeric duration — is rejected by main() before render() is called, so
// it costs no budget slot, no robots.txt request and no browser. Each case
// is `[argv, stderr]`.

const BAD_OPTION_CASES = [
	[
		["--wait-until", "bogus"],
		/--wait-until expects one of: load, domcontentloaded, networkidle, commit, networkidle0, got "bogus"/,
	],
	[
		["--wait-until="],
		/--wait-until expects one of: load, domcontentloaded, networkidle, commit, networkidle0, got ""/,
	],
	[["--timeout", ""], /--timeout expects a non-negative number, got ""/],
	[["--timeout="], /--timeout expects a non-negative number, got ""/],
	[
		["--timeout", "   "],
		/--timeout expects a non-negative number, got "   "/,
	],
	[["--settle", ""], /--settle expects a non-negative number, got ""/],
	[["--settle="], /--settle expects a non-negative number, got ""/],
	[
		["--settle", "   "],
		/--settle expects a non-negative number, got "   "/,
	],
	[
		["--viewport", ""],
		/--viewport expects <width>x<height>, e\.g\. 1280x800, got ""/,
	],
	[
		["--viewport="],
		/--viewport expects <width>x<height>, e\.g\. 1280x800, got ""/,
	],
];

// main() with render() replaced: `calls` records each render() invocation.
async function runMainStubbed(argv, calls) {
	const out = [];
	const write = process.stdout.write;
	process.stdout.write = (s) => out.push(String(s));
	try {
		const code = await main(argv, {
			render: async (url, options) => {
				calls.push({ url, options });
				return { body: "ok", status: 200, url, screenshot: null, waitUntilFallback: null };
			},
		});
		return { code, stdout: out.join("") };
	} finally {
		process.stdout.write = write;
	}
}

test("a malformed --wait-until, --timeout, --settle or --viewport value rejects before render() is called", async () => {
	for (const [flagArgs, expected] of BAD_OPTION_CASES) {
		const calls = [];
		await assert.rejects(
			runMainStubbed(["https://example.com", ...flagArgs], calls),
			expected,
		);
		assert.deepEqual(calls, [], `render() was reached for ${flagArgs.join(" ")}`);
	}
});

test("a malformed load-control value exits 1 through the bin before any budget, network or browser work", async () => {
	const TRAWL_STATE_DIR = tempDir("trawl-state-");
	const { link, cleanup } = binLink();
	try {
		for (const [flagArgs, expected] of BAD_OPTION_CASES) {
			// Non-loopback on purpose: the budget governs that origin
			// (#164), and a render() that got past its option checks would
			// have reserved a slot — writing state — before fetching
			// robots.txt or resolving a browser. .test never resolves and
			// --executable-path points nowhere, so a regression would stop
			// at an unresolvable robots.txt, never a page or a browser.
			const { code, stdout, stderr } = await runBin(
				link,
				[
					"https://example.test/page",
					"--executable-path",
					NO_SUCH_CHROME,
					...flagArgs,
				],
				{ TRAWL_STATE_DIR },
			);
			assert.equal(code, 1, `${flagArgs.join(" ")}: ${stderr}`);
			assert.equal(stdout, "", `${flagArgs.join(" ")} wrote to stdout`);
			assert.match(stderr, expected);
		}
	} finally {
		cleanup();
	}
	assert.deepEqual(readdirSync(TRAWL_STATE_DIR), []);
});

test("--timeout 0 and --settle 0 pass 0 through, and every accepted --wait-until reaches render() as given", async () => {
	const calls = [];
	const { code } = await runMainStubbed(
		["https://example.com", "--timeout", "0", "--settle", "0"],
		calls,
	);
	assert.equal(code, 0);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].options.timeout, 0);
	assert.equal(calls[0].options.settle, 0);

	// `commit` and `networkidle0` are Playwright's, unadvertised: they keep
	// working (#193).
	for (const ev of [
		"load",
		"domcontentloaded",
		"networkidle",
		"commit",
		"networkidle0",
	]) {
		const calls = [];
		await runMainStubbed(["https://example.com", "--wait-until", ev], calls);
		assert.equal(calls.length, 1, ev);
		assert.equal(calls[0].options.waitUntil, ev);
	}

	// Ordinary values and omissions are unchanged.
	const plain = [];
	await runMainStubbed(
		["https://example.com", "--timeout", "5000", "--settle", "250", "--viewport", "800x600"],
		plain,
	);
	assert.equal(plain[0].options.timeout, 5000);
	assert.equal(plain[0].options.settle, 250);
	assert.deepEqual(plain[0].options.viewport, { width: 800, height: 600 });
	const omitted = [];
	await runMainStubbed(["https://example.com"], omitted);
	assert.equal(omitted[0].options.timeout, 30000);
	assert.equal(omitted[0].options.settle, 0);
	assert.equal(omitted[0].options.waitUntil, "networkidle");
	assert.equal(omitted[0].options.viewport, undefined);
});

test("two separate trawl processes are spaced by --min-interval (via the bin symlink)", async () => {
	const TRAWL_STATE_DIR = tempDir("trawl-state-");
	const s = await serve({ "/robots.txt": "User-agent: *\nAllow: /\n" }, { stateDir: TRAWL_STATE_DIR });
	const { link, cleanup } = binLink();
	try {
		for (let i = 0; i < 2; i++) {
			// Each run fetches robots.txt (paced), then fails at browser
			// resolution — so this needs no Chromium, and the robots.txt
			// requests' recorded starts are the cross-process evidence.
			const { code, stderr } = await runBin(
				link,
				[`${s.origin}/page`, "--min-interval", "1500", "--executable-path", NO_SUCH_CHROME],
				{ TRAWL_STATE_DIR },
			);
			assert.equal(code, 1);
			assert.match(stderr, /Chromium binary not found/);
		}
	} finally {
		cleanup();
		await s.close();
	}
	assert.equal(s.hits.length, 2);
	assertSpaced(s.hits, 1500);
	assert.equal(readdirSync(join(TRAWL_STATE_DIR, "pacing")).length, 1);
});

test("--no-pacing opts out: no cross-run wait and no pacing state written", async () => {
	const s = await serve({ "/robots.txt": "User-agent: *\nAllow: /\n" });
	const { link, cleanup } = binLink();
	const TRAWL_STATE_DIR = tempDir("trawl-state-");
	try {
		for (let i = 0; i < 2; i++) {
			await runBin(
				link,
				[`${s.origin}/page`, "--no-pacing", "--min-interval", "10000", "--executable-path", NO_SUCH_CHROME],
				{ TRAWL_STATE_DIR },
			);
		}
	} finally {
		cleanup();
		await s.close();
	}
	assert.equal(s.hits.length, 2);
	assert.ok(s.hits[1].at - s.hits[0].at < 10000, "--no-pacing still waited");
	// No pacing state — and no budget state either: this fixture origin is
	// loopback, which is budget-exempt by design (#164). The "no override
	// disables the budget" property is proven on a non-loopback origin in
	// tests/budget.test.mjs.
	assert.deepEqual(readdirSync(TRAWL_STATE_DIR), []);
});

test("two CLI renders space every robots.txt and page request", opts, async () => {
	const TRAWL_STATE_DIR = tempDir("trawl-state-");
	const s = await serve({
		"/robots.txt": "User-agent: *\nAllow: /\n",
		"/page.html": "<!doctype html><title>P</title><h1>Paced page</h1>",
	}, { stateDir: TRAWL_STATE_DIR });
	const { link, cleanup } = binLink();
	try {
		for (let i = 0; i < 2; i++) {
			const { code, stdout } = await runBin(
				link,
				[`${s.origin}/page.html`, "--min-interval", "1200"],
				{ TRAWL_STATE_DIR },
			);
			assert.equal(code, 0);
			assert.match(stdout, /Paced page/);
		}
	} finally {
		cleanup();
		await s.close();
	}
	const explicit = s.hits.filter((h) => h.path === "/robots.txt" || h.path === "/page.html");
	assert.deepEqual(
		explicit.map((h) => h.path),
		["/robots.txt", "/page.html", "/robots.txt", "/page.html"],
	);
	assertSpaced(explicit, 1200);
});

test("treats --har-redact as a boolean", () => {
	const args = parseArgs(["https://example.com", "--har-redact"]);
	assert.equal(args["--har-redact"], true);
	assert.deepEqual(args._, ["https://example.com"]);
});

// --- trawl login: headed browser + window-close detection (#95, #96) ---------

test("login hands --executable-path, else TRAWL_EXECUTABLE_PATH, to the headed resolver", async () => {
	const a = fakeLoginDeps({ profileDir: "/tmp/p" });
	await runLogin(["https://example.com", "--profile", "/tmp/p", "--executable-path", "/opt/chrome"], a.deps);
	assert.deepEqual(a.resolverCalls, ["/opt/chrome"]);

	const b = fakeLoginDeps({ profileDir: "/tmp/p" });
	b.deps.env = { TRAWL_EXECUTABLE_PATH: "/env/chrome" };
	await runLogin(["https://example.com", "--profile", "/tmp/p"], b.deps);
	assert.deepEqual(b.resolverCalls, ["/env/chrome"]);
	assert.deepEqual(a.resolverOpts, [{ fromEnv: false }], "explicit flag is not from env");
	assert.deepEqual(b.resolverOpts, [{ fromEnv: true }], "env path is flagged so errors can name it");
});

test("login reuses the context's initial blank tab instead of opening a second", async () => {
	const { deps, context, gotoCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
	const blank = { goto: async (url) => gotoCalls.push(`blank:${url}`) };
	context.pages = () => [blank];
	let opened = 0;
	context.newPage = async () => {
		opened++;
		return blank;
	};
	await runLogin(["https://example.com", "--profile", "/tmp/p"], deps);
	assert.equal(opened, 0);
	assert.deepEqual(gotoCalls, ["blank:https://example.com"]);
});

// A fake persistent context: an EventEmitter with live pages, like Playwright's.
function fakeContext(pageCount) {
	const context = new EventEmitter();
	const pages = [];
	const addPage = () => {
		const page = new EventEmitter();
		page.close = () => {
			pages.splice(pages.indexOf(page), 1);
			page.emit("close");
		};
		pages.push(page);
		return page;
	};
	for (let i = 0; i < pageCount; i++) addPage();
	context.pages = () => [...pages];
	context.openPage = () => {
		const page = addPage();
		context.emit("page", page);
		return page;
	};
	return context;
}

const fakeStdin = () => Object.assign(new EventEmitter(), { resume() {}, pause() {} });
const settled = (p) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 20))]);

test("waitForUser finishes when the last window/page closes (macOS keeps the app running)", async () => {
	const context = fakeContext(1);
	const done = defaultWaitForUser(context, fakeStdin());
	assert.equal(await settled(done), false);
	context.pages()[0].close();
	assert.equal(await settled(done), true);
});

test("waitForUser keeps waiting while any page is still open, including popups", async () => {
	const context = fakeContext(1);
	const done = defaultWaitForUser(context, fakeStdin());
	const popup = context.openPage(); // e.g. an OAuth sign-in popup
	context.pages()[0].close();
	assert.equal(await settled(done), false);
	popup.close();
	assert.equal(await settled(done), true);
});

test("waitForUser still finishes on browser exit or on Enter", async () => {
	const a = fakeContext(1);
	const exitDone = defaultWaitForUser(a, fakeStdin());
	a.emit("close");
	assert.equal(await settled(exitDone), true);

	const b = fakeContext(1);
	const stdin = fakeStdin();
	const enterDone = defaultWaitForUser(b, stdin);
	stdin.emit("data", "\n");
	assert.equal(await settled(enterDone), true);
});

test("login records the browser it used in the profile", async () => {
	const { deps, recorded } = fakeLoginDeps({ profileDir: "/tmp/p" });
	await runLogin(["https://example.com", "--profile", "/tmp/p", "--executable-path", "/opt/chrome"], deps);
	assert.deepEqual(recorded, [["/tmp/p", "/opt/chrome"]]);
});

test("login still succeeds when the browser cannot be recorded", async () => {
	const { deps, stderrLines } = fakeLoginDeps({ profileDir: "/tmp/p" });
	deps.recordProfileBrowser = () => {
		throw new Error("read-only");
	};
	const code = await runLogin(["https://example.com", "--profile", "/tmp/p"], deps);
	assert.equal(code, 0);
	assert.match(stderrLines.join(""), /could not record the login browser/);
});

test("login creates a new profile directory 0700, and sets the mode outright", async () => {
	const { deps, mkdirCalls, chmodCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
	await runLogin(["https://example.com", "--profile", "/tmp/p"], deps);
	const mkdirCall = mkdirCalls.find((c) => c[0] !== "launch");
	assert.deepEqual(mkdirCall, ["/tmp/p", { recursive: true, mode: 0o700 }]);
	assert.deepEqual(chmodCalls, [["/tmp/p", 0o700]]);
});

test("login leaves an existing profile directory's mode alone", async () => {
	const { deps, mkdirCalls, chmodCalls } = fakeLoginDeps({ profileDir: "/tmp/p", exists: true });
	assert.equal(await runLogin(["https://example.com", "--profile", "/tmp/p"], deps), 0);
	assert.deepEqual(
		mkdirCalls.map((c) => c[0]),
		["launch"],
	);
	assert.deepEqual(chmodCalls, []);
});

test("login warns once when the profile's browser marker will be ignored", async () => {
	const seen = [];
	for (const reason of ["/tmp/p", "/tmp/p/.trawl-browser", null]) {
		const { deps, stderrLines } = fakeLoginDeps({ profileDir: "/tmp/p" });
		deps.markerIgnoredReason = (dir) => {
			seen.push(dir);
			return reason;
		};
		const code = await runLogin(["https://example.com", "--profile", "/tmp/p"], deps);
		assert.equal(code, 0);
		const warnings = stderrLines.filter((l) => l.includes("warning"));
		if (reason === null) assert.equal(warnings.length, 0);
		else {
			assert.equal(warnings.length, 1);
			assert.ok(warnings[0].includes(reason));
			assert.match(warnings[0], reason === "/tmp/p" ? /chmod 700 \/tmp\/p\n/ : /chmod 600 \/tmp\/p\/\.trawl-browser\n/);
		}
	}
	assert.deepEqual(seen, ["/tmp/p", "/tmp/p", "/tmp/p"]);
});

test("login does not check the marker when recording failed", async () => {
	const { deps, stderrLines } = fakeLoginDeps({ profileDir: "/tmp/p" });
	deps.recordProfileBrowser = () => {
		throw new Error("disk full");
	};
	deps.markerIgnoredReason = () => {
		throw new Error("must not be called");
	};
	assert.equal(await runLogin(["https://example.com", "--profile", "/tmp/p"], deps), 0);
	assert.equal(stderrLines.filter((l) => l.includes("could not record")).length, 1);
});

// --- trawl login preflight (#199) ---

test("parseLoginArgs takes the url, --profile and --executable-path, and --help / -h", () => {
	assert.deepEqual(
		parseLoginArgs(["https://example.com", "--profile", "/p", "--executable-path=/opt/chrome"]),
		{ _: ["https://example.com"], "--profile": "/p", "--executable-path": "/opt/chrome" },
	);
	assert.deepEqual(parseLoginArgs(["--profile=p", "https://example.com"]), {
		_: ["https://example.com"],
		"--profile": "p",
	});
	assert.deepEqual(parseLoginArgs(["-h"]), { _: [], "--help": true });
	assert.deepEqual(parseLoginArgs(["--help"]), { _: [], "--help": true });
});

test("parseLoginArgs rejects unknown and fetch-only flags, and a valued flag with no value", () => {
	const rejected = [
		"--format",
		"-f",
		"--output",
		"-o",
		"--screenshot",
		"--click",
		"--scroll",
		"--har",
		"--wait-for",
		"--nope",
	];
	for (const bad of rejected) {
		assert.throws(
			() => parseLoginArgs([bad, "x"]),
			new Error(`Unknown option for trawl login: ${bad}`),
			bad,
		);
	}
	assert.throws(
		() => parseLoginArgs(["--format=json"]),
		new Error("Unknown option for trawl login: --format"),
	);
	assert.throws(() => parseLoginArgs(["--profile"]), new Error("--profile requires a value"));
	assert.throws(
		() => parseLoginArgs(["--executable-path"]),
		new Error("--executable-path requires a value"),
	);
});

test("login --help and -h print USAGE and exit 0 before any other check", async () => {
	for (const argv of [
		["--help"],
		["-h"],
		["https://example.com", "--help"],
		["-h", "https://example.com", "--profile", "/tmp/p"],
		["--profile=/tmp/p", "-h"],
	]) {
		const { deps, stdoutLines, mkdirCalls, resolverCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
		assert.equal(await runLogin(argv, deps), 0, argv.join(" "));
		assert.match(stdoutLines.join(""), /trawl — curl for the JavaScript web/, argv.join(" "));
		assert.match(stdoutLines.join(""), /trawl login <origin>/, argv.join(" "));
		assert.deepEqual(mkdirCalls, [], argv.join(" "));
		assert.deepEqual(resolverCalls, [], argv.join(" "));
	}
});

test("login rejects unknown and fetch-only flags before the browser or the profile is touched", async () => {
	const cases = [
		[
			["https://example.com", "--format", "json"],
			new Error("Unknown option for trawl login: --format"),
		],
		[
			["https://example.com", "--screenshot", "out.png"],
			new Error("Unknown option for trawl login: --screenshot"),
		],
		[
			["https://example.com", "--output=page.html"],
			new Error("Unknown option for trawl login: --output"),
		],
		[["https://example.com", "--nope"], new Error("Unknown option for trawl login: --nope")],
		[
			["https://example.com", "--cookies", "c.txt"],
			/^Error: Unknown option for trawl login: --cookies \(.+trawl cookies import.+\)$/,
		],
		[
			["https://example.com", "--domain", "example.com"],
			/^Error: Unknown option for trawl login: --domain/,
		],
		[["https://example.com", "--allow", "a"], /^Error: Unknown option for trawl login: --allow/],
		[
			["https://example.com", "--include-auth"],
			/^Error: Unknown option for trawl login: --include-auth/,
		],
	];
	for (const [argv, expected] of cases) {
		const { deps, mkdirCalls, resolverCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
		await assert.rejects(runLogin(argv, deps), expected, argv.join(" "));
		assert.deepEqual(mkdirCalls, [], argv.join(" "));
		assert.deepEqual(resolverCalls, [], argv.join(" "));
	}
});

test("login rejects a URL that is not http(s) before the browser or the profile is touched", async () => {
	for (const bad of [
		"not-a-url",
		"example.com",
		"//example.com",
		"file:///etc/passwd",
		"ftp://example.com",
		"javascript:alert(1)",
		"data:text/html,x",
		"https://[bad",
	]) {
		const { deps, mkdirCalls, resolverCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
		await assert.rejects(
			runLogin([bad, "--profile", "/tmp/p"], deps),
			new Error(
				`trawl login needs an http: or https: URL, e.g. trawl login https://example.com; got "${bad}"`,
			),
			bad,
		);
		assert.deepEqual(mkdirCalls, [], bad);
		assert.deepEqual(resolverCalls, [], bad);
	}
});

test("login resolves the browser before it creates the profile directory", async () => {
	for (const withProfile of [true, false]) {
		const order = [];
		const { deps, mkdirCalls } = fakeLoginDeps({ profileDir: "/tmp/p" });
		if (!withProfile) deps.env = {};
		deps.resolveHeadedExecutablePath = () => {
			order.push("resolve");
			throw new Error("no headed browser");
		};
		deps.mkdirSync = () => {
			order.push("mkdir");
		};
		await assert.rejects(
			runLogin(withProfile ? ["https://example.com", "--profile", "/tmp/p"] : ["https://example.com"], deps),
			/^Error: no headed browser$/,
		);
		assert.deepEqual(order, ["resolve"], withProfile ? "--profile" : "default profile");
		assert.deepEqual(mkdirCalls, []);
	}
});

test("login checks the URL, resolves the browser, creates the profile, navigates, then closes once", async () => {
	const order = [];
	const { deps, context } = fakeLoginDeps({ profileDir: "/tmp/p" });
	deps.resolveHeadedExecutablePath = () => {
		order.push("resolve");
		return "/fake/chrome";
	};
	deps.mkdirSync = (dir) => {
		order.push("mkdir");
		return dir;
	};
	deps.chmodSync = () => {
		order.push("chmod");
	};
	deps.launchPersistentContext = async () => {
		order.push("launch");
		return context;
	};
	deps.recordProfileBrowser = () => {
		order.push("record");
	};
	deps.waitForUser = async () => {
		order.push("waitForUser");
	};
	context.newPage = async () => ({
		goto: async () => {
			order.push("goto");
		},
	});
	context.close = async () => {
		order.push("close");
	};

	assert.equal(await runLogin(["https://example.com", "--profile", "/tmp/p"], deps), 0);
	assert.deepEqual(order, [
		"resolve",
		"mkdir",
		"chmod",
		"launch",
		"record",
		"goto",
		"waitForUser",
		"close",
	]);
});

test("a new profile directory is 0700 whatever the umask; an existing one keeps its mode", async () => {
	const dir = tempDir("trawl-login-profile-");
	const fresh = join(dir, "fresh");
	const existing = join(dir, "existing");
	const umask = process.umask(0o177);
	const quiet = {
		env: {},
		stdout: () => {},
		stderr: () => {},
		recordProfileBrowser: () => {},
		waitForUser: async () => {},
		resolveHeadedExecutablePath: () => "/fake/chrome",
		launchPersistentContext: async () => ({
			newPage: async () => ({ goto: async () => {} }),
			close: async () => {},
		}),
	};
	try {
		assert.equal(await runLogin(["https://example.com", "--profile", fresh], quiet), 0);
		assert.equal(statSync(fresh).mode & 0o777, 0o700);

		mkdirSync(existing, { mode: 0o755 });
		chmodSync(existing, 0o755);
		assert.equal(await runLogin(["https://example.com", "--profile", existing], quiet), 0);
		assert.equal(statSync(existing).mode & 0o777, 0o755);
	} finally {
		process.umask(umask);
		if (existsSync(fresh)) chmodSync(fresh, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("login preserves the existing parent's mode when a profile path doubles back", async () => {
	const parent = tempDir("trawl-login-parent-");
	// Keep the missing component and ".." intact until the filesystem sees them.
	const profile = `${parent}/unused/../profile`;
	const { deps } = fakeLoginDeps({ profileDir: profile });
	try {
		chmodSync(parent, 0o750);
		const code = await runLogin(["https://example.com", "--profile", profile], {
			...deps,
			existsSync,
			mkdirSync,
			chmodSync,
		});
		assert.equal(code, 0);
		assert.equal(statSync(parent).mode & 0o777, 0o750);
		assert.equal(statSync(profile).mode & 0o777, 0o700);
	} finally {
		rmSync(parent, { recursive: true, force: true });
	}
});

test("a new profile under a missing parent is created, each new level 0700, under a restrictive umask", async () => {
	const dir = tempDir("trawl-login-parent-");
	const parent = join(dir, ".trawl");
	const profile = join(parent, "profile");
	const umask = process.umask(0o177);
	try {
		const code = await runLogin(["https://example.com", "--profile", profile], {
			env: {},
			stdout: () => {},
			stderr: () => {},
			recordProfileBrowser: () => {},
			waitForUser: async () => {},
			resolveHeadedExecutablePath: () => "/fake/chrome",
			launchPersistentContext: async () => ({
				newPage: async () => ({ goto: async () => {} }),
				close: async () => {},
			}),
		});
		assert.equal(code, 0);
		assert.equal(statSync(parent).mode & 0o777, 0o700);
		assert.equal(statSync(profile).mode & 0o777, 0o700);
	} finally {
		process.umask(umask);
		for (const p of [profile, parent]) if (existsSync(p)) chmodSync(p, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

// #204: one helper creates the profile directory for `trawl login` and for
// `trawl cookies import` (tests/cookies-import.test.mjs). It consults the
// injected existsSync at every level, the leaf and each ancestor, creates
// what is missing top-down, and chmods 0700 only what it created.

test("login checks each ancestor through deps.existsSync, and creates the missing ones top-down, each 0700", async () => {
	const profile = "/tmp/here/gone/deeper/profile";
	const fs = fakeProfileFs(profile, { missing: ["/tmp/here/gone", "/tmp/here/gone/deeper"] });
	const { deps } = fakeLoginDeps({ profileDir: profile });
	Object.assign(deps, fs.deps);

	assert.equal(await runLogin(["https://example.com", "--profile", profile], deps), 0);

	// The profile directory, then each ancestor up to the first that exists.
	assert.deepEqual(fs.exists, [profile, "/tmp/here/gone/deeper", "/tmp/here/gone", "/tmp/here"]);
	const created = ["/tmp/here/gone", "/tmp/here/gone/deeper", profile];
	assert.deepEqual(
		fs.mkdir,
		created.map((dir) => [dir, { recursive: true, mode: 0o700 }]),
	);
	assert.deepEqual(fs.chmod, created.map((dir) => [dir, 0o700]));
});

test("login chmods nothing that mkdir did not create", async () => {
	const profile = "/tmp/here/profile";
	const fs = fakeProfileFs(profile);
	const { deps } = fakeLoginDeps({ profileDir: profile });
	// The directory appears between the exists check and mkdir, as another
	// trawl starting at the same moment would make it: mkdir creates nothing.
	Object.assign(deps, fs.deps, {
		mkdirSync: (dir, options) => {
			fs.mkdir.push([dir, options]);
			return undefined;
		},
	});

	assert.equal(await runLogin(["https://example.com", "--profile", profile], deps), 0);
	assert.deepEqual(fs.mkdir, [[profile, { recursive: true, mode: 0o700 }]]);
	assert.deepEqual(fs.chmod, []);
});

test("under a restrictive umask, login makes only the levels it creates 0700; an existing parent keeps its mode", async () => {
	const dir = tempDir("trawl-login-tree-");
	const base = join(dir, "base");
	const profile = join(base, "one", "two", "profile");
	const made = [join(base, "one"), join(base, "one", "two"), profile];
	const { deps } = fakeLoginDeps({ profileDir: profile });
	const umask = process.umask(0o177);
	try {
		mkdirSync(base, { mode: 0o750 });
		chmodSync(base, 0o750);
		const code = await runLogin(["https://example.com", "--profile", profile], {
			...deps,
			existsSync,
			mkdirSync,
			chmodSync,
		});
		assert.equal(code, 0);
		assert.equal(statSync(base).mode & 0o777, 0o750);
		for (const p of made) assert.equal(statSync(p).mode & 0o777, 0o700, p);
	} finally {
		process.umask(umask);
		for (const p of made) if (existsSync(p)) chmodSync(p, 0o700);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("login closes the browser context exactly once when anything after launch fails", async () => {
	const failure = new Error("Target page, context or browser has been closed");
	const cases = [
		[
			"pages()",
			(context) => {
				context.pages = () => {
					throw failure;
				};
			},
		],
		[
			"newPage()",
			(context) => {
				context.newPage = async () => {
					throw failure;
				};
			},
		],
		[
			"page.goto()",
			(context) => {
				context.newPage = async () => ({
					goto: async () => {
						throw failure;
					},
				});
			},
		],
		[
			"waitForUser()",
			(context, deps) => {
				deps.waitForUser = async () => {
					throw failure;
				};
			},
		],
	];
	for (const [where, breakIt] of cases) {
		let closed = 0;
		const { deps, context, stderrLines } = fakeLoginDeps({ profileDir: "/tmp/p" });
		breakIt(context, deps);
		context.close = async () => {
			closed++;
		};
		await assert.rejects(
			runLogin(["https://example.com", "--profile", "/tmp/p"], deps),
			(err) => err === failure,
			where,
		);
		assert.equal(closed, 1, where);
		assert.doesNotMatch(stderrLines.join(""), /Session saved/, where);
	}
});

test("login awaits context.close() before rejecting with the navigation error", async () => {
	const events = [];
	const { deps, context } = fakeLoginDeps({ profileDir: "/tmp/p" });
	context.newPage = async () => ({
		goto: async () => {
			events.push("goto");
			throw new Error(
				"page.goto: net::ERR_CONNECTION_REFUSED at https://example.test/",
			);
		},
	});
	context.close = async () => {
		events.push("close:start");
		await new Promise((resolve) => setTimeout(resolve, 30));
		events.push("close:done");
	};

	await assert.rejects(
		runLogin(["https://example.com", "--profile", "/tmp/p"], deps),
		/page\.goto: net::ERR_CONNECTION_REFUSED/,
	);
	assert.deepEqual(events, ["goto", "close:start", "close:done"]);
});

test("login rejects with the original error even when closing the context fails", async () => {
	const navError = new Error(
		"page.goto: net::ERR_NAME_NOT_RESOLVED at https://example.test/",
	);
	for (const close of [
		async () => {
			throw new Error("Target page, context or browser has been closed");
		},
		() => {
			throw new TypeError("close is not a function");
		},
	]) {
		const { deps, context } = fakeLoginDeps({ profileDir: "/tmp/p" });
		context.newPage = async () => ({
			goto: async () => {
				throw navError;
			},
		});
		context.close = close;
		await assert.rejects(
			runLogin(["https://example.com", "--profile", "/tmp/p"], deps),
			(err) => err === navError,
		);
	}
});

test("through the bin: login --help prints USAGE, exits 0 and creates no profile", async () => {
	const dir = tempDir("trawl-login-help-");
	const profile = join(dir, "profile");
	const { link, cleanup } = binLink();
	const env = { TRAWL_PROFILE_DIR: profile, TRAWL_EXECUTABLE_PATH: NO_SUCH_CHROME };
	try {
		const plain = await runBin(link, ["--help"], env);
		assert.equal(plain.code, 0, plain.stderr);
		for (const args of [
			["login", "--help"],
			["login", "-h"],
			["login", "https://example.com", "--help"],
			["login", "--profile", profile, "-h"],
		]) {
			const { code, stdout, stderr } = await runBin(link, args, env);
			assert.equal(code, 0, `${args.join(" ")}: ${stderr}`);
			assert.equal(stdout, plain.stdout, args.join(" "));
			assert.equal(stderr, "", args.join(" "));
		}
		assert.equal(existsSync(profile), false);
	} finally {
		cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("through the bin: a login refused up front, for URL, flag or browser, leaves no profile", async () => {
	const dir = tempDir("trawl-login-preflight-");
	const profile = join(dir, "profile");
	const { link, cleanup } = binLink();
	const env = { TRAWL_PROFILE_DIR: profile, TRAWL_EXECUTABLE_PATH: NO_SUCH_CHROME };
	const runs = [
		[
			["login", "not-a-url"],
			/trawl: trawl login needs an http: or https: URL, e\.g\. trawl login https:\/\/example\.com; got "not-a-url"\n$/,
		],
		[
			["login", "https://example.com", "--format", "json"],
			/trawl: Unknown option for trawl login: --format\n$/,
		],
		[
			["login", "https://example.com", "--screenshot", "out.png"],
			/trawl: Unknown option for trawl login: --screenshot\n$/,
		],
		[
			["login", "https://example.com", "--cookies", "c.txt"],
			/trawl: Unknown option for trawl login: --cookies \(.+trawl cookies import.+\)\n$/,
		],
		[["login", "https://example.com"], /trawl: Chromium binary not found at: /],
	];
	try {
		for (const [args, expected] of runs) {
			const { code, stdout, stderr } = await runBin(link, args, env);
			assert.equal(code, 1, `${args.join(" ")}: ${stderr}`);
			assert.equal(stdout, "", `${args.join(" ")} wrote to stdout`);
			assert.match(stderr, expected, args.join(" "));
		}
		assert.equal(existsSync(profile), false);
	} finally {
		cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});
