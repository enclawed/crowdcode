// CrowdCode™ sessions on the same computer see each other and send each other messages.
//
// Identity: each session makes an Ed25519 key pair when it starts (the private key stays in
// its memory, never on disk). Its id is the SHA-256 fingerprint of the public key; its easy
// name is a species and a digit the fingerprint picks (session-words.mjs), shown with the
// fingerprint's first six hex digits: "gorilla6 [3fa9c2]". The name follows from the key and
// nothing else, so anyone can check that a name belongs to a key.
//
// Discovery: a running session leaves <state>/peers/<id16>.json (its name, public key,
// process id, project and socket), owner-only, and removes it when it ends; an entry whose
// process is gone, or whose name or id does not follow from its key, is not listed.
//
// Messages: one JSON line over the receiver's local socket (an owner-only Unix socket, a
// named pipe on Windows), signed by the sender's key over (version, from, to, time, nonce,
// text). The receiver checks the signature against the sender's entry, that the message is
// for it, recent (5 minutes), not seen before (nonce) and at most 64 KB. What arrives waits
// in the session's inbox: shown to the person at once, read by the model only through its
// read_messages tool (a call Enclawed decides, whose result Enclawed cleans like any other),
// never counted as the person's own words, and never starting a task by itself.
//
// The other sessions are the same person's, on the same account: the signatures make a
// message's sender certain among them (a session cannot speak as another), not trusted.

import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { SPECIES } from "./session-words.mjs";

export const MAX_MESSAGE = 64 * 1024;
const FRESH_MS = 5 * 60 * 1000;
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/** The fingerprint of a raw Ed25519 public key: 64 hex digits. */
export const fingerprintOf = (publicKey) => createHash("sha256").update(publicKey).digest("hex");

/** The easy name a fingerprint gives: a species (its first 9 bits) and a digit (its third byte), e.g. gorilla6. */
export function nameOf(id) {
  const b = Buffer.from(String(id).slice(0, 6), "hex");
  return b.length === 3 ? `${SPECIES[(b[0] << 1) | (b[1] >> 7)]}${b[2] % 10}` : "unknown";
}

/** How a session is shown: its name and the first six hex digits of its id. */
export const labelOf = (s) => `${s.name} [${s.id.slice(0, 6)}]`;

/** A new identity: key pair, id and name. The private key never leaves this object. */
export function createIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_ED25519.length));
  const id = fingerprintOf(raw);
  return Object.freeze({ id, name: nameOf(id), publicKey: raw, sign: (data) => sign(null, data, privateKey) });
}

function verifySignature(publicKey, data, signature) {
  try {
    const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, publicKey]), format: "der", type: "spki" });
    return verify(null, data, key, signature);
  } catch {
    return false;
  }
}

/** What a message's signature covers. */
const signedPart = (m) => Buffer.from(JSON.stringify([m.v, m.from, m.to, m.ts, m.nonce, m.text]));

// Its own folder: <state>/sessions holds Enclawed's session directories (servers.mjs reads them).
export const sessionsDir = (stateDir) => path.join(stateDir, "peers");

/** The owner-only directory, made if missing; refused when another user owns it or others can write it. */
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) {
    throw new Error(`${dir} is not a private directory of this user; sessions cannot be listed or reached`);
  }
  return dir;
}

