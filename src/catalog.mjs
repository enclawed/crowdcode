// Open models CrowdCode™ can run, and how usable each is on this computer.
//
// - A built-in list of well-known open-weights models (coding, general,
//   reasoning, media), with their Hugging Face ids: where to download them.
// - Any other model of Hugging Face, through its search (hf.mjs): the list is
//   a starting point, not a limit.
// - Each model gets a usability score (0-100) for this hardware: whether and
//   how it fits in GPU memory (BF16, FP8 or a 4-bit build), how much context is
//   left for the conversation, and its expected speed (decoding is bound by
//   memory bandwidth), plus whether CrowdCode™ can fine-tune it here.

/**
 * Architecture fields: layers, kvHeads, headDim (or mla: per-layer latent
 * width for DeepSeek-style attention), attnLayers (hybrid Mamba models such as
 * NVIDIA's Nemotron: only these layers keep a context cache), ctx (longest
 * context). params and active (mixture of experts) in billions. parser: vLLM's
 * tool-call parser (null: CrowdCode™'s text tool calls). awq: a 4-bit build's
 * repo. vllmArgs: what vLLM needs for the model. train: false where CrowdCode™'s
 * fine-tuning is not yet proven on the architecture. q4: bytes per parameter of
 * its Q4_K_M GGUF build when not the usual 0.6. gguf: false when its GGUF builds
 * lack what it is for (a media model's images and sound). reads: what it takes besides text
 * ("image", "audio", "video"), so setup can offer one model for both jobs.
 */
/** NVIDIA Nemotron 3 and 3.5 (hybrid Mamba-Transformer): what NVIDIA's model cards give vLLM. */
const NEMOTRON_VLLM = ["--trust-remote-code", "--mamba-ssm-cache-dtype", "float32", "--reasoning-parser", "nemotron_v3"];
// Their Q4_K_M builds keep the Mamba layers at higher precision: ~0.72 bytes per parameter (measured on ggml-org's and NVIDIA's).
const NEMOTRON = { parser: "qwen3_coder", vllmArgs: NEMOTRON_VLLM, train: false, headDim: 128, q4: 0.72 };

