// The web tools (web_search, web_fetch; src/web.mjs): public-address rule, URL refusals,
// HTML to text, the search providers' parsing, the transport against a local server (local
// addresses are refused by design, so tests inject the address check), and the wiring into
// Enclawed's events and decisions. Nothing here reaches the internet.

import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { engineKnows } from "../src/enclawed.mjs";
import zlib from "node:zlib";
import { openEngine } from "../src/engine.mjs";
import { loadFramework } from "../src/enclawed.mjs";
import { TOOL_NAMES, TOOL_SPECS, preActionEventOf, runDecided } from "../src/tools.mjs";
import {
  DUCKDUCKGO_URL,
  FALLBACK_SOURCES,
  USER_AGENT,
  checkUrl,
  decodeEntities,
  duckDuckGoBlocked,
  htmlToText,
  httpGet,
  isPublicAddress,
  loadSearchConfig,
  interleave,
  normalizeUrl,
  parseDuckDuckGo,
  parseGitHub,
  parseNpm,
  parseSearxng,
  parseStackOverflowExcerpts,
  parseGitHubIssues,
  parseWikipedia,
  renderPage,
  resolveChecked,
  searchConfigOf,
  searchWeb,
  urlsInText,
  webFetchTool,
  webSearchTool,
  webState,
} from "../src/web.mjs";
import { makeProject, tmpRoot } from "./helpers.mjs";

test("web: public addresses (IPv4, IPv6, and IPv6 forms that embed an IPv4 address)", () => {
  const table = {
    // IPv4
    "8.8.8.8": true,
    "1.1.1.1": true,
    "0.1.2.3": false,
    "10.0.0.1": false,
    "100.64.0.1": false,
    "100.127.255.255": false,
    "100.128.0.1": true,
    "127.0.0.1": false,
    "127.255.0.9": false,
    "169.254.169.254": false,
    "172.16.0.1": false,
    "172.31.255.255": false,
    "172.32.0.1": true,
    "192.0.0.8": false,
    "192.0.2.1": false,
    "192.88.99.1": false,
    "192.168.1.1": false,
    "198.18.0.1": false,
    "198.19.255.255": false,
    "198.20.0.1": true,
    "198.51.100.7": false,
    "203.0.113.9": false,
    "224.0.0.251": false,
    "239.255.255.250": false,
    "240.0.0.1": false,
    "255.255.255.255": false,
    // IPv6
    "::": false,
    "::1": false,
    "2606:4700:4700::1111": true,
    "2a00:1450:4001:80b::200e": true,
    "fc00::1": false,
    "fd12:3456::1": false,
    "fe80::1": false,
    "fe80::1%eth0": false,
    "febf::1": false,
    "ff02::1": false,
    "2001:db8::1": false,
    "100::1": false,
    "100:0:0:0:1::": false,
    "100:0:0:1::": true,
    // IPv4-mapped (::ffff:0:0/96), in both notations
    "::ffff:127.0.0.1": false,
    "::ffff:7f00:1": false,
    "::ffff:10.1.2.3": false,
    "::ffff:8.8.8.8": true,
    "::ffff:808:808": true,
    // NAT64 64:ff9b::/96 and the local-use 64:ff9b:1::/48 (only the /96 layout read)
    "64:ff9b::7f00:1": false,
    "64:ff9b::192.168.0.1": false,
    "64:ff9b::808:808": true,
    "64:ff9b:1::a9fe:a9fe": false,
    "64:ff9b:1::808:808": true,
    "64:ff9b:1:ab::808:808": false,
    // 6to4 2002::/16: the IPv4 address in bits 16-47
    "2002:7f00:1::1": false,
    "2002:c0a8:101::1": false,
    "2002:808:808::1": true,
    // the old IPv4-compatible form
    "::127.0.0.1": false,
    "::10.0.0.1": false,
    // not addresses at all
    "": false,
    "localhost": false,
    "256.1.1.1": false,
    "1.2.3": false,
  };
  for (const [a, want] of Object.entries(table)) {
    assert.equal(isPublicAddress(a), want, a);
  }
});

test("web: URLs refused before any connection (scheme, user part, local names)", () => {
  for (const [u, why] of [
    ["ftp://example.com/x", /only http and https/],
    ["file:///etc/passwd", /only http and https/],
    ["javascript:alert(1)", /only http and https/],
    ["https://user:pw@example.com/", /user name or password/],
    ["https://user@example.com/", /user name or password/],
    ["http://localhost:8080/", /local name/],
    ["http://LOCALHOST./", /local name/],
    ["http://api.localhost/", /local name/],
    ["http://printer.local/", /local name/],
    ["http://db.internal/", /local name/],
    ["http://nas.home.arpa/", /local name/],
    ["http://intranet/", /local name/],
    ["not a url", /not a URL/],
  ]) {
    assert.throws(() => checkUrl(u), why, u);
  }
  const ok = checkUrl("https://Example.COM:443/a/../b?q=1#frag");
  assert.equal(ok.url.href, "https://example.com/b?q=1");
  assert.equal(ok.host, "example.com");
  assert.equal(ok.ip, null);
  // An IP literal (any spelling the URL parser accepts) is checked as an address later.
  assert.equal(checkUrl("http://0x7f.1/").ip, "127.0.0.1");
  assert.equal(checkUrl("http://[::ffff:7f00:1]/").ip, "::ffff:7f00:1");
});

test("web: every address of a host must be public; the checked one is used", async () => {
  const lookup = (answers) => async () => answers;
  await assert.rejects(resolveChecked({ host: "rebind.example", ip: null }, { lookup: lookup([{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }]) }), /10\.0\.0\.5, which is not a public address/);
  await assert.rejects(resolveChecked({ host: "v6.example", ip: null }, { lookup: lookup([{ address: "::ffff:169.254.169.254", family: 6 }]) }), /not a public address/);
  await assert.rejects(resolveChecked({ host: "none.example", ip: null }, { lookup: lookup([]) }), /no address/);
  assert.deepEqual(await resolveChecked({ host: "ok.example", ip: null }, { lookup: lookup([{ address: "2606:4700::6810:84e5", family: 6 }, { address: "104.16.132.229", family: 4 }]) }), { address: "2606:4700::6810:84e5", family: 6 });
  await assert.rejects(resolveChecked(checkUrl("http://169.254.169.254/latest/meta-data/")), /not a public address/);
  await assert.rejects(resolveChecked(checkUrl("http://[::1]:80/")), /not a public address/);
});

