// End-to-end render tests. These need a Chromium binary; when none is
// installed (a fresh checkout, or CI before the browser step) they skip
// rather than fail, so `npm test` is always runnable.

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { inflateSync } from "node:zlib";
import { selectors } from "playwright-core";
import { createBudgetStore } from "../src/budget.mjs";
import { createCooldownStore } from "../src/cooldown.mjs";
import {
	AuthWallError,
	BlockedError,
	WAIT_UNTIL,
	detectAuthWall,
	detectChallenge,
	render,
} from "../src/render.mjs";
import {
	assertSpaced,
	browserOpts as opts,
	fixtureUrl as sharedFixtureUrl,
	listen,
	recordedStart,
	serve,
	tmpFile as sharedTmpFile,
} from "./helpers.mjs";

// render() paces http(s) requests through a persistent per-origin state dir
// (src/pacing.mjs). Point it at a throwaway directory so no test here ever
// reads or writes the real ~/.cache/trawl.
process.env.TRAWL_STATE_DIR = mkdtempSync(path.join(tmpdir(), "trawl-state-"));

// A page whose content only exists after scripts run — the whole point of
// the tool. Static fetchers see the empty root div.
const SPA = `<!doctype html>
<title>Fixture</title>
<div id="root"></div>
<script>
  document.getElementById("root").innerHTML =
    '<h1>Hydrated</h1><a href="https://example.com/a">First</a>';
</script>`;

const STYLESHEET = "body { color: rgb(1, 2, 3); }";

// A page with a *real* subresource request, which the inline-only SPA fixture
// above deliberately lacks. Served over HTTP because that is what a HAR
// records — file:// loads are not network requests.
const PAGE_WITH_SUBRESOURCE = `<!doctype html>
<title>Fixture</title>
<link rel="stylesheet" href="/style.css">
<h1>Served</h1>`;

// Same idea, but deliberately taller than any viewport we screenshot it at,
// so --full-page has something to prove.
const TALL_SPA = `<!doctype html>
<title>Tall fixture</title>
<div id="root"></div>
<script>
  document.getElementById("root").innerHTML =
    '<h1>Hydrated</h1><div style="height:1500px;background:#0af"></div>';
</script>`;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// PNG stores width/height as big-endian uint32s in the IHDR chunk, at fixed
// offsets right after the 8-byte signature — no image library needed.
function pngSize(file) {
	const buf = readFileSync(file);
	assert.deepEqual(
		buf.subarray(0, 8),
		PNG_MAGIC,
		"file does not start with the PNG signature",
	);
	assert.ok(
		buf.length > 500,
		`expected a non-trivial PNG, got ${buf.length} bytes`,
	);
	return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// One pixel of that PNG as [r, g, b], with no image library: the IDAT stream
// inflated and its per-row filters undone. What Playwright writes is 8-bit
// RGB or RGBA, non-interlaced.
function pngPixel(file, x, y) {
	const buf = readFileSync(file);
	let width;
	let height;
	let bpp;
	let idat = [];
	for (let off = 8; off < buf.length; ) {
		const length = buf.readUInt32BE(off);
		const type = buf.toString("latin1", off + 4, off + 8);
		const data = buf.subarray(off + 8, off + 8 + length);
		if (type === "IHDR") {
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			assert.equal(data[8], 8, "expected 8 bits per channel");
			assert.ok(data[9] === 2 || data[9] === 6, "expected an RGB or RGBA PNG");
			bpp = data[9] === 2 ? 3 : 4;
		} else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
		off += 12 + length;
	}
	const stride = width * bpp;
	const raw = inflateSync(Buffer.concat(idat));
	const bytes = Buffer.alloc(stride * height);
	for (let row = 0; row < height; row++) {
		const filter = raw[row * (stride + 1)];
		const src = row * (stride + 1) + 1;
		const dst = row * stride;
		const up = dst - stride;
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? bytes[dst + i - bpp] : 0;
			const b = row > 0 ? bytes[up + i] : 0;
			const c = row > 0 && i >= bpp ? bytes[up + i - bpp] : 0;
			let value = raw[src + i];
			if (filter === 1) value += a;
			else if (filter === 2) value += b;
			else if (filter === 3) value += (a + b) >> 1;
			else if (filter === 4) {
				const p = a + b - c;
				const pa = Math.abs(p - a);
				const pb = Math.abs(p - b);
				const pc = Math.abs(p - c);
				value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
			} else assert.equal(filter, 0, `unknown PNG row filter ${filter}`);
			bytes[dst + i] = value & 255;
		}
	}
	const at = y * stride + x * bpp;
	return [...bytes.subarray(at, at + 3)];
}

const tmpFile = (name) => sharedTmpFile(name, "trawl-shot-");

// Readability only treats a page as an article once it has a meaningful
// amount of prose, so the structured fixture below pads itself past that
// threshold.
const PROSE =
	"Readability scores a page on how much prose it carries, so this " +
	"paragraph exists to push the fixture past that threshold and let the " +
	"article branch run the way it would on a real post. ";

// Every structure the Markdown round trip is supposed to preserve, plus the
// nav/footer chrome Readability is supposed to drop.
const ARTICLE = `<!doctype html>
<title>Structured Fixture</title>
<nav><a href="https://example.com/nav">Site navigation</a></nav>
<article>
  <h1>Top Heading</h1>
  <p>${PROSE.repeat(3)}</p>
  <h2>Second Heading</h2>
  <ul><li>alpha</li><li>beta</li></ul>
  <ol><li>first step</li><li>second step</li></ol>
  <p><a href="https://example.com/deep">Deep link</a> ${PROSE}</p>
  <pre><code class="language-js">const answer = 42;</code></pre>
  <p>${PROSE.repeat(2)}</p>
</article>
<footer>Footer chrome</footer>`;

// No text at all: Readability's parse() gives up and returns null here, which
// is the case the "still returns something" acceptance criterion is about.
const APP_SHELL = `<!doctype html>
<title>App shell</title>
<div id="app"><img src="https://example.com/logo.png" alt="Logo"></div>`;

const fixtureUrl = (html, name) => sharedFixtureUrl(html, name, "trawl-test-");

function harPath(name = "out.har") {
	return path.join(mkdtempSync(path.join(tmpdir(), "trawl-har-")), name);
}

// Minimal static server on an ephemeral port, so tests never depend on the
// network or a fixed port being free.
async function startServer() {
	const { origin, close } = await serve({
		"/style.css": (_req, res) => {
			res.writeHead(200, { "content-type": "text/css" });
			res.end(STYLESHEET);
		},
		"/": PAGE_WITH_SUBRESOURCE,
	});
	return { url: `${origin}/`, close };
}

function readHar(file) {
	const har = JSON.parse(readFileSync(file, "utf8"));
	assert.equal(har.log.version, "1.2");
	return har;
}

test("extracts text that only exists after JS runs", opts, async () => {
	const { body } = await render(fixtureUrl(SPA, "spa.html"));
	assert.match(body, /Hydrated/);
});

test("returns rendered markup for --format html", opts, async () => {
	const { body } = await render(fixtureUrl(SPA, "spa.html"), {
		format: "html",
	});
	assert.match(body, /<h1>Hydrated<\/h1>/);
});

test("lists links for --format links", opts, async () => {
	const { body } = await render(fixtureUrl(SPA, "spa.html"), {
		format: "links",
	});
	assert.match(body, /https:\/\/example\.com\/a\tFirst/);
});

test("scopes extraction to --selector", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html><div id="a">alpha</div><div id="b">beta</div>`,
		"two.html",
	);
	const { body } = await render(url, { selector: "#b" });
	assert.equal(body.trim(), "beta");
});

// One anchor in each of two scopes and one in neither, so a selector list has
// to keep every part of its scope; a bare anchor, for a --selector that names
// the link itself.
const LINKS = `<!doctype html>
<title>Links</title>
<nav><a href="https://example.com/nav">Nav link</a></nav>
<article><a href="https://example.com/main">Main link</a></article>
<footer><a href="https://example.com/footer">Footer link</a></footer>
<a id="solo" href="https://example.com/solo">Solo link</a>`;

const link = (path, label) => `https://example.com/${path}\t${label}`;
const linksUrl = () => fixtureUrl(LINKS, "links.html");

test("scopes a selector list to every match for --format links", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "nav, footer",
	});
	assert.equal(
		body,
		`${link("nav", "Nav link")}\n${link("footer", "Footer link")}`,
	);
});

test("returns the link a --selector matches directly for --format links", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "#solo",
	});
	assert.equal(body, link("solo", "Solo link"));
});

test("returns the link records beside the body, for --format links only", opts, async () => {
	const { body, links } = await render(linksUrl(), { format: "links" });
	assert.deepEqual(links, [
		link("nav", "Nav link"),
		link("main", "Main link"),
		link("footer", "Footer link"),
		link("solo", "Solo link"),
	]);
	assert.equal(links.join("\n"), body);

	// A link whose text runs over several lines is still one record.
	const url = fixtureUrl(
		`<!doctype html><base href="https://example.com/">
		 <a href="/wrap"><div>First</div><div>Second</div></a>`,
		"wrapped-link.html",
	);
	const wrapped = await render(url, { format: "links" });
	assert.deepEqual(wrapped.links, ["https://example.com/wrap\tFirst\nSecond"]);
	assert.equal(wrapped.body, wrapped.links.join("\n"));

	const titled = await render(url, { format: "title" });
	assert.equal("links" in titled, false);
});

test("lists scoped links beside a form with a field named matches", opts, async () => {
	const url = fixtureUrl(
		`<base href="https://example.com/">
		 <main>
		   <form><label>Matches played <input type="number" name="matches"></label></form>
		   <a href="stats">Statistics</a>
		 </main>`,
		"matches-form.html",
	);
	const { body } = await render(url, { format: "links", selector: "main" });
	assert.equal(body, link("stats", "Statistics"));
});

test("visits form children and siblings once despite named controls", opts, async () => {
	const url = fixtureUrl(
		`<base href="https://example.com/">
		 <main>
		   <a href="before">Before</a>
		   <form>
		     <input name="previousElementSibling"><input name="lastElementChild"><input name="children">
		     <fieldset name="shadowRoot"><a href="inside">Inside</a></fieldset>
		     <a href="after">After</a>
		   </form>
		 </main>`,
		"form-traversal.html",
	);
	const { body } = await render(url, { format: "links", selector: "main" });
	assert.equal(body, [
		link("before", "Before"),
		link("inside", "Inside"),
		link("after", "After"),
	].join("\n"));
});

test("keeps a link when its scope moves from a container to the anchor", opts, async () => {
	// Move the selection at the next microtask, between browser calls. Either
	// selection contains the nav link, so a single snapshot must return it.
	await selectors.register("movingScope", () => {
		const query = (root, selector) => {
			const container = root.querySelector(selector);
			const selected = container.querySelector(".selected") ?? container;
			queueMicrotask(() => container.firstElementChild.classList.add("selected"));
			return selected;
		};
		return { query, queryAll: (root, selector) => [query(root, selector)] };
	});
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "movingScope=nav",
	});
	assert.equal(body, link("nav", "Nav link"));
});

