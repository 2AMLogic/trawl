// Cancelling a render (#233): `render({ signal })`, the MCP request signal
// behind it, and the server's shutdown when stdin closes.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium } from "playwright-core";
import { createBudgetStore } from "../src/budget.mjs";
import { createCooldownStore } from "../src/cooldown.mjs";
import { createServer, drain } from "../src/mcp.mjs";
import { createPacer } from "../src/pacing.mjs";
import { AbortError, CooldownError, render } from "../src/render.mjs";
import { createFileLock } from "../src/state.mjs";
import {
	binLink,
	browserExecutablePath,
	browserOpts,
	serve,
	tempDir,
} from "./helpers.mjs";

// Every bound below is far under the 60s waits being cancelled, and far over
// what a cancel needs, so a slow CI host does not decide the outcome.
const PROMPT_MS = 10000;
const LONG_MS = 60000;

// A route that accepts the request and never answers. `closed` resolves when
// the client drops the connection, which is how a test sees the browser (or
// the fetch) let go of it.
function hang({ headers, status = 200, body } = {}) {
	let dropped;
	const closed = new Promise((resolve) => {
		dropped = resolve;
	});
	const route = (req, res) => {
		res.on("close", dropped);
		if (headers || body !== undefined) {
			res.writeHead(status, { "content-type": "text/html", ...headers });
			res.write(body ?? "<p>partial");
		}
	};
	return { route, closed };
}

async function until(condition, what) {
	const deadline = Date.now() + PROMPT_MS;
	while (!condition()) {
		if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
		await delay(20);
	}
}

async function within(promise, what, ms = PROMPT_MS) {
	const late = Symbol("late");
	const timer = new AbortController();
	const result = await Promise.race([
		promise,
		delay(ms, late, { signal: timer.signal }),
	]);
	timer.abort();
	assert.notEqual(result, late, `${what} did not finish within ${ms}ms`);
	return result;
}

// Abort once `ready()` holds, and require the render to reject with the abort
// error promptly.
async function abortWhen(start, ready, what) {
	const controller = new AbortController();
	const rendering = start(controller.signal);
	// Attached now, so a rejection before the abort is not "unhandled".
	const outcome = rendering.then(
		(value) => ({ value }),
		(error) => ({ error }),
	);
	await until(ready, what);
	controller.abort();
	const { error, value } = await within(outcome, `the cancelled render (${what})`);
	assert.equal(value, undefined, "a cancelled render resolved");
	assert.ok(error instanceof AbortError, `got ${error?.name}: ${error?.message}`);
	assert.equal(error.name, "AbortError");
	return error;
}

// Real Chromium through the `browserType` seam, keeping hold of what it made.
function trackedChromium() {
	const made = [];
	return {
		made,
		browserType: {
			launch: async (options) => {
				const browser = await chromium.launch(options);
				made.push(browser);
				return browser;
			},
		},
	};
}

// For the cancels that land before any browser work: nothing may be launched.
const noBrowser = {
	browserType: {
		launch: async () => assert.fail("the browser was launched"),
		launchPersistentContext: async () => assert.fail("the browser was launched"),
	},
	executablePath: process.execPath,
};

