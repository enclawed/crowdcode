#!/usr/bin/env bash
# Serve the pinned Hugging Face base model with vLLM for CrowdCode, ready for
# incremental fine-tuning: unquantized BF16 weights (the exact weights LoRA
# adapters are trained against), LoRA enabled with runtime loading
# (`crowdcode adapters load DIR`, no restart), every adapter round CrowdCode
# kept loaded again, native tool calls, loopback only.
#
#   scripts/vllm-serve.sh MODEL_DIR [extra vllm serve options...]
#
# Environment:
#   VLLM              the vllm executable (default: vllm on PATH)
#   CROWDCODE_STATE_DIR / XDG_STATE_HOME   where CrowdCode keeps adapters (as crowdcode does)
#   PORT              default 8000 (CrowdCode looks there first)
#   GPU_UTIL          fraction of GPU memory vLLM may take (default 0.90)
#   MAX_MODEL_LEN     context length (default 32768)
#   MAX_LORA_RANK     largest adapter rank accepted (default 64)
#   KV_CACHE          context cache size, e.g. 4G (--kv-cache-memory-bytes). Use it for a
#                     second server on one GPU, and under WSL, where vLLM cannot tell its own
#                     memory from other processes' and GPU_UTIL sizes the cache unpredictably
#   LORA              0: no LoRA (for a media model that only describes attachments; default 1)
#   MM_LIMIT          most images/audio/videos per request for a multimodal model
#                     (default {"image":8,"audio":4,"video":2})
#   TOOL_PARSER       vLLM's tool-call parser for the model family (default hermes: Qwen);
#                     none: no native tool calls (CrowdCode™ then uses text tool calls)
#   QUANTIZE          fp8: quantize the weights at load (about half the memory, faster on
#                     Hopper/Blackwell). The checkpoint on disk stays the unquantized base
#                     adapters are trained against; only serving changes.
set -euo pipefail

MODEL_DIR="${1:?usage: scripts/vllm-serve.sh MODEL_DIR [vllm options...]}"
shift
MODEL_DIR="$(realpath "$MODEL_DIR")"
[ -f "$MODEL_DIR/config.json" ] || { echo "vllm-serve: $MODEL_DIR has no config.json (not a Hugging Face model directory)" >&2; exit 1; }
if grep -q '"quantization_config"' "$MODEL_DIR/config.json"; then
  echo "vllm-serve: $MODEL_DIR is quantized; serve the unquantized base that adapters are trained against" >&2
  exit 1
fi

VLLM="${VLLM:-vllm}"
STATE="${CROWDCODE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/crowdcode}"
ADAPTERS="$STATE/adapters"

# Every fine-tuning round kept so far for THIS base, oldest first (rounds of another base
# model cannot load on this one).
LORA_ARGS=()
if [ -d "$ADAPTERS" ]; then
  while IFS= read -r d; do
    if grep -q "\"base_model_name_or_path\": *\"$(printf '%s' "$MODEL_DIR" | sed 's/[][\\.*^$/]/\\&/g')\"" "$d/adapter_config.json" 2>/dev/null; then
      LORA_ARGS+=("$(basename "$d")=$d")
    fi
  done < <(find "$ADAPTERS" -mindepth 1 -maxdepth 1 -type d -name 'crowdcode-lora-r*' | sort)
fi

ARGS=(
  serve "$MODEL_DIR"
  --served-model-name "$(basename "$MODEL_DIR")"
  --host 127.0.0.1 --port "${PORT:-8000}"
  --dtype bfloat16
  --max-model-len "${MAX_MODEL_LEN:-32768}"
  --gpu-memory-utilization "${GPU_UTIL:-0.90}"
)
# Native tool calls with the model family's parser (TOOL_PARSER, from `ccode models use`);
# TOOL_PARSER=none: CrowdCode™ uses text tool calls instead.
if [ "${TOOL_PARSER:-hermes}" != "none" ]; then
  ARGS+=(--enable-auto-tool-choice --tool-call-parser "${TOOL_PARSER:-hermes}")
fi
if [ -n "${KV_CACHE:-}" ]; then
  ARGS+=(--kv-cache-memory-bytes "$KV_CACHE")
fi
if [ "${LORA:-1}" != "0" ]; then
  ARGS+=(--enable-lora --max-lora-rank "${MAX_LORA_RANK:-64}" --max-loras 2)
fi
# A model that reads images, audio or video (vision_config / audio_config in its config).
if grep -qE '"(vision_config|audio_config|thinker_config)"' "$MODEL_DIR/config.json"; then
  ARGS+=(--limit-mm-per-prompt "${MM_LIMIT:-{\"image\":8,\"audio\":4,\"video\":2\}}")
fi
case "${QUANTIZE:-}" in
  "") ;;
  fp8) ARGS+=(--quantization fp8) ;;
  *) echo "vllm-serve: QUANTIZE must be fp8 or unset" >&2; exit 1 ;;
esac
if [ "${#LORA_ARGS[@]}" -gt 0 ] && [ "${LORA:-1}" != "0" ]; then
  ARGS+=(--lora-modules "${LORA_ARGS[@]}")
fi

export VLLM_ALLOW_RUNTIME_LORA_UPDATING=True
exec "$VLLM" "${ARGS[@]}" "$@"
