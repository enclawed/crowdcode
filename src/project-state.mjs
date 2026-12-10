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
        files[r] = { sha256: createHash("sha256").update(readProjectFile(abs, root)).digest("hex"), exec: process.platform !== "win32" && (st.mode & 0o111) !== 0 };
      } else if (e.isSymbolicLink()) {
        files[r] = { symlink: fs.readlinkSync(abs) };
      }
    }
  };
  walk(root, "");
  return files;
}

// Errors a cloud-storage placeholder gives when its file is not downloaded in time
// (OneDrive, iCloud Drive, Dropbox, Google Drive with files on demand).
const CLOUD_READ = new Set(["ETIMEDOUT", "EDEADLK", "EAGAIN", "ECANCELED", "EIO", "ENOTCONN"]);

/** A file of the project, read again a few times while its cloud storage brings it down. */
export function readProjectFile(abs, root = null, { waitsMs = [1000, 3000, 6000] } = {}) {
  for (let i = 0; ; i++) {
    try {
      return fs.readFileSync(abs);
    } catch (err) {
      if (!CLOUD_READ.has(err?.code)) {
        throw err;
      }
      if (i >= waitsMs.length) {
        const where = root ? path.relative(root, abs) : abs;
        const cloud = cloudFolder(abs);
        throw Object.assign(
          new Error(
            `could not read ${where} (${err.code}): ${cloud ? `the project is in ${cloud}, and this file was not downloaded in time. Make the project folder always available on this computer (in ${process.platform === "darwin" ? "Finder" : "File Explorer"}: right-click it, then "Always Keep on This Device"), wait for it to download, then try again` : "the disk or the storage it is on did not answer; try again"}`,
          ),
          { code: err.code, cause: err },
        );
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitsMs[i]);
    }
  }
}

/** The cloud storage a folder is in ("OneDrive", "iCloud Drive", …), or null. */
export function cloudFolder(dir, { env = process.env } = {}) {
  const p = String(dir).replace(/\\/g, "/");
  const m = /\/Library\/CloudStorage\/([^/]+)/.exec(p);
  if (m) {
    const name = m[1].split("-")[0];
    return { OneDrive: "OneDrive", Dropbox: "Dropbox", GoogleDrive: "Google Drive", Box: "Box" }[name] ?? name;
  }
  if (/\/Library\/Mobile Documents\//.test(p)) {
    return "iCloud Drive";
  }
  for (const k of ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"]) {
    const root = env[k] && String(env[k]).replace(/\\/g, "/").toLowerCase();
    if (root && (p.toLowerCase() === root || p.toLowerCase().startsWith(`${root}/`))) {
      return "OneDrive";
    }
  }
  return /\/(OneDrive( - [^/]+)?|Dropbox|Google Drive)\//.test(`${p}/`) ? /Dropbox/.test(p) ? "Dropbox" : /Google Drive/.test(p) ? "Google Drive" : "OneDrive" : null;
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
      const content = readProjectFile(path.join(root, p), root);
      changes.push({ path: p, op: a ? "modify" : "create", before_sha256: a?.sha256 ?? null, after_sha256: sha256Hex(content), exec: b.exec, content_b64: content.toString("base64") });
    }
  }
  const doc = { schema: "crowdcode-patch-v1", changes };
  const text = canonicalize(doc);
  return { doc, text, sha256: sha256Hex(text), files: changes.map((c) => c.path) };
}
