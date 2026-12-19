// Starting clean and closing clean: sessions leave nothing behind; a run
// killed mid-way is rolled back on the next start (but never a file changed
// since); SIGTERM interrupts and rolls back a run and stops its commands; an
// interactive session gives the terminal back as it found it.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ownerAlive, removeStaleTemps, staleSessions } from "../src/lifecycle.mjs";
import { makeProject, mockServer, needsContainment, tmpRoot, toolCall } from "./helpers.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "crowdcode.mjs");
const ORIGINAL = "export const add = (a, b) => a - b;\n";
const FIXED = "export const add = (a, b) => a + b;\n";

function cli(args, stateDir, { stdio = ["ignore", "pipe", "pipe"] } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, CROWDCODE_STATE_DIR: stateDir, NO_COLOR: "1" }, stdio });
  child.out = "";
  child.stdout?.on("data", (b) => (child.out += b));
  child.stderr?.on("data", (b) => (child.out += b));
  child.done = new Promise((r) => child.on("exit", (code, signal) => r({ code, signal })));
  return child;
}

async function until(cond, ms = 20_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error("timed out waiting");
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const sessions = (stateDir) => {
  try {
    return fs.readdirSync(path.join(stateDir, "sessions"));
  } catch {
    return [];
  }
};

const alive = (pattern) => {
  try {
    return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
};

test("lifecycle: a finished session leaves no session directory", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const srv = await mockServer([{ content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: FIXED })] }, { content: "Fixed." }]);
  try {
    const c = cli(["-p", "fix add", "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir);
    assert.equal((await c.done).code, 0, c.out);
    assert.deepEqual(sessions(stateDir), []);
    assert.equal(fs.readFileSync(path.join(projectDir, "add.mjs"), "utf8"), FIXED);
  } finally {
    await srv.close();
  }
});

for (const editedSince of [false, true]) {
  test(`lifecycle: a run killed mid-way is rolled back on the next start${editedSince ? ", except a file changed since" : ""}`, async () => {
    const root = tmpRoot();
    const projectDir = makeProject(root);
    const stateDir = path.join(root, "state");
    const file = path.join(projectDir, "add.mjs");
    const srv = await mockServer([{ content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: FIXED })] }, { hang: true }]);
    try {
      const c = cli(["-p", "fix add", "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir);
      await until(() => srv.requests.length >= 2);
      c.kill("SIGKILL"); // no chance to clean up: power lost, OOM killer, kill -9
      await c.done;
      assert.equal(fs.readFileSync(file, "utf8"), FIXED, "the killed run's write is still there");
      assert.equal(sessions(stateDir).length, 1, "its session directory is left behind");
      if (editedSince) {
        fs.writeFileSync(file, "// the person's own edit\n");
      }
    } finally {
      await srv.close();
    }
    const next = await mockServer([{ content: "Hello." }]);
    try {
      const c = cli(["-p", "hello", "--base-url", next.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir);
      assert.equal((await c.done).code, 0, c.out);
      assert.match(c.out, /a run that did not finish/);
      if (editedSince) {
        assert.equal(fs.readFileSync(file, "utf8"), "// the person's own edit\n", "a file changed since is never put back");
        assert.match(c.out, /left 1 changed since then as they are/);
      } else {
        assert.equal(fs.readFileSync(file, "utf8"), ORIGINAL);
        assert.match(c.out, /rolled back 1 file\(s\); the project is as it was before that run/);
      }
      assert.deepEqual(sessions(stateDir), [], "the stale session and the new one are both gone");
      const runs = fs.readdirSync(path.join(stateDir, "runs"));
      assert.ok(runs.some((r) => fs.existsSync(path.join(stateDir, "runs", r, "unfinished-run.json"))), "the unfinished run's journal is kept with the run records");
    } finally {
      await next.close();
    }
  });
}

