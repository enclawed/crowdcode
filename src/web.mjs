// CrowdCode™'s web tools (web_search, web_fetch): the transport, the page reader and the
// search providers. Node built-ins only.
//
// Who decides: Enclawed. A web_fetch runs only after the engine allowed the fetch event
// (tools.mjs preActionEventOf: kind "fetch", event.url the URL), and every redirect hop is
// decided as a fetch of its own before it is followed. A web_search is kind "search" (the
// query goes to the search provider CrowdCode™ is configured with, not to a host the model
// chooses: DuckDuckGo, then keyless public APIs when it refuses, or the person's SearXNG).
// An organization's enforced host allowlist is Enclawed's rule and wins over everything here
// (the engine denies a fetch of a host it does not list; a search source whose host it does
// not list is skipped below).
//
// The egress guard: when the policy gates hosts, CrowdCode™ installs Enclawed's egress guard
// on globalThis.fetch (engine.mjs gateNetwork). These tools do not use globalThis.fetch: they
// use node:http and node:https directly, so they can connect to the one address they checked
// (no DNS rebinding between the check and the connection) and so they never send cookies or
// credentials. That is not a way around the guard: the decision for each URL and each
// redirect hop is the engine's, and a gated policy's allowlist is the engine's rule for kind
// "fetch" (deny any host not listed), applied before anything here runs.
//
// What this module adds on its own, whatever the engine allowed:
// - http: and https: only, GET only (POST only for the DuckDuckGo search), no
//   cookies, no Authorization, no user or password in a URL: no credential is ever sent;
// - public addresses only: every address the host resolves to must be public (no loopback,
//   private, link-local, CGNAT, multicast, documentation, ... and no IPv6 form that embeds
//   such an IPv4 address), and the connection goes to the checked address, with TLS SNI and
//   certificate validation for the host name; local names (localhost, *.local, *.internal,
//   *.home.arpa, single-label names) are refused before any lookup;
// - limits: 5 redirects, 20 s per hop, 5 MB per response (compressed and decompressed),
//   20000 characters returned per call.

import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { Crawler, LocalIndex, cleanText, discoverSites, indexFile, parseMwmbl } from "./search-engine.mjs";
import zlib from "node:zlib";

const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  } catch {
    return "0";
  }
})();

export const USER_AGENT = `CrowdCode/${VERSION} (+https://enclawed.com/crowdcode/)`;
export const LIMITS = Object.freeze({ redirects: 5, timeoutMs: 20_000, maxBytes: 5 * 1024 * 1024, maxChars: 20_000, shownLinks: 100, numberedLinks: 1000, retrieved: 50_000, cachedPages: 8, cacheMs: 10 * 60_000 });
const ACCEPT = "text/html, application/xhtml+xml, text/plain, application/json, */*;q=0.5";

// ─── URLs ───────────────────────────────────────────────────────────────

/**
 * The WHATWG form Enclawed compares URLs in (adapter person-urls.ts normalizePersonUrl:
 * http(s) only, no user or password, fragment removed), or null. Kept identical to the
 * framework's own; the framework's is used when it exports one (webState).
 */
export function normalizeUrl(url) {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) {
    return null;
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) {
    return null;
  }
  u.hash = "";
  return u.href;
}

/** The http(s) URLs a person's text names, normalized (as the framework's personUrlsOf). */
export function urlsInText(text, normalize = normalizeUrl) {
  if (typeof text !== "string") {
    return [];
  }
  const out = [];
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const n = normalize(m[0].replace(/[.,;:!?)\]}]+$/, ""));
    if (n && !out.includes(n)) {
      out.push(n);
    }
  }
  return out;
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

