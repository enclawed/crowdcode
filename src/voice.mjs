// Speaking to CrowdCode™: a microphone the person picks (/mic), recording
// started and stopped with Ctrl+R (or /voice), and the speech turned into text
// in the input line by a local model that hears audio (the media model, or the
// main model when it does). The text is the person's to check and send.
//
// Recording uses a program the system already has: parecord, pw-record or
// arecord (Linux and WSL, where WSLg carries the Windows microphone), ffmpeg
// (Linux, macOS, Windows), or termux-microphone-record (Android). The choice of
// microphone is kept in <config>/voice.json.

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { configDirOf } from "./servers.mjs";
import { mobileOf } from "./platform.mjs";

export const TRANSCRIBE_PROMPT =
  "Transcribe what the person says in this recording, word for word, in the language they speak. Reply with their words only: no timestamps, no notes, no quotation marks. If nothing is said, reply with nothing.";

const run = (cmd, args, { timeout = 8000 } = {}) =>
  new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") }));
    } catch {
      resolve({ ok: false, code: "ENOENT", stdout: "", stderr: "" });
    }
  });

/** Which of the recording programs this system has (first found wins). */
export async function recorders({ platform = process.platform, env = process.env, which = whichOf(env) } = {}) {
  const mobile = mobileOf({ platform, env });
  const wanted = mobile === "android" ? ["termux-microphone-record"] : platform === "linux" ? ["parecord", "pw-record", "arecord", "ffmpeg"] : ["ffmpeg"];
  const found = [];
  for (const name of wanted) {
    if (await which(name)) {
      found.push(name);
    }
  }
  return found;
}

function whichOf(env) {
  return async (name) => {
    const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
    for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
      for (const ext of exts) {
        const f = path.join(dir, name + ext);
        try {
          fs.accessSync(f, fs.constants.X_OK);
          return f;
        } catch {
          // not here
        }
      }
    }
    return null;
  };
}

/** How to get a recorder on this system (for messages and `ccode doctor`). */
export function recorderHint({ platform = process.platform, env = process.env } = {}) {
  const mobile = mobileOf({ platform, env });
  if (mobile === "android") {
    return "install the Termux:API app, then: pkg install termux-api";
  }
  if (mobile === "ish") {
    return "iSH has no microphone; speak to CrowdCode™ from a computer over SSH instead";
  }
  if (platform === "linux") {
    return "install a recorder: sudo apt install pulseaudio-utils (or pipewire-bin, alsa-utils, ffmpeg)";
  }
  if (platform === "darwin") {
    return "install ffmpeg: brew install ffmpeg";
  }
  if (platform === "win32") {
    return "install ffmpeg: winget install Gyan.FFmpeg";
  }
  return "install ffmpeg";
}

/**
 * The microphones: [{ id, name, default }]. `id` is what the recorder takes.
 * Monitors of speakers (Linux) are left out: they record what plays, not what is said.
 */
export function parseSources(tool, text, { platform = process.platform } = {}) {
  const out = [];
  if (tool === "pactl") {
    for (const line of text.split("\n")) {
      const f = line.split("\t");
      if (f.length >= 2 && f[1] && !/\.monitor$/.test(f[1])) {
        out.push({ id: f[1], name: f[1], default: false });
      }
    }
  } else if (tool === "arecord") {
    for (const m of text.matchAll(/^card (\d+): [^[]*\[([^\]]+)\], device (\d+): [^[]*\[([^\]]+)\]/gm)) {
      out.push({ id: `plughw:${m[1]},${m[3]}`, name: `${m[2]}: ${m[4]}`, default: false });
    }
  } else if (tool === "ffmpeg" && platform === "darwin") {
    let audio = false;
    for (const line of text.split("\n")) {
      if (/AVFoundation audio devices/.test(line)) {
        audio = true;
      } else if (/AVFoundation video devices/.test(line)) {
        audio = false;
      } else if (audio) {
        const m = /\[(\d+)\] (.+)$/.exec(line);
        if (m) {
          out.push({ id: `:${m[1]}`, name: m[2].trim(), default: false });
        }
      }
    }
  } else if (tool === "ffmpeg" && platform === "win32") {
    for (const m of text.matchAll(/"([^"]+)" \(audio\)/g)) {
      out.push({ id: m[1], name: m[1], default: false });
    }
  }
  return out;
}

