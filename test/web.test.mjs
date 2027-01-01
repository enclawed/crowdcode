// `ccode web`: the session in the browser. A scripted model, a real session, and
// the page's own requests (sign-in, events, messages, Enclawed's questions).

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { main } from "../src/cli.mjs";
import { createHub, createWebInput, createWebUi } from "../src/web-ui.mjs";
import { PAGE_COMMANDS, splitWords } from "../src/web-procs.mjs";
import { safeName } from "../src/web-session.mjs";
import { makeProject, mockServer, needsContainment, tmpRoot, toolCall } from "./helpers.mjs";

const sink = () => {
  let s = "";
  const w = new Writable({
    write(c, _e, cb) {
      s += c;
      w.onText?.(s);
      cb();
    },
  });
  w.text = () => s;
  return w;
};

/** One HTTP request to the session's server. */
function request(port, { method = "GET", pathName = "/", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathName, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

/** The session's events, as the page gets them. */
function events(port, cookie) {
  const got = [];
  const waiters = [];
  const req = http.request({ host: "127.0.0.1", port, path: "/events", headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } }, (res) => {
    let buf = "";
    res.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = block.split("\n").find((l) => l.startsWith("data: "));
        if (data) {
          got.push(JSON.parse(data.slice(6)));
          for (const w of [...waiters]) {
            w();
          }
        }
      }
    });
  });
  req.end();
  return {
    got,
    close: () => req.destroy(),
    until: (pred, ms = 20_000) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timed out; events: ${got.map((e) => e.type).join(",")}; said: ${got.filter((e) => e.type === "say" || e.type === "question").map((e) => e.text ?? e.prompt).join(" | ")}`)), ms);
        const check = () => {
          const hit = got.find(pred);
          if (hit) {
            clearTimeout(t);
            waiters.splice(waiters.indexOf(check), 1);
            resolve(hit);
          }
        };
        waiters.push(check);
        check();
      }),
  };
}

test("web: the secret signs the page in; nothing works without it, under another name, or from another page", needsContainment, async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const srv = await mockServer([
    { content: "", tool_calls: [toolCall("apply_patch", { path: "add.mjs", old_string: "a - b", new_string: "a + b" })] },
    { content: "Fixed: **add** now adds." },
  ]);
  const out = sink();
  const ready = new Promise((resolve) => (out.onText = (s) => /\/\?t=([\w-]+)/.test(s) && resolve(s)));
  const session = main(["web", "--base-url", srv.baseUrl, "--project", projectDir, "--no-open", "--no-stream"], { env: { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "state") }, stdout: out, stderr: sink() });
  try {
    const url = new URL(/(http:\/\/\S+\/\?t=[\w-]+)/.exec(await ready)[1]);
    const port = Number(url.port);
    const token = url.searchParams.get("t");
    // Without the secret: refused.
    assert.equal((await request(port, { pathName: "/api/state" })).status, 401);
    assert.equal((await request(port)).status, 401);
    assert.equal((await request(port, { pathName: "/?t=wrong" })).status, 403);
    // The secret becomes a cookie only this site reads.
    const signIn = await request(port, { pathName: `/?t=${token}` });
    assert.equal(signIn.status, 303);
    const setCookie = signIn.headers["set-cookie"][0];
    assert.match(setCookie, /HttpOnly; SameSite=Strict/);
    const cookie = setCookie.split(";")[0];
    const page = await request(port, { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.match(page.body, /<textarea id="input"/);
    assert.match(page.headers["content-security-policy"], /script-src 'self'/);
    assert.ok(!/unsafe-inline/.test(page.headers["content-security-policy"]));
    // Another name for this server (DNS rebinding): refused.
    assert.equal((await request(port, { headers: { Cookie: cookie, Host: `evil.example:${port}` } })).status, 421);
    // An action from another page: refused.
    const post = (what, body, extra = {}) => request(port, { method: "POST", pathName: `/api/${what}`, headers: { Cookie: cookie, "Content-Type": "application/json", "X-CrowdCode": "1", Origin: `http://127.0.0.1:${port}`, ...extra }, body: JSON.stringify(body) });
    assert.equal((await post("send", { text: "hi" }, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await post("send", { text: "hi" }, { "X-CrowdCode": "" })).status, 403);

    // The session: a task from the page, its tool call with Enclawed's verdict, the diff, the reply.
    const ev = events(port, cookie);
    await ev.until((e) => e.type === "hello");
    assert.equal((await post("send", { text: "fix add" })).status, 200);
    await ev.until((e) => e.type === "you" && e.text === "fix add");
    const tool = await ev.until((e) => e.type === "tool");
    assert.equal(tool.name, "apply_patch");
    assert.equal(tool.args.path, "add.mjs");
    await ev.until((e) => e.type === "toolVerdict" && e.allowed);
    const edit = await ev.until((e) => e.type === "edit");
    assert.equal(edit.added, 1);
    assert.ok(edit.rows.some((r) => r.kind === "+" && r.text.includes("a + b")));
    await ev.until((e) => e.type === "assistant" || (e.type === "stream" && /Fixed/.test(e.text)));
    await ev.until((e) => e.type === "running" && e.running === false);
    assert.equal(fs.readFileSync(path.join(projectDir, "add.mjs"), "utf8"), "export const add = (a, b) => a + b;\n");
    // A command from the page answers in the page.
    await post("send", { text: "/status" });
    await ev.until((e) => e.type === "say" && /1 task\(s\): 1 kept/.test(e.text));
    // A file from the page: kept in the session's folder, put in the message as @path.
    const up = await request(port, { method: "POST", pathName: "/api/upload", headers: { Cookie: cookie, "X-CrowdCode": "1", "X-File-Name": encodeURIComponent("../../notes.txt"), "Content-Type": "application/octet-stream" }, body: "hello" });
    const added = JSON.parse(up.body);
    assert.equal(path.basename(added.path), "notes.txt", "no path from the page");
    assert.match(added.insert, /^@/);
    ev.close();
    await post("exit", {});
    assert.equal(await session, 0);
  } finally {
    await srv.close();
  }
});