/** A URL the transport may request: { url, host, ip } (ip: the literal address, or null). Throws with the reason. */
export function checkUrl(input) {
  let u;
  try {
    u = input instanceof URL ? new URL(input.href) : new URL(String(input));
  } catch {
    throw new Error(`not a URL: ${String(input).slice(0, 200)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`only http and https URLs are fetched, not ${u.protocol.replace(/:$/, "")}`);
  }
  if (u.username || u.password) {
    throw new Error("a URL with a user name or password is not fetched");
  }
  u.hash = "";
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const ip = net.isIP(host) ? host : null;
  if (!ip) {
    const name = host.replace(/\.$/, "");
    if (!name || name === "localhost" || LOCAL_SUFFIXES.some((s) => name.endsWith(s)) || !name.includes(".")) {
      throw new Error(`${host} is a local name; only public hosts are fetched`);
    }
  }
  return { url: u, host, ip };
}

// ─── Public addresses ───────────────────────────────────────────────────

/** An IPv4 address as a 32-bit number, or null. */
function v4Number(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) {
    return null;
  }
  const p = m.slice(1).map(Number);
  return p.some((x) => x > 255) ? null : ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

// [network, prefix length] of every IPv4 range that is not public.
const V4_NOT_PUBLIC = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["255.255.255.255", 32],
].map(([a, len]) => [v4Number(a), len === 0 ? 0 : (~0 << (32 - len)) >>> 0]);

function v4NumberPublic(n) {
  return !V4_NOT_PUBLIC.some(([net4, mask]) => ((n & mask) >>> 0) === net4);
}

/** An IPv6 address as eight 16-bit numbers (an IPv4 tail and a zone allowed), or null. */
export function parseIPv6(s) {
  let t = String(s).toLowerCase();
  if (t.startsWith("[") && t.endsWith("]")) {
    t = t.slice(1, -1);
  }
  t = t.replace(/%.*$/, "");
  if (!net.isIPv6(t)) {
    return null;
  }
  let tail = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(t);
  if (v4) {
    const n = v4Number(v4[1]);
    if (n === null) {
      return null;
    }
    tail = [n >>> 16, n & 0xffff];
    t = t.slice(0, -v4[1].length);
    if (t.endsWith(":") && !t.endsWith("::")) {
      t = t.slice(0, -1);
    }
  }
  const want = 8 - tail.length;
  const hex = (part) => (part === "" ? [] : part.split(":").map((h) => parseInt(h, 16)));
  let words;
  if (t.includes("::")) {
    const [a, b] = t.split("::");
    const left = hex(a);
    const right = hex(b);
    words = [...left, ...new Array(want - left.length - right.length).fill(0), ...right];
  } else {
    words = hex(t);
  }
  words = [...words, ...tail];
  return words.length === 8 && words.every((w) => Number.isInteger(w) && w >= 0 && w <= 0xffff) ? words : null;
}

const v4Of = (hi, lo) => ((hi << 16) | lo) >>> 0;

function v6Public(w) {
  const zero = (from, to) => w.slice(from, to).every((x) => x === 0);
  // ::/96 (::, ::1 and the old IPv4-compatible form) and ::ffff:0:0/96 (IPv4-mapped): the IPv4 address decides.
  if (zero(0, 6) || (zero(0, 5) && w[5] === 0xffff)) {
    return v4NumberPublic(v4Of(w[6], w[7]));
  }
  // ::ffff:0:a.b.c.d (SIIT, ::ffff:0:0:0/96): the same.
  if (zero(0, 4) && w[4] === 0xffff && w[5] === 0) {
    return v4NumberPublic(v4Of(w[6], w[7]));
  }
  if (w[0] === 0x64 && w[1] === 0xff9b) {
    // 64:ff9b::/96 (NAT64): the embedded IPv4 address decides.
    if (zero(2, 6)) {
      return v4NumberPublic(v4Of(w[6], w[7]));
    }
    // 64:ff9b:1::/48 (local-use NAT64): only the /96 layout is read (the IPv4 address in the
    // last 32 bits); any other layout is refused, since where its IPv4 address sits is not known.
    if (w[2] === 1) {
      return zero(3, 6) && v4NumberPublic(v4Of(w[6], w[7]));
    }
  }
  // 2002::/16 (6to4): the IPv4 address in bits 16-47 decides.
  if (w[0] === 0x2002) {
    return v4NumberPublic(v4Of(w[1], w[2]));
  }
  if ((w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00) {
    return false; // unique local, link-local, the old site-local, multicast
  }
  if (w[0] === 0x2001 && w[1] === 0x0db8) {
    return false; // documentation
  }
  if (w[0] === 0x2001 && w[1] === 0) {
    return false; // Teredo (its client address is hidden): refused as well
  }
  if (w[0] === 0x0100 && zero(1, 4)) {
    return false; // 100::/64, discard-only
  }
  return true;
}

/** Whether an IP address (v4 or v6, as text) is a public address CrowdCode™ may connect to. */
export function isPublicAddress(address) {
  const a = String(address ?? "").trim();
  const n4 = v4Number(a);
  if (n4 !== null) {
    return v4NumberPublic(n4);
  }
  const w = parseIPv6(a);
  return w ? v6Public(w) : false;
}

/**
 * The address to connect to for a checked URL: every address the host resolves to must
 * pass `allowAddress` (default isPublicAddress; tests inject another), else it throws.
 */
export async function resolveChecked({ host, ip }, { allowAddress = isPublicAddress, lookup = dns.promises.lookup } = {}) {
  const list = ip ? [{ address: ip, family: net.isIP(ip) }] : await lookup(host, { all: true, verbatim: true });
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error(`${host} has no address`);
  }
  const bad = list.find((x) => !allowAddress(x.address));
  if (bad) {
    throw new Error(`${host} resolves to ${bad.address}, which is not a public address; only public addresses are fetched`);
  }
  return { address: list[0].address, family: list[0].family === 6 || net.isIPv6(list[0].address) ? 6 : 4 };
}

// ─── Transport ──────────────────────────────────────────────────────────

const humanSize = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`);

/** One request to one checked address: { status, headers, body }. */
function requestOnce(target, addr, { method, headers, body, timeoutMs, maxBytes, signal }) {
  const { url, host, ip } = target;
  const mod = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (err, value) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        err ? reject(err) : resolve(value);
      }
    };
    const req = mod.request({
      protocol: url.protocol,
      hostname: ip ? addr.address : host,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method,
      // The connection goes to the address that was checked, whatever DNS says now.
      lookup: (_name, opts, cb) => (opts?.all ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family)),
      family: addr.family,
      // TLS: SNI and the certificate check are for the host name (an IP literal has no SNI).
      ...(url.protocol === "https:" && !ip ? { servername: host } : {}),
      agent: false,
      headers: { Host: url.host, ...headers },
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`no complete answer from ${url.host} within ${Math.round(timeoutMs / 1000)} s`));
    }, timeoutMs);
    const onAbort = () => req.destroy(new Error("interrupted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => finish(err));
    req.on("response", (res) => {
      const len = Number(res.headers["content-length"]);
      if (Number.isFinite(len) && len > maxBytes) {
        req.destroy();
        finish(new Error(`the response is ${humanSize(len)}, more than the ${humanSize(maxBytes)} fetched`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy();
          finish(new Error(`the response is more than the ${humanSize(maxBytes)} fetched`));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => finish(null, { status: res.statusCode ?? 0, statusText: res.statusMessage ?? "", headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", (err) => finish(err));
      res.on("aborted", () => finish(new Error("the connection closed before the response was complete")));
    });
    if (body) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

/** A response body decompressed as its Content-Encoding says, at most `maxBytes`. */
export function decodeContent(buf, encoding, maxBytes = LIMITS.maxBytes) {
  const enc = String(encoding ?? "identity").toLowerCase().trim();
  const opts = { maxOutputLength: maxBytes };
  try {
    if (enc === "" || enc === "identity") {
      return buf;
    }
    if (enc === "gzip" || enc === "x-gzip") {
      return zlib.gunzipSync(buf, opts);
    }
    if (enc === "br") {
      return zlib.brotliDecompressSync(buf, opts);
    }
    if (enc === "deflate") {
      // Usually zlib-wrapped; some servers send raw deflate.
      const zlibHeader = buf.length >= 2 && (buf[0] & 0x0f) === 8 && ((buf[0] << 8) | buf[1]) % 31 === 0;
      return zlibHeader ? zlib.inflateSync(buf, opts) : zlib.inflateRawSync(buf, opts);
    }
  } catch (err) {
    if (err instanceof RangeError || err.code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error(`the response is more than the ${humanSize(maxBytes)} fetched, uncompressed`);
    }
    throw new Error(`the response could not be decompressed (${enc}): ${err.message}`);
  }
  throw new Error(`the response uses an encoding CrowdCode™ does not read (${enc})`);
}

/**
 * GET (or the search provider's POST) a URL: checked, public addresses only, redirects
 * followed by hand (each one through `decideRedirect(url)`, which throws to refuse it).
 * Returns { url, status, statusText, headers, body, redirects }.
 */
export async function httpGet(input, { method = "GET", body = null, contentType = null, decideRedirect = null, allowAddress = isPublicAddress, lookup = dns.promises.lookup, timeoutMs = LIMITS.timeoutMs, maxBytes = LIMITS.maxBytes, maxRedirects = LIMITS.redirects, signal } = {}) {
  let target = checkUrl(input);
  const redirects = [];
  for (let hop = 0; ; hop++) {
    const addr = await resolveChecked(target, { allowAddress, lookup });
    const headers = { "User-Agent": USER_AGENT, Accept: ACCEPT, "Accept-Encoding": "gzip, deflate, br", ...(body ? { "Content-Type": contentType ?? "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)) } : {}) };
    const res = await requestOnce(target, addr, { method, headers, body, timeoutMs, maxBytes, signal });
    const location = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.status) && typeof location === "string" && location) {
      if (hop >= maxRedirects) {
        throw new Error(`more than ${maxRedirects} redirects (the last one to ${location.slice(0, 300)})`);
      }
      let next;
      try {
        next = new URL(location, target.url);
      } catch {
        throw new Error(`the redirect goes to something that is not a URL: ${location.slice(0, 300)}`);
      }
      next.hash = "";
      const checked = checkUrl(next);
      if (decideRedirect) {
        await decideRedirect(checked.url.href);
      }
      redirects.push(checked.url.href);
      target = checked;
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = null;
      }
      continue;
    }
    return { url: target.url.href, status: res.status, statusText: res.statusText, headers: res.headers, body: decodeContent(res.body, res.headers["content-encoding"], maxBytes), redirects };
  }
}

// ─── Text of a response ─────────────────────────────────────────────────

const TEXT_APP = /^application\/(?:json|[\w.+-]+\+json|xml|[\w.+-]+\+xml|javascript|x-javascript|ecmascript|x-yaml|yaml|toml|x-sh|x-www-form-urlencoded|sql|graphql)$/;

/** The kind of a response: "html", "json", "text", or null (not text). */
export function kindOf(contentType, body) {
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === "text/html" || type === "application/xhtml+xml") {
    return "html";
  }
  if (type === "application/json" || /^application\/[\w.+-]+\+json$/.test(type)) {
    return "json";
  }
  if (type.startsWith("text/") || TEXT_APP.test(type)) {
    return "text";
  }
  if (type === "") {
    // No type: text when it looks like text (no NUL byte, valid UTF-8).
    const head = body.subarray(0, 8000);
    if (head.includes(0)) {
      return null;
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(head.subarray(0, Math.max(0, head.length - 4)));
    } catch {
      return null;
    }
    return /^\s*<(?:!doctype html|html|head|body)\b/i.test(head.toString("latin1")) ? "html" : "text";
  }
  return null;
}

/** The body as text: the charset of the Content-Type (or an HTML meta charset), UTF-8 by default. */
export function decodeText(body, contentType, kind = "text") {
  let charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(String(contentType ?? ""))?.[1];
  if (!charset && kind === "html") {
    charset = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(body.subarray(0, 2048).toString("latin1"))?.[1];
  }
  let dec;
  try {
    dec = new TextDecoder(charset ? charset.toLowerCase() : "utf-8");
  } catch {
    dec = new TextDecoder("utf-8");
  }
  return dec.decode(body);
}

// ─── HTML ───────────────────────────────────────────────────────────────

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›", bull: "•", middot: "·", times: "×", divide: "÷", deg: "°",
  plusmn: "±", para: "¶", sect: "§", cent: "¢", pound: "£", euro: "€", yen: "¥", curren: "¤", larr: "←", rarr: "→",
  uarr: "↑", darr: "↓", harr: "↔", lArr: "⇐", rArr: "⇒", hArr: "⇔", le: "≤", ge: "≥", ne: "≠", minus: "−", asymp: "≈",
  infin: "∞", sum: "∑", prod: "∏", radic: "√", shy: "", zwj: "\u200d", zwnj: "\u200c", thinsp: "\u2009", ensp: "\u2002",
  emsp: "\u2003", frac12: "½", frac14: "¼", frac34: "¾", sup1: "¹", sup2: "²", sup3: "³", micro: "µ", iexcl: "¡",
  iquest: "¿", dagger: "†", Dagger: "‡", permil: "‰", prime: "′", Prime: "″", check: "✓", alpha: "α", beta: "β",
  gamma: "γ", delta: "δ", lambda: "λ", mu: "μ", pi: "π", sigma: "σ", omega: "ω", Delta: "Δ", Omega: "Ω",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç", egrave: "è",
  eacute: "é", ecirc: "ê", euml: "ë", igrave: "ì", iacute: "í", icirc: "î", iuml: "ï", ntilde: "ñ", ograve: "ò",
  oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø", ugrave: "ù", uacute: "ú", ucirc: "û", uuml: "ü",
  yacute: "ý", yuml: "ÿ", szlig: "ß", Agrave: "À", Aacute: "Á", Acirc: "Â", Auml: "Ä", Aring: "Å", AElig: "Æ",
  Ccedil: "Ç", Eacute: "É", Egrave: "È", Ntilde: "Ñ", Oacute: "Ó", Ouml: "Ö", Oslash: "Ø", Uacute: "Ú", Uuml: "Ü",
};
// Named references a page may write without the semicolon (the common legacy ones).
const LEGACY = new Set(["amp", "lt", "gt", "quot", "nbsp", "copy", "reg"]);
// The Windows-1252 meanings of numeric references 128-159, as browsers read them.
const C1 = { 128: 0x20ac, 130: 0x201a, 131: 0x0192, 132: 0x201e, 133: 0x2026, 134: 0x2020, 135: 0x2021, 136: 0x02c6, 137: 0x2030, 138: 0x0160, 139: 0x2039, 140: 0x0152, 142: 0x017d, 145: 0x2018, 146: 0x2019, 147: 0x201c, 148: 0x201d, 149: 0x2022, 150: 0x2013, 151: 0x2014, 152: 0x02dc, 153: 0x2122, 154: 0x0161, 155: 0x203a, 156: 0x0153, 158: 0x017e, 159: 0x0178 };

/** Character references decoded (numeric, and the common named ones). In an attribute, a legacy name followed by = or a letter stays as written. */
export function decodeEntities(s, { attribute = false } = {}) {
  return String(s).replace(/&(#[0-9]{1,8}|#[xX][0-9a-fA-F]{1,7}|[A-Za-z][A-Za-z0-9]{0,31})(;?)/g, (whole, ref, semi, offset, all) => {
    if (ref[0] === "#") {
      let cp = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      cp = C1[cp] ?? cp;
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return "\ufffd";
      }
      return String.fromCodePoint(cp);
    }
    if (!Object.hasOwn(NAMED, ref)) {
      return whole;
    }
    if (!semi) {
      if (!LEGACY.has(ref)) {
        return whole;
      }
      if (attribute && /[=A-Za-z0-9]/.test(all[offset + whole.length] ?? "")) {
        return whole;
      }
    }
    return NAMED[ref];
  });
}

// Elements whose content is raw text (not parsed as tags).
const RAW = new Set(["script", "style", "textarea", "title", "xmp", "noscript", "iframe", "noembed", "noframes"]);
const MAX_TAG = 16 * 1024;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr", "keygen"]);

/** HTML as tokens: { type: "start", name, attrs, selfClose } | { type: "end", name } | { type: "text", text } | { type: "raw", name, text }. */
export function tokenize(html) {
  const tokens = [];
  const n = html.length;
  let i = 0;
  let textStart = 0;
  const flush = (end) => {
    if (end > textStart) {
      tokens.push({ type: "text", text: html.slice(textStart, end) });
    }
  };
  // Every scan is bounded (a tag of at most MAX_TAG characters, each closing searched for once
  // from where it may start), so no page makes the reader quadratic.
  const nameAt = /[A-Za-z][A-Za-z0-9:-]*/y;
  // Characters scanned looking for tags' ends, all told: past it, the rest of a page so
  // malformed is left as text.
  let budget = 40_000_000;
  while (i < n && budget > 0) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      break;
    }
    const c = html[lt + 1];
    // Comments, CDATA, doctypes and processing instructions: dropped.
    let skipTo = -1;
    if (html.startsWith("<!--", lt)) {
      const e = html.indexOf("-->", lt + 4);
      skipTo = e < 0 ? n : e + 3;
    } else if (html.startsWith("<![CDATA[", lt)) {
      const e = html.indexOf("]]>", lt + 9);
      skipTo = e < 0 ? n : e + 3;
    } else if (c === "!" || c === "?") {
      const e = html.indexOf(">", lt + 2);
      skipTo = e < 0 ? n : e + 1;
    }
    if (skipTo >= 0) {
      flush(lt);
      i = textStart = skipTo;
      continue;
    }
    const closing = c === "/";
    nameAt.lastIndex = lt + (closing ? 2 : 1);
    const m = nameAt.exec(html);
    if (!m) {
      i = lt + 1; // a "<" that starts no tag is text
      continue;
    }
    // The tag's end: the first ">" outside a quoted attribute value, within MAX_TAG characters.
    let j = nameAt.lastIndex;
    const limit = Math.min(n, j + MAX_TAG);
    let quote = "";
    let afterEquals = false;
    for (; j < limit; j++) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) {
          quote = "";
        }
      } else if (ch === ">") {
        break;
      } else if ((ch === '"' || ch === "'") && afterEquals) {
        quote = ch;
      } else if (ch === "=") {
        afterEquals = true;
        continue;
      }
      if (!quote && ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r" && ch !== "\f") {
        afterEquals = false;
      }
    }
    budget -= j - lt;
    if (j >= limit || html[j] !== ">") {
      i = lt + 1; // no end within reach: text
      continue;
    }
    flush(lt);
    i = textStart = j + 1;
    const name = m[0].toLowerCase();
    if (closing) {
      tokens.push({ type: "end", name });
      continue;
    }
    const rawAttrs = html.slice(nameAt.lastIndex, j);
    const attrs = {};
    for (const a of rawAttrs.matchAll(/([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const k = a[1].toLowerCase();
      if (!Object.hasOwn(attrs, k)) {
        attrs[k] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "", { attribute: true });
      }
    }
    const selfClose = /\/\s*$/.test(rawAttrs);
    tokens.push({ type: "start", name, attrs, selfClose });
    if (RAW.has(name) && !selfClose) {
      // Raw text up to the element's own end tag (or the end of the page).
      const close = new RegExp(`</${name}(?=[\\s/>])[^>]{0,1024}>`, "ig");
      close.lastIndex = i;
      const e = close.exec(html);
      tokens.push({ type: "raw", name, text: html.slice(i, e ? e.index : n) });
      tokens.push({ type: "end", name });
      i = textStart = e ? close.lastIndex : n;
    }
  }
  flush(n);
  return tokens;
}

const classes = (t) => String(t.attrs?.class ?? "").split(/\s+/).filter(Boolean);

/** The index of the end token matching the start token at `i` (same name, nesting counted), or tokens.length. */
function matchingEnd(tokens, i) {
  const name = tokens[i].name;
  if (tokens[i].selfClose || VOID.has(name)) {
    return i;
  }
  let depth = 0;
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.type === "start" && t.name === name && !t.selfClose) {
      depth++;
    } else if (t.type === "end" && t.name === name && --depth === 0) {
      return j;
    }
  }
  return tokens.length;
}