async function withState(fn) {
	const stateDir = tempDir("trawl-abort-");
	try {
		return await fn(stateDir);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
}

async function withServer(routes, fn) {
	const server = await serve(routes);
	try {
		return await withState((stateDir) => fn(server, stateDir));
	} finally {
		await server.close();
	}
}

// --- before anything starts ---------------------------------------------------

test("an already-fired signal does no network or browser work and reserves no slot", async () => {
	await withState(async (stateDir) => {
		const origin = "http://abort.invalid";
		await assert.rejects(
			render(`${origin}/`, {
				...noBrowser,
				signal: AbortSignal.abort("stop"),
				stateDir,
				fetch: async () => assert.fail("a request was sent"),
			}),
			(err) => err instanceof AbortError && err.cause === "stop",
		);
		assert.ok(!existsSync(createBudgetStore({ stateDir }).statePathFor(origin)));
		assert.ok(!existsSync(path.join(stateDir, "pacing")));
	});
});

test("a signal that is not an AbortSignal is rejected before any work", async () => {
	await assert.rejects(
		render("http://abort.invalid/", {
			...noBrowser,
			signal: {},
			fetch: async () => assert.fail("a request was sent"),
		}),
		/signal expects an AbortSignal/,
	);
});

// --- pacing and Crawl-delay -----------------------------------------------------

async function recordRequest(origin, stateDir) {
	await createPacer({ origin, stateDir, minIntervalMs: 0 }).gate(async () => {});
}

test("a cancel during the pacing wait sends no request and frees the lock", async () => {
	await withServer({ "/": "<p>page" }, async (server, stateDir) => {
		await recordRequest(server.origin, stateDir);
		const { lockPath } = createPacer({ origin: server.origin, stateDir });
		await abortWhen(
			(signal) =>
				render(`${server.origin}/`, {
					...noBrowser,
					signal,
					stateDir,
					minIntervalMs: LONG_MS,
				}),
			() => existsSync(lockPath),
			"the pacing wait",
		);
		assert.deepEqual(server.hits, []);
		// A second process, not prepared to queue at all, takes it at once.
		execFileSync(process.execPath, [
			"--input-type=module",
			"-e",
			`import { createFileLock } from ${JSON.stringify(new URL("../src/state.mjs", import.meta.url).href)};
			const release = await createFileLock({ lockPath: ${JSON.stringify(lockPath)}, timeoutMs: 0, staleMs: 3600000 }).acquire();
			release();`,
		]);
	});
});

test("a cancel while queued for another holder's lock leaves that lock in place", async () => {
	await withServer({ "/": "<p>page" }, async (server, stateDir) => {
		await recordRequest(server.origin, stateDir);
		const { lockPath } = createPacer({ origin: server.origin, stateDir });
		const release = await createFileLock({
			lockPath,
			timeoutMs: 0,
			staleMs: LONG_MS * 10,
		}).acquire();
		try {
			const held = readFileSync(lockPath, "utf8");
			let queued = false;
			await abortWhen(
				(signal) => {
					const rendering = render(`${server.origin}/`, {
						...noBrowser,
						signal,
						stateDir,
					});
					delay(200).then(() => {
						queued = true;
					});
					return rendering;
				},
				() => queued,
				"the queue for the lock",
			);
			assert.equal(readFileSync(lockPath, "utf8"), held);
			assert.deepEqual(server.hits, []);
		} finally {
			release();
		}
	});
});

test("a cancel during the unpaced Crawl-delay sleep requests no page", async () => {
	const robots = "User-agent: *\nCrawl-delay: 60\n";
	await withServer({ "/robots.txt": robots, "/": "<p>page" }, async (server, stateDir) => {
		await abortWhen(
			(signal) =>
				render(`${server.origin}/`, {
					...noBrowser,
					signal,
					stateDir,
					pacing: false,
				}),
			() => server.count("/robots.txt") === 1,
			"robots.txt",
		);
		assert.equal(server.count("/"), 0);
	});
});

test("a cancel during the Crawl-delay wait before the page requests no page", browserOpts, async () => {
	const robots = "User-agent: *\nCrawl-delay: 60\n";
	await withServer({ "/robots.txt": robots, "/": "<p>page" }, async (server, stateDir) => {
		const { made, browserType } = trackedChromium();
		await abortWhen(
			(signal) =>
				render(`${server.origin}/`, { browserType, signal, stateDir }),
			() => made.length === 1,
			"the browser",
		);
		assert.equal(server.count("/robots.txt"), 1);
		assert.equal(server.count("/"), 0);
		assert.equal(made[0].isConnected(), false);
	});
});

// --- robots.txt -----------------------------------------------------------------

for (const [what, options] of [
	["paced", {}],
	["unpaced", { pacing: false }],
]) {
	test(`a cancel during the robots.txt request (${what}) rejects and requests no page`, async () => {
		const robots = hang();
		await withServer({ "/robots.txt": robots.route, "/": "<p>page" }, async (server, stateDir) => {
			await abortWhen(
				(signal) =>
					render(`${server.origin}/`, {
						...noBrowser,
						...options,
						signal,
						stateDir,
					}),
				() => server.count("/robots.txt") === 1,
				"robots.txt",
			);
			await within(robots.closed, "the robots.txt connection closing");
			assert.equal(server.count("/"), 0);
		});
	});
}

test("a cancel while the robots.txt body is arriving rejects and requests no page", async () => {
	const robots = hang({ headers: {}, body: "User-agent: *\n" });
	await withServer({ "/robots.txt": robots.route, "/": "<p>page" }, async (server, stateDir) => {
		let reading = false;
		await abortWhen(
			(signal) =>
				render(`${server.origin}/`, {
					...noBrowser,
					signal,
					stateDir,
					fetch: async (...args) => {
						const response = await fetch(...args);
						reading = true;
						return response;
					},
				}),
			() => reading,
			"the robots.txt headers",
		);
		assert.equal(server.count("/"), 0);
	});
});

// --- budget and cooldown ----------------------------------------------------------

test("a cancelled call still counts against the page budget", async () => {
	await withState(async (stateDir) => {
		const origin = "http://abort.invalid";
		let requested = false;
		await abortWhen(
			(signal) =>
				render(`${origin}/`, {
					...noBrowser,
					signal,
					stateDir,
					fetch: (url, init) => {
						requested = true;
						return new Promise((resolve, reject) => {
							init.signal.addEventListener("abort", () => reject(init.signal.reason));
						});
					},
				}),
			() => requested,
			"the robots.txt request",
		);
		const file = createBudgetStore({ stateDir }).statePathFor(origin);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).attempts.length, 1);
	});
});

