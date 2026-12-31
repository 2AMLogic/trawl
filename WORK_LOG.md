# Work Log

Chronological record of merged PRs and closed issues, newest first.
Maintained by the Loom Guide role; entries are appended automatically.

## Archives

- [2026-10](work_log/WORK_LOG_2026-10.md)

## Entries

### 2026-12-31

- **PR #295**: refactor: read the package version in one helper
- **PR #294**: refactor: replace no-op deferred imports in src/cli.mjs with static imports
- **PR #293**: test: share assertNeverRequested between the click and scroll tests
- **PR #292**: Refresh the roadmap after v0.6.0
- **Issue #282** (closed): Read the package version in one helper instead of three separate package.json reads
- **Issue #267** (closed): Replace the no-op deferred imports in src/cli.mjs with static imports
- **Issue #265** (closed): Share assertNeverRequested between the click and scroll tests
- **Issue #276** (closed): Share Readability article processing across Markdown document paths
- **Issue #291** (closed): Bring ROADMAP.md up to date with the 0.6.0 release and what has merged since

### 2026-12-30

- **PR #290**: Replace unreachable robots.txt cookie notice with a regression test
- **Issue #263** (closed): Remove the unreachable robots.txt omitted-cookie notice from trawl --cookies

### 2026-12-29

- **PR #288**: feat(mcp): expose no_readability on fetch_page
- **PR #286**: fix: create a fetch's missing profile directories as 0700 (#285)
- **PR #284**: feat: keep maths readable in Markdown output
- **PR #281**: feat: page truncated MCP link lists with offset and result_id
- **PR #280**: feat: absolute URLs, definition lists and details/summary in Markdown output
- **PR #273**: fix: leave inline data: payloads out of Markdown output
- **PR #275**: fix: keep superscript, subscript, strikethrough and checkbox state in Markdown
- **Issue #287** (closed): feat(mcp): expose no_readability on fetch_page for unfiltered Markdown extraction
- **Issue #285** (closed): Create missing --profile directories with 0700 ancestors on render() fetch paths, matching login and cookies import
- **Issue #283** (closed): Keep maths readable in Markdown output: formulas come out doubled or with their structure lost
- **Issue #278** (closed): Let MCP fetch_links and format="links" paginate truncated link lists with offset and result_id
- **Issue #279** (closed): Resolve relative link and image URLs and preserve definition lists and details/summary blocks in Markdown output
- **Issue #270** (closed): Leave inline image data out of Markdown output
- **Issue #269** (closed): Keep superscript, subscript, strikethrough and checkbox state in Markdown
- **PR #274**: feat: let an MCP client read the rest of a truncated page
- **Issue #271** (closed): Let an MCP client read the rest of a truncated page

### 2026-12-28

- **PR #272**: fix: keep code blocks intact in Markdown when the page uses plain &lt;pre&gt; (#268)
- **PR #259**: fix: keep tables as pipe tables in Markdown output
- **PR #264**: refactor: classify CLI cookies once in selectCookies
- **PR #266**: refactor: parse valued fetch CLI options through one branch
- **PR #261**: fix: include open shadow roots in text, html and markdown
- **PR #258**: fix: report a URL that is a download as a DownloadError, not the browser's call log
- **PR #260**: feat: say when a page has iframes that were not read, and offer to include them
- **Issue #268** (closed): Keep code blocks intact in Markdown when the page uses plain pre tags
- **Issue #254** (closed): Keep tables readable in Markdown output
- **Issue #257** (closed): Classify CLI cookies once in selectCookies
- **Issue #262** (closed): Parse valued fetch CLI options through one branch
- **Issue #253** (closed): Include text inside web components (open shadow roots) in text, HTML and Markdown output
- **Issue #256** (closed): Give a clear error when the URL is a download such as a PDF or CSV
- **Issue #255** (closed): Say when a page has iframes that were not read, and offer to include them

### 2026-12-27