/** Where a session listens: a Unix socket in the sessions folder (or a short private one), a named pipe on Windows. */
export function socketPathFor(stateDir, id, { platform = process.platform } = {}) {
  if (platform === "win32") {
    const user = createHash("sha256").update(os.userInfo().username).digest("hex").slice(0, 8);
    return `\\\\.\\pipe\\crowdcode-${user}-${id.slice(0, 16)}`;
  }
  const p = path.join(sessionsDir(stateDir), `${id.slice(0, 16)}.sock`);
  if (Buffer.byteLength(p) <= 100) {
    return p;
  }
  // Unix socket paths are short (108 bytes): a private folder of this user under the temp dir.
  return path.join(os.tmpdir(), `crowdcode-${process.getuid?.() ?? "u"}-sessions`, `${id.slice(0, 16)}.sock`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** One registry entry, checked: its id and name follow from its key, and its process runs. Null otherwise. */
function readEntry(file) {
  let e;
  try {
    e = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!e || e.v !== 1 || typeof e.publicKey !== "string" || typeof e.socket !== "string" || !Number.isInteger(e.pid)) {
    return null;
  }
  const publicKey = Buffer.from(e.publicKey, "base64");
  const id = fingerprintOf(publicKey);
  if (publicKey.length !== 32 || e.id !== id || e.name !== nameOf(id) || path.basename(file) !== `${id.slice(0, 16)}.json`) {
    return null;
  }
  return { ...e, publicKey };
}

/** The sessions running now (stale entries are removed), oldest first. */
export function listSessions(stateDir) {
  const dir = sessionsDir(stateDir);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const file = path.join(dir, n);
    const e = readEntry(file);
    if (e && alive(e.pid)) {
      out.push(e);
    } else if (e) {
      fs.rmSync(file, { force: true }); // its process is gone
    }
  }
  return out.toSorted((a, b) => String(a.started).localeCompare(String(b.started)));
}

/**
 * The one session `query` names: its full id, an id prefix (4+ hex digits), its easy name
 * (gorilla6), or "name [hex]". Throws, naming the candidates, when it names none or several.
 */
export function resolveSession(list, query) {
  const q = String(query ?? "").trim().toLowerCase();
  const m = /^([a-z]+[0-9])\s*\[([0-9a-f]{4,64})\]$/.exec(q);
  const matches = list.filter((s) =>
    m ? s.name === m[1] && s.id.startsWith(m[2]) : s.id === q || (/^[0-9a-f]{4,64}$/.test(q) && s.id.startsWith(q)) || s.name === q,
  );
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error(`"${query}" names ${matches.length} sessions: ${matches.map(labelOf).join(", ")}; add the hex digits, e.g. ${labelOf(matches[0])}`);
  }
  throw new Error(`no running session is "${query}"${list.length ? `; running: ${list.map(labelOf).join(", ")}` : ""}`);
}

/** Check a message for `self`; returns the sender's entry or throws why it is refused. */
export function checkMessage(msg, { self, stateDir, seen, now = Date.now() }) {
  if (!msg || msg.v !== 1 || typeof msg.text !== "string" || typeof msg.nonce !== "string" || typeof msg.sig !== "string") {
    throw new Error("not a message");
  }
  if (msg.to !== self.id) {
    throw new Error("not for this session");
  }
  if (Buffer.byteLength(msg.text) > MAX_MESSAGE) {
    throw new Error(`longer than ${MAX_MESSAGE} bytes`);
  }
  if (!Number.isFinite(msg.ts) || Math.abs(now - msg.ts) > FRESH_MS) {
    throw new Error("too old, or from the future");
  }
  if (typeof msg.from !== "string" || !/^[0-9a-f]{64}$/.test(msg.from) || msg.from === self.id) {
    throw new Error("no sender");
  }
  const sender = readEntry(path.join(sessionsDir(stateDir), `${msg.from.slice(0, 16)}.json`));
  if (!sender || sender.id !== msg.from) {
    throw new Error("the sender is not a running session");
  }
  if (!verifySignature(sender.publicKey, signedPart(msg), Buffer.from(msg.sig, "base64"))) {
    throw new Error("the signature does not match the sender's key");
  }
  const key = `${msg.from}:${msg.nonce}`;
  if (seen.has(key)) {
    throw new Error("already received (a replay)");
  }
  seen.set(key, now);
  for (const [k, t] of seen) {
    if (now - t > 2 * FRESH_MS) {
      seen.delete(k);
    }
  }
  return sender;
}

/**
 * This session among the others: registers it, listens for messages, and returns
 * { id, name, label, list, send, inbox, takeInbox, close }. `onMessage(m)` hears each
 * message as it arrives ({ from, fromName, fromLabel, project, text, ts }).
 */
