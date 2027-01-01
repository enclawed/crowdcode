// OpenAI-compatible chat client for local model servers: vLLM (:8000, the
// preferred server: it serves the pinned Hugging Face base with LoRA adapters
// loaded at runtime, which is what incremental fine-tuning needs), llama.cpp
// llama-server (:8080), Ollama (:11434). Uses Node's fetch only.
// Model output is untrusted data: this module only moves bytes, and the
// agent loop treats whatever comes back as a request to be decided.

import fs from "node:fs";
import path from "node:path";

export const DEFAULT_SERVERS = [
  { kind: "vllm", baseUrl: "http://127.0.0.1:8000/v1" },
  { kind: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
  { kind: "ollama", baseUrl: "http://127.0.0.1:11434/v1" },
];

/** CrowdCode™'s own LoRA adapters, one per fine-tuning round: crowdcode-lora-r0001, r0002, ... */
export const ADAPTER_NAME = /^crowdcode-lora-r(\d{4,})$/;

const trimSlash = (u) => u.replace(/\/+$/, "");

// API keys of servers given by address (config "apiKeyEnv"), by origin; sent only to that origin.
const KEYS = new Map();
export function setServerKey(baseUrl, key) {
  if (key) {
    KEYS.set(new URL(baseUrl).origin, key);
  }
}
const authOf = (url) => {
  try {
    const k = KEYS.get(new URL(url).origin);
    return k ? { authorization: `Bearer ${k}` } : {};
  } catch {
    return {};
  }
};

/**
 * GET /v1/models: what the server offers, or null when it does not answer.
 * Each entry: { id, root, parent, ownedBy }. vLLM fills `root` (the weights
 * directory or adapter directory) and `parent` (an adapter's base model).
 */
export async function listModelInfo(baseUrl, { timeoutMs = 3000, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`${trimSlash(baseUrl)}/models`, { signal: AbortSignal.timeout(timeoutMs), headers: authOf(baseUrl) });
    if (!r.ok) {
      return null;
    }
    const j = await r.json();
    const s = (v) => (typeof v === "string" && v ? v : null);
    const n = (v) => (Number.isInteger(v) && v > 0 ? v : null);
    return Array.isArray(j?.data) ? j.data.filter((m) => s(m?.id)).map((m) => ({ id: m.id, root: s(m.root), parent: s(m.parent), ownedBy: s(m.owned_by), maxModelLen: n(m.max_model_len) })) : [];
  } catch (err) {
    if (err?.name === "EgressDeniedError") {
      throw enclawedRefused(err, baseUrl);
    }
    return null;
  }
}

/** The ids the server offers, or null when it does not answer. */
export async function listModels(baseUrl, opts) {
  const info = await listModelInfo(baseUrl, opts);
  return info ? info.map((m) => m.id) : null;
}

/** Where a media model is looked for: the conventional second server (:8001), then the usual ports. */
export const MEDIA_SERVERS = [{ kind: "vllm", baseUrl: "http://127.0.0.1:8001/v1" }, ...DEFAULT_SERVERS];

/** The newest CrowdCode™ adapter whose base the server also serves (null: none). */
export function newestAdapter(info) {
  const bases = new Set(info.filter((m) => !m.parent).map((m) => m.id));
  const round = (m) => Number(ADAPTER_NAME.exec(m.id)?.[1] ?? -1);
  return info.filter((m) => m.parent && bases.has(m.parent) && round(m) >= 0).sort((a, b) => round(b) - round(a))[0] ?? null;
}

// Preference when the person names no model: instruction-tuned coder or
// general models that do tool calls well, larger first.
const PREFERENCE = [/qwen2\.5.*coder/i, /qwen2\.5.*instruct/i, /qwen3(?!.*abliterat)/i, /llama3\.1/i, /llama3\.2(?!:1b)/i, /mistral/i, /./];

export function pickModel(ids) {
  const usable = ids.filter((id) => !/embed/i.test(id));
  for (const re of PREFERENCE) {
    const hit = usable.find((id) => re.test(id));
    if (hit) {
      return hit;
    }
  }
  return null;
}