/** The microphones this system offers ([] when it can't tell; the system default is always usable). */
export async function listSources({ platform = process.platform, env = process.env, exec = run, which = whichOf(env) } = {}) {
  const sources = [];
  if (platform === "linux" && mobileOf({ platform, env }) !== "android") {
    if (await which("pactl")) {
      const r = await exec("pactl", ["list", "short", "sources"]);
      sources.push(...parseSources("pactl", r.stdout));
      const d = await exec("pactl", ["get-default-source"]);
      const def = d.stdout.trim();
      for (const s of sources) {
        s.default = s.id === def;
      }
    } else if (await which("arecord")) {
      sources.push(...parseSources("arecord", (await exec("arecord", ["-l"])).stdout));
    }
  } else if ((platform === "darwin" || platform === "win32") && (await which("ffmpeg"))) {
    const r = await exec("ffmpeg", platform === "darwin" ? ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""] : ["-hide_banner", "-f", "dshow", "-list_devices", "true", "-i", "dummy"]);
    sources.push(...parseSources("ffmpeg", r.stderr + r.stdout, { platform }));
  }
  return sources;
}

/** The command that records `source` (null: the system default) into `file`, 16 kHz mono WAV where it can. */
export function recordCommand(tool, source, file, { platform = process.platform } = {}) {
  switch (tool) {
    case "parecord":
      return ["parecord", [...(source ? [`--device=${source}`] : []), "--rate=16000", "--channels=1", "--file-format=wav", file]];
    case "pw-record":
      return ["pw-record", [...(source ? ["--target", source] : []), "--rate", "16000", "--channels", "1", file]];
    case "arecord":
      return ["arecord", [...(source ? ["-D", source] : []), "-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "wav", file]];
    case "ffmpeg": {
      const input = platform === "darwin" ? ["-f", "avfoundation", "-i", source ?? ":default"] : platform === "win32" ? ["-f", "dshow", "-i", `audio=${source ?? "default"}`] : ["-f", "pulse", "-i", source ?? "default"];
      return ["ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", ...input, "-ac", "1", "-ar", "16000", "-y", file]];
    }
    case "termux-microphone-record":
      return ["termux-microphone-record", ["-f", file, "-l", "0", "-e", "aac"]];
    default:
      return null;
  }
}

/** Start recording; `stop()` ends it and resolves to the file (null when nothing was recorded). */
export function startRecording({ tool, source, dir, platform = process.platform, spawnImpl = spawn }) {
  const ext = tool === "termux-microphone-record" ? "m4a" : "wav";
  const file = path.join(dir, `voice-${Date.now()}.${ext}`);
  const [cmd, args] = recordCommand(tool, source, file, { platform });
  const started = Date.now();
  const child = spawnImpl(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  let err = "";
  child.stderr?.on("data", (b) => (err = (err + b).slice(-2000)));
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
    child.on("error", (e) => resolve({ code: -1, error: e }));
  });
  return {
    file,
    started,
    async stop() {
      if (tool === "termux-microphone-record") {
        await run("termux-microphone-record", ["-q"]);
      } else {
        child.kill("SIGINT"); // every recorder closes its file properly on SIGINT
      }
      const t = setTimeout(() => child.kill("SIGKILL"), 4000);
      const r = await exited;
      clearTimeout(t);
      const seconds = (Date.now() - started) / 1000;
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      if (size <= 44) {
        throw new Error(`nothing was recorded${r.error ? ` (${r.error.message})` : err.trim() ? `: ${err.trim().split("\n").at(-1)}` : ""}`);
      }
      return { file, seconds };
    },
    cancel() {
      child.kill("SIGKILL");
      fs.rmSync(file, { force: true });
    },
  };
}

const voiceFile = (env) => path.join(configDirOf(env), "voice.json");

/** The microphone the person picked ({ source, name }), or the system default ({ source: null }). */
export function loadVoice(env = process.env) {
  try {
    const j = JSON.parse(fs.readFileSync(voiceFile(env), "utf8"));
    return { source: typeof j.source === "string" && j.source ? j.source : null, name: typeof j.name === "string" ? j.name : null };
  } catch {
    return { source: null, name: null };
  }
}

export function saveVoice(choice, env = process.env) {
  const f = voiceFile(env);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${JSON.stringify({ source: choice.source ?? null, name: choice.name ?? null }, null, 2)}\n`);
}

/** The words of a transcript, cleaned for the input line (one line, no quotes the model added). */
export function cleanTranscript(text) {
  return String(text ?? "")
    .replace(/<\|[^|]*\|>/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["“](.*)["”]$/, "$1")
    .trim();
}
