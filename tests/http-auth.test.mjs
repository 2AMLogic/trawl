// HTTP Basic authentication for one fetch (#245): `--http-auth-file` on the
// CLI, `httpAuth` on the library and `http_auth` on the MCP tools (the MCP
// mapping and handlers are tested in tests/mcp.test.mjs). The pure helpers,
// the robots.txt request and the CLI plumbing run without Chromium; the
// render() and bin tests need one and skip without it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { main, parseArgs, parseLoginArgs } from "../src/cli.mjs";
import { basicAuthorization, normalizeHttpAuth, parseHttpAuthText } from "../src/httpauth.mjs";
import { AuthRejectedError, AuthWallError, render } from "../src/render.mjs";
import { checkRobotsAllowed, offersBasicAuth, robotsDenialMessage } from "../src/robots.mjs";
import {
	AWKWARD,
	assertNoValue,
	binLink,
	browserOpts as opts,
	errorText,
	listen,
	tempDir as sharedTempDir,
	writeSource,
} from "./helpers.mjs";

process.env.TRAWL_STATE_DIR = sharedTempDir("trawl-state-");

// The synthetic credential. The password is AWKWARD, so `assertNoValue` can
// look for every encoding of it; `TOKEN` is the Authorization value both
// requests carry, which must stay out of everything trawl generates too.
const USER = "alice";
const PASSWORD = AWKWARD;
const ENCODED = Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64");
const TOKEN = `Basic ${ENCODED}`;
const httpAuth = { username: USER, password: PASSWORD };

// Neither the password, in any encoding, nor the Authorization value is in
// any of the haystacks. The token is checked whole and by its encoded part:
// `assertNoValue` would otherwise look for the run "Basic " of its prefix,
// which every message about HTTP Basic auth legitimately contains.
const noCredential = (...haystacks) => {
	for (const h of haystacks) assert.ok(!h.includes(TOKEN), `the Authorization value is in ${JSON.stringify(h.slice(0, 80))}`);
	assertNoValue(haystacks, PASSWORD);
	assertNoValue(haystacks, ENCODED);
};

// A page that answers 401 with no sign-in form: the case the auth-wall
// check cannot see.
const DENIED = "<!doctype html><title>401</title><body><h1>Unauthorized</h1></body>";
const DENIED_FORM =
	'<!doctype html><title>Sign in</title><body><form><input type="password"></form></body>';
const PAGE =
	'<!doctype html><title>Gated</title><body><h1>Behind Basic auth</h1><a href="/next">Next</a></body>';

// A loopback server behind HTTP Basic auth. A request carrying `token`
// (TOKEN unless overridden) is served; any other gets a 401 challenge whose
// body is `denied`. Every request is logged with the Authorization header it
// carried. `/robots.txt` is `robots` and may challenge differently
// (`robotsChallenge`, or want a credential of its own via `robotsToken`);
// `/page` is PAGE; `/pixel.png` a tiny image; `extra` adds routes ahead of
// the auth check, each as `(req, res, { challenge })`, where `challenge(body)`
// answers the 401 a request without the credential gets.
async function authServer({
	denied = DENIED,
	robots = "User-agent: *\nDisallow:\n",
	robotsChallenge = 'Basic realm="trawl test"',
	robotsToken = TOKEN,
	extra = {},
} = {}) {
	const hits = [];
	const server = createServer((req, res) => {
		const { pathname } = new URL(req.url, "http://127.0.0.1");
		const authorization = req.headers.authorization ?? null;
		hits.push({ path: pathname, authorization });
		const challenge = (wwwAuthenticate, body) => {
			res.writeHead(401, {
				...(wwwAuthenticate && { "www-authenticate": wwwAuthenticate }),
				"content-type": "text/html",
			});
			res.end(body);
		};
		if (extra[pathname]) {
			return extra[pathname](req, res, {
				challenge: (body = denied) => challenge('Basic realm="trawl test"', body),
			});
		}
		if (pathname === "/robots.txt") {
			if (authorization !== robotsToken) return challenge(robotsChallenge, denied);
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(robots);
			return;
		}
		if (authorization !== TOKEN) return challenge('Basic realm="trawl test"', denied);
		if (pathname === "/page") {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(PAGE);
			return;
		}
		if (pathname === "/pixel.png") {
			res.writeHead(200, { "content-type": "image/png" });
			res.end(Buffer.from("89504e470d0a1a0a", "hex"));
			return;
		}
		res.writeHead(404, { "content-type": "text/plain" });
		res.end("not found");
	});
	const { origin, close } = await listen(server);
	return {
		origin,
		hits,
		close,
		// `[path, authorization]` per request, for exact sequences.
		log: () => hits.map((h) => [h.path, h.authorization]),
	};
}

