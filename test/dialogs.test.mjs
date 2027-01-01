// The menu's dialogs: their endpoints (the same sign-in, Origin and header rules as every
// action of the page), what they show (app-info.mjs), the changes they make, and the words they
// use (menu items and buttons, never a command to type).

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { appAction, appInfo } from "../src/app-info.mjs";
import { checkFix, menuWords, namesCommand, namesSlash, pageMessage } from "../src/fixes.mjs";
import { fixWords } from "../src/web-procs.mjs";
import { createWebFront, pageWords } from "../src/web-session.mjs";
import { tmpRoot } from "./helpers.mjs";

const sink = () => new Writable({ write: (_c, _e, cb) => cb() });

function request(port, { method = "GET", pathName = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathName, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        let json = null;
        try {
          json = JSON.parse(data);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, json, text: data });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function envOf(root) {
  const env = { ...process.env, HOME: root, CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), CROWDCODE_NO_OLLAMA_PROBE: "1" };
  fs.mkdirSync(env.CROWDCODE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(env.CROWDCODE_STATE_DIR, { recursive: true });
  return env;
}

/** A web front with a stand-in session, signed in: post(action, body, { cookie, origin, header }). */
async function front(env, session = {}) {
  const root = path.dirname(env.CROWDCODE_STATE_DIR);
  const f = await createWebFront({ o: { open: false, project: root }, stdout: sink(), env });
  f.attach({ state: async () => ({}), activity: () => {}, dialog: async () => ({ ok: true }), ...session });
  const url = new URL(f.server.url);
  const port = Number(url.port);
  const signin = await request(port, { pathName: `/?t=${url.searchParams.get("t")}`, headers: { host: `127.0.0.1:${port}` } });
  const cookie = String(signin.headers["set-cookie"]).split(";")[0];
  const post = (what, body = {}, { withCookie = true, origin = `http://127.0.0.1:${port}`, header = true } = {}) =>
    request(port, { method: "POST", pathName: `/api/${what}`, headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...(withCookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(header ? { "x-crowdcode": "1" } : {}) }, body: JSON.stringify(body) });
  return { f, port, post };
}

test("dialog endpoints: refused without the session's secret, from another page, or without the page's header", async () => {
  const env = envOf(tmpRoot());
  const { f, post } = await front(env);
  try {
    for (const what of ["info", "act", "dialog", "job"]) {
      const body = what === "info" ? { name: "approvals" } : what === "act" ? { name: "training-approve-all" } : what === "dialog" ? { name: "status" } : { action: "servers-stop" };
      assert.equal((await post(what, body, { withCookie: false })).status, 401, `${what} without the secret`);
      assert.equal((await post(what, body, { origin: "http://evil.example" })).status, 403, `${what} from another page`);
      assert.equal((await post(what, body, { header: false })).status, 403, `${what} without the page's header`);
    }
  } finally {
    await f.close();
  }
});

test("dialog endpoints: info and act show and change through app-info; names and arguments are checked", async () => {
  const env = envOf(tmpRoot());
  const { f, post } = await front(env);
  try {
    const r = await post("info", { name: "approvals" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.rules, []);
    assert.equal((await post("info", { name: "../../etc" })).status, 400);
    assert.equal((await post("info", { name: "__proto__" })).status, 400);
    assert.equal((await post("act", { name: "rm -rf" })).status, 400);
    assert.equal((await post("act", { name: "round-remove", args: { name: "../x" } })).status, 400);
    assert.equal((await post("act", { name: "training-approve", args: { runId: "nope; ls" } })).status, 400);
    const s = await post("info", { name: "servers" });
    assert.equal(s.status, 200);
    assert.deepEqual(s.json.servers, []);
  } finally {
    await f.close();
  }
});

test("dialog endpoints: a session dialog's words name menu items; a locked session refuses every dialog", async () => {
  const env = envOf(tmpRoot());
  let asked = null;
  const { f, post } = await front(env, { dialog: async (name, args) => ((asked = [name, args]), { ok: true, text: "learning from this session: off (/learn on to start)", json: '{"a":"/undo"}' }) });
  try {
    const r = await post("dialog", { name: "learn", args: { on: true } });
    assert.equal(r.status, 200);
    assert.deepEqual(asked, ["learn", { on: true }]);
    assert.equal(r.json.text, "learning from this session: off (Live learning in the menu to start)");
    assert.equal(r.json.json, '{"a":"/undo"}', "a receipt's text stays as it is");
    const lock = f.createLock({ unlock: async () => {}, factorName: async () => "your passkey", onLock: () => {}, onUnlock: () => {} });
    lock.lock();
    for (const what of ["info", "act", "dialog", "job"]) {
      assert.equal((await post(what, { name: "status", action: "servers-stop" })).status, 423, what);
    }
  } finally {
    await f.close();
  }
});

test("dialog endpoints: a job is a fixed action with checked arguments, run as events and drawn in its dialog", async () => {
  const env = envOf(tmpRoot());
  const { f, post } = await front(env);
  try {
    assert.equal((await post("job", { action: "sh", args: {} })).status, 400);
    assert.equal((await post("job", { action: "use-model", args: { id: "x; rm -rf /" } })).status, 400);
    assert.equal((await post("job", { action: "factor-scope", args: { scope: "everything", on: true } })).status, 400);
    assert.equal((await post("job", { action: "factor-add", args: { kind: "passkey", extra: 1 } })).status, 400);
    const seen = [];
    const off = f.hub.subscribe((ev) => seen.push(ev), f.hub.seq);
    const r = await post("job", { action: "servers-stop", args: {}, tag: "servers-abc" });
    assert.equal(r.status, 200);
    const end = await new Promise((resolve) => {
      const t = setInterval(() => {
        const e = seen.find((x) => x.type === "procEnd" && x.id === r.json.id);
        if (e) {
          clearInterval(t);
          resolve(e);
        }
      }, 100);
    });
    off();
    const proc = seen.find((x) => x.type === "proc" && x.id === r.json.id);
    assert.equal(proc.tag, "servers-abc");
    assert.match(proc.cmd, /app-fix servers-stop --events$/);
    const out = seen.filter((x) => x.type === "procOut" && x.id === r.json.id).map((x) => x.text).join("");
    assert.match(out, /"type":"done","ok":true/);
    assert.equal(end.code, 0);
  } finally {
    await f.close();
  }
});

test("app-info: the second factor, training candidates and rounds, as data; approving and forgetting change them", async () => {
  const env = envOf(tmpRoot());
  const fx = await appInfo("factor", { env });
  assert.deepEqual(fx.scopes.map((s) => s.id), ["launch", "commands", "always", "undo"]);
  assert.ok(fx.scopes.every((s) => !namesSlash(s.what) && !namesCommand(s.what)), JSON.stringify(fx.scopes));
  const dir = path.join(env.CROWDCODE_STATE_DIR, "training");
  fs.mkdirSync(dir, { recursive: true });
  const id = "0123abcd-0000-4000-8000-000000000001";
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ schema: "crowdcode-training-candidate-v1", run_id: id, status: "candidate", outcome: "kept", task: "fix the parser", messages: [{ role: "user", content: "fix the parser" }], created_at: new Date().toISOString() }));
  let t = await appInfo("training", { env });
  assert.equal(t.candidates.length, 1);
  assert.equal(t.candidates[0].approved, false);
  assert.match((await appAction("training-approve", { runId: id }, { env })).text, /approved/);
  t = await appInfo("training", { env });
  assert.equal(t.candidates[0].approved, true);
  await appAction("training-revoke", { runId: id }, { env });
  assert.equal((await appInfo("training", { env })).candidates[0].approved, false);
  await appAction("training-forget", { runId: id }, { env });
  assert.equal((await appInfo("training", { env })).candidates.length, 0);
  await assert.rejects(appAction("training-approve", { runId: id }, { env }), /not kept/);
  assert.deepEqual((await appInfo("rounds", { env })).rounds, []);
  await assert.rejects(appAction("round-remove", { name: "crowdcode-lora-r../x" }, { env }), /which round/);
  assert.deepEqual((await appInfo("conversations", { env })).conversations, []);
  assert.equal((await appInfo("bugs", { env })).points, 0);
});