- **PR #252**: refactor: share the render option mapping between the MCP fetch tools
- **PR #251**: refactor: use stateOrigin for the http(s) check in render() and the CLI
- **Issue #249** (closed): Share the render option mapping for the two MCP fetch tools
- **Issue #246** (closed): Remove the two private isHttpUrl copies and use stateOrigin for the http(s) check
- **PR #248**: feat: read sites behind HTTP Basic auth with a one-fetch credential
- **Issue #245** (closed): Read sites behind HTTP Basic authentication, without putting the password in argv

### 2026-12-25

- **PR #243**: feat: cancel a render with an AbortSignal; stop MCP calls on cancel or disconnect
- **PR #242**: refactor: remove the state.mjs pass-through exports from budget, cooldown and pacing
- **PR #241**: refactor: share one option parser between trawl login and cookies import
- **Issue #233** (closed): MCP: stop the render and close the browser when the client cancels a call or disconnects
- **Issue #240** (closed): Remove the state.mjs pass-through exports from budget, cooldown and pacing
- **Issue #237** (closed): Share one option parser between trawl login and trawl cookies import
- **PR #238**: refactor: remove the test-only isLaunchableBrowser and budget record wrappers
- **PR #236**: feat(mcp): report the HTTP status, the final URL and a downgraded wait
- **Issue #234** (closed): Remove two test-only wrappers: isLaunchableBrowser and the budget store's record()
- **Issue #232** (closed): MCP: report the HTTP status, final URL and wait downgrade, so an error page does not look like content

### 2026-12-24

- **PR #230**: fix(mcp): cut a truncated link list after a whole link
- **Issue #229** (closed): MCP: do not cut a link in half when fetch_links output is truncated
- **PR #227**: chore: release 0.6.0
- **PR #226**: chore: pre-release dependency, CI, docs, and tooling updates

### 2026-12-23

- **PR #220**: chore: drop dependency install from the release publish job
- **Issue #219** (closed): Publish the tagged npm package without a dependency install

### 2026-12-22

- **PR #223**: fix: follow XDG_CACHE_HOME in the Linux browser cache lookup
- **PR #222**: chore: install the CI browser with the locked playwright-core CLI
- **PR #216**: fix: resolve the links scope by locator before collecting anchors
- **Issue #221** (closed): Linux browser lookup ignores XDG_CACHE_HOME, unlike Playwright and trawl's state dir
- **Issue #218** (closed): Install the CI browser with the locked Playwright Core CLI
- **Issue #215** (closed): Link extraction mis-scopes a selector list: `-s 'nav, footer' -f links` emits `undefined` and drops the nav links

### 2026-12-21

- **PR #213**: docs: refresh the roadmap to 2026-12-21
- **PR #212**: chore(deps): Bump playwright-core from 1.65.1 to 1.65.2

### 2026-12-20

- **PR #210**: test: prove the page-budget lock across processes
- **PR #208**: test: share the subprocess contract between runBin and runCli
- **PR #206**: fix: share private profile-dir creation, add trawl mcp --help
- **Issue #209** (closed): test(budget): cross-process contention test for the page-budget lock, matching cooldown and pacing
- **Issue #207** (closed): Share the subprocess result and timeout contract between test helpers
- **Issue #204** (closed): Unify 0700 profile-ancestor creation across login and cookies import, and support trawl mcp --help

### 2026-12-19

- **PR #201**: fix: preflight trawl login and always close its browser
- **PR #203**: fix: read --option=value in cURL cookie and User-Agent parsers
- **Issue #199** (closed): Preflight trawl login arguments/URL, support --help, and close browser context on navigation failure
- **Issue #202** (closed): Support --option=value long options in cURL cookie and User-Agent parsers

### 2026-12-17

- **PR #197**: Bump Repo Skills 0.26.11 -> 0.29.20

### 2026-12-15

- **PR #194**: fix: preflight wait-until, timeout and settle before any request
- **Issue #193** (closed): Preflight waitUntil, timeout, settle, and blank CLI option values before budget reservation or network/browser work

### 2026-12-05

- **PR #189**: chore(deps): Bump cross-spawn from 7.0.6 to 7.1.2
- **PR #188**: feat: normalise percent-encoding in robots.txt path matching
- **PR #187**: chore: add macOS test job alongside Ubuntu matrix
- **Issue #185** (closed): Normalise percent-encoding on both sides of robots.txt path matching (RFC 9309 §2.2.2)
- **Issue #186** (closed): Run the test suite on macOS in CI, alongside the Ubuntu matrix