/** The first server that answers, and a model: the one named, or the preferred one it offers. */
export async function detectServer({ baseUrl = null, model = null, fetchImpl = fetch } = {}) {
  const known = baseUrl ? DEFAULT_SERVERS.find((s) => new URL(s.baseUrl).port === new URL(baseUrl).port) : null;
  const candidates = baseUrl ? [{ kind: known?.kind ?? "openai-compatible", baseUrl }] : DEFAULT_SERVERS;
  for (const c of candidates) {
    const info = await listModelInfo(c.baseUrl, { fetchImpl });
    if (!info) {
      continue;
    }
    const ids = info.map((m) => m.id);
    // "default_model": mlx_lm.server's name for the model (and adapter) it was started with; it lists paths instead.
    if (model && model !== "default_model" && !ids.includes(model)) {
      throw new Error(`model ${model} is not offered by ${c.baseUrl} (offered: ${ids.join(", ") || "none"})`);
    }
    // vLLM: the newest fine-tuning round's adapter on the pinned base, else the preferred base.
    const chosen = model ?? newestAdapter(info)?.id ?? pickModel(info.filter((m) => !m.parent).map((m) => m.id));
    if (!chosen) {
      throw new Error(`${c.baseUrl} offers no model`);
    }
    const kind = info.some((m) => m.ownedBy === "vllm") ? "vllm" : info.some((m) => m.ownedBy === "llamacpp") ? "llama.cpp" : info.some((m) => m.ownedBy === "airllm") ? "airllm" : c.kind;
    const entry = info.find((m) => m.id === chosen);
    const base = entry?.parent ? info.find((m) => m.id === entry.parent) ?? { id: entry.parent, root: null } : entry;
    return {
      ...c,
      kind,
      baseUrl: trimSlash(c.baseUrl),
      model: chosen,
      models: ids,
      info,
      base: { id: base?.id ?? chosen, root: base?.root ?? null },
      maxModelLen: entry?.maxModelLen ?? base?.maxModelLen ?? null,
      adapter: entry?.parent ? { id: entry.id, root: entry.root } : null,
    };
  }
  throw new Error(baseUrl ? `no OpenAI-compatible server answers at ${baseUrl}` : "no local model server found (tried vLLM :8000, llama-server :8080, Ollama :11434); start one (scripts/vllm-serve.sh) or pass --base-url");
}

export class ToolsUnsupported extends Error {}
/** The server refused response_format (no constrained decoding). */
export class FormatUnsupported extends Error {}

/** Enclawed's egress guard refused a host: say so plainly (the decision is Enclawed's policy's). */
export function enclawedRefused(err, url) {
  let host = err.host;
  try {
    host ??= new URL(url).hostname;
  } catch {
    // keep what the guard said
  }
  return new Error(`Enclawed's policy does not let CrowdCode™ reach ${host} (it is not on enclawed.policy.allowedHosts). Run \`ccode setup\` to allow it, or ask whoever manages this computer's Enclawed policy.`);
}

/**
 * One chat completion. Streams when `onToken` is given (SSE), accumulating
 * content and tool-call deltas; returns { content, toolCalls, finishReason }.
 * Throws ToolsUnsupported when the server rejects the `tools` field.
 */
