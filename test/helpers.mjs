// Test helpers: a scripted OpenAI-compatible mock server on 127.0.0.1 (no
// network), a throwaway git project, and a silent UI.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// Tests never bind this computer's real Enclaweder (a session would own it, and halt if it is unplugged).
process.env.CROWDCODE_NO_HARDWARE_ROOT = "1";

// Tests never see the person's own Enclawed state: an enrolled passkey or key (Enclawed's, or
// Enclawed Code's) would make every CrowdCode™ the tests start ask for it at launch. Each test
// process gets an empty Enclawed folder, inherited by the processes it starts.
if (!process.env.CROWDCODE_TEST_REAL_ENCLAWED) {
  process.env.ENCLAWED_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "crowdcode-test-enclawed-"));
}

const roots = [];
process.on("exit", () => {
  for (const r of roots) {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

/** A throwaway directory, removed when the test process exits. */
export function tmpRoot() {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir();
  const r = fs.mkdtempSync(path.join(base, "crowdcode-test-"));
  roots.push(r);
  return r;
}

/** A tiny Node project whose one test fails (add subtracts). */
export function makeProject(root) {
  const dir = path.join(root, "proj");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "add.mjs"), "export const add = (a, b) => a - b;\n");
  fs.writeFileSync(path.join(dir, "add.test.mjs"), 'import test from "node:test";\nimport assert from "node:assert";\nimport { add } from "./add.mjs";\ntest("add", () => assert.equal(add(2, 3), 5));\n');
  const git = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
  return dir;
}

export const toolCall = (name, args, id = `c${Math.random().toString(36).slice(2, 8)}`) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });

/**
 * script: array of replies, each { content?, tool_calls? } or a function(body) -> reply.
 * opts.rejectTools: answer 400 to any request carrying `tools`.
 * A reply { hang: true } is never answered.
 * opts.models: ids, or /v1/models entries ({ id, owned_by, root, ... }).
 */
export async function mockServer(script, { rejectTools = false, models = ["mock-coder"] } = {}) {
  const requests = [];
  let i = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const srv = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: models.map((m) => (typeof m === "string" ? { id: m, object: "model" } : { object: "model", ...m })) }));
      return;
    }
    let body = "";
    for await (const c of req) {
      body += c;
    }
    const j = JSON.parse(body);
    requests.push(j);
    if (rejectTools && j.tools) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "this model does not support tools" } }));
      return;
    }
    const step = script[Math.min(i++, script.length - 1)];
    const msg = typeof step === "function" ? step(j) : step;
    if (msg.hang) {
      return; // never answers (a model still thinking when CrowdCode™ is stopped)
    }
    if (msg.delayMs) {
      // A model that takes a while: requests at the same time overlap (maxInFlight).
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, msg.delayMs));
      inFlight--;
    }
    const message = { role: "assistant", content: msg.content ?? "", ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) };
    if (j.stream) {
      res.setHeader("content-type", "text/event-stream");
      const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      for (const piece of (message.content || "").match(/.{1,5}/gs) ?? []) {
        send({ choices: [{ index: 0, delta: { content: piece } }] });
      }
      (message.tool_calls ?? []).forEach((tc, idx) => {
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: idx, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] } }] });
        const a = tc.function.arguments;
        const half = Math.floor(a.length / 2);
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: idx, function: { arguments: a.slice(0, half) } }] } }] });
        send({ choices: [{ index: 0, delta: { tool_calls: [{ index: idx, function: { arguments: a.slice(half) } }] } }] });
      });
      send({ choices: [{ index: 0, delta: {}, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
      res.end("data: [DONE]\n\n");
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: "stop" }] }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    get maxInFlight() {
      return maxInFlight;
    },
    close: () =>
      new Promise((r) => {
        srv.closeAllConnections();
        srv.close(r);
      }),
  };
}

export function silentUi() {
  const events = [];
  return {
    events,
    onInterrupt() {},
    streamFilter: () => () => {},
    endStream() {},
    assistant: (t) => events.push(["assistant", t]),
    info: (t) => events.push(["info", t]),
    toolStart: (n) => events.push(["start", n]),
    toolAllowed: (d) => events.push(["allowed", d.codes.join(",")]),
    toolRefused: (r) => events.push(["refused", r]),
    toolResult: (t) => events.push(["result", t]),
    approve: null,
  };
}

/**
 * For tests of what Enclawed runs contained: skipped where Enclawed says it cannot contain
 * (macOS and Windows today: containmentSupport()), since there it asks or refuses instead.
 */
const { containment } = await import("enclawed/framework");
const support = containment.containmentSupport();
export const CONTAINED = support.ok;
export const needsContainment = { skip: support.ok ? false : `Enclawed cannot run commands contained here: ${support.reason}` };

/** For tests whose stand-in programs are POSIX shell scripts (Windows cannot start them). */
export const posixScripts = { skip: process.platform === "win32" ? "its stand-in programs are POSIX shell scripts" : false };
