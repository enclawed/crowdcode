// Dictation and voice notes need a model that hears. Ollama takes no sound and most coding models
// hear nothing, so CrowdCode™ sets up a small speech model of its own next to them: Voxtral Mini
// (3B, about 3.2 GB with its audio projector) on llama.cpp, served as the "voice" server. Asked in
// setup (the terminal's and the app's) and when dictation is first used; nothing runs without a yes.

import { catalogEntry } from "./catalog.mjs";

export const VOICE_MODEL = "mistralai/Voxtral-Mini-3B-2507";

/** The configured speech server, or null. */
export async function voiceServer(env = process.env) {
  const { loadServers } = await import("./servers.mjs");
  return loadServers(env).find((s) => s.role === "voice") ?? null;
}

/**
 * Set up dictation: llama.cpp (installed if needed, its CUDA build with an NVIDIA GPU), Voxtral Mini
 * downloaded with its projector, and the "voice" server written to config.json, then read back.
 * yes(question, default), say(line). Returns { ok, text }.
 */
export async function voiceStep({ env = process.env, yes, say, offer = true } = {}) {
  if (await voiceServer(env)) {
    return { ok: true, text: "dictation is set up already" };
  }
  if (offer && !(await yes("Dictation and voice notes need a small speech model on this computer (Voxtral Mini, about 3.2 GB to download). Set it up?", true))) {
    return { ok: false, text: "dictation not set up (setup offers it again any time)" };
  }
  const mc = await import("./models-command.mjs");
  const { configDirOf, loadServers } = await import("./servers.mjs");
  const { HF_HOSTS } = await import("./hf.mjs");
  const ir = await import("./install-runtime.mjs");
  const configDir = configDirOf(env);
  const stdout = { write: (t) => String(t).split("\n").filter((l) => l.trim()).forEach((l) => say(l.trim())) };
  const ask = async (q) => yes(String(q).replace(/\s*\[[yYnN]\/[yYnN]\]\s*$/, ""), true);
  try {
    const engines = await mc.detectEngines(env);
    let bin = typeof engines["llama.cpp"] === "string" ? engines["llama.cpp"] : null;
    if (!bin) {
      const ungate = await mc.ensureHostsAllowed(ir.GITHUB_HOSTS, "GitHub (llama.cpp's releases)", { configDir, ask, stdout });
      try {
        bin = await ir.installLlamaCpp({ stdout, ask });
      } finally {
        ungate?.();
      }
    }
    const m = catalogEntry(VOICE_MODEL);
    const ungate = await mc.ensureHostsAllowed(HF_HOSTS, "Hugging Face", { configDir, ask, stdout });
    let r;
    try {
      r = await mc.fetchFor(m, "llama.cpp", "Q4_K_M", { env, stdout });
    } finally {
      ungate?.();
    }
    mc.useModel(r.model, { env, role: "voice", entry: m, engine: "llama.cpp", bin });
    const back = loadServers(env).find((s) => s.role === "voice");
    if (!back || back.model !== r.model) {
      return { ok: false, text: "dictation: the setup was not saved" };
    }
    return { ok: true, text: "dictation is set up: Voxtral Mini starts with CrowdCode™ and writes down what you say" };
  } catch (err) {
    return { ok: false, text: `dictation not set up: ${String(err.message).split("\n")[0]}` };
  }
}
