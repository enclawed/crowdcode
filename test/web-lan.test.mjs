// Phones on the network (ccode web --lan): this computer's own certificate, pairing by
// code or QR code, Enclawed's sign-in per device, what a device never sees, the QR code
// itself, and the announcement on the network.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { qrMatrix } from "../src/qr.mjs";
import { announcement, checkOf, createDevices, parseQuery, SERVICE } from "../src/web-lan.mjs";
import { createWebFront } from "../src/web-session.mjs";
import { tmpRoot } from "./helpers.mjs";

const sink = () => {
  let s = "";
  const w = new Writable({
    write(c, _e, cb) {
      s += c;
      cb();
    },
  });
  w.text = () => s;
  return w;
};

/** One HTTPS request; resolves with the status, headers, body and the server certificate's SHA-256. */
function req(port, { method = "GET", pathName = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = https.request({ host: "127.0.0.1", port, method, path: pathName, headers: { Host: `localhost:${port}`, ...headers }, rejectUnauthorized: false, agent: false }, (res) => {
      const fp = createHash("sha256").update(res.socket.getPeerX509Certificate().raw).digest("hex");
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data, fp }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}
const app = (port, what, json, extra = {}) => req(port, { method: "POST", pathName: `/api/${what}`, headers: { "Content-Type": "application/json", "X-CrowdCode": "1", ...extra }, body: JSON.stringify(json) });

test("lan: a phone pairs by code, signs in with Enclawed's second factor, and never sees what only this computer shows", async () => {
  const root = tmpRoot();
  const out = sink();
  const front = await createWebFront({ o: { open: false }, stdout: out });
  const seen = [];
  front.hub.subscribe((e) => seen.push(e));
  const lan = await front.startLan({
    stateDir: path.join(root, "state"),
    project: "/work/my-app",
    version: "9.9.9",
    port: 0,
    factorName: async () => "your Enclaweder's code",
    unlock: async (io) => {
      if ((await io.readCode("code")) !== "246810") throw new Error("the code was not right");
    },
  });
  const port = Number(new URL(lan.url).port);
  try {
    assert.match(lan.name, /^my-app on /);
    assert.match(out.text(), /Phones on this network/);
    // The certificate is the one the app pins, and stays the same next time.
    const page = await req(port);
    assert.equal(page.fp, lan.fp);
    assert.equal(page.status, 401, "nothing without pairing");
    assert.match(page.body, /Find computers on this network/);
    // Pairing by code: this computer shows it; a wrong one is refused.
    const r = JSON.parse((await app(port, "pair/request", { device: "Pixel 9" })).body);
    assert.equal(r.check, checkOf(lan.fp));
    const shown = seen.find((e) => e.type === "pair");
    assert.equal(shown.device, "Pixel 9");
    assert.match(shown.code, /^\d{6}$/);
    assert.equal(shown.localOnly, true);
    assert.equal((await app(port, "pair/confirm", { rid: r.rid, code: shown.code === "000000" ? "111111" : "000000" })).status, 403);
    assert.equal((await app(port, "pair/request", { device: "Pixel 9" })).status, 429, "one request every few seconds");
    const { token } = JSON.parse((await app(port, "pair/confirm", { rid: r.rid, code: shown.code })).body);
    assert.ok(token.length > 30);
    assert.equal((await app(port, "pair/confirm", { rid: r.rid, code: shown.code })).status, 403, "a code works once");
    // The token becomes the device's cookie.
    const signIn = await req(port, { pathName: `/?t=${encodeURIComponent(token)}` });
    assert.equal(signIn.status, 303);
    assert.match(signIn.headers["set-cookie"][0], /^crowdcode_device=.*HttpOnly; SameSite=Strict; Secure; Max-Age=/);
    const cookie = signIn.headers["set-cookie"][0].split(";")[0];
    const as = (what, json) => app(port, what, json, { Cookie: cookie, Origin: `https://localhost:${port}` });
    // Paired is not signed in: the page and its state, then only the sign-in.
    assert.equal((await req(port, { headers: { Cookie: cookie } })).status, 200);
    assert.deepEqual(JSON.parse((await req(port, { pathName: "/api/state", headers: { Cookie: cookie } })).body), { locked: true, signin: true, factor: "your Enclaweder's code" });
    assert.equal((await req(port, { pathName: "/events", headers: { Cookie: cookie } })).status, 423);
    assert.equal((await as("send", { text: "rm -rf" })).status, 423);
    assert.equal(JSON.parse((await as("unlock", { code: "111111" })).body).ok, false);
    assert.equal(JSON.parse((await as("unlock", { code: "246810" })).body).ok, true);
    // Signed in: the session's events, but never a pairing code meant for this computer's screen.
    front.hub.emit("say", { text: "hello phone" });
    const evs = await new Promise((resolve) => {
      const got = [];
      const r2 = https.request({ host: "127.0.0.1", port, path: "/events", headers: { Host: `localhost:${port}`, Cookie: cookie }, rejectUnauthorized: false, agent: false }, (res) => {
        res.on("data", (c) => got.push(String(c)));
        setTimeout(() => {
          r2.destroy();
          resolve(got.join(""));
        }, 400);
      });
      r2.end();
    });
    assert.match(evs, /hello phone/);
    assert.doesNotMatch(evs, /"type":"pair"/);
    assert.doesNotMatch(evs, new RegExp(shown.code));
    // What only this computer's page may do.
    assert.equal((await as("pairLink", {})).status, 403);
    assert.equal((await as("devices", {})).status, 403);
    // Another name for this server: refused.
    assert.equal((await req(port, { headers: { Cookie: cookie, Host: `evil.example:${port}` } })).status, 421);

    // The QR code's link, made on this computer's page: works once paired, expires unused.
    const local = front.server.port;
    const token0 = /\/\?t=([\w-]+)/.exec(out.text())[1];
    const localCookie = await new Promise((resolve) => http.get({ host: "127.0.0.1", port: local, path: `/?t=${token0}` }, (res) => resolve(res.headers["set-cookie"][0].split(";")[0])));
    const link = await new Promise((resolve) => {
      const r3 = http.request({ host: "127.0.0.1", port: local, method: "POST", path: "/api/pairLink", headers: { Cookie: localCookie, "X-CrowdCode": "1", "Content-Type": "application/json" } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(JSON.parse(d)));
      });
      r3.end("{}");
    });
    const u = new URL(link.link);
    assert.equal(u.protocol, "crowdcode:");
    assert.equal(u.searchParams.get("fp"), lan.fp);
    assert.equal(u.searchParams.get("u"), lan.url);
    assert.match(link.svg, /^data:image\/svg\+xml;base64,/);
    assert.equal((await req(port, { pathName: `/?t=${encodeURIComponent(u.searchParams.get("t"))}` })).status, 303);

    // Forgotten: the device's cookie no longer works.
    const devices = createDevices(path.join(root, "state"));
    const pixel = devices.list().find((d) => d.name === "Pixel 9");
    devices.forget(pixel.id);
    assert.equal((await req(port, { pathName: "/api/state", headers: { Cookie: cookie } })).status, 401);
    // The device file keeps no secret, only its SHA-256.
    assert.doesNotMatch(fs.readFileSync(path.join(root, "state", "web", "devices.json"), "utf8"), new RegExp(token));
  } finally {
    await front.close();
  }
});

test("lan: a QR code's secret that is never used expires", () => {
  let t = 1_000_000;
  const devices = createDevices(tmpRoot(), { now: () => t });
  const secret = devices.issue("phone (QR code)", { pendingMs: 600_000 });
  t += 600_001;
  assert.equal(devices.check(secret), null);
  assert.deepEqual(devices.list(), []);
});

test("lan: the announcement answers who asks for CrowdCode™ on the network", () => {
  // A question for _crowdcode._tcp.local (PTR), as phones send it.
  const name = Buffer.concat([...SERVICE.split(".").map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
  const q = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), name, Buffer.from([0, 12, 0, 1])]);
  assert.deepEqual(parseQuery(q).questions, [{ name: SERVICE, type: 12, unicast: false }]);
  const a = announcement({ instance: "my-app on gpu-box", host: "crowdcode-gpu-box", port: 7443, txt: { v: "9.9.9", n: "my-app on gpu-box", fp: "ab".repeat(32), p: 7443 }, addresses: ["192.168.1.20"] });
  assert.equal(a.readUInt16BE(2) & 0x8000, 0x8000, "a response");
  assert.equal(a.readUInt16BE(6), 4, "PTR, SRV, TXT, A");
  const s = a.toString("latin1");
  assert.ok(s.includes("my-app on gpu-box") && s.includes(`fp=${"ab".repeat(32)}`) && s.includes("p=7443"));
  assert.ok(a.includes(Buffer.from([192, 168, 1, 20])));
  assert.equal(parseQuery(a), null, "a response is not a question");
});

test("qr: the codes read back (format, version and mask placement checked against a reader in development)", () => {
  // The function patterns every reader looks for: three finders and the timing lines.
  const m = qrMatrix(`crowdcode://pair?u=https%3A%2F%2F192.168.1.20%3A7443&t=${"A".repeat(43)}&fp=${"ab".repeat(32)}&n=x`);
  const n = m.length;
  assert.equal((n - 17) % 4, 0);
  for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
    assert.ok(m[y][x] && m[y + 6][x + 6] && !m[y + 1][x + 1] && m[y + 3][x + 3], "a finder pattern");
  }
  for (let i = 8; i < n - 8; i++) assert.equal(m[6][i], i % 2 === 0, "timing");
  assert.equal(m[n - 8][8], true, "the dark module");
});