/** The text inside tokens [from, to), whitespace collapsed. */
function textBetween(tokens, from, to) {
  let s = "";
  for (let j = from; j < to; j++) {
    const t = tokens[j];
    if (t.type === "text") {
      s += decodeEntities(t.text);
    } else if (t.type === "start" && t.name === "br") {
      s += " ";
    }
  }
  return s.replace(/\s+/g, " ").trim();
}

const SKIP = new Set(["script", "style", "noscript", "svg", "template", "head", "iframe", "object", "canvas", "select", "math", "noembed", "noframes", "textarea", "dialog"]);
const BLOCK2 = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "blockquote", "table", "ul", "ol", "dl", "figure", "hr", "section", "article", "header", "footer", "nav", "aside", "main", "form", "fieldset", "details", "address"]);
const BLOCK1 = new Set(["div", "li", "dt", "dd", "tr", "br", "figcaption", "summary", "caption", "legend", "option", "center", "label"]);

/**
 * A page's readable text: { title, text, links } with links as `text [n]` in the text and
 * `links[n-1]` the URL (resolved against <base href> and the page's URL, http(s) only,
 * fragment removed, normalized). Uses main, else the articles, else body.
 */
export function htmlToText(html, pageUrl, { normalize = normalizeUrl, maxLinks = LIMITS.numberedLinks, markers = false } = {}) {
  const tokens = tokenize(html);
  let title = "";
  let base = pageUrl;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!title && t.type === "raw" && t.name === "title") {
      title = decodeEntities(t.text).replace(/\s+/g, " ").trim();
    }
    if (t.type === "start" && t.name === "base" && base === pageUrl && t.attrs.href) {
      try {
        const b = new URL(t.attrs.href, pageUrl);
        if (b.protocol === "http:" || b.protocol === "https:") {
          base = b.href;
        }
      } catch {
        /* not a URL: the page's own */
      }
    }
  }
  // The region: the first main, else from the first article to the end of the last, else body, else all.
  let from = 0;
  let to = tokens.length;
  const mainAt = tokens.findIndex((t) => t.type === "start" && t.name === "main");
  const articles = tokens.map((t, i) => (t.type === "start" && t.name === "article" ? i : -1)).filter((i) => i >= 0);
  const bodyAt = tokens.findIndex((t) => t.type === "start" && t.name === "body");
  if (mainAt >= 0) {
    [from, to] = [mainAt + 1, matchingEnd(tokens, mainAt)];
  } else if (articles.length) {
    [from, to] = [articles[0], Math.min(tokens.length, matchingEnd(tokens, articles.at(-1)) + 1)];
  } else if (bodyAt >= 0) {
    from = bodyAt + 1;
  }

  const links = [];
  const linkNo = new Map();
  const pageKey = normalize(pageUrl);
  // The text so far, as pieces (no regular expression or index over the whole of it, which
  // would make a large page quadratic), and its last character.
  const parts = [];
  let last = "";
  const push = (x) => {
    if (x) {
      parts.push(x);
      last = x[x.length - 1];
    }
  };
  const trimEnd = () => {
    while (parts.length) {
      const p = parts[parts.length - 1];
      const t = p.replace(/[ \t]+$/, "");
      if (t) {
        parts[parts.length - 1] = t;
        break;
      }
      parts.pop();
    }
    last = parts.length ? parts[parts.length - 1].at(-1) : "";
  };
  let newlines = 0; // newlines owed before the next text
  let space = false; // a space owed before the next text
  let prefix = ""; // a heading or list marker for the next text
  const lists = []; // list nesting
  let pre = 0;
  let preFirst = false;
  // A link's number: `[n]`, or (for renderPage) a marker no page text contains, so the numbers
  // of the part shown can be told from brackets the page writes itself.
  const mark = (n) => (markers ? `\u0001${n}\u0002` : `[${n}]`);
  let anchor = null; // { n, hasText }
  const owe = (n) => {
    newlines = Math.max(newlines, n);
  };
  const write = (s) => {
    if (!s) {
      return;
    }
    if (parts.length && newlines) {
      trimEnd();
      push("\n".repeat(newlines));
    }
    if (newlines || !parts.length) {
      push(prefix);
      prefix = "";
    } else if (space && !/\s/.test(last)) {
      push(" ");
    }
    newlines = 0;
    space = false;
    push(s);
  };
  const text = (s) => {
    s = s.replace(/[\u0001\u0002]/g, "");
    if (pre) {
      // The newline right after <pre> is not part of its text.
      write(preFirst ? s.replace(/^\r?\n/, "") : s);
      preFirst = false;
      return;
    }
    const lead = /^\s/.test(s);
    const trail = /\s$/.test(s);
    const body = s.replace(/\s+/g, " ").trim();
    if (lead) {
      space = true;
    }
    if (body) {
      write(body);
      if (anchor) {
        anchor.hasText = true;
      }
    }
    if (trail) {
      space = true;
    }
  };
  const closeAnchor = () => {
    if (anchor) {
      if (anchor.n) {
        space = space || anchor.hasText;
        write(mark(anchor.n));
      }
      anchor = null;
    }
  };
  for (let i = from; i < to; i++) {
    const t = tokens[i];
    if (t.type === "text") {
      text(decodeEntities(t.text));
      continue;
    }
    if (t.type === "raw") {
      continue;
    }
    const name = t.name;
    if (t.type === "start") {
      if (SKIP.has(name) && !t.selfClose && !RAW.has(name)) {
        // Skipped with its content (head also ends where body starts).
        let j = i + 1;
        let depth = 1;
        for (; j < to; j++) {
          const u = tokens[j];
          if (name === "head" && u.type === "start" && u.name === "body") {
            j--;
            break;
          }
          if (u.type === "start" && u.name === name && !u.selfClose) {
            depth++;
          } else if (u.type === "end" && u.name === name && --depth === 0) {
            break;
          }
        }
        i = j;
        continue;
      }
      if (/^h[1-6]$/.test(name)) {
        owe(2);
        prefix = `${"#".repeat(Number(name[1]))} `;
      } else if (name === "li") {
        owe(1);
        prefix = `${"  ".repeat(Math.max(0, lists.length - 1))}- `;
      } else if (name === "ul" || name === "ol") {
        lists.push(name);
        owe(lists.length > 1 ? 1 : 2);
      } else if (name === "pre") {
        owe(2);
        write("```");
        owe(1);
        pre++;
        preFirst = true;
      } else if (name === "br") {
        if (pre) {
          write("\n");
        } else {
          newlines = Math.min(2, newlines + 1);
        }
      } else if (name === "hr") {
        owe(2);
        write("---");
        owe(2);
      } else if (name === "td" || name === "th") {
        if (parts.length && last !== "\n" && !newlines) {
          write(" | ");
        }
      } else if (name === "img" && anchor && t.attrs.alt) {
        text(` ${t.attrs.alt} `);
      } else if (name === "a") {
        closeAnchor();
        let n = 0;
        const href = t.attrs.href;
        // A fragment-only link points into this same page (whatever <base> says): not a link to follow.
        if (href !== undefined && !href.trim().startsWith("#")) {
          let u = null;
          try {
            u = normalize(new URL(href.trim(), base).href);
          } catch {
            u = null;
          }
          if (u && u !== pageKey) {
            n = linkNo.get(u) ?? 0;
            if (!n && links.length < maxLinks) {
              links.push(u);
              n = links.length;
              linkNo.set(u, n);
            }
          }
        }
        anchor = { n, hasText: false };
      } else if (BLOCK2.has(name)) {
        owe(2);
      } else if (BLOCK1.has(name)) {
        owe(1);
      }
      continue;
    }
    // End tags.
    if (name === "a") {
      closeAnchor();
    } else if (/^h[1-6]$/.test(name) || name === "p" || name === "blockquote" || name === "table") {
      prefix = "";
      owe(2);
    } else if (name === "ul" || name === "ol") {
      lists.pop();
      owe(lists.length ? 1 : 2);
    } else if (name === "pre") {
      if (pre) {
        pre--;
        if (last !== "\n") {
          write("\n");
        }
        push("```");
        owe(2);
      }
    } else if (BLOCK2.has(name)) {
      owe(2);
    } else if (BLOCK1.has(name)) {
      owe(1);
    }
  }
  closeAnchor();
  const textOut = parts
    .join("")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text: textOut, links };
}

