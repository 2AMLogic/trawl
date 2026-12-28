// A URL that is a download rather than a page (#256): a PDF or CSV by
// Content-Type, or anything sent with Content-Disposition: attachment.
// Chromium starts a download instead of a navigation, and render() reports
// that as a DownloadError built from the response — the content type, the
// size when the server declares it, and a curl command for the file — on the
// library, the CLI (exit code 7) and the MCP tools alike. Nothing is
// downloaded. The message alone is unit-tested without Chromium; the
// render(), bin and MCP paths need one and skip without it.

import assert from "node:assert/strict";
import {
	existsSync,
	readFileSync,
	readdirSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { createCooldownStore } from "../src/cooldown.mjs";
import {
	AuthRejectedError,
	BlockedError,
	CooldownError,
	DownloadError,
	render,
} from "../src/render.mjs";
import { callTool } from "../src/mcp.mjs";
import {
	binLink,
	browserExecutablePath,
	browserOpts as opts,
	listen,
	runBin,
	serve,
	tempDir,
} from "./helpers.mjs";

// render() keeps its pacing, budget and cooldown state in $TRAWL_STATE_DIR:
// point it at a throwaway directory so no test here ever reads or writes the
// real ~/.cache/trawl.
process.env.TRAWL_STATE_DIR = tempDir("trawl-state-");

const ROBOTS = "User-agent: *\nAllow: /\n";

// A small PDF with a marker no other test file contains, so the disk can be
// searched for it: nothing of a download may be written anywhere.
const MARKER = "trawl-download-fixture-body\n";
const PDF = `%PDF-1.4\n${MARKER.repeat(64)}%%EOF\n`;
const PDF_BYTES = Buffer.byteLength(PDF);
const CSV = "a,b\n1,2\n";
// An inline PDF is a download only in some browsers (a full Chrome opens it in
// its viewer), so the portable download tests send it as an attachment.
const ATTACH = { "content-disposition": "attachment" };
const ATTACHED = "<!doctype html><title>Report</title><p>an HTML page sent as a file</p>";

// The message of a download whose response said only what is listed.
const message = (details, url, redirected = false) =>
	`the URL ${redirected ? "redirects to a download" : "is a download"}, not a page` +
	` (${details}), so there is nothing to render. Fetch the file directly instead, ` +
	`for example: \`curl -LO "${url}"\``;

const send = (type, body, headers = {}) => (_req, res) => {
	res.writeHead(200, { "content-type": type, ...headers });
	res.end(body);
};
// Chunked: no Content-Length is declared.
const sendChunked = (type, body) => (_req, res) => {
	res.writeHead(200, { "content-type": type });
	res.write(body);
	res.end();
};

// Every regular file under `dir`, recursively, as [path, bytes]; a file the
// browser still holds locked is skipped, not failed on.
function filesUnder(dir) {
	if (!existsSync(dir)) return [];
	const files = [];
	for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const file = path.join(entry.parentPath, entry.name);
		try {
			files.push([file, readFileSync(file)]);
		} catch {}
	}
	return files;
}
const carrying = (marker) => (files) => files.filter(([, bytes]) => bytes.includes(marker));
// The guarantee covers download files only. Chromium's own HTTP cache, which a
// persistent profile keeps as it does for every page it renders, may retain a
// cacheable response body (documented in the README, --help and CHANGELOG), so
// it is left out of the profile checks.
const notCache = (files) => files.filter(([file]) => !/[/\\](Cache|Code Cache)[/\\]/.test(file));

// --- the message, without a browser -----------------------------------------

test("DownloadError names the content type and the declared size, and suggests curl", () => {
	const err = new DownloadError({
		url: "https://x.test/report.pdf",
		status: 200,
		headers: { "content-type": "application/pdf", "content-length": "1234567" },
	});
	assert.ok(err instanceof Error);
	assert.equal(err.name, "DownloadError");
	assert.equal(err.message, message("application/pdf, 1.2 MB", "https://x.test/report.pdf"));
	assert.equal(err.url, "https://x.test/report.pdf");
	assert.equal(err.status, 200);
	assert.equal(err.contentType, "application/pdf");
	assert.equal(err.size, 1234567);
});

