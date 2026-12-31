# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Markdown writes a formula once, and keeps its structure (#283).** A KaTeX
  formula came out two or three times over, a MathML fraction `a/b` came out
  as `ab`, and Readability dropped MathJax 3 formulas altogether. `-f markdown`
  now writes a formula's TeX source as `$...$`, or `$$...$$` for display maths.
  MathML without TeX becomes inline code such as `(a+b)/c`, `x^2`, `x_i` or
  `√(y)`; the README lists the forms. The HTML drawing beside the MathML is
  left out. This applies with and without Readability, with `--selector`, in
  open shadow roots and in included frames. `-f text` and `-f html` are
  unchanged.
- **Markdown writes relative links and image addresses as absolute ones without
  Readability too (#279).** With `--no-readability`, and when Readability finds
  no article, `[Guide](../guide.html)` came out as written, which names nothing
  away from its page. It is now resolved against the URL reached after
  redirects, the page's `<base href>`, or an included frame's own address, as
  the Readability path already did. That covers `--selector`, table rows, open
  shadow roots and `--include-frames`. A `#fragment` stays unless a
  `<base href>` points it elsewhere; `mailto:`, `tel:`, other absolute
  addresses and unparseable ones are left as written; `data:` addresses are
  still omitted.
- **Markdown keeps the shape of definition lists and `<details>` blocks
  (#279).** `<summary>Heading</summary>body text` came out as `Headingbody
  text`, and a definition list's terms looked like its definitions. A summary
  or term is now a bold paragraph and a definition a list item, with and
  without Readability, in included frames and when selected directly with
  `--selector`. In a pipe-table cell a definition follows a colon:
  `**Term** : Definition`.
- **Markdown keeps superscripts, subscripts, strikethrough and checkbox state
  (#269).** `10<sup>6</sup>` came out as `106`, a struck-out old price read
  like the new one, and a finished task looked like an open one. `-f markdown`
  now writes `<sup>` and `<sub>` tags, `~~text~~` for `<del>`, `<s>` and
  `<strike>` (a `<del>` tag where tildes would not parse), and `[x]` or `[ ]`
  before a list item with a checkbox, from the box's live `checked` state —
  with and without Readability, in table cells and in included frames. Inline
  code containing these elements becomes a `<code>` tag and keeps footnote
  links. Directly selected tasks and marks keep their notation. `-f text` and
  `-f html` are unchanged.

### Added

- **An MCP client can turn off Readability: `no_readability` on `fetch_page`
  (#287).** With `format: "markdown"`, `true` converts the page, or the
  `selector`'s match, as it is, like the CLI's `--no-readability`; it defaults
  to false. A `result_id` answers only a call with the same setting, and
  `fetch_links` is unchanged.
- **An MCP client can read the rest of a truncated result: `offset` and
  `result_id` on `fetch_page` (#271) and `fetch_links` (#278).** A truncated
  reply names the total length and the exact next call, and the same facts are
  in `_meta.paging`. Joining parts from a retained page reproduces the
  extracted content exactly; lengths and offsets count UTF-16 code units. A
  link list, from `fetch_links` or `fetch_page` with `format: "links"`, is
  read by link: offsets are zero-based link indices, each part holds whole
  `href<TAB>text` records, and joining the parts with newlines gives the whole
  list. A single record longer than the budget is a tool error that gives its
  length. A `result_id` answers only the tool and arguments it came from. The
  server holds up to 16 results in memory. Content, final URLs
  and omitted iframe URLs or labels share a 5,000,000-unit limit. A retained continuation uses no render, request or
  page-budget slot. A missing result is fetched again under the usual budget,
  pacing, cooldown and `robots.txt` rules. The reply flags the reload and
  gives a restart ID if it kept the new snapshot. For a result too large to
  retain, each part needs a fresh render and may differ.
  **Changed for existing clients** — the truncation notice is now a second
  content item with the load notices, and `content[0]` holds only page content
  or whole link records. A link list whose first record does not fit is now a
  tool error, not an empty reply with a notice.
- **Pages say when their iframes were not read, and can include them:
  `--include-frames`, `{ includeFrames: true }` and MCP `include_frames`
  (#255).** `-f text`, `-f markdown` and `-f html` read the page's own
  document, so a page that put its document, form or viewer in an iframe
  came back looking nearly empty with nothing to say so. When the page shows
  an iframe with text in it — a visible frame, not a hidden or 1×1 helper,
  not an empty one, and not one outside `--selector` — the CLI now prints
  one line on stderr naming each such frame and how to ask for its text;
  stdout is unchanged, byte for byte. `render()` returns the URLs or
  inline labels as `framesOmitted` on every `text`, `markdown` and `html` result (`[]`
  without any), and MCP `fetch_page` carries the list in
  `_meta.framesOmitted` and the advisory in its notice item, after the page
  text. `--include-frames`, `{ includeFrames: true }` or `include_frames:
  true` reads those frames in for `text` and `markdown`: each frame's text
  follows the page's own, in the order of the page's `<iframe>` elements,
  under a `--- frame: <url> ---` line, and the frames read leave the list
  and the notice. For `data:` URLs the notice, metadata and heading use a
  numbered label such as `data: (iframe 1)` that leaves out the document.
  `--selector` includes frames in open shadow roots inside the selection.
  The frames are the ones the page already loaded, read as
  they stand: no request is made for a frame beyond the ones the page made
  itself, so pacing, the page budget, `robots.txt` and cooldowns are
  untouched, and a frame that fails to load or vanishes never fails the
  page's read. `-f html` keeps its serialization and only reports; `-f
  links`, `-f title` and `fetch_links` do not look at frames.
- **HTTP Basic auth for one fetch: `--http-auth-file`, `{ httpAuth }` and MCP
  `http_auth` (#245).** A site that answers `401` with a
  `WWW-Authenticate: Basic` challenge can now be read. The CLI reads
  `username:password` from a file or from stdin (`-`), so the password never
  goes in argv; the library takes `{ httpAuth: { username, password } }` and
  both MCP tools take `http_auth`. The credential is bound to the origin of
  the URL asked for and is sent only when that origin asks for it — the first
  request goes without it, as a browser's does — so a redirect to another
  origin, or a subresource loaded from one, gets nothing, on any retry. The
  `robots.txt` request to the same origin follows the same rule, so a
  `robots.txt` behind the same Basic auth is read and its rules and
  `Crawl-delay` apply. Nothing is stored — not in a browser profile, the
  cookie store or the state directory — and a later fetch without the
  credential is challenged again. When the credentialed origin answers `401`
  to the credentialed request, `render()` rejects with the new exported
  `AuthRejectedError`, the CLI exits with the new **exit code 6** and nothing
  on stdout, and an MCP tool call returns an error, whether or not the `401`
  page has a sign-in form. A `401` that did not reject supplied credentials
  is unchanged. trawl's own output never contains the password or its
  `Authorization` value; an unredacted `--har` can, since the later
  same-origin requests carry the header up front: `--http-auth-file` with
  `--har` warns, and `--har-redact` blanks the value. Digest, NTLM and
  Negotiate are not supported.
- **`render()` takes a `signal` to cancel a call (#233).** Aborting it ends
  the pacing, `Crawl-delay`, `robots.txt`, navigation, selector, settle, click
  and scroll waits, closes the browser, and rejects with the new exported
  `AbortError`. No request starts after the abort, and an already-fired
  signal does no network or browser work and reserves no budget slot. A slot
  already reserved stays counted and a block already seen still starts its
  cooldown.
- **MCP results report the HTTP status, the final URL and a downgraded wait
  (#232).** The renderer always returned all three; the MCP layer dropped
  them, so a `404` or `500` page, a `429` or `503` served while trawl put the
  origin on a cooldown, a page reached by redirect, and a page read after the
  `networkidle` wait timed out all came back looking like an ordinary page.
  `fetch_page` and `fetch_links` now return `status`, `finalUrl` and
  `waitUntilFallback` in `_meta` on every successful result, beside
  `scrollsPerformed`. When the status is 400 or higher, the final URL differs
  from the requested one (ignoring URL spelling and the fragment), or the
  wait was downgraded, a second text item after the page text says so, for
  the clients that never show `_meta` to the model. The page text is
  unchanged and still first; an error page is still returned as content and
  never as a tool error; the notice is not cut by `TRAWL_MCP_MAX_CHARS`; a
  plain page returns a single content item, as before.

### Fixed

- **A fetch no longer prints an `ExperimentalWarning` on Node 22.0 to 22.11
  (#282).** Building the default User-Agent imported `package.json` as a JSON
  module, which those releases announce on stderr, so it appeared on any CLI,
  library or MCP fetch that did not set its own user agent, and on `trawl
  cookies import`. The version is now read from the file, as `--version` and
  the MCP server already did.
- **A fetch creates a missing profile directory as privately as `trawl login`
  does (#285).** `--profile`, `$TRAWL_PROFILE_DIR` and `render(url,
  { profileDir })` created it with the process umask, so a directory holding
  cookies could be readable by others, or writable by the group, which also
  made later fetches ignore the browser `trawl login` recorded there. Under a
  umask such as `0177`, a nested profile could not be created at all. The
  profile and every missing ancestor are now `0700` whatever the umask.
  Existing directories keep their modes; to tighten a profile an earlier fetch
  created, run `chmod 700` on it.
- **`-f markdown` leaves inline `data:` payloads out (#270).** An image or
  link with a `data:` address was copied in full, so one small logo could add
  thousands of characters and push the page's own text past the MCP character
  limit. The address is now written as `data:omitted`: an image keeps its alt
  text and title (`![Logo](data:omitted)`) and a link keeps its text. Other
  addresses are unchanged, as is `-f html`. The same applies with and without
  Readability and to frames read with `--include-frames`. An inline image
  keeps its marker even with a filename in its title or a higher-density
  `srcset` candidate. A directly selected `data:` image also keeps its alt
  text and marker in HTML and XHTML documents.
- **`-f markdown` keeps code blocks written with a plain `<pre>` (#268).**
  Only a `<pre>` whose first child was `<code>` was fenced; any other, which
  is how many manuals and syntax highlighters write one, came out as prose
  full of Markdown escapes. Every `<pre>` outside a multi-cell table is now a
  fenced block with its spacing and characters unchanged, with or without
  Readability, including one named by `--selector`. Highlighter markup leaves
  only its text, `<br>` and line-per-`<div>` markup break lines, a block
  holding backtick fences gets a longer fence, and the language is kept from
  a `language-*` or `highlight-source-*` class on the block, its `<code>` or
  its parent. Article extraction no longer drops highlighter spans such as
  comments from a block with no `<code>`. In a pipe-table cell, which cannot
  hold a fence, a block is inline code on one line. Buttons and hidden
  elements inside a block are left out. A `text/plain` page or frame, which a
  browser shows as a `<pre>`, is now a fenced block too, not escaped prose.
- **`-f markdown` keeps tables (#254).** Every table became one paragraph per
  cell, so rows and columns could not be recovered. A table is now a pipe
  table with the same rows and columns, on both the Readability and the
  `--no-readability` path, and its cells keep their links and inline code.
  Rows follow browser table order, with foot rows after the body.
  The first row is the header when it is in a `<thead>` or all `<th>`; a
  table without one gets the empty header row Markdown requires. A `<br>` or
  a block element in a cell is joined onto the cell's one line. Escaped pipes
  stay within the cell, including in nested tables and links. Inline code
  containing a backslash immediately before a pipe uses a `<code>` tag with
  character references to preserve the literal text and the following cells.
  A `colspan` or `rowspan` cell sits in its first row and column and
  leaves the cells it spans empty. A rowspan stops at the end of its row group,
  and `rowspan="0"` covers the rest of that group. A `<caption>` becomes a
  paragraph even for a table with no rows or a single cell. A nested table
  fits on one line inside its cell, and a table with one row and one column
  is unwrapped.
  Readability still drops tables it takes for layout. With `--no-readability`,
  a `--selector` naming a `table`, `tbody` or `tr` keeps rows and sections
  grouped by their original table, each with its own header. Selected rows
  retain their table's width and the original position of every cell. A
  `colspan` is capped at 1000, as browsers do. The same Markdown conversion
  applies to frames read with `--include-frames`.
  Fenced code blocks keep their language tag on the Readability path
  (` ```js `), which Readability stripped with the rest of the class
  attributes.
- **A URL that is a download — a CSV, anything sent as an attachment, a PDF in
  the headless shell — fails with a clear error (#256).** `trawl <pdf-url>` used to fail with the
  browser's own `page.goto: Download is starting` and a call log in raw
  terminal colour codes, naming neither the URL nor a way to get the file, so
  an agent could simply retry and spend the origin's page budget. A
  download, directly or after a redirect, now fails with one sentence giving
  the content type, the size when the server declares it (left out when it
  does not, never `0` or `undefined`) and the HTTP status when it is an
  error. It suggests fetching the file directly or opening a local file in
  place. The message omits URLs, including private redirect destinations,
  and `DownloadError.url` holds the resolved URL. `render()` rejects with the new
  exported `DownloadError`, the CLI exits with the new **exit code 7** with
  nothing on stdout and any `--output` file untouched, and both MCP tools
  return the same message as a tool error. No download file is saved: the
  browser now refuses downloads outright, where it used to write the file to
  a temporary directory for the life of the run. The HTTP cache of a
  `--profile` can still keep a cacheable response body, as for any page. A
  full Chrome/Chromium opens an inline PDF in its viewer, so that run
  succeeds. A `403`, or a `401` that
  rejected the supplied `httpAuth`, is still a `BlockedError` (exit 22) or an
  `AuthRejectedError` (exit 6) when the denial comes as a download, as it is
  for an HTML one. Downloads started by `--click` steps and turning a PDF
  into text are out of scope.
- **The MCP server stops a render when the call is cancelled or the client
  disconnects (#233).** A cancelled tool call used to run on until it finished
  or timed out, with its browser open and possibly still to request the page.
  `notifications/cancelled` now stops the render and closes its browser, and
  closing stdin cancels every call in progress and exits once their browsers
  have closed, waiting at most 10 seconds.
- **A truncated MCP link list is cut after a whole link (#229).** When the
  output of `fetch_links`, or of `fetch_page` with `format: "links"`, ran
  past the character budget, the server cut it at a fixed position, which
  could take the end off the last URL and leave one that still looked whole
  but was never on the page. The list is now cut after the last link that
  fits whole, and the notice counts the links ("links 0 to 3 of 10") instead
  of advising a `fetch_links` caller to use `fetch_links`; the rest can be
  read with `offset` and `result_id` (#278, above). A link whose text runs
  over several lines counts once and is never cut mid-text. Truncated
  page text no longer ends in half of a surrogate pair, such as an emoji
  split at the budget. Output within the budget, the default budget and
  `TRAWL_MCP_MAX_CHARS` are unchanged. Library callers of `render()` with
  `format: "links"` now also receive `links`, the records `body` was joined
  from.
- **Text, HTML and Markdown include content inside web components (#253).**
  A page built on open shadow roots came out next to empty in `-f text`,
  `-f html` and `-f markdown` — a component printed as an empty element, with
  no warning and exit code 0 — while `-f links`, whose CSS engine pierces
  open roots, saw its links. The three formats now print the page as it is
  displayed: an open shadow root's content stands in for its host, and each
  `<slot>` shows the nodes assigned to it, or its fallback content when none
  are, so nested components work and slotted light DOM appears exactly once,
  at the slot. Light children assigned to no slot are not printed, since they
  are not rendered. Text and Markdown keep visible content inside
  `display: contents` wrappers in shadow roots. Hidden elements and
  `<script>`/`<style>` text stay out of text and Markdown output. `--selector`
  works for an element that contains a component, for the host itself and for
  an element inside an open shadow root. A closed shadow root is not read: its
  content is not reachable, and its host prints with its light DOM only. A
  page with no open shadow root still uses the ordinary DOM for extraction.
  The `-f links` order and output are unchanged, a `--screenshot` taken
  in the same run still shows the page as rendered, and a shadow-root page
  with a strict CSP — `require-trusted-types-for 'script'` included — still
  extracts in text and HTML. MCP `fetch_page` returns the same content, and
  so do frames read with `--include-frames`; a frame whose text is all inside
  web components is now reported.

## [0.6.0] - 2026-12-24

Loopback origins (`localhost`, `127.0.0.0/8`, `[::1]`) are now exempt from
the page budget and the 3,000 ms default pacing floor, and `robots.txt`
rule matching normalises percent-encoding per RFC 9309 §2.2.2. Scoped link
extraction (`-f links`, MCP `fetch_links`) now handles selector lists,
direct anchor matches and Playwright capture selectors in document order,
the Linux browser lookup follows `XDG_CACHE_HOME`, and the CLI validates
load, `login`, `mcp` and cURL `--option=value` flags up front.

### Changed

- **Loopback origins are exempt from the page budget and the default pacing
  floor (#164).** The budget and the 3,000 ms default floor protect
  third-party sites; a loopback origin — `localhost`, any `127.0.0.0/8`
  literal, `[::1]`, matched literally with no DNS lookup — is the caller's
  own machine. A render of one neither reserves nor records a budget slot
  (the 61st in an hour succeeds; no `--ignore-budget` needed for a dev
  server) and, with no explicit `--min-interval`, uses a 0 ms floor with no
  jitter instead of waiting ~3–3.5 s. An explicit `--min-interval`
  (library `minIntervalMs`) and any `Crawl-delay` still apply, cooldowns are
  unchanged, and non-loopback origins are unaffected. Applies to the CLI,
  library and MCP entry points alike.

- **`robots.txt` matching now normalises percent-encoding (RFC 9309 §2.2.2)
  (#185).** Under `--respect-robots` (library `respectRobots`, MCP
  `respect_robots`) a rule path and the request path are compared in their
  normalised forms: a `%XX` escape that stands for an unreserved character
  (`A-Z a-z 0-9 - . _ ~`) is decoded, any other escape keeps its octet with
  uppercase hex, and a character outside printable ASCII is percent-encoded
  as UTF-8. `Disallow: /*~file` now refuses `/a/%7Efile` as well as
  `/a/~file`, and `Disallow: /café` refuses `/caf%C3%A9`. An encoded reserved
  character stays distinct from the raw one (`Disallow: /a%2Fb` does not
  match `/a/b`) and is never a wildcard or an anchor. Previously both sides
  were compared exactly as written.

  **More paths now match a `Disallow` rule than before.** As with the
  wildcards in 0.5.0, that changes nothing for a default single-page read;
  under `--respect-robots` a site whose `robots.txt` spells a path
  differently from its URLs may have paths refused that earlier versions
  fetched. The longest match is still the rule as written, and a denial
  still quotes the rule line as written.

### Fixed

- **On Linux, the browser lookup follows `XDG_CACHE_HOME` (#221).** Playwright
  installs its browsers under `$XDG_CACHE_HOME/ms-playwright` when that
  variable is set, but trawl looked only in `~/.cache/ms-playwright`, so on a
  host that sets it trawl threw `NoBrowserError` right after following its own
  install advice (`npx playwright install chromium --only-shell`), and
  `trawl login` could not find the cached full Chromium. The lookup now applies
  the rule the state directory already follows: an absolute `XDG_CACHE_HOME` is
  used, and a relative or empty one falls back to `~/.cache`. The path named in
  `NoBrowserError` follows too. macOS and Windows are unchanged.
- **`-f links` and MCP `fetch_links` scope a selector list to every match
  (#215).** `--selector 'nav, footer'` was spliced into a single CSS string,
  `nav, footer a[href]`, so the output listed the `<nav>` element itself — a
  line starting `undefined` — and silently dropped the links inside it; only
  the footer's links came out. A selector that named an `<a href>` directly
  returned nothing, and a Playwright selector that is not plain CSS
  (`xpath=//nav`) stopped being valid once `a[href]` was appended. Playwright
  capture selectors such as `*css=nav >> text=Here` now list links inside the
  captured element. Each matching anchor and each anchor inside a matching
  scope appears once in document order, even for overlapping or
  proximity-ranked scopes. Unscoped output keeps its original link order,
  including across open shadow roots. SVG links now print their resolved URL
  and trimmed text.

- **A bad `--wait-until`, `--timeout` or `--settle` fails before any
  request, and a blank value is no longer silently taken as `0` or the
  default (#193).** An unknown `--wait-until`, or a `--timeout`/`--settle`
  that is not a non-negative number, used to pass straight to Playwright and
  fail — or quietly do nothing — only once the run had already reserved a
  page-budget slot, fetched `robots.txt` and launched a browser, so a typo
  in a script spent real budget. All three are now checked up front, like a
  bad `--format` or `--viewport`, and exit 1 before any budget, network or
  browser work. A blank value is rejected the same way: `--timeout ""` and
  `--timeout "   "` used to pass as `0`, which disables the navigation
  timeout, `--settle ""` used to become `0`, and `--viewport ""` used to
  fall back to the default. `--timeout 0` and `--settle 0` are unchanged.
  Library: `render()` rejects the same way, before the cooldown check, the
  budget reservation, `robots.txt`, pacing or a browser launch, when
  `waitUntil`, `timeout` or `settle` is invalid — `timeout` and `settle`
  must be numbers, so a numeric string, `NaN`, `Infinity`, a negative value,
  `null` or an explicit `undefined` is rejected rather than handed to
  Playwright. `WAIT_UNTIL` (`load`, `domcontentloaded`, `networkidle`) is
  exported from `src/render.mjs` and re-exported by `src/mcp.mjs`, the one
  list behind the MCP `wait_until` enum, the `--help` line and the error
  messages. Playwright's `commit` and its legacy `networkidle0` alias keep
  working for the CLI and the library without being advertised, and the
  MCP `wait_until` enum and the `timeout_ms` minimum of 1 are unchanged.

- **`trawl login` checks its arguments before opening anything, supports
  `--help`, and no longer leaves the browser open when the navigation
  fails (#199).** `trawl login --help` and `-h` print the usage and exit
  0; before, `--help` was reported as a missing URL (exit 1) or, given
  next to a URL, opened a browser. The subcommand now has its own option
  set — the origin, `--profile`, `--executable-path` and `--help` — so a
  fetch-only flag (`--format`, `--output`, `--screenshot`, `--click`,
  `--scroll`, `--har`, `--wait-for`, …) is refused with `Unknown option
  for trawl login: <flag>` and exit 1 instead of being silently ignored,
  and `--cookies` and its `--domain`/`--allow`/`--include-auth` filters
  point at `trawl cookies import`. The origin must be an `http:` or
  `https:` URL: a malformed one (`not-a-url`, `file:///…`) is refused up
  front rather than after a window has opened. The browser is resolved
  before the profile directory is created, so a missing browser or a bad
  URL leaves no profile directory behind (the default
  `~/.trawl/profile` included). Login sets the profile and any parent
  directories it creates to `0700` regardless of the process `umask`.
  Existing directories keep their permissions. When the initial navigation
  fails — unknown host, refused connection — the browser context is closed
  before the error is reported, instead of leaving the window and its
  browser process running.

- **A `curl` command written as `--option=value` is now read by
  `trawl cookies import` and `--cookies` (#202).** curl takes a long
  option's value either as the next word or attached after `=`, and
  hand-written commands use both. The cURL parser only knew the
  separate-word form, so an attached value fell through as an unknown
  flag: `--cookie='a=1'` and `--header='Cookie: a=1'` yielded no cookies
  (the import stopped with "the file holds no cookies"), `--url=…` was
  not a URL — a command with no other URL failed with "cURL command has
  no usable URL", and one with a later positional URL took *that* host as
  the cookie domain — and `--user-agent='…'` or `--header='User-Agent: …'`
  gave no User-Agent, so the warning that the cookies were captured by
  another browser was never printed. Each of the four now takes an
  attached value, split at the first `=` so the value may contain more
  (`--url=…/?a=1`, `--cookie='sid=abc; csrf=xyz='`), and an empty attached
  value such as `--cookie=` is the value rather than the next word. Any
  other long option with an attached value (`--output=/tmp/x`) leaves the
  URL that follows it alone. Short options (`-b`, `-H`, `-A`, bundled as
  before) and the separate-word form are unchanged.

- **`trawl mcp --help` and `-h` print the usage and exit 0, `trawl cookies
  import` creates a missing profile path as `trawl login` does, and `trawl
  --version` reads `package.json` without a JSON import (#204).** `trawl mcp
  --help` and `-h` were refused as unexpected arguments (`mcp takes no
  arguments, got: --help`, exit 1) while every other subcommand printed the
  usage. They now print the same text as `trawl --help` and exit 0 before the
  server or its stdio transport starts; any other argument is still refused
  with exit 1, including anything given alongside the help flag (`trawl mcp
  --help extra`). `trawl cookies import` created a missing `--profile` with
  one recursive `mkdir` and set `0700` on the last directory only, so the
  parents it created got the process `umask` applied. Under a restrictive one
  such as `0177` a nested profile path failed outright (`EACCES`), because a
  parent created without the search bit cannot be entered to create the next
  level. Import now creates each missing level in turn, `0700` whatever the
  `umask`, exactly as `trawl login` does, and like it leaves the permissions
  of directories that already existed alone. `trawl --version` reads
  `package.json` with `readFileSync`, the way `trawl mcp` already does, instead
  of `import … with { type: "json" }`, which Node releases that still treat the
  JSON import as experimental announce with an `ExperimentalWarning` on
  stderr; the version is now the only output on any Node.

## [0.5.0] - 2026-11-19

trawl now limits load by rate and volume instead of by `robots.txt`: reads
are paced more slowly, capped by a shared per-origin page budget, and refused
on block pages, while `robots.txt` becomes advisory unless you opt into
`--respect-robots`. Several defaults change — read **Changed** before
upgrading anything that runs trawl unattended.

### Changed

- **`robots.txt` is advisory by default (#143, #140).** A single-page read
  now proceeds when `robots.txt` disallows the path or cannot be fetched
  (5xx, network error, timeout); a matching group's `Crawl-delay` still
  paces it. `--respect-robots` (library `respectRobots: true`, MCP
  `respect_robots`) restores the old refusal as an opt-in strict mode.
  `--ignore-robots` / `ignoreRobots` are kept as no-ops and no longer skip
  the `robots.txt` request. `CLAUDE.md` and `AGENTS.md` now record the design
  rule, and a named test asserts a `Disallow: /` origin is fetched by default.

- **A shared per-origin page budget (#141).** Every render reserves one
  slot in a rolling per-origin budget of 60 pages per hour and 200 per day,
  shared by the CLI, library and MCP entry points through the same state
  directory. Past either limit a call is refused before any request is made
  — `BudgetError`, CLI **exit 5** — naming the exhausted window and when the
  next slot frees. If the budget state cannot be read or written the call is
  refused too, with a distinct `BudgetUnavailableError`
  (`TRAWL_BUDGET_UNAVAILABLE`). `--ignore-budget` (library
  `ignoreBudget: true`) skips only the refusal; the attempt still counts.
  Anything running more than 60 renders an hour against one origin will now
  see exit 5.

- **Slower default pacing (#141).** The default gap between requests to one
  origin rises from 1,000 ms to 3,000 ms, plus 0–500 ms of random jitter.
  An explicit `--min-interval` (library `minIntervalMs`) is used exactly as
  given, with no jitter, and a larger `Crawl-delay` still wins. Back-to-back
  runs against the same origin take noticeably longer than in 0.4.0.

- **A main-frame `403` is now refused rather than written.** Previously the
  body of the `403` response reached stdout (or `-o`) and the process exited
  22; now nothing is written to stdout and an existing `-o` file is left
  byte-identical, with the same exit code 22. Anyone piping `trawl` output
  and tolerating exit 22 will see different bytes. `404`, `410` and other
  `5xx` responses deliberately keep writing the body, so the output contract
  is now asymmetric across 4xx statuses.

  **`403` now starts a per-origin cooldown.** The next call to an origin that
  returned `403` exits 4 without making any request, joining the same
  failure streak as `429` and `503`. `--ignore-cooldown` overrides it, as
  does any 2xx response resetting the streak. A page served with `200` that
  matches the challenge predicate above is recorded as a `403`-equivalent for
  the same purpose.

- **`robots.txt` rule paths now honour `*` and `$`** (RFC 9309 §2.2.3).
  A `*` in an `Allow`/`Disallow` path matches any run of characters,
  including none, and spans `/`; a trailing `$` anchors the rule to the end
  of the path (path plus query, as matched today). A `$` anywhere else stays
  literal. Previously these were compared as literal characters, so a common
  real-world rule like `Disallow: /*.pdf$` never matched.

  **More paths now match a `Disallow` rule than before.** Because
  `robots.txt` is now advisory by default (above), that changes nothing for a
  default single-page read; under `--respect-robots` a site whose
  `robots.txt` uses wildcards may have paths refused that earlier versions
  fetched. This is the behaviour RFC 9309 requires.

  Longest match still wins and `Allow` still breaks a tie, now comparing the
  rule's pattern as written. Rules without `*` or `$` behave exactly as
  before. Matching is bounded — a pathological pattern such as
  `/*a*a*a*a*a*b` cannot hang the run. Percent-encoding normalisation
  (§2.2.2) remains out of scope.

- **The MCP scroll count lives in `_meta` (#153).** `fetch_page` and
  `fetch_links` return the number of scroll steps performed as
  `_meta.scrollsPerformed` instead of a bare top-level `scrollsPerformed`
  key: `CallToolResult` has no such field, and a client validating the
  result strictly rejects the whole call over it (`unrecognized_keys`).
  The library's `render()` result is unchanged (`scrollsPerformed`).

### Added

- **Scroll steps for lazy-loaded pages (#145).** Repeatable
  `--scroll <bottom|css>` (library `render({ scroll, maxScrolls })`, MCP
  `scroll` / `max_scrolls` on both tools) scrolls the loaded page before
  extraction, after any clicks, each step followed by the settle. `bottom`
  scrolls to the page's current bottom; anything else brings the first
  matching element into view. `--max-scrolls` caps the list (default 3), and
  an over-cap list is rejected before any request. A scroll handler that
  tries to navigate away is aborted and fails the run with `ScrollError`.
  The CLI reports the completed count on stderr, the library as
  `scrollsPerformed`.

- **Load controls on the MCP tools.** `fetch_page` and `fetch_links` now
  accept optional `wait_until` (`load` | `domcontentloaded` |
  `networkidle`), `settle_ms` and `timeout_ms`, mapping onto the renderer's
  `waitUntil`, `settle` and `timeout`. An agent can finally reach the
  "Pages that never go idle" recipe the README gives CLI users
  (`--wait-until domcontentloaded --settle <ms>`); before this, such a page
  waited out the full 30,000 ms default on every call before the automatic
  `domcontentloaded` retry, and a page needing a longer settle or timeout
  could not be tuned through MCP at all. `settle_ms` and `timeout_ms` are
  bounded at 600,000 ms, `settle_ms` accepts `0` and `timeout_ms` requires
  at least `1` — it deliberately does not take Playwright's `0` meaning
  "no timeout", which would hang a tool call uncancellably. Values are
  validated in the mapping as well as advertised in the JSON schema, so a
  bad one is a tool error and the server keeps serving. Omitting all three
  leaves behaviour exactly as before.

- **The cookie helpers the README names are now importable.** `parseCookies`,
  `filterCookies`, `browserWouldReject` and `CookieParseError` are re-exported
  from the package entry point, so `import { parseCookies } from
  "@rjwalters/trawl"` works. The README had told library callers to use them
  "in `src/cookies.mjs`", but `exports` lists only the main entry, so every
  route to them failed with `ERR_PACKAGE_PATH_NOT_EXPORTED` — leaving
  `render(url, { cookies })` documented with no supported way to build the
  list it takes. Re-exporting rather than adding a `./cookies` subpath keeps
  the public surface to these four names instead of all of `cookies.mjs`.
  Nothing else about the entry point changes, and `src/cookies.mjs` itself
  stays an unreachable subpath.

- **Anti-bot challenge pages are detected and refused.** A page whose trimmed
  title is exactly "Just a moment..." *and* that carries at least one
  Cloudflare challenge marker is now refused with `BlockedError` and exit
  22, instead of being rendered as if it were the content. Both halves are
  required, so an article that merely quotes the title or names the markup in
  prose still renders normally. The probe runs after the auth-wall check
  (a sign-in wall keeps exit 3) and after `--wait-for`/`--settle`, so the
  documented `--wait-until domcontentloaded --settle 15000` recipe still
  works for a challenge that resolves on its own. The detector fails open: a
  miss renders the page exactly as before. A byte-exact capture of a live
  Cloudflare managed challenge now replays through `render()` in the test
  suite (#149); it was served as HTTP `403`, so the `403` path below catches
  it as well.

- **`BlockedError` and `detectChallenge` are exported** from the package
  entry point, alongside the existing `CooldownError` and `AuthWallError`
  style errors, so library callers can catch a refused block page and reuse
  the predicate.

## [0.4.0] - 2026-11-10

`trawl` can now borrow the cookies your everyday browser already has: import
them into a profile (`trawl cookies import`) or send them with one fetch
(`--cookies`), from a HAR, a `cookies.txt` or a copy-as-cURL line, with
sign-in cookies left out unless you ask. The robots.txt request carries those
cookies too, `--har` output can be redacted, and `trawl login` opens a real
window again and finishes when you close it. Node 22 is now the minimum.

### Added

- **`--har-redact`.** Opt-in redaction of `--har` output: replaces the values
  of `Cookie`, `Set-Cookie`, `Authorization` and `Proxy-Authorization`
  headers and of every `cookies[]` entry with `[redacted]`, keeping names.
  Fails closed (deletes the HAR and exits non-zero if it cannot redact).
  Output without the flag is unchanged.
- **`trawl cookies import <file> --profile <dir>`.** Copies cookies from a
  HAR, a Netscape `cookies.txt` or a copy-as-cURL command into a persistent
  profile, so a later `trawl <url> --profile <dir>` presents them. Prints
  names, domains and expiry only, never values. Session cookies are stored
  with a 7-day expiry (a profile keeps no others). Expired cookies are dropped,
  and so are sign-in cookies (a best-effort list) unless `--include-auth`;
  `--domain <host>` and `--allow a,b` narrow the import further. Cookies the
  browser would refuse are skipped by name, since one would fail the whole
  batch. Nothing is written until the file parses and at least one cookie
  survives filtering (otherwise exit 1, naming the filter that removed them;
  profile untouched); a profile directory it creates is `0700`. A browser
  error during the write is reported as a fixed message saying nothing was
  imported, never the browser's own text. Warns when a HAR or cURL source came from a different browser, and
  reminds you to delete the source file. `--profile` (or
  `$TRAWL_PROFILE_DIR`) is required. (#77)
- **`trawl <url> --cookies <file>`.** Sends the cookies from a HAR,
  `cookies.txt` or copy-as-cURL file with one fetch, without a profile, and
  writes no cookie store: no profile, no temp file, and session cookies stay
  session cookies (no 7-day expiry). `--har` still records the cookies it
  sends, values included (as it does for `--profile`, and
  `--har-omit-content` does not remove them), so `--cookies` with `--har`
  prints a warning naming the HAR file; `--help` and the README now say this
  for both. Same filtering as `trawl cookies import`
  (`--domain`, `--allow` and `--include-auth` now work on a fetch, but only
  next to `--cookies`; without it each is an error). Prints names, domains
  and expiry to stderr under `-S`, or when a cookie was dropped or skipped;
  never values. A bad file, or one with no usable cookie left, exits 1 before
  any request (robots.txt included) or browser launch. Rejected together with
  `--profile` or `$TRAWL_PROFILE_DIR`, since a profile would keep the
  cookies. The MCP server is unchanged. Library: `render(url, { cookies })`. (#78)

### Changed

- **The robots.txt request now carries the fetch's cookies.** A site whose
  robots.txt answers 503 to cookie-less clients no longer needs
  `--ignore-robots` once its cookies are supplied. trawl still makes the
  request itself with Node's `fetch` (trawl's `User-Agent`, its own 10s
  timeout, the 4xx/5xx rules, pacing and the cooldown check; `--ignore-robots`
  still skips it), now with a `Cookie` header:
  - With `--cookies`: the cookies that match `<origin>/robots.txt`
    (host-only vs `.domain`, path, `Secure` only over https, not expired).
  - With `--profile`: the cookies the profile's jar holds for
    `<origin>/robots.txt`, by the browser's own rules, so a `Secure` cookie
    goes to `http://localhost` and `http://127.0.0.1` as it does on the page
    request. A partitioned (CHIPS) cookie goes only when it is in that site's
    own top-level partition (same scheme and host); one set by a frame
    embedded in another site is never sent. On this path the browser starts
    before the robots.txt check, so a refused run still leaves the profile
    directory and, with `--har`, an empty HAR.
  - No cookie matches: no `Cookie` header at all. A fetch with neither flag
    is unchanged.

  On both paths a redirect to another origin drops the header (a same-origin
  redirect keeps it), and a refusal after such a redirect says the cookies
  did not follow it; a `Set-Cookie` on the robots.txt response is ignored;
  and the request is not recorded by `--har`. The header always holds a value
  Node's fetch accepts: a cookie with a control character (CR, LF, NUL, tab,
  ...) or `;` in its name or value, or `=` in its name, is left out (the
  request goes on with the rest, or no header), and non-ASCII is sent as the
  UTF-8 bytes Chromium sends on the page request. When the request carried
  cookies, a failure is described only by an allowlisted error code
  (`ECONNREFUSED`, `UND_ERR_SOCKET`, `ENOTFOUND`, ...) or the fixed
  `request failed`, never the error's text, which can quote the header. The
  "sends no browser-profile cookies" note in the unreachable-robots.txt error
  is left out when cookies were sent, and on `--profile` says instead that no
  cookie from the profile matched. (#79, #87, #89, #91, #93)
- **Minimum Node is now 22.** `engines.node` moves from `>=20` to `>=22`,
  matching the versions CI tests (22 and 24) now that Node 20 is end-of-life.

### Fixed

- **`trawl login` opens a window again.** It used the fetch resolver, which
  prefers the cached `chrome-headless-shell`, so no window ever appeared
  while trawl said one had. Login now resolves a headed browser:
  `--executable-path` / `$TRAWL_EXECUTABLE_PATH`, then a system Chrome or
  Chromium, then Playwright's full Chromium. It never uses the headless shell,
  and fails with install instructions when nothing headed exists. Login
  records that browser in the profile (`.trawl-browser`, 0600, path and
  timestamp only), and fetches and cookie imports with that profile launch
  it headless, as a precaution against version skew (login usually runs a
  system Chrome newer than the cached headless shell, and Chromium doesn't
  promise an older build reads a newer build's profile). This changes which
  browser `--profile` fetches use for a login-written profile. A recorded
  path is used only if it is absolute and, after following symlinks, an
  executable regular file named like a Chrome/Chromium binary, and on
  macOS/Linux only if the marker and its profile directory are owned by the
  current user and not writable by group or others; trawl launches the
  resolved file. Any other marker is ignored and the browser is chosen
  exactly as before. An explicit path or `$TRAWL_EXECUTABLE_PATH` still
  wins. `trawl login` now creates new profile directories `0700`, as
  `cookies import` already did. A profile directory is trusted input
  (README). (#95)
- **`trawl login` warns when the recorded browser will be ignored.** If the
  profile directory or the `.trawl-browser` marker is group- or
  other-writable (or not yours), fetches skip the marker; login now prints
  one stderr line naming the path and the `chmod` to fix it. Login still
  succeeds. No warning on Windows.
- **`trawl login` finishes when the window closes on macOS.** Closing a
  window there leaves the browser app running, so login waited forever. It
  now also finishes when the last page closes, and reuses the initial blank
  tab rather than opening a second. (#96)
- **Cookie pre-check matches Chromium on four more rules.** The check that
  sets aside cookies the browser would refuse (so one cannot sink the whole
  batch) now also catches `__Http-` cookies that are not both `Secure` and
  `HttpOnly`, `__Host-Http-` cookies that are not `HttpOnly`, a bare IPv6
  domain such as `::1` (the bracketed `[::1]` is accepted), and a nameless
  cookie whose value starts with `__Host-`, `__Secure-` or `__Http-` (any
  case). Each was checked against the Chromium build playwright-core pins
  (156) and the one CI installs (158). A browser error whose `message` cannot even be read
  now still gets the fixed message. (#78)

## [0.3.0] - 2026-11-03

`trawl` can now press buttons before it reads a page (`--click`), backs off an
origin that answers 429/503, and paces requests to one origin across runs. It
also finds the browser that Playwright's own installer downloads on x64 Linux,
and `trawl login` no longer needs a profile path chosen up front.

### Added

- **Click steps.** `--click <css>` (repeatable, run in the order given)
  presses the first visible match after the page loads and before
  extraction, so content behind a "show more", a details panel or a
  transcript pane can be read with `-s/--selector`. `--then-wait <css>` after
  a `--click` blocks until that selector appears. Each click waits for its
  element up to `--timeout`, then `--settle` (at least 250 ms); a selector
  that never appears fails the run (exit 1) naming the step. Once a click has
  happened, any navigation to another page for the rest of the run (a link,
  a form submit, a popup or `target=_blank` link, a delayed `location`
  change) is stopped before the request leaves, and fails the run, so one
  run still fetches one page. Library: `render(url, { click: ["#a", {
  selector: "#b", waitFor: "#c" }] })`, rejecting with a `ClickError`. The
  MCP server stays click-free on purpose. (#56)
- **Per-origin cooldown after 429/503.** When a page navigation answers
  `429` or `503`, `trawl` still returns the page (exit 22) and records a
  cooldown for the origin: until its `Retry-After` (delta-seconds or
  HTTP-date), else 60 s doubling per consecutive failure, capped at 1 h.
  Until it ends, a later call to that origin is refused before `robots.txt`
  or any browser launch, with **exit code 4**, empty stdout and a message
  naming the origin, UTC expiry and time left; library `render()` rejects
  with an exported `CooldownError`. A 2xx page or 24 h without a failure
  resets the backoff. Only top-level navigation responses count, never
  subresources, iframes or `robots.txt`; a `networkidle`-fallback retry into
  a fresh cooldown is skipped. `--ignore-cooldown` (library
  `ignoreCooldown: true`) overrides the refusal for one call but still
  records new failures. State lives beside the pacing state under
  `cooldown/`, with a per-origin lock so concurrent runs never shorten a
  cooldown or let an older success erase a newer failure; an unusable state
  directory warns and keeps cooldowns in-run only. The new library option
  `stateDir` sets the directory for both (`pacingStateDir` still works).
  (#39)
- **Cross-run request pacing.** Requests to an origin are now spaced across
  separate `trawl` invocations (and concurrent ones), not just within one run:
  before the `robots.txt` request, the page navigation, and the
  `networkidle`-fallback navigation, `trawl` waits until
  `max(--min-interval, Crawl-delay)` has elapsed since the last request any
  `trawl` process made to that origin. The minimum defaults to 1000 ms
  (`--min-interval <ms>`, 0–60000; library `minIntervalMs`); `--no-pacing`
  (library `pacing: false`) opts out and keeps the old in-run `Crawl-delay`
  sleep. State lives in `$TRAWL_STATE_DIR`, else
  `${XDG_CACHE_HOME:-~/.cache}/trawl` (library `pacingStateDir`), guarded by a
  per-origin lock with stale-lock recovery; an unusable state directory warns
  and falls back to in-run pacing. A plain `trawl <url>` now waits up to 1s
  between its `robots.txt` request and the page request (browser startup
  usually absorbs most of it). (#38)

- `trawl login <origin>` defaults to a shared `~/.trawl/profile` (created on
  first use, announced on stderr) when neither `--profile` nor
  `$TRAWL_PROFILE_DIR` is set. Explicit values still win. Plain `trawl <url>`
  fetches stay ephemeral. (#25)
- `--help` and the README document `--wait-until domcontentloaded --settle
  15000` as the workaround for anti-bot interstitials that hold `networkidle`
  open. (#25)

### Changed

- **Behavior change:** an unreachable `robots.txt` is now a full disallow, per
  RFC 9309 §2.3.1.4, instead of failing open. A 5xx response (including at the
  end of a redirect chain), a network error, a timeout, or a body that fails
  mid-read refuses the run before any browser launches, with an error naming
  `robots.txt`, the cause (`returned HTTP 503 (server error)`, `network error:
  ENOTFOUND`, `timed out after 10000ms`, …) and `--ignore-robots` — not a
  made-up `Disallow` rule. 4xx responses, 404/410/429 included, still mean "no
  restrictions". Network errors and timeouts deny too, deliberately: the RFC
  calls them unreachable, and an allow-on-error check is skipped by exactly the
  outages and interstitials it exists for. The cost is that a transient DNS
  blip or a slow `robots.txt` now fails the run where it used to proceed;
  retry, or pass `--ignore-robots` (which skips the request entirely). The
  `robots.txt` request carries no browser-profile cookies, so a site that 503s
  cookie-less clients blocks `trawl` until you pass `--ignore-robots`. Library
  `render()` callers get the same rejection. (#37)
- The `robots.txt` request is built from the page's origin, so credentials in
  a `user:pass@host` URL are never sent to (or reported for) `robots.txt`;
  Node's `fetch` would otherwise reject such a URL, which is now a denial. (#37)

### Fixed

- On x64 Linux, the cached `chrome-headless-shell` lookup missed the binary
  that `npx playwright install chromium --only-shell` installs: current
  Playwright names that directory `chrome-headless-shell-linux64`, and only
  `-linux` was searched, so `trawl` threw `NoBrowserError` right after
  following its own install advice. `linux64` is now checked first, with the
  legacy name kept as a fallback. (#33)

## [0.2.0] - 2026-08-14

Auth-gated pages now fail loudly instead of masquerading as content, and a
persistent-profile login path lets a human hand trawl an authenticated
session once instead of dead-ending an agent every run.

### Added

- Login-wall detection: when a rendered page looks like an auth gate — tiny
  extracted text with sign-in vocabulary, a form with a password field, or a
  final URL on a known login path/provider — `render()` throws
  `AuthWallError` and the CLI exits with code `3` plus a hint pointing at
  `trawl login`. `--no-auth-check` opts out. (#22)
- `--profile <dir>` / `$TRAWL_PROFILE_DIR` renders through a persistent
  browser context, so cookies and localStorage survive across runs. (#22)
- `trawl login <origin>` opens a headed browser against the profile
  directory so a user can sign in once; later runs with the same profile
  reuse the session. (#22)
- Navigation-timeout fallback: when the default `--wait-until networkidle`
  never fires (sites holding sockets open), the render retries once with
  `domcontentloaded` + a settle grace period and reports the downgrade. (#22)

### Fixed

- `package-lock.json` still carried the unscoped package name; synced with
  `@rjwalters/trawl`. (#21)

## [0.1.0] - 2026-08-03

First release. `trawl` renders a page in headless Chromium and prints what a
human would actually see, so a client-rendered app comes back as content
instead of an empty `<div id="root">`.

### Added

- Core rendering with `-f/--format text|html|links|title` (`text` default),
  `-s/--selector` to extract a single subtree, `-w/--wait-for` to block on a
  selector, `--settle`, `--wait-until`, and `--timeout`.
- `--har <file>` records the full network trace as a HAR 1.2 archive, flushed
  when the browser context closes so a run that fails mid-navigation still
  leaves a valid trace behind. `--har-omit-content` keeps requests and timings
  but drops response bodies. (#1)
- `trawl mcp` serves `fetch_page` and `fetch_links` over stdio
  [MCP](https://modelcontextprotocol.io), so an MCP-speaking agent gets the
  same rendering the CLI does. Neither tool clicks, types, or navigates a
  session. Results over 100,000 characters are truncated with a notice;
  `TRAWL_MCP_MAX_CHARS` changes the budget. (#2)
- `-f markdown` (alias `md`) runs Mozilla Readability against the rendered page
  to drop nav/footer chrome, then converts to Markdown. `--no-readability`
  converts the page as-is for docs sites and single-column apps that Readability
  over-trims. (#3)
- `robots.txt` is consulted before every `http(s)` fetch, with `User-agent`
  group selection, longest-prefix matching, and `Allow` breaking ties.
  `Crawl-delay` is honored and capped at 60s. Unreachable `robots.txt` fails
  open — this is politeness, not a security boundary. `--ignore-robots`
  overrides. Applies to the `render()` library entry point too. (#4)
- `--screenshot <file>` writes a PNG alongside the normal stdout output rather
  than replacing it, with `--full-page` for the whole scroll height and
  `--viewport <WxH>` to set the render size. (#5)
- `-o/--output`, `-A/--user-agent`, `--executable-path`, and `-S/--show-status`.
- Usable as a library: `import { render } from "@rjwalters/trawl"`.

### Fixed

- `trawl` silently did nothing when invoked through its installed `bin`
  symlink. The entry-point guard compared `argv[1]` against a `cli.mjs`
  filename suffix, which a symlinked launcher never matches, so the CLI loaded
  and exited without running. Now resolved by real path. (#12, #14)
- `src/cli.mjs` was committed non-executable. A registry install masks this —
  npm chmods `bin` targets at install time — but `npm link` symlinks into the
  working tree, so the bin inherited mode `100644` and died with `permission
  denied` before Node started. (#16)

### Notes

- Depends on `playwright-core`, not full `playwright`, so installing does not
  download a browser. Resolution order: `--executable-path`,
  `$TRAWL_EXECUTABLE_PATH`, a cached `chrome-headless-shell`, then a system
  Chrome/Chromium.
- Exit codes follow `curl --fail`: `0` success, `22` on a 4xx/5xx page
  response, `1` for usage or runtime errors.
- Published as `@rjwalters/trawl`. The unscoped `trawl` was already taken, and
  npm's typosquatting guard rejects `trawl-cli` as too close to `trash-cli`.
  The installed command is `trawl` either way — the scope affects the package
  name, not the binary.

[0.6.0]: https://github.com/2AMLogic/trawl/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/2AMLogic/trawl/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/2AMLogic/trawl/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/2AMLogic/trawl/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/2AMLogic/trawl/releases/tag/v0.2.0
[0.1.0]: https://github.com/2AMLogic/trawl/releases/tag/v0.1.0
