// The web interface's server: the page (src/web/), the session's events as they
// happen (Server-Sent Events), and what the person does in the page (messages,
// answers to Enclawed's questions, recordings, files) as small POST requests.
//
// Who can open it:
// - it listens on this computer only (127.0.0.1) unless the person asked for their
//   network too (HTTPS then, phase 2);
// - the address it prints carries a secret made at launch; the page trades it for a
//   cookie only this site can read. Every request without it is refused;
// - the Host header must name this server (no DNS rebinding), and every action
//   (POST) must come from this site's own page (Origin, and a header pages
//   elsewhere cannot send without asking first).
// What the person does then goes to the session, where Enclawed decides it as it
// decides the terminal's.

import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WEB_DIR = path.join(HERE, "web");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };
const STATIC = new Set(["index.html", "app.js", "app.css", "markdown.js", "icon.svg", "manifest.webmanifest", "setup-view.js", "setup-view.css", "dialogs.js", "dialogs.css"]);

export const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), geolocation=(), microphone=(self)",
  "Cache-Control": "no-store",
};

const same = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  return out;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** The asset a page asks for: from src/web/ (or the single executable's built-in copy). */
function asset(name, { dir = WEB_DIR, sea = null } = {}) {
  if (sea) {
    try {
      return Buffer.from(sea.getAsset(`web/${name}`));
    } catch {
      // not in the executable: from the folder
    }
  }
  return fs.readFileSync(path.join(dir, name));
}

/**
 * `remote` (the network listener, web-lan.mjs): devices sign in with their own secret
 * instead of the session's: { cookie, identify(secret) -> device|null, open: { name:
 * (json, ip) => result } (actions allowed before pairing), signedIn(ctx) }. A device not
 * signed in yet gets the page and its state, and may only sign in (unlock).
 *
 * Start the server. handlers: { state(), send({text, now}), answer({qid, value}),
 * interrupt(), drop({index}), voice(buffer, type) -> {text}, upload(name, buffer) -> {path},
 * lock(), command({name, args}) } — each may throw an Error with .status.
 * Resolves to { url, port, close() } once it listens.
 */
export async function startWebServer({ hub, handlers, token, host = "127.0.0.1", port = 0, tls = null, allowedHosts = [], dir = WEB_DIR, sea = null, log = () => {}, remote = null }) {
  // Browsers keep cookies per host, not per port: each session's has its port in its name,
  // so a second session in the same browser does not sign the first one out.
  let cookieName = remote?.cookie ?? "crowdcode";
  // Who a request is: this computer's page (the session's secret), or a paired device.
  const identify = (secret) => (remote ? remote.identify(secret) : same(secret, token) ? { local: true } : null);
  const hostsOk = new Set(["localhost", "127.0.0.1", "[::1]", ...allowedHosts.map((h) => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h))]);
  let actualPort = port;
  const scheme = tls ? "https" : "http";
  const send = (res, status, body, type = "application/json; charset=utf-8", extra = {}) => {
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, ...extra });
    res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, `${scheme}://localhost`);
      // The Host header must be this server: a page elsewhere cannot reach it under another name.
      const hostName = String(req.headers.host ?? "").replace(/:\d+$/, "");
      if (!hostsOk.has(hostName)) {
        return send(res, 421, { error: "this server answers only under its own address" });
      }
      // The secret from the printed address (or a paired device's) becomes a cookie, then the address is clean.
      if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("t")) {
        const t = url.searchParams.get("t");
        if (!identify(t)) {
          return send(res, 403, remote ? "This device is not paired with this computer (or was forgotten). Pair it again." : "This address's secret is not this session's. Use the address CrowdCode™ printed when it started.", "text/plain; charset=utf-8");
        }
        return send(res, 303, "", "text/plain", { Location: "/", "Set-Cookie": `${cookieName}=${encodeURIComponent(t)}; Path=/; HttpOnly; SameSite=Strict${tls ? "; Secure" : ""}${remote ? "; Max-Age=31536000" : ""}` });
      }
      // Before pairing, a device may only ask to pair (from the app: its own header, no page).
      if (remote && req.method === "POST" && url.pathname.startsWith("/api/") && remote.open?.[url.pathname.slice(5)]) {
        if (req.headers["x-crowdcode"] !== "1") {
          return send(res, 403, { error: "not from the CrowdCode™ app" });
        }
        let json = {};
        try {
          const b = await readBody(req, 4096);
          json = b.length ? JSON.parse(b.toString("utf8")) : {};
        } catch {
          return send(res, 400, { error: "not JSON" });
        }
        return send(res, 200, await remote.open[url.pathname.slice(5)](json, req.socket.remoteAddress ?? "?"));
      }
      const ctx = identify(cookies(req)[cookieName]);
      if (!ctx) {
        if (url.pathname === "/") {
          return send(res, 401, signInPage(Boolean(remote)), "text/html; charset=utf-8", { "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" });
        }
        return send(res, 401, { error: "not signed in" });
      }
      // A paired device that has not signed in yet (Enclawed's second factor): the page, its state, and signing in.
      const waiting = remote ? !remote.signedIn(ctx) : false;
      if (req.method === "GET") {
        const name = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        if (STATIC.has(name)) {
          return send(res, 200, asset(name, { dir, sea }), TYPES[path.extname(name)] ?? "application/octet-stream");
        }
        if (url.pathname === "/api/state") {
          return send(res, 200, await handlers.state(ctx, { waiting }));
        }
        if (url.pathname === "/events") {
          if (waiting) {
            return send(res, 423, { error: "sign in first" });
          }
          if (handlers.locked?.()) {
            return send(res, 423, { error: "the session is locked" });
          }
          res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive", "X-Accel-Buffering": "no" });
          res.write(`retry: 1500\n\n`);
          const after = Number(url.searchParams.get("after") ?? req.headers["last-event-id"] ?? 0) || 0;
          // What only this computer's screen may show (a pairing code) never reaches a device.
          const off = hub.subscribe((ev) => (ctx.local || !ev.localOnly) && res.write(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`), after, () => res.end());
          const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
          ping.unref?.();
          req.on("close", () => {
            clearInterval(ping);
            off();
          });
          return undefined;
        }
        return send(res, 404, { error: "not found" });
      }
      if (req.method !== "POST" || !url.pathname.startsWith("/api/")) {
        return send(res, 405, { error: "not allowed" });
      }
      // An action must come from this site's page: its Origin, and a header only it sends.
      const origin = req.headers.origin;
      if (origin && !hostsOk.has(new URL(origin).hostname)) {
        return send(res, 403, { error: "not from this page" });
      }
      if (req.headers["x-crowdcode"] !== "1") {
        return send(res, 403, { error: "not from this page" });
      }
      const what = url.pathname.slice(5);
      if (waiting && what !== "unlock") {
        return send(res, 423, { error: "sign in first" });
      }
      if (!ctx.local && handlers.localOnly?.includes(what)) {
        return send(res, 403, { error: "only on the computer CrowdCode™ runs on" });
      }
      if (what === "voice" || what === "upload") {
        const body = await readBody(req, 64 << 20);
        const r = what === "voice" ? await handlers.voice(body, String(req.headers["content-type"] ?? "")) : await handlers.upload(decodeURIComponent(String(req.headers["x-file-name"] ?? "file")), body);
        return send(res, 200, r ?? {});
      }
      const body = await readBody(req, 1 << 20);
      let json = {};
      try {
        json = body.length ? JSON.parse(body.toString("utf8")) : {};
      } catch {
        return send(res, 400, { error: "not JSON" });
      }
      const fn = handlers[what];
      if (typeof fn !== "function") {
        return send(res, 404, { error: `no action ${what}` });
      }
      return send(res, 200, (await fn(json, ctx, { waiting })) ?? { ok: true });
    } catch (err) {
      log(`web: ${err.message}`);
      if (!res.headersSent) {
        send(res, err.status ?? 500, { error: err.message });
      } else {
        res.end();
      }
    }
    return undefined;
  };
  const server = tls ? https.createServer({ cert: tls.cert, key: tls.key }, handler) : http.createServer(handler);
  server.keepAliveTimeout = 30_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      actualPort = server.address().port;
      if (!remote) {
        cookieName = `crowdcode_${actualPort}`;
      }
      resolve();
    });
  });
  const shownHost = host === "0.0.0.0" || host === "::" ? "localhost" : host.includes(":") ? `[${host}]` : host;
  return {
    port: actualPort,
    url: `${scheme}://${shownHost}:${actualPort}/?t=${token}`,
    urlFor: (h) => `${scheme}://${h.includes(":") ? `[${h}]` : h}:${actualPort}/?t=${token}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function signInPage(remote = false) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CrowdCode™</title>
<style>body{font:16px system-ui,sans-serif;background:#0b1220;color:#e8eef7;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;box-sizing:border-box}main{max-width:32rem}code{background:#16213a;padding:2px 6px;border-radius:4px}</style>
<main><h1>Enclawed CrowdCode™</h1>${remote ? "<p>To use CrowdCode™ from this device, pair it with the computer: in the CrowdCode™ app, tap <b>Find computers on this network</b>, or scan the code that <b>Connect a phone</b> shows in CrowdCode™'s menu on the computer.</p>" : "<p>This page needs the address CrowdCode™ printed when it started (it carries a secret for this session). Open that address, or run <code>ccode web</code> again.</p>"}</main>`;
}