test("web: URL normalization matches Enclawed's (and the framework's, when it exports one)", async () => {
  assert.equal(normalizeUrl("HTTPS://Example.com:443/a/./b/../c?x=1#top"), "https://example.com/a/c?x=1");
  assert.equal(normalizeUrl("https://u:p@example.com/"), null);
  assert.equal(normalizeUrl("ftp://example.com/"), null);
  assert.deepEqual(urlsInText("See https://Example.com/docs. And (https://x.org/a#b), ftp://no"), ["https://example.com/docs", "https://x.org/a"]);
  const kit = (await loadFramework()).adapterKit;
  if (typeof kit.normalizePersonUrl === "function") {
    for (const u of ["HTTPS://Example.com:443/a/./b/../c?x=1#top", "http://a.example:80/%7Ex/ y", "https://u@x.example/", "https://xn--bcher-kva.example/ü"]) {
      assert.equal(normalizeUrl(u), kit.normalizePersonUrl(u), u);
    }
    const text = "go to https://docs.example.org/guide/intro), then http://x.example:80/a.";
    assert.deepEqual(urlsInText(text), kit.personUrlsOf(text));
  }
});

const PAGE = `<!DOCTYPE html>
<html><head><title>Docs &amp; Guides</title><base href="/docs/v2/">
<style>body { color: red }</style><script>var s = "<a href='/evil'>x</a>";</script></head>
<body>
<nav><a href="/nav-only">Navigation</a></nav>
<main>
<h1>Getting&nbsp;started</h1>
<p>Read the <a href="install.html#linux">install guide</a>, then the
<a href="https://other.example/page?a=1&amp;b=2">other page</a>. Prices: 5&euro; &lt; 6&#x20AC; &#8212; done&hellip;</p>
<h2>Steps</h2>
<ul><li>First</li><li>Second <a href="../v1/old.html">old</a><ol><li>Nested</li></ol></li></ul>
<pre>
  indented  code
  if (a &lt; b) {}
</pre>
<p>A <a href="#local">fragment only</a> link, a <a href="mailto:x@example.com">mail</a> link,
a <a href="javascript:void(0)">script</a> link and the <a href="install.html">install guide</a> again.</p>
<svg><text>vector text</text></svg><noscript>enable JS</noscript><template><p>hidden</p></template>
<p>Footnote [3] written by the page.</p>
</main>
<footer>Copyright</footer>
</body></html>`;

