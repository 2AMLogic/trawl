// Tests for the shared spawn helpers' contract around timeouts and signal
// kills. A child killed by a signal must not collapse to `code: 0` — that made
// a hung `trawl` indistinguishable from a clean run (issue #122), letting the
// hang burn the 60s cap and still pass. `runBin` gained the contract in PR
// #129; `runCli` has the same one, exercised by spawning `node <entry>` with
// `entry` injected as `-e` (so the script text moves into `args`).
//
// And for `fakeProfileFs`, whose mkdir has to answer the way a recursive one
// does: `trawl login` and `trawl cookies import` chmod whatever that return
// value names, so a double that named a directory it never made would let an
// unconditional chmod pass as correct.

import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeProfileFs, runBin, runCli } from "./helpers.mjs";

test("fakeProfileFs: an ancestor is missing only when named, and mkdir reports only what it creates", () => {
	const profile = "/tmp/here/gone/deeper/profile";
	const fs = fakeProfileFs(profile, { missing: ["/tmp/here/gone", "/tmp/here/gone/deeper"] });
	assert.equal(fs.deps.existsSync(profile), false);
	assert.equal(fs.deps.existsSync("/tmp/here/gone"), false);
	assert.equal(fs.deps.existsSync("/tmp/here"), true);
	// Created: the path comes back, and exists from here on.
	const options = { recursive: true, mode: 0o700 };
	assert.equal(fs.deps.mkdirSync("/tmp/here/gone", options), "/tmp/here/gone");
	assert.equal(fs.deps.existsSync("/tmp/here/gone"), true);
	// Already there: nothing was created, which a recursive mkdir reports as undefined.
	assert.equal(fs.deps.mkdirSync("/tmp/here/gone", options), undefined);
	assert.deepEqual(fs.exists, [profile, "/tmp/here/gone", "/tmp/here", "/tmp/here/gone"]);
	assert.deepEqual(fs.mkdir, [
		["/tmp/here/gone", options],
		["/tmp/here/gone", options],
	]);
});

test("a child killed by the timeout reports code 124 and its signal", async () => {
	const r = await runBin(
		process.execPath,
		["-e", "setInterval(() => {}, 60000)"],
		{},
		{ timeout: 500 },
	);
	assert.equal(r.code, 124);
	assert.equal(r.signal, "SIGTERM");
});

test("a clean exit still resolves with code 0 and no signal", async () => {
	const r = await runBin(
		process.execPath,
		["-e", "process.exit(0)"],
		{},
		{ timeout: 10000 },
	);
	assert.equal(r.code, 0);
	assert.equal(r.signal, null);
});

test("real exit codes, stdout and stderr round-trip unchanged", async () => {
	const r = await runBin(
		process.execPath,
		["-e", "console.log('out'); console.error('err'); process.exit(3)"],
		{},
		{ timeout: 10000 },
	);
	assert.equal(r.code, 3);
	assert.equal(r.signal, null);
	assert.equal(r.stdout.trim(), "out");
	assert.equal(r.stderr.trim(), "err");
});

test("runCli: a child killed by the timeout reports code 124 and its signal", async () => {
	const r = await runCli(
		["setInterval(() => {}, 60000)"],
		{},
		{ entry: "-e", timeout: 500 },
	);
	assert.equal(r.code, 124);
	assert.equal(r.signal, "SIGTERM");
});

test("runCli: a clean exit still resolves with code 0 and no signal", async () => {
	const r = await runCli(
		["process.exit(0)"],
		{},
		{ entry: "-e", timeout: 10000 },
	);
	assert.equal(r.code, 0);
	assert.equal(r.signal, null);
});

test("runCli: real exit codes, stdout and stderr round-trip unchanged", async () => {
	const r = await runCli(
		["console.log('out'); console.error('err'); process.exit(3)"],
		{},
		{ entry: "-e", timeout: 10000 },
	);
	assert.equal(r.code, 3);
	assert.equal(r.signal, null);
	assert.equal(r.stdout.trim(), "out");
	assert.equal(r.stderr.trim(), "err");
});