test("lists a directly selected SVG link with its resolved URL and text", opts, async () => {
	const url = fixtureUrl(
		`<base href="https://example.com/">
		 <svg>
		   <a id="map" href="map"><text>  Map  </text></a>
		   <a href="http://["><text>Malformed</text></a>
		 </svg>`,
		"svg-link.html",
	);
	const { body } = await render(url, { format: "links", selector: "#map" });
	assert.equal(body, link("map", "Map"));
	const unscoped = await render(url, { format: "links" });
	assert.equal(unscoped.body, `${link("map", "Map")}\nhttp://[\tMalformed`);
});

test("lists each anchor once, in document order, for overlapping link scopes", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "body, nav",
	});
	assert.equal(
		body,
		[
			link("nav", "Nav link"),
			link("main", "Main link"),
			link("footer", "Footer link"),
			link("solo", "Solo link"),
		].join("\n"),
	);
});

test("orders a selector list's links by document order, anchors included", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "footer, #solo, nav",
	});
	assert.equal(
		body,
		[
			link("nav", "Nav link"),
			link("footer", "Footer link"),
			link("solo", "Solo link"),
		].join("\n"),
	);
});

test("takes a Playwright selector as the --selector for --format links", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "xpath=//nav",
	});
	assert.equal(body, link("nav", "Nav link"));
});

for (const selector of ["*css=nav", "*css=nav >> text=Here"]) {
	test(`lists links inside the element captured by ${selector}`, opts, async () => {
		const url = fixtureUrl(
			`<base href="https://example.com/">
			 <nav><a href="a">First</a><span>Here</span><a href="b">Second</a></nav>
			 <a href="outside">Outside</a>`,
			"capture-links.html",
		);
		const { body } = await render(url, { format: "links", selector });
		assert.equal(body, `${link("a", "First")}\n${link("b", "Second")}`);
	});
}

test("lists links in document order when Playwright ranks scopes by proximity", opts, async () => {
	const url = fixtureUrl(
		`<base href="https://example.com/">
		 <style>.group { height: 15px } #ref { height: 12px }</style>
		 <div class="group"><a href="one">One</a></div>
		 <div class="group"><a href="two">Two</a></div>
		 <div id="ref"></div>
		 <div class="group"><a href="three">Three</a></div>`,
		"near-links.html",
	);
	const { body } = await render(url, {
		format: "links",
		selector: ".group:near(#ref)",
	});
	assert.equal(body, [
		link("one", "One"),
		link("two", "Two"),
		link("three", "Three"),
	].join("\n"));
});

test("returns an empty body for a --selector that matches nothing", opts, async () => {
	const { body } = await render(linksUrl(), {
		format: "links",
		selector: "aside",
	});
	assert.equal(body, "");
});

// Anchors in an open shadow root are part of the page and stay listed; a
// closed one is not reachable and never was. The order pinned for the
// no-selector case is the one the old query produced.
const SHADOW_LINKS = `<!doctype html>
<title>Shadow links</title>
<a href="https://example.com/light-1">Light one</a>
<div id="open"></div>
<a href="https://example.com/light-2">Light two</a>
<div id="closed"></div>
<script>
  document.getElementById("open").attachShadow({ mode: "open" }).innerHTML =
    '<a href="https://example.com/shadow-1">Shadow one</a>' +
    '<a href="https://example.com/shadow-2">Shadow two</a>';
  document.getElementById("closed").attachShadow({ mode: "closed" }).innerHTML =
    '<a href="https://example.com/closed">Closed</a>';
  const secondBody = document.createElement("body");
  secondBody.innerHTML = '<a href="https://example.com/light-3">Light three</a>';
  document.documentElement.append(secondBody);
</script>`;

test("still lists links inside open shadow roots for --format links", opts, async () => {
	const url = fixtureUrl(SHADOW_LINKS, "shadow-links.html");
	const { body } = await render(url, { format: "links" });
	assert.equal(
		body,
		[
			link("light-1", "Light one"),
			link("light-2", "Light two"),
			link("light-3", "Light three"),
			link("shadow-1", "Shadow one"),
			link("shadow-2", "Shadow two"),
		].join("\n"),
	);

	const scoped = await render(url, { format: "links", selector: "#open" });
	assert.equal(
		scoped.body,
		`${link("shadow-1", "Shadow one")}\n${link("shadow-2", "Shadow two")}`,
	);
});

// --- open shadow roots in text, HTML and Markdown (#253) ---
//
// `innerText`, `innerHTML` and Readability's document clone all walk the light
// DOM only, so a page built from web components came out next to empty in
// every format but `links`. What a person sees is the flat tree, which these
// pin: shadow content in display order, each `<slot>` showing the nodes
// assigned to it (its fallback when none are), unassigned light children and
// closed roots not rendered at all.

// What the component below prints, once each and in this order. Compared as
// the non-empty lines of the body, so a duplicated or missing line fails
// while innerText's blank lines between blocks are left to the browser.
const COMPOSED = [
	"Shadow intro",
	"Inner shadow",
	"Inner light",
	"Named light",
	"Slotted light",
	"Shadow link",
];

// `<my-card>` holds a nested component, a named slot and a default slot, a
// hidden node, a `display: none` node and a <style> in its shadow root; its
// light children are one per slot and one asking for a slot that does not
// exist, so nobody assigns it. `prose` pads the paragraphs, for Readability
// to see an article and keep what it is given.
function componentPage(prose = "") {
	return `<!doctype html>
<title>Components</title>
<nav><a href="/nav">Site navigation</a></nav>
<h1>Light</h1>
<section id="wrap">
<my-card>
  ${prose ? `<p><a href="/light-link">Slotted light</a> ${prose}</p>` : `<a href="/light-link">Slotted light</a>`}
  <span slot="named">Named light</span>
  <span id="orphan" slot="nowhere">Unslotted light</span>
</my-card>
</section>
<div id="veiled" style="display: none"><my-leaf></my-leaf></div>
<p>After</p>
<script>
  class MyLeaf extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML = "<p>Leaf shadow</p>";
    }
  }
  customElements.define("my-leaf", MyLeaf);
  class MyInner extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML = '<p>Inner shadow</p><slot></slot>';
    }
  }
  class MyCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML =
        '<style>p { color: blue }</style>' +
        '<p>Shadow intro</p><p>${prose}</p>' +
        '<my-inner><em>Inner light</em></my-inner>' +
        '<div><slot name="named"></slot></div>' +
        '<div><slot></slot></div>' +
        '<p hidden>Hidden shadow</p>' +
        '<p style="display: none">Hidden too</p>' +
        '<p>${prose}</p>' +
        '<a href="/shadow-link">Shadow link</a>';
    }
  }
  customElements.define("my-inner", MyInner);
  customElements.define("my-card", MyCard);
</script>`;
}

const lines = (body) => body.split("\n").filter((line) => line.trim() !== "");
const componentsUrl = (prose) => fixtureUrl(componentPage(prose), "components.html");

// Never part of what the component shows.
const NOT_SHOWN = [
	"Unslotted light",
	"Hidden shadow",
	"Hidden too",
	"color: blue",
];

test("text prints open shadow-root content in display order, slots resolved", opts, async () => {
	const { body } = await render(componentsUrl());
	assert.deepEqual(lines(body), ["Site navigation", "Light", ...COMPOSED, "After"]);
	for (const text of NOT_SHOWN) assert.ok(!body.includes(text), text);
});

test("html includes open shadow-root content in the same order", opts, async () => {
	const { body } = await render(componentsUrl(), { format: "html" });
	// Markup is markup: the hidden nodes are in it too, at their place in
	// the host. Read up to the script, whose source repeats every marker.
	const markup = body.slice(0, body.indexOf("<script"));
	let at = markup.indexOf("<my-card>");
	assert.ok(at > 0, "the host is there");
	for (const text of [...COMPOSED.slice(0, 5), "Hidden shadow", "Hidden too", "Shadow link"]) {
		const found = markup.indexOf(text, at);
		assert.ok(found > at, `${text} should follow the previous content inside the host`);
		at = found;
	}
	assert.ok(markup.indexOf("</my-card>") > at, "the content sits inside the host");
	assert.ok(markup.includes("<style>p { color: blue }</style>"), "the shadow stylesheet is markup too");
	assert.ok(!markup.includes("Unslotted light"), "an unassigned light child is not rendered");
	// Slotted light DOM appears inside the host, once.
	assert.equal(markup.split("Slotted light").length, 2);
});

