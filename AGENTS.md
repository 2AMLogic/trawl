## Design rule: robots.txt is advisory

**trawl does not gate a user-directed page read.** Loading a page at a human
pace on a user's instruction is the same act as that user opening it in a
browser. `robots.txt` is advisory by default (`--respect-robots`, library
`respectRobots: true`, MCP `respect_robots` is the opt-in strict mode;
`--ignore-robots` is a no-op), and no change may make a single paced read fail
because of it. Abuse is limited by rate and volume: the per-origin pace,
cooldowns on blocks (403/429/503 and challenge pages served with 200,
[#142](https://github.com/2AMLogic/trawl/issues/142)), and the absence of any
crawl mode. A shared per-origin page budget is built: 60 renders per origin
per rolling hour, 200 per rolling day, shared by the CLI, library and MCP
entry points through the same state directory. Past either limit a call is
refused before any request is made, with exit code 5, until a slot rolls
free; `--ignore-budget` (library `ignoreBudget: true`) skips the refusal
only. See [#141](https://github.com/2AMLogic/trawl/issues/141), which built
it. Loopback origins — `localhost`, any `127.0.0.0/8` literal, `[::1]`,
matched literally with no DNS lookup — are exempt from the page budget and
the default pacing floor ([#164](https://github.com/2AMLogic/trawl/issues/164),
operator ruling in a comment there): the limits protect third-party sites,
and a loopback server is the caller's own. A loopback render neither reserves
nor records a budget slot, and its omitted `--min-interval` means 0 ms with
no jitter; an explicit `--min-interval` and any `Crawl-delay` still apply,
and cooldowns are unchanged. A proposal to add a new refusal on the fetch
path needs an operator
decision, recorded in an issue, before it ships. See
[#140](https://github.com/2AMLogic/trawl/issues/140); the named test
"default flags fetch a page on a Disallow: / origin" in `tests/render.test.mjs`
fails if the refusal comes back.

## Changelog rule: user-visible changes ship their entry

**A PR that changes user-visible behaviour (CLI flags, defaults, exit codes,
library or MCP surface) adds or updates a `CHANGELOG.md` `[Unreleased]` entry
in the same PR, creating the section if absent; internal-only changes need
none.** If a PR changes behaviour an existing `[Unreleased]` entry describes,
edit that entry — the section must not contradict itself — and keep a single
heading per type (`### Changed` etc.). For Judge, a user-visible behaviour
change with no matching changelog edit is a review finding. Recorded after
0.5.0 shipped missing and stale `[Unreleased]` entries, caught only by hand
at release time (#161); full rule in `CLAUDE.md` → Project conventions.

## Direction

Where this project is going, and what is next, is in [`ROADMAP.md`](ROADMAP.md).
Read it before proposing or planning work. `WORK_PLAN.md` is a generated
snapshot of the tracker, not direction.

<!-- BEGIN LOOM ORCHESTRATION (AGENTS) -->
This repository uses [Loom](https://github.com/rjwalters/loom) for AI-powered development orchestration (dual-runtime: Claude Code reads `CLAUDE.md`; OpenAI Codex CLI and other AGENTS.md-aware runtimes read this file). See the Loom repository for the full guide (roles, labels, worktrees, configuration). When installed, Loom also writes a locally-substituted copy of the runtime-neutral guide to `.loom/AGENTS.md`.

Work is coordinated through `loom:` labels on issues and pull requests, and the same roles run either under `loom-daemon` or by hand in an attended session — daemon mode is optional. Create the labels once with `.loom/scripts/sync-labels.sh` (an install ships `.github/labels.yml` but does not create the labels on the forge). A pull request ready for review carries `loom:review-requested`; Judge reviews it and applies `loom:pr` (approved) or `loom:changes-requested`; Doctor fixes a `loom:changes-requested` pull request and returns it to `loom:review-requested`. Only a `loom:pr` pull request gets merged, and always via this repo's merge script (`.loom/scripts/merge-pr.sh`) — never a raw forge merge command such as `gh pr merge`. Full state machine: `.loom/docs/label-state-machine.md`.
<!-- END LOOM ORCHESTRATION (AGENTS) -->
