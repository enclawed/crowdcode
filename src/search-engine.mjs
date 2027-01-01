// CrowdCode™'s own search: no key, no paid service, no server of anyone's, no pretending to be a
// browser. Three parts, all running on the person's computer:
//
// - Sites by name: names and domains in the query ("Enclawed, Inc.", "vitatech.net") become
//   candidate sites (enclawed.com, enclawed.io, ...); those that exist are read (their title and
//   description) and are results in their own right.
// - A local index: every page the model reads, and a short polite crawl of each site found (its
//   about, product, team and news pages), go into a full-text index (BM25) in CrowdCode™'s state
//   folder, searched with every query. It grows with use.
// - Open indexes: Mwmbl (a non-profit, open-source web index with a public API), next to Wikipedia,
//   GitHub, Stack Overflow and npm (web.mjs).
//
// The crawler says who it is (web.mjs USER_AGENT), follows robots.txt, asks one page a second per
// site, and reaches public addresses only (web.mjs httpGet).

import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./state.mjs";

// ─── Sites by name ──────────────────────────────────────────────────────

const LEGAL = new Set(["inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation", "co", "company", "gmbh", "ag", "sa", "srl", "spa", "bv", "plc", "pty", "oy", "ab", "as", "kg", "the"]);
const STOP = new Set(["a", "an", "and", "or", "of", "for", "to", "in", "on", "at", "by", "with", "about", "from", "what", "who", "whom", "which", "where", "when", "why", "how", "is", "are", "was", "were", "do", "does", "did", "can", "could", "should", "would", "will", "you", "your", "me", "my", "i", "we", "our", "it", "its", "this", "that", "these", "those", "tell", "find", "search", "look", "verify", "check", "everything", "anything", "all", "info", "information", "business", "website", "site", "page", "official", "homepage", "now", "please", "browse", "web", "internet", "online", "up", "companies", "company", "these", "they", "them", "goddamn", "websearch", "say", "give", "show", "explain", "describe"]);
export const MAX_CANDIDATES = 60;

/** Domains written in the query ("vitatech.net", "docs.vllm.ai"), lowercased. */
export function domainsIn(query) {
  const out = [];
  for (const m of String(query ?? "").matchAll(/\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})\b/gi)) {
    const d = m[1].toLowerCase();
    // A file name is not a domain ("main.py", "package.json").
    if (!/\.(py|js|mjs|ts|tsx|json|md|txt|html?|css|sh|c|h|cpp|rs|go|java|rb|yml|yaml|toml|lock|log|csv)$/.test(d) && !out.includes(d)) {
      out.push(d);
    }
  }
  return out;
}

/**
 * The names a query asks about: runs of capitalized words ("Enclawed, Inc." -> "enclawed",
 * "Metere Industries" -> "metere industries"), legal suffixes and common words left out; with no
 * capitals, a short query's own words. Domains written in the query are not names.
 */
