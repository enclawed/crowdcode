// CrowdCode's own search: sites by name, robots.txt, the local index, the polite crawler.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { Crawler, LocalIndex, asksAboutNames, candidateSites, namesAreGuesses, pageNames, parkedPage, parseCertDomains, parseWikidataSearch, parseWikidataWebsites, discoverSites, domainsIn, namesIn, pageSummary, parseMwmbl, parseRobots, robotsAllow } from "../src/search-engine.mjs";
import { htmlToText } from "../src/web.mjs";
import { tmpRoot } from "./helpers.mjs";

test("names and domains in a question; only written domains are read directly (no ending is guessed)", () => {
  const q = "can you now browse the web and verify everything you can find about Enclawed, Inc. and Vitatech.net?";
  assert.deepEqual(domainsIn(q), ["vitatech.net"]);
  assert.deepEqual(namesIn(q), ["enclawed"]);
  assert.deepEqual(candidateSites(q), ["https://vitatech.net/"]);
  assert.deepEqual(candidateSites("enclawed vitatech"), []);
  assert.deepEqual(namesIn("do a goddamn websearch of enclawed and vitatech and tell me what these companies do"), ["enclawed", "vitatech", "enclawed vitatech"]);
  assert.deepEqual(namesIn("what does Metere Industries LLC make"), ["metere industries"]);
  assert.deepEqual(domainsIn("fix main.py and package.json"), []);
});

test("name to website from open records: Wikidata's official website, the certificate logs' domains", () => {
  assert.deepEqual(parseWikidataSearch('{"search":[{"id":"Q1","display":{"label":{"value":"Acme"},"description":{"value":"maker"}}}]}'), [{ id: "Q1", label: "Acme", description: "maker" }]);
  assert.deepEqual(parseWikidataWebsites('{"entities":{"Q1":{"claims":{"P856":[{"mainsnak":{"datavalue":{"value":"https://acme.example.museum/"}}}]}}}}'), [{ id: "Q1", url: "https://acme.example.museum/" }]);
  const ct = JSON.stringify([{ name_value: "*.enclawed.com\nenclawed.com" }, { name_value: "www.enclawed.xyz" }, { name_value: "mail.notenclawedish.io" }, { name_value: "other.example" }]);
  assert.deepEqual(parseCertDomains(ct, "enclawed"), ["enclawed.com", "enclawed.xyz", "mail.notenclawedish.io"]);
  assert.ok(pageNames("<title>Enclawed: agent security</title>", "enclawed"));
  assert.ok(pageNames("<title>Metere Industries</title>", "metere industries"));
  assert.ok(!pageNames("<title>Parked domain</title><p>buy this domain</p>", "enclawed"));
});

test("names are guesses only when the query has no domain and no capitalized name", () => {
  assert.ok(namesAreGuesses("enclawed vitatech"));
  assert.ok(!namesAreGuesses("Enclawed and Vitatech"));
  assert.ok(!namesAreGuesses("what does vitatech.net do"));
  assert.ok(namesAreGuesses("What does enclawed do"), "a capital that only starts the sentence is not a name");
});

test("robots.txt: CrowdCode's group or *, the longest rule wins", () => {
  const r = parseRobots("User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private\nAllow: /private/ok\nCrawl-delay: 2\n");
  assert.equal(r.delay, 2);
  assert.ok(robotsAllow(r, "/about"));
  assert.ok(!robotsAllow(r, "/private/x"));
  assert.ok(robotsAllow(r, "/private/ok/y"));
  const mine = parseRobots("User-agent: *\nAllow: /\n\nUser-agent: CrowdCode\nDisallow: /\n");
  assert.ok(!robotsAllow(mine, "/anything"));
  assert.ok(robotsAllow(parseRobots(""), "/x"));
  assert.ok(!robotsAllow(parseRobots("User-agent: *\nDisallow: /*.pdf$"), "/a/b.pdf"));
});

test("a page's title and description", () => {
  assert.deepEqual(pageSummary('<html><head><title>Vitatech &amp; Co</title><meta name="description" content="Magnetic shielding."></head></html>'), { title: "Vitatech & Co", description: "Magnetic shielding." });
  assert.deepEqual(pageSummary('<title>X</title><meta content="Via og." property="og:description">'), { title: "X", description: "Via og." });
  assert.equal(pageSummary("<title>Y</title><body><script>z()</script><p>First words here.</p></body>").description, "First words here.");
});

test("the local index: BM25, the title counts more, all words first, saved and loaded", () => {
  const dir = tmpRoot();
  const file = path.join(dir, "search", "index.json");
  const ix = new LocalIndex(file);
  ix.add({ url: "https://a.example/", title: "Magnetic shielding consultants", text: "EMI and magnetic field shielding for MRI rooms." });
  ix.add({ url: "https://b.example/", title: "Agent security", text: "Deterministic AI agent security and compliance." });
  ix.add({ url: "https://c.example/", title: "Cooking", text: "Recipes with magnetic stirrers." });
  const r = ix.search("magnetic shielding");
  assert.equal(r[0].url, "https://a.example/");
  assert.match(r[0].snippet, /magnetic/i);
  assert.equal(ix.search("agent security")[0].url, "https://b.example/");
  assert.deepEqual(ix.search("zzz"), []);
  ix.save();
  assert.equal(new LocalIndex(file).search("deterministic")[0].url, "https://b.example/");
  const small = new LocalIndex(null, { limits: { docs: 2, chars: 10 } });
  for (const u of ["1", "2", "3"]) {
    small.add({ url: `https://x.example/${u}`, title: u, text: "long text here" });
  }
  assert.equal(small.size, 2);
});