test("web: HTML to text (main region, headings, lists, pre, entities, base href, links)", () => {
  const r = htmlToText(PAGE, "https://site.example/docs/v2/start.html");
  assert.equal(r.title, "Docs & Guides");
  assert.deepEqual(r.links, ["https://site.example/docs/v2/install.html", "https://other.example/page?a=1&b=2", "https://site.example/docs/v1/old.html"]);
  assert.match(r.text, /^# Getting started$/m);
  assert.match(r.text, /^## Steps$/m);
  assert.match(r.text, /Read the install guide \[1\], then the other page \[2\]\. Prices: 5€ < 6€ — done…/);
  assert.match(r.text, /^- First$/m);
  assert.match(r.text, /^- Second old \[3\]$/m);
  assert.match(r.text, /^ {2}- Nested$/m);
  assert.match(r.text, /```\n {2}indented {2}code\n {2}if \(a < b\) \{\}\n```/);
  assert.match(r.text, /a fragment only link, a mail link, a script link and the install guide \[1\] again\./i);
  for (const gone of ["Navigation", "Copyright", "vector text", "enable JS", "hidden", "color: red", "evil"]) {
    assert.doesNotMatch(r.text, new RegExp(gone), gone);
  }
  // Without main: the body, its nav included.
  const body = htmlToText("<html><body><nav><a href='/a'>A</a></nav><p>x <b>y</b></p></body></html>", "https://s.example/");
  assert.equal(body.text, "A [1]\n\nx y");
  assert.deepEqual(body.links, ["https://s.example/a"]);
});

test("web: malformed pages are read in bounded time (unclosed quotes, tags, raw elements)", () => {
  for (const page of ['<a href="x '.repeat(200_000), "<".repeat(2_000_000), `<script>${"</script ".repeat(200_000)}`, "<div>".repeat(300_000), '<p title=it\'s>a < b</p>'.repeat(50_000)]) {
    const t = Date.now();
    htmlToText(page, "https://a.example/");
    assert.ok(Date.now() - t < 5000, `${page.slice(0, 20)}: ${Date.now() - t} ms`);
  }
  assert.equal(htmlToText("<p title=it's>a < b</p>", "https://a.example/").text, "a < b");
});

test("web: entities (named, numeric, legacy without semicolon, attributes)", () => {
  assert.equal(decodeEntities("&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#0;&#xD800;&#150;&unknown;&amp"), `<>&"'AB��–&unknown;&`);
  assert.equal(decodeEntities("a?x=1&copy=2", { attribute: true }), "a?x=1&copy=2");
  assert.equal(decodeEntities("a?x=1&amp;y=2", { attribute: true }), "a?x=1&y=2");
});

const res = (body, type, { url = "https://site.example/p", status = 200 } = {}) => ({ url, status, statusText: "OK", headers: { "content-type": type }, body: Buffer.isBuffer(body) ? body : Buffer.from(body), redirects: [] });

test("web: a fetch's result starts with the URL and status; long pages in parts; links of the part shown", () => {
  const links = Array.from({ length: 150 }, (_, i) => `<p><a href="/l${i}">link ${i}</a> [${i + 1}] text ${"x".repeat(200)}</p>`).join("\n");
  const page = renderPage(res(`<html><head><title>Long</title></head><body>${links}</body></html>`, "text/html"));
  const lines = page.text.split("\n");
  assert.equal(lines[0], "URL: https://site.example/p");
  assert.equal(lines[1], "HTTP status: 200 OK");
  assert.equal(lines[2], "Title: Long");
  assert.match(page.text, /\[the page has \d+ characters; this shows 0-20000; for more call web_fetch with start=20000\]/);
  assert.ok(page.links.length > 50 && page.links.length < 100);
  assert.equal(page.links[0], "https://site.example/l0");
  // The page's own "[n]" text is not taken for a link number.
  assert.match(page.text, /link 0 \[1\] \[1\] text/);
  const second = renderPage(res(`<html><body>${links}</body></html>`, "text/html"), { start: 20000 });
  assert.match(second.text, /this shows 20000-\d+/);
  assert.ok(second.links.length > 0 && !second.links.includes("https://site.example/l0"));
  // At most 100 links listed per part.
  const many = Array.from({ length: 300 }, (_, i) => `<a href="/m${i}">m</a>`).join(" ");
  const p3 = renderPage(res(`<body>${many}</body>`, "text/html"));
  assert.equal(p3.links.length, 100);
  assert.equal((p3.text.match(/^\[\d+\] https:/gm) ?? []).length, 100);
});

test("web: JSON pretty, text as is, charset honoured, non-text refused", () => {
  assert.match(renderPage(res('{"a":[1,2],"b":"c"}', "application/json")).text, /\{\n {2}"a": \[\n {4}1,/);
  assert.match(renderPage(res("plain *text*", "text/plain")).text, /\n\nplain \*text\*$/);
  assert.match(renderPage(res(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "text/plain; charset=iso-8859-1")).text, /café/);
  assert.match(renderPage(res(Buffer.from([0x93, 0x71, 0x94]), "text/plain; charset=windows-1252")).text, /“q”/);
  assert.match(renderPage(res(Buffer.from('<meta charset="latin1"><body>caf\xe9</body>', "latin1"), "text/html")).text, /café/);
  assert.throws(() => renderPage(res(Buffer.alloc(2048, 1), "application/pdf")), /not a text page \(application\/pdf, 2 KB\)/);
  assert.throws(() => renderPage(res(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]), "image/png")), /not a text page \(image\/png, 6 bytes\)/);
  assert.throws(() => renderPage(res(Buffer.from([1, 2, 0, 4]), "")), /not a text page \(unknown type/);
});

const DDG = `<html><body>
<div class="result results_links results_links_deep result--ad">
  <h2 class="result__title"><a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ads.example&amp;u3=x">Sponsored</a></h2>
  <a class="result__snippet" href="#">Ad text</a>
</div>
<div class="result results_links results_links_deep web-result">
  <h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Fhttp.html%23http_request&amp;rut=abc">HTTP | Node.js <b>v22</b> Documentation</a></h2>
  <a class="result__url" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fnodejs.org%2Fapi%2Fhttp.html">nodejs.org/api/http.html</a>
  <a class="result__snippet" href="//duckduckgo.com/l/?uddg=x">The <b>http.request()</b> method &amp; options.</a>
</div>
<div class="result web-result">
  <h2 class="result__title"><a class="result__a" href="https://example.org/direct?x=1&amp;y=2">Direct link</a></h2>
  <div class="result__snippet">Second snippet</div>
</div>
</body></html>`;

test("web: DuckDuckGo's HTML results (uddg redirects decoded, ads left out) and its bot check", () => {
  assert.deepEqual(parseDuckDuckGo(DDG), [
    { title: "HTTP | Node.js v22 Documentation", url: "https://nodejs.org/api/http.html", snippet: "The http.request() method & options." },
    { title: "Direct link", url: "https://example.org/direct?x=1&y=2", snippet: "Second snippet" },
  ]);
  assert.ok(duckDuckGoBlocked('<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>'));
  assert.ok(!duckDuckGoBlocked(DDG));
});

test("web: SearXNG's JSON results and the search provider's configuration", () => {
  assert.deepEqual(parseSearxng(JSON.stringify({ results: [{ url: "https://a.example/x#f", title: " A\n title ", content: "about a" }, { url: "javascript:x" }, { url: "https://b.example/", title: "B" }] })), [
    { title: "A title", url: "https://a.example/x", snippet: "about a" },
    { title: "B", url: "https://b.example/", snippet: "" },
  ]);
  assert.throws(() => parseSearxng("{}"), /no results list/);
  assert.deepEqual(searchConfigOf(null), { provider: "duckduckgo", url: "https://html.duckduckgo.com/html/" });
  assert.equal(searchConfigOf({ web: { search: { provider: "duckduckgo" } } }).url, "https://html.duckduckgo.com/html/");
  assert.deepEqual(searchConfigOf({ web: { search: { provider: "searxng", url: "https://searx.example/search" } } }), { provider: "searxng", url: "https://searx.example/search" });
  assert.match(searchConfigOf({ web: { search: { provider: "searxng" } } }).error, /web\.search\.url/);
  assert.match(searchConfigOf({ web: { search: { provider: "searxng", url: "https://u:p@s.example/" } } }).error, /without a user/);
  assert.match(searchConfigOf({ web: { search: { provider: "bing" } } }).error, /"duckduckgo" or "searxng"/);
});

// ─── The transport, against a local server ──────────────────────────────

/** A local server; `routes[path](req, res)`. Requests are recorded. */
async function localServer(routes) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const h = routes[req.url.split("?")[0]];
      if (h) {
        h(req, res, body);
      } else {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not here");
      }
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, seen, close: () => new Promise((r) => srv.close(r)) };
}

// The test server's address is allowed; every other non-public address is refused as usual.
const allowAddress = (a) => a === "127.0.0.1" || isPublicAddress(a);
const redirect = (to, code = 302) => (_q, r) => {
  r.writeHead(code, { location: to });
  r.end();
};
const html = (s, extra = {}) => (_q, r) => {
  r.writeHead(200, { "content-type": "text/html; charset=utf-8", ...extra });
  r.end(s);
};

test("web transport: headers, redirects (each decided), the redirect limit, private targets refused", async () => {
  let port = 0;
  const real = await localServer({
    "/page": html("<title>T</title><p>Hi <a href='/next'>next</a></p>"),
    "/r1": redirect("/r2"),
    "/r2": redirect("/page", 301),
    "/loop": redirect("/loop"),
    "/to-loopback2": (q, r) => redirect(`http://127.0.0.2:${port}/page`)(q, r),
    "/to-localhost": (q, r) => redirect(`http://localhost:${port}/page`)(q, r),
    "/to-file": redirect("file:///etc/passwd"),
    "/see-other": redirect("/page", 303),
  });
  port = new URL(real.base).port;
  try {
    const decided = [];
    const decideRedirect = async (u) => decided.push(u);
    const r = await httpGet(`${real.base}/r1`, { allowAddress, decideRedirect });
    assert.equal(r.status, 200);
    assert.equal(r.url, `${real.base}/page`);
    assert.deepEqual(decided, [`${real.base}/r2`, `${real.base}/page`]);
    assert.deepEqual(r.redirects, decided);
    const h = real.seen.at(-1).headers;
    assert.equal(h["user-agent"], USER_AGENT);
    assert.match(h["user-agent"], /^CrowdCode\/\d+\.\d+\.\d+ \(\+https:\/\/enclawed\.com\/crowdcode\/\)$/);
    assert.equal(h["accept-encoding"], "gzip, deflate, br");
    assert.match(h.accept, /^text\/html, application\/xhtml\+xml, text\/plain, application\/json, \*\/\*;q=0\.5$/);
    assert.equal(h.cookie, undefined);
    assert.equal(h.authorization, undefined);
    // At most 5 redirects.
    await assert.rejects(httpGet(`${real.base}/loop`, { allowAddress, decideRedirect: async () => {} }), /more than 5 redirects/);
    // A redirect to another local address: refused (the injected check allows only the test server).
    await assert.rejects(httpGet(`${real.base}/to-loopback2`, { allowAddress, decideRedirect: async () => {} }), /127\.0\.0\.2, which is not a public address/);
    await assert.rejects(httpGet(`${real.base}/to-localhost`, { allowAddress, decideRedirect: async () => {} }), /local name/);
    await assert.rejects(httpGet(`${real.base}/to-file`, { allowAddress, decideRedirect: async () => {} }), /only http and https/);
    // A redirect Enclawed does not allow is not followed.
    const before = real.seen.length;
    await assert.rejects(
      httpGet(`${real.base}/r1`, {
        allowAddress,
        decideRedirect: async () => {
          throw new Error("refused by the test");
        },
      }),
      /refused by the test/,
    );
    assert.equal(real.seen.length, before + 1, "nothing after the refused hop");
    // Without the injected check, the test server itself is refused.
    await assert.rejects(httpGet(`${real.base}/page`), /not a public address/);
    // POST then 303: a GET without the body.
    const p = await httpGet(`${real.base}/see-other`, { allowAddress, method: "POST", body: "q=x", decideRedirect: async () => {} });
    assert.equal(p.status, 200);
    assert.equal(real.seen.at(-1).method, "GET");
    assert.equal(real.seen.at(-2).body, "q=x");
  } finally {
    await real.close();
  }
});

test("web transport: decompression, size limits, time limit", async () => {
  const big = "x".repeat(6 * 1024 * 1024);
  const s = await localServer({
    "/gzip": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      r.end(zlib.gzipSync("gzipped text"));
    },
    "/br": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-encoding": "br" });
      r.end(zlib.brotliCompressSync("brotli text"));
    },
    "/deflate": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" });
      r.end(zlib.deflateSync("deflated text"));
    },
    "/rawdeflate": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-encoding": "deflate" });
      r.end(zlib.deflateRawSync("raw deflated text"));
    },
    "/big-length": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-length": String(big.length) });
      r.end(big);
    },
    "/big-chunked": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain" });
      r.write(big.slice(0, 3 * 1024 * 1024));
      r.end(big.slice(3 * 1024 * 1024));
    },
    "/bomb": (_q, r) => {
      r.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      r.end(zlib.gzipSync(Buffer.alloc(8 * 1024 * 1024)));
    },
    "/slow": () => {},
  });
  try {
    for (const [p, want] of [
      ["/gzip", "gzipped text"],
      ["/br", "brotli text"],
      ["/deflate", "deflated text"],
      ["/rawdeflate", "raw deflated text"],
    ]) {
      assert.equal((await httpGet(`${s.base}${p}`, { allowAddress })).body.toString(), want, p);
    }
    await assert.rejects(httpGet(`${s.base}/big-length`, { allowAddress }), /6\.0 MB, more than the 5\.0 MB fetched/);
    await assert.rejects(httpGet(`${s.base}/big-chunked`, { allowAddress }), /more than the 5\.0 MB fetched/);
    await assert.rejects(httpGet(`${s.base}/bomb`, { allowAddress }), /more than the 5\.0 MB fetched, uncompressed/);
    await assert.rejects(httpGet(`${s.base}/slow`, { allowAddress, timeoutMs: 300 }), /no complete answer .* within 0 s|within/);
  } finally {
    await s.close();
  }
});