// A Chromium path that cannot exist: render() rejects at browser resolution,
// after the robots check and before any page request.
const NO_BROWSER = { executablePath: path.join(tmpdir(), "trawl-no-such-chrome") };

// Every byte of every regular file under `dir`, searched recursively.
function allBytes(dir) {
	const parts = [];
	const walk = (d) => {
		for (const name of readdirSync(d)) {
			const p = path.join(d, name);
			const st = lstatSync(p);
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) parts.push(readFileSync(p));
		}
	};
	walk(dir);
	return Buffer.concat(parts);
}

// Neither the password nor its token is anywhere under `dir`, in any file
// (a browser profile is mostly binary, so bytes are searched, not text).
const noCredentialUnder = (dir) => {
	const bytes = allBytes(dir);
	for (const value of [PASSWORD, ENCODED]) {
		assert.equal(
			bytes.includes(Buffer.from(value, "utf8")),
			false,
			`the credential is in a file under ${dir}`,
		);
	}
};

// --- the credential itself --------------------------------------------------

test("normalizeHttpAuth returns a fresh { username, password } and drops every other key", () => {
	const given = { ...httpAuth, origin: "https://other.test" };
	const out = normalizeHttpAuth(given, "httpAuth");
	assert.deepEqual(out, httpAuth);
	assert.deepEqual(Object.keys(out), ["username", "password"]);
	assert.equal(given.origin, "https://other.test", "the caller's object is not touched");
	// An empty password, or an empty username with a password, is a pair.
	assert.deepEqual(normalizeHttpAuth({ username: "u", password: "" }), { username: "u", password: "" });
	assert.deepEqual(normalizeHttpAuth({ username: "", password: "p" }), { username: "", password: "p" });
	// Non-ASCII goes through as given; the header encodes it as UTF-8.
	assert.equal(
		basicAuthorization({ username: "álïce", password: "pässwörd" }),
		`Basic ${Buffer.from("álïce:pässwörd", "utf8").toString("base64")}`,
	);
});

test("normalizeHttpAuth rejects a malformed pair, naming the option and part but never the content", () => {
	const bad = [
		[undefined, "x", /^x expects \{ username, password \}$/],
		[null, "x", /^x expects \{ username, password \}$/],
		["alice:pw", "x", /^x expects \{ username, password \}$/],
		[["alice", "pw"], "x", /^x expects \{ username, password \}$/],
		[{ username: USER }, "x", /^x: password must be a string$/],
		[{ username: 42, password: PASSWORD }, "x", /^x: username must be a string$/],
		[{ username: USER, password: `${PASSWORD}\n` }, "x", /^x: password contains a control character$/],
		[{ username: `${USER}\u0000`, password: "" }, "x", /^x: username contains a control character$/],
		[{ username: " ", password: "\t" }, "x", /^x: password contains a control character$/],
		[{ username: "", password: "" }, "x", /^x needs a username or a password$/],
		[{ username: `${USER}:admin`, password: PASSWORD }, "x", /^x: username must not contain ":"/],
	];
	for (const [value, label, expected] of bad) {
		assert.throws(() => normalizeHttpAuth(value, label), (err) => {
			assert.match(err.message, expected);
			noCredential(...errorText(err));
			return true;
		}, `value ${JSON.stringify(value)}`);
	}
	// The library's own label is httpAuth; the MCP server's is the argument.
	assert.throws(() => normalizeHttpAuth("x"), /^Error: httpAuth expects \{ username, password \}$/);
	assert.throws(() => normalizeHttpAuth({ username: "", password: "" }, '"http_auth"'), /^Error: "http_auth" needs a username or a password$/);
});

test("parseHttpAuthText reads the first line as username:password, splitting at the first colon", () => {
	assert.deepEqual(parseHttpAuthText(`${USER}:${PASSWORD}\n`), httpAuth);
	assert.deepEqual(parseHttpAuthText(`${USER}:${PASSWORD}`), httpAuth);
	// CRLF, trailing lines, a BOM and surrounding whitespace.
	assert.deepEqual(parseHttpAuthText(`\uFEFF  ${USER}:${PASSWORD}  \r\nsecond line\n`), httpAuth);
	// A password may hold colons; no colon means an empty password.
	assert.deepEqual(parseHttpAuthText("u:p:a:ss"), { username: "u", password: "p:a:ss" });
	assert.deepEqual(parseHttpAuthText(`${USER}\n`), { username: USER, password: "" });
});