test("a cancel after a 429 still leaves the cooldown on disk", browserOpts, async () => {
	const page = hang({ status: 429, headers: { "retry-after": "600" } });
	await withServer({ "/": page.route }, async (server, stateDir) => {
		const cooldown = createCooldownStore({ stateDir });
		const cooling = () => {
			try {
				cooldown.check(server.origin);
				return false;
			} catch (err) {
				return err instanceof CooldownError;
			}
		};
		await abortWhen(
			(signal) => render(`${server.origin}/`, { signal, stateDir }),
			cooling,
			"the 429 being recorded",
		);
		assert.ok(cooling());
	});
});

// --- the browser's own waits --------------------------------------------------------

const PAGE = "<p>page<script>window.ready = true</script>";

for (const [what, options] of [
	["the wait for a selector", { waitForSelector: "#never", timeout: LONG_MS }],
	["settle", { settle: LONG_MS }],
	["a click step", { click: "#never", timeout: LONG_MS }],
	["a click's waitFor", { click: { selector: "p", waitFor: "#never" }, timeout: LONG_MS }],
	["a scroll step", { scroll: "#never", timeout: LONG_MS }],
	["the pause after a scroll", { scroll: "bottom", settle: LONG_MS }],
	["a persistent profile", { waitForSelector: "#never", timeout: LONG_MS, profile: true }],
]) {
	test(`a cancel during ${what} rejects with the abort error`, browserOpts, async () => {
		await withServer({ "/": PAGE }, async (server, stateDir) => {
			const { profile, ...rest } = options;
			let loaded = false;
			await abortWhen(
				(signal) => {
					const rendering = render(`${server.origin}/`, {
						...rest,
						...(profile && { profileDir: path.join(stateDir, "profile") }),
						waitUntil: "load",
						signal,
						stateDir,
					});
					until(() => server.count("/") === 1, "the page request")
						.then(() => delay(1000))
						.then(() => {
							loaded = true;
						});
					return rendering;
				},
				() => loaded,
				what,
			);
		});
	});
}

test("an abort that a probe swallows still rejects", async () => {
	const controller = new AbortController();
	const page = {
		on: () => {},
		off: () => {},
		goto: async () => ({ status: () => 200 }),
		url: () => "file:///fixture",
		title: async () => "Fixture",
		// The challenge probe ignores this rejection.
		locator: () => ({
			count: async () => {
				controller.abort();
				throw new Error("Target page, context or browser has been closed");
			},
		}),
	};
	const context = { newPage: async () => page, close: async () => {} };
	await assert.rejects(
		render("file:///fixture", {
			format: "title",
			authCheck: false,
			executablePath: process.execPath,
			signal: controller.signal,
			browserType: {
				launch: async () => ({
					newContext: async () => context,
					close: async () => {},
				}),
			},
		}),
		AbortError,
	);
});

test("an abort during the launch still closes the browser it produces", async () => {
	const events = [];
	let finishLaunch;
	let launching = false;
	const browserType = {
		launch: () => {
			launching = true;
			return new Promise((resolve) => {
				finishLaunch = () =>
					resolve({
						newContext: async () => ({
							newPage: async () => assert.fail("a page was opened"),
							close: async () => events.push("context.close"),
						}),
						close: async () => events.push("browser.close"),
					});
			});
		},
	};
	const controller = new AbortController();
	const rendering = render("file:///fixture", {
		browserType,
		executablePath: process.execPath,
		signal: controller.signal,
	});
	await until(() => launching, "the launch");
	controller.abort();
	finishLaunch();
	await assert.rejects(rendering, AbortError);
	assert.deepEqual(events, ["context.close", "browser.close"]);
});