test("an unknown size is left out, never shown as 0 or undefined", () => {
	for (const contentLength of [
		undefined,
		"",
		"   ",
		"abc",
		"-1",
		"12.5",
		"1e3",
		"0x10",
		"99999999999999999999",
	]) {
		const headers = { "content-type": "application/pdf" };
		if (contentLength !== undefined) headers["content-length"] = contentLength;
		const err = new DownloadError({ url: "https://x.test/doc.pdf", status: 200, headers });
		assert.equal(err.size, null, `content-length ${JSON.stringify(contentLength)}`);
		assert.equal(
			err.message,
			message("application/pdf", "https://x.test/doc.pdf"),
			`content-length ${JSON.stringify(contentLength)}`,
		);
	}
	// A size the server does declare, as 0, is a known size.
	const empty = new DownloadError({ headers: { "content-length": "0" } });
	assert.equal(empty.size, 0);
	assert.match(empty.message, /^the URL is a download, not a page \(0 bytes\)/);
});

test("sizes read the way a person reads them: exact bytes, then one decimal", () => {
	const shown = (bytes) =>
		new DownloadError({ headers: { "content-length": String(bytes) } }).message;
	for (const [bytes, text] of [
		[1, "1 byte"],
		[2, "2 bytes"],
		[1024, "1024 bytes"],
		[10239, "10239 bytes"],
		[10240, "10 KB"],
		[10752, "10.5 KB"],
		[15360, "15 KB"],
		[1048576, "1 MB"],
		[1572864, "1.5 MB"],
		[1073741824, "1 GB"],
		[2 ** 40, "1 TB"],
	]) {
		assert.ok(shown(bytes).includes(`(${text})`), `${bytes} bytes reads as "${text}"`);
	}
});

