# Work Plan

Roadmap generated from current GitHub label state by the Loom Guide role.
The region between the markers is machine-generated and overwritten wholesale.

<!-- guide:plan-body:start -->
_Generated: 2026-12-25T01:15:25Z (snapshot; compare against live labels)_
## Operator Attention: Merge-Risk-Hold Pileup

Judge-approved PRs under a hold (`loom:blocked` or `loom:operator`) — a human merge decision, or the prerequisite shown, is missing.

_None._

## Very Important

`loom:very-important` (one counts per workspace); every stage takes these first.

_None._

## Important

`loom:important`; taken before unlabelled work.

_None._

## Ready

Human-approved issues (`loom:issue`) ready for implementation — excluding held (`loom:blocked`/`loom:operator`/`loom:frozen`), `loom:building`, and issues with an open linked PR (native admission `OPEN_PR`; listed under Issues with Open PRs).

- **#232**: MCP: report the HTTP status, final URL and wait downgrade, so an error page does not look like content

## Issues with Open PRs (Not Dispatchable)

`loom:issue` issues an open linked PR already holds — native admission would refuse them (`OPEN_PR`); listed with the PR and its stage, not counted above.

_None._

## In Progress

Issues currently being built (`loom:building`).

_None._

## PRs Awaiting Review

PRs waiting on Judge (`loom:review-requested`).

_None._

## Approved (Awaiting Merge)

PRs that passed review (`loom:pr`); unmarked PRs are queued for Champion auto-merge, PRs marked `*(held …)*` are not (the hold decides).

_None._

## Proposed

Issues carrying `loom:curated`.

- **#232**: MCP: report the HTTP status, final URL and wait downgrade, so an error page does not look like content *(curated)*
- **#233**: MCP: stop the render and close the browser when the client cancels a call or disconnects *(curated)*

## Proposed (Architect / Hermit)

- **#234**: Remove two test-only wrappers: isLaunchableBrowser and the budget store's record() *(hermit)*

## Epics

_None._

## Backlog Balance

| Bucket | Count |
|------|-------|
| Operator merge-risk holds | 0 |
| Very important | 0 |
| Important | 0 |
| Ready (`loom:issue`, net of holds/building/open-linked-PRs) | 1 |
| In Progress (`loom:building`) | 0 |
| Held, no other bucket | 1 |
| PRs awaiting review | 0 |
| Approved PRs awaiting merge | 0 |
| Curated | 2 |
| Architect / Hermit proposals | 1 |
| Active epics | 0 |
<!-- guide:plan-body:end -->