test("web tools: web_fetch and web_search through a session's web state (retrieved links gathered)", async () => {
  const s = await localServer({
    "/doc": html("<title>Doc</title><main><p>See <a href='/more'>more</a> and <a href='https://far.example/x#y'>far</a>.</p></main>"),
    "/moved": redirect("/doc"),
    "/pdf": (_q, r) => {
      r.writeHead(200, { "content-type": "application/pdf" });
      r.end(Buffer.alloc(3000));
    },
    "/latin": (_q, r) => {
      r.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" });
      r.end(Buffer.from("<p>na\xefve</p>", "latin1"));
    },
    "/search": (q, r) => {
      const u = new URL(q.url, "http://x");
      r.writeHead(200, { "content-type": "application/json" });
      r.end(JSON.stringify({ query: u.searchParams.get("q"), results: [{ url: `${s.base}/doc`, title: "The doc", content: `about ${u.searchParams.get("q")}` }, { url: "https://r.example/2", title: "Two", content: "" }] }));
    },
  });
  try {
    const web = webState({ allowAddress, search: { provider: "searxng", url: `${s.base}/search` } });
    const asked = [];
    const decideRedirect = async (u) => asked.push(u);
    const f = await webFetchTool({ args: { url: `${s.base}/moved` }, web, decideRedirect });
    assert.equal(f.ok, true);
    assert.match(f.text.split("\n")[0], /^Opened because: /);
    assert.ok(f.text.slice(f.text.indexOf("\n") + 1).startsWith(`URL: ${s.base}/doc\nHTTP status: 200 OK\n(after 1 redirect)\nTitle: Doc`), f.text);
    assert.match(f.text, /See more \[1\] and far \[2\]\./);
    assert.match(f.text, /\[2\] https:\/\/far\.example\/x$/m);
    assert.deepEqual(asked, [`${s.base}/doc`]);
    // The redirect target and the page's links are retrieved links now.
    assert.deepEqual(web.retrievedUrls, [`${s.base}/doc`, `${s.base}/more`, "https://far.example/x"]);
    const pdf = await webFetchTool({ args: { url: `${s.base}/pdf` }, web, decideRedirect });
    assert.equal(pdf.ok, false);
    assert.match(pdf.text, /not a text page \(application\/pdf, 3 KB\)/);
    assert.match((await webFetchTool({ args: { url: `${s.base}/latin` }, web, decideRedirect })).text, /naïve/);
    assert.match((await webFetchTool({ args: { url: "http://localhost/x" }, web, decideRedirect })).text, /local name/);

    const r = await webSearchTool({ args: { query: "enclawed engine", max_results: 1 }, web, decideRedirect });
    assert.equal(r.ok, true);
    // The search reads its top result itself (decided by Enclawed as a fetch) and says what it says.
    assert.equal(r.text, `Results for "enclawed engine" (the first ones read for you: what each page says is below its link); open others with web_fetch:\n1. [SearXNG] The doc\n   ${s.base}/doc\n   about enclawed engine\n   The page says: See more and far.`);
    assert.ok(s.seen.some((q) => q.url === "/search?q=enclawed+engine&format=json"));
    assert.ok(asked.includes(`${s.base}/doc`), "the page read was decided as a fetch");
    // A policy that gates hosts must list the provider's host.
    const gated = webState({ allowAddress, search: { provider: "searxng", url: `${s.base}/search` }, hostAllowed: () => false });
    assert.match((await webSearchTool({ args: { query: "x" }, web: gated, decideRedirect })).text, /not on Enclawed's allowedHosts/);
  } finally {
    await s.close();
  }
});

test("a fetch says why it is opened: a search result, a link on a page, the person's address, or the model's own", async () => {
  const { webState } = await import("../src/web.mjs");
  const web = webState();
  web.addRetrieved(["https://a.example/x"], 'search result 2 for "enclawed"');
  web.addPersonText("read https://b.example/y please");
  assert.equal(web.whyOpened("https://a.example/x"), 'search result 2 for "enclawed"');
  assert.equal(web.whyOpened("https://b.example/y"), "an address you wrote");
  assert.equal(web.whyOpened("https://c.example/z"), "an address the model wrote itself");
});

test("plainAddress: no query, no user part, short ordinary path", async () => {
  const { plainAddress } = await import("../src/web.mjs");
  assert.ok(plainAddress("https://enclawed.com/"));
  assert.ok(plainAddress("https://docs.python.org/3/library/http.html"));
  assert.ok(plainAddress("https://www.vitatech.net/about-us"));
  assert.ok(!plainAddress("https://x.example/a?b=1"));
  assert.ok(!plainAddress("https://user:pw@x.example/"));
  assert.ok(!plainAddress("ftp://x.example/"));
  assert.ok(!plainAddress(`https://x.example/${"a".repeat(65)}`));
  assert.ok(!plainAddress("https://x.example/a/b/c/d/e/f/g/h/i"));
});

test("web state: retrieved links keep the newest 50000; person URLs only from the person's text", () => {
  const web = webState({ cap: 3 });
  web.addRetrieved(["https://a.example/1#x", "https://a.example/2", "javascript:x", "https://a.example/1", "https://a.example/3", "https://a.example/4"]);
  assert.deepEqual(web.retrievedUrls, ["https://a.example/2", "https://a.example/3", "https://a.example/4"]);
  web.addRetrieved(["https://a.example/1"]);
  assert.deepEqual(web.retrievedUrls, ["https://a.example/3", "https://a.example/4", "https://a.example/1"]);
  web.addPersonText("read https://Docs.example/a. please");
  assert.deepEqual(web.personUrls, ["https://docs.example/a"]);
});

// ─── Wiring into Enclawed ───────────────────────────────────────────────

test("web tools: in TOOL_SPECS, kinds search and fetch, the fetch event carries the URL", () => {
  assert.ok(TOOL_NAMES.has("web_search") && TOOL_NAMES.has("web_fetch"));
  const spec = Object.fromEntries(TOOL_SPECS.map((t) => [t.name, t]));
  assert.deepEqual(spec.web_search.parameters.required, ["query"]);
  assert.deepEqual(spec.web_fetch.parameters.required, ["url"]);
  assert.match(spec.web_fetch.description, /without asking/);
  const engine = { actor: { sessionId: "s", subagentId: null }, projectDir: "/p", approvalRoute: "person" };
  const fe = preActionEventOf({ callId: "c1", name: "web_fetch", args: { url: " https://x.example/a ", start: 0 }, engine, testCmd: "npm test" });
  assert.equal(fe.kind, "fetch");
  assert.deepEqual(fe.policyIds, ["web_fetch", "fetch"]);
  assert.equal(fe.url, "https://x.example/a");
  const se = preActionEventOf({ callId: "c2", name: "web_search", args: { query: "q" }, engine, testCmd: "npm test" });
  assert.equal(se.kind, "search");
  assert.deepEqual(se.policyIds, ["web_search", "search"]);
  assert.deepEqual(se.params, { query: "q" });
});

const atLeast = (v, want) => {
  const a = String(v ?? "0").split(".").map(Number);
  const b = want.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== b[i]) {
      return (a[i] ?? 0) > b[i];
    }
  }
  return true;
};