test("the content type is the media type alone, and no type is no type", () => {
	const type = (contentType) =>
		new DownloadError({ headers: { "content-type": contentType } }).contentType;
	assert.equal(type("text/csv; charset=UTF-8"), "text/csv");
	assert.equal(type(" Application/PDF "), "application/pdf");
	assert.equal(type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
	// Not a media type: absent, empty, a bare token, or far too long.
	for (const notType of [undefined, "", "   ", "pdf", "application/", "/pdf", "a/b c", `application/${"x".repeat(101)}`]) {
		assert.equal(type(notType), null, `content-type ${JSON.stringify(notType)}`);
	}
	assert.equal(
		new DownloadError({ url: "https://x.test/file", status: 200 }).message,
		"the URL is a download, not a page, so there is nothing to render. Fetch the " +
			'file directly instead, for example: `curl -LO "https://x.test/file"`',
	);
});

test("Content-Disposition: attachment is named, as the one way an HTML body is a download", () => {
	const attached = new DownloadError({
		url: "https://x.test/report",
		status: 200,
		headers: {
			"content-type": "text/html",
			"content-length": "345",
			"content-disposition": 'ATTACHMENT; filename="report.html"',
		},
	});
	assert.equal(
		attached.message,
		message("text/html, 345 bytes, Content-Disposition: attachment", "https://x.test/report"),
	);
	// `inline` is not what makes it a download: not named.
	const inline = new DownloadError({
		url: "https://x.test/doc.pdf",
		headers: { "content-type": "application/pdf", "content-disposition": "inline" },
	});
	assert.equal(inline.message, message("application/pdf", "https://x.test/doc.pdf"));
});

test("an error status is named; a 2xx is not", () => {
	const missing = new DownloadError({
		url: "https://x.test/gone.pdf",
		status: 404,
		headers: { "content-type": "application/octet-stream", "content-length": "14" },
	});
	assert.equal(missing.status, 404);
	assert.equal(missing.message, message("HTTP 404, application/octet-stream, 14 bytes", "https://x.test/gone.pdf"));
	const ok = new DownloadError({ url: "https://x.test/a.csv", status: 201, headers: { "content-type": "text/csv" } });
	assert.equal(ok.message, message("text/csv", "https://x.test/a.csv"));
});

test("a download reached through a redirect says so, and names the download's own URL", () => {
	const url = "https://cdn.test/files/doc.pdf";
	const err = new DownloadError({
		url,
		status: 200,
		headers: { "content-type": "application/pdf" },
		redirected: true,
	});
	assert.equal(err.message, message("application/pdf", url, true));
	assert.equal(err.url, url);
});

test("the message carries no escape code, call log or line break, whatever the server says", () => {
	const err = new DownloadError({
		url: "https://x.test/doc\x1b[2m\n.pdf\r",
		status: 200,
		headers: {
			"content-type": "application/pdf\x1b[2m\r\nCall log:",
			"content-length": "1234\x1b[0m",
			"content-disposition": "attachment\x1b[2m",
		},
	});
	assert.doesNotMatch(err.message, /[\x00-\x1f\x7f-\x9f]/, "a control character is in the message");
	assert.doesNotMatch(err.message, /Call log/);
	// A header that smuggles control characters is not a type or a size to quote.
	assert.equal(err.contentType, null);
	assert.equal(err.size, null);
	assert.equal(
		err.message,
		"the URL is a download, not a page (Content-Disposition: attachment), so there " +
			"is nothing to render. Fetch the file directly instead, for example: " +
			'`curl -gLO "https://x.test/doc[2m.pdf"`',
	);
	// `err.url` is what was given; only the command line is cleaned.
	assert.equal(err.url, "https://x.test/doc\x1b[2m\n.pdf\r");

	// A URL is still usable on a command line: the characters a shell would
	// otherwise read are escaped inside the quotes.
	const awkward = new DownloadError({ url: 'https://x.test/a"b`c$d\\e.pdf' });
	assert.ok(
		awkward.message.endsWith('`curl -LO "https://x.test/a\\"b\\`c\\$d\\\\e.pdf"`'),
		awkward.message,
	);
});

test("the suggestion fits the URL: globbing off for brackets, no command off http(s)", () => {
	const tail = (url) => new DownloadError({ url }).message.split("nothing to render. ")[1];
	for (const url of ["https://x.test/e[2026].csv", "https://x.test/{a}.csv"]) {
		assert.equal(tail(url), `Fetch the file directly instead, for example: \`curl -gLO "${url}"\``);
	}
	assert.equal(
		tail("file:///tmp/a.pdf"),
		"The file is already on this machine, so open it where it is: file:///tmp/a.pdf",
	);
	assert.equal(tail("data:application/zip;base64,UEs="), "Fetch the file directly instead");
});

test("a URL with credentials or a query stays on err.url, out of the message", () => {
	const signed = "https://cdn.test/a.csv?sig=synthetic-signature";
	for (const url of [signed, "https://user:synthetic-password@x.test/a.csv", "not a URL?sig=synthetic-signature"]) {
		const err = new DownloadError({ url, requestedUrl: url });
		assert.doesNotMatch(err.message, /synthetic|curl/);
		assert.match(err.message, /using the URL you requested/);
		assert.equal(err.url, url);
	}
	// A safe requested URL that redirected there is suggested in its place,
	// without its fragment.
	const err = new DownloadError({
		url: signed,
		requestedUrl: "https://x.test/reports/latest#access_token=synthetic-token",
		redirected: true,
	});
	assert.doesNotMatch(err.message, /synthetic/);
	assert.ok(err.message.endsWith('`curl -LO "https://x.test/reports/latest"`'), err.message);
	assert.equal(err.url, signed);
});

test("with no URL to fetch, the suggestion stays generic", () => {
	const bare = new DownloadError();
	assert.equal(bare.name, "DownloadError");
	assert.equal(
		bare.message,
		"the URL is a download, not a page, so there is nothing to render. Fetch the " +
			"file directly instead, for example with curl",
	);
	assert.equal(bare.url, null);
	assert.equal(bare.status, null);
	assert.equal(bare.contentType, null);
	assert.equal(bare.size, null);
	// A non-object headers value is nothing to read, not a crash.
	assert.equal(new DownloadError({ headers: null }).contentType, null);
});

// --- render(): a real browser -----------------------------------------------

const PDF_DETAILS = `application/pdf, ${PDF_BYTES} bytes, Content-Disposition: attachment`;
const pdfRoutes = {
	"/robots.txt": ROBOTS,
	"/doc.pdf": send("application/pdf", PDF, { "content-length": String(PDF_BYTES), ...ATTACH }),
};

test("render() rejects a PDF with DownloadError, naming the type and the size", opts, async () => {
	const s = await serve(pdfRoutes);
	try {
		await assert.rejects(
			() => render(`${s.origin}/doc.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.name, "DownloadError");
				assert.equal(err.message, message(PDF_DETAILS, `${s.origin}/doc.pdf`));
				assert.equal(err.url, `${s.origin}/doc.pdf`);
				assert.equal(err.status, 200);
				assert.equal(err.contentType, "application/pdf");
				assert.equal(err.size, PDF_BYTES);
				return true;
			},
		);
		// Exactly one page request: a download is not retried.
		assert.equal(s.count("/doc.pdf"), 1);
	} finally {
		await s.close();
	}
});

test("render() rejects a CSV, its charset parameter dropped and no size invented", opts, async () => {
	const s = await serve({
		"/robots.txt": ROBOTS,
		"/data.csv": sendChunked("text/csv; charset=utf-8", CSV),
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/data.csv`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.message, message("text/csv", `${s.origin}/data.csv`));
				assert.equal(err.contentType, "text/csv");
				assert.equal(err.size, null);
				return true;
			},
		);
	} finally {
		await s.close();
	}
});

