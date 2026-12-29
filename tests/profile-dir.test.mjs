// A fetch that first creates a `--profile` directory makes it as private as
// `trawl login` and `trawl cookies import` do (#285). The library tests stand
// in for the browser through render()'s undocumented `browserType`, so only
// the last test needs Chromium; it fetches through a symlinked bin.

import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { markerIgnoredReason, profileBrowser } from "../src/browser.mjs";
import { runLogin } from "../src/cli.mjs";
import { render } from "../src/render.mjs";
import {
	binLink,
	browserExecutablePath,
	browserOpts,
	runBin,
	serve,
	tempDir,
} from "./helpers.mjs";

process.env.TRAWL_STATE_DIR = tempDir("trawl-state-");

// POSIX mode bits; Windows has none.
const posix = { skip: process.platform === "win32" && "needs POSIX modes" };

const mode = (dir) => statSync(dir).mode & 0o777;

async function withUmask(mask, run) {
	const old = process.umask(mask);
	try {
		return await run();
	} finally {
		process.umask(old);
	}
}

// A temp directory holding a 0751 ancestor, and two levels below it that do
// not exist yet.
function fixture() {
	const dir = tempDir("trawl-profile-dir-");
	const base = join(dir, "base");
	mkdirSync(base);
	chmodSync(base, 0o751);
	const parent = join(base, "parent");
	const profile = join(parent, "profile");
	const cleanup = () => {
		// A failing run can leave directories nothing can be removed from.
		for (const p of [parent, profile]) if (existsSync(p)) chmodSync(p, 0o700);
		rmSync(dir, { recursive: true, force: true });
	};
	return { dir, base, parent, profile, cleanup };
}

// render() against a stub browser that records, at launch time, the modes of
// `dirs` — so "private before the browser starts" is what is asserted.
async function renderWithStub(dirs, options) {
	let atLaunch;
	const page = {
		on: () => {},
		off: () => {},
		mainFrame: () => null,
		url: () => "file:///fixture",
		title: async () => "Fixture",
		waitForTimeout: async () => {},
		goto: async () => ({ status: () => 200 }),
	};
	const browserType = {
		launchPersistentContext: async () => {
			atLaunch = dirs.map(mode);
			return {
				addCookies: async () => {},
				newPage: async () => page,
				close: async () => {},
			};
		},
	};
	await render("file:///fixture", {
		format: "title",
		waitUntil: "load",
		authCheck: false,
		pacing: false,
		executablePath: process.execPath,
		browserType,
		...options,
	});
	return atLaunch;
}

const COOKIE = { name: "a", value: "b", domain: "example.com", path: "/", expires: -1, httpOnly: false, secure: false };

for (const mask of [0o022, 0o002, 0o177]) {
	for (const cookies of [undefined, [COOKIE]]) {
		const label = `umask ${mask.toString(8).padStart(4, "0")}${cookies ? ", with cookies" : ""}`;
		test(`render({ profileDir }) creates each missing level 0700 before launch (${label})`, posix, async () => {
			const { base, parent, profile, cleanup } = fixture();
			try {
				const atLaunch = await withUmask(mask, () =>
					renderWithStub([base, parent, profile], { profileDir: profile, cookies }),
				);
				assert.deepEqual(atLaunch, [0o751, 0o700, 0o700]);
				assert.deepEqual([base, parent, profile].map(mode), [0o751, 0o700, 0o700]);
			} finally {
				cleanup();
			}
		});
	}
}

test("render({ profileDir }) leaves an existing profile's mode alone", posix, async () => {
	const { base, parent, profile, cleanup } = fixture();
	try {
		mkdirSync(profile, { recursive: true });
		chmodSync(parent, 0o750);
		chmodSync(profile, 0o755);
		for (const mask of [0o022, 0o002, 0o177]) {
			const atLaunch = await withUmask(mask, () =>
				renderWithStub([base, parent, profile], { profileDir: profile }),
			);
			assert.deepEqual(atLaunch, [0o751, 0o750, 0o755]);
		}
	} finally {
		cleanup();
	}
});

test("render({ profileDir }) on a file fails before the browser is launched", async () => {
	const dir = tempDir("trawl-profile-dir-");
	const file = join(dir, "profile");
	writeFileSync(file, "");
	try {
		await assert.rejects(
			renderWithStub([], { profileDir: file }),
			{ code: "EEXIST" },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a profile a fetch created under umask 0002 accepts login's browser marker", posix, async () => {
	const { dir, profile, cleanup } = fixture();
	// launchableBrowser goes by name and exec bit; it is never run.
	const chrome = join(dir, "chrome");
	writeFileSync(chrome, "");
	chmodSync(chrome, 0o755);
	try {
		await withUmask(0o002, async () => {
			await renderWithStub([], { profileDir: profile });
			const warnings = [];
			const code = await runLogin(["https://example.com", "--profile", profile], {
				env: {},
				stdout: () => {},
				stderr: (s) => warnings.push(s),
				waitForUser: async () => {},
				resolveHeadedExecutablePath: () => chrome,
				launchPersistentContext: async () => ({
					newPage: async () => ({ goto: async () => {} }),
					close: async () => {},
				}),
			});
			assert.equal(code, 0);
			assert.doesNotMatch(warnings.join(""), /warning/);
		});
		assert.equal(markerIgnoredReason(profile), null);
		// The temp directory itself may be reached through a symlink.
		assert.equal(profileBrowser(profile), realpathSync(chrome));
	} finally {
		cleanup();
	}
});

test("the bin's --profile fetch creates each missing level 0700", { skip: posix.skip || browserOpts.skip }, async () => {
	const server = await serve({ "/": "<title>Profiled</title><p>hi</p>" });
	// Linked before any umask applies: under 0177 its directory is unusable.
	const bin = binLink();
	try {
		for (const mask of [0o022, 0o002, 0o177]) {
			const { base, parent, profile, cleanup } = fixture();
			try {
				const result = await withUmask(mask, () =>
					runBin(
						bin.link,
						[`${server.origin}/`, "--profile", profile, "-f", "title"],
						{ TRAWL_EXECUTABLE_PATH: browserExecutablePath },
					),
				);
				assert.equal(result.code, 0, result.stderr);
				assert.equal(result.stdout.trim(), "Profiled");
				assert.deepEqual([base, parent, profile].map(mode), [0o751, 0o700, 0o700]);
			} finally {
				cleanup();
			}
		}
	} finally {
		bin.cleanup();
		await server.close();
	}
});