export function namesIn(query) {
  const q = String(query ?? "");
  const withoutDomains = domainsIn(q).reduce((t, d) => t.replace(new RegExp(d.replace(/[.]/g, "\\."), "ig"), " "), q);
  const words = withoutDomains.match(/[\p{L}\p{N}][\p{L}\p{N}&'-]*/gu) ?? [];
  const names = [];
  let run = [];
  const flush = () => {
    const kept = run.filter((w) => !LEGAL.has(w.toLowerCase()) && !STOP.has(w.toLowerCase()));
    if (kept.length && kept.length <= 4) {
      const n = kept.join(" ").toLowerCase();
      if (!names.includes(n)) {
        names.push(n);
      }
    }
    run = [];
  };
  words.forEach((w, i) => {
    const capital = /^\p{Lu}/u.test(w) && !(i === 0 && STOP.has(w.toLowerCase()));
    if (capital) {
      run.push(w);
    } else {
      flush();
    }
  });
  flush();
  // No capitals ("enclawed vitatech"): each word on its own is a name, then the words together
  // ("metere industries" -> metereindustries.com).
  if (!names.length) {
    const plain = words.map((w) => w.toLowerCase()).filter((w) => !STOP.has(w) && !LEGAL.has(w) && w.length >= 3);
    if (plain.length >= 1 && plain.length <= 4) {
      for (const w of plain) {
        names.push(w);
      }
      if (plain.length > 1) {
        names.push(plain.join(" "));
      }
    }
  }
  return names.slice(0, 5);
}

/** Whether the query's names are guesses: no domain and no capitalized name in it, only lower-case words. */
export function namesAreGuesses(query) {
  const q = String(query ?? "");
  if (domainsIn(q).length) {
    return false;
  }
  const words = q.match(/[\p{L}\p{N}][\p{L}\p{N}&'-]*/gu) ?? [];
  return !words.some((w, i) => /^\p{Lu}/u.test(w) && !(i === 0 && STOP.has(w.toLowerCase())) && !LEGAL.has(w.toLowerCase()) && !STOP.has(w.toLowerCase()));
}

/**
 * Whether a query asks about something named (a company, a person, a product, a site): only then are
 * its names looked up as websites. A how-to, an error message or a topic is not ("how to shield an
 * MRI room", "PTX was compiled with an unsupported toolchain").
 */
export function asksAboutNames(query, { code = false } = {}) {
  const q = String(query ?? "");
  if (code) {
    return false;
  }
  if (/\b(company|companies|business|businesses|startup|firm|corporation|inc|corp|llc|ltd|gmbh|organization|organisation|founder|founded|ceo|owner|who (is|are|owns|makes|runs)|what (does|do|is|are) \S+( \S+)? (do|make|sell|offer)|website|homepage|official site|brand|product|vendor|manufacturer)\b/i.test(q)) {
    return true;
  }
  if (/^\s*(how|why|when|where|can|should|is there|what is the best|best way|ways? to|fix|error|install|configure)\b/i.test(q)) {
    return false;
  }
  // A short query of names only ("enclawed vitatech", "Acme Robotics"): names.
  const words = q.match(/[\p{L}\p{N}][\p{L}\p{N}&'.-]*/gu) ?? [];
  return words.length >= 1 && words.length <= 4;
}

/** The sites a query writes out ("vitatech.net"): read directly. No ending is ever guessed. */
export function candidateSites(query) {
  return domainsIn(query).slice(0, MAX_CANDIDATES).map((d) => `https://${d}/`);
}

// ─── Name to website, from open public records ──────────────────────────

const WIKIDATA = "https://www.wikidata.org/w/api.php";
export const NAME_SOURCES_HOSTS = ["www.wikidata.org", "crt.sh"];

/** Wikidata's search answer: the entity ids. */
export function parseWikidataSearch(text) {
  const j = JSON.parse(text);
  if (!Array.isArray(j?.search)) {
    throw new Error("not Wikidata's search answer");
  }
  return j.search.map((e) => ({ id: e.id, label: e.display?.label?.value ?? e.label ?? e.id, description: e.display?.description?.value ?? e.description ?? "" }));
}

/** Wikidata's entities: the official websites (property P856) of each. */
export function parseWikidataWebsites(text) {
  const j = JSON.parse(text);
  const out = [];
  for (const [id, e] of Object.entries(j?.entities ?? {})) {
    for (const c of e?.claims?.P856 ?? []) {
      const v = c?.mainsnak?.datavalue?.value;
      if (typeof v === "string" && /^https?:\/\//.test(v)) {
        out.push({ id, url: v });
      }
    }
  }
  return out;
}

/** The official websites Wikidata records for things with this name: [{ url, label, description }]. */
export async function wikidataSites(name, { request, transport = {}, signal, timeoutMs = 8000 } = {}) {
  const q = new URLSearchParams({ action: "wbsearchentities", search: name, language: "en", type: "item", limit: "5", format: "json" });
  const r = await request(`${WIKIDATA}?${q}`, { ...transport, timeoutMs, signal });
  if (r.status !== 200) {
    return [];
  }
  const found = parseWikidataSearch(r.body.toString("utf8"));
  if (!found.length) {
    return [];
  }
  const g = await request(`${WIKIDATA}?${new URLSearchParams({ action: "wbgetentities", ids: found.map((f) => f.id).join("|"), props: "claims", format: "json" })}`, { ...transport, timeoutMs, signal });
  if (g.status !== 200) {
    return [];
  }
  return parseWikidataWebsites(g.body.toString("utf8")).map((w) => {
    const f = found.find((x) => x.id === w.id);
    return { url: w.url, label: f?.label ?? name, description: f?.description ?? "" };
  });
}

/**
 * Domains whose certificates name this word, from the public Certificate Transparency logs (crt.sh):
 * every public HTTPS site's certificate is logged, whatever its ending. Wildcards and repeats removed;
 * domains whose own labels contain the name first, shortest first.
 */
export function parseCertDomains(text, name) {
  const j = JSON.parse(text);
  if (!Array.isArray(j)) {
    throw new Error("not crt.sh's answer");
  }
  const n = name.toLowerCase().replace(/[^a-z0-9-]/g, "");
  const set = new Set();
  for (const r of j) {
    for (const d of String(r?.name_value ?? r?.common_name ?? "").split(/\s+/)) {
      const host = d.replace(/^\*\./, "").toLowerCase();
      if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && host.includes(n)) {
        set.add(host.replace(/^www\./, ""));
      }
    }
  }
  const labelMatch = (h) => h.split(".").some((l) => l === n);
  return [...set].sort((a, b) => Number(labelMatch(b)) - Number(labelMatch(a)) || a.split(".").length - b.split(".").length || a.length - b.length);
}

export async function certificateSites(name, { request, transport = {}, signal, timeoutMs = 15000 } = {}) {
  const word = name.replace(/\s+/g, "");
  if (word.length < 4) {
    return []; // too short: it would match half the web
  }
  const r = await request(`https://crt.sh/?${new URLSearchParams({ q: `%${word}%`, output: "json", exclude: "expired" })}`, { ...transport, timeoutMs, maxBytes: 8 * 1024 * 1024, signal });
  if (r.status !== 200) {
    return [];
  }
  return parseCertDomains(r.body.toString("utf8"), word).slice(0, 6);
}

/**
 * The usual endings, tried for a name the open records do not know. A guess is never assumed: a
 * guessed domain counts only when its own page names what was asked about (pageNames).
 */
export const USUAL_ENDINGS = ["com", "net", "org", "io", "ai", "co", "dev", "app", "tech", "us", "eu", "de", "co.uk"];

export function guessedSites(name) {
  const parts = name.toLowerCase().split(/\s+/).map((p) => p.replace(/[^a-z0-9-]/g, "")).filter(Boolean);
  if (!parts.length || parts.join("").length < 3) {
    return [];
  }
  const bases = [...new Set([parts.join(""), ...(parts.length > 1 ? [parts.join("-")] : [])])];
  return bases.flatMap((b) => USUAL_ENDINGS.map((e) => `https://${b}.${e}/`));
}

/** A parked or for-sale domain's page ("this domain is for sale", a domain marketplace): not a site about anything. */
export function parkedPage(html) {
  const { title, description } = pageSummary(html);
  const head = `${title} ${description} ${String(html).slice(0, 60_000).replace(/<[^>]+>/g, " ")}`;
  return /\b(this domain|the domain|domain name)\b[^.]{0,60}\b(is for sale|for sale|may be for sale|steht zum verkauf|est à vendre|en venta|in vendita|te koop)\b|\b(buy|kaufen|acheter|comprar) (this|diese|ce|este) domain|\bdomain (parking|parked)\b|\bparked (free|domain)\b|\b(sedo|afternic|hugedomains|dan\.com|saw\.com|elitedomains|bodis|parkingcrew|above\.com|godaddy auctions)\b/i.test(head) || /^\s*[a-z0-9.-]+\.[a-z]{2,}\s*(-|–|\|)?\s*(for sale|zum verkauf|steht zum verkauf)/i.test(title);
}

/** Whether a page is about this name: the name in its title, description or first text. */
export function pageNames(html, name) {
  const { title, description } = pageSummary(html);
  const words = name.toLowerCase().split(/\s+/);
  const hay = `${title} ${description} ${String(html).slice(0, 200_000).replace(/<[^>]+>/g, " ")}`.toLowerCase();
  const squashed = hay.replace(/[^a-z0-9]/g, "");
  return words.every((w) => hay.includes(w)) || squashed.includes(words.join(""));
}

// ─── robots.txt ─────────────────────────────────────────────────────────

/** robots.txt rules for CrowdCode™ ("crowdcode" or "*" groups): { allow: [], disallow: [], delay }. */
export function parseRobots(text) {
  const groups = [];
  let g = null;
  let lastWasAgent = false;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent || !g) {
        g = { agents: [], allow: [], disallow: [], delay: null };
        groups.push(g);
      }
      g.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!g) {
      continue;
    }
    if (key === "allow" && value) {
      g.allow.push(value);
    } else if (key === "disallow" && value) {
      g.disallow.push(value);
    } else if (key === "crawl-delay" && Number.isFinite(Number(value))) {
      g.delay = Number(value);
    }
  }
  const mine = groups.find((x) => x.agents.some((a) => a.includes("crowdcode"))) ?? groups.find((x) => x.agents.includes("*"));
  return mine ? { allow: mine.allow, disallow: mine.disallow, delay: mine.delay } : { allow: [], disallow: [], delay: null };
}

const ruleMatch = (rule, p) => {
  const re = new RegExp(`^${rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")}`);
  return re.test(p);
};

/** Whether robots.txt rules let CrowdCode™ read a path (the longest matching rule wins; allow on a tie). */
export function robotsAllow(rules, p) {
  let best = { len: -1, allow: true };
  for (const r of rules.disallow) {
    if (ruleMatch(r, p) && r.length > best.len) {
      best = { len: r.length, allow: false };
    }
  }
  for (const r of rules.allow) {
    if (ruleMatch(r, p) && r.length >= best.len) {
      best = { len: r.length, allow: true };
    }
  }
  return best.allow;
}

// ─── A page's summary ───────────────────────────────────────────────────

const decodeBasic = (s) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

/** Title and description of an HTML page (meta description, og:description, else its first text). */
export function pageSummary(html) {
  const head = String(html ?? "").slice(0, 300_000);
  const title = decodeBasic(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1] ?? /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)/i.exec(head)?.[1] ?? "");
  const meta = (name) => new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']|<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, "i").exec(head);
  const m = meta("description") ?? meta("og:description");
  let description = decodeBasic(m?.[1] ?? m?.[2] ?? "");
  if (!description) {
    const body = head
      .replace(/<(head|script|style|noscript|svg|nav|header|footer|title)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    description = decodeBasic(body).slice(0, 300);
  }
  return { title, description };
}

/** A page's text without its link numbers and menu lines (short lines of links), for the index and snippets. */
export function cleanText(text) {
  return String(text ?? "")
    .split("\n")
    .filter((line) => !/^\s*(-\s*)?[^.!?]{0,60}\[\d+\]\s*$/.test(line) && !/^(\s*-\s*[^-]{0,40}){3,}$/.test(line))
    .join("\n")
    .replace(/\s*\[\d+\]/g, "");
}

// ─── The local index ────────────────────────────────────────────────────

export const INDEX_LIMITS = Object.freeze({ docs: 5000, chars: 6000 });

const tokens = (text) => (String(text ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && t.length < 40);

/** A full-text index of pages read, kept in a file: add, search (BM25 over title and text). */
export class LocalIndex {
  constructor(file, { limits = INDEX_LIMITS } = {}) {
    this.file = file;
    this.limits = limits;
    this.docs = new Map();
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const d of Array.isArray(j.docs) ? j.docs : []) {
        if (d && typeof d.url === "string") {
          this.docs.set(d.url, d);
        }
      }
    } catch {
      // none yet
    }
    this.dirty = false;
  }

  add({ url, title = "", text = "", site = null }) {
    if (!url) {
      return;
    }
    this.docs.delete(url);
    this.docs.set(url, { url, title: String(title).slice(0, 300), text: String(text).replace(/\s+/g, " ").slice(0, this.limits.chars), site, at: new Date().toISOString() });
    while (this.docs.size > this.limits.docs) {
      this.docs.delete(this.docs.keys().next().value);
    }
    this.dirty = true;
  }

  get size() {
    return this.docs.size;
  }

  save() {
    if (!this.dirty || !this.file) {
      return;
    }
    ensurePrivateDir(path.dirname(this.file));
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, docs: [...this.docs.values()] }), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.dirty = false;
  }

  /** The best `n` pages for a query: [{ title, url, snippet, score }]. */
  search(query, n = 5) {
    const q = [...new Set(tokens(query))].filter((t) => !STOP.has(t) && !LEGAL.has(t));
    if (!q.length || !this.docs.size) {
      return [];
    }
    const docs = [...this.docs.values()].map((d) => {
      const tt = tokens(d.title);
      const all = [...tt, ...tt, ...tokens(d.text)]; // the title counts twice
      const tf = new Map();
      for (const t of all) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      return { d, tf, len: all.length || 1 };
    });
    const N = docs.length;
    const avg = docs.reduce((a, x) => a + x.len, 0) / N;
    const df = new Map(q.map((t) => [t, docs.filter((x) => x.tf.has(t)).length]));
    const k1 = 1.2;
    const b = 0.75;
    const scored = docs.map((x) => {
      let s = 0;
      for (const t of q) {
        const f = x.tf.get(t) ?? 0;
        if (!f) {
          continue;
        }
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        s += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * x.len) / avg));
      }
      // Every word of the query in the page: ahead of pages with only some of them. A page with fewer
      // than 60% of the words is not a match (common words alone do not make a page relevant).
      const have = q.filter((t) => x.tf.has(t)).length;
      const all = have === q.length;
      return { x, s: have / q.length < 0.6 ? 0 : all ? s * 1.5 : s };
    });
    return scored
      .filter((r) => r.s > 0)
      .sort((a, b2) => b2.s - a.s)
      .slice(0, n)
      .map(({ x, s }) => ({ title: x.d.title || x.d.url, url: x.d.url, snippet: snippetOf(x.d.text, q), score: Number(s.toFixed(3)) }));
  }
}