// ─── Fetch: the tool's result ───────────────────────────────────────────

/** A response as what web_fetch shows: { text, links } (links: the ones the text shows), or throws for a non-text page. */
export function renderPage(res, { start = 0, maxChars = LIMITS.maxChars, shownLinks = LIMITS.shownLinks, normalize = normalizeUrl } = {}) {
  const type = String(res.headers?.["content-type"] ?? "");
  const kind = kindOf(type, res.body);
  if (!kind) {
    throw new Error(`not a text page (${type.split(";")[0].trim() || "unknown type"}, ${humanSize(res.body.length)})`);
  }
  let title = "";
  let body;
  let links = [];
  const raw = decodeText(res.body, type, kind);
  if (kind === "html") {
    ({ title, text: body, links } = htmlToText(raw, res.url, { normalize, markers: true }));
  } else if (kind === "json") {
    try {
      body = JSON.stringify(JSON.parse(raw), null, 2);
    } catch {
      body = raw;
    }
  } else {
    body = raw;
  }
  const total = body.length;
  const from = Math.max(0, Math.min(Number.isInteger(start) && start > 0 ? start : 0, total));
  const end = Math.min(total, from + maxChars);
  // The links whose numbers this part of the page shows (at most `shownLinks`); a marker cut
  // at either edge of the part is left out.
  const shown = [];
  const slice = body
    .slice(from, end)
    .replace(/^\d*\u0002/, "")
    .replace(/\u0001\d*$/, "")
    .replace(/\u0001(\d+)\u0002/g, (_m, d) => {
      const n = Number(d);
      if (n < 1 || n > links.length) {
        return "";
      }
      if (!shown.includes(n)) {
        if (shown.length >= shownLinks) {
          return "";
        }
        shown.push(n);
      }
      return `[${n}]`;
    });
  shown.sort((a, b) => a - b);
  const lines = [`URL: ${res.url}`, `HTTP status: ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`];
  if (res.redirects?.length) {
    lines.push(`(after ${res.redirects.length} redirect${res.redirects.length > 1 ? "s" : ""})`);
  }
  if (title) {
    lines.push(`Title: ${title}`);
  }
  lines.push("", slice || "(no text)");
  if (shown.length) {
    lines.push("", "Links:", ...shown.map((n) => `[${n}] ${links[n - 1]}`));
  }
  if (end < total) {
    lines.push("", `[the page has ${total} characters; this shows ${from}-${end}; for more call web_fetch with start=${end}]`);
  } else if (from > 0) {
    lines.push("", `[the page has ${total} characters; this shows ${from}-${total}, the end]`);
  }
  return { text: lines.join("\n"), links: shown.map((n) => links[n - 1]) };
}

// ─── Search ─────────────────────────────────────────────────────────────
//
// Everything goes from the person's own machine, through httpGet (public addresses only), with
// no key and no account. Providers (config.json web.search):
// - "duckduckgo" (the default, also when none is set): DuckDuckGo's HTML page. When DuckDuckGo
//   refuses (its bot check, HTTP 202, or no results CrowdCode™ can read), the query goes to
//   keyless public APIs instead, in parallel: Wikipedia, GitHub's repository search, Stack
//   Overflow and npm (PyPI has no search API). Their results are merged, deduplicated and
//   interleaved by source.
// - "searxng": a SearXNG instance (its JSON results), the person's own choice; no fallback.
// A policy that gates hosts (an enforced allowlist) must list a source's host, or that source
// is skipped.

