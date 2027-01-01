// The web interface on the local network (ccode web --lan): what phones and other
// computers need to find this computer and trust it, with nothing to type.
//
// - A TLS certificate made here once and kept (its SHA-256 is what the CrowdCode™ app
//   pins; it stays the same across restarts, so a paired phone keeps working).
// - Paired devices: each holds a secret of its own; only its SHA-256 is stored, and a
//   device can be forgotten at any time. A secret from a QR code that is never used
//   expires after 10 minutes.
// - Pairing without the QR code: the phone asks, this computer shows a 6-digit code
//   and a short check made from its certificate; the person types the code on the
//   phone and compares the check.
// - The announcement on the network (mDNS / DNS-SD, as printers and TVs do), so the
//   app lists this computer by itself.
// Being paired is not being signed in: every device signs in with Enclawed's second
// factor (web-session.mjs) before the session reaches it, and Enclawed decides that.

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomInt, sign, timingSafeEqual, X509Certificate } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./lifecycle.mjs";

// ---------- DER, just enough for one self-signed certificate ----------
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p) => der(0x30, ...p);
const set = (...p) => der(0x31, ...p);
const oid = (s) => {
  const a = s.split(".").map(Number);
  const out = [40 * a[0] + a[1]];
  for (const v of a.slice(2)) {
    const b = [v & 0x7f];
    for (let x = v >>> 7; x; x >>>= 7) {
      b.unshift((x & 0x7f) | 0x80);
    }
    out.push(...b);
  }
  return der(0x06, Buffer.from(out));
};
const int = (buf) => der(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
const utf8 = (s) => der(0x0c, Buffer.from(s, "utf8"));
const time = (d) => {
  const s = d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return d.getUTCFullYear() < 2050 ? der(0x17, `${s.slice(2)}Z`) : der(0x18, `${s}Z`);
};

/** A self-signed certificate (ECDSA P-256) for this computer's names and addresses. */
export function makeCertificate({ commonName, ips = [], dnsNames = [], years = 10, now = new Date() } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const alg = seq(oid("1.2.840.10045.4.3.2")); // ecdsa-with-SHA256
  const name = seq(set(seq(oid("2.5.4.3"), utf8(commonName))));
  const end = new Date(now);
  end.setUTCFullYear(end.getUTCFullYear() + years);
  const san = seq(
    ...dnsNames.map((d) => der(0x82, d)),
    ...ips.map((ip) => der(0x87, ip.includes(":") ? Buffer.from(ip.split(":").flatMap((h) => [parseInt(h.padStart(4, "0").slice(0, 2), 16), parseInt(h.padStart(4, "0").slice(2), 16)])) : Buffer.from(ip.split(".").map(Number)))),
  );
  const exts = der(0xa3, seq(seq(oid("2.5.29.17"), der(0x04, san)), seq(oid("2.5.29.19"), der(0x04, seq()))));
  const tbs = seq(der(0xa0, int(Buffer.from([2]))), int(randomBytes(16)), alg, name, seq(time(now), time(end)), name, publicKey.export({ type: "spki", format: "der" }), exts);
  const signature = sign("sha256", tbs, privateKey);
  const cert = seq(tbs, alg, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/(.{64})/g, "$1\n").trim()}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}

/** SHA-256 of a certificate's DER, 64 lowercase hex: what the app pins. */
export const fingerprint = (certPem) => createHash("sha256").update(new X509Certificate(certPem).raw).digest("hex");
/** The short check both screens show while pairing: the fingerprint's first 8 hex digits. */
export const checkOf = (fp) => `${fp.slice(0, 4)}-${fp.slice(4, 8)}`.toUpperCase();

