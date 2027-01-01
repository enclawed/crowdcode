// Phones and tablets: Android (Termux) and iOS/iPadOS (iSH) are told apart from
// the computers they resemble, and the parts that differ there behave.

import assert from "node:assert/strict";
import test from "node:test";
import { containmentHint, hasProc, mobileOf, systemName } from "../src/platform.mjs";
import { readClipboard } from "../src/clipboard.mjs";
import { pickLlamaAssets } from "../src/install-runtime.mjs";

const none = () => false;

test("Termux is Android: by Node's platform, or by Termux's own variables", () => {
  assert.equal(mobileOf({ platform: "android", env: {}, release: "6.1.0", exists: none }), "android");
  assert.equal(mobileOf({ platform: "linux", env: { TERMUX_VERSION: "0.118.1" }, release: "6.1.0", exists: none }), "android");
  assert.equal(mobileOf({ platform: "linux", env: { PREFIX: "/data/data/com.termux/files/usr" }, release: "6.1.0", exists: none }), "android");
});

test("iSH is iOS/iPadOS: its kernel name or /proc/ish; a plain Linux is a computer", () => {
  assert.equal(mobileOf({ platform: "linux", env: {}, release: "4.20.69-ish", exists: none }), "ish");
  assert.equal(mobileOf({ platform: "linux", env: {}, release: "4.20.69", exists: (f) => f === "/proc/ish" }), "ish");
  assert.equal(mobileOf({ platform: "linux", env: {}, release: "6.18.33.2-microsoft-standard-WSL2", exists: none }), null);
  assert.equal(mobileOf({ platform: "darwin", env: {}, release: "24.0.0", exists: none }), null);
});

test("names and hints per system", () => {
  assert.equal(systemName("android"), "Android (Termux)");
  assert.equal(systemName("ish"), "iOS/iPadOS (iSH)");
  assert.match(containmentHint({ platform: "android", mobile: "android" }), /asks about or refuses[\s\S]*ssh/);
  assert.match(containmentHint({ platform: "linux", mobile: "ish" }), /iPhone or iPad/);
  assert.match(containmentHint({ platform: "linux", mobile: null }), /bubblewrap/);
  assert.equal(hasProc("android"), true);
  assert.equal(hasProc("darwin"), false);
});

test("iSH's clipboard is the iOS pasteboard at /dev/clipboard", async () => {
  assert.deepEqual(await readClipboard({ platform: "linux", env: {}, wsl: false, mobile: "ish", readFile: () => "copied on the iPad" }), { text: "copied on the iPad" });
  assert.deepEqual(await readClipboard({ platform: "linux", env: {}, wsl: false, mobile: "ish", readFile: () => "" }), { empty: true });
});

test("Android without Termux:API says what to install", async () => {
  const PATH = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    await assert.rejects(readClipboard({ platform: "android", env: {}, wsl: false, mobile: "android" }), /Termux:API[\s\S]*@path/);
  } finally {
    process.env.PATH = PATH;
  }
});

test("llama.cpp has no prebuilt Android build: Termux's package is the way", () => {
  const assets = [{ name: "llama-b1-bin-ubuntu-arm64.tar.gz" }, { name: "llama-b1-bin-macos-arm64.tar.gz" }];
  assert.deepEqual(pickLlamaAssets(assets, { platform: "android", arch: "arm64" }), []);
});