test("markdown includes the same content with Readability and with --no-readability", opts, async () => {
	const url = componentsUrl(PROSE.repeat(2));
	const filtered = (await render(url, { format: "markdown" })).body;
	// Readability ran on the composed page rather than falling back: the
	// nav is gone, which only Readability does.
	assert.doesNotMatch(filtered, /Site navigation/);
	assert.match(filtered, /^# Components$/m);

	const raw = (await render(url, { format: "markdown", readability: false })).body;
	assert.match(raw, /Site navigation/);

	for (const body of [filtered, raw]) {
		let at = -1;
		for (const text of COMPOSED) {
			const found = body.indexOf(text);
			assert.ok(found > at, `${text} should follow the previous content`);
			at = found;
		}
		for (const text of NOT_SHOWN) assert.ok(!body.includes(text), text);
	}
});

test("--selector reads a component's content once, from outside, at the host and inside it", opts, async () => {
	const url = componentsUrl();
	const within = await render(url, { selector: "#wrap" });
	assert.deepEqual(lines(within.body), COMPOSED);

	const host = await render(url, { selector: "my-card" });
	assert.deepEqual(lines(host.body), COMPOSED);

	// Playwright's CSS engine matches into open roots; the paragraph sits in
	// the nested component's shadow root and holds no host of its own.
	const inner = await render(url, { selector: "my-inner p" });
	assert.equal(inner.body, "Inner shadow");

	// One match in the light DOM, one in the shadow root, each printed once.
	const both = await render(url, { selector: "my-card a" });
	assert.deepEqual(lines(both.body), ["Slotted light", "Shadow link"]);

	// A scope that is not rendered is read as textContent, as innerText
	// itself falls back to — and its component's content is part of that.
	for (const selector of ["#veiled", "my-leaf"]) {
		const hidden = await render(url, { selector });
		assert.equal(hidden.body, "Leaf shadow", selector);
	}

	// Markdown scopes the same way, with and without Readability.
	for (const readability of [true, false]) {
		const { body } = await render(url, { format: "markdown", selector: "#wrap", readability });
		for (const text of COMPOSED) {
			assert.equal(body.split(text).length, 2, `${text} once (readability ${readability})`);
		}
		assert.ok(!body.includes("Light") && !body.includes("After"), "nothing outside the scope");
	}
});

// No shadow root anywhere: the output is Playwright's own getter, as it was
// before open shadow roots were read. Pinned byte for byte.
const PLAIN_BODY = `<nav><a href="/nav">Site navigation</a></nav>
<article>
  <h1>Plain heading</h1>
  <p>${PROSE.repeat(2)}</p>
  <ul><li>alpha</li><li>beta</li></ul>
  <p>Inline <b>bold</b> and a <a href="/deep">deep link</a>.</p>
  <pre><code class="language-js">const answer = 42;</code></pre>
  <table><tbody><tr><td>r1c1</td><td>r1c2</td></tr><tr><td>r2c1</td><td>r2c2</td></tr></tbody></table>
  <p>Line one<br>Line two</p>
  <p hidden="">Hidden paragraph</p>
  <p style="display: none">Hidden too</p>
  <p>${PROSE.repeat(2)}</p>
</article>
<footer>Footer chrome</footer>
<script>window.__x = 1;</script>`;
const PLAIN_PAGE = `<!doctype html>
<title>Plain Fixture</title>
<style>h1 { color: red }</style>
${PLAIN_BODY}`;
const PLAIN_PROSE = PROSE.repeat(2).trimEnd();

test("a page with no open shadow root is unchanged in text, html and markdown", opts, async () => {
	const url = fixtureUrl(PLAIN_PAGE, "plain.html");
	const cases = [
		[
			{},
			`Site navigation\nPlain heading\n\n${PLAIN_PROSE}\n\nalpha\nbeta\n\nInline bold and a deep link.\n\nconst answer = 42;\nr1c1\tr1c2\nr2c1\tr2c2\n\nLine one\nLine two\n\n${PLAIN_PROSE}\n\nFooter chrome`,
		],
		[
			{ selector: "article" },
			`Plain heading\n\n${PLAIN_PROSE}\n\nalpha\nbeta\n\nInline bold and a deep link.\n\nconst answer = 42;\nr1c1\tr1c2\nr2c1\tr2c2\n\nLine one\nLine two\n\n${PLAIN_PROSE}`,
		],
		[{ format: "html" }, PLAIN_BODY],
		[
			{ format: "markdown" },
			`# Plain Fixture\n\n## Plain heading\n\n${PLAIN_PROSE}\n\n-   alpha\n-   beta\n\nInline **bold** and a [deep link](file:///deep).\n\n\`\`\`\nconst answer = 42;\n\`\`\`\n\nr1c1\n\nr1c2\n\nr2c1\n\nr2c2\n\nLine one  \nLine two\n\n${PLAIN_PROSE}`,
		],
		[
			{ format: "markdown", readability: false },
			`[Site navigation](/nav)\n\n# Plain heading\n\n${PLAIN_PROSE}\n\n-   alpha\n-   beta\n\nInline **bold** and a [deep link](/deep).\n\n\`\`\`js\nconst answer = 42;\n\`\`\`\n\nr1c1\n\nr1c2\n\nr2c1\n\nr2c2\n\nLine one  \nLine two\n\nHidden paragraph\n\nHidden too\n\n${PLAIN_PROSE}\n\nFooter chrome\n\nwindow.\\_\\_x = 1;`,
		],
	];
	for (const [options, expected] of cases) {
		const { body } = await render(url, options);
		assert.equal(body, expected, JSON.stringify(options));
	}
});

// The component paints: its red box sits at the top-left of the page. Reading
// the text must not flatten or otherwise disturb what a screenshot in the
// same run shows.
const PAINTED = `<!doctype html>
<title>Painted</title>
<style>body { margin: 0 }</style>
<h1>Light</h1>
<my-box></my-box>
<script>
  customElements.define("my-box", class extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML =
        '<div style="position:absolute;left:0;top:0;width:50px;height:50px;background:#f00"></div>' +
        '<p>Shadow text</p>';
    }
  });
</script>`;

test("a screenshot in the same run still shows the page as rendered", opts, async () => {
	const shot = tmpFile("shadow.png");
	const { body } = await render(fixtureUrl(PAINTED, "painted.html"), {
		screenshot: shot,
		viewport: { width: 200, height: 120 },
	});
	assert.deepEqual(lines(body), ["Light", "Shadow text"]);
	assert.deepEqual(pngSize(shot), { width: 200, height: 120 });
	assert.deepEqual(pngPixel(shot, 10, 10), [255, 0, 0], "the shadow box is painted");
	assert.deepEqual(pngPixel(shot, 150, 10), [255, 255, 255], "and nothing else is");
});

// The copy text is read from stands a component in as a plain <div>, because
// `cloneNode` on a custom element runs its constructor — in the page. This
// one paints a stripe into the page every time it runs, so a run for the
// copy would show.
test("reading a component's text runs no constructor again", opts, async () => {
	const shot = tmpFile("ctors.png");
	const { body } = await render(
		fixtureUrl(
			`<!doctype html>
<title>Constructors</title>
<style>body { margin: 0 }</style>
<my-stripe></my-stripe><my-stripe></my-stripe><my-stripe></my-stripe>
<script>
  customElements.define("my-stripe", class extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML = "<p>Shadow text</p>";
      const stripe = document.createElement("div");
      stripe.style.cssText =
        "position:fixed;left:0;width:50px;height:10px;background:#f00;top:" +
        (document.body.querySelectorAll("div").length * 10) + "px";
      document.body.append(stripe);
    }
  });
</script>`,
			"ctors.html",
		),
		{ screenshot: shot, viewport: { width: 120, height: 100 } },
	);
	assert.deepEqual(lines(body), ["Shadow text", "Shadow text", "Shadow text"]);
	for (const y of [5, 15, 25]) {
		assert.deepEqual(pngPixel(shot, 10, y), [255, 0, 0], `a stripe at y=${y}`);
	}
	assert.deepEqual(pngPixel(shot, 10, 35), [255, 255, 255], "one stripe per element, no more");
});

// Declarative shadow DOM needs no script, so this page runs under a strict
// CSP including Trusted Types, which Playwright's own script injection for
// Readability cannot satisfy: text, HTML and --no-readability Markdown must
// not depend on any such sink either.
const DECLARATIVE = `<!doctype html>
<title>Declarative</title>
<style>body { margin: 0 }</style>
<h1>Light</h1>
<my-card>
  <template shadowrootmode="open">
    <style>p { color: blue }</style>
    <p>Shadow intro</p>
    <slot></slot>
    <p>Shadow outro</p>
  </template>
  <a href="/light-link">Slotted light</a>
</my-card>
<p>After</p>`;

test("extracts a shadow-root page under a strict CSP with Trusted Types", opts, async () => {
	const s = await serveWithCsp(
		DECLARATIVE,
		"default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; " +
			"require-trusted-types-for 'script'; trusted-types none",
	);
	try {
		const expected = ["Light", "Shadow intro", "Slotted light", "Shadow outro", "After"];
		const { body } = await render(s.url);
		assert.deepEqual(lines(body), expected);

		const { body: html } = await render(s.url, { format: "html" });
		for (const text of expected) assert.ok(html.includes(text), text);

		const raw = await render(s.url, { format: "markdown", readability: false });
		for (const text of expected) assert.ok(raw.body.includes(text), text);

		// Readability runs behind the CSP bypass scoped to this path.
		const filtered = await render(s.url, { format: "markdown" });
		for (const text of expected) assert.ok(filtered.body.includes(text), text);
	} finally {
		await s.close();
	}
});

// A closed root is not reachable — `shadowRoot` is null and its slots do not
// report their nodes — so its content is not read. Its host's light DOM is
// still light DOM: a child slotted into the closed root is on the page.
test("a closed shadow root is not read", opts, async () => {
	const url = fixtureUrl(
		`<!doctype html>
<title>Closed</title>
<h1>Light</h1>
<div id="closed"><span id="light">Closed light</span></div>
<my-open></my-open>
<p>After</p>
<script>
  document.getElementById("closed").attachShadow({ mode: "closed" }).innerHTML =
    '<slot></slot><p>Closed shadow</p>';
  class MyOpen extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML = "<p>Open shadow</p>";
    }
  }
  customElements.define("my-open", MyOpen);
</script>`,
		"closed.html",
	);
	const { body } = await render(url);
	assert.deepEqual(lines(body), ["Light", "Closed light", "Open shadow", "After"]);

	const { body: html } = await render(url, { format: "html" });
	assert.ok(html.includes('<div id="closed"><span id="light">Closed light</span></div>'));
	assert.ok(html.includes("<my-open><p>Open shadow</p></my-open>"));

	const { body: markdown } = await render(url, { format: "markdown", readability: false });
	assert.ok(!markdown.includes("Closed shadow"), "closed content is not read");
	assert.ok(markdown.includes("Open shadow"));
});

// The copy text is read from is inserted into the live page for a moment.
// It must not start a request the page itself did not: the image and the
// frame below are served uncacheable, so a second load would show.
test("reading a component's text starts no extra request", opts, async () => {
	const pixel = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
		"base64",
	);
	const uncacheable = (type, body) => (_req, res) => {
		res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
		res.end(body);
	};
	const s = await serve({
		"/": `<!doctype html>
<title>Loads</title>
<my-card></my-card>
<script>
  class MyCard extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: "open" }).innerHTML =
        '<img src="/pixel.png" alt="pixel"><iframe src="/frame"></iframe><p>Shadow text</p>';
    }
  }
  customElements.define("my-card", MyCard);
</script>`,
		"/pixel.png": uncacheable("image/png", pixel),
		"/frame": uncacheable("text/html", "<!doctype html><title>frame</title><p>Frame text</p>"),
	});
	try {
		const { body } = await render(`${s.origin}/`);
		assert.deepEqual(lines(body), ["Shadow text"]);
		assert.equal(s.count("/pixel.png"), 1, "the copy's image did not load");
		assert.equal(s.count("/frame"), 1, "the copy's frame did not load");
	} finally {
		await s.close();
	}
});

test("returns null for screenshot when none was requested", opts, async () => {
	const { screenshot } = await render(fixtureUrl(SPA, "spa.html"));
	assert.equal(screenshot, null);
});

test("writes a PNG screenshot alongside the normal body", opts, async () => {
	const shot = tmpFile("out.png");
	const { body, screenshot } = await render(fixtureUrl(SPA, "spa.html"), {
		screenshot: shot,
	});
	// One page load produced both artifacts.
	assert.match(body, /Hydrated/);
	assert.equal(screenshot, shot);
	const { width, height } = pngSize(shot);
	// Default viewport, non-full-page: exactly DEFAULTS.viewport.
	assert.equal(width, 1280);
	assert.equal(height, 2000);
});

test("clips a non-full-page screenshot to an explicit viewport", opts, async () => {
	const shot = tmpFile("small.png");
	await render(fixtureUrl(TALL_SPA, "tall.html"), {
		screenshot: shot,
		viewport: { width: 400, height: 300 },
	});
	assert.deepEqual(pngSize(shot), { width: 400, height: 300 });
});

test("--full-page produces a taller screenshot than the viewport", opts, async () => {
	const shot = tmpFile("full.png");
	await render(fixtureUrl(TALL_SPA, "tall.html"), {
		screenshot: shot,
		fullPage: true,
		viewport: { width: 400, height: 300 },
	});
	const { width, height } = pngSize(shot);
	assert.equal(width, 400);
	assert.ok(
		height > 300,
		`expected full-page height > viewport 300, got ${height}`,
	);
});

test("ignores fullPage when no screenshot was requested", opts, async () => {
	const { body, screenshot } = await render(fixtureUrl(SPA, "spa.html"), {
		fullPage: true,
	});
	assert.match(body, /Hydrated/);
	assert.equal(screenshot, null);
});

