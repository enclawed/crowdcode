#!/usr/bin/env node
// Refuses a public snapshot that carries private content: the internal/
// directory, machine-local paths (home directories, the shared scratch
// area), or any mention of the accreditor (a proprietary component that
// CrowdCode neither uses nor describes). Fails closed: a file that cannot be
// read is a finding.
//
//   git ls-files | node scripts/check-private-text.mjs

import { readFileSync, statSync } from "node:fs";

const PATH_RULES = [{ id: "internal-dir", re: /^internal\// }];
const TEXT_RULES = [
  { id: "home-path", re: /\/home\/[A-Za-z0-9._-]+\// },
  { id: "users-path", re: /\/Users\/[A-Za-z0-9._-]+\// },
  { id: "scratch-path", re: /\/var\/tmp\/(?:ecw-tmp|oss-|code-)/ },
  { id: "accreditor", re: /accredit/i },
];
// This file names the patterns it looks for.
const SELF = "scripts/check-private-text.mjs";

const input = readFileSync(0, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);
const findings = [];
for (const file of input) {
  for (const r of PATH_RULES) {
    if (r.re.test(file)) {
      findings.push(`${file}: ${r.id}`);
    }
  }
  if (file === SELF) {
    continue;
  }
  let text;
  try {
    if (statSync(file).size > 8 * 1024 * 1024) {
      findings.push(`${file}: too large to scan`);
      continue;
    }
    text = readFileSync(file, "utf8");
  } catch (err) {
    findings.push(`${file}: unreadable (${err.code ?? err.message})`);
    continue;
  }
  text.split("\n").forEach((line, i) => {
    for (const r of TEXT_RULES) {
      if (r.re.test(line)) {
        findings.push(`${file}:${i + 1}: ${r.id}`);
      }
    }
  });
}
if (findings.length) {
  process.stderr.write(`private content in the public snapshot:\n${findings.map((f) => `  ${f}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`  ok (${input.length} files)\n`);
