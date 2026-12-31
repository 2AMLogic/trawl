// trawl's own version, for `--version`, the MCP server info and the default
// User-Agent.
//
// Read as a file rather than `import ... with { type: "json" }`: `engines`
// allows any Node >= 22, and the releases before 22.12 treat a JSON import as
// experimental and print an ExperimentalWarning. trawl should put nothing on
// stderr just for knowing its version.

import { readFileSync } from "node:fs";

// Throws if package.json cannot be read or parsed; a caller that can do without
// the exact version catches that itself.
export function packageVersion() {
	return JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	).version;
}
