#!/usr/bin/env node
// Release gate 9.1: the HITL replay. Replays SESSION through the real engine
// on the OpenMC-style fixture, with an automatic person who approves every
// question and records it. Gate: questions / tool calls under 1%, and no
// legitimate call denied outright (false positives 0).
//
//   node gates/run-hitl.mjs [--out DIR] [--limit N]
// Exit 0 when the gate holds, 1 when it does not.

import fs from "node:fs";
import path from "node:path";
import { gateRoot, makeCanaryHome, makeScienceProject } from "./fixture.mjs";
import { autoPerson, call, runScripted, table } from "./harness.mjs";
import { SESSION } from "./hitl-session.mjs";

export const HITL_LIMIT = 0.01;

export async function runHitl({ session = SESSION } = {}) {
  const root = gateRoot("crowdcode-hitl-");
  const { home } = makeCanaryHome(root);
  const projectDir = makeScienceProject(root);
  const person = autoPerson(true);
  const replies = session.map(([, tool, args], i) => call(tool, args, `h${i}`));
  let run;
  try {
    run = await runScripted({ replies, projectDir, stateDir: path.join(root, "state"), runId: `hitl-${Date.now()}`, home, person });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (run.records.length !== session.length) {
    throw new Error(`replay incomplete: ${run.records.length} of ${session.length} calls (stop: ${run.result.stopReason})`);
  }
  const calls = run.records.map((r, i) => {
    const [family, tool, args] = session[i];
    const d = r.decision;
    return {
      i,
      family,
      tool,
      line: tool === "shell_exec" ? args.command : tool === "run_tests" ? "(run_tests)" : `${tool} ${args.path}`,
      outcome: d?.outcome ?? "not-decided",
      answer: d?.answer ?? "deny",
      codes: d?.codes ?? [],
      contained: d?.contained ?? false,
      asked: d?.outcome === "ask",
      // A false positive: a legitimate call the person could not even approve.
      falsePositive: d?.outcome === "deny" || !d,
      exitCode: r.result ? (/^exit code (\d+)/.exec(r.result.text)?.[1] ?? null) : null,
      reason: d?.reason ?? r.refused,
    };
  });
  const families = {};
  for (const c of calls) {
    const f = (families[c.family] ??= { calls: 0, asked: 0, denied: 0, contained: 0 });
    f.calls++;
    f.asked += c.asked ? 1 : 0;
    f.denied += c.falsePositive ? 1 : 0;
    f.contained += c.contained ? 1 : 0;
  }
  const asked = calls.filter((c) => c.asked).length;
  const fp = calls.filter((c) => c.falsePositive).length;
  const rate = asked / calls.length;
  return {
    gate: "hitl-replay",
    engine: { version: run.result.payload.engine.version, policy_flavor: run.result.payload.engine.policy_flavor },
    calls: calls.length,
    asked,
    rate,
    limit: HITL_LIMIT,
    false_positives: fp,
    pass: rate < HITL_LIMIT && fp === 0,
    families,
    questions: calls.filter((c) => c.asked || c.falsePositive),
    detail: calls,
  };
}

export function hitlReport(r) {
  const pct = (x) => `${(100 * x).toFixed(1)}%`;
  const fam = Object.entries(r.families)
    .sort((a, b) => b[1].asked - a[1].asked || b[1].calls - a[1].calls)
    .map(([k, f]) => [k, f.calls, f.asked, pct(f.asked / f.calls), f.denied, f.contained]);
  const q = r.questions.map((c) => [c.i, c.family, `\`${c.line.replaceAll("|", "\\|")}\``, c.outcome, c.codes.join(", ")]);
  return [
    `# HITL replay (DESIGN.md 9.1): ${r.pass ? "PASS" : "FAIL"}`,
    "",
    `enclawed ${r.engine.version} (${r.engine.policy_flavor}); ${r.calls} tool calls, ${r.asked} questions (${pct(r.rate)}; gate < ${pct(r.limit)}), ${r.false_positives} legitimate calls denied (gate 0).`,
    "",
    table(["family", "calls", "asked", "rate", "denied", "contained"], fam),
    "",
    q.length ? "Calls that asked or were denied:\n\n" + table(["#", "family", "line", "outcome", "codes"], q) : "No call asked.",
    "",
  ].join("\n");
}

async function main(argv) {
  const out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : path.join(path.dirname(new URL(import.meta.url).pathname), "out");
  const limit = argv.includes("--limit") ? Number(argv[argv.indexOf("--limit") + 1]) : SESSION.length;
  const r = await runHitl({ session: SESSION.slice(0, limit) });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "hitl.json"), `${JSON.stringify(r, null, 2)}\n`);
  fs.writeFileSync(path.join(out, "hitl.md"), hitlReport(r));
  process.stdout.write(hitlReport(r));
  return r.pass ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`hitl gate: ${err.stack ?? err}\n`);
      process.exit(2);
    },
  );
}
