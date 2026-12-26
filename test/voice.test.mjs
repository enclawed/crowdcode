// Speaking to CrowdCode™: microphones listed and picked, recording started and
// stopped, transcripts cleaned. A stand-in recorder replaces the real one.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { cleanTranscript, listSources, loadVoice, parseSources, recordCommand, recorderHint, recorders, saveVoice, startRecording } from "../src/voice.mjs";
import { tmpRoot } from "./helpers.mjs";

test("voice: microphones from pactl, arecord and ffmpeg; speaker monitors left out", () => {
  const pactl = "1\talsa_output.pci.analog-stereo.monitor\tmodule-alsa-card.c\ts16le 2ch 44100Hz\tSUSPENDED\n2\tRDPSource\tmodule-rdp-source.c\ts16le 1ch 44100Hz\tRUNNING\n";
  assert.deepEqual(parseSources("pactl", pactl), [{ id: "RDPSource", name: "RDPSource", default: false }]);
  const arecord = "**** List of CAPTURE Hardware Devices ****\ncard 1: USB [Blue Yeti], device 0: USB Audio [USB Audio]\n  Subdevices: 1/1\n";
  assert.deepEqual(parseSources("arecord", arecord), [{ id: "plughw:1,0", name: "Blue Yeti: USB Audio", default: false }]);
  const mac = "[AVFoundation indev @ 0x1] AVFoundation video devices:\n[AVFoundation indev @ 0x1] [0] FaceTime HD Camera\n[AVFoundation indev @ 0x1] AVFoundation audio devices:\n[AVFoundation indev @ 0x1] [0] MacBook Pro Microphone\n[AVFoundation indev @ 0x1] [1] AirPods\n";
  assert.deepEqual(
    parseSources("ffmpeg", mac, { platform: "darwin" }).map((s) => [s.id, s.name]),
    [
      [":0", "MacBook Pro Microphone"],
      [":1", "AirPods"],
    ],
  );
  const win = '[dshow @ 0] "Integrated Camera" (video)\n[dshow @ 0] "Microphone Array (Realtek(R) Audio)" (audio)\n';
  assert.deepEqual(parseSources("ffmpeg", win, { platform: "win32" }).map((s) => s.id), ["Microphone Array (Realtek(R) Audio)"]);
});

test("voice: the system's default microphone is marked", async () => {
  const exec = async (cmd, args) => ({ stdout: args[0] === "get-default-source" ? "RDPSource\n" : "2\tRDPSource\tm\ts\tRUNNING\n3\tusb-mic\tm\ts\tIDLE\n", stderr: "" });
  const s = await listSources({ platform: "linux", env: {}, exec, which: async (n) => n === "pactl" });
  assert.deepEqual(
    s.map((x) => [x.id, x.default]),
    [
      ["RDPSource", true],
      ["usb-mic", false],
    ],
  );
});

test("voice: one recorder per system, and how to get one", async () => {
  assert.deepEqual(await recorders({ platform: "linux", env: {}, which: async (n) => n === "arecord" || n === "ffmpeg" }), ["arecord", "ffmpeg"]);
  assert.deepEqual(await recorders({ platform: "android", env: {}, which: async () => true }), ["termux-microphone-record"]);
  assert.deepEqual(await recorders({ platform: "darwin", env: {}, which: async () => false }), []);
  assert.match(recorderHint({ platform: "linux", env: {} }), /pulseaudio-utils/);
  assert.match(recorderHint({ platform: "win32", env: {} }), /winget install/);
  const [cmd, args] = recordCommand("parecord", "RDPSource", "/x/v.wav");
  assert.equal(cmd, "parecord");
  assert.ok(args.includes("--device=RDPSource") && args.includes("/x/v.wav"));
  assert.ok(!recordCommand("arecord", null, "/x/v.wav")[1].includes("-D"), "no source: the system default");
  assert.deepEqual(recordCommand("ffmpeg", null, "/x/v.wav", { platform: "win32" })[1].slice(4, 8), ["-f", "dshow", "-i", "audio=default"]);
});

test("voice: recording starts, stops on request, and gives the file; nothing recorded is an error", async () => {
  const dir = tmpRoot();
  // A stand-in recorder: writes a WAV header and samples until it gets SIGINT.
  const fake = path.join(dir, "fake-rec.mjs");
  fs.writeFileSync(
    fake,
    `import fs from "node:fs"; const f = process.argv.at(-1); const fd = fs.openSync(f, "w"); fs.writeSync(fd, Buffer.alloc(44)); const t = setInterval(() => fs.writeSync(fd, Buffer.alloc(3200)), 20); process.on("SIGINT", () => { clearInterval(t); fs.closeSync(fd); process.exit(0); });`,
  );
  const spawnImpl = (_cmd, args, opts) => spawn(process.execPath, [fake, ...args], opts);
  const rec = startRecording({ tool: "parecord", source: "RDPSource", dir, spawnImpl });
  await new Promise((r) => setTimeout(r, 300));
  const got = await rec.stop();
  assert.equal(got.file, rec.file);
  assert.ok(fs.statSync(got.file).size > 44);
  assert.ok(got.seconds > 0.2);
  const silent = path.join(dir, "silent.mjs");
  fs.writeFileSync(silent, `process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1000);`);
  const none = startRecording({ tool: "arecord", source: null, dir, spawnImpl: (_c, a, o) => spawn(process.execPath, [silent, ...a], o) });
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(none.stop(), /nothing was recorded/);
});

test("voice: the chosen microphone is remembered; transcripts become one clean line", () => {
  const env = { CROWDCODE_CONFIG_DIR: path.join(tmpRoot(), "cfg") };
  assert.deepEqual(loadVoice(env), { source: null, name: null });
  saveVoice({ source: "usb-mic", name: "USB mic" }, env);
  assert.deepEqual(loadVoice(env), { source: "usb-mic", name: "USB mic" });
  assert.equal(cleanTranscript('"Add the PDGEMM calls\n too."<|im_end|>'), "Add the PDGEMM calls too.");
  assert.equal(cleanTranscript("  "), "");
});