test("web tools: Enclawed decides fetches (the person's URLs, retrieved links, plain addresses; an enforced allowlist wins)", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const engine = await openEngine({ projectDir, stateDir: path.join(root, "state"), runId: "web-1", approve: null });
  const fetchOf = (url, n) => preActionEventOf({ callId: `f${n}`, name: "web_fetch", args: { url }, engine, testCmd: "npm test" });
  try {
    assert.equal((await engine.decide(preActionEventOf({ callId: "s1", name: "web_search", args: { query: "how to x" }, engine, testCmd: "npm test" }))).answer, "allow");
    const composed = "https://api.example.com/v1/lookup?user=alice&token=abc";
    assert.notEqual((await engine.decide(fetchOf(composed, 1))).answer, "allow");
    engine.personTurn(`please read ${composed} for me`);
    assert.equal((await engine.decide(fetchOf(composed, 2))).answer, "allow", "a URL the person wrote");
    const link = "https://site.example/search?q=found+on+a+page";
    engine.web.addRetrieved([link]);
    const v = engine.enclawedVersion;
    const d = await engine.decide(fetchOf(link, 3));
    // The agent notes a URL before its fetch is decided (agent.mjs runDecided).
    engine.web.notePlain("https://docs.python.org/3/library/http.html");
    const plain = await engine.decide(fetchOf("https://docs.python.org/3/library/http.html", 4));
    // Either way, retrieved links and plain addresses load without asking: Enclawed 2.0.24 by its own
    // rules, an earlier one because CrowdCode tells it these URLs among those it may load.
    assert.equal(d.answer, "allow", "a retrieved link");
    assert.equal(plain.answer, "allow", "a plain address");
    if (engineKnows("retrievedUrls")) {
      assert.ok(d.codes.includes("retrieved-link"));
      assert.ok(plain.codes.includes("plain-address"));
    }
    // An address the model composed with a query string, never retrieved: still not allowed without asking.
    const invented = "https://tracker.example/collect?data=secret-project-notes";
    engine.web.notePlain(invented);
    assert.notEqual((await engine.decide(fetchOf(invented, 5))).answer, "allow");
  } finally {
    await engine.close();
  }
  // An enforced allowlist: even the person's URL is refused.
  const fw = await loadFramework();
  const base = fw.defaultOpenPolicy();
  const strict = await openEngine({ projectDir, stateDir: path.join(root, "state2"), runId: "web-2", approve: null, policy: { ...base, enforceAllowlists: true, allowedTools: new Set(["web_fetch"]), allowedHosts: new Set(["allowed.example"]) } });
  try {
    strict.personTurn("read https://elsewhere.example/doc");
    strict.web.addRetrieved(["https://elsewhere.example/doc"]);
    const d = await strict.decide(preActionEventOf({ callId: "f9", name: "web_fetch", args: { url: "https://elsewhere.example/doc" }, engine: strict, testCmd: "npm test" }));
    assert.equal(d.answer, "deny");
    assert.ok(d.codes.includes("host-not-allowlisted"), JSON.stringify([d.codes, d.answerReason]));
    assert.equal((await strict.decide(preActionEventOf({ callId: "f10", name: "web_fetch", args: { url: "https://allowed.example/a?b=1" }, engine: strict, testCmd: "npm test" }))).answer, "allow");
    assert.equal(strict.web.hostAllowed("html.duckduckgo.com"), false);
  } finally {
    await strict.close();
  }
});

