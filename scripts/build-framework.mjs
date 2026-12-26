#!/usr/bin/env node
// Build Enclawed's framework (`enclawed/framework`, from an enclawed-oss checkout) into
// ./framework/, which the npm package ships (run by the release scripts before `npm pack`; the package has no npm lifecycle hooks). CrowdCode™ depends on no
// enclawed npm package: that package carries every Enclawed channel (Matrix, WhatsApp,
// Slack, ...: 941 packages and a wall of npm install-script warnings), and CrowdCode™ uses
// only the framework. Its few outside packages (ajv, ajv-formats, qrcode-terminal) are
// CrowdCode™'s own pinned dependencies. The same build Enclawed Code ships.
//
// Usage: ENCLAWED_OSS_DIR=<enclawed-oss checkout, dependencies installed> node scripts/build-framework.mjs
// The checkout's version must be the `enclawed` devDependency (the version tests run against).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nonEmpty = (v) => (typeof v === "string" && v.trim() !== "" ? v : undefined);
// Without one given: a checkout named for the pinned version (../enclawed-oss-2.0.24) when there is one, else ../enclawed-oss.
const pinnedVersion = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8")).devDependencies?.enclawed;
const versioned = path.join(appRoot, "..", `enclawed-oss-${pinnedVersion}`);
const ossDir = path.resolve(nonEmpty(process.argv[2]) ?? nonEmpty(process.env.ENCLAWED_OSS_DIR) ?? (fs.existsSync(path.join(versioned, "src", "framework.ts")) ? versioned : path.join(appRoot, "..", "enclawed-oss")));
const tsdownBin = path.join(ossDir, "node_modules", "tsdown", "dist", "run.mjs");
if (!fs.existsSync(path.join(ossDir, "src", "framework.ts")) || !fs.existsSync(tsdownBin)) {
  console.error(`build-framework: ${ossDir} is not an installed enclawed-oss checkout (set ENCLAWED_OSS_DIR)`);
  process.exit(1);
}
const ossVersion = JSON.parse(fs.readFileSync(path.join(ossDir, "package.json"), "utf8")).version;
const pinned = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8")).devDependencies?.enclawed;
if (ossVersion !== pinned) {
  console.error(`build-framework: ${ossDir} is enclawed ${ossVersion}; package.json pins ${pinned}`);
  process.exit(1);
}

function sourceOf(dir) {
  const git = (args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  const head = git(["rev-parse", "HEAD"]);
  if (head.status !== 0) {
    return { commit: null, dirty: true };
  }
  const st = git(["status", "--porcelain", "--untracked-files=no", "--", "src", "packages", "package.json"]);
  return { commit: head.stdout.trim(), dirty: st.status !== 0 || st.stdout.trim() !== "" };
}
const source = sourceOf(ossDir);
if (source.dirty && !process.env.CROWDCODE_ALLOW_DIRTY_FRAMEWORK) {
  console.error(`build-framework: ${ossDir} has uncommitted changes to the framework's source`);
  process.exit(1);
}

const outRoot = fs.mkdtempSync(path.join(appRoot, ".framework-build-"));
const outDir = path.join(appRoot, "framework");
fs.rmSync(outDir, { recursive: true, force: true });

// Workspace packages (packages/<name>) resolve to their declared source entry.
const alias = {};
try {
  for (const d of fs.readdirSync(path.join(ossDir, "packages"))) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ossDir, "packages", d, "package.json"), "utf8"));
      const entry = typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.["."];
      if (pkg.name && typeof entry === "string") {
        alias[pkg.name] = path.join(ossDir, "packages", d, entry);
      }
    } catch {
      /* not a package */
    }
  }
} catch {
  /* no packages/ */
}
const tsconfigPath = path.join(outRoot, "tsconfig.json");
fs.writeFileSync(tsconfigPath, `${JSON.stringify({ extends: path.join(ossDir, "tsconfig.json") }, null, 2)}\n`);
const configPath = path.join(outRoot, "tsdown.config.mjs");
fs.writeFileSync(
  configPath,
  `export default {
  // contain-init runs inside every containment (the framework looks for it beside framework.js).
  entry: {
    framework: ${JSON.stringify(path.join(ossDir, "src", "framework.ts"))},
    "contain-init": ${JSON.stringify(path.join(ossDir, "src", "enclawed", "containment", "contain-init.ts"))},
  },
  outDir: ${JSON.stringify(outDir)},
  format: "esm",
  platform: "node",
  fixedExtension: false,
  outExtensions: () => ({ js: ".js" }),
  dts: false,
  clean: true,
  env: { NODE_ENV: "production" },
  alias: ${JSON.stringify(alias)},
  tsconfig: ${JSON.stringify(tsconfigPath)},
};
`,
);
const res = spawnSync(process.execPath, [tsdownBin, "--config", configPath], { cwd: ossDir, stdio: "inherit" });
fs.rmSync(outRoot, { recursive: true, force: true });
if (res.status !== 0) {
  process.exit(res.status ?? 1);
}
fs.writeFileSync(path.join(outDir, "package.json"), '{ "type": "module" }\n');
fs.writeFileSync(path.join(outDir, "source.json"), `${JSON.stringify({ package: "enclawed", version: ossVersion, ...source })}\n`);
// The containment's name guard: prebuilt static binaries and the source fallback, beside the bundle.
const guardSrc = path.join(ossDir, "src", "enclawed", "containment", "name-guard.c");
if (fs.existsSync(guardSrc)) {
  fs.copyFileSync(guardSrc, path.join(outDir, "name-guard.c"));
}
const prebuilt = path.join(ossDir, "prebuilt", "name-guard");
if (fs.existsSync(prebuilt)) {
  fs.cpSync(prebuilt, path.join(outDir, "prebuilt", "name-guard"), { recursive: true });
}
console.log(`build-framework: built ${path.join(outDir, "framework.js")} from enclawed ${ossVersion} (${source.commit?.slice(0, 9)})`);
