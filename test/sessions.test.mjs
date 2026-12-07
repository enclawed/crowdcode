import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { SPECIES } from "../src/session-words.mjs";
import { MAX_MESSAGE, checkMessage, createIdentity, fingerprintOf, labelOf, listSessions, nameOf, printable, resolveSession, sessionsDir, startSession } from "../src/sessions.mjs";
import { preActionEventOf } from "../src/tools.mjs";
import { tmpRoot } from "./helpers.mjs";

/** Send a raw line to a session's socket; resolves to its JSON answer. */
function raw(socket, line) {
  return new Promise((resolve, reject) => {
    const c = net.connect(socket);
    let got = "";
    c.setEncoding("utf8");
    c.on("data", (d) => (got += d));
    c.on("end", () => resolve(JSON.parse(got.trim())));
    c.on("error", reject);
    c.on("connect", () => c.write(`${line}\n`));
  });
}

/** A message from `from` to `to`, signed by `signer` (by default the sender), with changes. */
function message(from, to, text, { signer = from, ...over } = {}) {
  const m = { v: 1, from: from.id, to: to.id, ts: Date.now(), nonce: randomBytes(16).toString("hex"), text, ...over };
  m.sig = signer.sign(Buffer.from(JSON.stringify([m.v, m.from, m.to, m.ts, m.nonce, m.text]))).toString("base64");
  return m;
}

test("names: a species and a digit from the key's fingerprint (gorilla6); the same key always the same name", () => {
  assert.equal(SPECIES.length, 512);
  assert.equal(new Set(SPECIES).size, 512);
  assert.ok(SPECIES.every((w) => /^[a-z]+$/.test(w)), "one lowercase word each");
  const a = createIdentity();
  assert.equal(a.id, fingerprintOf(a.publicKey));
  assert.equal(a.name, nameOf(a.id));
  assert.match(a.name, /^[a-z]+[0-9]$/);
  // The first 9 bits pick the species, the third byte the digit.
  assert.equal(nameOf("000000"), `${SPECIES[0]}0`);
  assert.equal(nameOf("ff8009"), `${SPECIES[511]}9`);
  assert.equal(nameOf(`${(SPECIES.indexOf("gorilla") >> 1).toString(16).padStart(2, "0")}${(SPECIES.indexOf("gorilla") & 1) ? "80" : "00"}06`), "gorilla6");
  assert.equal(labelOf(a), `${a.name} [${a.id.slice(0, 6)}]`);
  assert.notEqual(createIdentity().id, a.id);
});

test("two sessions see each other and exchange a message; the receiver knows the sender for certain", async () => {
  const stateDir = tmpRoot();
  const heard = [];
  const a = await startSession({ stateDir, project: "/p/a" });
  const b = await startSession({ stateDir, project: "/p/b", onMessage: (m) => heard.push(m) });
  try {
    assert.deepEqual(a.list().map((s) => s.id), [b.id]);
    assert.deepEqual(b.list().map((s) => s.id), [a.id]);
    // Owner-only: the folder, the entry and the socket.
    assert.equal(fs.statSync(sessionsDir(stateDir)).mode & 0o777, 0o700);
    const entry = path.join(sessionsDir(stateDir), `${a.id.slice(0, 16)}.json`);
    assert.equal(fs.statSync(entry).mode & 0o777, 0o600);
    assert.equal(fs.statSync(a.list()[0].socket).mode & 0o777, 0o600);
    const to = await a.send(b.name, "the API changed: call it with { retries: 3 }");
    assert.equal(to.id, b.id);
    assert.equal(heard.length, 1);
    assert.equal(heard[0].from, a.id);
    assert.equal(heard[0].fromLabel, a.label);
    assert.equal(heard[0].project, "/p/a");
    assert.equal(b.inbox, 1);
    assert.equal(b.takeInbox()[0].text, "the API changed: call it with { retries: 3 }");
    assert.equal(b.inbox, 0);
    await assert.rejects(a.send(a.name, "me"), /no running session/, "never to itself");
    await assert.rejects(a.send(b.name, "x".repeat(MAX_MESSAGE + 1)), /longer than/);
  } finally {
    await a.close();
    await b.close();
  }
  assert.deepEqual(listSessions(stateDir), [], "closing removes the entries");
});

test("attack: forged, tampered, replayed, misdirected, stale, oversized and unregistered messages are all refused", async () => {
  const stateDir = tmpRoot();
  const a = await startSession({ stateDir, project: "/p/a" });
  const b = await startSession({ stateDir, project: "/p/b" });
  const socket = listSessions(stateDir).find((s) => s.id === b.id).socket;
  try {
    const mallory = createIdentity(); // not registered
    const send = (m) => raw(socket, JSON.stringify(m));
    // Signed with a key that is not the claimed sender's: impersonation.
    const forged = message({ id: a.id }, b, "from a, honestly", { signer: mallory });
    assert.match((await send(forged)).error, /signature/);
    // A genuine message from an unregistered key.
    assert.match((await send(message(mallory, b, "hi"))).error, /not a running session/);
    // Tampering after signing (the text), and a message for someone else.
    const other = createIdentity();
    assert.match((await send({ ...message(mallory, b, "x"), from: a.id })).error, /signature/);
    assert.match((await send(message(mallory, other, "hi"))).error, /not for this session/);
    // Stale, future, oversized, malformed.
    assert.match((await send(message(mallory, b, "x", { ts: Date.now() - 10 * 60 * 1000 }))).error, /too old/);
    assert.match((await send(message(mallory, b, "x", { ts: Date.now() + 10 * 60 * 1000 }))).error, /too old|future/);
    assert.match((await send(message(mallory, b, "x".repeat(MAX_MESSAGE + 1)))).error, /longer than/);
    assert.match((await send({ v: 1, to: b.id })).error, /not a message/);
    assert.equal(b.inbox, 0, "nothing refused reaches the inbox");
  } finally {
    await a.close();
    await b.close();
  }
});