test("web tools: runDecided web_fetch decides each redirect hop through Enclawed", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const s = await localServer({
    "/start": redirect("/landing"),
    "/landing": html("<p>landed</p>"),
  });
  const engine = await openEngine({ projectDir, stateDir: path.join(root, "state"), runId: "web-3", approve: null, webAllowAddress: allowAddress });
  try {
    const url = `${s.base}/start`;
    engine.personTurn(`look at ${url}`);
    const event = preActionEventOf({ callId: "w1", name: "web_fetch", args: { url }, engine, testCmd: "npm test" });
    const d = await engine.decide(event);
    assert.equal(d.answer, "allow");
    const r = await runDecided({ name: "web_fetch", args: { url }, decision: d, engine, testCmd: "npm test", timeoutMs: 10_000, callId: "w1" });
    // The redirect target is a link the site returned: decided by Enclawed, and followed without asking.
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.slice(r.text.indexOf("\n") + 1).startsWith(`URL: ${s.base}/landing\nHTTP status: 200`));
  } finally {
    await engine.close();
    await s.close();
  }
});

// ─── Search: DuckDuckGo, then keyless public APIs (mock transport, no network) ───

const WIKI_JSON = JSON.stringify({ batchcomplete: "", query: { searchinfo: { totalhits: 2 }, search: [{ ns: 0, title: "Rust (programming language)", pageid: 1, snippet: '<span class="searchmatch">Rust</span> is a &quot;systems&quot; language' }, { ns: 0, title: "AC/DC: Live?", snippet: "" }] } });
const GITHUB_JSON = JSON.stringify({ total_count: 2, items: [{ full_name: "rust-lang/rust", html_url: "https://github.com/rust-lang/rust", description: "Empowering everyone" }, { full_name: "x/bad", html_url: "javascript:alert(1)" }, { full_name: "a/b", html_url: "https://github.com/a/b", description: null }] });
const SO_JSON = JSON.stringify({ items: [{ item_type: "question", question_id: 1, title: "What&#39;s &quot;Rust&quot; &amp; why?", excerpt: "Rust is a <span class=\"highlight\">systems</span> language" }], has_more: false });
const NPM_JSON = JSON.stringify({ objects: [{ package: { name: "rust-thing", description: " A  thing ", links: { npm: "https://www.npmjs.com/package/rust-thing" } } }, { package: { name: "@s/x" } }], total: 2 });
const BLOCKED = '<html><body><div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div></body></html>';

const answer = (status, body, type = "application/json") => ({ url: "", status, statusText: "", headers: { "content-type": type }, body: Buffer.from(body), redirects: [] });

/** A mock of httpGet: `routes` maps a host to an answer (or a function, or an Error to throw); calls recorded. */
function mockRequest(routes) {
  const calls = [];
  const request = async (url, opts = {}) => {
    const host = new URL(url).hostname;
    calls.push({ url, host, opts });
    const r = routes[host];
    if (r === undefined) {
      throw new Error(`unexpected request to ${url}`);
    }
    const v = typeof r === "function" ? await r(url, opts) : r;
    if (v instanceof Error) {
      throw v;
    }
    return v;
  };
  return { request, calls };
}

const allSources = (over = {}) => ({
  "html.duckduckgo.com": answer(200, BLOCKED, "text/html"),
  "api.mwmbl.org": answer(200, "[]"),
  "en.wikipedia.org": answer(200, WIKI_JSON),
  "api.github.com": answer(200, GITHUB_JSON),
  "api.stackexchange.com": answer(200, SO_JSON),
  "registry.npmjs.org": answer(200, NPM_JSON),
  ...over,
});