test("render() rejects an HTML page sent as an attachment, saying why it is a download", opts, async () => {
	const s = await serve({
		"/robots.txt": ROBOTS,
		"/report": send("text/html", ATTACHED, {
			"content-length": String(Buffer.byteLength(ATTACHED)),
			"content-disposition": 'attachment; filename="report.html"',
		}),
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/report`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(
					err.message,
					message(
						`text/html, ${Buffer.byteLength(ATTACHED)} bytes, Content-Disposition: attachment`,
						`${s.origin}/report`,
					),
				);
				return true;
			},
		);
	} finally {
		await s.close();
	}
});

test("a download reached through a redirect is reported at the download's URL", opts, async () => {
	const s = await serve({
		...pdfRoutes,
		"/redirect": (_req, res) => {
			res.writeHead(302, { location: "/doc.pdf" });
			res.end("moved");
		},
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/redirect`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.message, message(PDF_DETAILS, `${s.origin}/doc.pdf`, true));
				assert.equal(err.url, `${s.origin}/doc.pdf`);
				return true;
			},
		);
	} finally {
		await s.close();
	}
});

test("a password and a redirect signature stay out of the CLI and MCP diagnostics", opts, async () => {
	const s = await serve({
		...pdfRoutes,
		"/latest": (_req, res) => {
			res.writeHead(302, { location: "/doc.pdf?sig=synthetic-signature" });
			res.end();
		},
	});
	const { link, cleanup } = binLink("trawl-dl-secret-");
	const env = { TRAWL_STATE_DIR: tempDir("trawl-dl-") };
	const withPassword = `${s.origin.replace("//", "//user:synthetic-password@")}/doc.pdf`;
	try {
		for (const url of [`${s.origin}/latest`, withPassword]) {
			const run = await runBin(link, [url, "--min-interval", "0"], env);
			assert.equal(run.code, 7, run.stderr);
			assert.doesNotMatch(run.stderr + run.stdout, /synthetic/);
			for (const tool of ["fetch_page", "fetch_links"]) {
				const result = await callTool(tool, { url }, { env: {} });
				assert.equal(result.isError, true);
				assert.doesNotMatch(JSON.stringify(result), /synthetic/);
			}
		}
		await assert.rejects(
			() => render(`${s.origin}/latest`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => err instanceof DownloadError && err.url === `${s.origin}/doc.pdf?sig=synthetic-signature`,
		);
	} finally {
		await s.close();
		cleanup();
	}
});

test("the message is the same with ignoreCooldown, past a cooldown that would refuse it", opts, async () => {
	const s = await serve(pdfRoutes);
	try {
		const expected = message(PDF_DETAILS, `${s.origin}/doc.pdf`);
		const plain = await render(`${s.origin}/doc.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }).catch(
			(err) => err,
		);
		assert.ok(plain instanceof DownloadError, `expected DownloadError, got ${plain}`);

		// A block on record refuses an ordinary call before any request; with
		// the override the download is reached, and reported the same way.
		const stateDir = tempDir("trawl-dl-");
		const store = createCooldownStore({ stateDir, warn: () => {} });
		store.recordFailure(s.origin, { status: 503, retryAfter: "600" });
		await store.flush();
		const hits = s.hits.length;
		await assert.rejects(
			() => render(`${s.origin}/doc.pdf`, { stateDir, minIntervalMs: 0 }),
			(err) => err instanceof CooldownError && err.origin === s.origin,
		);
		assert.equal(s.hits.length, hits, "a refused run still made requests");
		await assert.rejects(
			() => render(`${s.origin}/doc.pdf`, { stateDir, minIntervalMs: 0, ignoreCooldown: true }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.message, expected);
				return true;
			},
		);
		assert.equal(plain.message, expected);
	} finally {
		await s.close();
	}
});

test("a 403 answered as a download is a block: BlockedError wins, and the cooldown is recorded", opts, async () => {
	const stateDir = tempDir("trawl-dl-");
	const s = await serve({
		"/robots.txt": ROBOTS,
		"/forbidden.pdf": (_req, res) => {
			res.writeHead(403, { "content-type": "application/pdf", "retry-after": "120" });
			res.end(PDF);
		},
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/forbidden.pdf`, { stateDir, minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof BlockedError, `expected BlockedError, got ${err}`);
				assert.ok(!(err instanceof DownloadError));
				assert.equal(err.status, 403);
				assert.equal(err.url, `${s.origin}/forbidden.pdf`);
				assert.match(err.message, /HTTP 403/);
				return true;
			},
		);
		// Recorded like any 403, so the next call is refused before any request.
		const hits = s.hits.length;
		await assert.rejects(
			() => render(`${s.origin}/forbidden.pdf`, { stateDir, minIntervalMs: 0 }),
			(err) => err instanceof CooldownError && err.origin === s.origin,
		);
		assert.equal(s.hits.length, hits, "a refused run still made requests");
	} finally {
		await s.close();
	}
});