/** Around the first query word in the text, at most 240 characters. */
function snippetOf(text, q) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of q) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) {
      at = i;
    }
  }
  const from = Math.max(0, at - 80);
  return `${from > 0 ? "…" : ""}${text.slice(from, from + 240).trim()}${from + 240 < text.length ? "…" : ""}`;
}

export const indexFile = (stateDir) => path.join(stateDir, "search", "index.json");

// ─── The crawler ────────────────────────────────────────────────────────

const INTERESTING = /\b(about|company|team|people|leadership|founders?|who-we-are|mission|products?|services?|solutions?|platform|technology|research|news|press|blog|careers|contact|customers|case-studies|docs|documentation|pricing)\b/i;
export const CRAWL = Object.freeze({ pagesPerSite: 8, delayMs: 1000, timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 });

/**
 * Reads sites politely: robots.txt first (cached per site), one page a second per site, public
 * addresses only, CrowdCode™'s own name. `request` is web.mjs httpGet; `toText(html, url)` gives
 * { title, text, links } (web.mjs htmlToText).
 */
export class Crawler {
  constructor({ request, toText, index = null, hostAllowed = () => true, transport = {}, crawl = CRAWL, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.request = request;
    this.toText = toText;
    this.index = index;
    this.hostAllowed = hostAllowed;
    this.transport = transport;
    this.crawl = crawl;
    this.sleep = sleep;
    this.robots = new Map(); // origin -> rules
    this.last = new Map(); // origin -> time of the last request
    this.crawled = new Set(); // origins crawled this session
  }

  async rulesOf(origin, signal, timeoutMs = this.crawl.timeoutMs) {
    if (this.robots.has(origin)) {
      return this.robots.get(origin);
    }
    let rules = { allow: [], disallow: [], delay: null };
    try {
      const r = await this.request(`${origin}/robots.txt`, { ...this.transport, timeoutMs, maxBytes: 512 * 1024, signal });
      if (r.status >= 200 && r.status < 300) {
        rules = parseRobots(r.body.toString("utf8"));
      } else if (r.status === 401 || r.status === 403) {
        rules = { allow: [], disallow: ["/"], delay: null }; // robots.txt itself refused: treated as "keep out"
      }
    } catch {
      // unreachable robots.txt: no rules (as crawlers do)
    }
    this.robots.set(origin, rules);
    return rules;
  }

  /** One page, if robots.txt allows it, at most one request a second per site: { url, status, html } or null. */
  async page(url, signal, { timeoutMs } = {}) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (!this.hostAllowed(u.hostname)) {
      return null;
    }
    const rules = await this.rulesOf(u.origin, signal, timeoutMs ?? this.crawl.timeoutMs);
    if (!robotsAllow(rules, `${u.pathname}${u.search}`)) {
      return null;
    }
    const wait = Math.max(this.crawl.delayMs, (rules.delay ?? 0) * 1000) - (Date.now() - (this.last.get(u.origin) ?? 0));
    if (wait > 0) {
      await this.sleep(wait);
    }
    this.last.set(u.origin, Date.now());
    const r = await this.request(url, { ...this.transport, timeoutMs: timeoutMs ?? this.crawl.timeoutMs, maxBytes: this.crawl.maxBytes, signal });
    const type = String(r.headers?.["content-type"] ?? "");
    if (r.status >= 400 || !/html/i.test(type)) {
      return { url: r.url ?? url, status: r.status, html: null };
    }
    return { url: r.url ?? url, status: r.status, html: r.body.toString("utf8") };
  }

