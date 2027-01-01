// Where CrowdCode™ loads Enclawed's framework from: ./framework/, the build the npm package
// ships (scripts/build-framework.mjs, from enclawed-oss at the pinned version); in a
// development checkout without that build, the `enclawed` devDependency's
// `enclawed/framework`. The same public entry point either way.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SHIPPED = fileURLToPath(new URL("../framework/framework.js", import.meta.url));

/** The framework entry's file path. */
export function frameworkPath() {
  return fs.existsSync(SHIPPED) ? SHIPPED : fileURLToPath(import.meta.resolve("enclawed/framework"));
}

/** Import Enclawed's framework. */
export function loadFramework() {
  return import(pathToFileURL(frameworkPath()).href);
}

/**
 * Whether the loaded Enclawed engine knows an option (e.g. "retrievedUrls"): looked up in its
 * engine chunk, the file that reads the engine's options. true or false; null when it cannot
 * be told (no engine chunk found). A version number is not enough: Enclawed 2.0.24 shipped
 * without retrievedUrls and plainAddressFetch, although they were meant for it.
 */
const known = new Map();
export function engineKnows(option) {
  if (known.has(option)) {
    return known.get(option);
  }
  let r = null;
  try {
    const dir = path.dirname(frameworkPath());
    for (const f of fs.readdirSync(dir).filter((n) => /^engine-[\w-]+\.js$/.test(n))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      if (text.includes("personUrls")) {
        r = text.includes(option);
        if (r) {
          break;
        }
      }
    }
  } catch {
    r = null;
  }
  known.set(option, r);
  return r;
}

/** The Enclawed version the framework is (from its build's source.json, or the package's package.json), or null. */
export function enclawedVersion() {
  try {
    if (fs.existsSync(SHIPPED)) {
      return JSON.parse(fs.readFileSync(path.join(path.dirname(SHIPPED), "source.json"), "utf8")).version ?? null;
    }
    let d = path.dirname(frameworkPath());
    for (;;) {
      const p = path.join(d, "package.json");
      if (fs.existsSync(p) && JSON.parse(fs.readFileSync(p, "utf8")).name === "enclawed") {
        return JSON.parse(fs.readFileSync(p, "utf8")).version ?? null;
      }
      if (path.dirname(d) === d) {
        return null;
      }
      d = path.dirname(d);
    }
  } catch {
    return null;
  }
}