// A loopback server behind HTTP Basic auth whose refusal is a PDF: without
// the credential, and with a wrong one, every path but robots.txt answers 401.
async function authServer() {
	const good = `Basic ${Buffer.from("alice:correct").toString("base64")}`;
	const hits = [];
	const server = createServer((req, res) => {
		const { pathname } = new URL(req.url, "http://127.0.0.1");
		hits.push([pathname, req.headers.authorization ?? null]);
		if (pathname === "/robots.txt") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(ROBOTS);
			return;
		}
		if (req.headers.authorization !== good) {
			res.writeHead(401, {
				"www-authenticate": 'Basic realm="trawl test"',
				"content-type": "application/pdf",
				"content-length": String(PDF_BYTES),
				...ATTACH,
			});
			res.end(PDF);
			return;
		}
		res.writeHead(200, {
			"content-type": "application/pdf",
			"content-length": String(PDF_BYTES),
			...ATTACH,
		});
		res.end(PDF);
	});
	const { origin, close } = await listen(server);
	return { origin, hits, close };
}

test("a rejected Basic login answered as a download is AuthRejectedError, not a download", opts, async () => {
	const s = await authServer();
	try {
		const wrong = { username: "alice", password: "not-it" };
		const wrongToken = `Basic ${Buffer.from("alice:not-it").toString("base64")}`;
		await assert.rejects(
			() => render(`${s.origin}/doc.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0, httpAuth: wrong }),
			(err) => {
				assert.ok(err instanceof AuthRejectedError, `expected AuthRejectedError, got ${err}`);
				assert.ok(!(err instanceof DownloadError));
				assert.equal(err.status, 401);
				assert.equal(err.origin, s.origin);
				assert.equal(err.url, `${s.origin}/doc.pdf`);
				assert.match(err.message, /rejected the HTTP Basic credentials \(HTTP 401 from /);
				return true;
			},
		);
		// Challenge, then the credential, and no more.
		assert.deepEqual(
			s.hits.filter(([p]) => p === "/doc.pdf"),
			[
				["/doc.pdf", null],
				["/doc.pdf", wrongToken],
			],
		);

		// Without a credential there is no login to reject: an error file.
		await assert.rejects(
			() => render(`${s.origin}/doc.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.message, message(`HTTP 401, ${PDF_DETAILS}`, `${s.origin}/doc.pdf`));
				return true;
			},
		);

		// The right credential gets the file, still a download.
		await assert.rejects(
			() =>
				render(`${s.origin}/doc.pdf`, {
					stateDir: tempDir("trawl-dl-"),
					minIntervalMs: 0,
					httpAuth: { username: "alice", password: "correct" },
				}),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.status, 200);
				return true;
			},
		);
	} finally {
		await s.close();
	}
});