test("app-info: the doctor's checks for a dialog name buttons and menu items, never commands", async () => {
  const env = envOf(tmpRoot());
  const r = await appInfo("doctor", { env });
  for (const c of r.checks) {
    for (const t of [c.text, c.fix ?? ""]) {
      assert.equal(namesCommand(t), false, t);
      assert.equal(namesSlash(t), false, t);
    }
  }
});

test("page words: /commands become menu items, ccode commands become buttons; actions and their words are checked", () => {
  const said = [
    "learning from this session: off (/learn on to start)",
    'CrowdCode™ asks for it when it starts, for "always" answers and for /undo; /factor changes that (it asks for the factor).',
    "switch: /model N, or /model ORG/NAME for any Hugging Face model · find one: /model search NAME",
    "this session is fennel3: other CrowdCode™ sessions on this computer reach it by that name (/sessions lists them)",
    "no second factor is enrolled, so nothing could be approved. Enroll one first: /factor enroll passkey (or /factor enroll key for a FIDO2 security key)",
    "the screen locks by itself after never without a key; /lock after N or /lock after off",
    "nothing to undo yet; run ccode setup first",
  ];
  for (const t of said) {
    const m = pageMessage(t).text;
    assert.equal(namesSlash(m), false, m);
    assert.equal(namesCommand(m), false, m);
  }
  assert.equal(menuWords("files in /srv/x/model/undo stay"), "files in /srv/x/model/undo stay", "paths are not commands");
  assert.deepEqual(pageWords({ text: "/help", file: "/x/help", list: ["/compact"] }), { text: "Help in the menu", file: "/x/help", list: ["Compact the conversation in the menu"] });
  // The jobs' words: the action and its arguments as one JSON word, never a shell line.
  assert.deepEqual(fixWords({ action: "use-model", args: { id: "Qwen/Qwen3-8B", engine: "llama.cpp" } }), ["app-fix", "use-model", '{"id":"Qwen/Qwen3-8B","engine":"llama.cpp"}', "--events"]);
  assert.deepEqual(fixWords({ action: "install-runtime", args: { engine: "trainer" } }), ["app-fix", "install-runtime", "trainer", "--events"]);
  for (const bad of [{ action: "use-model", args: { id: "../../etc/passwd" } }, { action: "use-model", args: { id: "a b" } }, { action: "factor-remove", args: { id: "x\ny" } }, { action: "train", args: { dryRun: "yes" } }, { action: "choose-model", args: { search: "x".repeat(101) } }]) {
    assert.throws(() => checkFix(bad), /not allowed|takes no argument/, JSON.stringify(bad));
  }
  assert.ok(checkFix({ action: "factor-scope", args: { scope: "undo", on: false } }));
});