test("web: Enclawed's question gets buttons; the answer goes back to Enclawed", async () => {
  const hub = createHub();
  const ui = createWebUi({ hub, report: async () => "saved" });
  const seen = [];
  hub.subscribe((e) => seen.push(e));
  const req = { tool: "shell_exec", effect: { summary: "curl … upload" }, reason: "sends a file out", code: "APPROVE-1234", remember: "curl to upload.example.com" };
  const pending = ui.approve(req);
  const q = seen.find((e) => e.type === "question");
  assert.equal(q.kind, "approval");
  assert.equal(q.summary, "curl … upload");
  assert.equal(q.remember, "curl to upload.example.com");
  hub.answer(q.qid, "approve");
  assert.equal(await pending, "APPROVE-1234", "Approve answers with the request's own code");
  const deny = ui.approve(req);
  hub.answer(seen.filter((e) => e.type === "question").at(-1).qid, "deny");
  assert.equal(await deny, "");
  const always = ui.approve(req);
  hub.answer(seen.filter((e) => e.type === "question").at(-1).qid, "always");
  assert.deepEqual(await always, { typed: "APPROVE-1234", always: true });
  assert.ok(seen.some((e) => e.type === "answered"));
  // The session closing answers nothing: Enclawed gets no approval.
  const left = ui.approve(req);
  hub.closeAll();
  assert.equal(await left, null);
});

test("web: messages sent while a task runs wait, or go to it now; a reply streams once even when the page reconnects", async () => {
  const hub = createHub();
  const input = createWebInput(hub);
  input.running = true;
  let cut = 0;
  input.onSendNow = () => {
    cut++;
    input.sendNow();
  };
  input.push("also add a test");
  input.push("/status");
  assert.deepEqual(input.take(), []);
  input.push("and docs", { now: true });
  assert.equal(cut, 1);
  assert.deepEqual(input.take(), ["also add a test", "and docs"], "messages go now; commands wait");
  input.running = false;
  assert.equal(await input.next(), "/status");
  // Streamed text: one event per reply in the history; a page that saw part of it gets it whole, to replace.
  const ui = createWebUi({ hub });
  const sink2 = ui.streamFilter();
  sink2("Hello ");
  const mid = hub.seq;
  sink2("world");
  ui.endStream();
  const replay = [];
  hub.subscribe((e) => replay.push(e), mid);
  const s = replay.find((e) => e.type === "stream");
  assert.equal(s.text, "Hello world");
  assert.equal(s.replace, true);
});

test("web: a file name from the page is only a name", () => {
  assert.equal(safeName("../../etc/passwd"), "passwd");
  assert.equal(safeName("C:\\Users\\x\\shot.png"), "shot.png");
  assert.equal(safeName(".bashrc"), "_bashrc");
  assert.equal(safeName(""), "file");
});

test("web: the lock stops the session reaching any page until Enclawed's second factor opens it", async () => {
  const { createWebFront } = await import("../src/web-session.mjs");
  const out = sink();
  const front = await createWebFront({ o: { open: false }, stdout: out });
  const port = front.server.port;
  const token = /\/\?t=([\w-]+)/.exec(out.text())[1];
  const cookie = (await request(port, { pathName: `/?t=${token}` })).headers["set-cookie"][0].split(";")[0];
  const events = [];
  const lock = front.createLock({
    factorName: async () => "your Enclaweder's code",
    unlock: async (io) => {
      if ((await io.readCode("code")) !== "123456") {
        throw new Error("the code was not right");
      }
    },
    onLock: () => events.push("lock"),
    onUnlock: () => events.push("unlock"),
  });
  front.hub.emit("say", { text: "secret project talk" });
  lock.lock();
  const post = (what, body) => request(port, { method: "POST", pathName: `/api/${what}`, headers: { Cookie: cookie, "Content-Type": "application/json", "X-CrowdCode": "1" }, body: JSON.stringify(body) });
  assert.equal((await request(port, { pathName: "/events", headers: { Cookie: cookie } })).status, 423, "no events while locked");
  assert.deepEqual(JSON.parse((await request(port, { pathName: "/api/state", headers: { Cookie: cookie } })).body), { locked: true, factor: "your Enclaweder's code" });
  assert.equal((await post("send", { text: "hi" })).status, 423, "nothing can be sent while locked");
  const wrong = JSON.parse((await post("unlock", { code: "999999" })).body);
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /not right/);
  assert.equal(lock.locked, true);
  assert.equal(JSON.parse((await post("unlock", { code: "123456" })).body).ok, true);
  assert.equal(lock.locked, false);
  assert.deepEqual(events, ["lock", "unlock"]);
  await front.close();
});