// A browserType seam around the real Chromium (the seam render() offers
// tests): every context gets a `downloadsPath` of the test's own, so an
// accepted download would be written where this test looks, and its close()
// is wrapped to snapshot what is on disk there — and under the profile —
// while the context is still open, ahead of Playwright's own cleanup.
function spyBrowser({ downloadsPath, profileDir }) {
	const seen = { contextOptions: null, atClose: null, closes: 0 };
	const watch = (context) => {
		const close = context.close.bind(context);
		context.close = async (...args) => {
			seen.closes += 1;
			seen.atClose ??= {
				downloads: filesUnder(downloadsPath),
				profile: profileDir ? filesUnder(profileDir) : [],
			};
			return close(...args);
		};
	};
	return {
		seen,
		browserType: {
			launch: async (options) => {
				const browser = await chromium.launch({ ...options, downloadsPath });
				const newContext = browser.newContext.bind(browser);
				browser.newContext = async (contextOptions) => {
					seen.contextOptions = contextOptions;
					const context = await newContext(contextOptions);
					watch(context);
					return context;
				};
				return browser;
			},
			launchPersistentContext: async (dir, contextOptions) => {
				seen.contextOptions = contextOptions;
				const context = await chromium.launchPersistentContext(dir, { ...contextOptions, downloadsPath });
				watch(context);
				return context;
			},
		},
	};
}

