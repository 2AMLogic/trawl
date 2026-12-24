# trawl roadmap

`trawl` is "curl for the JavaScript web": it renders a client-side page in
headless Chromium and prints what a human would see, from the command line, as
a library and as a read-only MCP server (README). It runs locally without an
account, and each fetch takes one URL. By default, trawl treats a
`robots.txt` `Disallow` rule as advisory and paces reads per origin. An
active cooldown or an exhausted shared page budget can refuse even a single
read before the first request (`CLAUDE.md`, #140). No deliverable larger
than the 0.5.0 release is recorded. The next release covers what has
merged since then. The remaining caveats are listed under Later.

Status as of 2026-12-24.

This file is the hand-written direction: it orders the work. The evidence of
record is `CHANGELOG.md`, the README and the tests. `WORK_PLAN.md` is the
generated view of the tracker's label state and `WORK_LOG.md` the generated
record of what merged; neither is edited by hand.

## Where it stands

Released: **0.5.0** (tag `v0.5.0`, on npm as `@rjwalters/trawl@0.5.0`,
`CHANGELOG.md`). It moved abuse limits from `robots.txt` to rate and volume:
`robots.txt` is advisory, default pacing is slower, a shared per-origin page
budget caps volume, and block pages are refused with a cooldown. Everything in
the table is on `main` and covered by `npm test`, which CI runs on Ubuntu
(Node 22, Node 24 and Node 26) and on macOS (Node 24) (`.github/workflows/ci.yml`,
#186). Rows marked "unreleased" are in `CHANGELOG.md` `[Unreleased]` and not
in the npm package.

| Area | State | Evidence |
| --- | --- | --- |
| Rendering: text, HTML, links, title, Markdown; `--selector`, `--wait-for`, screenshots | done | `src/render.mjs`, `tests/render.test.mjs` |
| `networkidle` timeout retried once with `domcontentloaded` | done | `src/render.mjs`, README "Pages that never go idle" |
| Click steps (`--click`, `--then-wait`) on the CLI and library | done | #56, `tests/click.test.mjs` |
| HAR capture, `--har-omit-content`, `--har-redact` | done | #84 / PR #85, `tests/har-redact.test.mjs` |
| `robots.txt` consulted for every `http(s)` fetch; advisory by default (`Crawl-delay` applies), `--respect-robots` for strict refusal | done | #37, #143, `src/robots.mjs` |
| `robots.txt` rule paths honour `*` and a trailing `$` (RFC 9309 §2.2.3) | done | #109 / PR #114, `tests/robots.test.mjs` |
| `robots.txt` matching normalises percent-encoding on both sides (RFC 9309 §2.2.2) | done, unreleased | #185, `tests/robots.test.mjs` |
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
| Loopback origins exempt from the page budget and the default pacing floor | done, unreleased | #164, `CLAUDE.md` |
| Bad or blank `--wait-until`, `--timeout`, `--settle` refused before any budget, network or browser work | done, unreleased | #193 / PR #194 |
| `trawl login` checks its arguments first, supports `--help`, closes the browser on a failed navigation | done, unreleased | #199 / PR #201 |
| `--option=value` read by the cURL cookie and User-Agent parsers | done, unreleased | #202 / PR #203 |
| `trawl mcp --help`; `trawl cookies import` creates profile parents `0700` as `trawl login` does | done, unreleased | #204 / PR #206 |
| `-f links` and MCP `fetch_links` scope selector lists, direct anchors, Playwright capture/non-CSS selectors and SVG links in document order | done, unreleased | #215 / PR #216, `tests/render.test.mjs` |
| Linux browser cache lookup follows `XDG_CACHE_HOME` | done, unreleased | #221 / PR #223, `tests/browser.test.mjs` |
| Shared test helpers (browser skip guard, `runBin`, `assertNoValue`), one subprocess contract, cross-process budget-lock test | done | #115 / PR #121, #207, #209, `tests/helpers.mjs` |

Marketing closed its 0.5.0 adoption task for the screenshot script and
`pulse` as completed on 2026-11-20. [Downstream issue](https://github.com/2AMLogic/marketing/issues/625)

The tracker holds one open issue, #106, the Champion's hold digest (zero
holds), which is not work. There are no open pull requests.

## Now

Nothing is in flight. Every issue filed since 0.5.0 (#164 to #221) is closed:
#180 as not planned, the rest with their work on `main`.

## Next

- **Release what is on `main`.** `[Unreleased]` holds two `Changed` entries
  (#164, #185) and six `Fixed` entries (#193, #199, #202, #204, #215, #221),
  and the `PATH` binary does not reflect any of them until a release is
  installed (`CLAUDE.md`). After the operator merges the release PR, tag its merge
  commit, push the tag and publish the GitHub Release for that tag. Publishing
  the Release starts the npm workflow. The owner approves deployment to the
  protected `npm-publish` environment on every automated release. Verify that
  `npm view @rjwalters/trawl version` reports the new version. No release
  issue is open. [Release policy](.repo/release-policy.md)

## Later

Direction, each with the question to answer first.

- **Check `robots.txt` before the browser starts on the `--profile` path.**
  Matters only under `--respect-robots` now. Today a refused run still creates the profile directory and, with `--har`,
  an empty HAR (README, Etiquette). Question: can the profile's cookies for
  `<origin>/robots.txt` be read without launching the browser that owns the
  jar?
- **Stop a redirect into a cooling-down origin.** The cooldown check looks
  only at the origin asked for (README, Etiquette). Question: can the
  navigation's redirect chain be checked before the request leaves, without
  also intercepting subresources?
- **Partitioned cookies under a parent domain on the `robots.txt` request.**
  They are left out although the browser would send them (README,
  Etiquette). Question: is there a site where this changes the verdict?
- **Paging long MCP results.** `src/mcp.mjs` truncates at a character budget
  and says pagination is not in v1. Question: do agents hit the budget on
  pages where `selector` and `fetch_links` do not help?
- **CI on Windows.** `src/browser.mjs` has Windows paths, and CI now runs
  on Ubuntu and macOS (#186) but not Windows. Question: which of the
  browser-resolution and login tests can run headless on a Windows runner?

None of these has an issue yet.

## Blocked and waiting

- **Confirm npm trusted-publisher registration.** Before the first automated
  release, the package owner should confirm on npmjs.com that the one-time
  registration names `2AMLogic/trawl`, `release.yml` and the `npm-publish`
  environment. The repository does not record whether registration is
  complete. If it is missing, the release policy documents how the owner can
  publish manually from the tag.
- **#106** is not work: it is the Champion's merge-risk hold digest, currently
  recording zero holds.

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

1. When should the `[Unreleased]` changes ship, and as which version? Two of
   them are `Changed` entries (#164, #185), and no release issue is open.
2. With the tracker empty, which of the five Later items, if any, should be
   filed as work next, or is trawl in maintenance until a caller reports a
   need?
3. Is Windows a supported platform that CI should cover, or are the Windows
   paths in `src/browser.mjs` best-effort?