/** This computer's certificate for the network, made once and kept in the state folder. */
export function loadOrCreateTls(stateDir, { host = os.hostname() } = {}) {
  const dir = path.join(stateDir, "web");
  const certFile = path.join(dir, "lan-cert.pem");
  const keyFile = path.join(dir, "lan-key.pem");
  try {
    const cert = fs.readFileSync(certFile, "utf8");
    const key = fs.readFileSync(keyFile, "utf8");
    const x = new X509Certificate(cert);
    if (new Date(x.validTo) > new Date(Date.now() + 30 * 86_400_000) && x.checkPrivateKey(createPrivateKey(key))) {
      return { cert, key, fp: fingerprint(cert) };
    }
  } catch {
    // none yet, or not usable: a new one
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const made = makeCertificate({ commonName: `CrowdCode™ on ${host}`, dnsNames: ["localhost", `${host}.local`] });
  writeFileAtomic(keyFile, made.key, 0o600);
  writeFileAtomic(certFile, made.cert, 0o644);
  return { ...made, fp: fingerprint(made.cert) };
}

// ---------- paired devices ----------
const hash = (secret) => createHash("sha256").update(String(secret)).digest("hex");
const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** The devices paired with this computer (state folder, web/devices.json; secrets only as SHA-256). */
export function createDevices(stateDir, { now = () => Date.now() } = {}) {
  const file = path.join(stateDir, "web", "devices.json");
  const load = () => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")).devices ?? [];
    } catch {
      return [];
    }
  };
  const save = (list) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileAtomic(file, `${JSON.stringify({ devices: list }, null, 2)}\n`, 0o600);
  };
  return {
    /** A new device's secret. `pendingMs`: it must be used within that time (a QR code shown). */
    issue(name, { pendingMs = 0 } = {}) {
      const secret = randomBytes(32).toString("base64url");
      const list = load().filter((d) => !d.expires || d.expires > now());
      list.push({ id: randomBytes(6).toString("hex"), name: String(name ?? "device").slice(0, 80), hash: hash(secret), created: new Date(now()).toISOString(), lastSeen: null, ...(pendingMs ? { expires: now() + pendingMs } : {}) });
      save(list);
      return secret;
    },
    /** The device holding `secret`, or null; its first use makes a pending one permanent. */
    check(secret) {
      if (!secret) {
        return null;
      }
      const h = hash(secret);
      const list = load();
      const d = list.find((x) => same(x.hash, h));
      if (!d || (d.expires && d.expires <= now())) {
        return null;
      }
      const stale = !d.lastSeen || now() - Date.parse(d.lastSeen) > 60_000;
      if (d.expires || stale) {
        delete d.expires;
        d.lastSeen = new Date(now()).toISOString();
        save(list);
      }
      return { id: d.id, name: d.name };
    },
    list: () => load().filter((d) => !d.expires).map(({ id, name, created, lastSeen }) => ({ id, name, created, lastSeen })),
    forget(id) {
      const list = load();
      const left = list.filter((d) => d.id !== id);
      save(left);
      return left.length < list.length;
    },
  };
}

/**
 * Pairing by code: request({ device }, ip) -> { rid, name, check } (this computer then shows
 * the code: onCode({ rid, device, code, check })); confirm({ rid, code }) -> { token }.
 * A code lasts 2 minutes and allows 5 tries; at most 3 requests wait at once, one per
 * address every 3 seconds.
 */
export function createPairing({ devices, name, fp, onCode = () => {}, onDone = () => {}, now = () => Date.now() }) {
  const waiting = new Map();
  const lastFrom = new Map();
  const tidy = () => {
    for (const [rid, r] of waiting) {
      if (r.expires <= now() || r.tries >= 5) {
        waiting.delete(rid);
        onDone({ rid, paired: false });
      }
    }
  };
  return {
    request({ device } = {}, ip = "?") {
      tidy();
      if (now() - (lastFrom.get(ip) ?? 0) < 3000) {
        throw Object.assign(new Error("one request every few seconds"), { status: 429 });
      }
      lastFrom.set(ip, now());
      if (waiting.size >= 3) {
        throw Object.assign(new Error("other devices are pairing: try again in a minute"), { status: 429 });
      }
      const rid = randomBytes(12).toString("base64url");
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const d = String(device ?? "a device").replace(/[^\p{L}\p{N} ._()'-]/gu, "").slice(0, 60) || "a device";
      waiting.set(rid, { code, device: d, expires: now() + 120_000, tries: 0 });
      onCode({ rid, device: d, code, check: checkOf(fp), seconds: 120 });
      return { rid, name, check: checkOf(fp) };
    },
    confirm({ rid, code } = {}) {
      tidy();
      const r = waiting.get(String(rid ?? ""));
      if (!r) {
        throw Object.assign(new Error("this pairing has expired: start again"), { status: 403 });
      }
      r.tries++;
      if (!same(String(code ?? "").replace(/\D/g, "").padEnd(6, "x").slice(0, 6), r.code)) {
        const left = 5 - r.tries;
        if (!left) {
          waiting.delete(String(rid));
          onDone({ rid, paired: false });
        }
        throw Object.assign(new Error(left ? `that is not the code (${left} ${left === 1 ? "try" : "tries"} left)` : "too many wrong codes: start again"), { status: 403 });
      }
      waiting.delete(String(rid));
      onDone({ rid, paired: true, device: r.device });
      return { token: devices.issue(r.device) };
    },
  };
}

// ---------- addresses ----------
/** This computer's addresses on its networks (IPv4, not loopback), private ones first. */
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if ((a.family === "IPv4" || a.family === 4) && !a.internal && !/^169\.254\./.test(a.address) && !/^(docker|br-|veth|virbr|cni|flannel)/.test(name)) {
        out.push(a.address);
      }
    }
  }
  const rank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b));
}