const page = (title, body, links = []) => `<html><head><title>${title}</title><meta name="description" content="${title} described"></head><body><p>${body}</p>${links.map((l) => `<a href="${l}">${l}</a>`).join("")}</body></html>`;

function fakeWeb(pages) {
  const calls = [];
  const request = async (url) => {
    calls.push(url);
    const p = pages[url];
    if (p instanceof Error) {
      throw p;
    }
    if (p === undefined) {
      if (url.endsWith("/robots.txt")) {
        return { url, status: 404, headers: {}, body: Buffer.from("") };
      }
      throw new Error("getaddrinfo ENOTFOUND");
    }
    return { url, status: 200, headers: { "content-type": url.endsWith("robots.txt") ? "text/plain" : "text/html" }, body: Buffer.from(p) };
  };
  return { request, calls };
}

test("discovery: the sites that exist are results; each is crawled politely (robots.txt, its telling pages, one a second)", async () => {
  const w = fakeWeb({
    "https://enclawed.com/": page("Enclawed: agent security", "Deterministic AI agent security.", ["/about", "/blog/post-1", "/private/x", "https://other.example/", "/logo.png"]),
    "https://enclawed.com/robots.txt": "User-agent: *\nDisallow: /private\n",
    "https://enclawed.com/about": page("About Enclawed", "Founded to secure AI agents."),
    "https://enclawed.com/blog/post-1": page("Post", "News."),
    "https://vitatech.net/": page("Vitatech", "Magnetic shielding and EMI consultants."),
    // Open records: Wikidata knows no "Enclawed"; the certificate logs hold its domain (an unusual ending
    // would do too), and a parked domain that does not name it is left out.
    "https://www.wikidata.org/w/api.php?action=wbsearchentities&search=enclawed&language=en&type=item&limit=5&format=json": '{"search":[]}',
    "https://crt.sh/?q=%25enclawed%25&output=json&exclude=expired": JSON.stringify([{ name_value: "enclawed.com" }, { name_value: "enclawed.parked" }]),
    "https://enclawed.parked/": page("Buy this domain", "This domain is for sale."),
  });
  const slept = [];
  const index = new LocalIndex(null);
  const crawler = new Crawler({ request: w.request, toText: (h, u) => htmlToText(h, u), index, sleep: async (ms) => slept.push(ms) });
  const r = await discoverSites("Enclawed, Inc. and Vitatech.net", crawler, { background: "all" });
  assert.deepEqual(r.map((x) => x.url), ["https://vitatech.net/", "https://enclawed.com/"]);
  assert.ok(w.calls.includes("https://enclawed.parked/") && !r.some((x) => x.url.includes("parked")), "a domain whose page does not name it is not a result");
  assert.equal(r[1].snippet, "Enclawed: agent security described");
  assert.ok(w.calls.includes("https://enclawed.com/about"));
  assert.ok(!w.calls.includes("https://enclawed.com/private/x"), "robots.txt kept out");
  assert.ok(!w.calls.some((c) => c.startsWith("https://other.example")), "only the site's own pages");
  assert.ok(!w.calls.includes("https://enclawed.com/logo.png"));
  assert.ok(w.calls.indexOf("https://enclawed.com/about") < w.calls.indexOf("https://enclawed.com/blog/post-1"), "the about page first");
  assert.ok(slept.length > 0 && slept.every((ms) => ms <= 1000));
  assert.equal(index.search("founded secure")[0].url, "https://enclawed.com/about");
});

test("a site whose robots.txt keeps everyone out is not read", async () => {
  const w = fakeWeb({ "https://closed.example/robots.txt": "User-agent: *\nDisallow: /\n", "https://closed.example/": page("Closed", "x") });
  const crawler = new Crawler({ request: w.request, toText: (h, u) => htmlToText(h, u), sleep: async () => {} });
  assert.deepEqual(await discoverSites("closed.example", crawler, { background: "all" }), []);
  assert.ok(!w.calls.includes("https://closed.example/"));
});

test("Mwmbl's results", () => {
  assert.deepEqual(parseMwmbl('[{"url":"https://docs.vllm.ai/x","title":[{"value":"backend"},{"value":" - vLLM"}],"extract":[{"value":"Abstract "},{"value":"attention"}]}]'), [{ title: "backend - vLLM", url: "https://docs.vllm.ai/x", snippet: "Abstract attention" }]);
  assert.throws(() => parseMwmbl("{}"));
});

test("parked and for-sale domains are not sites", () => {
  assert.ok(parkedPage("<title>vitatech.de steht zum Verkauf</title><p>Die Domain vitatech.de steht zum Verkauf.</p>"));
  assert.ok(parkedPage("<title>VITATECH.CO.UK - For Sale</title><p>Saw.com has helped thousands of buyers</p>"));
  assert.ok(parkedPage("<title>Welcome</title><p>This domain may be for sale. Buy this domain.</p>"));
  assert.ok(!parkedPage("<title>Magnetic Shielding & EMI Consultants | Vitatech</title><p>Guaranteed shielding solutions. Contact us.</p>"));
  assert.ok(!parkedPage("<title>Shop</title><p>Our products are for sale online.</p>"));
});

test("names are looked up as websites only when the question is about something named", () => {
  for (const q of ["enclawed vitatech", "do a goddamn websearch of enclawed and vitatech and tell me what these companies do", "what does Vitatech do", "Acme Robotics", "who owns Enclawed"]) {
    assert.ok(asksAboutNames(q), q);
  }
  for (const q of ["how to shield an MRI room from magnetic fields", "best way to cache a docker build", "why is the sky blue"]) {
    assert.ok(!asksAboutNames(q), q);
  }
  assert.ok(!asksAboutNames("vllm PTX was compiled with an unsupported toolchain", { code: true }));
});
