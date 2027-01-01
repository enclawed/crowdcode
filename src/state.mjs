// CrowdCode™'s own state directory (never inside a project): the run
// receipt signing key, the Enclawed history store, the audit log, per-run
// session directories and containment state. Created 0700; key files 0600.
// The engine is told this directory is Enclawed state (stateRoots and the
// protected set), so no tool call of the agent can read or change it.

import { generateKeyPairSync, createPrivateKey, createPublicKey } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "./jcs.mjs";

export function stateDirOf(env = process.env) {
  if (env.CROWDCODE_STATE_DIR) {
    return path.resolve(env.CROWDCODE_STATE_DIR);
  }
  const base = env.XDG_STATE_HOME ? path.resolve(env.XDG_STATE_HOME) : path.join(os.homedir(), ".local", "state");
  return path.join(base, "crowdcode");
}

/** Make a private directory (0700) and check it is this user's and not open to others. */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new Error(`${dir} is not a directory`);
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`${dir} is not owned by this user`);
  }
  if ((st.mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

export function keyPathOf(stateDir) {
  return path.join(stateDir, "keys", "run-receipt-ed25519.pem");
}

/**
 * The software receipt key (Ed25519), made on first use. A receipt it signs
 * is self-attested: it says this home directory's key signed it, nothing
 * more. With an Enclaweder present the device signs instead (DESIGN.md).
 */
export function loadOrCreateKey(stateDir) {
  const file = keyPathOf(stateDir);
  ensurePrivateDir(path.dirname(file));
  if (!fs.existsSync(file)) {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    fs.writeFileSync(file, pem, { mode: 0o600, flag: "wx" });
  }
  const st = fs.lstatSync(file);
  // Windows has no Unix mode bits (its files are private by their folder's ACL, as Enclawed's own checks assume).
  if (!st.isFile() || (process.platform !== "win32" && (st.mode & 0o077) !== 0)) {
    throw new Error(`${file} must be a regular file with mode 0600`);
  }
  const privateKey = createPrivateKey(fs.readFileSync(file));
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ type: "spki", format: "der" });
  return { file, privateKey, publicKey, spki, keyId: sha256Hex(spki) };
}

/**
 * A directory's real path: symbolic links resolved (macOS's /var is /private/var), and on
 * Windows the long names, never 8.3 short ones (C:\\Users\\RUNNER~1 from TEMP), which
 * Enclawed treats as possibly hiding a protected name. Every part of CrowdCode™ must
 * name the state directory the same way (sessions are compared by path).
 */
export const realDir = (p) => (process.platform === "win32" ? fs.realpathSync.native(p) : fs.realpathSync(p));

/** The state directory, made if missing (0700), by its real path. */
export const stateDirReal = (env = process.env) => realDir(ensurePrivateDir(stateDirOf(env)));