test("preserves document structure for --format markdown", opts, async () => {
	const { body } = await render(fixtureUrl(ARTICLE, "article.html"), {
		format: "markdown",
	});

	// Readability promotes the document title to the article title and demotes
	// the in-body <h1> to <h2>, so the heading hierarchy shifts by one level
	// but every heading survives as an ATX heading rather than setext.
	assert.match(body, /^# Structured Fixture$/m);
	assert.match(body, /^## Top Heading$/m);
	assert.match(body, /^## Second Heading$/m);
	assert.match(body, /^-\s+alpha$/m);
	assert.match(body, /^-\s+beta$/m);
	assert.match(body, /^1\.\s+first step$/m);
	assert.match(body, /^2\.\s+second step$/m);
	assert.match(body, /\[Deep link\]\(https:\/\/example\.com\/deep\)/);
	// Fenced, not the 4-space-indented default Turndown would otherwise emit.
	assert.match(body, /```\nconst answer = 42;\n```/);
	assert.doesNotMatch(body, /^ {4}const answer = 42;$/m);
	// Readability's whole job: the nav/footer chrome is gone.
	assert.doesNotMatch(body, /Site navigation/);
	assert.doesNotMatch(body, /Footer chrome/);
});

test("treats --format md as an alias for markdown", opts, async () => {
	const url = fixtureUrl(ARTICLE, "article.html");
	const alias = await render(url, { format: "md" });
	const canonical = await render(url, { format: "markdown" });
	assert.equal(alias.body, canonical.body);
	assert.match(alias.body, /^## Top Heading$/m);
});

test("skips Readability when readability: false", opts, async () => {
	const url = fixtureUrl(ARTICLE, "article.html");
	const raw = await render(url, { format: "markdown", readability: false });
	const filtered = await render(url, { format: "markdown" });

	// The escape hatch exists so boilerplate-stripping can be turned off; prove
	// it actually changes what comes back rather than merely not crashing.
	assert.notEqual(raw.body, filtered.body);
	assert.match(raw.body, /Site navigation/);
	assert.match(raw.body, /Footer chrome/);
	// Untouched markup also keeps the language hint Readability strips with
	// the rest of the class attributes.
	assert.match(raw.body, /```js\nconst answer = 42;\n```/);
});

test("still returns markdown when there is no article", opts, async () => {
	const { body } = await render(fixtureUrl(APP_SHELL, "shell.html"), {
		format: "markdown",
	});
	assert.notEqual(body, "");
	assert.match(body, /!\[Logo\]\(https:\/\/example\.com\/logo\.png\)/);
});

// Readability is injected as an inline <script>, which a nonce/hash-based
// `script-src` blocks outright — that killed `-f markdown` on github.com and
// MDN. `file://` fixtures carry no CSP, so reproducing it needs a real
// response header; serve one from loopback rather than depending on a
// third-party site.
async function serveWithCsp(html, csp) {
	const server = createServer((req, res) => {
		if (req.url === "/robots.txt") {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end("User-agent: *\nAllow: /\n");
			return;
		}
		res.writeHead(200, {
			"content-type": "text/html",
			"content-security-policy": csp,
		});
		res.end(html);
	});
	const { origin, close } = await listen(server);
	return { url: `${origin}/article.html`, close };
}

test("renders markdown on a page with a strict script-src CSP", opts, async () => {
	const s = await serveWithCsp(ARTICLE, "script-src 'self'");
	try {
		const { body } = await render(s.url, { format: "markdown" });

		// Not just "didn't throw": the boilerplate stripping proves Readability
		// itself ran, rather than the run silently degrading to the raw-HTML
		// fallback (which would keep the nav and footer).
		assert.match(body, /^# Structured Fixture$/m);
		assert.match(body, /^## Top Heading$/m);
		assert.match(body, /^-\s+alpha$/m);
		assert.doesNotMatch(body, /Site navigation/);
		assert.doesNotMatch(body, /Footer chrome/);
	} finally {
		await s.close();
	}
});

test("still renders text under a strict CSP without bypassing it", opts, async () => {
	// The bypass is scoped to the Readability injection; formats that inject
	// nothing must keep the page's own CSP enforced.
	const s = await serveWithCsp(ARTICLE, "script-src 'self'");
	try {
		const { body } = await render(s.url, { format: "text" });
		assert.match(body, /Top Heading/);
		assert.match(body, /Site navigation/);
	} finally {
		await s.close();
	}
});

test("rejects an unknown format before launching a browser", async () => {
	await assert.rejects(
		() => render("https://example.com", { format: "yaml" }),
		/Unknown format "yaml"/,
	);
});

// --- auth-wall detection (#22) ---
//
// `detectAuthWall` is pure and browser-free, so its decision logic is fully
// covered here without Chromium; the browser-gated tests further down only
// need to prove `render()` actually wires the probe up.

test("detectAuthWall: no signals means not a wall", () => {
	assert.deepEqual(
		detectAuthWall({ text: "A perfectly normal page.", url: "https://example.com/" }),
		[],
	);
});

test("detectAuthWall: tiny text with sign-in vocabulary is a wall", () => {
	const reasons = detectAuthWall({ text: "  Sign in  ", url: "https://example.com/" });
	assert.equal(reasons.length, 1);
	assert.match(reasons[0], /tiny text \(7 chars\) contains "sign in"/);
});

test("detectAuthWall: long text mentioning login vocabulary is not flagged", () => {
	// The length gate exists so a real page that merely *mentions* "log in"
	// somewhere in a large body (a help article, a nav link) isn't flagged —
	// only pages that are *almost nothing but* the sign-in prompt are.
	const long = "Welcome to the site. ".repeat(20) + "Log in to see more.";
	assert.deepEqual(detectAuthWall({ text: long, url: "https://example.com/" }), []);
});

test("detectAuthWall: a password field is a wall regardless of text length", () => {
	const long = "Manage your account settings below. ".repeat(10);
	const reasons = detectAuthWall({ text: long, hasPasswordField: true });
	assert.deepEqual(reasons, ["page has a form with a password field"]);
});

test("detectAuthWall: a known auth-provider host is a wall", () => {
	const reasons = detectAuthWall({
		text: "loading…",
		url: "https://accounts.google.com/signin/v2/identifier",
	});
	assert.match(reasons.join(), /known auth provider \(accounts\.google\.com\)/);
});

test("detectAuthWall: a /login-shaped path is a wall", () => {
	for (const path of ["/login", "/login/", "/log-in", "/signin", "/oauth2/authorize"]) {
		const reasons = detectAuthWall({ url: `https://example.com${path}` });
		assert.equal(reasons.length, 1, `expected a match for ${path}`);
		assert.match(reasons[0], /looks like a login page/);
	}
});

test("detectAuthWall: a path merely containing 'login' as a substring is not flagged", () => {
	assert.deepEqual(
		detectAuthWall({ url: "https://example.com/blog/login-tips" }),
		[],
	);
});

test("detectAuthWall: multiple signals all get reported", () => {
	const reasons = detectAuthWall({
		text: "Please sign in",
		hasPasswordField: true,
		url: "https://example.com/login",
	});
	assert.equal(reasons.length, 3);
});

// --- challenge-interstitial detection (#142) ---

test("detectChallenge: the title plus challenge elements is a block", () => {
	const reasons = detectChallenge({ title: "Just a moment...", markerCount: 2 });
	assert.equal(reasons.length, 2);
	assert.match(reasons[0], /Just a moment/);
	assert.match(reasons[1], /challenge element/);
	// Surrounding whitespace in the real title does not matter.
	assert.ok(detectChallenge({ title: "  Just a moment... ", markerCount: 1 }).length > 0);
});

test("detectChallenge: title alone, or elements alone, is not a block", () => {
	assert.deepEqual(detectChallenge({ title: "Just a moment...", markerCount: 0 }), []);
	assert.deepEqual(
		detectChallenge({ title: 'Why you see "Just a moment..." on some sites', markerCount: 3 }),
		[],
	);
	assert.deepEqual(detectChallenge({ title: "An ordinary article", markerCount: 0 }), []);
	assert.deepEqual(detectChallenge({}), []);
});

test("BlockedError carries reasons, url and status", () => {
	const err = new BlockedError(["main-frame HTTP 403"], {
		url: "https://x.test/a",
		status: 403,
	});
	assert.equal(err.name, "BlockedError");
	assert.ok(err instanceof Error);
	assert.equal(err.status, 403);
	assert.equal(err.url, "https://x.test/a");
	assert.match(err.message, /HTTP 403/);
	assert.match(err.message, /cooldown/);
});

test("records the page's subresource requests in a HAR", opts, async () => {
	const server = await startServer();
	const file = harPath();
	try {
		await render(server.url, { har: file });
	} finally {
		await server.close();
	}

	const { log } = readHar(file);
	const urls = log.entries.map((e) => e.request.url);
	assert.ok(
		urls.some((u) => u.endsWith("/style.css")),
		`expected a /style.css entry, got: ${urls.join(", ")}`,
	);
	const document = log.entries.find((e) => e.request.url === server.url);
	assert.equal(document.response.status, 200);
});

test("embeds response bodies in the HAR by default", opts, async () => {
	const server = await startServer();
	const file = harPath();
	try {
		await render(server.url, { har: file });
	} finally {
		await server.close();
	}

	const { log } = readHar(file);
	const css = log.entries.find((e) => e.request.url.endsWith("/style.css"));
	const { text, encoding } = css.response.content;
	const decoded =
		encoding === "base64" ? Buffer.from(text, "base64").toString() : text;
	assert.equal(decoded, STYLESHEET);
});

test("omits response bodies with harOmitContent", opts, async () => {
	const server = await startServer();
	const file = harPath();
	try {
		await render(server.url, { har: file, harOmitContent: true });
	} finally {
		await server.close();
	}

	const { log } = readHar(file);
	const css = log.entries.find((e) => e.request.url.endsWith("/style.css"));
	assert.ok(css, "the request itself is still recorded");
	assert.ok(
		!css.response.content.text,
		`expected no body, got: ${css.response.content.text}`,
	);
});

test("still writes a valid HAR when navigation throws", opts, async () => {
	// Bind then immediately release a port: connections to it are refused, so
	// `page.goto` rejects mid-navigation. The HAR must survive that path — it
	// only flushes on context.close().
	const server = await startServer();
	const url = server.url;
	await server.close();

	const file = harPath();
	// The refused robots.txt fetch is advisory by default, so navigation still
	// starts and is what fails.
	await assert.rejects(
		() => render(url, { har: file, timeout: 5000 }),
		/ERR_CONNECTION_REFUSED|net::/,
	);

	assert.ok(existsSync(file), "HAR file was written despite the failure");
	readHar(file);
});

// A server that sets a sentinel cookie on every response. The first response
// plants it, so the browser sends it back as a request `Cookie` on the
// /style.css subresource: both the Set-Cookie and Cookie sides land in the HAR.
const COOKIE_SENTINEL = "s3cr3t-live-sentinel";
async function startCookieServer() {
	const { origin, close } = await serve({
		"/style.css": (_req, res) => {
			res.writeHead(200, {
				"set-cookie": `sid=${COOKIE_SENTINEL}; Path=/`,
				"content-type": "text/css",
			});
			res.end(STYLESHEET);
		},
		"/": (_req, res) => {
			res.writeHead(200, {
				"set-cookie": `sid=${COOKIE_SENTINEL}; Path=/`,
				"content-type": "text/html",
			});
			res.end(PAGE_WITH_SUBRESOURCE);
		},
	});
	return { url: `${origin}/`, close };
}

test("flag off: the HAR holds the cookie sentinel (the test can see a leak)", opts, async () => {
	const server = await startCookieServer();
	const file = harPath();
	try {
		await render(server.url, { har: file });
	} finally {
		await server.close();
	}
	const raw = readFileSync(file, "utf8");
	assert.ok(raw.includes(COOKIE_SENTINEL), "sentinel should be present without harRedact");
	assert.match(raw, /"name":\s*"[Cc]ookie"/, "the request Cookie header was recorded");
});

test("harRedact removes cookie values from a real HAR but keeps names", opts, async () => {
	const server = await startCookieServer();
	const file = harPath();
	try {
		await render(server.url, { har: file, harRedact: true });
	} finally {
		await server.close();
	}
	const raw = readFileSync(file, "utf8");
	assert.equal(raw.includes(COOKIE_SENTINEL), false, "sentinel must not survive redaction");
	const { log } = readHar(file);
	const names = log.entries.flatMap((e) => [
		...e.request.headers.map((h) => h.name.toLowerCase()),
		...e.response.headers.map((h) => h.name.toLowerCase()),
		...e.response.cookies.map((c) => c.name),
	]);
	assert.ok(names.includes("set-cookie"), "Set-Cookie header name kept");
	assert.ok(names.includes("sid"), "cookie name kept");
});

test("harRedact: a failed navigation still leaves a valid, redacted HAR", opts, async () => {
	// Serve one request so the cookie is planted, then navigate to a dead port.
	const live = await startCookieServer();
	const dead = await startServer();
	const deadUrl = dead.url;
	await dead.close();
	const file = harPath();
	try {
		await assert.rejects(
			() => render(deadUrl, { har: file, harRedact: true, timeout: 5000, ignoreRobots: true }),
			/ERR_CONNECTION_REFUSED|net::/,
		);
	} finally {
		await live.close();
	}
	assert.ok(existsSync(file), "redacted HAR exists after the failure");
	const raw = readFileSync(file, "utf8");
	assert.equal(raw.includes(COOKIE_SENTINEL), false);
	readHar(file);
});

test("surfaces a HAR that could not be written", opts, async () => {
	// The HAR is flushed on context.close(), so an unwritable path only fails
	// during teardown — after an otherwise-successful render. That failure must
	// reject rather than be swallowed, or `--har /typo/out.har` would print the
	// page and exit 0 with no trace on disk and nothing on stderr.
	const server = await startServer();
	// A *file* standing where the HAR's parent directory would have to be:
	// unwritable in a way no amount of directory creation can fix, on every
	// platform and without depending on privileges.
	const blocker = harPath("blocker");
	writeFileSync(blocker, "not a directory");
	const file = path.join(blocker, "out.har");
	try {
		await assert.rejects(
			() => render(server.url, { har: file }),
			/ENOTDIR|EEXIST|ENOENT|EACCES|EPERM/,
		);
	} finally {
		await server.close();
	}

	assert.ok(!existsSync(file), "no HAR should have been written");
});

// --- robots.txt ---
//
// These serve robots.txt (and, where a test needs a real navigation, a page)
// from a throwaway loopback server, so nothing here touches a third-party
// site. Tests that only need the pre-navigation check run unconditionally:
// like the unknown-format test above, they throw before any browser launch.

// A Chromium path that cannot exist: render() rejects at browser resolution,
// which is *after* the robots check, so a rejection here still proves what
// the check did (or didn't) do first.
const NO_BROWSER = {
	executablePath: path.join(tmpdir(), "trawl-no-such-chrome"),
};

test("refuses a robots.txt-disallowed path before launching a browser", async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /private/\n",
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/private/page.html`, { respectRobots: true }),
			/robots\.txt disallows this path \(Disallow: \/private\/\)\. Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\./,
		);
	} finally {
		await s.close();
	}
});

// RFC 9309 §2.2.2: the rule and the path are normalised before they are
// compared, so strict mode refuses a path however the two spell their octets —
// the URL parser writes `café` as `%C3%A9` and leaves `%7E` as typed — and
// still quotes the rule exactly as robots.txt wrote it.
test("strict mode matches a rule whether the URL spells a character or its escape", async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /*~file\nDisallow: /café\nDisallow: /a%2Fb\n",
	});
	const refuse = (path, rule) =>
		assert.rejects(
			() => render(`${s.origin}${path}`, { ...NO_BROWSER, respectRobots: true }),
			new RegExp(`robots\\.txt disallows this path \\(${rule}\\)\\. Refused`),
			path,
		);
	try {
		await refuse("/a/~file", "Disallow: /\\*~file");
		await refuse("/a/%7Efile", "Disallow: /\\*~file");
		await refuse("/café", "Disallow: /café");
		// A reserved escape is not the character it names, so `/a/b` passes
		// the check; only the missing browser stops it.
		await assert.rejects(
			() => render(`${s.origin}/a/b`, { ...NO_BROWSER, respectRobots: true }),
			/Chromium binary not found/,
		);
	} finally {
		await s.close();
	}
});

// Regression: the robots budget used to be `Math.min(opts.timeout,
// ROBOTS_TIMEOUT_MS)`. Playwright's convention — which `--timeout` inherits —
// is that `0` means "no timeout", so `Math.min(0, …)` aborted the robots fetch
// on the next tick, the check failed open, and `--timeout 0` became a silent
// synonym for `--ignore-robots`. An implausibly small timeout did the same.
test("strict mode still refuses a disallowed path when timeout is 0 or tiny", async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /\n",
	});
	try {
		for (const timeout of [0, 1, 5]) {
			await assert.rejects(
				// NO_BROWSER makes the failure mode unambiguous: if the robots
				// check were skipped we would reach browser resolution and see
				// "Chromium binary not found" instead of this rejection.
				() => render(`${s.origin}/secret.html`, { ...NO_BROWSER, respectRobots: true, timeout }),
				/robots\.txt disallows this path \(Disallow: \/\)\. Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\./,
				`timeout: ${timeout} should not bypass the robots check`,
			);
		}
	} finally {
		await s.close();
	}
});

test("ignoreRobots is a no-op: robots.txt is still read, and strict mode still refuses", async () => {
	const s = await serveRobots((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("User-agent: *\nDisallow: /\n");
	});
	try {
		// Default + ignoreRobots: robots.txt is requested and the read goes on
		// (the missing browser is reached, so the check did not refuse).
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, ignoreRobots: true }),
			/Chromium binary not found/,
		);
		assert.equal(s.hits.robots, 1, "ignoreRobots no longer suppresses the request");
		// Combined with respectRobots it still means strict.
		await assert.rejects(
			() =>
				render(`${s.origin}/page`, {
					...NO_BROWSER,
					ignoreRobots: true,
					respectRobots: true,
				}),
			/robots\.txt disallows this path \(Disallow: \/\)/,
		);
		assert.equal(s.hits.page, 0);
	} finally {
		await s.close();
	}
});

test("a missing (404) robots.txt allows the page", async () => {
	const s = await serve({});
	try {
		await assert.rejects(
			() => render(`${s.origin}/anything`, NO_BROWSER),
			/Chromium binary not found/,
		);
	} finally {
		await s.close();
	}
});

// A loopback server whose robots.txt answers with `robots(req, res, pathname)`
// (the redirect target /robots-down routes there too); every other listed
// request is counted as a page request and served a tiny page.
async function serveRobots(robots) {
	const hits = { robots: 0, page: 0 };
	const s = await serve({
		"/robots.txt": (req, res) => {
			hits.robots++;
			robots(req, res, "/robots.txt");
		},
		"/robots-down": (req, res) => {
			hits.robots++;
			robots(req, res, "/robots-down");
		},
		"/page": (_req, res) => {
			hits.page++;
			res.writeHead(200, { "content-type": "text/html" });
			res.end("<!doctype html><title>Page</title><p>reached the page</p>");
		},
	});
	return { origin: s.origin, hits, close: s.close };
}

const status = (code) => (_req, res) => {
	res.writeHead(code, { "content-type": "text/plain" });
	res.end("User-agent: *\nDisallow:\n");
};

const UNREACHABLE_503 =
	/robots\.txt is unreachable: http:\/\/127\.0\.0\.1:\d+\/robots\.txt returned HTTP 503 \(server error\)\. .*no browser-profile cookies.*Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\./;

test("strict mode: a 503 robots.txt refuses the page before launching a browser", async () => {
	const s = await serveRobots(status(503));
	try {
		// NO_BROWSER: had the check passed we would see "Chromium binary not
		// found" instead.
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true }),
			UNREACHABLE_503,
		);
		assert.equal(s.hits.robots, 1);
		assert.equal(s.hits.page, 0);
	} finally {
		await s.close();
	}
});