test("parseHttpAuthText rejects what is not a credential, without quoting it", () => {
	for (const text of ["", "\n\n", "  \r\n", null, undefined]) {
		assert.throws(() => parseHttpAuthText(text), (err) => {
			assert.equal(
				err.message,
				'--http-auth-file: no credentials (expected "username:password" on the first line)',
			);
			return true;
		}, JSON.stringify(text));
	}
	// A wrong file: a binary or UTF-16 file shows up as control characters.
	for (const text of [`${USER}:${PASSWORD}\u0000`, `a\u0000l\u0000i\u0000c\u0000e\u0000:\u0000pw`]) {
		assert.throws(() => parseHttpAuthText(text), /contains a control character/, JSON.stringify(text));
	}
	assert.throws(() => parseHttpAuthText("a\u0000:pw"), /--http-auth-file: username contains a control character$/);
	// A line with only a colon is a pair of two empty parts.
	assert.throws(() => parseHttpAuthText(":\n"), /^Error: --http-auth-file needs a username or a password$/);
	// The message never carries what was read.
	for (const text of ["", ":", "alice:s3cr3t-pw\u001b[0m"]) {
		assert.throws(() => parseHttpAuthText(text), (err) => {
			noCredential(...errorText(err));
			assert.ok(!err.message.includes("s3cr3t"), err.message);
			return true;
		});
	}
});

test("AuthRejectedError carries the url, the origin and 401, and no credential", () => {
	const err = new AuthRejectedError({ url: "https://x.test/a", origin: "https://x.test" });
	assert.ok(err instanceof Error);
	assert.equal(err.name, "AuthRejectedError");
	assert.equal(err.url, "https://x.test/a");
	assert.equal(err.origin, "https://x.test");
	assert.equal(err.status, 401);
	assert.match(err.message, /rejected the HTTP Basic credentials \(HTTP 401 from https:\/\/x\.test\)/);
});

// --- the robots.txt request -------------------------------------------------

test("offersBasicAuth: a challenge listing the Basic scheme, and only that", () => {
	for (const value of [
		'Basic realm="x"',
		"basic",
		'BASIC realm="x", charset=UTF-8',
		'Negotiate, Basic realm="x"',
		'Digest realm="x", Basic',
		'Basic realm="a, b"',
		'Digest realm="a, b", Basic realm="c"',
	]) {
		assert.equal(offersBasicAuth(value), true, value);
	}
	for (const value of [
		undefined,
		null,
		401,
		"",
		"Negotiate",
		'Digest realm="Basic"',
		'Digest realm="Negotiate, Basic"',
		'Bearer realm="Basic realm="x""',
		'BasicAuth realm="x"',
	]) {
		assert.equal(offersBasicAuth(value), false, String(value));
	}
});

test("robots.txt: a Basic challenge from the page's origin is answered once, and its rules apply", async () => {
	const s = await authServer({ robots: "User-agent: *\nDisallow:\nCrawl-delay: 7\n" });
	try {
		const v = await checkRobotsAllowed(`${s.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
		assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: 7 });
		assert.deepEqual(s.log(), [
			["/robots.txt", null],
			["/robots.txt", TOKEN],
		]);
		assert.ok(!JSON.stringify(v).includes(TOKEN));
	} finally {
		await s.close();
	}
});

test("robots.txt: without a challenge, or without a credential to answer it, one request and no header", async () => {
	// A public robots.txt is not answered with anything: no second request.
	const open = await authServer({
		extra: {
			"/robots.txt": (_req, res) => {
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("User-agent: *\nDisallow:\n");
			},
		},
	});
	// The same challenge, but no credential supplied.
	const closed = await authServer();
	try {
		const v = await checkRobotsAllowed(`${open.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
		assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: null });
		assert.deepEqual(open.log(), [["/robots.txt", null]]);

		const plain = await checkRobotsAllowed(`${closed.origin}/page`, { userAgent: "trawl/test" });
		assert.deepEqual(plain, { allowed: true, rule: null, crawlDelay: null });
		assert.deepEqual(closed.log(), [["/robots.txt", null]]);
		assert.ok(!JSON.stringify(plain).includes(TOKEN));
	} finally {
		await open.close();
		await closed.close();
	}
});