test("attack: a replayed genuine message is received once; checkMessage refuses the second copy", () => {
  const stateDir = tmpRoot();
  const a = createIdentity();
  const b = createIdentity();
  fs.mkdirSync(sessionsDir(stateDir), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(sessionsDir(stateDir), `${a.id.slice(0, 16)}.json`),
    JSON.stringify({ v: 1, id: a.id, name: a.name, publicKey: a.publicKey.toString("base64"), pid: process.pid, project: "/p/a", started: new Date().toISOString(), socket: "/nowhere" }),
  );
  const seen = new Map();
  const m = message(a, b, "once");
  assert.equal(checkMessage(m, { self: b, stateDir, seen }).id, a.id);
  assert.throws(() => checkMessage(m, { self: b, stateDir, seen }), /replay/);
});

test("attack: registry entries whose id or name does not follow from their key, or whose process is gone, are not listed", () => {
  const stateDir = tmpRoot();
  const dir = sessionsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (who, over) => {
    const e = { v: 1, id: who.id, name: who.name, publicKey: who.publicKey.toString("base64"), pid: process.pid, project: "/p", started: new Date().toISOString(), socket: "/s", ...over };
    fs.writeFileSync(path.join(dir, `${(over.fileId ?? who.id).slice(0, 16)}.json`), JSON.stringify(e));
  };
  const good = createIdentity();
  write(good, {});
  const vain = createIdentity();
  write(vain, { name: "lion1" }); // a nicer name than its key gives
  const thief = createIdentity();
  write(thief, { publicKey: good.publicKey.toString("base64"), fileId: thief.id }); // another's key under its own id
  const dead = createIdentity();
  write(dead, { pid: 2 ** 22 + 12345 });
  assert.deepEqual(listSessions(stateDir).map((s) => s.id), [good.id]);
  assert.ok(!fs.existsSync(path.join(dir, `${dead.id.slice(0, 16)}.json`)), "a dead session's entry is removed");
});

test("names resolve exactly; a shared name needs its hex digits; nothing else matches", () => {
  const mk = (id, name) => ({ id, name });
  const list = [mk(`aaaa${"0".repeat(60)}`, "gorilla6"), mk(`bbbb${"0".repeat(60)}`, "gorilla6"), mk(`cccc${"0".repeat(60)}`, "lynx3")];
  assert.equal(resolveSession(list, "lynx3").id, list[2].id);
  assert.equal(resolveSession(list, "Lynx3").id, list[2].id);
  assert.equal(resolveSession(list, "gorilla6 [bbbb00]").id, list[1].id);
  assert.equal(resolveSession(list, "cccc").id, list[2].id);
  assert.throws(() => resolveSession(list, "gorilla6"), /names 2 sessions: gorilla6 \[aaaa00\], gorilla6 \[bbbb00\]/);
  assert.throws(() => resolveSession(list, "gorilla"), /no running session/, "the digit belongs to the name");
  assert.throws(() => resolveSession(list, "lynx4"), /no running session/);
  assert.throws(() => resolveSession(list, "ccc"), /no running session/, "an id prefix needs 4 digits");
});

test("attack: another session's text cannot drive the terminal (escape sequences become spaces)", () => {
  const evil = "ok\u001b]0;pwned\u0007\u001b[2J\u009b31mred\r\nnext";
  const shown = printable(evil);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(shown));
  assert.match(shown, /ok/);
  assert.match(shown, /\nnext/, "a line break stays");
});

test("Enclawed decides each session tool: listing and reading are the session's own; sending is unknown (asked, or refused with no person)", () => {
  const engine = { actor: { sessionId: "s", subagentId: null }, projectDir: "/p", approvalRoute: "person" };
  assert.equal(preActionEventOf({ callId: "1", name: "list_sessions", args: {}, engine }).kind, "session");
  assert.equal(preActionEventOf({ callId: "2", name: "read_messages", args: {}, engine }).kind, "session");
  const send = preActionEventOf({ callId: "3", name: "send_message", args: { to: "gorilla6", text: "hi" }, engine });
  assert.equal(send.kind, "unknown");
  assert.deepEqual(send.params, { to: "gorilla6", text: "hi" });
});

test("a private sessions folder that another user could write is refused", async () => {
  const stateDir = tmpRoot();
  fs.mkdirSync(sessionsDir(stateDir), { recursive: true, mode: 0o777 });
  fs.chmodSync(sessionsDir(stateDir), 0o777);
  await assert.rejects(startSession({ stateDir, project: "/p" }), /not a private directory/);
});