test("strict mode: a 500 robots.txt refuses the page too", async () => {
	const s = await serveRobots(status(500));
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true }),
			/robots\.txt is unreachable: .* returned HTTP 500/,
		);
		assert.equal(s.hits.page, 0);
	} finally {
		await s.close();
	}
});

test("strict mode: a robots.txt redirect that ends in a 503 refuses the page", async () => {
	const s = await serveRobots((_req, res, pathname) => {
		if (pathname === "/robots.txt") {
			res.writeHead(302, { location: "/robots-down" });
			res.end();
			return;
		}
		status(503)(_req, res);
	});
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true }),
			/robots\.txt is unreachable: .* returned HTTP 503/,
		);
		assert.equal(s.hits.robots, 2, "the redirect should have been followed");
		assert.equal(s.hits.page, 0);
	} finally {
		await s.close();
	}
});

for (const code of [404, 410, 429]) {
	test(`a ${code} robots.txt still allows the page`, async () => {
		const s = await serveRobots(status(code));
		try {
			await assert.rejects(
				() => render(`${s.origin}/page`, NO_BROWSER),
				/Chromium binary not found/,
			);
		} finally {
			await s.close();
		}
	});
}

test("strict mode: an unreachable robots.txt host refuses with a network-error message", async () => {
	// Bind then close, so the port is (almost certainly) refusing connections.
	const s = await serveRobots(status(200));
	const { origin } = s;
	await s.close();
	await assert.rejects(
		() => render(`${origin}/page`, { ...NO_BROWSER, respectRobots: true }),
		/robots\.txt is unreachable: .*could not be fetched \(network error: .+\)\. .*Refused because strict robots mode is on \(--respect-robots, respectRobots, respect_robots\); leave it off to read the page anyway\./,
	);
});

test("by default an unreachable robots.txt does not refuse the page", async () => {
	for (const code of [500, 503]) {
		const s = await serveRobots(status(code));
		try {
			await assert.rejects(
				() => render(`${s.origin}/page`, NO_BROWSER),
				/Chromium binary not found/,
			);
			assert.equal(s.hits.robots, 1, "robots.txt is still consulted");
		} finally {
			await s.close();
		}
	}
});