test("robots.txt: a 401 that does not offer Basic is not answered", async () => {
	// `null` omits the header altogether (a default only fills `undefined`).
	for (const robotsChallenge of [null, "Negotiate", 'Bearer realm="x"', 'Digest realm="x", qop="auth"']) {
		const s = await authServer({ robotsChallenge });
		try {
			const v = await checkRobotsAllowed(`${s.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
			assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: null }, String(robotsChallenge));
			assert.deepEqual(s.log(), [["/robots.txt", null]], String(robotsChallenge));
		} finally {
			await s.close();
		}
	}
});

test("robots.txt: a rejected credential is a 4xx, so allowed, after exactly one retry", async () => {
	const other = `Basic ${Buffer.from(`${USER}:not-the-password`).toString("base64")}`;
	const s = await authServer({ robotsToken: other, robots: "User-agent: *\nDisallow: /\n" });
	try {
		const v = await checkRobotsAllowed(`${s.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
		// The disallowing body was never served: the verdict is the plain 401's.
		assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: null });
		assert.deepEqual(s.log(), [
			["/robots.txt", null],
			["/robots.txt", TOKEN],
		]);
	} finally {
		await s.close();
	}
});

test("robots.txt: a challenge reached through a cross-origin redirect is not answered", async () => {
	const b = await authServer();
	const a = await authServer({
		extra: {
			"/robots.txt": (_req, res) => {
				res.writeHead(302, { location: `${b.origin}/robots.txt` });
				res.end();
			},
		},
	});
	try {
		const v = await checkRobotsAllowed(`${a.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
		assert.deepEqual(v, { allowed: true, rule: null, crawlDelay: null });
		assert.deepEqual(a.log(), [["/robots.txt", null]]);
		assert.deepEqual(b.log(), [["/robots.txt", null]]);
	} finally {
		await a.close();
		await b.close();
	}
});

test("robots.txt: a challenge after a same-origin redirect is answered there", async () => {
	const s = await authServer({
		extra: {
			"/robots.txt": (_req, res) => {
				res.writeHead(302, { location: "/real-robots.txt" });
				res.end();
			},
			"/real-robots.txt": (req, res) => {
				if (req.headers.authorization !== TOKEN) {
					res.writeHead(401, { "www-authenticate": 'Basic realm="trawl test"' });
					res.end(DENIED);
					return;
				}
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("User-agent: *\nDisallow: /page\n");
			},
		},
	});
	try {
		const v = await checkRobotsAllowed(`${s.origin}/page`, { userAgent: "trawl/test", authorization: TOKEN });
		assert.deepEqual(v, { allowed: false, rule: "Disallow: /page", crawlDelay: null });
		// Node's fetch follows the redirect inside the first request; the
		// challenge at the end of it is answered where it was issued.
		assert.deepEqual(s.log(), [
			["/robots.txt", null],
			["/real-robots.txt", null],
			["/real-robots.txt", TOKEN],
		]);
	} finally {
		await s.close();
	}
});

test("robots.txt: with a credential sent, a failure is an allowlisted code or fixed text, never the error's own", async () => {
	const quoting = `Headers.append: "${TOKEN}" is an invalid header value.`;
	const errors = [
		new TypeError(quoting),
		new TypeError("fetch failed", { cause: new Error(quoting) }),
		Object.assign(new TypeError("fetch failed"), { code: "ECONNREFUSED", header: TOKEN }),
		TOKEN,
	];
	for (const err of errors) {
		const fetch = async (_url, init) => {
			if (init.headers.Authorization) throw err;
			return { ok: false, status: 401, headers: new Headers({ "www-authenticate": 'Basic realm="x"' }), text: async () => "" };
		};
		const v = await checkRobotsAllowed("https://example.com/", { userAgent: "trawl/test", authorization: TOKEN, fetch });
		assert.equal(v.allowed, false);
		assert.equal(v.failure.kind, "network-error");
		assert.ok(["request failed", "ECONNREFUSED"].includes(v.failure.detail), v.failure.detail);
		// The verdict and the message, not the error: that quotes the token
		// by construction, and is exactly what must not be repeated.
		noCredential(JSON.stringify(v), robotsDenialMessage(v));
	}
});

test("render() forwards the credential to robots.txt, and a strict read then sees the real rules", async () => {
	const s = await authServer({ robots: "User-agent: *\nDisallow: /\n" });
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, httpAuth, respectRobots: true }),
			/robots\.txt disallows this path \(Disallow: \/\)\. Refused because strict robots mode is on/,
		);
		assert.deepEqual(s.log(), [
			["/robots.txt", null],
			["/robots.txt", TOKEN],
		]);
		// Without the credential the same robots.txt is a 401, a 4xx: no
		// restrictions, so the strict read goes on to the (missing) browser.
		s.hits.length = 0;
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true }),
			/Chromium binary not found/,
		);
		assert.deepEqual(s.log(), [["/robots.txt", null]]);
	} finally {
		await s.close();
	}
});

// --- render(): validation before any request -------------------------------

test("render() rejects a malformed httpAuth, and a non-http(s) URL with one, before any request", async () => {
	const s = await authServer();
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, httpAuth: `${USER}:${PASSWORD}` }),
			/^Error: httpAuth expects \{ username, password \}$/,
		);
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, httpAuth: { username: "", password: "" } }),
			/^Error: httpAuth needs a username or a password$/,
		);
		await assert.rejects(
			() => render("file:///tmp/trawl-http-auth-no-such-file.html", { ...NO_BROWSER, httpAuth }),
			/^Error: httpAuth needs an http\(s\) URL: the credential is bound to the URL's origin$/,
		);
		assert.deepEqual(s.log(), []);
	} finally {
		await s.close();
	}
});

// --- render(): the page request (needs Chromium) ----------------------------

test("render() reads a page behind HTTP Basic auth, challenged then credentialed on both requests", opts, async () => {
	const s = await authServer();
	try {
		const r = await render(`${s.origin}/page`, { httpAuth });
		assert.equal(r.status, 200);
		assert.match(r.body, /Behind Basic auth/);
		assert.equal(r.url, `${s.origin}/page`);
		assert.deepEqual(s.log(), [
			["/robots.txt", null],
			["/robots.txt", TOKEN],
			["/page", null],
			["/page", TOKEN],
		]);
	} finally {
		await s.close();
	}
});

test("render() rejects with AuthRejectedError for a rejected login, form or no form", opts, async () => {
	const wrong = { username: USER, password: "not-it" };
	const wrongToken = `Basic ${Buffer.from(`${USER}:not-it`).toString("base64")}`;
	// Without a sign-in form, the case the auth-wall check cannot see; and
	// with one, where the rejection still wins over an AuthWallError that
	// would send the caller to `trawl login`.
	const plain = await authServer();
	const form = await authServer({ denied: DENIED_FORM });
	try {
		for (const s of [plain, form]) {
			await assert.rejects(
				() => render(`${s.origin}/page`, { httpAuth: wrong }),
				(err) => {
					assert.ok(err instanceof AuthRejectedError, `expected AuthRejectedError, got ${err}`);
					assert.ok(!(err instanceof AuthWallError));
					assert.equal(err.url, `${s.origin}/page`);
					assert.equal(err.origin, s.origin);
					assert.equal(err.status, 401);
					assert.match(err.message, /rejected the HTTP Basic credentials \(HTTP 401 from /);
					noCredential(...errorText(err));
					return true;
				},
				s === plain ? "no form" : "with a form",
			);
			// The page was asked for twice, challenge then credential, and no
			// more: no retry loop, and nothing else was requested.
			assert.deepEqual(
				s.log().filter(([p]) => p === "/page"),
				[
					["/page", null],
					["/page", wrongToken],
				],
			);
		}
	} finally {
		await plain.close();
		await form.close();
	}
});

test("without credentials a 401 keeps its treatment: an error response, or an auth wall with a form", opts, async () => {
	const plain = await authServer();
	const form = await authServer({ denied: DENIED_FORM });
	try {
		const r = await render(`${plain.origin}/page`, {});
		assert.equal(r.status, 401);
		assert.match(r.body, /Unauthorized/);
		await assert.rejects(
			() => render(`${form.origin}/page`, {}),
			(err) => {
				assert.ok(err instanceof AuthWallError, `expected AuthWallError, got ${err}`);
				assert.match(err.message, /password field/);
				return true;
			},
		);
		// No Authorization header was ever sent.
		assert.deepEqual(plain.log().map(([, a]) => a), [null, null]);
	} finally {
		await plain.close();
		await form.close();
	}
});

test("the credential goes to the URL's origin only: not after a redirect to, nor in a subresource from, another origin", opts, async () => {
	// Served only to the credentialed request, like any other gated path.
	const gated = (handle) => (req, res, ctx) =>
		req.headers.authorization === TOKEN ? handle(res, ctx) : ctx.challenge();
	const b = await authServer({ denied: "<!doctype html><body>other origin's 401</body>" });
	const a = await authServer({
		extra: {
			"/redirect": gated((res) => {
				res.writeHead(302, { location: `${b.origin}/landed` });
				res.end();
			}),
			"/foreign": gated((res) => {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(`<!doctype html><body><h1>Behind Basic auth</h1><img src="${b.origin}/pixel.png"></body>`);
			}),
		},
	});
	try {
		// A redirect into a second Basic-protected origin: it challenges, and
		// its challenge is not answered, on any retry. Its 401 is an ordinary
		// error response, not a rejection of the credential.
		const r = await render(`${a.origin}/redirect`, { httpAuth });
		assert.equal(r.status, 401);
		assert.equal(r.url, `${b.origin}/landed`);
		assert.match(r.body, /other origin's 401/);
		assert.deepEqual(b.log(), [["/landed", null]]);

		// A subresource the credentialed page loads from that origin.
		const f = await render(`${a.origin}/foreign`, { httpAuth });
		assert.equal(f.status, 200);
		assert.match(f.body, /Behind Basic auth/);
		assert.deepEqual(
			b.log(),
			[
				["/landed", null],
				["/pixel.png", null],
			],
		);
		// And on the credentialed origin itself, every Authorization header
		// is the credential.
		for (const [, authorization] of a.log()) {
			assert.ok(authorization === null || authorization === TOKEN);
		}
		assert.ok(a.log().some(([, authorization]) => authorization === TOKEN));
	} finally {
		await a.close();
		await b.close();
	}
});

test("a credential is for one fetch: a later fetch, with or without the same profile, is challenged again and keeps nothing", opts, async () => {
	const s = await authServer();
	const profileDir = mkdtempSync(path.join(tmpdir(), "trawl-http-auth-profile-"));
	try {
		await render(`${s.origin}/page`, { httpAuth });
		const again = await render(`${s.origin}/page`, {});
		assert.equal(again.status, 401, "an ephemeral fetch without the credential gets the 401");

		const first = await render(`${s.origin}/page`, { httpAuth, profileDir });
		assert.equal(first.status, 200);
		const viaProfile = await render(`${s.origin}/page`, { profileDir });
		assert.equal(viaProfile.status, 401, "the profile did not keep the credential");

		// Exactly the two credentialed page requests the two logins made.
		assert.equal(s.log().filter(([p, auth]) => p === "/page" && auth === TOKEN).length, 2);
		// Neither the password nor its token is in the profile or the state.
		noCredentialUnder(profileDir);
		noCredentialUnder(process.env.TRAWL_STATE_DIR);
	} finally {
		rmSync(profileDir, { recursive: true, force: true });
		await s.close();
	}
});

test("a HAR of an authenticated fetch records the Authorization value; harRedact blanks it", opts, async () => {
	const s = await authServer({
		extra: {
			// Gated like the rest: the credentialed document then loads a
			// same-origin subresource, which carries the header up front.
			"/sub": (req, res, { challenge }) => {
				if (req.headers.authorization !== TOKEN) return challenge();
				res.writeHead(200, { "content-type": "text/html" });
				res.end('<!doctype html><body><h1>Behind Basic auth</h1><img src="/pixel.png"></body>');
			},
		},
	});
	const dir = sharedTempDir("trawl-http-auth-har-");
	try {
		// Control: without the flag the token is in the file (the test can
		// see the leak), on the subresource the authenticated page loads.
		const plain = path.join(dir, "plain.har");
		await render(`${s.origin}/sub`, { httpAuth, har: plain });
		const raw = readFileSync(plain, "utf8");
		assert.ok(raw.includes(TOKEN), "the unredacted HAR should hold the Authorization value");
		assert.ok(raw.includes(PASSWORD) === false, "the password itself is never in the HAR, only its token");

		const redacted = path.join(dir, "redacted.har");
		await render(`${s.origin}/sub`, { httpAuth, har: redacted, harRedact: true });
		const out = readFileSync(redacted, "utf8");
		noCredential(out);
		const { log } = JSON.parse(out);
		const authorization = log.entries.flatMap((e) => e.request.headers.filter((h) => h.name.toLowerCase() === "authorization"));
		assert.deepEqual(authorization.map((h) => h.value), ["[redacted]"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		await s.close();
	}
});

// --- the CLI: flag plumbing, with render() replaced -------------------------

async function runMain(argv, { stdin, render: fake } = {}) {
	const calls = [];
	const err = [];
	const out = [];
	const write = process.stdout.write;
	process.stdout.write = (s) => out.push(String(s));
	try {
		const code = await main(argv, {
			env: {},
			stderr: (s) => err.push(s),
			stdin,
			render:
				fake ??
				(async (url, options) => {
					calls.push([url, options]);
					return { body: "ok", status: 200, url, screenshot: null, waitUntilFallback: null };
				}),
		});
		return { code, calls, stdout: out.join(""), stderr: err.join("") };
	} finally {
		process.stdout.write = write;
	}
}

const stdinOf = (text) => {
	const stream = new PassThrough();
	stream.end(text);
	return stream;
};

const URL_ = "https://example.com/";

test("parseArgs takes --http-auth-file as a valued flag, in both spellings", () => {
	assert.equal(parseArgs(["u", "--http-auth-file", "creds"])["--http-auth-file"], "creds");
	assert.equal(parseArgs(["--http-auth-file=-", "u"])["--http-auth-file"], "-");
	assert.throws(() => parseArgs(["u", "--http-auth-file"]), /--http-auth-file requires a value/);
	assert.equal(parseArgs(["u"])["--http-auth-file"], undefined);
});

test("--http-auth-file <file> and - hand render() the pair; without the flag there is no httpAuth", async () => {
	const dir = sharedTempDir("trawl-http-auth-cli-");
	const file = writeSource(dir, "creds", `${USER}:${PASSWORD}\n`);
	try {
		let r = await runMain([URL_, "--http-auth-file", file]);
		assert.equal(r.code, 0);
		assert.equal(r.calls[0][1].httpAuth.username, USER);
		assert.equal(r.calls[0][1].httpAuth.password, PASSWORD);
		assert.deepEqual(Object.keys(r.calls[0][1].httpAuth), ["username", "password"]);
		assert.equal(r.stderr, "");

		r = await runMain([URL_, "--http-auth-file", "-"], { stdin: stdinOf(`${USER}:${PASSWORD}\n`) });
		assert.equal(r.code, 0);
		assert.deepEqual(r.calls[0][1].httpAuth, { username: USER, password: PASSWORD });

		r = await runMain([URL_]);
		assert.equal("httpAuth" in r.calls[0][1], false);
		assert.equal(r.stderr, "");
		noCredential(r.stdout, r.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--http-auth-file with --har warns, naming the HAR but no value; --har-redact drops the warning", async () => {
	const dir = sharedTempDir("trawl-http-auth-cli-");
	const file = writeSource(dir, "creds", `${USER}:${PASSWORD}\n`);
	const har = path.join(dir, "trace.har");
	const WARNING = `trawl: warning: --har records the Authorization header, value included; ${har} will contain the HTTP Basic credentials from --http-auth-file (add --har-redact to redact them)\n`;
	try {
		let r = await runMain([URL_, "--http-auth-file", file, "--har", har]);
		assert.equal(r.code, 0);
		assert.equal(r.calls[0][1].har, har);
		assert.equal(r.stderr, WARNING);

		r = await runMain([URL_, "--http-auth-file", file, "--har", har, "--har-omit-content", "-S"]);
		assert.ok(r.stderr.endsWith(WARNING), r.stderr);

		r = await runMain([URL_, "--http-auth-file", file, "--har", har, "--har-redact"]);
		assert.equal(r.calls[0][1].harRedact, true);
		assert.equal(r.stderr, "");

		// Neither half alone warns.
		r = await runMain([URL_, "--http-auth-file", file]);
		assert.equal(r.stderr, "");
		r = await runMain([URL_, "--har", har]);
		assert.equal(r.stderr, "");
		noCredential(r.stdout, r.stderr);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a credential file that cannot be read or used exits 1 before render(), without quoting it", async () => {
	const dir = sharedTempDir("trawl-http-auth-cli-");
	const missing = path.join(dir, "no-such-file");
	try {
		await assert.rejects(runMain([URL_, "--http-auth-file", missing]), (err) => {
			assert.equal(err.message, `cannot read HTTP auth file ${missing} (ENOENT)`);
			return true;
		});
		await assert.rejects(runMain([URL_, "--http-auth-file", ""]), /--http-auth-file expects a file, or - for stdin$/);
		for (const text of ["", "  \n", ":\n"]) {
			await assert.rejects(runMain([URL_, "--http-auth-file", writeSource(dir, "bad", text)]), /^Error: --http-auth-file(: no credentials| needs a username or a password)/);
			await assert.rejects(
				runMain([URL_, "--http-auth-file", "-"], { stdin: stdinOf(text) }),
				/^Error: --http-auth-file(: no credentials| needs a username or a password)/,
			);
		}
		// A wrong file (binary, UTF-16) shows up as a control character, and
		// the message does not say what was in it.
		await assert.rejects(runMain([URL_, "--http-auth-file", writeSource(dir, "bin", `a\u0000l\u0000i:pw\u0000`)]), (err) => {
			assert.match(err.message, /^--http-auth-file: username contains a control character$/);
			noCredential(...errorText(err));
			return true;
		});
		await assert.rejects(runMain([URL_, "--http-auth-file", "-"], { stdin: stdinOf(`alice:${PASSWORD}\u001b[0m\n`) }), (err) => {
			assert.match(err.message, /^--http-auth-file: password contains a control character$/);
			noCredential(...errorText(err));
			return true;
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("--http-auth-file - is read only after every other flag has checked out", async () => {
	// A stream that fails the test if it is read from at all.
	const untouched = {
		readableEnded: false,
		readableObjectMode: true,
		on() {
			throw new Error("stdin was read before the flags were validated");
		},
		once() {
			throw new Error("stdin was read before the flags were validated");
		},
	};
	await assert.rejects(runMain([URL_, "--http-auth-file", "-", "--viewport", "bogus"], { stdin: untouched }), /--viewport expects <width>x<height>/);
	await assert.rejects(runMain([URL_, "--http-auth-file", "-", "--format", "yaml"], { stdin: untouched }), /Unknown format "yaml"/);
	await assert.rejects(runMain([URL_, "--http-auth-file", "x", "--har-redact"], { stdin: untouched }), /--har-redact requires --har/);
});

test("trawl login and trawl cookies import reject --http-auth-file as a fetch-only flag", async () => {
	assert.throws(
		() => parseLoginArgs(["https://example.com", "--http-auth-file", "f"]),
		/^Error: Unknown option for trawl login: --http-auth-file \(HTTP Basic credentials are for one fetch: trawl <url> --http-auth-file <file>\)$/,
	);
	await assert.rejects(main(["cookies", "import", "f", "--http-auth-file", "g"]), /Unknown option for trawl cookies import: --http-auth-file/);
});

// --- the CLI through its bin symlink, with a real browser and real stdin ----

// `runBin` with stdin: the bin symlink executed directly (shebang and exec
// bit, as a PATH lookup runs it), fed `input` on stdin and closed.
function runBinWithStdin(link, args, input, env = {}) {
	return new Promise((resolve) => {
		const child = spawn(link, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		const timer = setTimeout(() => child.kill("SIGKILL"), 60000);
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			resolve({ code: signal ? 124 : code, signal, stdout, stderr });
		});
		child.stdin.on("error", () => {});
		child.stdin.end(input);
	});
}

test("through the bin: --http-auth-file reads the page from a file and from stdin; nothing leaks", opts, async () => {
	const s = await authServer();
	const dir = sharedTempDir("trawl-http-auth-bin-");
	const file = writeSource(dir, "creds", `${USER}:${PASSWORD}\n`);
	const { link, cleanup } = binLink("trawl-http-auth-bin-");
	try {
		const fromFile = await runBinWithStdin(link, [`${s.origin}/page`, "--http-auth-file", file, "-S"], "");
		assert.equal(fromFile.code, 0, fromFile.stderr);
		assert.equal(fromFile.stdout, "Behind Basic auth\nNext\n");
		assert.equal(fromFile.stderr, `200 ${s.origin}/page\n`);

		const fromStdin = await runBinWithStdin(link, [`${s.origin}/page`, "--http-auth-file", "-", "-S"], `${USER}:${PASSWORD}\n`);
		assert.equal(fromStdin.code, 0, fromStdin.stderr);
		assert.equal(fromStdin.stdout, "Behind Basic auth\nNext\n");
		assert.equal(fromStdin.stderr, `200 ${s.origin}/page\n`);
		noCredential(fromFile.stdout + fromFile.stderr, fromStdin.stdout + fromStdin.stderr);
		// The password is in the file, as the caller wrote it, and nowhere else.
		assert.equal(readFileSync(file, "utf8"), `${USER}:${PASSWORD}\n`);
		assert.deepEqual(readdirSync(dir), ["creds"]);
		noCredentialUnder(process.env.TRAWL_STATE_DIR);
	} finally {
		cleanup();
		rmSync(dir, { recursive: true, force: true });
		await s.close();
	}
});

test("through the bin: a rejected login exits 6 with a clear message, nothing on stdout, and --output untouched", opts, async () => {
	const s = await authServer();
	const dir = sharedTempDir("trawl-http-auth-bin-");
	const { link, cleanup } = binLink("trawl-http-auth-bin-");
	const output = path.join(dir, "out.txt");
	writeFileSync(output, "previous");
	try {
		const r = await runBinWithStdin(link, [`${s.origin}/page`, "--http-auth-file", "-", "-S", "-o", output], "alice:not-it\n");
		assert.equal(r.code, 6, r.stderr);
		assert.equal(r.stdout, "");
		assert.equal(
			r.stderr,
			`trawl: the site rejected the HTTP Basic credentials (HTTP 401 from ${s.origin}). ` +
				"Nothing was read: check the username and password. If the site signs in through an HTML " +
				"form rather than HTTP Basic auth, use `trawl login <origin> --profile <dir>` and " +
				"--profile <dir> instead.\n",
		);
		noCredential(r.stdout, r.stderr);
		assert.equal(readFileSync(output, "utf8"), "previous");
		// A rejection is not a block: no cooldown, so the next call is admitted
		// and reports the rejection again rather than exit 4.
		const again = await runBinWithStdin(link, [`${s.origin}/page`, "--http-auth-file", "-"], "alice:not-it\n");
		assert.equal(again.code, 6, again.stderr);

		// An empty stdin is a usage error, exit 1, and makes no request.
		s.hits.length = 0;
		const empty = await runBinWithStdin(link, [`${s.origin}/page`, "--http-auth-file", "-"], "");
		assert.equal(empty.code, 1, empty.stderr);
		assert.equal(empty.stdout, "");
		assert.match(empty.stderr, /^trawl: --http-auth-file: no credentials \(expected "username:password" on the first line\)\n$/);
		assert.deepEqual(s.log(), []);
	} finally {
		cleanup();
		rmSync(dir, { recursive: true, force: true });
		await s.close();
	}
});

test("through the bin: without --http-auth-file the 401 page is content, exit 22", opts, async () => {
	const s = await authServer();
	const { link, cleanup } = binLink("trawl-http-auth-bin-");
	try {
		const r = await runBinWithStdin(link, [`${s.origin}/page`, "-S"], "");
		assert.equal(r.code, 22, r.stderr);
		assert.match(r.stdout, /Unauthorized/);
		assert.equal(r.stderr, `401 ${s.origin}/page\n`);
	} finally {
		cleanup();
		await s.close();
	}
});