test("a cancel with --har-redact leaves no unredacted HAR", browserOpts, async () => {
	const stuck = hang();
	const html = '<p>page<script>fetch("/stuck")</script>';
	await withServer({ "/": html, "/stuck": stuck.route }, async (server, stateDir) => {
		const har = path.join(stateDir, "trace.har");
		const secret = "s3cret-session-value";
		await abortWhen(
			(signal) =>
				render(`${server.origin}/`, {
					signal,
					stateDir,
					har,
					harRedact: true,
					timeout: LONG_MS,
					cookies: [{ name: "session", value: secret, url: server.origin }],
				}),
			() => server.count("/stuck") === 1,
			"the stuck subresource",
		);
		const check = () => {
			if (!existsSync(har)) return;
			const text = readFileSync(har, "utf8");
			assert.ok(!text.includes(secret), "the HAR carries the cookie");
		};
		check();
		// Nothing is written after the render has rejected.
		await delay(1000);
		check();
	});
});

test("negative control: a signal that never fires changes nothing", browserOpts, async () => {
	await withServer({ "/": "<title>t</title><p>page" }, async (server, stateDir) => {
		const options = { stateDir, scroll: "bottom" };
		const plain = await render(`${server.origin}/`, options);
		const signalled = await render(`${server.origin}/`, {
			...options,
			signal: new AbortController().signal,
		});
		assert.deepEqual(signalled, plain);
	});
});

// --- MCP ------------------------------------------------------------------------------

test("a cancelled MCP call closes the browser, and the server answers the next one", browserOpts, async () => {
	const stuck = hang();
	await withServer({ "/stuck": stuck.route, "/ok": "<p>still here" }, async (server, stateDir) => {
		const { made, browserType } = trackedChromium();
		const errors = [];
		const inflight = new Set();
		const mcp = await createServer({
			inflight,
			render: (url, options) =>
				render(url, { ...options, browserType, stateDir }).catch((err) => {
					errors.push(err);
					throw err;
				}),
		});
		const client = new Client({ name: "test", version: "0" });
		const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
		await mcp.connect(serverSide);
		await client.connect(clientSide);
		try {
			const controller = new AbortController();
			const call = client.callTool(
				{
					name: "fetch_page",
					arguments: { url: `${server.origin}/stuck`, timeout_ms: LONG_MS },
				},
				undefined,
				{ signal: controller.signal },
			);
			const cancelled = assert.rejects(call);
			await until(() => server.count("/stuck") === 1, "the page request");
			controller.abort();
			await cancelled;
			await within(stuck.closed, "the page connection closing");
			await until(() => inflight.size === 0, "the cancelled call to finish");
			assert.equal(made[0].isConnected(), false);
			assert.equal(errors[0]?.name, "AbortError");

			const next = await client.callTool({
				name: "fetch_page",
				arguments: { url: `${server.origin}/ok` },
			});
			assert.ok(!next.isError, JSON.stringify(next.content));
			assert.match(next.content[0].text, /still here/);
		} finally {
			await client.close();
		}
	});
});

test("drain waits for calls in flight, but no longer than the grace period", async () => {
	assert.equal(await drain(new Set([delay(10)]), PROMPT_MS), true);
	assert.equal(await drain(new Set([new Promise(() => {})]), 20), false);
});

// Every descendant of `pid`, from `ps` (Linux and macOS).
function descendants(pid) {
	const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number));
	const found = [];
	for (const queue = [pid]; queue.length > 0; ) {
		const parent = queue.pop();
		for (const [child, ppid] of rows) {
			if (ppid === parent) {
				found.push(child);
				queue.push(child);
			}
		}
	}
	return found;
}

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("closing stdin during a render ends the server and its browser", browserOpts, async () => {
	const stuck = hang();
	await withServer({ "/stuck": stuck.route }, async (server, stateDir) => {
		const bin = binLink("trawl-abort-bin-");
		const child = spawn(bin.link, ["mcp"], {
			stdio: ["pipe", "ignore", "pipe"],
			env: {
				...process.env,
				TRAWL_STATE_DIR: stateDir,
				TRAWL_EXECUTABLE_PATH: browserExecutablePath,
			},
		});
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const exited = new Promise((resolve) => child.on("exit", resolve));
		try {
			for (const message of [
				{
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-06-18",
						capabilities: {},
						clientInfo: { name: "test", version: "0" },
					},
				},
				{ method: "notifications/initialized" },
				{
					id: 2,
					method: "tools/call",
					params: {
						name: "fetch_page",
						arguments: { url: `${server.origin}/stuck`, timeout_ms: LONG_MS },
					},
				},
			]) {
				child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
			}
			await until(() => server.count("/stuck") === 1, `the page request ${stderr}`);
			const browser = descendants(child.pid);
			assert.ok(browser.length > 0, "found no browser process");
			child.stdin.end();
			assert.equal(await within(exited, "the server exiting"), 0, stderr);
			await within(stuck.closed, "the page connection closing");
			await until(() => !browser.some(alive), "the browser processes to exit");
		} finally {
			child.kill("SIGKILL");
			bin.cleanup();
		}
	});
});
