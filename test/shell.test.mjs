import assert from "node:assert/strict";
import test from "node:test";
import { NO_BASH, bashPath, gitBashCandidates } from "../src/shell.mjs";

test("Linux and macOS: /bin/bash", () => {
  assert.equal(bashPath({ platform: "linux" }), "/bin/bash");
  assert.equal(bashPath({ platform: "darwin" }), "/bin/bash");
});

test("Windows: Git Bash where Git for Windows puts it, an override first, else next to git.exe on PATH, else none", () => {
  const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" };
  const has = (set) => (p) => set.includes(p);
  assert.equal(bashPath({ platform: "win32", env, exists: has(["C:\\Program Files\\Git\\bin\\bash.exe"]), whereGit: () => null }), "C:\\Program Files\\Git\\bin\\bash.exe");
  assert.equal(bashPath({ platform: "win32", env, exists: has(["C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe"]), whereGit: () => null }), "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe");
  assert.equal(bashPath({ platform: "win32", env: { ...env, CROWDCODE_BASH: "D:\\tools\\bash.exe" }, exists: () => true, whereGit: () => null }), "D:\\tools\\bash.exe");
  assert.equal(bashPath({ platform: "win32", env: {}, exists: has(["D:\\Git\\bin\\bash.exe"]), whereGit: () => "D:\\Git\\cmd\\git.exe" }), "D:\\Git\\bin\\bash.exe");
  assert.equal(bashPath({ platform: "win32", env: {}, exists: () => false, whereGit: () => null }), null);
  assert.ok(gitBashCandidates(env).every((p) => p.endsWith("bash.exe")));
  assert.match(NO_BASH, /Git for Windows/);
});

test("a line still runs through bash here (runLine), exit code and output", async () => {
  const { runLine } = await import("../src/tools.mjs");
  const r = await runLine("echo hi; exit 3", { cwd: process.cwd(), env: process.env, timeoutMs: 10_000 });
  assert.equal(r.code, 3);
  assert.match(r.output, /hi/);
});
