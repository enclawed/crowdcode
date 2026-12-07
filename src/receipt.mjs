// The run receipt (crowdcode-run-receipt-v1): what a run started from, what
// it changed, every step as a hash chain, what the Enclawed engine decided,
// the verify command and its result, and the outcome (kept or rolled back).
// Signed with Ed25519 over the JCS-canonical payload. A software-key
// signature is self-attested only; a peer re-runs the verify command on the
// recorded pre-state plus patch instead of trusting the signature alone.

import { createPublicKey, sign, verify } from "node:crypto";
import { checkChain } from "./chain.mjs";
import { writeFileAtomic } from "./lifecycle.mjs";
import { canonicalize } from "./jcs.mjs";

export const RECEIPT_SCHEMA = "crowdcode-run-receipt-v1";

export function signReceipt(payload, key) {
  const bytes = Buffer.from(canonicalize(payload), "utf8");
  return {
    payload,
    signature: {
      alg: "Ed25519",
      attestation: "self-attested-software-key",
      key_id: key.keyId,
      public_key_spki_b64: key.spki.toString("base64"),
      value_b64: sign(null, bytes, key.privateKey).toString("base64"),
    },
  };
}

export function writeReceipt(file, receipt) {
  writeFileAtomic(file, `${JSON.stringify(receipt, null, 2)}\n`, 0o644);
}

/**
 * Check a receipt: the schema, the signature over the canonical payload, and
 * the step chain. A pass means "this key signed this consistent record", not
 * that the run is good: that is what re-running the verify command shows.
 */
export function verifyReceipt(receipt, { trustedKeyIds = null } = {}) {
  const problems = [];
  const p = receipt?.payload;
  const s = receipt?.signature;
  if (!p || p.schema !== RECEIPT_SCHEMA) {
    problems.push("not a crowdcode-run-receipt-v1 payload");
    return { ok: false, problems };
  }
  if (!s || s.alg !== "Ed25519") {
    problems.push("no Ed25519 signature");
    return { ok: false, problems };
  }
  try {
    const pub = createPublicKey({ key: Buffer.from(s.public_key_spki_b64, "base64"), format: "der", type: "spki" });
    const ok = verify(null, Buffer.from(canonicalize(p), "utf8"), pub, Buffer.from(s.value_b64, "base64"));
    if (!ok) {
      problems.push("signature does not verify");
    }
  } catch (err) {
    problems.push(`signature unreadable: ${err.message}`);
  }
  if (trustedKeyIds && !trustedKeyIds.includes(s.key_id)) {
    problems.push("signing key is not in the trusted list");
  }
  const chainProblem = checkChain(p.steps?.chain ?? [], p.steps?.head);
  if (chainProblem) {
    problems.push(`step chain: ${chainProblem}`);
  }
  if ((p.steps?.chain ?? []).length !== p.steps?.count) {
    problems.push("step count does not match the chain");
  }
  return { ok: problems.length === 0, problems, selfAttested: s.attestation === "self-attested-software-key" };
}