export const DUCKDUCKGO_URL = "https://html.duckduckgo.com/html/";
const FALLBACK_TIMEOUT_MS = 8_000;
const FALLBACK_COUNT = 5;
const SEARXNG_HINT = 'set a SearXNG instance in CrowdCode™\'s config.json (~/.config/crowdcode/config.json): "web": { "search": { "provider": "searxng", "url": "https://searx.example/search" } } (the instance must allow format=json)';

/** DuckDuckGo's HTML results: [{ title, url, snippet }] (ads and DuckDuckGo's own links left out). */
export function parseDuckDuckGo(html, { normalize = normalizeUrl } = {}) {
  const tokens = tokenize(html);
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "start") {
      continue;
    }
    const cls = classes(t);
    if (cls.includes("result__a") && t.attrs.href) {
      const end = matchingEnd(tokens, i);
      let target = null;
      try {
        const u = new URL(t.attrs.href, DUCKDUCKGO_URL);
        target = /(^|\.)duckduckgo\.com$/.test(u.hostname) && u.pathname === "/l/" ? u.searchParams.get("uddg") : u.href;
      } catch {
        target = null;
      }
      const url = normalize(target);
      if (url && !/(^|\.)duckduckgo\.com$/.test(new URL(url).hostname)) {
        out.push({ title: textBetween(tokens, i + 1, end), url, snippet: "" });
      } else {
        out.push(null); // an ad or DuckDuckGo's own link: its snippet is not anyone's
      }
      i = end;
    } else if (cls.includes("result__snippet")) {
      const end = matchingEnd(tokens, i);
      const last = out.at(-1);
      if (last && !last.snippet) {
        last.snippet = textBetween(tokens, i + 1, end);
      }
      i = end;
    }
  }
  return out.filter(Boolean);
}

/** Whether a DuckDuckGo page is its bot check rather than results. */
export function duckDuckGoBlocked(html) {
  return /anomaly-modal|challenge-form|bots use DuckDuckGo|anomaly\.js|class="?anomaly/i.test(html);
}

/** SearXNG's JSON results: [{ title, url, snippet }]. Throws when it is not SearXNG's JSON. */
export function parseSearxng(text, { normalize = normalizeUrl } = {}) {
  const j = JSON.parse(text);
  if (!j || !Array.isArray(j.results)) {
    throw new Error("the answer has no results list");
  }
  const out = [];
  for (const r of j.results) {
    const url = normalize(r?.url);
    if (url) {
      out.push({ title: oneLine(r.title), url, snippet: oneLine(r.content) });
    }
  }
  return out;
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Text of an HTML fragment (tags removed, entities decoded, on one line). */
function plainText(h) {
  const tokens = tokenize(String(h ?? ""));
  return oneLine(textBetween(tokens, 0, tokens.length));
}

/** A JSON answer's list at `key` (or throws: not the API's JSON). */
function jsonList(text, pick, what) {
  const j = JSON.parse(text);
  const list = j && typeof j === "object" ? pick(j) : null;
  if (!Array.isArray(list)) {
    throw new Error(`the answer is not ${what}'s JSON`);
  }
  return list;
}

/** Wikipedia's search API (list=search): [{ title, url, snippet }], the snippet's highlighting removed. */
export function parseWikipedia(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const r of jsonList(text, (j) => j.query?.search, "Wikipedia")) {
    const title = oneLine(r?.title);
    if (!title) {
      continue;
    }
    const page = encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/g, "/").replace(/%3A/g, ":").replace(/%2C/g, ",");
    const url = normalize(`https://en.wikipedia.org/wiki/${page}`);
    if (url) {
      out.push({ title, url, snippet: plainText(r.snippet) });
    }
  }
  return out;
}

/** GitHub's repository search: [{ title: owner/name, url, snippet: description }]. */
export function parseGitHub(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const r of jsonList(text, (j) => j.items, "GitHub")) {
    const url = normalize(r?.html_url);
    if (url) {
      out.push({ title: oneLine(r.full_name), url, snippet: oneLine(r.description) });
    }
  }
  return out;
}