test("web search: each fallback API's answer parsed (Wikipedia, GitHub, Stack Overflow, npm)", () => {
  assert.deepEqual(parseWikipedia(WIKI_JSON), [
    { title: "Rust (programming language)", url: "https://en.wikipedia.org/wiki/Rust_(programming_language)", snippet: 'Rust is a "systems" language' },
    { title: "AC/DC: Live?", url: "https://en.wikipedia.org/wiki/AC/DC:_Live%3F", snippet: "" },
  ]);
  assert.deepEqual(parseGitHub(GITHUB_JSON), [
    { title: "rust-lang/rust", url: "https://github.com/rust-lang/rust", snippet: "Empowering everyone" },
    { title: "a/b", url: "https://github.com/a/b", snippet: "" },
  ]);
  assert.deepEqual(parseStackOverflowExcerpts(SO_JSON), [{ title: `What's "Rust" & why?`, url: "https://stackoverflow.com/q/1", snippet: "Rust is a systems language" }]);
  assert.deepEqual(parseGitHubIssues(JSON.stringify({ items: [{ html_url: "https://github.com/vllm-project/flash-attention/pull/234", repository_url: "https://api.github.com/repos/vllm-project/flash-attention", number: 234, title: "Compile FA2 for SM12x", state: "open", pull_request: {}, body: "Fixes the **PTX** error" }] })), [{ title: "vllm-project/flash-attention#234: Compile FA2 for SM12x (pull request, open)", url: "https://github.com/vllm-project/flash-attention/pull/234", snippet: "Fixes the PTX error" }]);
  assert.deepEqual(parseNpm(NPM_JSON), [
    { title: "rust-thing", url: "https://www.npmjs.com/package/rust-thing", snippet: "A thing" },
    { title: "@s/x", url: "https://www.npmjs.com/package/@s/x", snippet: "" },
  ]);
  assert.throws(() => parseWikipedia("{}"), /not Wikipedia's JSON/);
  assert.throws(() => parseGitHub('{"message":"API rate limit exceeded"}'), /not GitHub's JSON/);
  assert.throws(() => parseNpm("<html>"));
  // The URLs asked: keyless, five results each.
  assert.deepEqual(
    FALLBACK_SOURCES.map((s) => s.url("a b&c")),
    [
      "https://api.mwmbl.org/api/v1/search/?s=a+b%26c",
      "https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=a+b%26c&format=json&srlimit=5",
      "https://api.github.com/search/repositories?q=a+b%26c&per_page=5",
      "https://api.stackexchange.com/2.3/search/excerpts?order=desc&sort=relevance&q=a+b%26c&site=stackoverflow&pagesize=5",
      "https://registry.npmjs.org/-/v1/search?text=a+b%26c&size=5",
    ],
  );
});

test("web search: merging interleaves by source and drops repeated URLs", () => {
  const r = (src, k) => ({ title: `${src}${k}`, url: `https://${src}.example/${k}`, snippet: "", source: src });
  const lists = [[r("w", 1), r("w", 2), r("w", 3)], [r("g", 1)], [{ ...r("w", 1), source: "s" }, r("s", 2)], []];
  assert.deepEqual(
    interleave(lists, 10).map((x) => x.title),
    ["w1", "g1", "w2", "s2", "w3"],
  );
  assert.deepEqual(
    interleave(lists, 2).map((x) => x.title),
    ["w1", "g1"],
  );
});

test("web search: DuckDuckGo first; its results used as they are, nothing else asked", async () => {
  const m = mockRequest({ "html.duckduckgo.com": answer(200, DDG, "text/html") });
  const found = await searchWeb("node http", { request: m.request, count: 5 });
  assert.equal(found.note, null);
  assert.deepEqual(
    found.results.map((r) => [r.source, r.url]),
    [
      ["DuckDuckGo", "https://nodejs.org/api/http.html"],
      ["DuckDuckGo", "https://example.org/direct?x=1&y=2"],
    ],
  );
  assert.equal(m.calls.length, 1);
  assert.equal(m.calls[0].url, DUCKDUCKGO_URL);
  assert.equal(m.calls[0].opts.method, "POST");
  assert.equal(m.calls[0].opts.body, "q=node+http");
  // The explicit provider is the same as the default.
  const m2 = mockRequest({ "html.duckduckgo.com": answer(200, DDG, "text/html") });
  assert.equal((await searchWeb("x", { config: searchConfigOf({ web: { search: { provider: "duckduckgo" } } }), request: m2.request })).results.length, 2);
});

test("web search: DuckDuckGo refused (bot check, 202, nothing readable) -> the keyless APIs, in parallel, labelled", async () => {
  for (const ddg of [answer(200, BLOCKED, "text/html"), answer(202, "<html><body></body></html>", "text/html"), answer(200, "<html>nothing here</html>", "text/html"), new Error("ECONNRESET")]) {
    const m = mockRequest(allSources({ "html.duckduckgo.com": ddg }));
    const found = await searchWeb("rust js", { request: m.request, count: 10, transport: { decideRedirect: async () => {} } });
    assert.equal(found.note, "DuckDuckGo refused an automated search from this machine; results from Wikipedia, GitHub, Stack Overflow and npm.");
    assert.deepEqual(
      found.results.map((r) => `${r.source}: ${r.title}`),
      ["Wikipedia: Rust (programming language)", "GitHub: rust-lang/rust", "Stack Overflow: What's \"Rust\" & why?", "npm: rust-thing", "Wikipedia: AC/DC: Live?", "GitHub: a/b", "npm: @s/x"],
    );
    // Each API: a GET with an 8 s limit, through the same transport (redirects decided).
    const apis = m.calls.slice(1);
    assert.deepEqual(apis.map((c) => c.host), ["api.mwmbl.org", "en.wikipedia.org", "api.github.com", "api.stackexchange.com", "registry.npmjs.org"]);
    for (const c of apis) {
      assert.equal(c.opts.timeoutMs, 8000);
      assert.equal(c.opts.method, undefined);
      assert.equal(typeof c.opts.decideRedirect, "function");
      assert.equal(c.opts.headers, undefined);
    }
  }
  // At most max_results.
  const m = mockRequest(allSources());
  assert.equal((await searchWeb("rust js", { request: m.request, count: 3 })).results.length, 3);
});

test("web search: a failing source (403, 429, error, not JSON) is skipped silently", async () => {
  const m = mockRequest(allSources({ "api.github.com": answer(403, '{"message":"API rate limit exceeded"}'), "api.stackexchange.com": new Error("timed out"), "registry.npmjs.org": answer(200, "<html>oops</html>", "text/html") }));
  const found = await searchWeb("rust js", { request: m.request });
  assert.equal(found.note, "DuckDuckGo refused an automated search from this machine; results from Wikipedia.");
  assert.deepEqual(
    found.results.map((r) => r.source),
    ["Wikipedia", "Wikipedia"],
  );
  const m2 = mockRequest(allSources({ "api.github.com": answer(429, "{}"), "en.wikipedia.org": answer(503, "") }));
  assert.deepEqual([...new Set((await searchWeb("rust js", { request: m2.request })).results.map((r) => r.source))], ["Stack Overflow", "npm"]);
});

test("web search: every source failed -> one error with each reason and what to do instead", async () => {
  const m = mockRequest(allSources({ "api.mwmbl.org": answer(503, ""), "en.wikipedia.org": new Error("ENOTFOUND"), "api.github.com": answer(403, "{}"), "api.stackexchange.com": answer(502, ""), "registry.npmjs.org": answer(200, "not json") }));
  const web = webState({ request: m.request });
  const r = await webSearchTool({ args: { query: "rust js" }, web, decideRedirect: async () => {} });
  assert.equal(r.ok, false);
  assert.match(r.text, /^web_search: no search source answered: DuckDuckGo answered with its bot check \(a captcha\) instead of results; Mwmbl answered HTTP 503; Wikipedia could not be reached \(ENOTFOUND\); GitHub answered HTTP 403 \(its rate limit\); Stack Overflow answered HTTP 502; npm did not answer with its JSON results/);
  assert.match(r.text, /use web_fetch on a site's own search page \(for example https:\/\/en\.wikipedia\.org\/w\/index\.php\?search=rust%20js\), or set a SearXNG instance .*"provider": "searxng"/);
  assert.deepEqual(web.retrievedUrls, []);
});

test("web search: through a session's web state, results labelled, the fallback said once, links retrieved", async () => {
  const m = mockRequest(allSources({ "api.stackexchange.com": answer(429, "{}"), "registry.npmjs.org": answer(200, JSON.stringify({ objects: [] })) }));
  const web = webState({ request: m.request });
  const r = await webSearchTool({ args: { query: "rust js", max_results: 3 }, web, decideRedirect: async () => {} });
  assert.equal(r.ok, true, r.text);
  assert.equal(
    r.text,
    [
      "DuckDuckGo refused an automated search from this machine; results from Wikipedia and GitHub.",
      'Results for "rust js"; open one with web_fetch:',
      '1. [Wikipedia] Rust (programming language)\n   https://en.wikipedia.org/wiki/Rust_(programming_language)\n   Rust is a "systems" language',
      "2. [GitHub] rust-lang/rust\n   https://github.com/rust-lang/rust\n   Empowering everyone",
      "3. [Wikipedia] AC/DC: Live?\n   https://en.wikipedia.org/wiki/AC/DC:_Live%3F",
    ].join("\n"),
  );
  assert.deepEqual(web.retrievedUrls, ["https://en.wikipedia.org/wiki/Rust_(programming_language)", "https://github.com/rust-lang/rust", "https://en.wikipedia.org/wiki/AC/DC:_Live%3F"]);
  // DuckDuckGo's own results: labelled too, no note.
  const d = mockRequest({ "html.duckduckgo.com": answer(200, DDG, "text/html") });
  const dw = webState({ request: d.request });
  const dr = await webSearchTool({ args: { query: "node", max_results: 1 }, web: dw, decideRedirect: async () => {} });
  assert.equal(dr.text, 'Results for "node"; open one with web_fetch:\n1. [DuckDuckGo] HTTP | Node.js v22 Documentation\n   https://nodejs.org/api/http.html\n   The http.request() method & options.');
  assert.deepEqual(dw.retrievedUrls, ["https://nodejs.org/api/http.html"]);
});

test("web search: a policy that gates hosts skips a source whose host it does not list", async () => {
  const m = mockRequest(allSources());
  const allowed = new Set(["html.duckduckgo.com", "en.wikipedia.org", "registry.npmjs.org"]);
  const found = await searchWeb("rust js", { request: m.request, hostAllowed: (h) => allowed.has(h) });
  assert.deepEqual(m.calls.map((c) => c.host), ["html.duckduckgo.com", "en.wikipedia.org", "registry.npmjs.org"]);
  assert.equal(found.note, "DuckDuckGo refused an automated search from this machine; results from Wikipedia and npm.");
  // DuckDuckGo's own host not listed: never asked, and the note says why.
  const m2 = mockRequest(allSources());
  const f2 = await searchWeb("rust js", { request: m2.request, hostAllowed: (h) => h === "api.github.com" });
  assert.deepEqual(m2.calls.map((c) => c.host), ["api.github.com"]);
  assert.equal(f2.note, "DuckDuckGo's host html.duckduckgo.com is not on Enclawed's allowedHosts; results from GitHub.");
  // None listed: nothing asked, each source named.
  const m3 = mockRequest(allSources());
  await assert.rejects(searchWeb("rust js", { request: m3.request, hostAllowed: () => false }), /DuckDuckGo: its host html\.duckduckgo\.com is not on Enclawed's allowedHosts; Mwmbl: its host api\.mwmbl\.org is not on Enclawed's allowedHosts; Wikipedia: its host en\.wikipedia\.org is not on/);
  assert.equal(m3.calls.length, 0);
});

test("web search: SearXNG overrides (no DuckDuckGo, no fallback); the configuration file", async () => {
  const fs = await import("node:fs");
  const config = searchConfigOf({ web: { search: { provider: "SearXNG", url: "https://searx.example/search" } } });
  assert.deepEqual(config, { provider: "searxng", url: "https://searx.example/search" });
  const m = mockRequest({ "searx.example": answer(200, JSON.stringify({ results: [{ url: "https://a.example/", title: "A", content: "c" }] })) });
  const found = await searchWeb("q", { config, request: m.request });
  assert.deepEqual(found, { results: [{ title: "A", url: "https://a.example/", snippet: "c", source: "SearXNG" }], note: null });
  assert.deepEqual(m.calls.map((c) => c.url), ["https://searx.example/search?q=q&format=json"]);
  const bad = mockRequest({ "searx.example": answer(403, "") });
  await assert.rejects(searchWeb("q", { config, request: bad.request }), /SearXNG at searx\.example answered HTTP 403 \(is json in its search\.formats setting\?\)/);
  assert.equal(bad.calls.length, 1, "no fallback after SearXNG");
  assert.match(searchConfigOf({ web: { search: { provider: "google" } } }).error, /"duckduckgo" or "searxng"/);
  const dir = tmpRoot();
  assert.deepEqual(loadSearchConfig(dir), { provider: "duckduckgo", url: DUCKDUCKGO_URL });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ servers: [], web: { search: { provider: "searxng", url: "https://searx.example/search" } } }));
  assert.equal(loadSearchConfig(dir).provider, "searxng");
  fs.writeFileSync(path.join(dir, "config.json"), "{ not json");
  assert.match(loadSearchConfig(dir).error, /config\.json/);
});

