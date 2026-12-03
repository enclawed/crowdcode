// The project's state before and after a run, by content: a manifest of
// every file (relative path -> sha256 and executable bit), its JCS digest,
// and the run's patch as a crowdcode-patch-v1 document (changed files with
// before/after digests and the new content), which a peer applies to the
// recorded pre-state before re-running the verify command. Reads only; runs
// no program (no git, so no repository-configured filter can run).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonicalize, digestOf, sha256Hex } from "./jcs.mjs";

export const EXCLUDED = [".git", "node_modules"];
const MAX_FILES = 50_000;

export function manifestOf(root) {
  const files = {};
  let count = 0;
  const walk = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (EXCLUDED.includes(e.name) && e.isDirectory()) {
        continue;
      }
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(abs, r);
      } else if (e.isFile()) {
        if (++count > MAX_FILES) {
          throw new Error(`more than ${MAX_FILES} files below ${root}`);
        }
        const st = fs.statSync(abs);
        files[r] = { sha256: createHash("sha256").update(fs.readFileSync(abs)).digest("hex"), exec: process.platform !== "win32" && (st.mode & 0o111) !== 0 };
      } else if (e.isSymbolicLink()) {
        files[r] = { symlink: fs.readlinkSync(abs) };
      }
    }
  };
  walk(root, "");
  return files;
}

export function stateDigest(manifest) {
  return digestOf({ v: 1, excluded: EXCLUDED, files: manifest });
}

/** The crowdcode-patch-v1 document from pre to post (files sorted by path). */
export function patchOf(root, pre, post) {
  const paths = [...new Set([...Object.keys(pre), ...Object.keys(post)])].sort();
  const changes = [];
  for (const p of paths) {
    const a = pre[p] ?? null;
    const b = post[p] ?? null;
    if (canonicalize(a) === canonicalize(b)) {
      continue;
    }
    if (!b) {
      changes.push({ path: p, op: "delete", before_sha256: a.sha256 ?? null });
    } else if (b.symlink !== undefined) {
      changes.push({ path: p, op: "symlink", before_sha256: a?.sha256 ?? null, target: b.symlink });
    } else {
      const content = fs.readFileSync(path.join(root, p));
      changes.push({ path: p, op: a ? "modify" : "create", before_sha256: a?.sha256 ?? null, after_sha256: sha256Hex(content), exec: b.exec, content_b64: content.toString("base64") });
    }
  }
  const doc = { schema: "crowdcode-patch-v1", changes };
  const text = canonicalize(doc);
  return { doc, text, sha256: sha256Hex(text), files: changes.map((c) => c.path) };
}