test("by default a robots.txt timeout and a connection failure do not refuse the page", opts, async () => {
	// A real server per case, through navigation (#143): its robots route
	// hangs or resets the socket while the page route stays healthy. The
	// hanging server costs one ROBOTS_TIMEOUT_MS budget per mode — the
	// checker's own timer is what aborts the request, so the timeout branch
	// at src/robots.mjs is exercised for real (a stub that throws without an
	// aborted signal comes back as a network-error instead). The checker
	// tests at tests/robots.test.mjs cover the lower-level verdicts.

	// The robots route never answers; the 10s budget aborts the fetch.
	const hang = await serveRobots(() => {
		// Deliberately no response.
	});
	try {
		const { body } = await render(`${hang.origin}/page`);
		assert.match(body, /reached the page/);
		assert.equal(hang.hits.page, 1, "the advisory read navigates after the timeout");
		await assert.rejects(
			() => render(`${hang.origin}/page`, { respectRobots: true }),
			/robots\.txt is unreachable: .*timed out after \d+ms\. .*Refused because strict robots mode is on/,
		);
		assert.equal(hang.hits.page, 1, "strict mode refused before any page navigation");
	} finally {
		await hang.close();
	}

	// The robots route resets the socket; the page route answers.
	const reset = await serveRobots((_req, res) => {
		if (typeof res.socket.resetAndDestroy === "function") res.socket.resetAndDestroy();
		else res.socket.destroy();
	});
	try {
		const { body } = await render(`${reset.origin}/page`);
		assert.match(body, /reached the page/);
		assert.equal(reset.hits.page, 1, "a connection failure does not stop the advisory read");
		await assert.rejects(
			() => render(`${reset.origin}/page`, { respectRobots: true }),
			/robots\.txt is unreachable: .*could not be fetched \(network error: .+\)\. .*Refused because strict robots mode is on/,
		);
		assert.equal(reset.hits.page, 1, "strict mode refused before any page navigation");
	} finally {
		await reset.close();
	}
});

test("never fetches robots.txt for a file:// URL", async () => {
	let calls = 0;
	const spy = async () => {
		calls++;
		throw new Error("robots.txt should not be fetched for file://");
	};

	await assert.rejects(
		() => render(fixtureUrl(SPA, "spa.html"), { ...NO_BROWSER, fetch: spy }),
		/Chromium binary not found/,
	);
	assert.equal(calls, 0);

	// Same options against an http(s) URL *do* consult robots.txt — otherwise
	// the assertion above would pass for the wrong reason. The spy throws, so
	// that consultation is a network-error denial (RFC 9309 §2.3.1.4) in strict
	// mode.
	await assert.rejects(
		() => render("http://127.0.0.1:1/page", { ...NO_BROWSER, fetch: spy, respectRobots: true }),
		/robots\.txt is unreachable: .*network error/,
	);
	assert.equal(calls, 1);
});

test("identifies itself with a default trawl User-Agent on the robots.txt fetch", async () => {
	const seen = [];
	const spy = async (url, init) => {
		seen.push([url, init.headers["User-Agent"]]);
		return { ok: true, status: 200, text: async () => "" };
	};

	await assert.rejects(
		() => render("http://127.0.0.1:1/page", { ...NO_BROWSER, fetch: spy }),
		/Chromium binary not found/,
	);
	assert.deepEqual(seen[0][0], "http://127.0.0.1:1/robots.txt");
	assert.match(
		seen[0][1],
		/^trawl\/\d[\w.-]* \(\+https:\/\/github\.com\/2AMLogic\/trawl\)$/,
	);

	// An explicit userAgent still wins outright.
	await assert.rejects(
		() =>
			render("http://127.0.0.1:1/page", {
				...NO_BROWSER,
				fetch: spy,
				userAgent: "my-own-agent/9",
			}),
		/Chromium binary not found/,
	);
	assert.equal(seen[1][1], "my-own-agent/9");
});

// With pacing on, the Crawl-delay wait moves to the gate in front of the page
// navigation (after browser launch) — covered by the pacing tests below. With
// pacing off, the original in-run sleep must still happen.
test("with pacing: false, still sleeps for Crawl-delay between the robots.txt fetch and the page fetch", async () => {
	const s = await serve({ "/robots.txt": "User-agent: *\nCrawl-delay: 1\n" });
	const started = Date.now();
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, pacing: false }),
			/Chromium binary not found/,
		);
	} finally {
		await s.close();
	}
	assert.ok(
		Date.now() - started >= 900,
		`expected a ~1s crawl delay, waited ${Date.now() - started}ms`,
	);
});

test("navigates an allowed path and sends the default User-Agent", opts, async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /private/\n",
		"/ua.html": `<!doctype html><div id="root"></div>
<script>document.getElementById("root").textContent = navigator.userAgent;</script>`,
	});
	try {
		const { body, status } = await render(`${s.origin}/ua.html`);
		assert.equal(status, 200);
		assert.match(body, /^trawl\/\d/);
	} finally {
		await s.close();
	}
});

// The design rule (CLAUDE.md, #140): trawl does not gate a user-directed page
// read. This is the named regression test for it: a change that restores the
// default refusal fails here.
test("default flags fetch a page on a Disallow: / origin (robots.txt is advisory)", opts, async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /\n",
		"/private/page.html": `<!doctype html><p>secret</p>`,
	});
	try {
		const { body } = await render(`${s.origin}/private/page.html`);
		assert.match(body, /secret/);
	} finally {
		await s.close();
	}
});

test("strict mode refuses the Disallow: / origin before navigating; ignoreRobots changes nothing", opts, async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /\n",
		"/private/page.html": `<!doctype html><p>secret</p>`,
	});
	try {
		for (const extra of [{}, { ignoreRobots: true }]) {
			await assert.rejects(
				() =>
					render(`${s.origin}/private/page.html`, {
						respectRobots: true,
						...extra,
					}),
				/robots\.txt disallows this path/,
			);
		}
	} finally {
		await s.close();
	}
});

test("default flags reach the page past a 503 robots.txt; strict mode does not", opts, async () => {
	const s = await serveRobots(status(503));
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { respectRobots: true }),
			UNREACHABLE_503,
		);
		assert.equal(s.hits.page, 0);
		const { body } = await render(`${s.origin}/page`);
		assert.match(body, /reached the page/);
		assert.ok(s.hits.page >= 1);
	} finally {
		await s.close();
	}
});

// --- auth-wall detection, end-to-end (#22) ---

const LOGIN_WALL = `<!doctype html><title>Gated</title><body>Sign in</body>`;

const PASSWORD_FORM_PAGE = `<!doctype html><title>Account</title>
<body>
  <p>${"Manage your account settings below. ".repeat(10)}</p>
  <form><input type="password" name="p"></form>
</body>`;

test("render() rejects with AuthWallError for a tiny sign-in page", opts, async () => {
	await assert.rejects(
		() => render(fixtureUrl(LOGIN_WALL, "wall.html")),
		(err) => {
			assert.ok(err instanceof AuthWallError, `expected AuthWallError, got ${err}`);
			assert.match(err.message, /login wall/);
			assert.match(err.message, /"sign in"/);
			return true;
		},
	);
});

test("render() rejects with AuthWallError for a page with a password field", opts, async () => {
	await assert.rejects(
		() => render(fixtureUrl(PASSWORD_FORM_PAGE, "password.html")),
		(err) => {
			assert.ok(err instanceof AuthWallError);
			assert.match(err.message, /password field/);
			return true;
		},
	);
});

test("authCheck: false bypasses login-wall detection", opts, async () => {
	const { body } = await render(fixtureUrl(LOGIN_WALL, "wall2.html"), {
		authCheck: false,
	});
	assert.match(body, /Sign in/);
});