export async function startSession({ stateDir, project, version = null, onMessage = () => {}, identity = createIdentity(), log = () => {} }) {
  const dir = privateDir(sessionsDir(stateDir));
  const socket = socketPathFor(stateDir, identity.id);
  if (process.platform !== "win32") {
    privateDir(path.dirname(socket));
    fs.rmSync(socket, { force: true });
  }
  const seen = new Map();
  const inbox = [];
  const server = net.createServer((conn) => {
    let buf = "";
    let done = false;
    const answer = (o) => {
      if (!done) {
        done = true;
        conn.end(`${JSON.stringify(o)}\n`);
      }
    };
    conn.setEncoding("utf8");
    conn.setTimeout(5000, () => conn.destroy());
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > MAX_MESSAGE * 2 + 4096) {
        answer({ ok: false, error: "too long" });
        conn.destroy();
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl < 0) {
        return;
      }
      let msg;
      try {
        msg = JSON.parse(buf.slice(0, nl));
        const sender = checkMessage(msg, { self: identity, stateDir, seen });
        const m = Object.freeze({ from: sender.id, fromName: sender.name, fromLabel: labelOf(sender), project: sender.project ?? null, text: msg.text, ts: msg.ts });
        inbox.push(m);
        answer({ ok: true });
        try {
          onMessage(m);
        } catch (err) {
          log(`message handler: ${err.message}`);
        }
      } catch (err) {
        answer({ ok: false, error: err.message });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
  server.unref();
  if (process.platform !== "win32") {
    fs.chmodSync(socket, 0o600);
  }
  const entryFile = path.join(dir, `${identity.id.slice(0, 16)}.json`);
  const entry = { v: 1, id: identity.id, name: identity.name, publicKey: identity.publicKey.toString("base64"), pid: process.pid, project, started: new Date().toISOString(), socket, version };
  const tmp = `${entryFile}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry), { mode: 0o600 });
  fs.renameSync(tmp, entryFile);
  const cleanup = () => {
    fs.rmSync(entryFile, { force: true });
    if (process.platform !== "win32") {
      fs.rmSync(socket, { force: true });
    }
  };
  process.once("exit", cleanup);
  let closed = false;
  const self = {
    id: identity.id,
    name: identity.name,
    label: labelOf(identity),
    project,
    /** The other running sessions. */
    list: () => listSessions(stateDir).filter((s) => s.id !== identity.id),
    /** Send `text` to the session `to` names; resolves to its entry, or throws why it was not delivered. */
    async send(to, text) {
      const t = String(text ?? "");
      if (!t.trim()) {
        throw new Error("the message is empty");
      }
      if (Buffer.byteLength(t) > MAX_MESSAGE) {
        throw new Error(`the message is longer than ${MAX_MESSAGE} bytes`);
      }
      const target = resolveSession(self.list(), to);
      const msg = { v: 1, from: identity.id, to: target.id, ts: Date.now(), nonce: randomBytes(16).toString("hex"), text: t };
      msg.sig = identity.sign(signedPart(msg)).toString("base64");
      const reply = await new Promise((resolve, reject) => {
        const c = net.connect(target.socket);
        let got = "";
        c.setEncoding("utf8");
        c.setTimeout(5000, () => {
          c.destroy();
          reject(new Error(`${labelOf(target)} did not answer`));
        });
        c.on("error", (err) => reject(new Error(`${labelOf(target)} cannot be reached (${err.code ?? err.message})`)));
        c.on("data", (d) => {
          got += d;
        });
        c.on("end", () => {
          try {
            resolve(JSON.parse(got.trim()));
          } catch {
            reject(new Error(`${labelOf(target)} gave no answer`));
          }
        });
        c.on("connect", () => c.write(`${JSON.stringify(msg)}\n`));
      });
      if (!reply?.ok) {
        throw new Error(`${labelOf(target)} refused it: ${reply?.error ?? "no reason"}`);
      }
      return target;
    },
    /** Messages received and not read yet. */
    get inbox() {
      return inbox.length;
    },
    /** The messages received since the last call (the model's read_messages). */
    takeInbox() {
      return inbox.splice(0, inbox.length);
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      cleanup();
      process.removeListener("exit", cleanup);
      await new Promise((r) => server.close(() => r()));
    },
  };
  return self;
}

/** Another session's text as plain text for a terminal or a page: control characters (escape sequences) become spaces. */
export const printable = (t) => String(t).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");

/** "3 min", "2 h": how long ago an ISO time was. */
export function ageOf(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
}

/** The current session, for the model's tools (tools.mjs); null when none is running. */
let current = null;
export const setCurrentSession = (s) => {
  current = s;
};
export const currentSession = () => current;