for (const mode of ["ephemeral", "profile"]) {
	test(`nothing is downloaded, to a temporary directory or the ${mode} profile dir, and the browser closes`, opts, async () => {
		const downloadsPath = tempDir("trawl-dl-downloads-");
		const profileDir = mode === "profile" ? tempDir("trawl-dl-profile-") : undefined;
		const { browserType, seen } = spyBrowser({ downloadsPath, profileDir });
		const s = await serve(pdfRoutes);
		try {
			await assert.rejects(
				() => render(`${s.origin}/doc.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0, browserType, profileDir }),
				DownloadError,
			);
			// The context was told to refuse downloads outright.
			assert.equal(seen.contextOptions?.acceptDownloads, false);
			// The context closed, exactly once, from render()'s own teardown.
			assert.equal(seen.closes, 1);
			assert.ok(seen.atClose, "close() ran without the snapshot");
			assert.deepEqual(carrying(MARKER)(seen.atClose.downloads), [], "the download was on disk while the context was open");
			assert.deepEqual(carrying(MARKER)(notCache(seen.atClose.profile)), [], "the download was written under the profile dir");
			assert.deepEqual(carrying(MARKER)(filesUnder(downloadsPath)), []);
			if (profileDir) {
				assert.deepEqual(carrying(MARKER)(notCache(filesUnder(profileDir))), []);
			}
		} finally {
			await s.close();
		}
	});
}

// A file:// download is already on this machine: no command is suggested, as
// `curl -O` run beside the file would truncate it.
test("a file:// download is opened where it is, with no command suggested", opts, async () => {
	const file = path.join(tempDir("trawl-dl-file-"), "bundle.zip");
	writeFileSync(file, "PK\x03\x04");
	const url = pathToFileURL(file).href;
	await assert.rejects(
		() => render(url, { stateDir: tempDir("trawl-dl-") }),
		(err) => {
			assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
			assert.equal(err.size, null);
			assert.ok(err.message.endsWith(`open it where it is: ${url}`), err.message);
			assert.doesNotMatch(err.message, /curl/);
			return true;
		},
	);
});

// The headless shell (the default install) has no PDF viewer, so an inline PDF
// starts a download; a full Chrome/Chromium opens it, and that navigation
// succeeds.
test("an inline PDF is a download in the headless shell and a page in a full Chrome", opts, async () => {
	const s = await serve({
		"/robots.txt": ROBOTS,
		"/inline.pdf": send("application/pdf", PDF),
	});
	const run = () =>
		render(`${s.origin}/inline.pdf`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0, settle: 0 });
	try {
		if (/headless[-_]shell/.test(realpathSync(browserExecutablePath))) {
			await assert.rejects(run, DownloadError);
		} else {
			assert.equal((await run()).status, 200);
		}
	} finally {
		await s.close();
	}
});

test("a 3xx the browser does not follow keeps its own type, size and URL", opts, async () => {
	const s = await serve({
		"/robots.txt": ROBOTS,
		"/start": (_req, res) => {
			res.writeHead(302, { location: "/choices.csv" });
			res.end();
		},
		"/choices.csv": (_req, res) => {
			res.writeHead(300, { "content-type": "text/csv", "content-length": String(CSV.length), ...ATTACH });
			res.end(CSV);
		},
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/start`, { stateDir: tempDir("trawl-dl-"), minIntervalMs: 0 }),
			(err) => {
				assert.ok(err instanceof DownloadError, `expected DownloadError, got ${err}`);
				assert.equal(err.url, `${s.origin}/choices.csv`);
				assert.equal(err.status, 300);
				assert.equal(err.contentType, "text/csv");
				assert.equal(err.size, CSV.length);
				return true;
			},
		);
	} finally {
		await s.close();
	}
});

test("caller text in the call log is not mistaken for a download", opts, async () => {
	await assert.rejects(
		() => render("Download is starting", { stateDir: tempDir("trawl-dl-") }),
		(err) => !(err instanceof DownloadError) && /invalid URL/i.test(err.message),
	);
});

// --- the CLI, through a bin symlink as a PATH lookup runs it ---

test("the CLI exits 7 with the message on stderr, nothing on stdout, and -o untouched", opts, async () => {
	const TRAWL_STATE_DIR = tempDir("trawl-dl-");
	const { link, cleanup } = binLink("trawl-dl-bin-");
	const s = await serve(pdfRoutes);
	const out = path.join(tempDir("trawl-dl-out-"), "out.txt");
	writeFileSync(out, "PRE-EXISTING");
	try {
		const expected = `trawl: ${message(PDF_DETAILS, `${s.origin}/doc.pdf`)}\n`;
		const first = await runBin(link, [`${s.origin}/doc.pdf`, "--min-interval", "0", "-o", out, "-S"], { TRAWL_STATE_DIR });
		assert.equal(first.code, 7, first.stderr);
		assert.equal(first.stdout, "", "a download reached stdout");
		assert.equal(first.stderr, expected);
		assert.equal(readFileSync(out, "utf8"), "PRE-EXISTING", "the -o file was overwritten");

		// Not a block: no cooldown, so the next call reports it again, and
		// --ignore-cooldown changes nothing.
		const again = await runBin(link, [`${s.origin}/doc.pdf`, "--min-interval", "0"], { TRAWL_STATE_DIR });
		assert.equal(again.code, 7, again.stderr);
		assert.equal(again.stderr, expected);
		const forced = await runBin(link, [`${s.origin}/doc.pdf`, "--min-interval", "0", "--ignore-cooldown"], {
			TRAWL_STATE_DIR,
		});
		assert.equal(forced.code, 7, forced.stderr);
		assert.equal(forced.stderr, expected);
		assert.equal(s.count("/doc.pdf"), 3);
	} finally {
		await s.close();
		cleanup();
	}
});

test("--help lists exit code 7 and the download paragraph", async () => {
	const { link, cleanup } = binLink("trawl-dl-help-");
	try {
		const { stdout, code } = await runBin(link, ["--help"]);
		assert.equal(code, 0);
		assert.match(stdout, /7 the URL is a download rather than a/);
		assert.match(stdout, /Downloads: a URL for which the browser starts a download/);
	} finally {
		cleanup();
	}
});

// --- the MCP tools ----------------------------------------------------------

test("a download becomes a tool error with the same message, on both tools", async () => {
	const download = new DownloadError({
		url: "https://x.test/doc.pdf",
		status: 200,
		headers: { "content-type": "application/pdf", "content-length": "1234567" },
	});
	const boom = async () => {
		throw download;
	};
	for (const name of ["fetch_page", "fetch_links"]) {
		const result = await callTool(name, { url: "https://x.test/doc.pdf" }, { render: boom, env: {} });
		assert.equal(result.isError, true, name);
		assert.deepEqual(result.content, [{ type: "text", text: `trawl: ${download.message}` }], name);
		assert.equal(result._meta, undefined, name);
	}
});

test("MCP: a real download reaches the agent as the same tool error", opts, async () => {
	const s = await serve(pdfRoutes);
	try {
		const expected = `trawl: ${message(PDF_DETAILS, `${s.origin}/doc.pdf`)}`;
		for (const name of ["fetch_page", "fetch_links"]) {
			const result = await callTool(name, { url: `${s.origin}/doc.pdf` }, { env: {} });
			assert.equal(result.isError, true, name);
			assert.deepEqual(result.content, [{ type: "text", text: expected }], name);
		}
	} finally {
		await s.close();
	}
});