### 2026-11-30

- **PR #183**: chore(deps): Bump playwright-core from 1.65.0 to 1.65.1

### 2026-11-29

- **PR #179**: chore: resync installed Loom surfaces

### 2026-11-28

- **Issue #180** (closed): Loom resync manifest prune never covers .claude/commands/loom/ — orphan installed_files rows persist across every pass

### 2026-11-23

- **PR #176**: chore(deps): Bump turndown from 7.2.4 to 7.2.5 in the minor-and-patch group
- **PR #177**: chore(deps): Bump playwright-core from 1.64.1 to 1.65.0

### 2026-11-19

- **PR #173**: fix: exempt loopback origins from the page budget and default pacing floor
- **PR #172**: ci: gate npm publishing on the protected npm-publish environment
- **PR #171**: refactor: fold per-origin state-store glue into shared state.mjs helpers
- **Issue #169** (closed): Consolidate per-origin state-store boilerplate (lock glue, file paths, ABSENT) into state.mjs
- **Issue #164** (closed): Exempt loopback origins from the page budget and default pacing
- **PR #168**: docs: add .repo/release-policy.md for release-PR flow and manual npm publish
- **PR #167**: docs: require a CHANGELOG [Unreleased] entry for user-visible changes
- **PR #163**: chore: point repo URLs at 2AMLogic/trawl
- **PR #162**: chore: repo hygiene — ROADMAP/README for 0.5.0, Repo Skills 0.26.11
- **PR #161**: chore: release 0.5.0
- **PR #159**: docs: state the shipped per-origin page budget in agent conventions
- **PR #157**: test: give scroll seam tests an existing executablePath so they run without Chromium
- **PR #155**: Move MCP scroll count into _meta; drop dead bottom-timeout wording; name message-less step failures
- **Issue #166** (closed): Record the release procedure in .repo/release-policy.md (release PR, merge-commit tag, npm publish)
- **Issue #165** (closed): Keep CHANGELOG [Unreleased] in step with merged behaviour changes
- **Issue #156** (closed): CLAUDE.md still says the per-origin page budget is "planned, not built"
- **Issue #154** (closed): Scroll seam tests fail instead of skipping on a Chromium-less host
- **Issue #153** (closed): Scroll-step polish: MCP result metadata field, unreachable bottom-timeout message, implicit scrollsPerformed invariant
- **Issue #152** (closed): Is a Cloudflare managed challenge ever served with HTTP 200? (detectChallenge's 200 branch is unproven in the wild)
- **PR #151**: test: replay a live Cloudflare managed-challenge capture through render()
- **PR #150**: feat: add scroll steps so lazy-loaded listings can be read past the first screen
- **PR #148**: feat: enforce a shared per-origin page budget and slower default pacing
- **PR #147**: feat: refuse top-level block pages and record a per-origin cooldown
- **PR #146**: feat: make robots.txt advisory for single-page reads, add --respect-robots
- **Issue #149** (closed): Verify detectChallenge against a real Cloudflare managed challenge (capture a live fixture)
- **Issue #145** (closed): Add a scroll step so lazy-loaded listings can be read past the first screen
- **Issue #143** (closed): Make robots rules advisory for single-page reads and expose strict opt-in
- **Issue #142** (closed): Stop output and persist a cooldown on top-level block pages
- **Issue #141** (closed): Enforce a shared per-origin page budget and slower default pacing
- **Issue #140** (closed): Make robots.txt advisory by default; limit abuse by rate and volume instead

### 2026-11-18

- **PR #137**: ci: run CI on merge-group trees with isolated concurrency
- **Issue #138** (closed): ci: CodeQL default-setup contexts are outside the merge-group audit's reach
- **Issue #136** (closed): ci: qualify PR checks for GitHub merge queues

### 2026-11-15

