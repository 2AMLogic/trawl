import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultUserAgent } from "../src/render.mjs";
import { packageVersion } from "../src/version.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

test("packageVersion() is the version in package.json", () => {
	assert.equal(packageVersion(), version);
});

test("the default User-Agent carries the package version", async () => {
	assert.equal(
		await defaultUserAgent(),
		`trawl/${version} (+https://github.com/2AMLogic/trawl)`,
	);
});

test("without a package.json the helper throws and the User-Agent says 0", () => {
	// A copy of src/ with no package.json beside it, run in its own process.
	const dir = mkdtempSync(path.join(tmpdir(), "trawl-version-"));
	try {
		cpSync(path.join(ROOT, "src"), path.join(dir, "src"), { recursive: true });
		symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
		const url = (name) => JSON.stringify(pathToFileURL(path.join(dir, "src", name)).href);
		const script = `
			const { packageVersion } = await import(${url("version.mjs")});
			const { defaultUserAgent } = await import(${url("render.mjs")});
			let code;
			try { packageVersion(); } catch (err) { code = err.code; }
			console.log(JSON.stringify([code, await defaultUserAgent()]));
		`;
		const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
			encoding: "utf8",
		});
		assert.deepEqual(JSON.parse(out), [
			"ENOENT",
			"trawl/0 (+https://github.com/2AMLogic/trawl)",
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