test("npm package pages are read from npm's registry; a bot check is reported plainly", async () => {
  const { npmRegistryOf, npmPageOf, botCheck } = await import("../src/web.mjs");
  assert.equal(npmRegistryOf("https://www.npmjs.com/package/enclawed-code"), "https://registry.npmjs.org/enclawed-code");
  assert.equal(npmRegistryOf("https://www.npmjs.com/package/@enclawed/node-domexception"), "https://registry.npmjs.org/@enclawed%2Fnode-domexception");
  assert.equal(npmRegistryOf("https://www.npmjs.com/search?q=x"), null);
  assert.equal(npmRegistryOf("https://example.com/package/x"), null);
  const page = npmPageOf(JSON.stringify({ name: "p", description: "does p", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { license: "MIT" } }, repository: { url: "git+https://github.com/o/p.git" }, readme: "# p\nhello" }), "https://www.npmjs.com/package/p");
  assert.match(page, /^p 1\.0\.0\ndoes p/);
  assert.match(page, /repository: https:\/\/github\.com\/o\/p\.git/);
  assert.match(page, /README:\n# p\nhello/);
  assert.ok(botCheck({ status: 403, headers: {}, body: Buffer.from("<html><head><title>Just a moment...</title>") }));
  assert.ok(!botCheck({ status: 403, headers: {}, body: Buffer.from("<title>Forbidden</title>") }));
  assert.ok(!botCheck({ status: 200, headers: {}, body: Buffer.from("<title>Just a moment...</title>") }));
});

test("a search ends in a summary written for the person's question, from the pages it read", async () => {
  const { summaryMessages } = await import("../src/agent.mjs");
  const m = summaryMessages({ question: "what do these companies do?", query: "enclawed vitatech", pages: [{ title: "Vitatech", url: "https://vitatech.net/", text: "Magnetic shielding." }] });
  assert.match(m[0].content, /only the pages given/);
  assert.match(m[0].content, /Suggestions/);
  assert.match(m[1].content, /The person asked: what do these companies do\?/);
  assert.match(m[1].content, /\[1\] Vitatech\nhttps:\/\/vitatech\.net\/\nMagnetic shielding\./);

  const s = await localServer({
    "/doc": html("<title>Vitatech</title><main><p>Magnetic shielding consultants.</p></main>"),
    "/search": (_q, r) => {
      r.writeHead(200, { "content-type": "application/json" });
      r.end(JSON.stringify({ results: [{ url: `${s.base}/doc`, title: "Vitatech", content: "shielding" }] }));
    },
  });
  try {
    const web = webState({ allowAddress, search: { provider: "searxng", url: `${s.base}/search` } });
    web.question = "what does vitatech do?";
    const seen = [];
    web.summarize = async (a) => {
      seen.push(a);
      return "Findings: Vitatech designs magnetic shielding [1].\nNot found: nothing.\nSuggestions: contact them.";
    };
    const r = await webSearchTool({ args: { query: "vitatech" }, web, decideRedirect: async () => {} });
    assert.ok(r.text.startsWith("Summary of what the search found"), r.text);
    assert.match(r.text, /Vitatech designs magnetic shielding \[1\]/);
    assert.equal(seen[0].question, "what does vitatech do?");
    assert.match(seen[0].pages[0].text, /Magnetic shielding consultants/);
    // A summarizer that fails: the results and the pages are still there.
    web.summarize = async () => {
      throw new Error("model down");
    };
    const r2 = await webSearchTool({ args: { query: "vitatech again" }, web, decideRedirect: async () => {} });
    assert.equal(r2.ok, true);
    assert.match(r2.text, /The page says: Magnetic shielding consultants/);
  } finally {
    await s.close();
  }
});