export async function chat({ baseUrl, model, messages, tools = null, onToken = null, signal = null, fetchImpl = fetch, temperature = 0.2, streamUsage = false, responseFormat = null, stallMs = STALL_MS }) {
  // Chat-template markers a model sometimes writes instead of ending its turn (Qwen's
  // ChatML among them): the reply ends there instead of showing them.
  const body = { model, messages, temperature, stream: Boolean(onToken), stop: ["<|im_start|>", "<|im_end|>", "<|endoftext|>"] };
  if (body.stream && streamUsage) {
    body.stream_options = { include_usage: true }; // token counts in the last chunk (vLLM)
  }
  if (tools) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (responseFormat) {
    body.response_format = responseFormat;
  }
  // A model server that stops answering (out of GPU memory on a Mac can hang it) is not waited
  // for in silence: no reply and no output for STALL_MS ends the request with the reason.
  const stall = new AbortController();
  let stallTimer = null;
  const arm = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stall.abort(new ModelStalled()), stallMs);
    stallTimer.unref?.();
  };
  arm();
  const both = signal ? AbortSignal.any([signal, stall.signal]) : stall.signal;
  let r;
  try {
    r = await fetchImpl(`${trimSlash(baseUrl)}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authOf(baseUrl) },
      body: JSON.stringify(body),
      signal: both,
    });
  } catch (err) {
    clearTimeout(stallTimer);
    if (stall.signal.aborted && !signal?.aborted) {
      throw stall.signal.reason;
    }
    throw err?.name === "EgressDeniedError" ? enclawedRefused(err, baseUrl) : err;
  }
  if (!r.ok) {
    clearTimeout(stallTimer);
    const text = await r.text().catch(() => "");
    // Out of GPU memory, said plainly ("Compute error" is llama.cpp's word for it on a Mac).
    if (r.status >= 500 && /Compute error|out of memory|failed to allocate|CUDA error|insufficient memory/i.test(text)) {
      throw new Error("the model server ran out of GPU memory (it answered: " + text.slice(0, 120) + "). The model, or the models together, do not fit this computer's GPU: choose a smaller one in Models (or none for what you paste), or close other programs that use the GPU");
    }
    if (tools && r.status >= 400 && r.status < 500 && /tool/i.test(text)) {
      throw new ToolsUnsupported(text.slice(0, 300));
    }
    if (responseFormat && r.status >= 400 && r.status < 500) {
      throw new FormatUnsupported(text.slice(0, 300));
    }
    throw new Error(`model server answered ${r.status}: ${text.slice(0, 300)}`);
  }
  if (!body.stream) {
    clearTimeout(stallTimer);
    const j = await r.json();
    const m = j?.choices?.[0]?.message ?? {};
    return { content: typeof m.content === "string" ? m.content : "", toolCalls: normalizeCalls(m.tool_calls), finishReason: j?.choices?.[0]?.finish_reason ?? null, usage: usageOf(j?.usage) };
  }
  try {
    return await readStream(r, onToken, arm);
  } catch (err) {
    if (stall.signal.aborted && !signal?.aborted) {
      throw stall.signal.reason;
    }
    throw err;
  } finally {
    clearTimeout(stallTimer);
  }
}

/** The model server sent nothing for too long. */
export class ModelStalled extends Error {
  constructor() {
    super(`the model server stopped answering (nothing for ${Math.round(STALL_MS / 1000)} s). It may have run out of memory or crashed: close the session and open it again (CrowdCode™ starts the model again); if it keeps happening, choose a smaller model in Models`);
  }
}

/** How long a model server may send nothing (no reply, no streamed token) before the request ends. */
export const STALL_MS = Number(process.env.CROWDCODE_MODEL_STALL_SECONDS ?? 300) * 1000;

/** Token counts, when the server reports them: { prompt, completion } or null. */
function usageOf(u) {
  const n = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  return u && (n(u.prompt_tokens) !== null || n(u.completion_tokens) !== null) ? { prompt: n(u.prompt_tokens) ?? 0, completion: n(u.completion_tokens) ?? 0 } : null;
}

function normalizeCalls(calls) {
  if (!Array.isArray(calls)) {
    return [];
  }
  return calls
    .map((c, i) => ({
      id: typeof c?.id === "string" && c.id ? c.id : `call_${i}`,
      name: String(c?.function?.name ?? ""),
      arguments: typeof c?.function?.arguments === "string" ? c.function.arguments : JSON.stringify(c?.function?.arguments ?? {}),
    }))
    .filter((c) => c.name);
}

async function readStream(r, onToken, alive = () => {}) {
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let finishReason = null;
  let usage = null;
  const calls = [];
  const handle = (data) => {
    if (data === "[DONE]") {
      return;
    }
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    usage = usageOf(j?.usage) ?? usage;
    const ch = j?.choices?.[0];
    if (!ch) {
      return;
    }
    if (ch.finish_reason) {
      finishReason = ch.finish_reason;
    }
    const d = ch.delta ?? {};
    if (typeof d.content === "string" && d.content) {
      content += d.content;
      onToken(d.content);
    }
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      const idx = Number.isInteger(tc.index) ? tc.index : calls.length;
      calls[idx] ??= { id: "", name: "", arguments: "" };
      if (tc.id) {
        calls[idx].id = tc.id;
      }
      if (tc.function?.name) {
        calls[idx].name += tc.function.name;
      }
      if (tc.function?.arguments !== undefined) {
        calls[idx].arguments += typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
    }
  };
  for await (const chunk of r.body) {
    alive(); // output arrived: the stall timer starts again
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith("data:")) {
        handle(line.slice(5).trim());
      }
    }
  }
  if (buf.trim().startsWith("data:")) {
    handle(buf.trim().slice(5).trim());
  }
  const toolCalls = calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: c.arguments || "{}" })).filter((c) => c.name);
  return { content, toolCalls, finishReason, usage };
}

// ---------- what a model can read besides text (attachments) ----------

const VIDEO_ARCH = /Qwen2VL|Qwen2_5_VL|Qwen3VL|Qwen2_5Omni|Qwen3Omni|LlavaOnevision|LlavaNextVideo|Glm4v|InternVL|MiniCPMV|Keye|Gemma3n/i;
const AUDIO_ARCH = /Omni|Audio|Ultravox|Whisper|Phi4MM|Gemma3n|Voxtral|Granite.*Speech/i;
const IMAGE_ARCH = /VL|Vision|Llava|Pixtral|Mllama|Idefics|InternVL|MiniCPMV|Gemma3ForConditional|Gemma3n|Phi4MM|Phi3V|Omni|Molmo|Aria|Glm4v|Mistral3|Llama4/i;

/** Modalities from a Hugging Face config.json (the file vLLM serves from). */
export function modalitiesFromConfig(cfg) {
  const out = new Set();
  const arch = (cfg?.architectures ?? []).join(" ");
  const has = (k) => Boolean(cfg?.[k] || cfg?.thinker_config?.[k]);
  if (has("vision_config") || IMAGE_ARCH.test(arch)) out.add("image");
  if (has("audio_config") || AUDIO_ARCH.test(arch)) out.add("audio");
  if (out.has("image") && VIDEO_ARCH.test(arch)) out.add("video");
  return out;
}

/**
 * What a served model can read besides text: a Set of image, audio, video.
 * vLLM: the model's config.json (its `root` directory, when local); Ollama:
 * /api/show capabilities; llama-server: /props modalities. Unknown: empty.
 */
export async function modelModalities({ kind, baseUrl, model, root = null }, { fetchImpl = fetch, readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (root) {
    try {
      return modalitiesFromConfig(JSON.parse(readFile(path.join(root, "config.json"))));
    } catch {
      // not a local directory: ask the server below
    }
  }
  const origin = trimSlash(baseUrl).replace(/\/v1$/, "");
  try {
    if (kind === "ollama") {
      const r = await fetchImpl(`${origin}/api/show`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(3000) });
      const caps = (await r.json())?.capabilities ?? [];
      return new Set(caps.includes("vision") ? ["image"] : []);
    }
    if (kind !== "llama.cpp") {
      return new Set();
    }
    const r = await fetchImpl(`${origin}/props`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const m = (await r.json())?.modalities ?? {};
      return new Set([...(m.vision ? ["image"] : []), ...(m.audio ? ["audio"] : [])]);
    }
  } catch {
    // no answer: nothing known
  }
  return new Set();
}

/**
 * A local model that can read `need` (image, audio or video), to describe or
 * transcribe attachments for a text-only coding model: `mediaModel` on
 * `mediaBaseUrl` when given, otherwise the first one found on :8001 or the usual ports.
 * Ollama models are used unasked only when already loaded (`/api/ps`):
 * loading one takes GPU memory that may be someone else's; the others are
 * returned as `unloaded`, to be named with --media-model.
 * Returns { baseUrl, model, modalities } or { unloaded: [ids] } when none is usable.
 */
export async function findMediaModel(need, { mediaModel = null, mediaBaseUrl = null, fetchImpl = fetch } = {}) {
  const unloaded = [];
  const servers = mediaBaseUrl ? [{ kind: DEFAULT_SERVERS.find((s) => new URL(s.baseUrl).port === new URL(mediaBaseUrl).port)?.kind ?? "openai-compatible", baseUrl: mediaBaseUrl }] : MEDIA_SERVERS;
  for (const s of servers) {
    const info = await listModelInfo(s.baseUrl, { fetchImpl });
    if (!info) {
      continue;
    }
    const kind = info.some((m) => m.ownedBy === "vllm") ? "vllm" : info.some((m) => m.ownedBy === "llamacpp") ? "llama.cpp" : info.some((m) => m.ownedBy === "airllm") ? "airllm" : s.kind;
    const loaded = kind === "ollama" && !mediaModel ? await ollamaLoaded(s.baseUrl, fetchImpl) : null;
    for (const m of info.filter((x) => !x.parent && (!mediaModel || x.id === mediaModel))) {
      const modalities = await modelModalities({ kind, baseUrl: s.baseUrl, model: m.id, root: m.root }, { fetchImpl });
      if (!modalities.has(need)) {
        continue;
      }
      if (loaded && !loaded.has(m.id)) {
        unloaded.push(m.id);
        continue;
      }
      return { baseUrl: trimSlash(s.baseUrl), model: m.id, modalities };
    }
  }
  return { unloaded };
}

async function ollamaLoaded(baseUrl, fetchImpl) {
  try {
    const r = await fetchImpl(`${trimSlash(baseUrl).replace(/\/v1$/, "")}/api/ps`, { signal: AbortSignal.timeout(3000) });
    return new Set(((await r.json())?.models ?? []).flatMap((m) => [m?.name, m?.model]).filter(Boolean));
  } catch {
    return new Set();
  }
}