  /** A site's own page: a search result ({ title, url, snippet }) when it exists, else null. Indexed. */
  async site(home, signal, { timeoutMs } = {}) {
    let p;
    try {
      p = await this.page(home, signal, { timeoutMs });
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      return null; // no such site (no address), refused, or too slow
    }
    if (!p?.html) {
      return null;
    }
    const { title, description } = pageSummary(p.html);
    this.indexPage(p.url, p.html, new URL(p.url).hostname);
    return { title: title || new URL(p.url).hostname, url: p.url, snippet: description, html: p.html };
  }

  indexPage(url, html, site = null) {
    if (!this.index) {
      return;
    }
    try {
      const t = this.toText(html, url);
      this.index.add({ url, title: t.title, text: cleanText(t.text), site });
    } catch {
      // unreadable page: not indexed
    }
  }

  /** The site's most telling pages (about, team, products, news ...), read one a second, into the index. */
  async crawlSite(home, html, signal, { onFirst = null, first = 2 } = {}) {
    const origin = new URL(home).origin;
    if (this.crawled.has(origin)) {
      return 0;
    }
    this.crawled.add(origin);
    let links = [];
    try {
      links = this.toText(html, home).links ?? [];
    } catch {
      return 0;
    }
    const same = [...new Set(links.filter((l) => {
      try {
        const u = new URL(l);
        return u.origin === origin && !u.search && !/\.(pdf|png|jpe?g|gif|svg|zip|mp4|webp|ico|css|js)$/i.test(u.pathname) && u.pathname !== "/";
      } catch {
        return false;
      }
    }).map((l) => l.replace(/#.*$/, "")))];
    const picked = [...same.filter((l) => INTERESTING.test(new URL(l).pathname)), ...same.filter((l) => !INTERESTING.test(new URL(l).pathname))].slice(0, this.crawl.pagesPerSite);
    let n = 0;
    for (const l of picked) {
      if (signal?.aborted) {
        break;
      }
      try {
        const p = await this.page(l, signal);
        if (p?.html) {
          this.indexPage(p.url, p.html, new URL(origin).hostname);
          n++;
          if (n === first) {
            onFirst?.();
          }
        }
      } catch {
        // skipped
      }
    }
    this.index?.save();
    return n;
  }
}

/**
 * The websites a query is about: the domains it writes out, and for each name in it, the official
 * websites Wikidata records and the domains the Certificate Transparency logs hold (each kept only if
 * its page names it). No domain ending is guessed. Each site found is crawled politely; with
 * `background: false` the crawl is waited for (its pages are in the index when this returns).
 * Returns [{ title, url, snippet, source: "site" }].
 */
export async function discoverSites(query, crawler, { signal, background = true, records = true, code = false } = {}) {
  const homes = candidateSites(query).map((url) => ({ url, name: null, via: "named" }));
  if (records && asksAboutNames(query, { code })) {
    const opts = { request: crawler.request, transport: crawler.transport, signal };
    const names = namesIn(query).filter((n) => n.length >= 3).slice(0, 4);
    const lookups = await Promise.all(
      names.map(async (name) => {
        const [wd, ct] = await Promise.all([
          crawler.hostAllowed("www.wikidata.org") ? wikidataSites(name, opts).catch(() => []) : [],
          crawler.hostAllowed("crt.sh") ? certificateSites(name, opts).catch(() => []) : [],
        ]);
        const known = [...wd.map((w) => ({ url: w.url, name, via: "Wikidata" })), ...ct.map((d) => ({ url: `https://${d}/`, name, via: "certificates" }))];
        // Unknown to the records: the usual endings are tried, each checked against its own page.
        return known.length ? known : guessedSites(name).map((url) => ({ url, name, via: "guess" }));
      }),
    );
    for (const h of lookups.flat()) {
      if (!homes.some((x) => x.url.replace(/\/$/, "") === h.url.replace(/\/$/, ""))) {
        homes.push(h);
      }
    }
  }
  const found = [];
  const queue = [...homes.slice(0, MAX_CANDIDATES)];
  const workers = Array.from({ length: Math.min(24, queue.length) }, async () => {
    while (queue.length) {
      const h = queue.shift();
      const r = await crawler.site(h.url, signal, { timeoutMs: h.via === "guess" ? 5000 : undefined }).catch(() => null);
      // A domain from the certificate logs counts only if its own page names what was asked about.
      if (r && !parkedPage(r.html) && ((h.via !== "certificates" && h.via !== "guess") || pageNames(r.html, h.name))) {
        found.push({ home: h, ...r });
      }
    }
  });
  await Promise.all(workers);
  found.sort((a, b) => homes.indexOf(a.home) - homes.indexOf(b.home));
  const seen = new Set();
  const results = [];
  const crawls = [];
  for (const f of found) {
    const key = f.url.replace(/\/$/, "");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    results.push({ title: f.title, url: f.url, snippet: f.snippet, source: "site" });
    // The search waits for each site's first two telling pages (about, company ...), at most 6 s;
    // the rest of the crawl goes on in the background, for later searches.
    let firstDone;
    const firstPages = new Promise((r) => {
      firstDone = r;
    });
    const all = crawler.crawlSite(f.url, f.html, signal, { onFirst: () => firstDone() }).catch(() => 0);
    all.finally(() => firstDone());
    crawls.push(background === "all" ? all : firstPages);
  }
  if (!background || background === "all") {
    await Promise.race([Promise.all(crawls), new Promise((r) => setTimeout(r, background === "all" ? 120_000 : 6000).unref?.())]);
  }
  crawler.index?.save();
  return results;
}

/** Mwmbl's answer (a non-profit open web index): [{ url, title: [{ value }], extract: [{ value }] }]. */
export function parseMwmbl(text) {
  const j = JSON.parse(text);
  if (!Array.isArray(j)) {
    throw new Error("not Mwmbl's result list");
  }
  const join = (parts) => (Array.isArray(parts) ? parts.map((p) => p?.value ?? "").join("") : String(parts ?? "")).replace(/\s+/g, " ").trim();
  return j.filter((r) => typeof r?.url === "string").map((r) => ({ title: join(r.title), url: r.url, snippet: join(r.extract) }));
}
