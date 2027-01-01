// The finish check: before a task ends, the lines this run added that look
// like leftover debugging output (console.log, print, breakpoints). Local
// models often leave them in, and verify-then-keep cannot see them (the tests
// still pass). The model is asked once to remove them or say why they stay;
// nothing is removed by CrowdCode™ itself.

import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 1_000_000;

const DEBUG = [
  /\bconsole\.(log|debug|trace|dir)\s*\(/,
  /^\s*print\s*\(/,
  /\bdebugger\s*;?\s*$/,
  /\bbreakpoint\s*\(\s*\)/,
  /\b(i?pdb)\.set_trace\s*\(/,
  /\bdbg!\s*\(/,
  /\b(printf|fprintf|puts|std::cout|std::cerr|println!?|eprintln!?|fmt\.Print\w*|System\.(out|err)\.print\w*)\b.*\bdebug/i,
];
/** Debug output the task may ask for on purpose (then the check stays quiet). */
const ASKED_FOR = /\b(debug|logging|log line|console\.log|print)/i;

/** Remembers each file's content before this run first wrote it. */
export class FileBefore {
  constructor(projectDir) {
    this.projectDir = projectDir;
    this.before = new Map();
  }

  /** Called before a write the engine allowed, with the decision's targets ({ realPath, path }). */
  note(targets) {
    for (const t of targets) {
      const p = typeof t === "string" ? t : (t?.realPath ?? t?.path);
      if (typeof p !== "string") {
        continue;
      }
      const abs = path.resolve(this.projectDir, p);
      if (this.before.has(abs)) {
        continue;
      }
      try {
        const st = fs.statSync(abs);
        this.before.set(abs, st.isFile() && st.size <= MAX_BYTES ? fs.readFileSync(abs, "utf8") : null);
      } catch {
        this.before.set(abs, "");
      }
    }
  }

  /** Lines added since (each new line not among the old ones), per file. */
  added() {
    const out = [];
    for (const [abs, old] of this.before) {
      if (old === null) {
        continue;
      }
      let now;
      try {
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > MAX_BYTES) {
          continue;
        }
        now = fs.readFileSync(abs, "utf8");
      } catch {
        continue;
      }
      const seen = new Map();
      for (const l of old.split("\n")) {
        seen.set(l, (seen.get(l) ?? 0) + 1);
      }
      now.split("\n").forEach((l, i) => {
        const n = seen.get(l) ?? 0;
        if (n > 0) {
          seen.set(l, n - 1);
        } else {
          out.push({ file: path.relative(this.projectDir, abs), line: i + 1, text: l });
        }
      });
    }
    return out;
  }
}

/** Added lines that look like debugging output; [] when the task asks for such output. */
export function leftoverDebug(added, task) {
  if (ASKED_FOR.test(task)) {
    return [];
  }
  return added.filter((a) => DEBUG.some((re) => re.test(a.text)));
}

/** The one message that asks the model to clean up. */
export function finishCheckMessage(found) {
  const list = found.slice(0, 10).map((f) => `- ${f.file}:${f.line}: ${f.text.trim().slice(0, 160)}`);
  return [
    "CrowdCode™ finish check: this run added lines that look like debugging output:",
    ...list,
    ...(found.length > 10 ? [`- and ${found.length - 10} more`] : []),
    "Remove them (and run the tests again), or, if they belong in the change, reply with why and no tool call.",
  ].join("\n");
}
