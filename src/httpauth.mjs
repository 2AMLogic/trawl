// HTTP Basic authentication for one fetch (#245).
//
// The credential is one `{ username, password }` pair. The CLI reads it from
// a file or stdin (`--http-auth-file`), the library takes it as `httpAuth`
// and both MCP tools as `http_auth`; argv is never where it goes. Nothing
// here stores it or repeats it: every diagnostic is fixed text, and the
// validated pair is a fresh object, so a caller cannot widen where it goes
// by adding keys (the renderer binds it to the URL's own origin).

// Control characters (C0 and DEL). A browser's own sign-in prompt cannot
// produce them, and in a credential file they mean the wrong file was read.
const CONTROL = /[\u0000-\u001f\u007f]/;

// The parts of `value` as a new `{ username, password }`, or an Error whose
// message names the part at fault and never its content.
//
//   - `username` and `password` are strings; either may be empty, but not
//     both (nothing to supply).
//   - Neither holds a control character.
//   - `username` holds no ":" — HTTP Basic splits the pair at the first
//     colon (RFC 7617), so a colon there cannot be sent as meant.
//
// Pure, so the CLI, the MCP server and `render()` preflight the same way,
// before any request or browser work. `label` names the option in a message.
export function normalizeHttpAuth(value, label = "httpAuth") {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} expects { username, password }`);
	}
	const { username, password } = value;
	for (const [part, text] of [
		["username", username],
		["password", password],
	]) {
		if (typeof text !== "string") {
			throw new Error(`${label}: ${part} must be a string`);
		}
		if (CONTROL.test(text)) {
			throw new Error(`${label}: ${part} contains a control character`);
		}
	}
	if (username === "" && password === "") {
		throw new Error(`${label} needs a username or a password`);
	}
	if (username.includes(":")) {
		throw new Error(
			`${label}: username must not contain ":" (HTTP Basic splits the pair at the first colon)`,
		);
	}
	return { username, password };
}

// The `Authorization` header value for the pair: the `Basic` token of
// RFC 7617, the username and password joined at a colon and base64-encoded
// as UTF-8 — the same bytes Chromium sends on the page request (checked
// against Chrome Headless Shell 160), so the two requests match.
export function basicAuthorization({ username, password }) {
	return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

// The credential in `--http-auth-file`: the file's (or stdin's) first line as
// `username:password`, with surrounding whitespace ignored. The text after the
// first colon is the password, colons included; no colon means an empty one.
// `label` names the flag in an error, which never quotes the text.
export function parseHttpAuthText(text, label = "--http-auth-file") {
	const line = String(text ?? "").split(/\r?\n/, 1)[0].trim();
	if (line === "") {
		throw new Error(`${label}: no credentials (expected "username:password" on the first line)`);
	}
	const at = line.indexOf(":");
	return normalizeHttpAuth(
		{
			username: at === -1 ? line : line.slice(0, at),
			password: at === -1 ? "" : line.slice(at + 1),
		},
		label,
	);
}