/** The pairing link the app reads from the QR code. */
export const pairingLink = ({ url, token, fp, name }) => `crowdcode://pair?u=${encodeURIComponent(url)}&t=${encodeURIComponent(token)}&fp=${fp}&n=${encodeURIComponent(name)}`;

// ---------- mDNS / DNS-SD (RFC 6762, 6763): the announcement ----------
const MDNS = { address: "224.0.0.251", port: 5353 };
export const SERVICE = "_crowdcode._tcp.local";

function encodeName(name) {
  const parts = name.split(".").filter(Boolean);
  // The instance label may hold dots and any UTF-8; the rest are plain labels.
  return Buffer.concat([...parts.map((p) => Buffer.from(p, "utf8")).map((b) => Buffer.concat([Buffer.from([Math.min(63, b.length)]), b.subarray(0, 63)])), Buffer.from([0])]);
}
function encodeInstance(label, rest) {
  const b = Buffer.from(label, "utf8").subarray(0, 63);
  return Buffer.concat([Buffer.from([b.length]), b, encodeName(rest)]);
}
function record(nameBuf, type, cls, ttl, data) {
  const h = Buffer.alloc(10);
  h.writeUInt16BE(type, 0);
  h.writeUInt16BE(cls, 2);
  h.writeUInt32BE(ttl, 4);
  h.writeUInt16BE(data.length, 8);
  return Buffer.concat([nameBuf, h, data]);
}
function readName(buf, off) {
  const labels = [];
  let jumped = false;
  let end = off;
  for (let guard = 0; guard < 64; guard++) {
    const len = buf[off];
    if (len === undefined) {
      throw new Error("short packet");
    }
    if (len === 0) {
      off++;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) {
        end = off + 2;
      }
      off = ((len & 0x3f) << 8) | buf[off + 1];
      jumped = true;
      continue;
    }
    labels.push(buf.subarray(off + 1, off + 1 + len).toString("utf8"));
    off += 1 + len;
  }
  return { name: labels.join("."), next: jumped ? end : off };
}
/** The questions of a DNS message (null: a response, or not DNS). */
export function parseQuery(buf) {
  if (buf.length < 12 || buf.readUInt16BE(2) & 0x8000) {
    return null;
  }
  const id = buf.readUInt16BE(0);
  const n = buf.readUInt16BE(4);
  const questions = [];
  let off = 12;
  for (let i = 0; i < n; i++) {
    const { name, next } = readName(buf, off);
    questions.push({ name: name.toLowerCase(), type: buf.readUInt16BE(next), unicast: Boolean(buf.readUInt16BE(next + 2) & 0x8000) });
    off = next + 4;
  }
  return { id, questions };
}

/**
 * The records announcing this session: PTR (the service), SRV (port, host), TXT (v, n, fp, p),
 * A (addresses). `ttl` 0: the goodbye.
 */
