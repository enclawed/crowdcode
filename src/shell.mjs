// The shell CrowdCode™ runs a decided command line with, and how it ends that line's whole
// process tree, on every system. Enclawed decides lines as POSIX shell (bash) and, on native
// Windows, its contained launch line expects Git for Windows' bash; so a line runs through bash
// everywhere: /bin/bash on Linux and macOS, Git Bash on Windows.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Where Git for Windows usually puts bash.exe (machine-wide, per user, 32-bit), in that order. */
export function gitBashCandidates(env = process.env) {
  const out = [];
  if (env.CROWDCODE_BASH) {
    out.push(env.CROWDCODE_BASH);
  }
  for (const root of [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs")]) {
    if (root) {
      out.push(path.win32.join(root, "Git", "bin", "bash.exe"));
    }
  }
  return [...new Set(out)];
}

/**
 * The bash to run a line with, or null when this computer has none (native Windows without Git
 * for Windows). `whereGit` finds git.exe on PATH (…\Git\cmd\git.exe -> …\Git\bin\bash.exe).
 */
export function bashPath({ platform = process.platform, env = process.env, exists = fs.existsSync, whereGit = defaultWhereGit } = {}) {
  if (platform !== "win32") {
    return "/bin/bash";
  }
  for (const p of gitBashCandidates(env)) {
    if (exists(p)) {
      return p;
    }
  }
  const git = whereGit(env);
  if (git) {
    const bash = path.win32.join(path.win32.dirname(path.win32.dirname(git)), "bin", "bash.exe");
    if (exists(bash)) {
      return bash;
    }
  }
  return null;
}

function defaultWhereGit(env) {
  try {
    const r = spawnSync("where.exe", ["git.exe"], { env, encoding: "utf8", windowsHide: true, timeout: 5000 });
    return r.status === 0 ? String(r.stdout).split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? null : null;
  } catch {
    return null;
  }
}

/** What to tell the person when there is no bash (native Windows without Git for Windows). */
export const NO_BASH =
  "CrowdCode™ runs commands through bash, and this Windows computer has none: install Git for Windows (https://git-scm.com/download/win; it brings Git Bash), then start the session again. `ccode doctor` checks it.";

/** End a process and everything it started: its process group on Linux and macOS, its tree on Windows. */
export function killTree(pid, { platform = process.platform } = {}) {
  if (!pid) {
    return;
  }
  if (platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}