- **PR #134**: docs: refresh ROADMAP.md tracker state as of 2026-11-15
- **PR #133**: docs: refresh README Status with current capabilities and ROADMAP/CHANGELOG links
- **PR #132**: tests: give the shared runCli runBin's 60s timeout and signal contract
- **Issue #130** (closed): tests: three local runCli helpers spawn the CLI with no timeout, so a hang wedges the whole node --test run
- **Issue #124** (closed): ROADMAP.md: refresh the stale tracker state — the Now, Next and Blocked sections describe finished work
- **Issue #112** (closed): README: bring the Status section up to date and link ROADMAP.md
- **PR #129**: fix: a signal-killed child reports code 124 from the shared runBin helper
- **PR #128**: refactor: remove pacingOrigin/cooldownOrigin aliases of stateOrigin
- **PR #108**: docs: roadmap as of 2026-11-13
- **Issue #122** (closed): tests: runBin reports exit code 0 when the 60s timeout kills the child, so a hang looks like a silent empty-output failure
- **Issue #120** (closed): Remove the pacingOrigin/cooldownOrigin aliases: three names for one stateOrigin

### 2026-11-14

- **PR #127**: refactor: consolidate the copy-pasted test HTTP fixture servers into tests/helpers.mjs
- **PR #126**: test: hand the guard's resolved browser to HOME-overridden runBin subprocesses
- **PR #119**: feat: re-export the cookie helpers from the package entry point
- **Issue #123** (closed): Remove the duplicated test HTTP fixture servers: the helper group #115 missed (serve vs serveLogged, 23 copies of the listen/close trailer)
- **Issue #116** (closed): tests: cookies-fetch runBin tests fail instead of skipping when Chromium is only in HOME's Playwright cache
- **Issue #111** (closed): Library: cookie helpers named in the README cannot be imported from the installed package
- **PR #121**: test: share the browser guard, runBin and assertNoValue via tests/helpers.mjs
- **PR #117**: feat: accept wait_until, settle_ms and timeout_ms on the MCP tools
- **PR #114**: feat: honour `*` wildcard and `$` end anchor in robots.txt rule paths
- **Issue #118** (closed): Deduplicate the haveBrowser test guard into one helper, and make it actually check launchability
- **Issue #115** (closed): Consolidate duplicated test helpers into tests/helpers.mjs (7 copies of the browser skip guard, 5 of runBin, 3 drifted assertNoValue)
- **Issue #110** (closed): MCP: accept wait_until, settle_ms and timeout_ms on fetch_page and fetch_links
- **Issue #109** (closed): robots.txt: support `*` and `$` in Allow/Disallow paths (RFC 9309 section 2.2.3)

### 2026-11-12

- **PR #105**: Bump Repo Skills 0.26.0 -> 0.26.1

### 2026-11-10

- **PR #104**: chore: repo hygiene — README har-redact note, Repo Skills 0.26.0, Loom 0.19.1285
- **PR #103**: chore: release 0.4.0
- **Issue #100** (closed): login: warn when the profile's browser marker will be ignored (group/other-writable)
- **PR #102**: fix(login): warn when the profile's browser marker will be ignored
- **Issue #97** (closed): Robots redirect hint appears on a Disallow verdict and suggests fetching the other origin
- **PR #101**: fix(robots): keep the cross-origin redirect hint off rule denials
- **PR #99**: fix(login): marker follow-ups from the #98 review
- **Issue #95** (closed): trawl login launches chrome-headless-shell, so no window ever appears (and it says one did)
- **Issue #96** (closed): trawl login never finishes on macOS when the user closes the window
- **PR #98**: fix(login): open a headed browser and finish when the window closes
- **Issue #93** (closed): Profile robots request sends partitioned cookies; README/CHANGELOG still describe the context.request design
- **PR #94**: fix(robots): keep partitioned cookies off the --profile robots request; README/CHANGELOG match main
- **Issue #89** (closed): --profile robots.txt check is refused when the profile holds a cookie above U+00FF (ERR_INVALID_CHAR)
- **PR #90**: fix(robots): send robots.txt cookies as UTF-8 bytes via Node fetch on --profile
- **Issue #91** (closed): Robots Cookie header: library cookies with ';' in a value or '=' in a name reach robots.txt mis-split
- **PR #92**: fix(cookies): omit ; and name = cookies from the robots.txt Cookie header
- **Issue #36** (closed): Import browser cookies (HAR / cookies.txt / cURL) into a profile, with auth-cookie stripping by default
- **Issue #87** (closed): Robots Cookie header: invalid header values break --cookies fetches and leak cookie content in the error
- **PR #88**: fix(robots): keep the robots.txt Cookie header fetch-safe and out of errors
- **Issue #84** (closed): Optional redaction of cookie headers in --har output (--cookies and --profile)
- **PR #85**: feat(har): add opt-in --har-redact for cookie and credential values
- **Issue #79** (closed): Cookie import 4/4: send imported cookies on the robots.txt request
- **PR #86**: feat(robots): send the fetch's cookies on the robots.txt request
- **Issue #78** (closed): Cookie import 3/4: --cookies <file> on fetch
- **PR #83**: feat(cli): add trawl <url> --cookies <file> for a one-off fetch
- **Issue #77** (closed): Cookie import 2/4: trawl cookies import --profile
- **PR #82**: feat(cli): add trawl cookies import --profile
- **Issue #76** (closed): Cookie import 1/4: src/cookies.mjs parsers, filters and auth-cookie deny list
- **PR #81**: feat: add cookies module with HAR/Netscape/cURL parsers, filters and redacting summary
- **Issue #74** (closed): Add a test that the README usage block and MCP tool table match the CLI and MCP schema
- **PR #80**: test: pin README usage block and MCP tool table to --help and TOOLS