export function announcement({ instance, host, port, txt, addresses, ttl = 120 }) {
  const inst = encodeInstance(instance, SERVICE);
  const hostName = encodeName(`${host}.local`);
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(0, 0);
  srv.writeUInt16BE(0, 2);
  srv.writeUInt16BE(port, 4);
  const txtData = Buffer.concat(Object.entries(txt).map(([k, v]) => {
    const s = Buffer.from(`${k}=${v}`, "utf8").subarray(0, 255);
    return Buffer.concat([Buffer.from([s.length]), s]);
  }));
  const long = ttl ? 4500 : 0;
  const answers = [record(encodeName(SERVICE), 12, 1, long, inst), record(inst, 33, 0x8001, ttl, Buffer.concat([srv, hostName])), record(inst, 16, 0x8001, long, txtData), ...addresses.map((a) => record(hostName, 1, 0x8001, ttl, Buffer.from(a.split(".").map(Number))))];
  const head = Buffer.alloc(12);
  head.writeUInt16BE(0x8400, 2); // a response, authoritative
  head.writeUInt16BE(answers.length, 6);
  return Buffer.concat([head, ...answers]);
}

/**
 * Announce this session on the local network and answer who asks for CrowdCode™
 * (`_crowdcode._tcp`). Returns { stop() } (says goodbye). Failing to (port 5353 taken
 * exclusively, no multicast) only means the app won't list it: the QR code still works.
 */
export function advertise({ instance, port, txt, addresses = lanAddresses(), host = `crowdcode-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40)}`, log = () => {} }) {
  const lower = { service: SERVICE, instance: `${instance}.${SERVICE}`.toLowerCase(), host: `${host}.local`, meta: "_services._dns-sd._udp.local" };
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  const packet = (ttl) => announcement({ instance, host, port, txt, addresses, ttl });
  const send = (buf, to = MDNS) => sock.send(buf, to.port, to.address, () => {});
  let open = false;
  sock.on("error", (err) => {
    log(`network announcement off (${err.code ?? err.message}): phones can still pair with the QR code`);
    try {
      sock.close();
    } catch {
      // closed
    }
  });
  sock.on("message", (msg, rinfo) => {
    let q;
    try {
      q = parseQuery(msg);
    } catch {
      return;
    }
    if (!q) {
      return;
    }
    const asks = q.questions.some((x) => x.name === lower.service || x.name === lower.instance || x.name === lower.host || x.name === lower.meta);
    if (!asks) {
      return;
    }
    let reply = packet(120);
    if (q.questions.some((x) => x.name === lower.meta) && !q.questions.some((x) => x.name !== lower.meta)) {
      // "Which services are here?": just the type.
      const head = Buffer.alloc(12);
      head.writeUInt16BE(0x8400, 2);
      head.writeUInt16BE(1, 6);
      reply = Buffer.concat([head, record(encodeName(lower.meta), 12, 1, 4500, encodeName(SERVICE))]);
    }
    if (rinfo.port !== MDNS.port) {
      // A one-shot query from an ordinary resolver: answered to it, with its id.
      reply.writeUInt16BE(q.id, 0);
      send(reply, rinfo);
    } else if (q.questions.every((x) => x.unicast)) {
      send(reply, rinfo);
    } else {
      send(reply);
    }
  });
  sock.bind(MDNS.port, () => {
    try {
      sock.setMulticastTTL(255);
      sock.setMulticastLoopback(true);
      const ifs = os.networkInterfaces();
      let joined = 0;
      for (const list of Object.values(ifs)) {
        for (const a of list ?? []) {
          if ((a.family === "IPv4" || a.family === 4) && !a.internal) {
            try {
              sock.addMembership(MDNS.address, a.address);
              joined++;
            } catch {
              // that interface has no multicast
            }
          }
        }
      }
      if (!joined) {
        sock.addMembership(MDNS.address);
      }
      open = true;
      send(packet(120));
      setTimeout(() => open && send(packet(120)), 1000).unref?.();
    } catch (err) {
      sock.emit("error", err);
    }
  });
  return {
    stop() {
      const close = () => {
        try {
          sock.close();
        } catch {
          // closed
        }
      };
      if (!open) {
        close();
        return;
      }
      open = false;
      // The goodbye (TTL 0), then the socket closes.
      sock.send(packet(0), MDNS.port, MDNS.address, close);
    },
  };
}