test("lifecycle: SIGTERM interrupts the run, rolls it back, stops its commands and exits 143", needsContainment, async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const marker = `m${Date.now()}${Math.floor(Math.random() * 1000)}`;
  // The marker is in the file name, so the test runner's process for it can be found (and must be gone).
  fs.writeFileSync(path.join(projectDir, `slow-${marker}.test.mjs`), `import test from "node:test";\ntest("slow", () => new Promise((r) => setTimeout(r, 300000)));\n`);
  execFileSync("git", ["add", "-A"], { cwd: projectDir });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "slow"], { cwd: projectDir });
  const srv = await mockServer([
    { content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: FIXED })] },
    { content: "", tool_calls: [toolCall("run_tests", {})] },
    { content: "Done." },
  ]);
  try {
    const c = cli(["-p", "fix add", "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir);
    await until(() => alive(marker));
    c.kill("SIGTERM");
    const { code } = await c.done;
    assert.equal(code, 143, c.out);
    assert.match(c.out, /terminated: closing/);
    assert.equal(fs.readFileSync(path.join(projectDir, "add.mjs"), "utf8"), ORIGINAL, "the interrupted run was rolled back");
    await until(() => !alive(marker), 5000);
    assert.deepEqual(sessions(stateDir), []);
  } finally {
    await srv.close();
  }
});

const hasScript = (() => {
  try {
    execFileSync("script", ["--version"], { stdio: "ignore" });
    return process.platform === "linux";
  } catch {
    return false;
  }
})();