export const CATALOG = [
  // Coding
  { id: "Qwen/Qwen3-Coder-30B-A3B-Instruct", role: "coder", params: 30.5, active: 3.3, agentB: 24, layers: 48, kvHeads: 4, headDim: 128, ctx: 262144, license: "apache-2.0", parser: "qwen3_coder", note: "fast mixture-of-experts coder, long context" },
  { id: "Qwen/Qwen3-Coder-480B-A35B-Instruct", role: "coder", params: 480, active: 35, layers: 62, kvHeads: 8, headDim: 128, ctx: 262144, license: "apache-2.0", parser: "qwen3_coder", note: "the largest Qwen coder (multi-GPU servers)" },
  { id: "Qwen/Qwen2.5-Coder-32B-Instruct", role: "coder", params: 32.8, layers: 64, kvHeads: 8, headDim: 128, ctx: 32768, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen2.5-Coder-32B-Instruct-AWQ", note: "strong dense coder; CrowdCode™'s default fine-tuning base" },
  { id: "Qwen/Qwen2.5-Coder-14B-Instruct", role: "coder", params: 14.8, layers: 48, kvHeads: 8, headDim: 128, ctx: 32768, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen2.5-Coder-14B-Instruct-AWQ", note: "good coder for 24-32 GB GPUs" },
  { id: "Qwen/Qwen2.5-Coder-7B-Instruct", role: "coder", params: 7.62, layers: 28, kvHeads: 4, headDim: 128, ctx: 32768, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen2.5-Coder-7B-Instruct-AWQ", note: "coder for 12-16 GB GPUs" },
  { id: "Qwen/Qwen2.5-Coder-1.5B-Instruct", role: "coder", params: 1.54, layers: 28, kvHeads: 2, headDim: 128, ctx: 32768, license: "apache-2.0", parser: "hermes", note: "tiny: laptops and CPUs" },
  { id: "mistralai/Devstral-Small-2505", role: "coder", params: 23.6, layers: 40, kvHeads: 8, headDim: 128, ctx: 131072, license: "apache-2.0", parser: "mistral", vllmArgs: ["--tokenizer-mode", "mistral", "--config-format", "mistral", "--load-format", "mistral"], note: "agentic coding model" },
  { id: "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16", role: "coder", params: 31.6, active: 3.5, layers: 52, attnLayers: 6, kvHeads: 2, ctx: 262144, license: "openmdw-1.1", ...NEMOTRON, note: "NVIDIA's agentic coder: fast mixture-of-experts, long context" },
  { id: "deepseek-ai/DeepSeek-Coder-V2-Lite-Instruct", role: "coder", params: 15.7, active: 2.4, agentB: 5, layers: 27, mla: 576, ctx: 163840, license: "deepseek", parser: null, note: "small mixture-of-experts coder" },
  // General and reasoning
  { id: "Qwen/Qwen3-32B", role: "general", params: 32.8, layers: 64, kvHeads: 8, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen3-32B-AWQ", note: "general and reasoning" },
  { id: "Qwen/Qwen3-30B-A3B", role: "general", params: 30.5, active: 3.3, layers: 48, kvHeads: 4, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", note: "fast mixture-of-experts, general" },
  { id: "Qwen/Qwen3-14B", role: "general", params: 14.8, layers: 40, kvHeads: 8, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen3-14B-AWQ", note: "general and reasoning" },
  { id: "Qwen/Qwen3-8B", role: "general", params: 8.2, layers: 36, kvHeads: 8, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", awq: "Qwen/Qwen3-8B-AWQ", note: "general and reasoning" },
  { id: "Qwen/Qwen3-4B", role: "general", params: 4.0, layers: 36, kvHeads: 8, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", note: "small general model" },
  { id: "Qwen/Qwen3-235B-A22B", role: "general", params: 235, active: 22, layers: 94, kvHeads: 4, headDim: 128, ctx: 40960, license: "apache-2.0", parser: "hermes", note: "large mixture-of-experts (multi-GPU servers)" },
  { id: "openai/gpt-oss-20b", role: "general", params: 21, active: 3.6, layers: 24, kvHeads: 8, headDim: 64, ctx: 131072, license: "apache-2.0", parser: "openai", native: { name: "MXFP4", bytes: 0.62 }, note: "reasoning, fits 16 GB GPUs" },
  { id: "openai/gpt-oss-120b", role: "general", params: 117, active: 5.1, layers: 36, kvHeads: 8, headDim: 64, ctx: 131072, license: "apache-2.0", parser: "openai", native: { name: "MXFP4", bytes: 0.56 }, note: "reasoning, one 80 GB GPU" },
  { id: "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16", role: "general", params: 31.6, active: 3.5, layers: 52, attnLayers: 6, kvHeads: 2, ctx: 262144, license: "nvidia-open-model", ...NEMOTRON, note: "NVIDIA, reasoning and tools, fast mixture-of-experts" },
  { id: "nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16", role: "general", params: 3.97, layers: 42, attnLayers: 4, kvHeads: 8, ctx: 262144, license: "nvidia-open-model", ...NEMOTRON, note: "NVIDIA, small: laptops and 8 GB GPUs" },
  { id: "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16", role: "general", params: 123.6, active: 12.7, layers: 88, attnLayers: 8, kvHeads: 2, ctx: 262144, license: "nvidia-open-model", ...NEMOTRON, note: "NVIDIA, large reasoning and agent model (80 GB GPUs and up)" },
  { id: "nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16", role: "general", params: 560.5, active: 55, layers: 108, attnLayers: 12, kvHeads: 2, ctx: 262144, license: "openmdw-1.1", ...NEMOTRON, note: "NVIDIA's largest open model (multi-GPU servers)" },
  { id: "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B", role: "general", params: 32.8, layers: 64, kvHeads: 8, headDim: 128, ctx: 131072, license: "mit", parser: null, note: "reasoning (thinks before answering)" },
  { id: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B", role: "general", params: 14.8, layers: 48, kvHeads: 8, headDim: 128, ctx: 131072, license: "mit", parser: null, note: "reasoning" },
  { id: "meta-llama/Llama-3.3-70B-Instruct", role: "general", params: 70.6, layers: 80, kvHeads: 8, headDim: 128, ctx: 131072, license: "llama3.3", gated: true, parser: "llama3_json", note: "large general model (accept Meta's license on Hugging Face)" },
  { id: "meta-llama/Llama-3.1-8B-Instruct", role: "general", params: 8.0, layers: 32, kvHeads: 8, headDim: 128, ctx: 131072, license: "llama3.1", gated: true, parser: "llama3_json", note: "general (accept Meta's license on Hugging Face)" },
  { id: "mistralai/Mistral-Small-3.1-24B-Instruct-2503", reads: ["image"], role: "general", params: 24, layers: 40, kvHeads: 8, headDim: 128, ctx: 131072, license: "apache-2.0", parser: "mistral", vllmArgs: ["--tokenizer-mode", "mistral", "--config-format", "mistral", "--load-format", "mistral"], note: "general, reads images" },
  { id: "google/gemma-3-27b-it", reads: ["image"], role: "general", params: 27.4, layers: 62, kvHeads: 16, headDim: 128, ctx: 131072, license: "gemma", gated: true, parser: null, note: "general, reads images (accept Google's terms on Hugging Face)" },
  { id: "microsoft/phi-4", role: "general", params: 14.7, layers: 40, kvHeads: 10, headDim: 128, ctx: 16384, license: "mit", parser: null, note: "small, strong at reasoning" },
  { id: "microsoft/Phi-4-mini-instruct", role: "general", params: 3.8, layers: 32, kvHeads: 8, headDim: 128, ctx: 131072, license: "mit", parser: "phi4_mini_json", note: "tiny general model" },
  { id: "ibm-granite/granite-3.3-8b-instruct", role: "general", params: 8.2, layers: 40, kvHeads: 8, headDim: 128, ctx: 131072, license: "apache-2.0", parser: "granite", note: "general, enterprise-friendly" },
  // Media (describes pictures, audio, video for the coding model)
  // Dictation and voice notes: a small speech model on llama.cpp (Ollama takes no sound), set up next to the others (role "voice").
  { id: "mistralai/Voxtral-Mini-3B-2507", reads: ["audio"], role: "media", params: 4.1, layers: 30, kvHeads: 8, headDim: 128, ctx: 32768, license: "apache-2.0", parser: null, note: "speech to text: dictation and voice notes (llama.cpp)" },
  // Small enough for a laptop next to the coding model: hears and sees, on llama.cpp (not Ollama, which takes no sound).
  { id: "Qwen/Qwen2.5-Omni-3B", reads: ["image", "audio"], role: "media", params: 3.4, layers: 36, kvHeads: 2, headDim: 128, ctx: 32768, license: "qwen-research", parser: null, note: "hears and sees: dictation, voice notes, screenshots (llama.cpp)" },
  { id: "Qwen/Qwen2.5-Omni-7B", reads: ["image", "audio", "video"], role: "media", params: 10.7, layers: 28, kvHeads: 4, headDim: 128, ctx: 32768, license: "apache-2.0", parser: null, note: "images, audio and video" },
  { id: "nvidia/Nemotron-3-Nano-Omni-30B-A3B-Reasoning-BF16", reads: ["image", "audio", "video"], role: "media", params: 33.0, active: 3.5, layers: 52, attnLayers: 6, kvHeads: 2, ctx: 131072, license: "nvidia-open-model", ...NEMOTRON, gguf: false, note: "NVIDIA: images, audio and video (vLLM)" },
  { id: "Qwen/Qwen2.5-VL-7B-Instruct", reads: ["image", "video"], role: "media", params: 8.3, layers: 28, kvHeads: 4, headDim: 128, ctx: 32768, license: "apache-2.0", parser: null, note: "images and video" },
];

/** Ollama's names for the catalog's models (ollama.com/library); any Hugging Face GGUF also works as hf.co/ORG/REPO. */
export const OLLAMA = {
  "Qwen/Qwen3-Coder-30B-A3B-Instruct": "qwen3-coder:30b",
  "Qwen/Qwen3-Coder-480B-A35B-Instruct": "qwen3-coder:480b",
  "Qwen/Qwen2.5-Coder-32B-Instruct": "qwen2.5-coder:32b",
  "Qwen/Qwen2.5-Coder-14B-Instruct": "qwen2.5-coder:14b",
  "Qwen/Qwen2.5-Coder-7B-Instruct": "qwen2.5-coder:7b",
  "Qwen/Qwen2.5-Coder-1.5B-Instruct": "qwen2.5-coder:1.5b",
  "mistralai/Devstral-Small-2505": "devstral:24b",
  "deepseek-ai/DeepSeek-Coder-V2-Lite-Instruct": "deepseek-coder-v2:16b",
  "Qwen/Qwen3-32B": "qwen3:32b",
  "Qwen/Qwen3-30B-A3B": "qwen3:30b",
  "Qwen/Qwen3-14B": "qwen3:14b",
  "Qwen/Qwen3-8B": "qwen3:8b",
  "Qwen/Qwen3-4B": "qwen3:4b",
  "Qwen/Qwen3-235B-A22B": "qwen3:235b",
  "openai/gpt-oss-20b": "gpt-oss:20b",
  "openai/gpt-oss-120b": "gpt-oss:120b",
  "deepseek-ai/DeepSeek-R1-Distill-Qwen-32B": "deepseek-r1:32b",
  "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B": "deepseek-r1:14b",
  "meta-llama/Llama-3.3-70B-Instruct": "llama3.3:70b",
  "meta-llama/Llama-3.1-8B-Instruct": "llama3.1:8b",
  "mistralai/Mistral-Small-3.1-24B-Instruct-2503": "mistral-small3.1:24b",
  "google/gemma-3-27b-it": "gemma3:27b",
  "microsoft/phi-4": "phi4:14b",
  "microsoft/Phi-4-mini-instruct": "phi4-mini:3.8b",
  "ibm-granite/granite-3.3-8b-instruct": "granite3.3:8b",
  "Qwen/Qwen2.5-VL-7B-Instruct": "qwen2.5vl:7b",
  "nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16": "nemotron-3.5-lightning:30b",
  "nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16": "nemotron-3-nano:30b",
  "nvidia/NVIDIA-Nemotron-3-Nano-4B-BF16": "nemotron-3-nano:4b",
  "nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-BF16": "nemotron-3-super:120b",
};
for (const m of CATALOG) {
  m.ollama = OLLAMA[m.id] ?? null;
}

/** The runtimes, as people know them. */
export const ENGINE_NAMES = { vllm: "vLLM", "llama.cpp": "llama.cpp", ollama: "Ollama", airllm: "AirLLM", mlx: "MLX" };

/** Tool-call parser from a config's model_type (vLLM names), or null (text tool calls). */
export function parserFor(modelType, id = "") {
  const t = String(modelType ?? "").toLowerCase();
  if (/qwen3.*coder/i.test(id)) {
    return "qwen3_coder";
  }
  if (/^qwen2|^qwen3/.test(t)) {
    return "hermes";
  }
  if (t === "nemotron_h") {
    // Nemotron 3 and newer call tools as Qwen3-Coder does; the earlier Nemotron-H and Nano v2 need NVIDIA's plugin: text tool calls.
    return /nemotron-3|nemotron_3/i.test(id) ? "qwen3_coder" : null;
  }
  return { llama: "llama3_json", mistral: "mistral", mistral3: "mistral", gpt_oss: "openai", granite: "granite", glm4_moe: "glm45", deepseek_v3: "deepseek_v3", kimi_k2: "kimi_k2", phi3: "phi4_mini_json", internlm2: "internlm", jamba: "jamba", minimax_m2: "minimax_m2" }[t] ?? null;
}

/** What vLLM needs for a model it has no catalog entry for (from its config's model_type), or null. */
export function vllmArgsFor(modelType, id = "") {
  if (String(modelType ?? "").toLowerCase() === "nemotron_h") {
    return /nemotron-3|nemotron_3/i.test(id) ? NEMOTRON_VLLM : ["--trust-remote-code", "--mamba-ssm-cache-dtype", "float32"];
  }
  return null;
}

/** Hybrid models' layer kinds ("M" Mamba, "*" attention, "E" experts, "-" MLP), from the config, or null. */
function layerPattern(c) {
  if (typeof c.hybrid_override_pattern === "string") {
    return c.hybrid_override_pattern;
  }
  if (Array.isArray(c.layers_block_type)) {
    return c.layers_block_type.map((x) => ({ mamba: "M", attention: "*", moe: "E", mlp: "-" })[x] ?? "?").join("");
  }
  return null;
}

/** Architecture from a Hugging Face config.json (the text model's, for multimodal ones). */
export function archFromConfig(config, paramsTotal = null) {
  const c = config?.text_config ?? config?.thinker_config?.text_config ?? config?.llm_config ?? config ?? {};
  const heads = c.num_attention_heads;
  const pattern = layerPattern(c);
  const out = {
    layers: c.num_hidden_layers ?? pattern?.length ?? null,
    kvHeads: c.num_key_value_heads ?? heads ?? null,
    headDim: c.head_dim ?? (c.hidden_size && heads ? c.hidden_size / heads : null),
    ctx: c.max_position_embeddings ?? c.max_seq_len ?? null,
    modelType: c.model_type ?? config?.model_type ?? null,
  };
  if (pattern && pattern.includes("M")) {
    out.attnLayers = [...pattern].filter((x) => x === "*").length;
  }
  if (c.kv_lora_rank) {
    out.mla = c.kv_lora_rank + (c.qk_rope_head_dim ?? 64);
  }
  const experts = c.num_experts ?? c.num_local_experts ?? c.n_routed_experts ?? 0;
  const k = c.num_experts_per_tok ?? 0;
  if (paramsTotal && experts > 1 && k) {
    // Active ≈ total minus the experts not used per token.
    const inter = c.moe_intermediate_size ?? c.intermediate_size;
    // Hybrid models: experts only in their "E" layers, with two matrices each (no gate).
    const moeLayers = pattern?.includes("E") ? [...pattern].filter((x) => x === "E").length : out.layers;
    const expertParams = moeLayers * experts * (pattern?.includes("E") ? 2 : 3) * c.hidden_size * inter;
    out.active = Math.max(0.05 * paramsTotal, (paramsTotal * 1e9 - expertParams * (1 - k / experts)) / 1e9);
  }
  if (config?.quantization_config) {
    out.quantized = config.quantization_config.quant_method ?? "yes";
  }
  return out;
}

/** KV cache bytes per token (BF16). Unknown architecture: estimated from size. */
export function kvBytesPerToken(m) {
  if (m.mla && m.layers) {
    return m.layers * m.mla * 2;
  }
  if (m.layers && m.kvHeads && m.headDim) {
    return 2 * (m.attnLayers ?? m.layers) * m.kvHeads * m.headDim * 2;
  }
  return 40_000 * Math.sqrt(m.params ?? 7);
}

const clamp = (x) => Math.max(0, Math.min(1, x));

/** Decoding speed: bound by reading the active weights once per token, plus a fixed per-token overhead. */
export const tokensPerSecond = (bandwidthGBs, activeGb) => 1 / (activeGb / (0.65 * bandwidthGBs) + 0.003);

/** 0..1: speed (2 → 40+ tokens/s) and context left (4k → 32k+ tokens), weighted by how faithful the precision is. */
/**
 * How well a model does agent work (choosing tools, editing files, finishing a task), 0.25-1:
 * it grows with size, a mixture of experts counting between its active and total size (the
 * geometric mean), unless the catalog says better (agentB, from published agentic-coding
 * results). Below ~3B, models answer questions but invent tools and stop on real tasks
 * (Qwen2.5-Coder-1.5B on "make me a minesweeper": tools named clone_minesweep, then nothing).
 */
export function agentQuality(m) {
  const params = m.params ?? 0;
  const eff = m.agentB ?? (m.active && m.active < params ? Math.sqrt(params * m.active) : params);
  return eff > 0 ? 0.25 + 0.75 * clamp(Math.log(eff / 1.5) / Math.log(32 / 1.5)) : 0.25;
}

function usability(f) {
  const speed = clamp(Math.log(f.tokS / 2) / Math.log(40 / 2));
  const ctx = clamp(Math.log(f.ctx / MIN_CTX) / Math.log(32768 / MIN_CTX));
  return f.factor * (0.55 * speed + 0.45 * ctx);
}
/**
 * AirLLM (github.com/lyogavin/airllm): the model stays on disk, split per layer and
 * 4-bit compressed, and each layer is loaded onto the GPU in turn. The GPU needs room
 * for one compressed layer (all of its experts, for a mixture of experts) and the KV cache; every
 * token then reads the whole split model: from memory when it fits there (the page
 * cache, ~6 GB/s to the GPU), else from disk (~2 GB/s, a typical NVMe drive), plus a
 * fixed ~0.12 s per layer (measured: Qwen2.5-0.5B, 24 layers, ~3 s per token on an RTX PRO 6000).
 * NVIDIA only here, safetensors models only (not GGUF, AWQ or GPTQ builds).
 */
function airllmFit(m, hw, { usable, kvGb, maxCtx, factor }) {
  // AirLLM runs Transformer models layer by layer; not hybrid Mamba ones (Nemotron).
  if (hw.accelerator !== "nvidia" || m.source === "gguf" || m.quantized || m.attnLayers) {
    return null;
  }
  const params = m.params;
  const layers = m.layers ?? 80;
  const layerGb = (params * 0.56) / layers; // kept compressed on the GPU (dequantized per matrix product)
  const ctx = Math.min(maxCtx, 32768, Math.floor((usable - layerGb * 1.3 - 0.5) / kvGb));
  if (ctx < MIN_CTX) {
    return null;
  }
  const splitGb = params * 0.56;
  const rate = splitGb <= hw.ramGb * 0.6 ? 6 : 2;
  const tokS = 1 / (splitGb / rate + layers * 0.12);
  const fit = { engine: "airllm", how: "4-bit, layer by layer", bytes: m.native?.bytes ?? 2, factor, weightsGb: params * (m.native?.bytes ?? 2), splitGb, ctx, tokS, where: "gpu" };
  fit.value = usability(fit);
  return fit;
}

/** Agent work needs room: the system prompt and tools alone take ~3k tokens. */
const MIN_CTX = 4096;

/**
 * How usable model `m` is on hardware `hw`: { score 0-100, verdict, engine, how, weightsGb,
 * ctx, tokS, trainable, notes }. `engine`: the runtime it would run best with (vLLM,
 * llama.cpp or Ollama); `how`: at what precision. `engines`: the runtimes installed here
 * ({ vllm, "llama.cpp", ollama }: truthy when present); one not installed counts a little
 * less, so an installed one wins a near-tie. `only`: score for that runtime only.
 */
export function scoreModel(m, hw, { engines = null, only = null, trainHw = hw } = {}) {
  const notes = [];
  const params = m.params ?? 0;
  const active = m.active ?? params;
  if (!params) {
    return { score: null, verdict: "unknown size", how: null, weightsGb: null, ctx: null, tokS: null, trainable: false, notes: ["its size is not published"] };
  }
  const kvGb = kvBytesPerToken(m) / 1e9;
  const maxCtx = m.ctx ?? 32768;
  // GPUs: identical ones work together (tensor parallel); otherwise the largest one.
  const g = hw.gpus;
  const same = g.length > 1 && g.every((x) => x.name === g[0].name);
  const vram = same ? g.reduce((s, x) => s + x.totalGb, 0) : Math.max(0, ...g.map((x) => x.totalGb));
  const bandwidth = same ? g.reduce((s, x) => s + x.bandwidth, 0) : (g.find((x) => x.totalGb === vram)?.bandwidth ?? 0);
  const usable = vram * 0.92 - 1.2;
  const options = [];
  const installed = (e) => !engines || Boolean(engines[e]);
  const add = (engine, how, bytes, factor) => {
    if (!only || only === engine) {
      options.push({ engine, how, bytes, factor: factor * (installed(engine) ? 1 : 0.9) });
    }
  };
  // vLLM: NVIDIA GPUs, safetensors weights (the original, FP8 at load, or a 4-bit build). Fine-tuning needs it.
  if (hw.accelerator === "nvidia" && m.source !== "gguf") {
    if (m.quantized) {
      add("vllm", `${m.quantized} (as published)`, /awq|gptq|bnb|4/i.test(m.quantized) ? 0.56 : 1.05, 0.92);
    } else if (m.native) {
      add("vllm", m.native.name, m.native.bytes, 1);
    } else {
      add("vllm", "BF16", 2.0, 1);
      add("vllm", g.some((x) => x.fp8) ? "FP8" : "FP8 (slower on this GPU)", 1.0, g.some((x) => x.fp8) ? 0.97 : 0.9);
      if (m.awq) {
        add("vllm", "AWQ 4-bit", 0.56, 0.88);
      }
    }
  }
  // MLX (mlx_lm.server, Apple silicon): the safetensors folder in BF16, when asked for (--engine mlx).
  if (only === "mlx" && hw.accelerator === "apple" && m.source !== "gguf" && !m.quantized) {
    add("mlx", "BF16", 2.0, 0.97);
  }
  // llama.cpp and Ollama: GGUF builds on NVIDIA, Apple silicon (Metal) or the CPU.
  if ((!m.quantized || m.source === "gguf") && m.gguf !== false) {
    const gguf = m.native ? [[m.native.name, m.native.bytes, 0.98]] : [["Q8_0", 1.06, 0.95], ["Q4_K_M", m.q4 ?? 0.6, 0.88]];
    for (const [q, bytes, f] of gguf) {
      add("llama.cpp", q, bytes, f * 0.99);
      if (m.ollama || m.source === "gguf") {
        add("ollama", q === "Q8_0" ? null : q, bytes, f * 0.98);
      }
    }
  }
  for (let i = options.length - 1; i >= 0; i--) {
    if (options[i].how === null) {
      options.splice(i, 1); // Ollama's library names give one build (Q4_K_M, or the model's own)
    }
  }
  // Each way it fits, scored; the best wins (a faithful precision only breaks near-ties).
  let best = null;
  for (const o of g.length ? options : []) {
    if (hw.accelerator === "apple" && o.engine === "vllm") {
      continue;
    }
    const weightsGb = params * o.bytes;
    const ctx = Math.min(maxCtx, Math.floor((usable - weightsGb) / kvGb));
    if (ctx >= MIN_CTX) {
      const fit = { ...o, weightsGb, ctx, tokS: tokensPerSecond(bandwidth, active * o.bytes), where: "gpu" };
      fit.value = usability(fit);
      if (!best || fit.value > best.value + 0.01) {
        best = fit;
      }
    }
  }
  // Ollama runs only what it knows: its library's name for the model, or a GGUF-only model. A model
  // with neither (Qwen2.5-Omni: hearing needs llama.cpp's projector) goes to llama.cpp, never Ollama.
  const ollamaRuns = Boolean(m.ollama || m.source === "gguf");
  if (!best && m.gguf !== false && (!only || only === "llama.cpp" || (only === "ollama" && ollamaRuns))) {
    // Not on the GPU: the CPU with a 4-bit GGUF build (llama.cpp or Ollama), if memory allows.
    const q4 = m.q4 ?? 0.6;
    const weightsGb = params * q4;
    const ram = hw.ramGb * 0.7;
    const ctx = Math.min(maxCtx, Math.floor((ram - weightsGb) / kvGb));
    if (ctx >= MIN_CTX) {
      const engine = only ?? (ollamaRuns && installed("ollama") && !installed("llama.cpp") ? "ollama" : "llama.cpp");
      best = { engine, how: "Q4_K_M on the CPU", bytes: q4, factor: 0.5, weightsGb, ctx, tokS: tokensPerSecond(60, active * q4), where: "cpu" };
      best.value = usability(best);
      notes.push(g.length ? "too big for the GPU" : "no GPU");
    }
  }
  // AirLLM: when nothing else holds the model (or it is asked for), one layer at a time.
  if (!best || only === "airllm") {
    const air = airllmFit(m, hw, { usable, kvGb, maxCtx, factor: installed("airllm") ? 0.6 : 0.54 });
    if (air && (!only || only === "airllm")) {
      best = air;
      notes.push(`AirLLM loads one layer at a time: about ${air.tokS >= 1 ? "1" : Math.round(1 / air.tokS)} s per token here, so for unattended work (overnight, ccode bench), not for coding with it live`);
      notes.push(`disk: the download (${Math.round(air.weightsGb)} GB) plus AirLLM's per-layer split (${Math.round(air.splitGb)} GB)`);
    }
  }
  if (!best) {
    const need = params * (m.awq ? 0.56 : 1.0) + kvGb * MIN_CTX;
    return { score: 0, verdict: "won't run here", how: null, weightsGb: params, ctx: 0, tokS: 0, trainable: false, notes: [`needs about ${need.toFixed(0)} GB of GPU memory`] };
  }
  // Coding models: how fast and roomy it runs here, weighed with how well it does agent work,
  // so a tiny model that runs fast no longer beats one that can finish a task.
  const quality = m.role === "coder" || m.role === "general" ? agentQuality(m) : 1;
  // (Weighing only ever lowers a score: a slow way to run, such as AirLLM, stays scored as slow.)
  const score = Math.round(100 * Math.min(best.value, Math.sqrt(best.value * quality)));
  if (quality < 0.45) {
    notes.push("too small for agent work: it answers questions, but on real tasks it invents tools and stops; choose a 7B or larger model if this computer runs one");
  }
  const verdict = score >= 80 ? "excellent" : score >= 60 ? "good" : score >= 40 ? "usable" : score > 0 ? "poor" : "won't run here";
  // Fine-tuning here: the first of the trainer's tiers that fits (trainTier).
  const trainTier = trainTierFor(m, trainHw);
  const trainable = Boolean(trainTier);
  if (m.gated) {
    notes.push("accept its license on Hugging Face first (HF_TOKEN)");
  }
  if (m.train === false && m.role !== "media") {
    notes.push("ccode train does not fine-tune this architecture yet");
  }
  if (trainable && (m.source === "gguf" || m.quantized || m.native)) {
    notes.push(`training downloads its original weights${m.base ? ` (${m.base})` : ""}: the adapter is learned on those, then used with this build`);
  }
  if (trainTier === "cpu") {
    notes.push("it trains on the processor here: slowly, best overnight");
  } else if (trainTier === "stream") {
    notes.push("it trains here reading the model from disk one layer at a time: slower than training in memory");
  }
  if (best.ctx < Math.min(maxCtx, 32768) && best.where === "gpu") {
    notes.push(`context limited to ${Math.round(best.ctx / 1024)}k by memory`);
  }
  if (engines && !installed(best.engine)) {
    notes.push(`${ENGINE_NAMES[best.engine]} is not installed (ccode setup installs it)`);
  }
  return { score, verdict, engine: best.engine, how: best.how, weightsGb: best.weightsGb, ctx: best.ctx, tokS: best.tokS, trainable, trainTier, where: best.where, notes };
}

/**
 * How CrowdCode™ would fine-tune model `m` on hardware `hw`, or null: the first of the
 * trainer's tiers that fits (scripts/crowdcode-train.py plan_tiers measures the real thing).
 * A coding model only (media models learn nothing from coding sessions), never gated on the
 * runtime, quantization or GGUF (those train on their original weights). Training pauses
 * CrowdCode™'s servers: the whole of one GPU counts.
 *   NVIDIA: bf16 (~2 B/param), qlora (~0.56 B/param in 4 bits), stream (one layer at a time:
 *   two layers in GPU memory); AMD (ROCm): bf16 or stream; Apple silicon: mlx (QLoRA in
 *   unified memory); anywhere: cpu, as a last resort, for models up to ~8B parameters.
 */
export const TRAIN_TIER_SHORT = { bf16: "on the GPU at full precision", qlora: "on the GPU in 4 bits", stream: "from disk, one layer at a time", mlx: "with MLX", cpu: "on the processor, slowly" };

export function trainTierFor(m, hw) {
  if (!m || m.role === "media" || m.train === false || !(m.params > 0)) {
    return null;
  }
  const p = m.params; // billions; training holds every expert of a mixture of experts
  const layers = m.layers ?? Math.max(16, Math.round(p * 3));
  const room = Math.max(0, ...(hw.gpus ?? []).map((x) => x.totalGb)) * 0.95;
  // Activations and working memory at 8k tokens (measured: ~0.7 MB per token at 32B) plus the CUDA context.
  const work = 2 + 0.0007 * 8192 * Math.min(1, Math.max(0.15, p / 32));
  if (hw.accelerator === "nvidia" || hw.accelerator === "amd") {
    if (p * 2 + work <= room) {
      return "bf16";
    }
    if (hw.accelerator === "nvidia" && p * 0.56 + work + 1 <= room) {
      return "qlora";
    }
    // Two layers in GPU memory, the output head, one layer's working memory (the layers' inputs go to RAM when needed).
    if (((p * 2) / layers) * 2 + 4 <= room) {
      return "stream";
    }
  } else if (hw.accelerator === "apple") {
    if (p * 0.56 + work <= room) {
      return "mlx";
    }
  }
  return p <= 8.5 && p * 2 + 4 <= (hw.ramGb ?? 0) * 0.85 ? "cpu" : null;
}

/** "Qwen/Qwen2.5-Coder-7B-Instruct" -> "Qwen2.5-Coder-7B-Instruct" (the folder and served name). */
export const shortName = (id) => String(id).split("/").pop();

/** The catalog entry for an id, or a local folder's name. */
export const catalogEntry = (idOrName) => CATALOG.find((m) => m.id === idOrName || shortName(m.id) === idOrName) ?? null;