/** Stack Exchange's search (site=stackoverflow): [{ title, url, snippet: its tags }], the title's entities decoded. */
/** GitHub's issue and pull request search (error messages, fixes): [{ title: "owner/repo#n: title (state)", url, snippet }]. */
export function parseGitHubIssues(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const r of jsonList(text, (j) => j.items, "GitHub")) {
    const url = normalize(r?.html_url);
    if (url) {
      const repo = /repos\/([^/]+\/[^/]+)$/.exec(String(r.repository_url ?? ""))?.[1] ?? "";
      const kind = r.pull_request ? "pull request" : "issue";
      out.push({ title: oneLine(`${repo}#${r.number}: ${r.title ?? ""} (${kind}, ${r.state ?? "?"})`), url, snippet: oneLine(String(r.body ?? "").replace(/```[\s\S]*?```/g, " ").replace(/[#*`>]/g, " ")).slice(0, 240) });
    }
  }
  return out;
}

/** Stack Overflow's full-text search (questions and answers): [{ title, url, snippet: the excerpt }]. */
export function parseStackOverflowExcerpts(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const r of jsonList(text, (j) => j.items, "Stack Exchange")) {
    const id = r?.item_type === "answer" && r.answer_id ? `a/${r.answer_id}` : r?.question_id ? `q/${r.question_id}` : null;
    const url = id ? normalize(`https://stackoverflow.com/${id}`) : null;
    if (url && !out.some((o) => o.url === url)) {
      const excerpt = oneLine(decodeEntities(String(r.excerpt ?? "").replace(/<[^>]+>/g, "")));
      out.push({ title: oneLine(decodeEntities(String(r.title ?? ""))) + (r.item_type === "answer" ? " (an answer)" : ""), url, snippet: excerpt.slice(0, 240) });
    }
  }
  return out;
}

/** Whether a query is an error message or a failure (then GitHub's issues are searched, not its repositories). */
export function looksLikeError(query) {
  return /\b(error|errors|exception|traceback|failed|failure|fails|cannot|can't|could not|couldn't|unable to|undefined|not found|no such|unsupported|segmentation fault|segfault|panic|crash(es|ed)?|denied|refused|timeout|timed out|invalid|unexpected|mismatch|deprecated|warning|E[A-Z]{3,})\b/i.test(String(query ?? ""));
}

/** An error message made searchable: no paths, addresses, hex, long numbers or quotes; at most 14 words. */
export function errorQuery(query) {
  return String(query ?? "")
    .replace(/(?:[A-Za-z]:)?(?:[\/~][\w.@+-]+){2,}[\/]?/g, " ")
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b|\b\d{4,}\b/gi, " ")
    .replace(/["'`“”‘’()[\]{}<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, 14)
    .join(" ");
}

/** Whether a query is about JavaScript (then npm is searched too). */
const aboutJs = (q) => /\b(npm|npx|node(\.?js)?|javascript|typescript|js|ts|package\.json|yarn|pnpm|bun|deno|webpack|vite|eslint|react|vue|angular|svelte|next\.?js|express)\b/i.test(String(q ?? ""));

export function parseStackOverflow(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const r of jsonList(text, (j) => j.items, "Stack Exchange")) {
    const url = normalize(r?.link);
    if (url) {
      const tags = Array.isArray(r.tags) ? r.tags.filter((t) => typeof t === "string").join(", ") : "";
      out.push({ title: oneLine(decodeEntities(String(r.title ?? ""))), url, snippet: tags ? `tags: ${tags}` : "" });
    }
  }
  return out;
}

/** npm's registry search: [{ title: package name, url: its npm page, snippet: description }]. */
export function parseNpm(text, { normalize = normalizeUrl } = {}) {
  const out = [];
  for (const o of jsonList(text, (j) => j.objects, "npm")) {
    const p = o?.package;
    const url = normalize(p?.links?.npm ?? (p?.name ? `https://www.npmjs.com/package/${p.name}` : null));
    if (url) {
      out.push({ title: oneLine(p.name), url, snippet: oneLine(p.description) });
    }
  }
  return out;
}

/** The keyless public APIs asked when DuckDuckGo refuses, in their interleaving order. */
export const FALLBACK_SOURCES = Object.freeze([
  { name: "Mwmbl", url: (q) => `https://api.mwmbl.org/api/v1/search/?${new URLSearchParams({ s: q })}`, parse: (t) => parseMwmbl(t).slice(0, FALLBACK_COUNT) },
  { name: "Wikipedia", url: (q) => `https://en.wikipedia.org/w/api.php?${new URLSearchParams({ action: "query", list: "search", srsearch: q, format: "json", srlimit: String(FALLBACK_COUNT) })}`, parse: parseWikipedia },
  // An error or a failure: GitHub's issues and pull requests (where fixes are discussed); otherwise its repositories.
  { name: "GitHub", codeOnly: true, url: (q) => (looksLikeError(q) ? `https://api.github.com/search/issues?${new URLSearchParams({ q: errorQuery(q), per_page: String(FALLBACK_COUNT) })}` : `https://api.github.com/search/repositories?${new URLSearchParams({ q, per_page: String(FALLBACK_COUNT) })}`), parse: (t) => (/"repository_url"/.test(t) ? parseGitHubIssues(t) : parseGitHub(t)) },
  { name: "Stack Overflow", codeOnly: true, url: (q) => `https://api.stackexchange.com/2.3/search/excerpts?${new URLSearchParams({ order: "desc", sort: "relevance", q: looksLikeError(q) ? errorQuery(q) : q, site: "stackoverflow", pagesize: String(FALLBACK_COUNT) })}`, parse: parseStackOverflowExcerpts },
  { name: "npm", codeOnly: true, jsOnly: true, url: (q) => `https://registry.npmjs.org/-/v1/search?${new URLSearchParams({ text: q, size: String(FALLBACK_COUNT) })}`, parse: parseNpm },
]);

/** Whether a query is about code (then GitHub, Stack Overflow and npm are asked too). */
export function looksLikeCode(query) {
  const q = String(query ?? "");
  return /[(){}[\];<>=]|::|=>|\.(py|js|mjs|ts|rs|go|java|c|cpp|h|sh|json|toml|yaml|yml)\b|\b[a-z]+_[a-z_]+\b|\b[a-z]+[A-Z]\w*\b/.test(q) ||
    /\b(error|exception|traceback|stack ?trace|segfault|compile[rds]?|build|install|pip|npm|pnpm|yarn|cargo|gradle|maven|cmake|make|docker|kubernetes|k8s|git|github|api|sdk|library|libraries|package|module|function|method|class|regex|sql|python|javascript|typescript|node(\.js)?|rust|golang|java|kotlin|swift|c\+\+|cuda|pytorch|torch|tensorflow|vllm|llama\.?cpp|react|vue|django|flask|fastapi|linux|bash|shell|terminal|command|cli|bug|debug|crash|import|syntax|deprecat\w*|version|release notes|changelog)\b/i.test(q);
}

/** "a", "a and b", "a, b and c". */
const listed = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * Results of several sources, merged: one of each source in turn (by source order), a URL
 * already taken left out, at most `n`.
 */
export function interleave(lists, n) {
  const out = [];
  const seen = new Set();
  for (let i = 0; out.length < n && lists.some((l) => i < l.length); i++) {
    for (const l of lists) {
      const r = l[i];
      if (r && !seen.has(r.url) && out.length < n) {
        seen.add(r.url);
        out.push(r);
      }
    }
  }
  return out;
}

/** An http(s) URL without a user or password, or null. */
function plainHttpUrl(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    return (u.protocol === "http:" || u.protocol === "https:") && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/**
 * The search provider from CrowdCode™'s config ({ web: { search } }): { provider, url } or
 * { error }. None configured: DuckDuckGo, with the keyless fallbacks.
 */
export function searchConfigOf(cfg) {
  const s = cfg?.web?.search;
  const provider = s === undefined || s === null ? "duckduckgo" : String(s.provider ?? "duckduckgo").toLowerCase();
  if (provider === "duckduckgo") {
    return { provider, url: DUCKDUCKGO_URL };
  }
  if (provider === "searxng") {
    try {
      new URL(String(s.url ?? ""));
    } catch {
      return { error: 'config.json: web.search.url must be the SearXNG search URL, like "https://searx.example/search"' };
    }
    const u = plainHttpUrl(s.url);
    if (!u) {
      return { error: "config.json: web.search.url must be an http(s) URL without a user or password" };
    }
    return { provider, url: u.href };
  }
  return { error: `config.json: web.search.provider must be "duckduckgo" or "searxng", not ${JSON.stringify(s.provider).slice(0, 60)}` };
}

/** The search provider configured in <configDir>/config.json (DuckDuckGo when none is). */
export function loadSearchConfig(configDir) {
  try {
    return searchConfigOf(JSON.parse(fs.readFileSync(path.join(configDir, "config.json"), "utf8")));
  } catch (err) {
    return err.code === "ENOENT" ? searchConfigOf(null) : { error: `config.json: ${err.message}` };
  }
}

const hostOf = (url) => new URL(url).hostname;
const notAllowed = (host) => `its host ${host} is not on Enclawed's allowedHosts`;

/** DuckDuckGo: { results } or { failed: why }; [] only for its own "no results" page. */
async function duckDuckGo(query, { request, transport, signal }) {
  let res;
  try {
    res = await request(DUCKDUCKGO_URL, { ...transport, method: "POST", body: new URLSearchParams({ q: query }).toString(), contentType: "application/x-www-form-urlencoded", signal });
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return { failed: `could not be reached (${err.message})` };
  }
  const html = decodeText(res.body, res.headers["content-type"], "html");
  const blocked = duckDuckGoBlocked(html);
  const results = blocked ? [] : parseDuckDuckGo(html);
  if (results.length) {
    return { results };
  }
  if (res.status === 200 && !blocked && /class="[^"]*\bno-results\b/.test(html)) {
    return { results: [] };
  }
  return { failed: blocked ? "answered with its bot check (a captcha) instead of results" : `answered HTTP ${res.status} with no results CrowdCode™ could read` };
}

/** One fallback source: { results } or { failed: why }. */
async function askSource(source, query, { request, transport, signal }) {
  let res;
  try {
    res = await request(source.url(query), { ...transport, timeoutMs: FALLBACK_TIMEOUT_MS, signal });
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return { failed: `could not be reached (${err.message})` };
  }
  if (res.status !== 200) {
    return { failed: `answered HTTP ${res.status}${res.status === 403 || res.status === 429 ? " (its rate limit)" : ""}` };
  }
  try {
    return { results: source.parse(decodeText(res.body, res.headers["content-type"])) };
  } catch (err) {
    return { failed: `did not answer with its JSON results (${err.message})` };
  }
}

/**
 * One search: { results: [{ title, url, snippet, source }], note } with at most `count` (1..10)
 * results; `note` (or null) says DuckDuckGo refused and which sources answered instead. Throws
 * with every source's reason when none answered. `request` is httpGet (tests: a mock).
 */
export async function searchWeb(query, { config = searchConfigOf(null), hostAllowed = () => true, transport = {}, count = 10, signal, request = httpGet, own = null } = {}) {
  if (config.error) {
    throw new Error(config.error);
  }
  const n = Number.isInteger(count) ? Math.min(10, Math.max(1, count)) : 10;
  if (config.provider === "searxng") {
    const host = hostOf(config.url);
    // CrowdCode™'s own traffic: a policy that gates hosts must list the provider's (engine.mjs hostsGated).
    if (!hostAllowed(host)) {
      throw new Error(`the search provider's host ${host} is not on Enclawed's allowedHosts; the policy limits the hosts CrowdCode™ may reach`);
    }
    const u = new URL(config.url);
    u.searchParams.set("q", query);
    u.searchParams.set("format", "json");
    const res = await request(u.href, { ...transport, signal });
    if (res.status !== 200) {
      throw new Error(`SearXNG at ${host} answered HTTP ${res.status}${res.status === 403 ? " (is json in its search.formats setting?)" : ""}`);
    }
    let results;
    try {
      results = parseSearxng(decodeText(res.body, res.headers["content-type"]));
    } catch (err) {
      throw new Error(`SearXNG at ${host} did not answer with its JSON results (${err.message}); its settings must allow format=json`);
    }
    return { results: results.slice(0, n).map((r) => ({ ...r, source: "SearXNG" })), note: null };
  }

  const reasons = [];
  const ddgHost = hostOf(DUCKDUCKGO_URL);
  let refused;
  if (hostAllowed(ddgHost)) {
    const d = await duckDuckGo(query, { request, transport, signal });
    if (d.results) {
      return { results: d.results.slice(0, n).map((r) => ({ ...r, source: "DuckDuckGo" })), note: null };
    }
    reasons.push(`DuckDuckGo ${d.failed}`);
    refused = "DuckDuckGo refused an automated search from this machine";
  } else {
    reasons.push(`DuckDuckGo: ${notAllowed(ddgHost)}`);
    refused = `DuckDuckGo's host ${ddgHost} is not on Enclawed's allowedHosts`;
  }

  // GitHub, Stack Overflow and npm only for questions about code: a question about a company or a
  // topic is not answered with software packages.
  const code = looksLikeCode(query);
  const asked = FALLBACK_SOURCES.filter((s) => (code || !s.codeOnly) && (!s.jsOnly || aboutJs(query))).filter((s) => {
    const host = hostOf(s.url(query));
    if (hostAllowed(host)) {
      return true;
    }
    reasons.push(`${s.name}: ${notAllowed(host)}`);
    return false;
  });
  // CrowdCode™'s own search (search-engine.mjs), at the same time: the sites the query names, and
  // the local index of pages read before. The sites' crawl is waited for: their pages are read now.
  const [answers, sites] = await Promise.all([Promise.all(asked.map((s) => askSource(s, query, { request, transport, signal }))), own?.crawler ? discoverSites(query, own.crawler, { signal, background: false, code }).catch(() => []) : []]);
  const local = own?.index ? own.index.search(query, FALLBACK_COUNT).map((r) => ({ ...r, source: "read before" })) : [];
  const lists = [];
  const answered = [];
  if (sites.length) {
    answered.push("the sites the question names");
  }
  const siteKeys = new Set(sites.map((r) => String(r.url).replace(/\/$/, "")));
  if (local.some((r) => !siteKeys.has(String(r.url).replace(/\/$/, "")))) {
    answered.push("pages read before");
  }
  let responded = sites.length + local.length;
  answers.forEach((a, i) => {
    if (a.results) {
      responded++;
      if (a.results.length) {
        answered.push(asked[i].name);
      }
      lists.push(a.results.map((r) => ({ ...r, source: asked[i].name })));
    } else {
      reasons.push(`${asked[i].name} ${a.failed}`);
    }
  });
  if (!responded) {
    throw new Error(`no search source answered: ${reasons.join("; ")}. To search anyway, use web_fetch on a site's own search page (for example https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(query).slice(0, 200)}), or ${SEARXNG_HINT}`);
  }
  // The sites named come first (what was asked about), then the pages read before, then the indexes in turn.
  const key = (u) => String(u).replace(/\/$/, "");
  const taken = new Set();
  // Sites guessed from lower-case words ("vllm attention backend" -> attention.com) come after the
  // first two results of the indexes; sites the query names (a domain, a capitalized name) come first.
  // The sites the question names first; pages read before take their turn with the other sources.
  const first = sites.filter((r) => !taken.has(key(r.url)) && taken.add(key(r.url)));
  const rest = interleave([local, ...lists], n + first.length).filter((r) => !taken.has(key(r.url)) && taken.add(key(r.url)));
  return { results: [...first, ...rest].slice(0, Math.max(n, sites.length)), note: answered.length ? `${refused}; results from ${listed(answered)}.` : `${refused}; the other sources found nothing for this.` };
}

// ─── The session's web state ────────────────────────────────────────────

/**
 * The URLs Enclawed is told about, for one session: the person's (EngineOptions.personUrls)
 * and the links this session's retrievals brought back (EngineOptions.retrievedUrls,
 * Enclawed 2.0.24; an engine that does not know the option ignores it, and such a fetch is
 * asked). Both are live arrays the engine reads at each decision; `retrievedUrls` keeps the
 * newest `cap` (oldest dropped). A Set beside each keeps adding fast.
 */
/**
 * A plain address (Enclawed's plainAddressFetch rule, 2.0.24): http(s), no user or password, no query
 * string, at most 8 path segments of ordinary characters (letters, digits, . _ ~ -), each at most 64
 * long, the whole path at most 200. Such a URL carries no data out beyond its words.
 */
export function plainAddress(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.search) {
    return false;
  }
  if (u.pathname.length > 200) {
    return false;
  }
  const segs = u.pathname.split("/").filter(Boolean);
  return segs.length <= 8 && segs.every((x) => x.length <= 64 && /^([A-Za-z0-9._~-]|%20)+$/.test(x));
}

export function webState({ kit = null, search = null, hostAllowed = () => true, allowAddress = undefined, request = null, cap = LIMITS.retrieved, stateDir = null } = {}) {
  const normalize = typeof kit?.normalizePersonUrl === "function" ? (u) => kit.normalizePersonUrl(u) : normalizeUrl;
  const urlsOf = typeof kit?.personUrlsOf === "function" ? (t) => kit.personUrlsOf(t) : (t) => urlsInText(t, normalize);
  const personUrls = [];
  const personSet = new Set();
  const retrievedUrls = [];
  const retrievedSet = new Set();
  const plainUrls = [];
  const plainSet = new Set();
  const origins = new Map();
  // CrowdCode™'s own search: the local index of pages read, and the polite crawler (search-engine.mjs).
  const index = stateDir ? new LocalIndex(indexFile(stateDir)) : null;
  const crawler = stateDir ? new Crawler({ request: request ?? httpGet, toText: (html, url) => htmlToText(html, url, { normalize }), index, hostAllowed, transport: allowAddress ? { allowAddress } : {} }) : null; // url -> where it was found ("search result 2 for ..."), to say why a page is opened
  const pages = new Map(); // a few fetched pages, for paging with start (url -> { at, res })
  return {
    personUrls,
    retrievedUrls,
    index,
    crawler,
    search: search ?? searchConfigOf(null),
    hostAllowed,
    allowAddress,
    /** The search transport (tests only: a mock of httpGet); null is httpGet. */
    request,
    normalize,
    /** The person's own text (never a file, a tool result or the model's text). */
    addPersonText(text) {
      for (const u of urlsOf(text)) {
        if (!personSet.has(u)) {
          personSet.add(u);
          personUrls.push(u);
        }
      }
    },
    /** Why a URL is opened: where it was found, the person's message, or the model's own address. */
    whyOpened(url) {
      const u = normalize(url);
      if (u && personSet.has(u)) {
        return "an address you wrote";
      }
      return (u && origins.get(u)) ?? "an address the model wrote itself";
    },
    /** Plain addresses the model wrote (see plainAddress), for an Enclawed without plainAddressFetch. */
    plainUrls,
    /**
     * A URL the model is about to fetch: a plain address is noted (Enclawed before 2.0.24 lets it load
     * only as a URL it is told about); `clean(url)` is false when it holds a credential.
     */
    notePlain(url, clean = () => true) {
      const u = normalize(url);
      if (u && plainAddress(u) && clean(u) && !plainSet.has(u)) {
        plainSet.add(u);
        plainUrls.push(u);
        if (plainUrls.length > cap) {
          for (const old of plainUrls.splice(0, plainUrls.length - cap)) {
            plainSet.delete(old);
          }
        }
      }
    },
    /** Links a retrieval brought back (search results, a fetched page's links, a redirect's target). */
    addRetrieved(urls, from = null) {
      for (const raw of urls) {
        const u = normalize(raw);
        if (!u) {
          continue;
        }
        if (from && !origins.has(u)) {
          origins.set(u, from);
          if (origins.size > cap) {
            origins.delete(origins.keys().next().value);
          }
        }
        if (retrievedSet.has(u)) {
          continue;
        }
        retrievedSet.add(u);
        retrievedUrls.push(u);
      }
      if (retrievedUrls.length > cap) {
        for (const old of retrievedUrls.splice(0, retrievedUrls.length - cap)) {
          retrievedSet.delete(old);
        }
      }
    },
    cached(url) {
      const hit = pages.get(url);
      return hit && Date.now() - hit.at < LIMITS.cacheMs ? hit.res : null;
    },
    keep(url, res) {
      pages.delete(url);
      pages.set(url, { at: Date.now(), res });
      while (pages.size > LIMITS.cachedPages) {
        pages.delete(pages.keys().next().value);
      }
    },
  };
}

const str = (v) => (typeof v === "string" ? v : "");

/**
 * A redirect's target, decided by Enclawed before it is followed. The site returned it (it
 * fixed the URL, which carries nothing of the session), so it is a retrieved link first:
 * followed without asking, unless an enforced allowlist refuses it.
 */
const followed = (web, decideRedirect) => async (next) => {
  web.addRetrieved([next]);
  if (typeof decideRedirect !== "function") {
    throw new Error(`a redirect to ${next.slice(0, 300)} could not be decided`);
  }
  await decideRedirect(next);
};

/** How many of a search's results it reads itself, and how much of each it returns. */
export const READ_TOP = 3;
export const READ_CHARS = 1500;

/**
 * The text of each result page (the site's own pages from the index: its home page and its about or
 * company page when crawled), at most READ_CHARS each; null for one not read (not allowed, failed,
 * not a page). Pages not in the index yet are fetched, each decided by Enclawed first.
 */
async function readTop(results, web, decide, signal) {
  return Promise.all(
    results.map(async (r) => {
      try {
        let doc = web.index?.docs.get(r.url) ?? null;
        if (!doc) {
          if (typeof decide !== "function") {
            return null;
          }
          await decide(r.url);
          const res = await (web.request ?? httpGet)(r.url, { signal, timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024, ...(web.allowAddress ? { allowAddress: web.allowAddress } : {}), decideRedirect: followed(web, decide) });
          if (res.status >= 400 || !/html/i.test(String(res.headers?.["content-type"] ?? ""))) {
            return null;
          }
          const t = htmlToText(decodeText(res.body, res.headers["content-type"], "html"), res.url, { normalize: web.normalize });
          web.addRetrieved(t.links ?? [], `a link on ${res.url.slice(0, 200)}`);
          web.index?.add({ url: r.url, title: t.title, text: cleanText(t.text), site: hostOf(res.url) });
          doc = web.index?.docs.get(r.url) ?? { text: cleanText(t.text) };
        }
        let text = doc.text;
        // A site's home page: its about or company page too, when the crawl read it.
        if (web.index && r.source === "site") {
          const host = hostOf(r.url);
          const about = [...web.index.docs.values()].find((d) => d.site === host && d.url !== r.url && /\/(about|company|who-we-are|team)/i.test(new URL(d.url).pathname));
          if (about) {
            text = `${text.slice(0, READ_CHARS / 2)} … [${about.url}] ${about.text}`;
          }
        }
        const one = text.replace(/\s+/g, " ").trim();
        return one ? `${one.slice(0, READ_CHARS)}${one.length > READ_CHARS ? "…" : ""}` : null;
      } catch {
        return null;
      }
    }),
  ).finally(() => web.index?.save());
}

/** web_search, after Enclawed allowed it: { ok, text }. */
export async function webSearchTool({ args, web, decideRedirect, signal }) {
  const query = str(args.query).trim();
  if (!query) {
    return { ok: false, text: "web_search: the query is empty" };
  }
  const max = Number.isInteger(args.max_results) ? Math.min(10, Math.max(1, args.max_results)) : 8;
  let found;
  try {
    const transport = { ...(web.allowAddress ? { allowAddress: web.allowAddress } : {}), decideRedirect: followed(web, decideRedirect) };
    found = await searchWeb(query, { config: web.search, hostAllowed: web.hostAllowed, transport, count: max, signal, own: web.crawler ? { crawler: web.crawler, index: web.index } : null, ...(web.request ? { request: web.request } : {}) });
  } catch (err) {
    return { ok: false, text: `web_search: ${err.message}` };
  }
  const results = found.results.slice(0, max);
  results.forEach((r, i) => web.addRetrieved([r.url], `search result ${i + 1} for ${JSON.stringify(query)}`));
  const note = found.note ? [found.note] : [];
  if (!results.length) {
    return { ok: true, text: [...note, `no results for ${JSON.stringify(query)}`].join("\n") };
  }
  // The search checks the web itself: the top results are read (each page decided by Enclawed as a
  // fetch), and what each says comes back with its link, so the model answers from the pages.
  const read = await readTop(results.slice(0, READ_TOP), web, decideRedirect, signal);
  // The search ends in a summary of what it found, written by the model for the person's question,
  // with what to do next (when the session gave a summarizer: agent.mjs).
  let summary = null;
  const pages = results.slice(0, READ_TOP).map((r, i) => (read[i] ? { title: r.title, url: r.url, text: read[i] } : null)).filter(Boolean);
  if (pages.length && typeof web.summarize === "function") {
    try {
      summary = (await web.summarize({ question: web.question ?? query, query, pages, signal }))?.trim() || null;
    } catch {
      summary = null; // the pages are still below
    }
  }
  return {
    ok: true,
    text: [
      ...(summary ? [`Summary of what the search found (from the pages it read; give the person this, in your own words, with the sources):\n${summary}`, ""] : []),
      ...note,
      read.some(Boolean) ? `Results for ${JSON.stringify(query)} (the first ones read for you: what each page says is below its link); open others with web_fetch:` : `Results for ${JSON.stringify(query)}; open one with web_fetch:`,
      ...results.map((r, i) => `${i + 1}. [${r.source}] ${r.title || "(no title)"}\n   ${r.url}${r.snippet ? `\n   ${r.snippet}` : ""}${read[i] ? `\n   The page says: ${read[i]}` : ""}`),
    ].join("\n"),
  };
}

/**
 * web_fetch, after Enclawed allowed the URL: { ok, text }. `decideRedirect(url)` asks
 * Enclawed about a redirect's target (a fetch event) and throws when it is not allowed;
 * the target is a link the site returned, so it is added to the retrieved links first.
 */
/**
 * An npm package page (www.npmjs.com/package/NAME), whose site shows automated readers a bot check:
 * the package's registry record instead (registry.npmjs.org, npm's own API), or null.
 */
export function npmRegistryOf(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^(www\.)?npmjs\.(com|org)$/i.test(u.hostname)) {
    return null;
  }
  const m = /^\/package\/((?:@[\w.~-]+\/)?[\w.~-]+)\/?$/.exec(decodeURIComponent(u.pathname));
  return m ? `https://registry.npmjs.org/${m[1].replace("/", "%2F")}` : null;
}

/** An npm registry record as a readable page: what the package page shows. */
export function npmPageOf(json, pageUrl) {
  const j = JSON.parse(json);
  const latest = j["dist-tags"]?.latest;
  const v = (latest && j.versions?.[latest]) || {};
  const who = (x) => (typeof x === "string" ? x : [x?.name, x?.email ? `<${x.email}>` : null, x?.url ? `(${x.url})` : null].filter(Boolean).join(" "));
  const repo = typeof j.repository === "string" ? j.repository : j.repository?.url;
  const lines = [
    `${j.name}${latest ? ` ${latest}` : ""}`,
    j.description ? `${j.description}` : null,
    "",
    `npm page: ${pageUrl}`,
    j.homepage ? `homepage: ${j.homepage}` : null,
    repo ? `repository: ${String(repo).replace(/^git\+/, "")}` : null,
    j.license || v.license ? `license: ${j.license ?? v.license}` : null,
    j.author ? `author: ${who(j.author)}` : null,
    Array.isArray(j.maintainers) && j.maintainers.length ? `maintainers: ${j.maintainers.map(who).join(", ")}` : null,
    Array.isArray(j.keywords) && j.keywords.length ? `keywords: ${j.keywords.join(", ")}` : null,
    j.time?.created ? `first published: ${j.time.created}` : null,
    latest && j.time?.[latest] ? `latest version published: ${j.time[latest]}` : null,
    v.dependencies ? `dependencies: ${Object.keys(v.dependencies).length}` : null,
    "",
    typeof j.readme === "string" && j.readme.trim() ? `README:\n${j.readme}` : "(no README in the registry record)",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

/** A bot check (Cloudflare's "Just a moment...", a captcha) instead of the page. */
export function botCheck(res) {
  if (!res || (res.status !== 403 && res.status !== 503 && res.status !== 429)) {
    return false;
  }
  const head = Buffer.isBuffer(res.body) ? res.body.subarray(0, 20000).toString("latin1") : String(res.body ?? "").slice(0, 20000);
  return /<title>\s*(just a moment|attention required|access denied|checking your browser)|cf-challenge|challenge-platform|captcha|cf_chl_/i.test(head) || Boolean(res.headers?.["cf-mitigated"]);
}

export async function webFetchTool({ args, web, decideRedirect, signal }) {
  const url = str(args.url).trim();
  const start = Number.isInteger(args.start) && args.start > 0 ? args.start : 0;
  const key = web.normalize(url);
  // Why it is opened, said first: the person sees where the link came from.
  const why = `Opened because: ${web.whyOpened(url)}.`;
  // A later part of a page just fetched (start > 0) comes from the session's copy.
  let res = key && start > 0 ? web.cached(key) : null;
  try {
    if (!res) {
      const get = (u) => httpGet(u, { signal, ...(web.allowAddress ? { allowAddress: web.allowAddress } : {}), decideRedirect: followed(web, decideRedirect) });
      // npm's package pages show automated readers a bot check: its registry has the same, readable.
      const registry = npmRegistryOf(url);
      if (registry && web.hostAllowed("registry.npmjs.org")) {
        const r = await get(registry);
        res = r.status < 400 ? { ...r, url, headers: { "content-type": "text/plain; charset=utf-8" }, body: Buffer.from(npmPageOf(r.body.toString("utf8"), url), "utf8") } : r;
      } else {
        res = await get(url);
      }
      if (botCheck(res)) {
        return { ok: false, text: `${why}\nweb_fetch ${url.slice(0, 300)}: the site answered with a bot check (HTTP ${res.status}) instead of the page: it does not let automated readers in. Use another source for this (the project's GitHub repository, its homepage, Wikipedia, or a web_search result from another site).` };
      }
      if (key) {
        web.keep(key, res);
      }
    }
    const page = renderPage(res, { start, normalize: web.normalize });
    web.addRetrieved(page.links, `a link on ${res.url.slice(0, 200)}`);
    // A page read goes into the local index (searched with every later query).
    if (web.crawler && start === 0 && res.status < 400 && /html/i.test(String(res.headers?.["content-type"] ?? ""))) {
      web.crawler.indexPage(res.url, res.body.toString("utf8"), hostOf(res.url));
      web.index.save();
    }
    return { ok: res.status < 400, text: `${why}\n${page.text}` };
  } catch (err) {
    return { ok: false, text: `web_fetch ${url.slice(0, 300)}: ${err.message}` };
  }
}