### 2026-11-07

- **PR #75**: Bump Repo Skills 0.25.7 -> 0.25.10

### 2026-11-05

- **Issue #71** (closed): Make package.json engines match the Node versions CI tests (drop EOL Node 20)
- **PR #73**: chore: require Node 22 or newer in engines
- **Issue #70** (closed): Add direct unit tests for src/state.mjs createFileLock eviction rules
- **PR #72**: test: add direct unit tests for state.mjs lock, atomic write and origin keys

### 2026-11-04

- **PR #69**: chore: update Loom 0.19.1262 → 0.19.1263 and Repo Skills 0.25.5 → 0.25.7
- **Issue #67** (closed): Align .github/dependabot.yml with org dependency policy (cooldown, labels, schedule)
- **PR #68**: chore(deps): align dependabot.yml with org dependency policy
- **PR #66**: docs: list -h/--help and -v/--version in the README usage block
- **PR #65**: chore: update Loom 0.18.0 → 0.19.1262 and Repo Skills 0.7.0 → 0.25.5
- **PR #63**: chore: date the 0.3.0 changelog for release
- **Issue #58** (closed): Pacing timing tests are flaky on loaded CI runners
- **PR #62**: test: assert pacing on recorded stamps, not start() times
- **Issue #40** (closed): Champion: Merge-Risk Hold Digest
- **Issue #39** (closed): Record a per-origin cooldown after 429/503 and refuse requests until it expires
- **PR #61**: Record a per-origin cooldown after 429/503 and refuse requests until it expires
- **PR #53**: chore(deps): Bump fast-uri from 3.1.7 to 3.1.9
- **Issue #43** (closed): tests/robots.test.mjs contains literal NUL/SOH bytes, so git treats it as binary
- **PR #60**: test(robots): escape raw NUL/SOH bytes in the garbage-input test
- **PR #45**: chore(deps): Bump the minor-and-patch group across 1 directory with 2 updates
- **PR #47**: chore(deps): Bump proxy-addr from 2.0.7 to 2.0.8
- **PR #48**: chore(deps): Bump hono from 4.13.7 to 4.13.16
- **PR #49**: chore(deps): Bump @modelcontextprotocol/sdk from 1.30.1 to 1.32.0
- **PR #52**: chore(deps): Bump ip-address from 10.7.2 to 10.7.4
- **PR #54**: chore(deps): Bump body-parser from 2.3.0 to 2.4.0
- **PR #55**: chore(deps): Bump zod from 4.4.3 to 4.6.7
- **PR #59**: chore(deps): Bump @hono/node-server from 2.0.12 to 2.1.6
- **Issue #56** (closed): Add a click step (--click <css>) to press buttons before extraction
- **PR #57**: Add --click steps to press elements before extraction