test("web: CrowdCode™'s own commands run from the page; only those, with their words as typed", () => {
  assert.deepEqual(splitWords(`models use "Qwen/Qwen3-8B" --engine llama.cpp`), ["models", "use", "Qwen/Qwen3-8B", "--engine", "llama.cpp"]);
  assert.deepEqual(splitWords("guide 'how do I attach a screenshot?'"), ["guide", "how do I attach a screenshot?"]);
  assert.throws(() => splitWords('setup "x'), /quote/);
  assert.ok(PAGE_COMMANDS.includes("setup") && PAGE_COMMANDS.includes("doctor"));
  assert.ok(!PAGE_COMMANDS.includes("web"), "no session inside the session");
});

test("web: with no model set up, setup runs in the page, answered there, and then the session starts", needsContainment, async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const srv = await mockServer([{ content: "Hello." }]);
  const out = sink();
  const ready = new Promise((resolve) => (out.onText = (s) => /\/\?t=([\w-]+)/.test(s) && resolve(s)));
  const env = { ...process.env, CROWDCODE_STATE_DIR: path.join(root, "state"), CROWDCODE_CONFIG_DIR: path.join(root, "cfg"), CROWDCODE_NO_AUTODETECT: "1" };
  const session = main(["web", "--project", projectDir, "--no-open", "--no-stream"], { env, stdout: out, stderr: sink() });
  let stop = null;
  try {
    const url = new URL(/(http:\/\/\S+\/\?t=[\w-]+)/.exec(await ready)[1]);
    const port = Number(url.port);
    const cookie = (await request(port, { pathName: `/?t=${url.searchParams.get("t")}` })).headers["set-cookie"][0].split(";")[0];
    const post = (what, body) => request(port, { method: "POST", pathName: `/api/${what}`, headers: { Cookie: cookie, "Content-Type": "application/json", "X-CrowdCode": "1" }, body: JSON.stringify(body) });
    const ev = events(port, cookie);
    // On a failure, the session and the setup it runs are stopped too (they would keep this file running).
    stop = async () => {
      ev.close();
      await post("exit", {}).catch(() => {});
    };
    const proc = await ev.until((e) => e.type === "proc" && e.cmd === "ccode setup");
    const output = () => ev.got.filter((e) => e.type === "procOut" && e.id === proc.id).map((e) => e.text).join("");
    const answer = async (asked, text) => {
      await ev.until(() => asked.test(output())).catch((err) => {
        throw new Error(`${err.message}\nwaited for ${asked} in:\n${JSON.stringify(output().slice(-600))}`);
      });
      const before = output().length;
      assert.equal((await post("procInput", { id: proc.id, text })).status, 200);
      return before;
    };
    // The second factor comes first (no Enclaweder search in tests: CROWDCODE_NO_HARDWARE_ROOT).
    await answer(/Set up a passkey[^\n]*\[Y\/n\] $/, "n");
    await answer(/Also a FIDO2 security key[^\n]*\[y\/N\] $/, "n");
    // Then, before any model is listed (it decides which models suit).
    await answer(/understand screenshots, photos, voice notes and videos[^\n]*\[y\/N\] $/, "n");
    await answer(/Where should the coding model run\?[\s\S]*Choose \[1\]: $/, "3");
    await answer(/Its address[^\n]*: $/, srv.baseUrl);
    await answer(/Does it need an API key\? \[y\/N\] $/, "n");
    await answer(/Allow those\? \[Y\/n\] $/, "y");
    await answer(/usual code and package hosts[^\n]*\[Y\/n\] $/, "n");
    assert.equal((await ev.until((e) => e.type === "procEnd" && e.id === proc.id)).code, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(root, "cfg", "config.json"), "utf8"));
    assert.equal(saved.servers[0].url, srv.baseUrl);
    // The session starts on the model just set up, with no terminal involved.
    await ev.until((e) => e.type === "hello");
    // Another command from the page: refused unless it is CrowdCode™'s own.
    assert.equal((await post("procRun", { cmd: "web" })).status, 400);
    ev.close();
    stop = null;
    await post("exit", {});
    assert.equal(await session, 0);
  } finally {
    if (stop) {
      await Promise.race([stop(), new Promise((r) => setTimeout(r, 5000).unref())]);
    }
    await srv.close();
  }
});
