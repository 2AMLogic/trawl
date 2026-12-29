# trawl

**curl for the JavaScript web.**

`curl` gives you the HTML the server sent. For a client-rendered app that's
an empty `<div id="root">`. `trawl` renders the page in headless Chromium
first, then prints what a human would actually see.

```console
$ curl -s 'https://qwen.ai/blog?id=qwen3.8' | wc -w
1

$ trawl 'https://qwen.ai/blog?id=qwen3.8' | wc -w
5068
```

## Install

Requires Node 22 or newer.

```sh
npm install -g @rjwalters/trawl
npx --yes playwright install chromium --only-shell   # one-time browser fetch
```

`trawl` depends on `playwright-core`, not the full `playwright` package, so
installing it does not download a browser. A fetch will use, in order: an
explicit `--executable-path`, `$TRAWL_EXECUTABLE_PATH`, the browser
`trawl login` recorded in the `--profile` directory (if any; see
[Auth walls & signed-in sessions](#auth-walls--signed-in-sessions)), a cached
`chrome-headless-shell`, then a system Chrome/Chromium. `trawl login` itself
needs a browser that can open a window, so it never uses the headless shell
(see below).

## Usage

```
trawl <url> [options]
trawl login <origin>       Open a headed browser to sign in; saves the
                            session to --profile <dir> / $TRAWL_PROFILE_DIR
                            (defaults to ~/.trawl/profile)
trawl cookies import <file> --profile <dir>
                            Copy cookies from a HAR, a Netscape cookies.txt
                            or a copy-as-cURL command into a profile (below)
trawl mcp                  Serve fetch_page/fetch_links over MCP (stdio)

  -f, --format <fmt>       text | html | links | title | markdown (md)
                                                               (default: text)
      --no-readability     Skip article extraction for -f markdown
      --include-frames     Also read the text of the page's visible iframes
                            in -f text and -f markdown. Each frame's text
                            follows the page's own under its URL or an inline
                            frame label. By default stderr lists those frames
  -s, --selector <css>     Extract only this element
  -w, --wait-for <css>     Block until this selector appears
      --click <css>        Click the first match after load, before
                            extracting. Repeatable; runs in the order given.
                            Each waits until visible (up to --timeout), then
                            --settle (at least 250ms). Fails (exit 1) if it
                            never appears, or if a click would load another
                            page.
      --then-wait <css>    After the preceding --click, block until this
                            selector appears
      --scroll <target>    Scroll the loaded page before extracting:
                            "bottom" scrolls to the page's current bottom
                            (lazy loaders append rows when they see it),
                            anything else is a CSS selector to bring into
                            view. Repeatable; runs in the order given, after
                            any --click, each followed by --settle. Fails
                            (exit 1) if a selector never matches (within
                            --timeout), or if a scroll would load another
                            page.
      --max-scrolls <n>    Cap on --scroll steps              (default: 3)
      --settle <ms>        Extra pause after load                (default: 0)
      --wait-until <ev>    load | domcontentloaded | networkidle
                                                        (default: networkidle)
      --timeout <ms>       Navigation/selector timeout       (default: 30000)
  -o, --output <file>      Write to a file instead of stdout
  -A, --user-agent <ua>    Override the User-Agent
      --har <file>         Write a HAR 1.2 network trace to this file.
                            It records cookie headers, values included, for
                            any fetch that sends cookies (--cookies or
                            --profile), and the Authorization header of a
                            fetch that signs in with --http-auth-file
      --har-omit-content   Record HAR metadata only, no response bodies
                            (cookie and Authorization headers and values are
                            still recorded)
      --har-redact         Redact cookie and Authorization header values in
                            the HAR
      --executable-path <p>  Chromium binary to use
      --screenshot <file>  Also write a PNG screenshot to this path
      --full-page          Screenshot the whole scroll height
      --viewport <WxH>     Viewport size, e.g. 1280x800     (default: 1280x2000)
      --respect-robots     Refuse the read if robots.txt disallows the path or
                            cannot be fetched. Default: robots.txt is advisory
                            (its Crawl-delay still applies)
      --ignore-robots      Accepted for compatibility; does nothing
      --min-interval <ms>  Minimum gap between requests to one origin,
                            across separate runs; Crawl-delay still wins if
                            larger. 0 drops the floor only. Max 60000.
                             (default: 3000, plus 0-500ms jitter;
                             loopback origins — localhost, 127.x, [::1] —
                             default to 0 with no jitter)
      --no-pacing          Don't pace requests across runs (Crawl-delay is
                            still honored within a run). Pacing state lives
                            in $TRAWL_STATE_DIR, else
                            ${XDG_CACHE_HOME:-~/.cache}/trawl
      --ignore-cooldown    Fetch even if the origin is cooling down after a
                            403/429/503 block (see exit code 4). Bypasses the
                            refusal only: pacing and any Crawl-delay still
                            apply, and a new block is still recorded.
      --ignore-budget      Render even if the origin has used up its page
                            budget — 60 per rolling hour, 200 per rolling
                            day, shared by every trawl entry point through
                            the same state directory (see exit code 5).
                            Loopback origins (localhost, 127.x, [::1]) are
                            exempt: never counted, never refused. Bypasses
                            the refusal only: the attempt is still counted,
                            and cooldowns and pacing still apply.
      --profile <dir>      Persistent browser profile (cookies/localStorage
                            survive across runs); also $TRAWL_PROFILE_DIR.
                            Populate one with "trawl login" (which defaults
                            this to ~/.trawl/profile, shared across every
                            origin, if you don't pass --profile/
                            $TRAWL_PROFILE_DIR there either). A plain fetch
                            stays isolated (no persistence) unless you pass
                            --profile/$TRAWL_PROFILE_DIR here too.
      --cookies <file>     Send the cookies from a HAR, a Netscape
                            cookies.txt or a copy-as-cURL command with this
                            one fetch; no profile or cookie store is written
                            (--har records them unless --har-redact). Filtered as cookies
                            import is (below: same defaults, and --domain,
                            --allow, --include-auth work here too). Prints
                            names/domains/expiry to stderr under -S, or when
                            any were dropped; never values. Not with
                            --profile/$TRAWL_PROFILE_DIR: use cookies import
                            to keep them. The robots.txt request carries
                            the ones that match it.
      --http-auth-file <f>  Sign in with HTTP Basic auth for this one fetch.
                            The file — or "-" for stdin — holds
                            "username:password" on its first line, so the
                            password never goes in argv. Sent only to the
                            URL's own origin, and only when it asks; never to
                            a site the page redirects to or loads from, and
                            never stored (not in --profile either). A
                            rejected login exits 6. --har records the header
                            unless --har-redact
      --no-auth-check      Skip login-wall detection (see "Auth walls" below)
  -S, --show-status        Print HTTP status + final URL to stderr
  -h, --help               Show this help
  -v, --version            Show version

Cookie import (trawl cookies import <file>):
                            Writes the file's cookies into --profile <dir>
                            (or $TRAWL_PROFILE_DIR; required, no default) for
                            a later "trawl <url> --profile <dir>". Prints
                            names, domains and expiry only, never values.
                            Session cookies are kept for 7 days. Expired
                            cookies are dropped, and so are sign-in
                            cookies (best-effort list: AUTH_COOKIES in
                            src/cookies.mjs). Cookies the browser would
                            refuse are skipped by name. If none are left,
                            nothing is written and the exit code is 1.
                            Delete the source file afterwards.
                            These three filters also apply to --cookies:
      --domain <host>      Only cookies that would be sent to this host
      --allow <names>      Only these cookie names (comma-separated)
      --include-auth       Keep sign-in cookies too
```

```sh
trawl https://example.com/spa                      # rendered text
trawl https://example.com -f links                 # href<TAB>text, one per line
trawl https://example.com -s '#main' -f html       # one subtree, as HTML
trawl https://example.com -f md                    # article, as Markdown
trawl https://example.com -w '.loaded' --settle 500
trawl https://example.com --click '#show-details' --then-wait '#details' -s '#details'
trawl https://example.com/listing --scroll bottom --scroll bottom --settle 300
trawl https://example.com --har trace.har          # + the full network trace
trawl https://example.com --screenshot page.png --full-page   # text + a PNG
trawl login https://example.com --profile ~/.trawl/example    # sign in once
trawl https://example.com --profile ~/.trawl/example           # reuse the session
trawl cookies import cookies.txt --profile ~/.trawl/example    # or bring cookies
trawl https://example.com --cookies cookies.txt                # or just this once
```

### Clicking before extraction

Some content only exists after a person presses something: a "show more", an
expandable details panel, a transcript pane. `--click <css>` presses it.
After the page loads (and any `--wait-for` / `--settle`), each `--click` waits
for the first element matching its selector to become visible, clicks it,
then pauses for `--settle` (at least 250 ms after each click). Repeat the flag to click several things; they run
in the order given. Extraction (`-s`, `-f`) then reads the page as usual:

```sh
trawl https://example.com/video --click 'button.show-transcript' \
      --then-wait '#transcript' -s '#transcript'
```

`--then-wait <css>` belongs to the `--click` right before it, and blocks until
that selector is visible — for a panel that loads its contents after the
click. Pair them by writing them next to each other; a `--then-wait` with no
`--click` before it, or two for one click, is a usage error.

A selector that never shows up within `--timeout` fails the run with exit
code 1 and names the step (`click step 2 of 3 ("#more"): no visible,
clickable element matched within 30000ms`) rather than handing back a page
that silently lacks what you asked for.

A click only presses an element already on the page. One that would load a
different page — a link, a form submit, a popup or `target=_blank` link, a
script that sets `location` a moment later — is stopped before the request
goes out and fails the run, so a `trawl` run still fetches exactly one page,
and every request it makes stays [paced](#etiquette). Fetch that other URL
directly instead. Once a click has happened the guard stays on for the whole
run, through extraction and `--screenshot`, so a navigation can never swap
in the other page however late it starts; the 250 ms pause after each click
is there so a click handler's short-timer navigation is caught and reported
against the step that caused it. Scripts on the page can still make their
own background requests in response to a click, as they would for a person.

### Scrolling before extraction

Many listing pages render a first screen of rows and load the rest as the
reader scrolls, so a plain fetch returns only what the first viewport
triggers. `--scroll <target>` scrolls the loaded page before extracting:
`bottom` scrolls to the page's current bottom — where a lazy loader appends
more rows once it sees you — and any other value is a CSS selector whose
first match is scrolled into view. Repeat the flag to scroll several times;
they run in the order given, after any `--click`, and each is followed by
`--settle` so what the previous scroll appended is in place before the next
one looks for the (moved) bottom:

```sh
trawl https://example.com/listing --scroll bottom --scroll bottom --settle 300
trawl https://example.com/listing --scroll '#more-results' --settle 500
```

Scrolling happens inside the one page load: it reveals content on the page
trawl already fetched, it never opens a second one. A scroll handler that
tries to load a different page — the same guard clicks use — is stopped
before the request goes out and fails the run, so scrolling stays paced and
makes no request of its own beyond the page itself. A selector that never
matches within `--timeout` fails the run naming the step and selector
(`scroll step 1 of 2 ("#more"): no element matched, or it could not be scrolled into view, within 30000ms`).

`--max-scrolls` caps how many steps a run may make, defaulting to 3; a
longer listing raises it explicitly (`--max-scrolls 10`). A list longer than
the cap, or a bad cap, is a usage error before any request is made. The run
reports what it did as `performed 2 scrolls` on stderr (stdout stays exactly
the extracted content); library callers get the count as `scrollsPerformed`,
and MCP clients as `_meta.scrollsPerformed` on the tool result.

### Markdown

`-f markdown` (alias `md`) runs Mozilla Readability against the rendered page
to drop nav/footer chrome, then converts what's left to Markdown, so headings,
lists, links, and fenced code all survive. Readability is tuned for articles
and can eat the content on docs sites and single-column apps — pass
`--no-readability` to convert the page as-is, or use `-f text`, which is never
filtered.

A `<pre>` block becomes a fenced code block, with or without a `<code>` inside,
on either path. Its spacing and characters are kept as they are, highlighter
markup leaves only its text, and `<br>` breaks the line. The fence names the
language when a class on the block, its `<code>` or its parent does
(`language-js`, `highlight-source-shell`). A pipe-table cell cannot hold a
fence, so a block in one is written as inline code on one line.

Markdown replaces an image or link's `data:` address with `data:omitted` and
keeps the alt text, title or link text. An image named directly by
`--selector` appears as `![Logo](data:omitted)`. Use `-f html` to get the data
from the page or from the image's containing element.

Relative link and image addresses are written as absolute ones, on either
path, resolved as the browser resolves them: against the address reached after
redirects, the page's `<base href>`, or an included frame's own address. A
`#fragment` link stays as it is unless a `<base href>` points it elsewhere.
Without Readability, an address that is already absolute, `mailto:` and `tel:`
included, is left as written, as is one that cannot be parsed.

A definition list's terms are bold and its definitions are list items. A
`<details>` element's summary is a bold paragraph of its own, ahead of the
body:

```markdown
**Term**

-   Definition

**Summary**

Body text.
```

A pipe-table cell cannot hold a list, so a definition there follows a colon:
`**Term** : Definition`.

Formatting that changes meaning is kept, in prose and in table cells, on
either path:

```markdown
10<sup>6</sup> molecules of H<sub>2</sub>O<sup>[1](#fn)</sup>, ~~$12~~ $9

-   [x] Signed up
-   [ ] Verified
```

Superscripts and subscripts are written as `<sup>` and `<sub>` tags, which
GFM renders, and a link inside one stays a Markdown link. `<del>`, `<s>` and
`<strike>` become `~~text~~`, or `<del>` where tildes would not parse (around
whole paragraphs, or text with a `~` of its own). A list item with a checkbox
starts with `[x]` or `[ ]`: the box's state when the page is read, not the
`checked` attribute it was written with. Inline code containing any of these
elements is written as `<code>` with the tags and links inside. A `<pre>` block
keeps its text only. Selecting a task item or a superscript, subscript or
struck element directly with `--selector` keeps its notation. Formatting done
with CSS alone is not detected.

A formula is written once, on either path. Where the page carries its TeX
source (KaTeX, MediaWiki and other MathML with an `x-tex` annotation or an
`alttext`), that source is written unescaped, as `$...$`, or `$$...$$` for
display maths:

```markdown
Energy is $E = mc^2$, so

$$m = \frac{E}{c^2}$$
```

The TeX is put on one line, without its `%` comments. A `$` inside `\text{}`
becomes `\(` or `\)`. In a table cell, `|` and `\|` are written `\vert` and
`\Vert`, so they do not end the cell.

MathML with no TeX source, such as MathJax 3's, is written as inline code in
this plain form:

| Formula | Written as |
| --- | --- |
| Fraction | `a/b`, `(a+b)/c` |
| Power, subscript | `x^2`, `x_i`, `x_i^2`, `x^(n+1)` |
| Root | `√(y)`, `√[3](y)` |
| Sum or limit with bounds | `∑_(i=1)^n i`, `lim_(x→0)` |
| Matrix (rows split by `;`) | `matrix(1, 2; 3, 4)` |
| Stack without a bar (binomial) | `atop(n, k)` |

Parentheses mark any part that is more than one token. An accent is written as
the script it is drawn as (`x^¯`). The HTML drawing that KaTeX or MathJax puts
beside the MathML is not printed, nor is Wikipedia's fallback image of a
formula. A page that only draws its formulas, with no MathML, prints as before,
and `-f text` is not affected by any of this.

A table becomes a pipe table with the same rows and columns, on either path,
and its cells keep their links and inline code:

```markdown
| Plan | Price |
| --- | --- |
| Basic | `$5` |
```

Rows follow browser table order, with head rows first and foot rows last.
The first row is the header when it sits in a `<thead>` or is all `<th>`.
A table without one gets an empty header row, which Markdown requires. A
`<br>` or a block element (`<p>`, a list) inside a cell is joined onto the
cell's one line. Pipes are escaped inside cells, including links and inline
code. Inline code containing a backslash immediately before a pipe uses a
`<code>` tag with character references so GFM readers preserve both characters.
`colspan` and `rowspan` cells sit in their first row and column and leave
the cells they span empty. A rowspan stops at the end of its row group
(`<thead>`, `<tbody>` or `<tfoot>`).
`rowspan="0"` covers all remaining rows in that group.

A `<caption>` becomes a paragraph before the table, even when the table has
no rows or a single cell. A table with one row and one column is unwrapped,
keeping the cell's original structure. A table nested in a cell is written
on one line inside that cell. Readability still drops tables it takes for
layout.

With `--no-readability`, a `--selector` naming a `table`, `tbody` or `tr`
converts the matches as tables. Rows and sections from each table stay
together, with separate headers for separate tables. Selected rows keep the
width of the source table and the original position of every cell, including
when an omitted row spans into the selection.

### Web components (shadow DOM)

Many sites build their pages from web components, which render into *shadow
roots* that an ordinary DOM read does not see. `trawl` prints what a page
shows, so `-f text`, `-f html` and `-f markdown` include the content of every
**open** shadow root in the order it is displayed: a component's shadow
content takes the place of its host, and each `<slot>` shows the light DOM
assigned to it (its fallback content when nothing is), so nested components
work and slotted content appears exactly once, where the slot sits. Inside a
shadow root, text and Markdown include visible content inside `display: contents`
wrappers. Hidden elements and `<script>`/`<style>` text stay out of text
and Markdown output. `-f html` keeps them as markup, as it does for the rest
of the page. A **closed** shadow root is not read: its content is not
reachable, so its host prints with its light DOM only. `--selector` works for
an element that contains a component, for the host itself and for an element
inside an open shadow root. Link extraction already follows open roots. On
pages without open shadow roots, all formats read the ordinary DOM. The CLI, the library and the MCP server all read the
same content in the page and in any frame read with `--include-frames`.

### Iframes

`-f text`, `-f markdown` and `-f html` read the page's own document. A page
that puts its document, form or viewer in an iframe used to come back looking
nearly empty, with nothing to say so. When the page shows an iframe that has
text in it — a visible frame at least 2 pixels wide and tall, not a
hidden or 1×1 helper, and not one holding nothing — trawl now says so on
stderr, naming each such frame:

```
trawl: 2 iframes with text were not read (https://example.com/doc, https://viewer.example.net/1). Pass --include-frames to include their text.
```

`--include-frames` reads those frames in. Each frame's text follows the page's
own text, in the order of the page's `<iframe>` elements, under a line saying
where it begins and which frame it is:

```
--- frame: https://example.com/doc ---
The frame's text, as shown…
```

For a `data:` URL, the notice, metadata and heading use a short label such
as `data: (iframe 1)`. The number is the frame's position among the visible
iframes in scope, starting at 1. The label leaves out the embedded document.

Markdown gets the same sections with the frame converted the same way as the
page (`--no-readability` applies to frames too). Nothing extra is fetched to
do this: the frames are the ones the page itself already loaded, read as they
stand, so the run makes no request beyond the page's own and its pacing, page
budget, `robots.txt` and cooldown behavior are unchanged. A frame that fails
to load or disappears leaves the page and its other frames readable.
`-s/--selector` includes a selected iframe and frames inside the selection,
including those in open shadow roots. `-f html` keeps the page's exact
markup, including any inline `src` attributes, and reports omitted frames
on stderr. `-f links` and `-f title` skip frame extraction.

### Pages that never go idle

The default `--wait-until networkidle` waits for the page to stop making
network requests — but a SPA that holds a websocket, SSE stream, or
long-poll open (common on chat/dashboard apps) never goes idle, so the
default times out even though the page rendered ages ago. On a
`networkidle` timeout specifically, `trawl` retries once with
`domcontentloaded` instead of failing outright, and says so on stderr:

```
trawl: networkidle timed out; retried with domcontentloaded. Pass
       --wait-until domcontentloaded --settle <ms> to skip the wait next time.
```

If you already know a site does this, skip straight to it:
`--wait-until domcontentloaded --settle 2000` (or whatever grace period the
page needs to finish painting).

The same recipe also works around **anti-bot interstitials** — a "checking
your browser" / "this website uses a security service" page that some sites
(HathiTrust's full-view search among them) serve behind a socket that never
goes idle, so the default `networkidle` wait hangs on the interstitial
itself rather than the real page. `trawl` does not auto-retry past these
(they vary too much by vendor to do reliably); pass
`--wait-until domcontentloaded --settle 15000` (give the interstitial's own
JS challenge time to resolve and redirect) to get through it.

One interstitial `trawl` does recognise: a page served with `200 OK` whose
title is exactly "Just a moment..." together with Cloudflare's challenge
machinery (`challenge-form`/`challenge-stage` containers, a `cf-chl-*`
element id, or a `/cdn-cgi/challenge-platform` script) is treated as a
block, not as content — exit `22`, nothing on stdout, and the origin put on
a cooldown like a 403. An ordinary article *about* blocked access renders
normally; only that explicit title-plus-machinery combination is treated as
a challenge.

### HAR capture

`--har <file>` records every request the page made — URLs, methods, status
codes, headers, timings and response bodies — as a HAR 1.2 archive, written
alongside the normal stdout output. Drop the file into Chrome DevTools'
Network panel (or Firefox, Charles, Fiddler) to inspect it, or parse it as
JSON to reverse-engineer the API a SPA is talking to.

Response bodies are embedded in the file, so it is self-contained and
portable. That also makes it large, and means it saves whatever the page
loaded — `--har-omit-content` keeps the requests and timings but drops the
bodies.

The trace also records cookies, values included: each request's `Cookie`
header and parsed cookies, and each response's `Set-Cookie`. So for any
fetch that sends cookies — with `--cookies` or from a `--profile` — the HAR
file holds those cookie values in plain text, sign-in cookies too, and
`--har-omit-content` does not remove them. Treat such a HAR like the cookie
file itself. `--cookies` together with `--har` prints a warning saying so (omitted
when `--har-redact` is also given). A fetch behind HTTP Basic auth
(`--http-auth-file`) can put its `Authorization` header in the HAR the same
way: once the origin has accepted the sign-in, the later requests the page
makes to it carry the header up front. `--http-auth-file` together with
`--har` warns in the same way.
The `robots.txt` request is not in the HAR on either path: it is made outside
the browser, with the cookies that match it (from `--cookies`, or from the
`--profile` jar).

Pass `--har-redact` before sharing one: it replaces the values of those, plus
`Authorization` and `Proxy-Authorization` headers, with `[redacted]` (names
are kept), so it is what blanks an HTTP Basic credential's token too. URL query tokens, request bodies and response bodies are not
touched, so a page that echoes a cookie or token in its own content still has
it in the HAR (`--har-omit-content` drops response bodies). If the
redaction fails, the HAR file is deleted and the run exits non-zero rather
than leaving an unredacted trace. `--har-redact` needs a `.json`/`.har` path,
not `.zip` (Playwright writes a zip archive for `.zip`). Without the flag,
HAR output is unchanged.

The trace is flushed when the browser context closes, so a run that fails
mid-navigation (timeout, DNS failure, connection refused) still leaves a
valid HAR behind — usually the run you most wanted to see.

### Screenshots

`--screenshot` composes with the normal output rather than replacing it: one
page load yields both the text on stdout and the PNG on disk. `--full-page`
captures the whole scroll height instead of just the viewport, and
`--viewport <WxH>` sets the window size the page is rendered at.

### Downloads

A URL for which the browser starts a download — a CSV or ZIP by its
`Content-Type`, anything sent with `Content-Disposition: attachment`, directly
or after a redirect — cannot be rendered. An inline PDF is one in the headless
shell (the default install); a full Chrome/Chromium opens it in its viewer
instead, so that run succeeds. Instead of the browser's own "Download is
starting" and a call log, `trawl` says what the file is and how to get it,
and exits `7` with nothing on stdout and any `--output` file untouched:

```
$ trawl https://example.com/report.pdf
trawl: the URL is a download (application/pdf, 1.2 MB), so fetch the file directly from the URL you requested.
```

For HTTP downloads, use the URL you requested with a client such as `curl`. The diagnostic
omits URLs to keep credentials and private download paths out of logs and MCP
tool results. Library callers can read the resolved URL from `DownloadError.url`.

The size is left out when the server does not declare it, and an error status
is named (`HTTP 404, application/octet-stream`). For a `file://` URL, open the
local file where it is. `trawl` saves no download file in a temporary directory
or in `--profile`. A profile's HTTP cache can still retain a cacheable response
body. A `403` or a rejected HTTP Basic login is still exit `22` or `6`,
whatever the body's content type. The library rejects with a `DownloadError` (see
[As a library](#as-a-library)), and an MCP tool call returns the same
message as a tool error.

Exit codes: `0` success, `22` page returned 4xx/5xx (as `curl --fail`) or
was blocked — a main-frame 403, or a served-with-200 challenge (above), is
refused with nothing on stdout and any `--output` file untouched — `3`
page appears to be behind a login wall (see "Auth walls" below), `4` the
origin is cooling down after a block (403/429/503 or a challenge) and nothing
was requested (see [Etiquette](#etiquette); `--ignore-cooldown` overrides),
`5` the origin has exhausted its hourly or daily page budget (see
`--ignore-budget`), `6` the site rejected the HTTP Basic credentials from
`--http-auth-file` (nothing on stdout), `7` the URL is a download rather than
a page (see "Downloads" above), `1` usage or runtime error
(including an unwritable budget state).

### Auth walls & signed-in sessions

A client-rendered page that requires sign-in usually still returns `200 OK`
and *some* body — just not the content you asked for. Rather than hand that
back indistinguishably from a real page, `trawl` checks the rendered result
for the shape of a login wall and, if it matches, fails with **exit code 3**
and a one-line explanation on stderr instead of printing the login page as if
it were the answer:

```console
$ trawl https://example.com/gated
trawl: page appears to be behind a login wall (matched: tiny text (66 chars)
       contains "sign in"). This page needs an authenticated browser
       session — ask your user to sign in with `trawl login <origin>
       --profile <dir>`, then retry with --profile <dir> (or pass
       --no-auth-check if this isn't actually a login wall).
```

The check is heuristic and deliberately biased toward false positives —
missing a real login wall (and quietly returning its HTML as "content") is
worse than occasionally flagging a genuinely tiny page. It looks at three
signals: the *extracted* text is short (under ~200 characters) and contains
sign-in vocabulary ("sign in", "log in", "authenticate", …); the rendered
page has a `<form>` with a password field; or the final URL matches a known
login path (`/login`, `/signin`, `/oauth2/…`) or auth provider
(`accounts.google.com`, and similar). Pass `--no-auth-check` /
`{ authCheck: false }` for a page you know isn't actually gated.

To give `trawl` a session to reuse, hand it a **persistent browser profile**
with `--profile <dir>` (or `$TRAWL_PROFILE_DIR`) — cookies and `localStorage`
written under that directory survive across separate `trawl` invocations,
the same way a real browser profile does. Populate one interactively with
`trawl login`, which opens a *headed* browser at the given origin and waits
for you to sign in (close the window, or press Enter in the terminal, when
you're done):

```sh
trawl login https://example.com --profile ~/.trawl/example
trawl https://example.com --profile ~/.trawl/example   # now sees the session
```

If you don't pass `--profile`/`$TRAWL_PROFILE_DIR` to `trawl login`, it
defaults to a single shared directory, `~/.trawl/profile` (created on first
use), so you don't have to invent a path before you know what it's for —
the tradeoff is that every origin logged into this way shares one cookie
jar, same as a real browser's default profile. A plain `trawl <url>` fetch,
by contrast, stays isolated (no persistence) unless you pass
`--profile <dir>` yourself — pass the same `~/.trawl/profile` path to reuse
the default session, or a dedicated directory to isolate one site's session.

`trawl login` needs a browser that can open a window, so it never uses
`chrome-headless-shell` (the default cached binary for fetches). It picks
`--executable-path` or `$TRAWL_EXECUTABLE_PATH` if given, else an installed
Google Chrome or Chromium (signed, so macOS doesn't prompt), else
Playwright's full Chromium (`npx playwright install chromium`), and fails
with install instructions if none exists. Login finishes when you close the
window, even on macOS where the browser app keeps running.

Login records the browser it used in the profile (`.trawl-browser`, mode
0600, holding only that path and a timestamp), and a later
`trawl <url> --profile <dir>` (or `trawl cookies import`) with that profile
launches the same browser headless. This is a precaution: login usually
runs a system Chrome newer than the cached headless shell, and Chromium
doesn't promise that an older build reads a newer build's profile. An
explicit `--executable-path` or `$TRAWL_EXECUTABLE_PATH` still overrides it.

trawl uses a recorded path only if it is absolute and, after following
symlinks, an executable regular file named like a Chrome/Chromium binary
(`Google Chrome`, `Chromium`, `chrome`, `chrome-headless-shell`, …). It
launches that resolved file. Any other marker (missing, unreadable,
oversized, malformed, stale, pointing elsewhere, or (on macOS/Linux) owned
by another user or writable by group or others, the marker itself or its
profile directory) is ignored, and the
browser is chosen exactly as without one. `trawl cookies import` reuses a
recorded browser but never writes a marker; on a profile without one it
uses the default headless shell.

**A profile directory is trusted input.** The name check guards against
accidents, not attackers: any program can be named `chrome`. Whoever can
write to a profile directory can choose the browser trawl launches for it,
just as whoever sets `$TRAWL_EXECUTABLE_PATH` can. Keep profiles in
directories only you can write to (`trawl login`, `trawl cookies import` and a
fetch with `--profile` or `profileDir` create a missing one `0700`).

#### Importing cookies from another browser

When signing in through `trawl login` isn't practical, `trawl cookies import`
copies cookies you exported elsewhere into a profile. It reads a **HAR** (your
browser's devtools "Save all as HAR", or `trawl --har`), a **Netscape
`cookies.txt`** (from a cookie-export extension, or `curl -c`), or a
**copy-as-cURL** command, and works out which from the content:

```sh
trawl cookies import ~/Downloads/cookies.txt --profile ~/.trawl/example \
      --domain example.com
trawl https://example.com --profile ~/.trawl/example   # presents them
```

It prints each imported cookie's name, domain and expiry, never its value,
and reports what it dropped:

- **Expired cookies** are dropped.
- **Session cookies** (no expiry of their own, which is every cookie a HAR
  request or a cURL command carries) are stored with a 7-day expiry, because
  a browser profile only keeps cookies that have one.
- **Sign-in cookies are dropped by default.** Session and account cookies
  (Google's `SID` family, `PHPSESSID`, GitHub's `user_session`, and so on)
  are the ones that act as your login, so `trawl` leaves them behind unless
  you pass `--include-auth`. The list (`AUTH_COOKIES` in `src/cookies.mjs`) is
  **best-effort**: a site can call its session cookie anything, so treat
  "not dropped" as "not recognised", not as "safe".
- **Cookies the browser would refuse** (a `;` or control character in the
  name or value, over 4096 bytes, a `__Host-`/`__Secure-` cookie that breaks
  its prefix rules, and so on) are skipped and listed by name. Chromium
  rejects the whole batch over a single bad cookie, so letting one through
  would import nothing at all.
- `--domain <host>` keeps only cookies that would be sent to that host, and
  `--allow a,b` only the cookies with those exact names.

`--profile` (or `$TRAWL_PROFILE_DIR`) is required; there is no default. The
cookies go through Chromium into the profile's own encrypted store, never into
a plaintext file, and a profile directory `trawl` creates is made `0700` (an
existing one keeps its mode). Nothing is written until the file has parsed and
at least one cookie is left after filtering; otherwise the command exits 1,
says which filter removed them, and the profile is untouched. If the browser
then fails to start or refuses the write, nothing is imported; the error says
so but never repeats the browser's own message, which can quote a cookie.

**Delete the source file once the import is done.** It still holds every
cookie it was exported with, sign-in cookies included, in plain text; `trawl`
reminds you after each import.

When a HAR or cURL source records the browser it came from, `trawl` warns if
that is not `trawl` itself: it identifies itself honestly as `trawl/<version>`,
and some sites bind cookies to the client that received them, so a session
may not carry over.

#### Cookies for a single fetch

To use exported cookies for one fetch without keeping them anywhere, pass the
file to `--cookies`. It takes the same three formats and applies the same
filters as `trawl cookies import` (expired and sign-in cookies dropped unless
`--include-auth`, cookies the browser would refuse skipped by name,
`--domain` and `--allow` to narrow it), with two differences:

```sh
trawl https://example.com/account --cookies ~/Downloads/cookies.txt \
      --domain example.com
```

- **No cookie store is written.** The cookies go into the fetch's throwaway
  browser context and are gone when it closes; no profile, temp file or
  cookie store is written. So session cookies stay session cookies here:
  there is no 7-day expiry, because there is no store for them to survive
  in. The one exception is a file you ask for: `--har` records the cookies
  it sends, values included, and `--har-omit-content` does not change that
  (see [HAR capture](#har-capture)). `--cookies` with `--har` warns on
  stderr, naming the HAR file but no value.
- **Not together with a profile.** `--cookies` with `--profile` (or with
  `$TRAWL_PROFILE_DIR` set) is an error, since the profile would keep the
  cookies; use `trawl cookies import` for that, or unset the variable for
  the run.

It stays quiet unless something needs saying: the names, domains and expiry
of the cookies used (never their values) go to stderr under `-S`, or
whenever a cookie was dropped or skipped, so a sign-in cookie that was left
behind never goes unnoticed. A file that cannot be read or parsed, or that
leaves no cookie to use, exits 1 before any request is made, robots.txt
included, and before a browser starts. If the browser refuses the cookies,
the error says so without repeating the browser's message. `--domain`,
`--allow` and `--include-auth` without `--cookies` are an error.

The `robots.txt` request carries the cookies that match it, so a site whose
`robots.txt` itself answers a 5xx to a cookie-less client (which `--respect-robots`
treats as a full disallow) can still be read in strict mode. "Match" is what a
browser would send to `<origin>/robots.txt`: a host-only cookie only for its
exact host, a `.example.com` cookie for that domain and its subdomains, a
path of `/` or `/robots.txt`, a `Secure` cookie only over `https`, nothing
expired. If none match, the request has no `Cookie` header at all. A redirect
to another origin (another host or port, or `http` to `https`) does not carry
the header along, so a cookie-gated `robots.txt` reached that way is refused
in strict mode, with an error that says the cookies did not follow the
redirect; a redirect within
the same origin does carry it, so a cookie scoped to `/robots.txt` can reach
another path on that host if `robots.txt` redirects there. A `Set-Cookie` on
the `robots.txt` response is ignored. A `--profile` fetch's `robots.txt`
request follows the same redirect and `Set-Cookie` rules, with the cookies
picked from the profile instead (see [Etiquette](#etiquette)).

A cookie whose name or value holds a control character (CR, LF, NUL, tab,
...) or a `;`, or whose name holds an `=`, cannot go in a request header as
given, so it is left out of the `robots.txt`
request, which goes ahead with the other matching cookies, or with no
`Cookie` header if none are left. (The browser refuses such a cookie too,
so `--cookies` skips it by name before this point.) Non-ASCII values are
sent as the bytes the browser sends on the page request, UTF-8 (`café` is
`63 61 66 c3 a9` on both requests, checked against Chromium 156). If the
`robots.txt` request fails after sending cookies, the error names only a
known error code (`ECONNREFUSED`, `UND_ERR_SOCKET`, `ENOTFOUND`, ...) or says
`request failed`; it never repeats the underlying error's text, which can
quote the header.

`--cookies` is a CLI flag only: the MCP server's tools take no cookies (they
do take HTTP Basic credentials, as `http_auth`; see
[As an MCP server](#as-an-mcp-server)).

#### HTTP Basic authentication

Some sites — a staging server, a preview deployment, an internal docs host —
sit behind HTTP Basic auth: the server answers `401` with a
`WWW-Authenticate: Basic` challenge, and sends the page only to a request
that carries a username and password. For one fetch, give trawl the pair in a
file or on stdin, so the password never goes in argv, where `ps` and the
shell history would show it:

```sh
printf '%s\n' 'alice:s3cret' > ~/.trawl/staging-auth && chmod 600 ~/.trawl/staging-auth
trawl https://staging.example.com/ --http-auth-file ~/.trawl/staging-auth
printf '%s\n' 'alice:s3cret' | trawl https://staging.example.com/ --http-auth-file -
```

The file holds `username:password` on its first line. The text after the
first `:` is the password, colons included; no `:` means an empty password.
Whitespace around the line, a UTF-8 BOM and anything after the first line are
ignored. A file that cannot be read, is empty, or holds a control character
(a binary or UTF-16 file, say) is a usage error (exit `1`) before any request
is made — `robots.txt` included — and before a browser starts; the message
says what is wrong without quoting the file. `-` reads the same line from
stdin up to EOF. It is meant for a pipe (`pass show staging | trawl <url>
--http-auth-file -`): at a terminal with nothing piped in it waits for Ctrl-D,
and the terminal echoes whatever is typed. Every other flag is checked before
stdin is read.

How the credential is sent:

- **Only when the origin asks, and only to it.** The credential is bound to
  the origin of the URL you passed (scheme, host and port). The first request
  goes without it, as a browser's and `curl -u` do; a `Basic` challenge from
  that origin is answered with it, once. A redirect to another origin, or a
  subresource the page loads from one, gets nothing — even when that site
  issues a `Basic` challenge of its own, on any retry. An origin that never
  challenges never sees the password.
- **`robots.txt` too.** The `robots.txt` request trawl makes to the same
  origin follows the same rule: sent without the credential, and retried once
  with it when that origin answers `401` with a `Basic` challenge. A site
  whose whole server, `robots.txt` included, is behind Basic auth is read as
  a browser would: its rules and `Crawl-delay` apply, in `--respect-robots`
  mode too. A `robots.txt` that answers `401` again is a 4xx, which RFC 9309
  treats as "no robots.txt", so the read goes on. A challenge from another
  origin (after a redirect) is not answered, and neither is a `401` that
  does not offer `Basic`.
- **Nothing is stored.** The pair lives for the one fetch: not in a browser
  profile, not in the cookie store, not under `$TRAWL_STATE_DIR`. A second
  fetch of the same URL without `--http-auth-file` gets the `401` again, and
  so does one through a `--profile` that an authenticated fetch just used.
  The two flags may be combined; the profile keeps no trace of the pair.
- **Diagnostics carry no credential.** trawl's own output — the `-S` status
  line, the rejected-login message, malformed-input errors, MCP results and
  metadata — never contains the password or its encoded `Authorization`
  value. The one exception is a HAR you ask for: after the sign-in, the
  later same-origin requests the page makes carry the header up front, and
  `--har` records it, value included. `--http-auth-file` with `--har` warns
  on stderr; `--har-redact` blanks the value (see [HAR capture](#har-capture)).

A **rejected login** is reported for what it is. When the credentialed origin
answers `401` to the request that carried the credentials, trawl exits with
**exit code `6`**, nothing on stdout and any `--output` file untouched, rather
than printing the server's refusal page as if it were the content:

```console
$ trawl https://staging.example.com/ --http-auth-file ~/.trawl/staging-auth
trawl: the site rejected the HTTP Basic credentials (HTTP 401 from
       https://staging.example.com). Nothing was read: check the username and
       password. If the site signs in through an HTML form rather than HTTP
       Basic auth, use `trawl login <origin> --profile <dir>` and --profile
       <dir> instead.
```

That is distinct from **exit code `3`**: a login wall is trawl guessing, from
the shape of a rendered page, that a person needs to sign in; here the server
has said the credentials were no good, and trawl reports it whether or not
the `401` page has a sign-in form. A `401` that is *not* a rejection of
credentials you supplied keeps its treatment: without `--http-auth-file`, or
from an origin the credential was never sent to, a `401` page is an error
response (exit `22`), or a login wall (exit `3`) if it has a password form.

Only HTTP Basic auth is supported. Digest, NTLM and Negotiate are not, nor is
filling in an HTML sign-in form — for that, `trawl login` with a profile.

### As a library

```js
import { render } from "@rjwalters/trawl";

const { body, status } = await render("https://example.com", { format: "text" });
```

`FORMATS` (`["text", "html", "links", "title", "markdown"]`) and `WAIT_UNTIL`
(`["load", "domcontentloaded", "networkidle"]`) are exported alongside
`render()`, and invalid `format`, `waitUntil`, `timeout` or `settle` options
reject before any budget, network or browser work.

`render()` consults `robots.txt` for `http(s)` URLs before it navigates, but
only as advice: a disallowed path or an unreachable `robots.txt` (5xx, network
error, timeout) does not stop the read, and a matching `Crawl-delay` still
paces it — the same default the CLI has. Pass `{ respectRobots: true }` for
strict mode, which throws before any page navigation in those cases.
`{ ignoreRobots: true }` is still accepted and does nothing, including
alongside `respectRobots`. Non-`http(s)` URLs (`file://`, for instance) are
never checked. It also sends the default trawl `User-Agent`
unless you pass your own `userAgent`.

`render()` also rejects with an `AuthWallError` (`err.name ===
"AuthWallError"`, `err.reasons` is the list of matched signals) when the
rendered page looks like a login wall — pass `{ authCheck: false }` to skip
the check. Pass `{ profileDir: "<dir>" }` to render through a persistent
browser profile instead of a fresh one each call, the library equivalent of
`--profile`.

`{ httpAuth: { username, password } }` is the library side of
`--http-auth-file`: HTTP Basic credentials for one fetch, bound to the origin
of the URL you pass and sent only when that origin asks for them. Nothing is
stored, not with `profileDir` either (see
[HTTP Basic authentication](#http-basic-authentication)). When that origin
answers `401` to the credentialed request, `render()` rejects with an
`AuthRejectedError` (exported; `err.name === "AuthRejectedError"`, with
`url`, `origin` and `status` `401`) instead of returning the refusal page,
whether or not it has a sign-in form:

```js
import { render } from "@rjwalters/trawl";

const { body } = await render("https://staging.example.com/", {
  httpAuth: { username: "alice", password: process.env.STAGING_PASSWORD },
});
```

A malformed pair — a missing part, a control character, a `:` in the
username, two empty strings — rejects before any budget, network or browser
work, and so does a non-`http(s)` URL with one; neither message contains the
credential.

A URL that is a file download rather than a page — a CSV, anything sent as an
attachment, a PDF in the headless shell, directly or after a redirect (see
[Downloads](#downloads)) — makes `render()` reject with a `DownloadError`
(exported; `err.name === "DownloadError"`, with the download's `url`, its
`status`, `contentType` and `size` in bytes — the last two `null` when the
server did not declare them) instead of the browser's own "Download is
starting". The message names the content type and the size when declared.
It explains how to get the file and omits the URL. With `profileDir` the
browser also skips saving the download file, though the profile's HTTP cache
can retain a cacheable body. A `403`, or a `401` that rejected the supplied
`httpAuth`, is still a `BlockedError` or an `AuthRejectedError`:

```js
import { DownloadError, render } from "@rjwalters/trawl";

try {
  await render("https://example.com/report.pdf");
} catch (err) {
  if (err instanceof DownloadError) fetchTheFileAnotherWay(err.url);
}
```

`{ cookies: [...] }` is the library side of `--cookies`: Playwright cookie
objects (`name`, `value`, `domain`, `path`, `expires`, `httpOnly`, `secure`),
added to the context before the page loads and passed through unchanged. With
`profileDir` as well they are written into that profile. If the browser
refuses them, `render()` rejects with a fixed message that never quotes the
browser's error.

`parseCookies`, `filterCookies`, `browserWouldReject` and `CookieParseError`
are exported for building that list — the same three steps the CLI runs for
`--cookies`:

```js
import { readFileSync } from "node:fs";
import {
  browserWouldReject,
  filterCookies,
  parseCookies,
  render,
} from "@rjwalters/trawl";

// Auto-detects HAR / Netscape cookies.txt / copy-as-cURL. Throws
// CookieParseError (fixed message, never echoes the input) if it is none.
const parsed = parseCookies(readFileSync("cookies.txt", "utf8"));

// Returns a report, not an array — the list is `.cookies`. `includeAuth`
// defaults to false, so pass it to keep the sign-in cookies.
const { cookies } = filterCookies(parsed, {
  domain: "example.com",
  includeAuth: true,
});

// One cookie Chromium would refuse fails the whole batch, so set those aside.
const accepted = cookies.filter((c) => !browserWouldReject(c));

const { body } = await render("https://example.com/dashboard", {
  cookies: accepted,
});
```

`render()` accepts the same click steps as `{ click: [...] }`: each entry is
a CSS selector string, or `{ selector, waitFor }` for the `--then-wait` form.
A step that cannot run rejects with a `ClickError` (`err.name ===
"ClickError"`, with `err.step` counted from 1, `err.selector` and
`err.waitFor`).

```js
const { body } = await render("https://example.com/video", {
  click: ["button.show-transcript", { selector: "#more", waitFor: "#line-40" }],
  selector: "#transcript",
});
```

`render()` accepts the same scroll steps as `{ scroll: [...] }`: each entry
is `"bottom"` or a CSS selector, run after any clicks with `{ maxScrolls }`
(default 3) capping the list — an over-cap list rejects before any request.
A step that cannot run rejects with a `ScrollError` (`err.name ===
"ScrollError"`, with `err.step` counted from 1 and `err.selector` carrying
the target), and every result reports the steps that ran as
`scrollsPerformed`.

```js
const { body, scrollsPerformed } = await render("https://example.com/listing", {
  scroll: ["bottom", "bottom"],
  settle: 300,
});
```

A page's iframes are reported the same way the CLI reports them (see
[Iframes](#iframes)): for `text`, `markdown` and `html`, every result carries
`framesOmitted`, the URLs or inline labels of visible iframes whose text is
not in `body`, in the order of the page's `<iframe>` elements. The list is
`[]` when there are none. Only the boolean `true` in `{ includeFrames: true }`
appends frame text to `text` and `markdown` under a `--- frame: <url> ---`
line. For `html`, the frames stay listed.
`links` and `title` results have no `framesOmitted` at all. The frames are the
ones the page already loaded, read as they stand: the call makes no request
beyond the ones it made before. `framesOmittedNotice` is exported for the
CLI's advisory text, if you want the same wording:

```js
const { body, framesOmitted } = await render("https://example.com/doc", {
  includeFrames: true,
});
```

`render()` paces its `http(s)` requests across calls and processes the same
way the CLI does (see [Etiquette](#etiquette)): `{ minIntervalMs }` sets the
per-origin floor (default 3000, 0–60000; omitted, the default floor also
carries 0–500 ms of jitter — an explicit value is used exactly as given),
`{ pacing: false }` turns
cross-run pacing off, and `{ stateDir }` overrides where the state is
kept (default `$TRAWL_STATE_DIR`, else `${XDG_CACHE_HOME:-~/.cache}/trawl`).
Loopback origins (`localhost`, `127.x.x.x`, `[::1]`, matched literally)
are exempt from the default floor — omitted means 0 ms with no jitter —
and from the page budget below; an explicit `{ minIntervalMs }` and any
`Crawl-delay` still apply to them.
The older `{ pacingStateDir }` is a fallback for that same directory when
`{ stateDir }` is not given — cooldowns and the page budget live there too,
so given alone it does not move the pacing state alone. To keep the pacing
state separate from the budget and cooldown state (for instance to share
the CLI/MCP budget), pass both: `{ stateDir }` selects the shared directory
and `{ pacingStateDir }` then moves only the pacing files. A request
to an origin that is cooling down after a block (403/429/503, or a challenge
page served with 200) rejects with a
`CooldownError` (exported; `code: "TRAWL_COOLDOWN"`, with `origin`, `until`
in epoch ms, and `remainingMs`) before any network or browser work;
`{ ignoreCooldown: true }` overrides it for that call. A main-frame 403, or
a challenge page served with 200, makes `render()` reject with a
`BlockedError` (exported; with `reasons`, `url` and `status`) — nothing is
extracted and the block is recorded against the origin.

On top of pacing, every call counts one attempt per requested origin against
a rolling hour (60) and a rolling day (200) — the same shared budget the CLI
and the MCP server draw on through the same state directory. Past either
limit, `render()` rejects with a `BudgetError` (exported; `code:
"TRAWL_BUDGET"`, naming `window` (`"hourly"` or `"daily"`), `limit`,
`nextSlotAt` in epoch ms, and `remainingMs`) before any network or browser
work — robots.txt included. `window` names the window blocking longest and
`nextSlotAt` the first instant both windows are back under their limits, so
a normal retry exactly then is admitted. `{ ignoreBudget: true }` skips the
refusal only:
the attempt is still counted, and cooldowns and pacing are untouched. When
the budget state itself cannot be recorded (an unwritable directory, a stuck
lock, a corrupt record), it rejects with `BudgetUnavailableError`
(`code: "TRAWL_BUDGET_UNAVAILABLE"`) instead — a broken state directory, not
a spent budget. Non-`http(s)` URLs never touch the budget, and neither do
loopback origins (`localhost`, `127.x.x.x`, `[::1]`) — never counted, never
refused.

Pass `{ signal }`, an `AbortSignal`, to cancel a call:

```js
const controller = new AbortController();
const rendering = render("https://example.com", { signal: controller.signal });
controller.abort(); // rendering rejects with an AbortError
```

The abort ends whatever the call is waiting for — the pacing lock or delay, a
`Crawl-delay`, `robots.txt`, navigation, `waitForSelector`, `settle`, a click
or scroll step — closes the browser, and rejects with an `AbortError`
(exported; `err.name === "AbortError"`, with the signal's reason as
`cause`). A browser launch or page setup under way finishes first, and its
browser is then closed. No request is started after the abort, and a signal
that has already fired causes no network or browser work. Cancelling refunds
nothing: a page budget slot already reserved stays counted, and a block seen
before the abort still starts its cooldown. With `harRedact`, the HAR left
behind, if any, is redacted.

### As an MCP server

`trawl mcp` starts a stdio [MCP](https://modelcontextprotocol.io) server, so
any agent that speaks MCP gets the same rendering the CLI does instead of the
empty shell a plain `WebFetch` sees.

```json
{
  "mcpServers": {
    "trawl": { "command": "trawl", "args": ["mcp"] }
  }
}
```

Two tools, and nothing that clicks, types, or navigates a session. That is
deliberate: the CLI and library offer `--click` for a selector a person chose,
while the MCP server stays read-only so an agent reading a page cannot be
talked into pressing things on it.

| Tool | Arguments |
| --- | --- |
| `fetch_page` | `url`, `format?` (`text`\|`html`\|`links`\|`title`\|`markdown`), `selector?`, `no_readability?`, `wait_for?`, `include_frames?`, `offset?`, `result_id?`, `wait_until?` (`load`\|`domcontentloaded`\|`networkidle`), `settle_ms?`, `timeout_ms?`, `scroll?`, `max_scrolls?`, `respect_robots?`, `http_auth?` (`{ username, password }`) |
| `fetch_links` | `url`, `selector?`, `offset?`, `result_id?`, `wait_until?` (`load`\|`domcontentloaded`\|`networkidle`), `settle_ms?`, `timeout_ms?`, `scroll?`, `max_scrolls?`, `respect_robots?`, `http_auth?` (`{ username, password }`) |

`no_readability` is `fetch_page`'s alone and a boolean, `false` by default. It
affects only `format: "markdown"`: by default Readability extracts the article
and drops the rest (see [Markdown](#markdown)), which can lose navigation and
other content on documentation indexes and multi-panel pages. With `true` the
page is converted as it is, like the CLI's `--no-readability`; with a
`selector`, that is the selected scope only. It applies to the text of
`include_frames` too. To read on in a truncated result, pass the same setting
with `offset` and `result_id` (`false` and omitting it are the same).

`respect_robots` is a boolean and defaults to false: `robots.txt` is advisory.
Set it to `true` for strict mode (see [Etiquette](#etiquette)).

`http_auth` is `{ username, password }`: an HTTP Basic login for that one
fetch, sent only to the origin of `url` and only when that origin asks (see
[HTTP Basic authentication](#http-basic-authentication)). It stays within
what the tools already do — they fetch the URL you name — so there is no file
argument a caller could point at a path of its choosing; the pair itself is
the only input. That means the password travels in the tool call's arguments,
over the MCP transport between the client and this server, and a client may
keep its tool-call arguments in a transcript, history or log, where the model
can read them too. For a long-lived secret prefer the CLI's
`--http-auth-file`, which reads it from a file or stdin. A rejected login is a
tool error that says so, with no page text beside it.

`fetch_links` exists separately so an agent can crawl without pulling whole
page bodies into its context. Both tools take the load controls the CLI
exposes as `--wait-until`, `--settle` and `--timeout`, so the "Pages that never
go idle" recipe above is reachable from an agent too: pass
`{"wait_until": "domcontentloaded", "settle_ms": 2000}` rather than waiting out
the 30,000 ms default. `settle_ms` and `timeout_ms` are capped at 600,000 ms,
and `timeout_ms` must be at least 1 — unlike the CLI's `--timeout`, it will not
take `0` as Playwright's "no timeout", which could hang a tool call until it is
cancelled. Both tools also take the CLI's scrolling: `scroll` is an ordered
list of `"bottom"` / CSS-selector steps and `max_scrolls` caps it at 3 by
default — scrolling stays inside the one page load, and the result carries
`_meta.scrollsPerformed` alongside the text. One reply carries at most 100,000
characters of a result; set `TRAWL_MCP_MAX_CHARS` to change that budget. A
longer page or link list is read in parts (see
[Long pages and link lists](#long-pages-and-link-lists)). A failed fetch comes
back as a tool error — the server keeps serving. A URL that is a file download (see [Downloads](#downloads)) comes back as a tool
error too, naming the content type, the size when declared and how to fetch
the file, so the agent can fetch it another way instead of
retrying.
Tool calls are paced per origin with the default 3000 ms floor and count
against the same per-origin page budgets (60/rolling hour, 200/rolling day)
as the CLI and library, shared through the same state directory
(`$TRAWL_STATE_DIR`); an exhausted budget comes back as a tool error naming
the window. Loopback origins (`localhost`, `127.x.x.x`, `[::1]`) are exempt
from both, as in every entry point. There is no MCP-level budget override.

Cancelling a tool call (`notifications/cancelled`) stops its render and closes
its browser, as the library's `signal` does; the cancelled call gets no
response and the server keeps serving. When the client closes the connection,
every call in progress is cancelled the same way, and the server exits once
their browsers have closed, waiting at most 10 seconds.

Every successful result also carries `_meta.status` (the HTTP status of the
main frame's response), `_meta.finalUrl` (the URL the page ended at, after
redirects) and `_meta.waitUntilFallback` (`{"from": "networkidle", "to":
"domcontentloaded"}` when that wait timed out and the page was read at
`domcontentloaded` instead; `null` otherwise), beside `_meta.scrollsPerformed`.
Many clients do not show `_meta` to the model, so when something about the
load is unusual a second text item follows the page text and says so: the
status is 400 or higher, the final URL differs from the one you requested
(a redirect — the notice gives the final URL; URL spelling alone, such as the
trailing slash on a bare origin, or the fragment, adds nothing), or the wait
was downgraded (the page may be incomplete). An error page is still returned
as content, never a tool error. The page text is unchanged and always first
(`content[0]` is what the page said), and the notice is never cut by the
character budget. A plain page returns a single content item.

#### Long pages and link lists

When what a tool extracts is longer than the budget, the first reply
holds the start of it in `content[0]`, exactly as extracted, and a second item
says how much there is and how to get more:

```
[trawl: output truncated to 100000 of 250000 characters. To read on, call `fetch_page` with the same arguments plus "offset": 100000 and "result_id": "3f9c2a7b51d04e68" (offsets count UTF-16 code units). …]
```

Call again with the same arguments plus those two, and repeat until the notice
says `this is the final part`. When all parts come from the same render,
joining their `content[0]` values gives the extracted page text exactly (link
lists are joined as described below). trawl's own notices are never inside `content[0]`.
The same facts are in `_meta.paging`:

- `offset`: where this part starts.
- `nextOffset`: the `offset` of the next part, `null` on the final one.
- `totalLength`: the length of the whole extracted content.
- `resultId`: the `result_id` this part belongs to, `null` when a reload came
  back short enough to need none.
- `reloaded`: `true` if the page was fetched again to answer this call.

A reply without `_meta.paging` holds the whole content. In page text, offsets
and lengths count UTF-16 code units (JavaScript's `String.length`), and a part
never ends inside a surrogate pair, so it can be one unit short of the budget.

A link list, from `fetch_links` or `fetch_page` with `format: "links"`, is
read by link instead. Each part holds as many whole `href<TAB>text` records as
fit the budget, counting the newlines between them, so no URL is ever cut. A
record whose text wraps onto further lines is still one link.

```
[trawl: links 0 to 812 of 2000. To read on, call `fetch_links` with the same arguments plus "offset": 812 and "result_id": "3f9c2a7b51d04e68" (offsets count links, starting at 0). …]
```

`offset`, `nextOffset` and `totalLength` count links, starting at 0, and a
part ends just before `nextOffset`. Parts carry no newline at either end, so
join their `content[0]` values with one to get the whole list. If the record
at `offset` is longer than the budget on its own, the call is a tool error
that gives its length: raise `TRAWL_MCP_MAX_CHARS` or narrow the list with
`selector`.

For both kinds of result, `offset`
is a non-negative integer, `0` or omitted for a first read, and above `0` it
needs a `result_id`. These are tool errors, and none of them fetches anything
when the server can tell from the arguments or from the result it holds: an
offset that is not a non-negative integer, or is past the end, or falls inside
a surrogate pair; a malformed `result_id`; and a `result_id` sent to another
tool or with arguments other than the ones it came from (so a result read with
`http_auth` is only returned to a call with the same login). If a budget of 1
reaches a two-unit character, the tool error tells you to raise
`TRAWL_MCP_MAX_CHARS`.

**What is kept.** One server instance keeps at most 16 truncated results in
memory, page text and link lists together. Their content (for a link list, its
records and the newlines between them), final URLs and omitted iframe URLs or
labels share a limit of 5,000,000 UTF-16 code units, with a minimum charge of
one unit per frame label. Nothing is written to disk. The least recently read
result goes first when a new one needs room. A failed reload enters the cache
only if the error gives a usable ID for reading the new page from the start.
A continuation reads the kept page directly from memory, with the original
status, final URL and notices. It makes no render or request, waits on no
pacing or cooldown, and uses **no page-budget slot**.

**When it is no longer kept** — dropped to make room, larger than the whole
5,000,000-character bound, or from a server that has since restarted — the call
is an ordinary render: the page budget, pacing, cooldowns and `robots.txt`
rules apply as to any first read, loopback exemptions included. The reply's
notice starts `[trawl: reload: …` and `_meta.paging.reloaded` is `true`,
because the newly rendered content may differ from the parts already read.
If the server retains the reload, use its new `result_id` with `offset: 0`
to read a consistent copy from the start. If the requested offset falls
outside the new content or inside a surrogate pair, the tool error explains
how to recover. When a result is too large to retain, each part needs a fresh
render and the parts can differ. For a single snapshot, narrow the extraction
with `selector` or raise `TRAWL_MCP_MAX_CHARS` enough to fit the whole page or
list in one response.

Frames work as in the CLI (see [Iframes](#iframes)). A `fetch_page` result for
`format` `text`, `markdown` or `html` carries `_meta.framesOmitted`, the list
of iframe URLs or inline labels for omitted frame text, in the
order of the page's `<iframe>` elements (`[]` when there are none); `links`
and `title` results have no such key, and neither does `fetch_links`. When
the list is not empty the notice item says so and names the opt-in —
`[trawl: 2 iframes with text were not read (…). Pass \`include_frames: true\`
to include their text.]` — and the page text never carries a frame's text
unasked. `include_frames` is a boolean, `false` by default, and `fetch_page`'s
alone: with `true`, each frame's text follows the page's own under its
`--- frame: <url> ---` line, the frames read disappear from the list and the
notice, and with nothing else unusual about the load the result is back to a
single content item. With `format` `html` the flag changes nothing and the
notice names the two formats that can carry the text. Nothing is fetched to
read a frame beyond what the page fetched itself, and a frame that fails to
load is passed over, never a tool error.

## Why not X?

- **`curl` / `wget`** — no JavaScript engine, so SPAs come back empty.
- **[domcurl](https://github.com/PaulKinlan/domcurl)** — the same good idea,
  and the direct inspiration for this one. Last published to npm in 2022.
- **[Browsh](https://www.brow.sh)** — renders beautifully, but it's an
  interactive terminal *browser*, not a pipe-friendly fetcher.
- **Firecrawl and friends** — hosted APIs. Good ones; this is the local,
  no-account, no-egress option.
- **Writing 40 lines of Playwright yourself** — what everyone does today,
  including us, repeatedly. That's the itch.

## Status

Early but usable: `trawl` renders client-side pages to text, HTML, links,
title or Markdown, captures HAR traffic and screenshots, and consults
`robots.txt` — advisory by default; a read is refused for it only in strict
`--respect-robots` mode. It detects auth walls, drives pages with click
and scroll steps, paces requests across runs, caps each origin with a shared
page budget, and backs off politely on blocks (403/429/503, and challenge
pages served with 200).
Browser profiles (`trawl login`, `--profile`) carry authenticated sessions
across runs, cookies can be imported from a captured HAR for replay, and a
page behind HTTP Basic auth can be read with a one-fetch credential
(`--http-auth-file`), with opt-in redaction of the HAR itself. See [CHANGELOG.md](CHANGELOG.md) for what has shipped and
[ROADMAP.md](ROADMAP.md) for what's next; the
[issues](https://github.com/2AMLogic/trawl/issues) are the day-to-day
tracker.

## Etiquette

`trawl` is a browser you drive from a script, and it behaves like one by
default rather than asking you to promise you will.

- **`robots.txt` is advisory.** Each invocation reads the one URL you gave
  it, at a human pace, which is the same act as you opening that page in a
  browser, so a disallowed path or an unreachable `robots.txt` does not stop
  it. Abuse is limited by rate and volume instead: per-origin pacing, a shared
  per-origin page budget (60 an hour, 200 a day), back-off on blocks (403/429/503 and challenge pages, below), and no crawl mode.
  `trawl` still fetches `robots.txt` for `http(s)` URLs, so a matching group's `Crawl-delay` still paces the read
  (a matching `Disallow` does not switch it off). **`--respect-robots`**
  (library: `respectRobots: true`; MCP: `respect_robots: true`) is the strict
  opt-in: a disallowed path then fails with the rule that blocked it and no
  page navigation happens. The rest of this bullet and the next describe that
  strict mode. Matching is the classic baseline: `User-agent`
  group selection (a group naming `trawl` beats `*`), longest matching rule
  wins, and `Allow` breaks a tie with `Disallow`. Rule paths support the
  RFC 9309 §2.2.3 special characters: `*` matches any run of characters
  (including none, and it spans `/`), and a trailing `$` anchors the rule to
  the end of the path — so `Disallow: /*.pdf$` refuses `/docs/a.pdf`. A `$`
  anywhere else is literal. Percent-encoding is normalised on both sides
  (RFC 9309 §2.2.2): a `%XX` escape that stands for an unreserved character
  (`A-Z a-z 0-9 - . _ ~`) is decoded, so `Disallow: /*~file` refuses both
  `/a/~file` and `/a/%7Efile`; any other escape keeps its octet, with
  uppercase hex; and a character outside printable ASCII is percent-encoded
  as UTF-8, so `Disallow: /café` refuses `/caf%C3%A9`. An encoded reserved
  character stays distinct from the raw one (`Disallow: /a%2Fb` does not
  refuse `/a/b`) and is never a wildcard or an anchor: `%2A` in a rule is a
  literal asterisk.
- **In strict mode an unreachable `robots.txt` blocks the run** (RFC 9309 §2.3.1.4). A 5xx,
  a network error (DNS failure, refused connection), a timeout (10s), or a
  response body that fails mid-read is treated as a full disallow, and the
  error says which — e.g. `robots.txt is unreachable: …/robots.txt returned
  HTTP 503 (server error)` — rather than naming a rule. A 4xx (404, 410, 429,
  …) means there is no `robots.txt` to obey, so the path is allowed.
  Redirects are followed and the final response decides. The `robots.txt`
  request sends trawl's `User-Agent`, and the cookies a fetch would present:
  with `--cookies`, the ones that match `<origin>/robots.txt` (see
  [Cookies for a single fetch](#cookies-for-a-single-fetch)); with
  `--profile`, the ones the profile's cookie jar holds for
  `<origin>/robots.txt`. With `--http-auth-file`, a `Basic` challenge from
  this same origin is answered with the HTTP Basic credential: the request is
  sent without it first, then retried once with the `Authorization` header,
  like a redirect hop (see
  [HTTP Basic authentication](#http-basic-authentication)); a challenge from
  another origin is not. On both paths trawl makes that request itself
  (Node's `fetch`), not the browser, with the cookies in a `Cookie` header:
  a redirect to another origin (another host or port, or `http` to `https`)
  drops the header, so a cookie-gated `robots.txt` reached through, say, an
  `http`-to-`https` or `example.com`-to-`www.example.com` redirect is
  refused, and when that redirect target answered with a 5xx or a body that
  failed mid-read the error adds that the cookies did not follow it (not on a
  timeout or network error before any response, and not when a rule matched);
  a redirect within the same origin keeps the header; and
  a `Set-Cookie` on the `robots.txt` response is ignored, not stored in the
  profile. On `--profile` the jar applies the browser's own matching rules,
  `Secure` included, so a `Secure` cookie goes to `http://localhost` and
  `http://127.0.0.1` there just as it does on the page request (with
  `--cookies`, `Secure` goes only over `https`). A partitioned cookie (CHIPS)
  goes along only when it belongs to that very site's own top-level
  partition (same scheme and host): one set by a frame embedded in another
  site, which the browser would not send on a visit to this site, never
  does. A cookie partitioned under a parent domain (`example.com`, for a
  fetch of `www.example.com`) is left out too, although the browser would
  send it. On that path the browser starts before the `robots.txt` check, so
  a run that `robots.txt` refuses (under `--respect-robots`) still leaves behind the profile directory
  (created if it did not exist) and, with `--har`, a HAR file with no
  entries. When the request carried cookies, a failure is reported as a
  known error code (`ECONNREFUSED`, `ENOTFOUND`, ...) or `request failed`,
  never the underlying error's text. A plain fetch sends no cookies, so a
  site that serves an interstitial to cookie-less clients can still block it
  here.
- **`--ignore-robots` is a no-op**, kept so existing scripts keep working. It
  no longer skips the `robots.txt` request, and next to `--respect-robots` the
  read is still strict.
- **One URL per invocation; link extraction only returns links.** `trawl`
  never follows links. `--format links` and `fetch_links` print the links on
  the page you supplied and request nothing further.
- **Requests are paced per origin, across runs.** A shell loop of separate
  `trawl` calls is spaced out, not just the requests inside one call. Before
  each request it makes to an origin, `trawl` waits until
  `max(--min-interval, Crawl-delay)` has passed since the last request *any*
  `trawl` process made to that origin (scheme + host + port; paths don't
  matter, and different origins never wait on each other). The minimum
  defaults to **3000 ms**, with 0–500 ms of positive jitter added to that
  default floor (so two callers launched together don't land on the same
  beat); an explicit `--min-interval` is used exactly as given, and
  `--min-interval 0` drops the floor (jitter included) but still honors
  `Crawl-delay`, which is capped at 60s so a `Crawl-delay: 86400`
  can't hang the tool. The last-known `Crawl-delay` is remembered, so the
  next run's `robots.txt` request is paced before the policy is re-read.
  Loopback origins — `localhost`, any `127.x.x.x` address, `[::1]`, matched
  literally with no DNS lookup — get none of the default wait: their floor
  is **0 ms** with no jitter, because the pacing protects other people's
  sites and a loopback server is your own. An explicit `--min-interval` and
  any `Crawl-delay` still apply to them exactly as given.
  - *What is paced:* the `robots.txt` request, the page navigation, and the
    `domcontentloaded` retry after a `networkidle` timeout. Not paced: the
    page's own subresources (scripts, images, XHR), redirects the browser
    follows, the HTTP Basic retry of a challenged request (a second attempt
    of the same one, like a redirect), and `trawl login`.
  - *Where state lives:* `$TRAWL_STATE_DIR`, else
    `${XDG_CACHE_HOME:-~/.cache}/trawl/pacing/` — one small JSON file per
    origin (named by a hash of the origin) holding only the last request
    time and `Crawl-delay`. No URLs, cookies, credentials, or page content.
    A missing or corrupt file just means "no prior request".
  - *Concurrency:* a per-origin lock file serializes concurrent `trawl`
    processes, so parallel runs against one site queue up rather than
    stampede. A lock left by a crashed process is recovered automatically;
    if another run holds the lock for more than 120s, `trawl` fails with a
    pacing error rather than sending an unpaced request.
  - *If the state directory is unusable* (read-only, not a directory),
    `trawl` warns on stderr and keeps rendering, pacing only within the
    run — spacing across separate processes is not guaranteed then.
  - *Opting out:* `--no-pacing` (library: `pacing: false`) turns cross-run
    pacing off; `Crawl-delay` is then still honored as a pause between the
    `robots.txt` request and the page request within the one run.
    `--ignore-robots` does nothing here.
- **A block puts the origin on a cooldown, across runs.** When the page
  navigation itself answers `403 Forbidden`, `429 Too Many Requests` or `503
  Service Unavailable`, or the page served with `200` carries an explicit
  anti-bot challenge signal (above), `trawl` refuses the page (exit `22`,
  nothing on stdout, an existing `--output` file untouched) and records that
  the origin asked to be left alone — for `429`/`503` it still returns the
  page first (exit `22`), for `403` and challenges it stops before
  extraction. Until the cooldown ends, every later `trawl` call to that
  origin fails fast with **exit code 4** and a message naming the origin,
  the UTC expiry, and the time left — before the `robots.txt` request,
  before any browser starts, with nothing on stdout.
  - *How long:* the response's `Retry-After`, as delta-seconds or an
    HTTP-date, honored as sent (even beyond an hour); `0` or a past date
    means no wait. Without a usable `Retry-After`, 60 s doubling per
    consecutive block from that origin — 60 s, 2 min, 4 min, … — capped
    at 1 h. The failure streak outlives the cooldown, so a site that keeps
    failing keeps backing off; a 2xx page response, or 24 h with no
    failure, resets it. Other statuses and network errors leave it alone.
  - *What counts:* only top-level page navigation responses (including the
    `domcontentloaded` retry after a `networkidle` timeout, which is itself
    skipped when the first attempt just put the origin on a cooldown).
    Subresources, iframes, the `robots.txt` request (see above), and
    `trawl login` never record a cooldown. A block at the end of a
    redirect is recorded against the origin that sent it; the check before
    a run looks only at the origin you asked for, so a redirect into a
    cooling-down origin is not stopped in advance.
  - *Where state lives:* beside the pacing state, in
    `${XDG_CACHE_HOME:-~/.cache}/trawl/cooldown/` (or `$TRAWL_STATE_DIR`,
    library `stateDir`) — one JSON file per origin, named by a hash of it,
    holding only the expiry, the failure count, the last failure's time and
    status, and a revision counter. Updates take a short per-origin lock, so
    concurrent runs never shorten each other's cooldown, and an older run's
    success cannot erase a newer run's failure. Requests already in flight
    when another run records a cooldown are not recalled. A missing or
    corrupt file means "no cooldown"; an unusable directory, or a lock busy
    for more than 5s, warns on stderr and keeps cooldowns for the current
    run only.
  - *Overriding it:* `--ignore-cooldown` (library: `ignoreCooldown: true`)
    sends the request anyway for that one call. It does not delete the
    record, a new block is still recorded, and pacing and any
    `Crawl-delay` still apply; `--ignore-robots` and `--no-pacing` do not skip
    the cooldown either. To forget every cooldown, delete the `cooldown/`
    directory.
- **A rolling page budget caps how much one origin can absorb.** Pacing
  spaces requests; the budget bounds their number. Every render counts one
  attempt per requested origin — the `robots.txt` probe, the page, its
  subresources and the `domcontentloaded` retry all belong to that one
  attempt, and a failed attempt still counts — against a rolling hour
  (**60**) and a rolling day (**200**). Past either limit, the call is
  refused with **exit code 5** before any request is made — `robots.txt`
  included — naming the exhausted window and when the next slot frees; the
  budget is shared by the CLI, the library and the MCP server through the
  same state directory, so switching entry points does not dodge it.
  - *Loopback origins are exempt:* the budget protects third-party sites;
    `localhost`, any `127.x.x.x` address and `[::1]` (literal match, no DNS
    lookup) are the caller's own machine, so a render of one is neither
    counted nor refused — no `--ignore-budget` needed for a dev server.
  - *Where state lives:* beside pacing and cooldown state, in
    `${XDG_CACHE_HOME:-~/.cache}/trawl/budget/` (or `$TRAWL_STATE_DIR`,
    library `stateDir`) — one small JSON file per origin (named by a hash
    of it) holding only admitted-attempt timestamps, pruned to the last 24h
    and capped at the day limit. No URLs, cookies, credentials, or page
    content.
  - *Overriding it:* `--ignore-budget` (library: `ignoreBudget: true`)
    renders anyway for that one call. The attempt is still counted, and
    cooldowns and pacing still apply; no pacing or cooldown override
    (`--no-pacing`, `--ignore-cooldown`, `--ignore-robots`) turns the
    budget off. The MCP server has no budget override on purpose. To reset
    an origin's budget, delete its file from `budget/`.
  - *When the state itself is unusable* (an unwritable directory, a lock
    busy for more than 5s, a corrupt record), the call is still refused —
    usage that cannot be recorded must not become an over-budget request —
    but with a distinct message (and exit code 1) saying the state is
    unavailable, not that the budget is spent.
- **It identifies itself**: the default `User-Agent` is
  `trawl/<version> (+https://github.com/2AMLogic/trawl)`, so an operator
  reading their logs can see what hit them and block it if they want. Every
  request keeps it (the `robots.txt` request included) unless you pass
  `-A`/`--user-agent` yourself.

Beyond that: don't point it at a site faster than you'd click, and respect
Terms of Service. It ships no proxy rotation, no fingerprint spoofing, and
no CAPTCHA solving, and it won't.

## License

MIT © 2026 Robb Walters