for (const how of ["/exit", "Ctrl+D", "Ctrl+C", "SIGTERM", "SIGHUP"]) {
  test(`lifecycle: an interactive session closed by ${how} gives the terminal back as it found it`, { skip: !hasScript && "needs script(1) for a pseudo-terminal" }, async () => {
    const root = tmpRoot();
    const projectDir = makeProject(root);
    const stateDir = path.join(root, "state");
    const srv = await mockServer([{ content: "Hi." }]);
    try {
      const line = [process.execPath, BIN, "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "'node --test'"].join(" ");
      // script(1) gives CrowdCode™ a real pseudo-terminal (raw mode, bracketed paste).
      const c = spawn("script", ["-qfec", line, "/dev/null"], { env: { ...process.env, CROWDCODE_STATE_DIR: stateDir, NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
      let outText = "";
      c.stdout.on("data", (b) => (outText += b));
      const done = new Promise((r) => c.on("exit", (code) => r(code)));
      await until(() => outText.includes("\u001b[?2004h") && outText.includes("╰─❯ "));
      if (how === "/exit") {
        c.stdin.write("/exit\r");
      } else if (how === "Ctrl+D") {
        c.stdin.write("\u0004");
      } else if (how === "Ctrl+C") {
        c.stdin.write("\u0003");
      } else {
        // CrowdCode™'s own process (not script(1) or its shell, whose command lines hold the same text).
        const pid = execFileSync("pgrep", ["-f", `^${process.execPath} ${BIN} --base-url ${srv.baseUrl}`], { encoding: "utf8" }).trim().split("\n")[0];
        process.kill(Number(pid), how);
      }
      const code = await done;
      assert.equal(code, { "/exit": 0, "Ctrl+D": 0, "Ctrl+C": 130, SIGTERM: 143, SIGHUP: 129 }[how], outText);
      assert.ok(outText.lastIndexOf("\u001b[?2004l") > outText.lastIndexOf("\u001b[?2004h"), "bracketed paste is turned off again");
      assert.deepEqual(sessions(stateDir), []);
    } finally {
      await srv.close();
    }
  });
}

test("lifecycle: stale sessions and temporary files", () => {
  const root = tmpRoot();
  const s = path.join(root, "sessions");
  for (const [name, owner] of [
    ["live", { pid: process.pid, host: os.hostname() }],
    ["dead", { pid: 2 ** 22 + 12345, host: os.hostname() }],
    ["elsewhere", { pid: 1, host: "another-machine" }],
    ["old", null],
  ]) {
    fs.mkdirSync(path.join(s, name), { recursive: true });
    if (owner) {
      fs.writeFileSync(path.join(s, name, "owner.json"), JSON.stringify(owner));
    }
  }
  fs.writeFileSync(path.join(s, "dead", "run.json"), JSON.stringify({ run_id: "r1", targets: [] }));
  const stale = staleSessions(root).map((x) => [path.basename(x.dir), x.journal?.run_id ?? null]).sort();
  assert.deepEqual(stale, [["dead", "r1"], ["old", null]]);
  assert.equal(ownerAlive({ pid: 1, host: "another-machine" }), true, "another machine's session is not judged here");

  const t = path.join(root, "training");
  fs.mkdirSync(t);
  for (const n of ["a.json", `b.json.${process.pid}.tmp`, `c.json.${2 ** 22 + 12345}.tmp`, "d.json.tmp"]) {
    fs.writeFileSync(path.join(t, n), "x");
  }
  removeStaleTemps(t);
  assert.deepEqual(fs.readdirSync(t).sort(), ["a.json", `b.json.${process.pid}.tmp`]);
});

test("person prompt (engine 8.1): an operation the person's own task names needs no question; otherwise it asks", needsContainment, async () => {
  for (const [task, named] of [
    ["delete the tag v1-rc, it was a mistake", true],
    ["tidy up the repository", false],
  ]) {
    const root = tmpRoot();
    const projectDir = makeProject(root);
    execFileSync("git", ["tag", "v1-rc"], { cwd: projectDir });
    const srv = await mockServer([{ content: "", tool_calls: [toolCall("shell_exec", { command: "git tag -d v1-rc" })] }, { content: "Done." }]);
    try {
      // An interactive session (headless runs have no person, and the engine refuses before any prompt counts).
      const c = cli(["--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test", "--no-keep-session"], path.join(root, "state"), { stdio: ["pipe", "pipe", "pipe"] });
      c.stdin.write(`${task}\n`);
      c.stdin.end("no\n/exit\n");
      assert.equal((await c.done).code, 0, c.out);
      const gone = execFileSync("git", ["tag", "--list", "v1-rc"], { cwd: projectDir, encoding: "utf8" }).trim() === "";
      assert.equal(gone, named, `${task}\n${c.out}`);
      assert.equal(/Enclawed asks before this runs/.test(c.out), !named, "asked only when the task did not name the operation");
    } finally {
      await srv.close();
    }
  }
});

test("session commands: /undo puts back the last task's files, /status, /receipt, /model, and --continue resumes", async () => {
  const root = tmpRoot();
  const projectDir = makeProject(root);
  const stateDir = path.join(root, "state");
  const file = path.join(projectDir, "add.mjs");
  const srv = await mockServer([{ content: "", tool_calls: [toolCall("write_file", { path: "add.mjs", content: FIXED })] }, { content: "Fixed it." }, { content: "You asked me to fix add." }]);
  try {
    const c = cli(["--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir, { stdio: ["pipe", "pipe", "pipe"] });
    c.stdin.write("fix add\n");
    await until(() => c.out.includes("── mock-coder"));
    assert.equal(fs.readFileSync(file, "utf8"), FIXED);
    c.stdin.end("/status\n/receipt\n/model\n/nope\n/undo\n/undo\n/exit\n");
    assert.equal((await c.done).code, 0, c.out);
    assert.equal(fs.readFileSync(file, "utf8"), ORIGINAL, "/undo put the file back");
    assert.match(c.out, /mock-coder · 1 task\(s\): 1 kept, 0 rolled back · 1 call\(s\), 0 asked, 0 refused/);
    assert.match(c.out, /ok: signature and step chain check out/);
    assert.match(c.out, /now: mock-coder \(openai-compatible, http:\/\/127\.0\.0\.1:\d+\/v1\)/);
    assert.match(c.out, /score +model +params +runs best on/, "/model lists the open models scored for this computer");
    assert.match(c.out, /unknown command \/nope; \/help lists them/);
    assert.match(c.out, /undo: rolled back 1 file\(s\); the project is as it was before that run/);
    assert.match(c.out, /nothing to undo: the last task changed no files, was rolled back, or was undone already/);

    const again = cli(["--continue", "--base-url", srv.baseUrl, "--project", projectDir, "--test-cmd", "node --test"], stateDir, { stdio: ["pipe", "pipe", "pipe"] });
    again.stdin.end("what did I ask?\n/exit\n");
    assert.equal((await again.done).code, 0, again.out);
    assert.match(again.out, /resumed "fix add"/);
    const asked = srv.requests.at(-1).messages.filter((m) => m.role === "user").map((m) => m.content);
    assert.ok(asked.includes("fix add") && asked.includes("what did I ask?"), "the earlier conversation went to the model");
    assert.ok(asked.some((t) => /The person ran \/undo/.test(t)), "and so did the note that the person undid it");
  } finally {
    await srv.close();
  }
});
