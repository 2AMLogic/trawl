# trawl roadmap

`trawl` is "curl for the JavaScript web": it renders a client-side page in
headless Chromium and prints what a human would see, from the command line, as
a library and as a read-only MCP server (README). It runs locally without an
account, and each fetch takes one URL. By default, trawl treats a
`robots.txt` `Disallow` rule as advisory and paces reads per origin. An
active cooldown or an exhausted shared page budget can refuse even a single
read before the first request (`CLAUDE.md`, #140).

Status as of 2026-12-31, before the PR for #291.

This file is the hand-written direction: it orders the work. The evidence of
record is `CHANGELOG.md`, the README and the tests. `WORK_PLAN.md` is the
generated view of the tracker's label state and `WORK_LOG.md` the generated
record of what merged; neither is edited by hand.

## Where it stands

**0.6.0 shipped on 2026-12-24** as `@rjwalters/trawl@0.6.0`. It exempted
loopback reads from the default pacing floor and page budget, normalized
percent-encoding in `robots.txt` matches, and fixed scoped links, Linux browser
lookup and CLI argument handling. The eight rows marked **0.6.0** are in the
published package. [Tagged changelog](https://github.com/2AMLogic/trawl/blob/v0.6.0/CHANGELOG.md) · [GitHub Release](https://github.com/2AMLogic/trawl/releases/tag/v0.6.0)

Rows marked **unreleased** have merged since that tag. The tests run on
Ubuntu (Node 22, 24 and 26) and macOS (Node 24).
[Unreleased changelog](CHANGELOG.md#unreleased) · [CI workflow](.github/workflows/ci.yml)

| Area | State | Evidence |
| --- | --- | --- |
| Rendering: text, HTML, links, title, Markdown; `--selector`, `--wait-for`, screenshots | done | `src/render.mjs`, `tests/render.test.mjs` |
| `networkidle` timeout retried once with `domcontentloaded` | done | `src/render.mjs`, README "Pages that never go idle" |
| Click steps (`--click`, `--then-wait`) on the CLI and library | done | #56, `tests/click.test.mjs` |
| HAR capture, `--har-omit-content`, `--har-redact` | done | #84 / PR #85, `tests/har-redact.test.mjs` |
| `robots.txt` consulted for every `http(s)` fetch; advisory by default (`Crawl-delay` applies), `--respect-robots` for strict refusal | done | #37, #143, `src/robots.mjs` |
| `robots.txt` rule paths honour `*` and a trailing `$` (RFC 9309 §2.2.3) | done | #109 / PR #114, `tests/robots.test.mjs` |
| `robots.txt` matching normalises percent-encoding on both sides (RFC 9309 §2.2.2) | 0.6.0 | #185, `tests/robots.test.mjs` |
| Per-origin pacing across runs (3,000 ms default floor plus jitter), `Crawl-delay` honored | done | #38, #141, `src/pacing.mjs` |
| Shared per-origin page budget, 60/hour and 200/day (exit code 5, `--ignore-budget`) | done | #141, `src/budget.mjs`, `tests/budget.test.mjs` |
| Per-origin cooldown after 403/429/503 (exit code 4); main-frame `403` and challenge pages refused | done | #39 / PR #61, #142, #149, `src/cooldown.mjs` |
| Scroll steps (`--scroll`, `--max-scrolls`) on the CLI, library and MCP | done | #145, #153, `tests/scroll.test.mjs` |
| Auth-wall detection, `--profile`, `trawl login` (headed, finishes on window close) | done | #22, #24, #95, #96 / PR #98 |
| Cookie import from HAR, `cookies.txt` or copy-as-cURL; `--cookies` for one fetch | done | #36, #76 to #79 / PRs #81, #82, #83, #86 |
| Cookies sent on the `robots.txt` request, header-safe and kept out of errors | done | #87, #89, #91, #93 / PRs #88, #90, #92, #94 |
| MCP server: `fetch_page`, `fetch_links`, output budget | done | `src/mcp.mjs`, `tests/mcp.test.mjs` |
| MCP load controls: `wait_until`, `settle_ms`, `timeout_ms` on both tools | done | #110 / PR #117, `tests/mcp.test.mjs` |
| README usage block and MCP tool table pinned to `--help` and the tool schema | done | #74 / PR #80, `tests/readme.test.mjs` |
| Loopback origins exempt from the page budget and the default pacing floor | 0.6.0 | #164, `CLAUDE.md` |
| Bad or blank `--wait-until`, `--timeout`, `--settle` refused before any budget, network or browser work | 0.6.0 | #193 / PR #194 |
| `trawl login` checks its arguments first, supports `--help`, closes the browser on a failed navigation | 0.6.0 | #199 / PR #201 |
| `--option=value` read by the cURL cookie and User-Agent parsers | 0.6.0 | #202 / PR #203 |
| `trawl mcp --help`; `trawl cookies import` creates profile parents `0700` as `trawl login` does | 0.6.0 | #204 / PR #206 |
| `-f links` and MCP `fetch_links` scope selector lists, direct anchors, Playwright capture/non-CSS selectors and SVG links in document order | 0.6.0 | #215 / PR #216, `tests/render.test.mjs` |
| Linux browser cache lookup follows `XDG_CACHE_HOME` | 0.6.0 | #221 / PR #223, `tests/browser.test.mjs` |
| Shared test helpers (browser skip guard, `runBin`, `assertNoValue`), one subprocess contract, cross-process budget-lock test | done | #115 / PR #121, #207, #209, `tests/helpers.mjs` |
| Text, HTML and Markdown report omitted visible frames. `--include-frames` includes their content in text and Markdown | unreleased | #255, [renderer](src/render.mjs), [render tests](tests/render.test.mjs) |
| Open shadow roots and their slotted content in text, HTML and Markdown | unreleased | #253, [render tests](tests/render.test.mjs) |
| Download navigation errors report the file type and exit with code 7 on the CLI | unreleased | #256, [download tests](tests/download.test.mjs) |
| Origin-bound HTTP Basic authentication for one fetch, with exit code 6 for rejected credentials | unreleased | #245, [HTTP auth tests](tests/http-auth.test.mjs) |
| Cancellable library renders and MCP calls, including cancellation on client disconnect | unreleased | #233, [abort tests](tests/abort.test.mjs), [MCP tests](tests/mcp.test.mjs) |
| Profile fetches create the profile directory and missing parents with mode `0700` | unreleased | #285, [profile directory tests](tests/profile-dir.test.mjs) |
| Markdown preserves table rows and columns, fences plain `<pre>` blocks, and keeps inline marks and checkbox state | unreleased | #254, #268, #269, [Markdown tests](tests/markdown.test.mjs) |
| Markdown omits inline `data:` payloads, resolves relative links and images, and preserves definition lists and `<details>` structure | unreleased | #270, #279, [Markdown tests](tests/markdown.test.mjs) |
| Markdown writes each formula once using its TeX source or a structured MathML fallback | unreleased | #283, [maths tests](tests/maths.test.mjs) |
| Both MCP tools report HTTP status, final URL and wait fallback. Paged results use `offset` and `result_id` and keep link records whole | unreleased | #232, #229, #271, #278, [MCP server](src/mcp.mjs), [MCP tests](tests/mcp.test.mjs) |
| MCP `fetch_page` accepts `no_readability` for Markdown | unreleased | #287, [MCP tests](tests/mcp.test.mjs) |

Marketing closed its 0.5.0 adoption task for the screenshot script and
`pulse` as completed on 2026-11-20. [Downstream issue](https://github.com/2AMLogic/marketing/issues/625)

## Now

At the status date, six issues were open and there were no open PRs. This
roadmap refresh is tracked in [#291](https://github.com/2AMLogic/trawl/issues/291).
Four issues carried the `loom:hermit` maintenance label.

- Share a test assertion between click and scroll. [#265](https://github.com/2AMLogic/trawl/issues/265)
- Simplify imports in the CLI. [#267](https://github.com/2AMLogic/trawl/issues/267)
- Share Readability article processing across Markdown paths. [#276](https://github.com/2AMLogic/trawl/issues/276)
- Consolidate package version reads. [#282](https://github.com/2AMLogic/trawl/issues/282)

The sixth issue was the Champion’s hold digest. [#106](https://github.com/2AMLogic/trawl/issues/106).
No product feature or release had an open issue.

## Next

**Choose a version and ship the changes since 0.6.0.** The release includes
frame and shadow-root content, richer Markdown, download errors, HTTP Basic
auth, private profile creation, cancellation, and MCP load metadata and paging.
MCP clients reading truncated replies now get page content or whole links in
the first item and the notice in a second item. [Release notes in progress](CHANGELOG.md#unreleased)

Open a release PR with the version and changelog. After the operator merges it,
push an annotated tag on that PR’s merge commit and publish the GitHub Release
with the tagged changelog entry. The owner approves the workflow deployment
to `npm-publish`. Once it succeeds, verify the new version with
`npm view @rjwalters/trawl version` and refresh the global install.
[Release policy](.repo/release-policy.md)

## Later

These four questions have no open implementation issue.

- **Profile reads under `--respect-robots`.** The browser starts to read the
  profile’s cookie jar before checking `robots.txt`. A strict refusal can
  therefore create the profile directory and an empty HAR. Can the same
  cookies be obtained before launch? [Renderer](src/render.mjs) · [Etiquette](README.md#etiquette)
- **Redirects into a cooling-down origin.** Admission checks the requested
  origin. A block after a redirect is recorded against the responding origin.
  Can trawl check a redirected navigation before the request leaves without
  intercepting subresources? A new refusal needs an operator decision.
  [Renderer](src/render.mjs) · [Etiquette](README.md#etiquette)
- **Partitioned cookies on the profile’s `robots.txt` request.** The filter
  checks the exact scheme and host, so it omits a parent-domain partition
  that Chromium would send. Is there a site where that changes the verdict?
  [Cookie matching](src/cookies.mjs) · [Etiquette](README.md#etiquette)
- **Windows CI.** Browser discovery includes Windows paths. Should Windows
  have CI coverage, and which browser-resolution and login tests could run
  headless there? [Browser discovery](src/browser.mjs) · [CI matrix](.github/workflows/ci.yml)

## Blocked and waiting

The automated npm publish succeeded for v0.6.0. The owner’s deployment approval
remains part of each release. The Champion’s digest records zero held PRs.
[v0.6.0 publish run](https://github.com/2AMLogic/trawl/actions/runs/51538125911) · [Hold digest](https://github.com/2AMLogic/trawl/issues/106)

## Not planned

- Proxy rotation, fingerprint spoofing, CAPTCHA solving (README, Etiquette).
- Auto-retrying or solving past anti-bot interstitials; trawl detects and
  refuses a block page, and the documented
  `--wait-until domcontentloaded --settle` recipe is the answer.
- Click, type, navigate, cookies or profiles on the MCP server: it stays
  read-only by design (`src/mcp.mjs` header, README "As an MCP server").
- A hosted service or account: this is the local option (README "Why not X?").
- A crawl mode: its absence is one of the abuse limits (`CLAUDE.md`, README,
  Etiquette).
- A new refusal on the fetch path without an operator decision recorded in an
  issue first. A `robots.txt` disallow rule stays advisory by default
  (`CLAUDE.md`, #140).

## Open direction questions

1. When should the changes since 0.6.0 ship, and under which version?
2. Which of the four questions under Later warrants an issue next, or should
   further feature work wait for a caller to report a need?
