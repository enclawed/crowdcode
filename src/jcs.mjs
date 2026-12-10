// RFC 8785 JSON Canonicalization Scheme (JCS) for the values a run receipt
// holds: objects, arrays, strings, finite numbers, booleans and null. Keys
// are sorted by UTF-16 code units (JavaScript's default string order), and
// numbers and strings are serialized the ECMAScript way, which is what
// RFC 8785 specifies.

import { createHash } from "node:crypto";

export function canonicalize(value) {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("JCS: non-finite number");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
  }
  throw new TypeError(`JCS: unsupported type ${typeof value}`);
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** SHA-256 (hex) of a value's canonical JSON. */
export function digestOf(value) {
  return sha256Hex(canonicalize(value));
}