test("a redirect to a known login path is reported as an auth wall", opts, async () => {
	// `serve()`'s fixed-body routing can't express a redirect, so this test
	// drives its own tiny server instead.
	const server = createServer((req, res) => {
		if (req.url === "/app") {
			res.writeHead(302, { location: "/login" });
			res.end();
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<!doctype html><title>Log in</title><body>please wait…</body>`);
	});
	const { origin, close } = await listen(server);
	try {
		await assert.rejects(
			() => render(`${origin}/app`, { ignoreRobots: true }),
			(err) => {
				assert.ok(err instanceof AuthWallError);
				assert.match(err.message, /login page \(\/login\)/);
				return true;
			},
		);
	} finally {
		await close();
	}
});

// --- persistent profiles (#22) ---

function tmpProfileDir() {
	return mkdtempSync(path.join(tmpdir(), "trawl-profile-"));
}

// A page whose body reflects whether *this* request carried the cookie the
// *previous* request's response set — the simplest possible "did the browser
// remember something across two separate render() calls" probe.
function serveCookieProbe() {
	const server = createServer((req, res) => {
		if (req.headers.cookie?.includes("seen=1")) {
			res.writeHead(200, { "content-type": "text/html" });
			res.end(`<!doctype html><body>cookie: yes</body>`);
			return;
		}
		res.writeHead(200, {
			"content-type": "text/html",
			// Max-Age matters: a session cookie (no Max-Age/Expires) is correctly
			// discarded when the browser context closes, in a *real* browser too —
			// only a persistent cookie is expected to survive into the next
			// render() call.
			"set-cookie": "seen=1; Path=/; Max-Age=3600",
		});
		res.end(`<!doctype html><body>cookie: no</body>`);
	});
	return server;
}

test("--profile persists cookies across separate render() calls", opts, async () => {
	const { origin, close } = await listen(serveCookieProbe());
	const url = `${origin}/`;
	const profileDir = tmpProfileDir();
	try {
		const first = await render(url, { profileDir, ignoreRobots: true });
		assert.match(first.body, /cookie: no/);

		const second = await render(url, { profileDir, ignoreRobots: true });
		assert.match(
			second.body,
			/cookie: yes/,
			"a second render() against the same --profile dir should reuse the cookie jar",
		);
	} finally {
		await close();
	}
});

test("without --profile, cookies do not survive across render() calls", opts, async () => {
	const { origin, close } = await listen(serveCookieProbe());
	const url = `${origin}/`;
	try {
		const first = await render(url, { ignoreRobots: true });
		assert.match(first.body, /cookie: no/);

		const second = await render(url, { ignoreRobots: true });
		assert.match(
			second.body,
			/cookie: no/,
			"an ephemeral (no --profile) context must not carry state between calls",
		);
	} finally {
		await close();
	}
});

// --- softening the networkidle footgun (#22) ---

// A page that kicks off a `fetch()` whose response never arrives — the
// connection stays open indefinitely, so `networkidle` (the default
// `--wait-until`) never fires against it. This is the same shape as the
// websocket/SSE connections real SPAs (claude.ai among them) hold open.
function serveHangingStream() {
	const server = createServer((req, res) => {
		if (req.url === "/stream") {
			res.writeHead(200, { "content-type": "text/plain" });
			// Deliberately never write or end the response — the open connection
			// is the whole point of the fixture.
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(
			`<!doctype html><title>Hang</title><body><h1>Loaded</h1>` +
				`<script>fetch('/stream');</script></body>`,
		);
	});
	return server;
}

test("a networkidle timeout retries once with domcontentloaded instead of failing", opts, async () => {
	const { origin, close } = await listen(serveHangingStream());
	try {
		const result = await render(`${origin}/`, {
			ignoreRobots: true,
			timeout: 2000,
		});
		assert.match(result.body, /Loaded/);
		assert.deepEqual(result.waitUntilFallback, {
			from: "networkidle",
			to: "domcontentloaded",
		});
	} finally {
		// The open /stream connection would otherwise keep the server (and the
		// test process) alive indefinitely; close() destroys it first.
		await close();
	}
});

test("an explicit non-networkidle wait condition still fails on timeout, unretried", opts, async () => {
	// Bind then immediately release a port: connections to it are refused, so
	// `page.goto` rejects for a reason that is not "networkidle timed out" —
	// the fallback must not fire, and the original error must surface.
	const { origin, close } = await listen(createServer((_, res) => res.end()));
	await close();

	await assert.rejects(() =>
		render(`${origin}/`, {
			ignoreRobots: true,
			waitUntil: "load",
			timeout: 2000,
		}),
	);
});

// --- load-control preflight (#193) ---
//
// `waitUntil`, `timeout` and `settle` are checked at the top of render(),
// next to the format check. A bad value used to be rejected only by
// Playwright, at navigation — after the call had checked the cooldown,
// reserved a page-budget slot, fetched robots.txt and launched a browser.
// Every case uses a non-loopback origin (the budget governs those, #164)
// with an injected `fetch` and a state dir of its own, so "untouched" is a
// look at the disk rather than an inference.

const REMOTE_ORIGIN = "https://example.test";

const preflightStateDir = () =>
	mkdtempSync(path.join(tmpdir(), "trawl-preflight-state-"));

const DURATION_ERROR = (key, got) =>
	new RegExp(`${key} expects a non-negative number of milliseconds, got "${got}"`);

const BAD_LOAD_OPTIONS = [
	[
		"waitUntil",
		"bogus",
		/waitUntil expects one of: load, domcontentloaded, networkidle, commit, networkidle0, got "bogus"/,
	],
	["waitUntil", "", /waitUntil expects one of: .*got ""/],
	["waitUntil", null, /waitUntil expects one of: .*got "null"/],
	["waitUntil", 7, /waitUntil expects one of: .*got "7"/],
	// `{ ...DEFAULTS, ...options }` does not skip an explicit undefined: it
	// would clobber the default, and Playwright would quietly use its own.
	["waitUntil", undefined, /waitUntil expects one of: .*got "undefined"/],
	["timeout", -1, DURATION_ERROR("timeout", "-1")],
	["timeout", Number.NaN, DURATION_ERROR("timeout", "NaN")],
	["timeout", Number.POSITIVE_INFINITY, DURATION_ERROR("timeout", "Infinity")],
	["timeout", "5000", DURATION_ERROR("timeout", "5000")],
	["timeout", null, DURATION_ERROR("timeout", "null")],
	["timeout", undefined, DURATION_ERROR("timeout", "undefined")],
	["settle", "fast", DURATION_ERROR("settle", "fast")],
	["settle", -1, DURATION_ERROR("settle", "-1")],
	["settle", Number.NaN, DURATION_ERROR("settle", "NaN")],
	["settle", Number.POSITIVE_INFINITY, DURATION_ERROR("settle", "Infinity")],
	["settle", undefined, DURATION_ERROR("settle", "undefined")],
];

for (const [key, value, expected] of BAD_LOAD_OPTIONS) {
	test(`rejects ${key}: ${String(value)} before the cooldown, budget, robots.txt or browser`, async () => {
		const stateDir = preflightStateDir();
		const budget = createBudgetStore({ stateDir });
		let fetched = 0;
		await assert.rejects(
			() =>
				render(`${REMOTE_ORIGIN}/page`, {
					...NO_BROWSER,
					stateDir,
					[key]: value,
					fetch: async () => {
						fetched++;
						return new Response("");
					},
				}),
			expected,
		);
		assert.equal(fetched, 0, "fetched robots.txt");
		assert.equal(
			existsSync(budget.statePathFor(REMOTE_ORIGIN)),
			false,
			"a budget record was written",
		);
		assert.deepEqual(readdirSync(stateDir), []);
	});
}

test("the load-control checks run before the cooldown and budget gates, and leave a spent budget as it was", async () => {
	const stateDir = preflightStateDir();
	// A spent hour and a fresh block for the origin: either gate would refuse
	// the render, with its own error, if it ran before the option checks.
	const budget = createBudgetStore({ stateDir });
	mkdirSync(budget.dir, { recursive: true });
	const record = JSON.stringify({
		version: 1,
		attempts: Array.from({ length: 60 }, (_, i) => Date.now() - 1000 * i).sort(
			(a, b) => a - b,
		),
	});
	writeFileSync(budget.statePathFor(REMOTE_ORIGIN), record);
	await createCooldownStore({ stateDir }).recordFailure(REMOTE_ORIGIN, { status: 403 });
	let fetched = 0;
	await assert.rejects(
		() =>
			render(`${REMOTE_ORIGIN}/page`, {
				...NO_BROWSER,
				stateDir,
				waitUntil: "bogus",
				fetch: async () => {
					fetched++;
					return new Response("");
				},
			}),
		/waitUntil expects one of:/,
	);
	assert.equal(fetched, 0);
	assert.equal(readFileSync(budget.statePathFor(REMOTE_ORIGIN), "utf8"), record);
});

test("every accepted waitUntil, and timeout 0 / settle 0, get past the checks", async () => {
	// A file: URL and no Chromium: a run that passes the checks reaches
	// browser resolution — the step after every gate the checks protect —
	// and stops there, with no network at all.
	const url = fixtureUrl("<!doctype html><title>P</title><h1>Preflight</h1>", "preflight.html");
	for (const waitUntil of [...WAIT_UNTIL, "commit", "networkidle0"]) {
		await assert.rejects(
			() => render(url, { ...NO_BROWSER, waitUntil, timeout: 0, settle: 0 }),
			/Chromium binary not found/,
		);
	}
});

test("WAIT_UNTIL is the three advertised conditions", () => {
	assert.deepEqual(WAIT_UNTIL, ["load", "domcontentloaded", "networkidle"]);
});

// --- cross-run pacing (#38) ---
//
// render() gates every explicit request — robots.txt, the page navigation,
// and the networkidle-fallback navigation — behind the last request made to
// the same origin, persisted in a state dir. Each test uses its own temporary
// state dir.
//
// What the spacing assertions measure: the gate paces on the *recorded start*
// of each request (the `lastRequestAt` it writes just before initiating it),
// as #38 specifies. Server arrival is not a reliable proxy for that — the
// first fetch() in a Node process spends 100-200ms (more under load) between
// the call and the request reaching the server, so a cold request followed
// by a warm one can arrive closer together than the interval even though
// the gate spaced them correctly. Any tolerance on arrival gaps is a guess
// about that latency.
//
// So the server snapshots the state file as each request arrives. The gate
// writes `lastRequestAt` before sending, and the next request cannot record
// until the interval has passed, so the snapshot is exactly that request's
// recorded start (as long as it arrives within one interval of being sent).
// Spacing is then asserted on recorded starts with no tolerance, plus the
// causal check that each request arrived no earlier than its recorded start.

// `recordedStart`, `serve` and `assertSpaced` implement exactly that: they
// are shared with tests/cli.test.mjs through tests/helpers.mjs, which carries
// this same reasoning next to them. `serve` serves fixed bodies per path and
// logs each hit; `assertSpaced` asserts the spacing on recorded starts with
// no tolerance.

function freshStateDir() {
	return mkdtempSync(path.join(tmpdir(), "trawl-pacing-state-"));
}

// Capture what render() writes to stderr (the degraded-mode warning).
async function captureStderr(fn) {
	const original = process.stderr.write;
	let captured = "";
	process.stderr.write = (chunk, ...rest) => {
		captured += chunk;
		return original.call(process.stderr, chunk, ...rest);
	};
	try {
		return { result: await fn(), stderr: () => captured };
	} finally {
		process.stderr.write = original;
	}
}

for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 60001, "abc"]) {
	test(`rejects minIntervalMs ${String(bad)} before any request`, async () => {
		let fetched = false;
		await assert.rejects(
			() =>
				render("http://127.0.0.1:1/page", {
					...NO_BROWSER,
					minIntervalMs: bad,
					fetch: async () => {
						fetched = true;
						return new Response("");
					},
				}),
			/minIntervalMs expects/,
		);
		assert.equal(fetched, false);
	});
}

test("a non-http(s) URL never touches the pacing state dir", async () => {
	const dir = freshStateDir();
	await assert.rejects(
		() => render(fixtureUrl(SPA, "spa.html"), { ...NO_BROWSER, pacingStateDir: dir }),
		/Chromium binary not found/,
	);
	assert.deepEqual(readdirSync(dir), []);
});

test("robots.txt fetches from separate render() calls are paced on the minimum interval", async () => {
	const pacingStateDir = freshStateDir();
	const s = await serve({ "/robots.txt": "User-agent: *\nAllow: /\n" }, { stateDir: pacingStateDir });
	try {
		for (let i = 0; i < 2; i++) {
			// The fixture origin is loopback, so this doubles as the proof
			// that an explicit minIntervalMs still paces a loopback render
			// exactly as given (#164).
			await assert.rejects(
				() => render(`${s.origin}/page`, { ...NO_BROWSER, pacingStateDir, minIntervalMs: 700 }),
				/Chromium binary not found/,
			);
		}
	} finally {
		await s.close();
	}
	assert.equal(s.hits.length, 2);
	assertSpaced(s.hits, 700);
	assert.equal(readdirSync(path.join(pacingStateDir, "pacing")).length, 1);
});

test("a loopback render with no minIntervalMs waits on no default floor", async () => {
	const pacingStateDir = freshStateDir();
	const s = await serve({ "/robots.txt": "User-agent: *\nAllow: /\n" }, { stateDir: pacingStateDir });
	try {
		for (let i = 0; i < 2; i++) {
			// Omitted minIntervalMs: before #164 the second call would sit on
			// the 3000 ms default floor (plus jitter) before its robots.txt
			// request; the loopback default is 0, so both start immediately.
			await assert.rejects(
				() => render(`${s.origin}/page`, { ...NO_BROWSER, pacingStateDir }),
				/Chromium binary not found/,
			);
		}
	} finally {
		await s.close();
	}
	const robots = s.hits.filter((h) => h.path === "/robots.txt");
	assert.equal(robots.length, 2);
	const gap = robots[1].recorded - robots[0].recorded;
	assert.ok(
		gap < 2500,
		`second robots.txt request started ${gap}ms after the first; a loopback ` +
			"origin must not wait on the 3000ms default floor (#164)",
	);
	// The pacer itself stays in place for loopback origins — a Crawl-delay
	// must still gate the navigation (the tests below prove it does).
	assert.equal(readdirSync(path.join(pacingStateDir, "pacing")).length, 1);
});

test("pacing: false neither waits across calls nor writes pacing state", async () => {
	const s = await serve({ "/robots.txt": "User-agent: *\nAllow: /\n" });
	const pacingStateDir = freshStateDir();
	try {
		for (let i = 0; i < 2; i++) {
			await assert.rejects(
				() =>
					render(`${s.origin}/page`, {
						...NO_BROWSER,
						pacing: false,
						pacingStateDir,
						minIntervalMs: 5000,
					}),
				/Chromium binary not found/,
			);
		}
	} finally {
		await s.close();
	}
	assert.equal(s.hits.length, 2);
	assert.ok(s.hits[1].at - s.hits[0].at < 5000, "pacing: false still waited");
	// Pacing wrote nothing — and neither did the budget: this fixture origin
	// is loopback, which is budget-exempt by design (#164). The "no override
	// disables the budget" property is proven on a non-loopback origin in
	// tests/budget.test.mjs.
	assert.deepEqual(readdirSync(pacingStateDir), []);
});

test("Crawl-delay paces robots and page requests across two render() calls", opts, async () => {
	// The fixture origin is loopback with minIntervalMs 0 — the post-#164
	// defaults for a loopback render — so every gap below comes from
	// Crawl-delay alone, proving a loopback navigation is still gated by it.
	const pacingStateDir = freshStateDir();
	const s = await serve({
		"/robots.txt": "User-agent: *\nCrawl-delay: 0.8\n",
		"/page.html": "<!doctype html><title>P</title><h1>Paced</h1>",
	}, { stateDir: pacingStateDir });
	try {
		for (let i = 0; i < 2; i++) {
			// A zero minimum: every gap below comes from Crawl-delay alone —
			// including the second robots.txt fetch, paced on the stored delay.
			const { body } = await render(`${s.origin}/page.html`, { pacingStateDir, minIntervalMs: 0 });
			assert.match(body, /Paced/);
		}
	} finally {
		await s.close();
	}
	const explicit = s.hits.filter((h) => h.path === "/robots.txt" || h.path === "/page.html");
	assert.deepEqual(
		explicit.map((h) => h.path),
		["/robots.txt", "/page.html", "/robots.txt", "/page.html"],
	);
	assertSpaced(explicit, 800);
});

test("a matching Disallow does not stop its Crawl-delay pacing the default read", opts, async () => {
	const pacingStateDir = freshStateDir();
	const s = await serve({
		"/robots.txt": "User-agent: *\nDisallow: /\nCrawl-delay: 0.8\n",
		"/page.html": "<!doctype html><title>P</title><h1>Paced</h1>",
	}, { stateDir: pacingStateDir });
	try {
		for (let i = 0; i < 2; i++) {
			const { body } = await render(`${s.origin}/page.html`, { pacingStateDir, minIntervalMs: 0 });
			assert.match(body, /Paced/);
		}
	} finally {
		await s.close();
	}
	const explicit = s.hits.filter((h) => h.path === "/robots.txt" || h.path === "/page.html");
	assert.deepEqual(
		explicit.map((h) => h.path),
		["/robots.txt", "/page.html", "/robots.txt", "/page.html"],
	);
	assertSpaced(explicit, 800);
});

test("ignoreRobots no longer skips Crawl-delay: the default read is paced by it", opts, async () => {
	const pacingStateDir = freshStateDir();
	const s = await serve({
		"/robots.txt": "User-agent: *\nCrawl-delay: 0.8\n",
		"/page.html": "<!doctype html><title>P</title><h1>Paced</h1>",
	}, { stateDir: pacingStateDir });
	try {
		for (let i = 0; i < 2; i++) {
			await render(`${s.origin}/page.html`, { pacingStateDir, ignoreRobots: true, minIntervalMs: 0 });
		}
	} finally {
		await s.close();
	}
	const explicit = s.hits.filter((h) => h.path === "/robots.txt" || h.path === "/page.html");
	assert.equal(explicit.filter((h) => h.path === "/robots.txt").length, 2);
	assertSpaced(explicit, 800);
});

test("the networkidle-fallback navigation passes through the same gate", opts, async () => {
	const hits = [];
	const pacingStateDir = freshStateDir();
	const server = serveHangingStream();
	server.on("request", (req) => {
		if (req.url === "/") {
			hits.push({ path: "/", at: Date.now(), recorded: recordedStart(pacingStateDir) });
		}
	});
	const { origin, close } = await listen(server);
	try {
		const result = await render(`${origin}/`, {
			ignoreRobots: true,
			timeout: 1000,
			// Longer than the navigation timeout, so only the gate can explain
			// the retry waiting this long after the first navigation.
			minIntervalMs: 2500,
			pacingStateDir,
		});
		assert.ok(result.waitUntilFallback);
	} finally {
		await close();
	}
	assert.equal(hits.length, 2);
	assertSpaced(hits, 2500);
});

test("an unwritable state dir warns on stderr and still renders", opts, async () => {
	const s = await serve({
		"/robots.txt": "User-agent: *\nAllow: /\n",
		"/page.html": "<!doctype html><title>P</title><h1>Still here</h1>",
	});
	const parent = freshStateDir();
	const notADir = path.join(parent, "occupied");
	writeFileSync(notADir, "a file, not a directory");
	// Only the *pacing* state is broken: cooldowns (still enforced on
	// loopback origins) keep their usable stateDir while pacing degrades to
	// in-run here — the budget would too, but this fixture origin is
	// loopback and therefore budget-exempt (#164).
	const usableStateDir = freshStateDir();
	try {
		const { result, stderr } = await captureStderr(() =>
			render(`${s.origin}/page.html`, {
				stateDir: usableStateDir,
				pacingStateDir: notADir,
				minIntervalMs: 300,
			}),
		);
		assert.match(result.body, /Still here/);
		assert.match(stderr(), /pacing state directory .* is unusable/);
		assert.equal(stderr().match(/is unusable/g).length, 1, "warned more than once");
	} finally {
		await s.close();
	}
	// Both requests still went out, robots.txt first. With no state file there
	// is no recorded start to observe here, and server arrival gaps cannot
	// prove spacing (see the section comment); the degraded in-run wait itself
	// is asserted deterministically, on a fake clock, in tests/pacing.test.mjs
	// ("an unwritable state dir warns once and falls back to in-run pacing").
	assert.deepEqual(
		s.hits.filter((h) => h.path === "/robots.txt" || h.path === "/page.html").map((h) => h.path),
		["/robots.txt", "/page.html"],
	);
});

// --- cookies on the robots.txt request (#79) ---

const robotsCookie = (name, value, extra = {}) => ({
	name,
	value,
	domain: "127.0.0.1",
	path: "/",
	expires: -1,
	httpOnly: false,
	secure: false,
	...extra,
});

function robotsSpy() {
	const seen = [];
	const fetch = async (url, init) => {
		seen.push([url, { ...init.headers }]);
		return { ok: true, status: 200, text: async () => "User-agent: *\nDisallow:\n" };
	};
	return { seen, fetch };
}

test("the plain path sends one robots.txt request and no Cookie header", async () => {
	const { seen, fetch } = robotsSpy();
	await assert.rejects(
		() => render("http://127.0.0.1:1/page", { ...NO_BROWSER, fetch, userAgent: "trawl/x" }),
		/Chromium binary not found/,
	);
	assert.deepEqual(seen, [["http://127.0.0.1:1/robots.txt", { "User-Agent": "trawl/x" }]]);
});

test("cookies: the robots.txt request carries only the cookies that match it", async () => {
	const { seen, fetch } = robotsSpy();
	const cookies = [
		robotsCookie("ok", "1"),
		robotsCookie("other", "2", { domain: "example.com" }),
		robotsCookie("secure", "3", { secure: true }),
		robotsCookie("path", "4", { path: "/app" }),
		robotsCookie("exact", "5", { path: "/robots.txt" }),
	];
	await assert.rejects(
		() => render("http://127.0.0.1:1/app/page", { ...NO_BROWSER, fetch, cookies, userAgent: "trawl/x" }),
		/Chromium binary not found/,
	);
	assert.deepEqual(seen, [
		["http://127.0.0.1:1/robots.txt", { "User-Agent": "trawl/x", Cookie: "exact=5; ok=1" }],
	]);
});

test("cookies: when none match robots.txt, no Cookie header at all", async () => {
	const { seen, fetch } = robotsSpy();
	const cookies = [robotsCookie("other", "2", { domain: "example.com" })];
	await assert.rejects(
		() => render("http://127.0.0.1:1/page", { ...NO_BROWSER, fetch, cookies, userAgent: "trawl/x" }),
		/Chromium binary not found/,
	);
	assert.deepEqual(seen, [["http://127.0.0.1:1/robots.txt", { "User-Agent": "trawl/x" }]]);
});

test("cookies: a denial drops the 'no cookies' note only when cookies were sent", async () => {
	const s = await serveRobots(status(503));
	try {
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true, cookies: [robotsCookie("k", "v4lu3-SECRET")] }),
			(err) => {
				assert.match(err.message, /returned HTTP 503 \(server error\)/);
				assert.doesNotMatch(err.message, /browser-profile cookies/);
				assert.ok(!err.message.includes("v4lu3-SECRET") && !String(err.stack).includes("v4lu3-SECRET"));
				assert.equal(err.cause, undefined);
				return true;
			},
		);
		// Nothing matched: the request was cookie-less, and the note stays.
		await assert.rejects(
			() => render(`${s.origin}/page`, { ...NO_BROWSER, respectRobots: true, cookies: [robotsCookie("k", "v", { domain: "example.com" })] }),
			UNREACHABLE_503,
		);
	} finally {
		await s.close();
	}
});

// Node's fetch is what follows a robots.txt redirect on the --cookies path.
// It must not carry the Cookie header to a different origin: checked with
// real servers, for a different host and for a different port.
test("cookies: the Cookie header is not forwarded on a cross-origin robots.txt redirect", async () => {
	const seen = [];
	const makeServer = (name, handler) =>
		createServer((req, res) => {
			seen.push([name, req.url, req.headers.cookie ?? null]);
			handler(req, res);
		});
	const target = await listen(makeServer("target", (_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("User-agent: *\nDisallow:\n");
	}));
	const tport = new URL(target.origin).port;
	const source = await listen(makeServer("source", (req, res) => {
		const to = req.headers.host.startsWith("localhost")
			? `http://127.0.0.1:${tport}/robots.txt`
			: `http://localhost:${tport}/robots.txt`;
		res.writeHead(302, { location: to });
		res.end();
	}));
	const sport = new URL(source.origin).port;
	try {
		for (const [host, domain] of [["127.0.0.1", "127.0.0.1"], ["localhost", "localhost"]]) {
			await assert.rejects(
				() =>
					render(`http://${host}:${sport}/page`, {
						...NO_BROWSER,
						pacing: false,
						cookies: [robotsCookie("k", "v", { domain })],
					}),
				/Chromium binary not found/,
			);
		}
		assert.deepEqual(seen, [
			["source", "/robots.txt", "k=v"],
			["target", "/robots.txt", null],
			["source", "/robots.txt", "k=v"],
			["target", "/robots.txt", null],
		]);
	} finally {
		await source.close();
		await target.close();
	}
});
