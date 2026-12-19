#!/usr/bin/env python3
# Enclawed CrowdCode™ fine-tuning: LoRA adapters on the pinned base model. vLLM (or
# another runtime) runs the model everywhere else (serving, the regression gate, loading
# the result); this script is only the gradient step. DESIGN.md section 10.2.
#
# It runs in CrowdCode™'s own training environment (`ccode install trainer`: PyTorch
# for this computer, transformers, safetensors, bitsandbytes on NVIDIA), or, for the
# bf16 tier only, in vLLM's Python when that environment is missing.
#
#   crowdcode-train.py train    --base DIR --data FILE --out DIR [--prev DIR] [--tier T] ...
#   crowdcode-train.py plan     --base DIR [--tokens N]   (which tier fits, and why)
#   crowdcode-train.py tokenize --base DIR --data FILE --out FILE [--max-len N]
#   crowdcode-train.py meter    --adapter DIR
#   crowdcode-train.py compact  --adapter DIR --out DIR [--max-rank N] [--energy E]
#   crowdcode-train.py generate --base DIR --prompts FILE --out FILE   (the base model's own answers)
#   crowdcode-train.py mlx-adapter --adapter DIR --base DIR --out DIR  (a round for mlx_lm.server)
#   crowdcode-train.py gate     --base DIR --items FILE --adapter DIR [--current DIR] --out FILE
#                               (the regression gate's scores: each item's reply log-probability
#                               with no adapter, the current round and the candidate)
#
# Tiers, the first that fits this computer (free GPU memory and RAM, measured):
#   bf16   the BF16 base on the GPU (NVIDIA; AMD with ROCm), weights streamed from disk
#          straight into GPU memory;
#   qlora  the frozen base in 4-bit NF4 (bitsandbytes), BF16 LoRA factors and compute;
#   stream the frozen base layers streamed from disk one at a time: forward layer by layer
#          keeping only each layer's input, then backward layer by layer with recomputation;
#          only the LoRA factors, the output head and one or two layers on the GPU;
#   mlx    Apple silicon: MLX on unified memory (mlx-lm's model, BF16 or 4-bit layers),
#          the same LoRA, loss and adapter as the others;
#   cpu    LoRA on the CPU (FP32 where RAM allows, else BF16): small models, slowly.
# Running out of GPU memory in one tier moves on to the next. Whatever the tier, the
# adapter is the same PEFT LoRA layout, so rounds, replay, the orthogonality nudge,
# compaction and export do not depend on it.
#
# Every round's adapter holds the sum of all rounds so far (vLLM applies one
# adapter per request): the earlier rounds' factors frozen, this round's new
# low-rank factors appended next to them, nudged to use directions the earlier
# rounds did not (orthogonal subspaces), so new lessons overwrite as little as
# possible. When the adapter's rank fills up, `compact` folds it into fewer
# directions by SVD, keeping what carries the most weight.
#
# Speed: loss computed only on the model's own replies and in chunks (never the full
# vocabulary over the whole sequence), ORPO for preference pairs (no second, reference
# pass), fused AdamW on the GPU.
#
# Progress goes to stdout as one JSON object per line; messages to stderr.

import argparse
import contextlib
import gc
import json
import math
import os
import random
import re
import struct
import sys
import time

try:
    import torch
    from torch import nn
    from torch.utils.checkpoint import checkpoint
except ImportError:  # `plan` with --assume-* (tier selection alone) needs no PyTorch
    torch = nn = checkpoint = None

TIERS = ("bf16", "qlora", "stream", "mlx", "cpu")
STREAM_CHUNK = 512  # the stream tier's output head works on this many tokens at a time (small GPUs)
DENSE_MLP = ("gate_proj", "up_proj", "down_proj")


def emit(**event):
    sys.stdout.write(json.dumps(event, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def say(text):
    sys.stderr.write(f"{text}\n")
    sys.stderr.flush()


# ---------------------------------------------------------------- the data


def norm_messages(messages):
    """OpenAI-style messages as the chat template expects them (text only, tool-call arguments as objects)."""
    out = []
    for m in messages:
        m = dict(m)
        c = m.get("content")
        if isinstance(c, list):
            m["content"] = "".join(p.get("text", "") for p in c if isinstance(p, dict) and p.get("type") == "text")
        elif c is None:
            m["content"] = ""
        if m.get("tool_calls"):
            calls = []
            for tc in m["tool_calls"]:
                f = dict(tc.get("function") or tc)
                if isinstance(f.get("arguments"), str):
                    try:
                        f["arguments"] = json.loads(f["arguments"])
                    except ValueError:
                        pass
                calls.append({"type": "function", "function": {"name": f.get("name"), "arguments": f.get("arguments")}})
            m["tool_calls"] = calls
        out.append(m)
    return out


def render(tok, messages, tools):
    """(token ids, mask): mask marks the model's own reply tokens (what is learned); None if the template cannot be split."""
    msgs = norm_messages(messages)
    kw = {"tools": tools} if tools else {}
    full = tok.apply_chat_template(msgs, tokenize=False, **kw)
    spans = []
    for i, m in enumerate(msgs):
        if m["role"] != "assistant":
            continue
        pre = tok.apply_chat_template(msgs[:i], tokenize=False, add_generation_prompt=True, **kw)
        upto = tok.apply_chat_template(msgs[: i + 1], tokenize=False, **kw)
        if not full.startswith(upto):
            return None
        if not upto.startswith(pre):
            # Reasoning templates open a thought in the generation prompt ("<think>\n") that the
            # finished turn writes differently ("<think></think>answer"): the reply starts where
            # the two part, provided the turn's own header is before that.
            k = len(os.path.commonprefix([pre, upto]))
            before = tok.apply_chat_template(msgs[:i], tokenize=False, **kw) if i else ""
            if not upto.startswith(before) or k <= len(before):
                return None
            pre = upto[:k]
        spans.append((len(pre), len(upto)))
    if not spans:
        return None
    enc = tok(full, add_special_tokens=False, return_offsets_mapping=True)
    ids = enc["input_ids"]
    mask = []
    j = 0
    for s, _ in enc["offset_mapping"]:
        while j < len(spans) and s >= spans[j][1]:
            j += 1
        mask.append(1 if j < len(spans) and spans[j][0] <= s < spans[j][1] else 0)
    # Nothing after the last reply token is needed.
    last = max(i for i, x in enumerate(mask) if x)
    return ids[: last + 1], mask[: last + 1]


def load_examples(tok, file, max_len):
    """Training items: {id, kind, seqs: [(ids, mask)]} (one for sft/anchor, chosen+rejected for a pair)."""
    items, dropped = [], {"too_long": 0, "unsplittable": 0}
    with open(file, encoding="utf8") as f:
        for line in f:
            if not line.strip():
                continue
            ex = json.loads(line)
            tools = ex.get("tools")
            if ex["kind"] == "pair":
                seqs = [render(tok, ex["prompt"] + ex["chosen"], tools), render(tok, ex["prompt"] + ex["rejected"], tools)]
            else:
                seqs = [render(tok, ex["messages"], tools)]
            if any(s is None for s in seqs):
                dropped["unsplittable"] += 1
                continue
            if any(len(s[0]) > max_len for s in seqs):
                dropped["too_long"] += 1
                continue
            # weight: how much the example counts (live learning: its reward; 1 otherwise).
            items.append({"id": ex["id"], "kind": ex["kind"], "seqs": seqs, "replay": bool(ex.get("replay")), "weight": float(ex.get("weight", 1.0))})
    return items, dropped


# ---------------------------------------------------------------- LoRA


class LoraLinear(nn.Module if nn else object):
    """A frozen Linear plus the earlier rounds' frozen low-rank delta plus this round's trainable one.
    `device`: where the factors live (the base's device unless given: the stream tier's base is
    not resident); `dtype`: the compute precision (the earlier rounds' factors are kept in it)."""

    def __init__(self, base, r, scale, prev=None, device=None, dtype=None):
        super().__init__()
        self.base = base
        dev = device if device is not None else base.weight.device
        dt = dtype or torch.bfloat16
        self.A = nn.Parameter(torch.empty(r, base.in_features, device=dev, dtype=torch.float32))
        nn.init.kaiming_uniform_(self.A, a=math.sqrt(5))
        self.B = nn.Parameter(torch.zeros(base.out_features, r, device=dev, dtype=torch.float32))
        self.scale = scale
        if prev is not None:
            pa, pb = prev
            self.register_buffer("pA", pa.to(dev, dt).contiguous(), persistent=False)
            self.register_buffer("pB", pb.to(dev, dt).contiguous(), persistent=False)
            # Orthonormal basis of the input directions the earlier rounds use.
            q, _ = torch.linalg.qr(pa.to(dev, torch.float32).t())
            self.register_buffer("Q", q.contiguous(), persistent=False)
            # Start in directions the earlier rounds do not use (the penalty keeps it that way).
            if q.shape[1] < base.in_features - r:
                with torch.no_grad():
                    self.A -= (self.A @ q) @ q.t()
        else:
            self.pA = self.pB = self.Q = None

    def forward(self, x):
        y = self.base(x)
        if self.pA is not None:
            y = y + (x @ self.pA.to(x.dtype).t()) @ self.pB.to(x.dtype).t()
        return y + ((x @ self.A.to(x.dtype).t()) @ self.B.to(x.dtype).t()) * self.scale

    def overlap(self):
        """How much this round's directions overlap the earlier rounds' (0: none)."""
        if self.Q is None:
            return None
        return (self.A @ self.Q).pow(2).sum() / self.A.pow(2).sum().clamp_min(1e-12)


class GateLora(nn.Module if nn else object):
    """The gate's view of a frozen Linear: the base alone, or plus one adapter's delta (the
    current round's or the candidate's), switched for every wrapped layer at once by
    GateLora.mode, so one loaded model scores all three."""

    mode = "base"

    def __init__(self, base, deltas, device, dtype):
        super().__init__()
        self.base = base
        self.deltas = {k: (a.to(device, dtype).contiguous(), b.to(device, dtype).contiguous()) for k, (a, b) in deltas.items()}

    def forward(self, x):
        y = self.base(x)
        ab = self.deltas.get(GateLora.mode)
        if ab is not None:
            y = y + (x @ ab[0].to(x.dtype).t()) @ ab[1].to(x.dtype).t()
        return y


def reply_logps(h, ids, mask, head, chunk=2048):
    """The reply tokens' log-probabilities, forward only (the gate: no checkpointing, no gradients).
    The same tokens vLLM's prompt_logprobs scores: token t (t >= 1) where mask[t]."""
    pos = mask[1:].nonzero().squeeze(1)
    hs = h[:-1].index_select(0, pos)
    ys = ids[1:].index_select(0, pos)
    out = []
    for i in range(0, len(ys), chunk):
        logits = head(hs[i : i + chunk]).float()
        out.append(logits.gather(1, ys[i : i + chunk, None]).squeeze(1) - torch.logsumexp(logits, 1))
    return torch.cat(out) if out else torch.empty(0)


def text_config(cfg):
    return cfg.get_text_config() if hasattr(cfg, "get_text_config") else cfg


def is_moe(cfg):
    c = text_config(cfg)
    pattern = getattr(c, "hybrid_override_pattern", None)
    if isinstance(pattern, str) and pattern:
        # Nemotron-H: one letter per layer (M Mamba, * attention, - MLP, E mixture of experts); the
        # expert counts in its config are defaults even where no layer has experts.
        return "E" in pattern
    return any((getattr(c, k, 0) or 0) > 1 for k in ("num_experts", "num_local_experts", "n_routed_experts", "moe_num_experts"))


def pick_targets(model, moe):
    """Linear layers to adapt: attention projections always; the MLP's too on dense models.
    Mixture of experts: routers and experts stay frozen (the adapter stays small, the
    memory and speed of training follow the active parameters, and vLLM serves it)."""
    out = []
    kind = {n: type(m).__name__.lower() for n, m in model.named_modules()}
    for name, mod in model.named_modules():
        if not isinstance(mod, nn.Linear) or not re.search(r"\.layers\.\d+\.", name):
            continue
        parent, leaf = name.rsplit(".", 1)
        if re.search(r"\.(experts|shared_experts?|router)\b", name) or leaf in ("gate", "router", "shared_expert_gate"):
            continue
        # Hybrid models (NVIDIA Nemotron-H: every layer a "mixer" that is attention, an MLP or Mamba): by the
        # parent's kind; Mamba blocks stay frozen.
        attn = re.search(r"\.(self_attn|attention|attn)\.", name) or ("attention" in kind.get(parent, "") and leaf in ("q_proj", "k_proj", "v_proj", "o_proj"))
        mlp = (".mlp." in name and leaf in DENSE_MLP) or (kind.get(parent, "").endswith("mlp") and leaf in DENSE_MLP)
        if attn or (not moe and mlp):
            out.append(name)
    return out


def read_adapter(dir_):
    """An adapter's per-module (A, B·scaling) in float32 on the CPU, and its config."""
    from safetensors.torch import load_file

    cfg = json.load(open(os.path.join(dir_, "adapter_config.json"), encoding="utf8"))
    t = load_file(os.path.join(dir_, "adapter_model.safetensors"))
    mods = {}
    for k, v in t.items():
        m = re.match(r"^(?:base_model\.model\.)?(.+)\.lora_([AB])(?:\.default)?\.weight$", k)
        if m:
            mods.setdefault(m.group(1), {})[m.group(2)] = v.to(torch.float32)
    out = {}
    for name, ab in mods.items():
        r = ab["A"].shape[0]
        alpha = (cfg.get("alpha_pattern") or {}).get(name.rsplit(".", 1)[-1], cfg.get("lora_alpha", r))
        rr = (cfg.get("rank_pattern") or {}).get(name.rsplit(".", 1)[-1], cfg.get("r", r))
        scale = alpha / math.sqrt(rr) if cfg.get("use_rslora") else alpha / rr
        out[name] = (ab["A"], ab["B"] * scale)
    return out, cfg


def write_adapter(dir_, mods, base, extra):
    """Save per-module (A, B) (scaling folded in) as a PEFT LoRA adapter vLLM loads; one rank, zero-padded."""
    from safetensors.torch import save_file

    os.makedirs(dir_, exist_ok=True)
    rank = max(a.shape[0] for a, _ in mods.values())
    rank = max(8, -(-rank // 8) * 8)
    tensors = {}
    for name, (a, b) in sorted(mods.items()):
        pad = rank - a.shape[0]
        if pad:
            a = torch.cat([a, a.new_zeros(pad, a.shape[1])], 0)
            b = torch.cat([b, b.new_zeros(b.shape[0], pad)], 1)
        tensors[f"base_model.model.{name}.lora_A.weight"] = a.to(torch.bfloat16).contiguous().cpu()
        tensors[f"base_model.model.{name}.lora_B.weight"] = b.to(torch.bfloat16).contiguous().cpu()
    tmp = os.path.join(dir_, f"adapter_model.safetensors.{os.getpid()}.tmp")
    save_file(tensors, tmp, metadata={"format": "pt"})
    os.replace(tmp, os.path.join(dir_, "adapter_model.safetensors"))
    cfg = {
        "peft_type": "LORA",
        "task_type": "CAUSAL_LM",
        "base_model_name_or_path": base,
        "r": rank,
        "lora_alpha": rank,  # scaling 1: it is folded into B
        "lora_dropout": 0.0,
        "bias": "none",
        "use_rslora": False,
        "fan_in_fan_out": False,
        "target_modules": sorted({n.rsplit(".", 1)[-1] for n in mods}),
        "crowdcode": extra,
    }
    with open(os.path.join(dir_, "adapter_config.json"), "w", encoding="utf8") as f:
        json.dump(cfg, f, indent=2)
    return rank


def spectrum(a, b):
    """Singular values of ΔW = B·A, without forming ΔW (QR of both factors, SVD of the small core)."""
    qb, rb = torch.linalg.qr(b)
    qa, ra = torch.linalg.qr(a.t())
    u, s, vh = torch.linalg.svd(rb @ ra.t())
    return qb, u, s, vh, qa


def meter(mods, energy=0.99):
    """How much of the adapter's room its learning uses: effective rank (energy) per module."""
    eff, ranks = [], []
    for a, b in mods.values():
        s = spectrum(a, b)[2]
        e = (s**2).cumsum(0) / (s**2).sum().clamp_min(1e-30)
        eff.append(int((e < energy).sum().item()) + 1 if s.sum() > 0 else 0)
        ranks.append(a.shape[0])
    eff.sort()
    return {"rank": max(ranks), "effective_rank_median": eff[len(eff) // 2], "effective_rank_max": eff[-1], "modules": len(eff), "energy": energy}


def compact(mods, max_rank, energy):
    """Fold an adapter into at most `max_rank` directions per module, keeping `energy` of it where it can."""
    out, kept = {}, []
    need = 1
    spec = {}
    for name, (a, b) in mods.items():
        qb, u, s, vh, qa = spectrum(a, b)
        e = (s**2).cumsum(0) / (s**2).sum().clamp_min(1e-30)
        need = max(need, int((e < energy).sum().item()) + 1)
        spec[name] = (qb, u, s, vh, qa)
    k = min(max_rank, max(8, -(-need // 8) * 8))
    for name, (qb, u, s, vh, qa) in spec.items():
        kk = min(k, s.shape[0])
        out[name] = ((qa @ vh[:kk].t()).t().contiguous(), (qb @ u[:, :kk] * s[:kk]).contiguous())
        kept.append(((s[:kk] ** 2).sum() / (s**2).sum().clamp_min(1e-30)).item())
    return out, {"rank": k, "energy_kept_min": min(kept), "energy_kept_mean": sum(kept) / len(kept)}


# ---------------------------------------------------------------- the speed model


class Speed:
    """Seconds per sequence of T tokens ≈ c + a·T + b·T² (fixed per-sequence overhead, linear work,
    attention), fit on the measured steps by weighted least squares; prior from earlier runs."""

    PRIOR_WEIGHT = 6.0

    def __init__(self, prior):
        self.prior = prior  # {"a","b","c"} or None
        self.obs = []

    def add(self, tokens, secs):
        self.obs.append((tokens, secs))

    @staticmethod
    def _fit(pts, w, basis):
        n = len(basis)
        m = [[0.0] * n for _ in range(n)]
        v = [0.0] * n
        for wi, (t, y) in zip(w, pts):
            f = [g(t) for g in basis]
            for r in range(n):
                v[r] += wi * f[r] * y
                for c in range(n):
                    m[r][c] += wi * f[r] * f[c]
        # Gaussian elimination with partial pivoting.
        for col in range(n):
            piv = max(range(col, n), key=lambda r: abs(m[r][col]))
            if abs(m[piv][col]) < 1e-30:
                return None
            m[col], m[piv] = m[piv], m[col]
            v[col], v[piv] = v[piv], v[col]
            for r in range(n):
                if r != col:
                    k = m[r][col] / m[col][col]
                    for c in range(col, n):
                        m[r][c] -= k * m[col][c]
                    v[r] -= k * v[col]
        return [v[r] / m[r][r] for r in range(n)]

    def coef(self):
        pts = list(self.obs)
        w = [1.0] * len(pts)
        if self.prior:
            p = {"c": 0.0, **self.prior}
            for t in (256, 1024, 4096, 8192):
                pts.append((t, p["c"] + p["a"] * t + p["b"] * t * t))
                w.append(self.PRIOR_WEIGHT / 4)
        if not pts:
            return None
        one, lin, sq = (lambda t: 1.0), (lambda t: float(t)), (lambda t: float(t) * t)
        # The richest model whose coefficients make sense (none negative), else simpler ones.
        for basis, names in (((one, lin, sq), "cab"), ((one, lin), "ca"), ((lin, sq), "ab"), ((lin,), "a")):
            if len({t for t, _ in pts}) < len(basis):
                continue
            x = self._fit(pts, w, basis)
            if x and all(v >= 0 for v in x) and x[names.index("a")] > 0:
                out = {"a": 0.0, "b": 0.0, "c": 0.0}
                out.update(dict(zip(names, x)))
                return out
        return {"a": sum(wi * y for wi, (t, y) in zip(w, pts)) / sum(wi * t for wi, (t, y) in zip(w, pts)), "b": 0.0, "c": 0.0}

    def cost(self, tokens):
        k = self.coef()
        return None if k is None else k["c"] + k["a"] * tokens + k["b"] * tokens * tokens


def matmul_tflops(device):
    """Achievable BF16 matmul speed (a second's benchmark): the first estimate, before any step is measured."""
    if device != "cuda":
        return None
    n = 8192
    x = torch.randn(n, n, device=device, dtype=torch.bfloat16)
    for _ in range(3):
        x @ x
    torch.cuda.synchronize()
    t = time.time()
    for _ in range(10):
        x @ x
    torch.cuda.synchronize()
    return 10 * 2 * n**3 / (time.time() - t) / 1e12


# ---------------------------------------------------------------- the machine and the checkpoint


def ram_gb():
    """(total, available) system memory in GB."""
    try:
        with open("/proc/meminfo", encoding="utf8") as f:
            m = {k: int(v.split()[0]) for k, v in (line.split(":", 1) for line in f if ":" in line)}
        return m["MemTotal"] / 2**20, m.get("MemAvailable", m.get("MemFree", 0)) / 2**20
    except (OSError, KeyError, ValueError):
        pass
    try:
        total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30
    except (ValueError, OSError, AttributeError):
        total = 0.0
    if sys.platform == "darwin":
        try:
            import subprocess

            out = subprocess.run(["vm_stat"], capture_output=True, text=True, timeout=5).stdout
            page = int(re.search(r"page size of (\d+)", out).group(1))
            free = sum(int(re.search(rf"{k}:\s+(\d+)", out).group(1)) for k in ("Pages free", "Pages inactive", "Pages speculative"))
            return total, free * page / 2**30
        except (OSError, AttributeError, ValueError):
            pass
    return total, total * 0.5


def gpu_state(whole=False, limit_gb=None):
    """{"device": "cuda"|"cpu", "index", "name", "free_gb", "total_gb", "bnb"}: the GPU with the most free memory.
    `whole`: count the whole GPU as free (an estimate before CrowdCode™'s own models are paused)."""
    out = {"device": "cpu", "index": None, "name": None, "free_gb": 0.0, "total_gb": 0.0, "bnb": False, "rocm": False}
    if torch is None or not torch.cuda.is_available():
        return out
    best = None
    for i in range(torch.cuda.device_count()):
        try:
            free, total = torch.cuda.mem_get_info(i)
        except RuntimeError:
            continue
        if best is None or free > best[1]:
            best = (i, free, total)
    if best is None:
        return out
    i, free, total = best
    have = (total if whole else free) / 2**30
    if limit_gb:
        have = min(have, limit_gb)
    out.update(device="cuda", index=i, name=torch.cuda.get_device_name(i), free_gb=have, total_gb=total / 2**30, rocm=bool(getattr(torch.version, "hip", None)))
    try:
        import importlib.util

        # bitsandbytes' 4-bit kernels: NVIDIA (its ROCm support is not relied on).
        out["bnb"] = importlib.util.find_spec("bitsandbytes") is not None and not out["rocm"]
    except (ImportError, ValueError):
        out["bnb"] = False
    return out


DTYPE_BYTES = {"BF16": 2, "F16": 2, "F32": 4, "F64": 8, "I64": 8, "I32": 4, "I16": 2, "I8": 1, "U8": 1, "BOOL": 1, "F8_E4M3": 1, "F8_E5M2": 1}


def read_header(file):
    """A safetensors file's header (names, dtypes, shapes, offsets), without reading the tensors."""
    with open(file, "rb") as f:
        n = struct.unpack("<Q", f.read(8))[0]
        return json.loads(f.read(n))


def layer_of(name):
    m = re.search(r"(?:^|\.)layers\.(\d+)\.", name)
    return int(m.group(1)) if m else None


def checkpoint_info(base):
    """The base's size from its safetensors headers: {params, bytes, index {name: (file, dtype)},
    layer_params {i: params}, other_params}. Parameter counts, so the precision it is stored in does not matter."""
    index, per_layer, other, total, nbytes = {}, {}, 0, 0, 0
    for f in sorted(x for x in os.listdir(base) if x.endswith(".safetensors")):
        for k, v in read_header(os.path.join(base, f)).items():
            if k == "__metadata__":
                continue
            n = math.prod(v["shape"]) if v["shape"] else 1
            total += n
            nbytes += n * DTYPE_BYTES.get(v["dtype"], 2)
            index[k] = (f, v["dtype"])
            li = layer_of(k)
            if li is None:
                other += n
            else:
                per_layer[li] = per_layer.get(li, 0) + n
    return {"params": total, "bytes": nbytes, "index": index, "layer_params": per_layer, "other_params": other}


def plan_tiers(info, cfg, gpu, ram_avail_gb, tokens, allow=TIERS, accum=4, forced=None, mlx=None):
    """Which tier fits: [{tier, fits, need_gb, have_gb, why}] in order, and the chosen one (or None).
    Memory, in GB (bytes for parameters, measured or derived from the model's shape):
      activations: every layer's input kept for the backward pass (checkpointing) plus one
      layer's working set, plus the output head's logits in chunks of 2048 tokens (FP32);
      bf16: 2 B/param + activations + ~1.5 GB (CUDA context, allocator);
      qlora: ~0.56 B/param for the layers, the embeddings and output head in BF16, plus the
      largest layer dequantized at a time;
      stream: two layers (one computing, the next arriving), the output head, the inputs of
      every layer for an accumulation group of sequences;
      mlx: unified memory (Apple silicon; `mlx` as mlx_state() gives it): 2 B/param in BF16, else
      the layers in 4 bits (~0.56 B/param, the embeddings and head in BF16), plus activations;
      cpu: 4 B/param (FP32) or 2 (BF16) of RAM, plus activations."""
    tc = text_config(cfg)
    H = getattr(tc, "hidden_size", 4096) or 4096
    L = getattr(tc, "num_hidden_layers", 32) or 32
    V = getattr(tc, "vocab_size", 32000) or 32000
    P = info["params"]
    layers = info["layer_params"]
    big_layer = max(layers.values()) if layers else P / L
    head = V * H * (1 if getattr(tc, "tie_word_embeddings", False) else 2)
    T = max(256, tokens)
    gib = 2**30

    def act(seqs=1, chunk=2048):
        return (seqs * T * H * 2 * (L + 34) + min(chunk, T) * V * 4 * 4.5) / gib

    free = gpu["free_gb"] * 0.95
    out = []

    def add(tier, need, have, ok, why):
        out.append({"tier": tier, "fits": bool(ok and need <= have), "need_gb": round(need, 1), "have_gb": round(have, 1), "why": why})

    on_gpu = gpu["device"] == "cuda"
    add("bf16", 2 * P / gib + act() + 1.5, free, on_gpu, "the BF16 model on the GPU" if on_gpu else "no GPU PyTorch can use")
    q_need = (0.56 * (P - head) + 2 * head + 2 * big_layer / max(1, 7)) / gib + act() + 2.0
    add("qlora", q_need, free, on_gpu and gpu["bnb"], "the model in 4-bit on the GPU" if on_gpu and gpu["bnb"] else ("no bitsandbytes here (NVIDIA only; in CrowdCode™'s training environment)" if on_gpu else "no GPU PyTorch can use"))
    # Stream: the output head stays on the GPU, the embeddings on the CPU (rows looked up there); every
    # layer's input for the accumulation group stays on the GPU if it fits, else waits in RAM.
    bounds = accum * T * H * 2 * L / gib
    s_base = (2 * 2 * big_layer + 2 * V * H) / gib + act(1, STREAM_CHUNK) - T * H * 2 * L / gib + 1.5
    offload = s_base + bounds > free
    s_ok = on_gpu and (not offload or bounds <= ram_avail_gb * 0.5)
    add("stream", s_base + (0 if offload else bounds), free, s_ok, ("one layer at a time from disk" + (", the layers' inputs in RAM" if offload else "")) if s_ok else ("no GPU PyTorch can use" if not on_gpu else "the layers' inputs do not fit in RAM either"))
    out[-1]["offload"] = offload
    m = mlx if mlx is not None else mlx_state()
    m_have = m["free_gb"] * 0.9
    m_bf16 = 2 * P / gib + act() + 1.0
    m_q = (0.56 * (P - head) + 2 * head) / gib + act() + 1.0
    # MLX's CPU build (Linux) only when asked for (tests); on a Mac, Metal.
    m_ok = m["available"] and (m["metal"] or forced == "mlx")
    m_quant = m_bf16 > m_have
    if not m["available"]:
        m_why = "Apple silicon only (MLX, in CrowdCode™'s training environment on a Mac)"
    elif not m_ok:
        m_why = "MLX without Metal here (Apple silicon only; --tier mlx forces MLX's processor build)"
    else:
        m_why = "MLX on unified memory, " + ("the model in 4 bits (QLoRA)" if m_quant else "the model in BF16")
    add("mlx", m_q if m_quant else m_bf16, m_have, m_ok, m_why)
    out[-1]["quant"] = 4 if m_quant else None
    ram = ram_avail_gb * 0.85
    c_need = 4 * P / gib + act() * 2 + 1.0
    if c_need > ram:
        c_need = 2 * P / gib + act() * 2 + 1.0
    small = P <= 8.5e9 or forced == "cpu"
    add("cpu", c_need, ram, small, "on the CPU (slow)" if small else "on the CPU only for models up to ~8B parameters (larger ones take days); --tier cpu forces it")
    for x in out:
        if x["tier"] not in allow:
            x["fits"] = False
            x["why"] = "not available in this Python (CrowdCode™'s training environment has every tier: ccode install trainer)"
    if forced and forced != "auto":
        chosen = next((x for x in out if x["tier"] == forced), None)
        return out, chosen
    return out, next((x for x in out if x["fits"]), None)


def tier_reason(chosen, considered):
    """Plain words: why this tier ("the BF16 model on the GPU: needs 4 GB, 90 GB free")."""
    skipped = [x for x in considered[: considered.index(chosen)] if not x["fits"]]
    mem = {"cpu": "RAM", "mlx": "unified memory"}.get(chosen["tier"], "GPU memory")
    why = f"{chosen['why']}: needs about {chosen['need_gb']} GB, {chosen['have_gb']} GB {mem} available"
    if skipped:
        s = skipped[-1]
        why += f" ({s['tier']} does not fit: needs {s['need_gb']} GB, {s['have_gb']} GB available)" if s["need_gb"] > s["have_gb"] else f" ({s['tier']}: {s['why']})"
    return why


# ---------------------------------------------------------------- training


def seq_logps(model, ids, mask, chunk=2048):
    """Log-probabilities of the reply tokens only (chunked, never the full-vocabulary logits of the whole sequence)."""
    h = model.model(input_ids=ids[None], use_cache=False).last_hidden_state[0]
    return head_logps(h, ids, mask, model.lm_head, chunk)


def head_logps(h, ids, mask, head, chunk=2048):
    pos = mask[1:].nonzero().squeeze(1)
    hs = h[:-1].index_select(0, pos)
    ys = ids[1:].index_select(0, pos)

    def part(hh, yy):
        logits = head(hh).float()
        return logits.gather(1, yy[:, None]).squeeze(1) - torch.logsumexp(logits, 1)

    return torch.cat([checkpoint(part, hs[i : i + chunk], ys[i : i + chunk], use_reentrant=False) for i in range(0, len(ys), chunk)])


def log1mexp(x):
    x = x.clamp(max=-1e-6)
    return torch.where(x > -0.693, torch.log(-torch.expm1(x)), torch.log1p(-torch.exp(x)))


def item_loss(it, lps, orpo):
    """SFT: the replies' negative log-likelihood; a pair: ORPO (the chosen reply's NLL and the odds ratio); times the item's weight."""
    w = it.get("weight", 1.0)
    if it["kind"] == "pair":
        lc, lr_ = lps[0].mean(), lps[1].mean()
        ratio = (lc - log1mexp(lc)) - (lr_ - log1mexp(lr_))
        return (-lc - orpo * nn.functional.logsigmoid(ratio)) * w
    return -lps[0].mean() * w


def load_direct(base):
    """The model built on the GPU, its weights streamed from the safetensors files straight
    into GPU memory (no copy through RAM, which may be smaller than the model)."""
    from safetensors import safe_open
    from transformers import AutoConfig, AutoModelForCausalLM
    from transformers.initialization import no_init_weights

    cfg = AutoConfig.from_pretrained(base)
    with no_init_weights(), torch.device("cuda"):
        model = AutoModelForCausalLM.from_config(cfg, dtype=torch.bfloat16, attn_implementation="sdpa")
    named = dict(model.named_parameters())
    loaded = set()
    with torch.no_grad():
        for f in sorted(x for x in os.listdir(base) if x.endswith(".safetensors")):
            with safe_open(os.path.join(base, f), framework="pt", device="cuda") as st:
                for k in st.keys():
                    if k not in named:
                        # Renamed or fused weights (some mixture-of-experts checkpoints): transformers' loader knows them.
                        raise KeyError(f"checkpoint weight {k} has no counterpart")
                    named[k].copy_(st.get_tensor(k))
                    loaded.add(k)
    missing = [k for k in named if k not in loaded]
    if getattr(text_config(cfg), "tie_word_embeddings", False) and missing and all(k.endswith("lm_head.weight") for k in missing):
        model.get_output_embeddings().weight = model.get_input_embeddings().weight  # a tied head: not in the checkpoint
        missing = []
    if missing:
        raise KeyError(f"weights missing from the checkpoint: {missing[:3]}")
    return model


def load_bf16(base):
    from transformers import AutoModelForCausalLM

    try:
        return load_direct(base)
    except (KeyError, ImportError, ValueError, TypeError) as err:
        say(f"(direct loading does not fit this checkpoint: {err}; using transformers' loader)")
        gc.collect()
        torch.cuda.empty_cache()
    return AutoModelForCausalLM.from_pretrained(base, dtype=torch.bfloat16, attn_implementation="sdpa").to("cuda")


def load_qlora(base):
    """The base in 4-bit NF4 (bitsandbytes, double quantization), BF16 compute; the output head stays BF16."""
    from transformers import AutoModelForCausalLM, BitsAndBytesConfig

    from transformers import AutoConfig

    skip = ["lm_head"]
    if isinstance(getattr(text_config(AutoConfig.from_pretrained(base)), "hybrid_override_pattern", None), str):
        # Nemotron-H's Mamba blocks hand their projections' weights to fused kernels as they are: those stay BF16.
        skip += ["in_proj", "out_proj"]
    q = BitsAndBytesConfig(load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_compute_dtype=torch.bfloat16, bnb_4bit_use_double_quant=True, bnb_4bit_quant_storage=torch.bfloat16, llm_int8_skip_modules=skip)
    return AutoModelForCausalLM.from_pretrained(base, quantization_config=q, dtype=torch.bfloat16, device_map={"": torch.cuda.current_device()}, attn_implementation="sdpa")


def load_cpu(base, dtype):
    from transformers import AutoModelForCausalLM

    return AutoModelForCausalLM.from_pretrained(base, dtype=dtype, attn_implementation="sdpa")


def out_of_memory(err):
    return (torch is not None and isinstance(err, torch.cuda.OutOfMemoryError)) or "out of memory" in str(err).lower()


class TierFailed(Exception):
    """This tier cannot train here (out of memory, or the model does not suit it): the next one is tried."""


# ---------------------------------------------------------------- the stream tier


@contextlib.contextmanager
def empty_weights():
    """Build a model with its parameters on the meta device (no memory); buffers (rotary tables) stay real."""
    old = nn.Module.register_parameter

    def reg(self, name, param):
        old(self, name, param)
        p = self._parameters.get(name)
        if p is not None and p.device.type != "meta":
            self._parameters[name] = nn.Parameter(p.to("meta"), requires_grad=p.requires_grad)

    nn.Module.register_parameter = reg
    try:
        yield
    finally:
        nn.Module.register_parameter = old


class LayerFeed:
    """The frozen decoder layers, read from the safetensors files one at a time into pinned
    memory (a thread, ahead of the GPU), copied to the GPU on a stream of their own while the
    GPU computes the layer before. Two layer slots on the GPU: one in use, the next arriving."""

    def __init__(self, base, info, layer_names, device):
        from concurrent.futures import ThreadPoolExecutor

        self.base = base
        self.index = info["index"]
        self.names = layer_names  # {i: [(checkpoint name, path in the layer module, shape)]}
        self.device = device
        self.files = {}
        numel = {i: sum(math.prod(s) for _, _, s in v) for i, v in layer_names.items()}
        self.slot_numel = max(numel.values())
        pin = torch.cuda.is_available()
        self.host = [torch.empty(self.slot_numel, dtype=torch.bfloat16, pin_memory=pin) for _ in range(2)]
        self.gpu = [torch.empty(self.slot_numel, dtype=torch.bfloat16, device=device) for _ in range(2)]
        self.copy_stream = torch.cuda.Stream(device=device)
        self.pool = ThreadPoolExecutor(max_workers=1)
        self.read_s = 0.0
        self.read_bytes = 0
        self.slot_of = {}  # layer -> slot holding it on the GPU
        self.done_with = [None, None]  # events: the GPU finished computing with that slot
        self.copied = [None, None]  # events: the slot's copy to the GPU finished
        self.host_future = {}

    def _file(self, f):
        if f not in self.files:
            from safetensors import safe_open

            self.files[f] = safe_open(os.path.join(self.base, f), framework="pt", device="cpu")
        return self.files[f]

    def _read(self, i, slot):
        t = time.time()
        off = 0
        buf = self.host[slot]
        for key, _, shape in self.names[i]:
            n = math.prod(shape)
            x = self._file(self.index[key][0]).get_tensor(key)
            buf[off : off + n].copy_(x.reshape(-1))
            off += n
        self.read_s += time.time() - t
        self.read_bytes += off * 2
        return i

    def prefetch(self, i, slot):
        if self.slot_of.get(i) == slot:
            return  # already on the GPU in that slot
        # The host slot must not be overwritten while its last copy to the GPU runs.
        if self.copied[slot] is not None:
            self.copied[slot].synchronize()
        self.host_future[slot] = (i, self.pool.submit(self._read, i, slot))

    def params(self, i, slot):
        """Layer i's weights on the GPU (slot `slot`), as {path in the layer: tensor}."""
        if self.slot_of.get(i) != slot:
            fi, fut = self.host_future.pop(slot, (None, None))
            if fi != i:
                self.prefetch(i, slot)
                fi, fut = self.host_future.pop(slot)
            fut.result()
            with torch.cuda.stream(self.copy_stream):
                if self.done_with[slot] is not None:
                    self.copy_stream.wait_event(self.done_with[slot])
                self.gpu[slot].copy_(self.host[slot], non_blocking=True)
                ev = torch.cuda.Event()
                ev.record(self.copy_stream)
                self.copied[slot] = ev
            for k in [k for k, v in self.slot_of.items() if v == slot]:
                del self.slot_of[k]
            self.slot_of[i] = slot
        torch.cuda.current_stream().wait_event(self.copied[slot])
        out, off = {}, 0
        for _, path, shape in self.names[i]:
            n = math.prod(shape)
            out[path] = self.gpu[slot][off : off + n].view(shape)
            off += n
        return out

    def release(self, slot):
        ev = torch.cuda.Event()
        ev.record(torch.cuda.current_stream())
        self.done_with[slot] = ev

    def close(self):
        self.pool.shutdown(wait=True)
        self.files.clear()


class Streamer:
    """The stream tier: a model skeleton with no weights, the LoRA factors on the GPU, the
    decoder layers fed from disk. forward/backward over a group of sequences at a time, so a
    layer is read twice per optimizer step (once forward, once backward), not per sequence."""

    def __init__(self, base, cfg, info, device, moe, rank, scale, prev, offload=False):
        from torch.func import functional_call
        from transformers import AutoModelForCausalLM

        if isinstance(getattr(text_config(cfg), "hybrid_override_pattern", None), str):
            raise TierFailed("hybrid Mamba layers do not stream yet")
        self.functional_call = functional_call
        self.device = device
        self.offload = offload  # every layer's input kept in (pinned) RAM instead of GPU memory
        try:
            from transformers.initialization import no_init_weights
        except ImportError:
            no_init_weights = contextlib.nullcontext
        with empty_weights(), no_init_weights():
            model = AutoModelForCausalLM.from_config(cfg, dtype=torch.bfloat16, attn_implementation="sdpa")
        model.requires_grad_(False)
        self.model = model
        # The decoder stack: the ModuleList of the config's layer count.
        tc = text_config(cfg)
        stack = None
        for name, mod in model.named_modules():
            if isinstance(mod, nn.ModuleList) and name.split(".")[-1] == "layers" and len(mod) == tc.num_hidden_layers:
                stack = name
                break
        if stack is None:
            raise TierFailed("no decoder layer stack found")
        self.layers = model.get_submodule(stack)
        parent = model.get_submodule(stack.rsplit(".", 1)[0]) if "." in stack else model
        self.embed = model.get_input_embeddings()
        self.head = model.get_output_embeddings()
        self.norm = getattr(parent, "norm", None)
        self.rotary = getattr(parent, "rotary_emb", None)
        if self.norm is None or self.head is None:
            raise TierFailed("this architecture has no final norm or output head where expected")
        index = info["index"]
        names = {n: p for n, p in model.named_parameters()}
        # Every weight of the skeleton must come from the checkpoint under the same name (tied heads excepted).
        tied = self.head.weight is self.embed.weight or (getattr(tc, "tie_word_embeddings", False) and not any(k.endswith("lm_head.weight") for k in index))
        missing = [n for n in names if n not in index and not (tied and n.endswith("lm_head.weight"))]
        if missing:
            raise TierFailed(f"checkpoint names do not match the model ({missing[:2]})")
        # LoRA on the layers' targets (their frozen weights are passed in per call).
        targets = pick_targets(model, moe)
        self.loras = {}
        for name in targets:
            parent_name, leaf = name.rsplit(".", 1)
            par = model.get_submodule(parent_name)
            self.loras[name] = LoraLinear(getattr(par, leaf), rank, scale, prev.get(name), device=device, dtype=torch.bfloat16)
            setattr(par, leaf, self.loras[name])
        wrapped = set(targets)
        layer_names = {}
        for i in range(len(self.layers)):
            pre = f"{stack}.{i}."
            lst = []
            for n, p in names.items():
                if not n.startswith(pre):
                    continue
                rel = n[len(pre) :]
                mod, leaf = (rel.rsplit(".", 1) + [""])[:2] if "." in rel else ("", rel)
                path = f"{mod}.base.{leaf}" if f"{pre}{mod}" in wrapped else rel
                lst.append((n, path, tuple(p.shape)))
            layer_names[i] = lst
        # Resident: the final norm and output head on the GPU, the embeddings on the CPU.
        self._materialize(base, info, self.norm, device)
        self._materialize(base, info, self.embed, "cpu")
        if tied:
            self.head_weight = self.embed.weight.data.to(device)
        else:
            self._materialize(base, info, self.head, device)
            self.head_weight = self.head.weight
        if self.rotary is not None:
            self.rotary.to(device)
        self.feed = LayerFeed(base, info, layer_names, device)
        self.L = len(self.layers)

    def _materialize(self, base, info, module, device):
        from safetensors import safe_open

        prefix = next(n for n, m in self.model.named_modules() if m is module)
        for n, p in list(module.named_parameters()):
            key = f"{prefix}.{n}"
            f = info["index"][key][0]
            with safe_open(os.path.join(base, f), framework="pt", device="cpu") as st:
                t = st.get_tensor(key).to(torch.bfloat16)
            mod = module.get_submodule(n.rsplit(".", 1)[0]) if "." in n else module
            setattr(mod, n.rsplit(".", 1)[-1], nn.Parameter(t.to(device), requires_grad=False))

    def head_fn(self, hh):
        return hh @ self.head_weight.t()

    def _layer(self, i, params, h, pos_ids, pos_emb):
        out = self.functional_call(self.layers[i], params, (h,), {"attention_mask": None, "position_ids": pos_ids, "position_embeddings": pos_emb, "use_cache": False})
        return out[0] if isinstance(out, tuple) else out

    def group(self, seqs, loss_of):
        """Forward then backward for `seqs` [(ids, mask)] on the GPU; `loss_of(lps list)` is the
        group's loss (already divided for accumulation). Returns its value; the LoRA factors get gradients."""
        feed = self.feed
        hs, pos = [], []
        with torch.no_grad():
            for ids, _ in seqs:
                h = self.embed(ids.cpu()).to(self.device, torch.bfloat16)
                p = torch.arange(len(ids), device=self.device)[None]
                hs.append(h[None])
                pos.append((p, self.rotary(h[None], p) if self.rotary is not None else None))
        saved = [[None] * self.L for _ in seqs]
        order = list(range(self.L))
        feed.prefetch(order[0], 0)
        with torch.no_grad():
            for k, i in enumerate(order):
                slot = k % 2
                params = feed.params(i, slot)
                if k + 1 < len(order):
                    feed.prefetch(order[k + 1], 1 - slot)
                for s in range(len(seqs)):
                    if self.offload:
                        keep = torch.empty(hs[s].shape, dtype=hs[s].dtype, pin_memory=True)
                        keep.copy_(hs[s], non_blocking=True)  # ordered on this stream: no wait
                        saved[s][i] = keep
                    else:
                        saved[s][i] = hs[s]
                    hs[s] = self._layer(i, params, hs[s], *pos[s])
                feed.release(slot)
        # The loss on the last layer's output; its gradient flows back layer by layer.
        last = [h.detach().requires_grad_(True) for h in hs]
        lps = []
        for s, (ids, mask) in enumerate(seqs):
            hn = self.norm(last[s])[0]
            lps.append(head_logps(hn, ids, mask, self.head_fn, STREAM_CHUNK))
        loss = loss_of(lps)
        loss.backward()
        grads = [x.grad for x in last]
        del last, lps, hs
        # Backward: the last layer is still on the GPU (slot of the forward's last step).
        border = list(reversed(range(self.L)))
        start = (len(order) - 1) % 2
        if len(border) > 1:
            feed.prefetch(border[1], 1 - start)
        for k, i in enumerate(border):
            slot = (start + k) % 2
            params = feed.params(i, slot)
            if k + 1 < len(border) and k > 0:
                feed.prefetch(border[k + 1], 1 - slot)
            for s in range(len(seqs)):
                x = saved[s][i].to(self.device, non_blocking=True).detach().requires_grad_(True)
                y = self._layer(i, params, x, *pos[s])
                y.backward(grads[s])
                grads[s] = x.grad
                saved[s][i] = None
                del x, y
            feed.release(slot)
        return loss.detach()


    def score(self, seqs, modes):
        """Forward only (the gate): {mode: [mean reply log-probability per sequence, or None]}. Each
        layer is read once for every mode and sequence of the group (GateLora switches the adapter)."""
        feed = self.feed
        hs, pos = {md: [] for md in modes}, []
        with torch.no_grad():
            for ids, _ in seqs:
                h = self.embed(ids.cpu()).to(self.device, torch.bfloat16)[None]
                p = torch.arange(len(ids), device=self.device)[None]
                pos.append((p, self.rotary(h, p) if self.rotary is not None else None))
                for md in modes:
                    hs[md].append(h)
            feed.prefetch(0, 0)
            for i in range(self.L):
                slot = i % 2
                params = feed.params(i, slot)
                if i + 1 < self.L:
                    feed.prefetch(i + 1, 1 - slot)
                for md in modes:
                    GateLora.mode = md
                    for s_ in range(len(seqs)):
                        hs[md][s_] = self._layer(i, params, hs[md][s_], *pos[s_])
                feed.release(slot)
            out = {}
            for md in modes:
                out[md] = []
                for s_, (ids, mask) in enumerate(seqs):
                    lp = reply_logps(self.norm(hs[md][s_])[0], ids, mask, self.head_fn, STREAM_CHUNK)
                    out[md].append(lp.mean().item() if lp.numel() else None)
        return out


# ---------------------------------------------------------------- the run


# ---------------------------------------------------------------- the mlx tier (Apple silicon)
#
# MLX on unified memory: mlx-lm builds the model from the same safetensors (its own model code
# and 4-bit quantization when BF16 does not fit), and this script trains it as every other tier
# does: the same LoRA (earlier rounds frozen next to this round's factors, the orthogonality
# nudge), the same loss on the replies only, ORPO for pairs, AdamW with bias correction, the
# same schedule and JSON events, and the same PEFT adapter at the end (layer names are the
# checkpoint's: checked before training). mlx-lm's own trainer has no preference pairs and no
# frozen earlier rounds, so its model and layers are used, not its loop. `mlx-adapter` writes a
# round in mlx-lm's own layout for mlx_lm.server --adapter-path.

_MLX = None


def mlx_state():
    """{"available", "metal", "free_gb", "total_gb"}: MLX in this Python, Metal (Apple silicon),
    and the unified memory it can use: what is available now, at most Metal's recommended
    working set (macOS keeps the rest for itself)."""
    out = {"available": False, "metal": False, "free_gb": 0.0, "total_gb": 0.0}
    try:
        import importlib.util

        if importlib.util.find_spec("mlx_lm") is None:
            return out
        import mlx.core as mx
    except (ImportError, ValueError):
        return out
    out["available"] = True
    total, have = ram_gb()
    try:
        out["metal"] = bool(mx.metal.is_available())
    except (AttributeError, RuntimeError):
        out["metal"] = False
    if out["metal"]:
        try:
            info = mx.device_info()
            if info.get("memory_size"):
                total = info["memory_size"] / 2**30
            if info.get("max_recommended_working_set_size"):
                have = min(have, info["max_recommended_working_set_size"] / 2**30)
        except (AttributeError, RuntimeError):
            pass
    out.update(free_gb=have, total_gb=total)
    return out


def mlx_classes():
    """The MLX modules (built on first use: MLX is imported only where the mlx tier runs)."""
    global _MLX
    if _MLX is not None:
        return _MLX
    import mlx.core as mx
    import mlx.nn as mnn
    import numpy as np

    class MlxLora(mnn.Module):
        """LoraLinear in MLX: the frozen layer, the earlier rounds' frozen delta, this round's A (r, in) and B (out, r)."""

        def __init__(self, base, r, scale, prev=None, dtype=None):
            super().__init__()
            self.base = base
            out_d, in_d = base.weight.shape
            if isinstance(base, mnn.QuantizedLinear):
                in_d = in_d * 32 // base.bits
            bound = 1 / math.sqrt(in_d)  # PyTorch's kaiming_uniform_(a=sqrt(5)), as LoraLinear
            a = np.random.uniform(-bound, bound, (r, in_d)).astype(np.float32)
            self.scale = scale
            self.has_prev = prev is not None
            frozen = []
            if prev is not None:
                pa, pb = (np.asarray(x.float().numpy() if hasattr(x, "numpy") else x, dtype=np.float32) for x in prev)
                q, _ = np.linalg.qr(pa.T)
                if q.shape[1] < in_d - r:
                    a -= (a @ q) @ q.T
                self.pA = mx.array(pa).astype(dtype or mx.bfloat16)
                self.pB = mx.array(pb).astype(dtype or mx.bfloat16)
                self.Q = mx.array(q.astype(np.float32))
                frozen = ["pA", "pB", "Q"]
            self.A = mx.array(a)
            self.B = mx.zeros((out_d, r), dtype=mx.float32)
            if frozen:
                self.freeze(keys=frozen, recurse=False)

        def __call__(self, x):
            y = self.base(x)
            if self.has_prev:
                y = y + (x @ self.pA.astype(x.dtype).T) @ self.pB.astype(x.dtype).T
            return y + ((x @ self.A.astype(x.dtype).T) @ self.B.astype(x.dtype).T) * self.scale

        def overlap(self):
            if not self.has_prev:
                return None
            return (self.A @ self.Q).square().sum() / mx.maximum(self.A.square().sum(), 1e-12)

    class MlxGate(mnn.Module):
        """GateLora in MLX: the frozen layer alone, or plus one adapter's delta, by MlxGate.mode."""

        mode = "base"

        def __init__(self, base, deltas, dtype):
            super().__init__()
            self.base = base
            self.d = {k: (mx.array(np.asarray(a.float().numpy())).astype(dtype), mx.array(np.asarray(b.float().numpy())).astype(dtype)) for k, (a, b) in deltas.items()}
            self.freeze()

        def __call__(self, x):
            y = self.base(x)
            ab = self.d.get(MlxGate.mode)
            if ab is not None:
                y = y + (x @ ab[0].T) @ ab[1].T
            return y

    _MLX = {"mx": mx, "nn": mnn, "np": np, "Lora": MlxLora, "Gate": MlxGate}
    return _MLX


def mlx_load(base, quant):
    """The model built by mlx-lm from the safetensors in `base`, frozen: BF16 on Metal (FP32 on
    MLX's CPU build, which has no fast BF16), or its layers in 4 bits (group 64) when `quant`."""
    from pathlib import Path

    from mlx_lm.utils import load_model

    M = mlx_classes()
    mx, mnn = M["mx"], M["nn"]
    model, conf = load_model(Path(base))
    if mx.default_device().type == mx.cpu:
        model.set_dtype(mx.float32)
    if quant:
        mnn.quantize(model, group_size=64, bits=4, class_predicate=lambda p, m: isinstance(m, mnn.Linear) and re.search(r"(^|\.)layers\.\d+\.", p) is not None and m.weight.shape[-1] % 64 == 0)
    model.freeze()
    return model, conf


def mlx_targets(model, moe, info):
    """pick_targets in MLX's names (mlx-lm names layers as the checkpoint does; checked)."""
    mnn = mlx_classes()["nn"]
    out = []
    for name, mod in model.named_modules():
        if not isinstance(mod, (mnn.Linear, mnn.QuantizedLinear)) or not re.search(r"(^|\.)layers\.\d+\.", name):
            continue
        leaf = name.rsplit(".", 1)[1]
        if re.search(r"\.(experts|shared_experts?|router|switch_mlp)\b", name) or leaf in ("gate", "router", "shared_expert_gate"):
            continue
        attn = re.search(r"\.(self_attn|attention|attn)\.", name)
        mlp = ".mlp." in name and leaf in DENSE_MLP
        if attn or (not moe and mlp):
            out.append(name)
    unknown = [n for n in out if n + ".weight" not in info["index"]]
    if unknown:
        raise TierFailed(f"mlx-lm names this model's layers differently from its checkpoint ({unknown[0]}): its adapter would not fit the other runtimes")
    return sorted(out)


def mlx_head(model, conf):
    """The output head on hidden states, or None when the model's own forward pass does more (soft-capping, scaling)."""
    if any(k in conf for k in ("final_logit_softcapping", "logit_scale", "logits_scaling")):
        return None
    inner = getattr(model, "model", None)
    if inner is None:
        return None
    if hasattr(model, "lm_head"):
        return model.lm_head
    emb = getattr(inner, "embed_tokens", None)
    return emb.as_linear if emb is not None and hasattr(emb, "as_linear") else None


def mlx_reply_logps(model, head, ids, mask, chunk=2048):
    """The reply tokens' log-probabilities (token t >= 1 where mask[t]), as head_logps."""
    mx = mlx_classes()["mx"]
    pos = [t for t in range(len(ids) - 1) if mask[t + 1]]
    if not pos:
        return mx.zeros((0,))
    x = mx.array(ids)[None]
    p = mx.array(pos)
    ys = mx.array(ids)[p + 1]
    if head is None:
        logits_all = model(x)[0]
        parts = [logits_all[p[i : i + chunk]].astype(mx.float32) for i in range(0, len(pos), chunk)]
    else:
        h = model.model(x)[0]
        parts = [head(h[p[i : i + chunk]]).astype(mx.float32) for i in range(0, len(pos), chunk)]
    out = [mx.take_along_axis(lg, ys[i * chunk : i * chunk + lg.shape[0], None], axis=1)[:, 0] - mx.logsumexp(lg, axis=1) for i, lg in enumerate(parts)]
    return mx.concatenate(out)


def mlx_item_loss(it, lps, orpo):
    """item_loss in MLX."""
    M = mlx_classes()
    mx, mnn = M["mx"], M["nn"]

    def log1mexp(v):
        v = mx.minimum(v, -1e-6)
        return mx.where(v > -0.693, mx.log(-mx.expm1(v)), mx.log1p(-mx.exp(v)))

    w = it.get("weight", 1.0)
    if it["kind"] == "pair":
        lc, lr_ = lps[0].mean(), lps[1].mean()
        ratio = (lc - log1mexp(lc)) - (lr_ - log1mexp(lr_))
        return (-lc - orpo * mnn.log_sigmoid(ratio)) * w
    return -lps[0].mean() * w


def train_mlx(a, cfg, moe, items, plan, seq_tokens, total_tokens, info, t_start, entry):
    """The mlx tier's run (train_tier's counterpart): same schedule, events and adapter."""
    import mlx.optimizers as optim
    from mlx.utils import tree_flatten, tree_map, tree_unflatten

    M = mlx_classes()
    mx, mnn, np = M["mx"], M["nn"], M["np"]
    np.random.seed(a.seed)
    mx.random.seed(a.seed)
    speed_file = (re.sub(r"\.json$", "", a.speed) + "-mlx.json") if a.speed else None
    prior = None
    if speed_file and os.path.exists(speed_file):
        try:
            prior = json.load(open(speed_file, encoding="utf8"))
        except ValueError:
            prior = None
    size_gb = info["bytes"] / 1e9
    quant = bool(entry.get("quant"))
    emit(event="phase", phase="load", eta_s=round(size_gb * (prior or {}).get("load_s_per_gb", 1.0)), size_gb=round(size_gb, 1), tier="mlx")
    t_load = time.time()
    prev, prev_cfg = (read_adapter(a.prev) if a.prev else ({}, None))
    scale = a.alpha / a.rank
    try:
        model, conf = mlx_load(a.base, quant)
    except (RuntimeError, ValueError, KeyError, ImportError) as err:
        raise TierFailed(f"loading with MLX: {str(err).splitlines()[0][:200]}") from err
    dtype = mx.float32 if mx.default_device().type == mx.cpu else mx.bfloat16
    targets = mlx_targets(model, moe, info)
    if not targets:
        say("no layers to adapt were found in this model")
        emit(event="done", status="failed", reason="no target layers")
        return 1
    named = dict(model.named_modules())
    loras = {name: M["Lora"](named[name], a.rank, scale, prev.get(name), dtype) for name in targets}
    model.update_modules(tree_unflatten(list(loras.items())))
    head = mlx_head(model, conf)
    load_s_per_gb = (time.time() - t_load) / max(size_gb, 0.01)
    layers = getattr(model, "layers", None)
    if layers:
        # Every layer recomputed in the backward pass (mlx-lm's own gradient checkpointing).
        from mlx_lm.tuner.trainer import grad_checkpoint

        grad_checkpoint(layers[0])
    opt = optim.AdamW(learning_rate=a.lr, betas=[0.9, 0.99], weight_decay=0.0, bias_correction=True)
    speed = Speed(prior.get("coef") if prior else None)
    accum = a.accum
    steps_total = math.ceil(len(plan) / accum)
    warm = max(1, round(0.03 * steps_total))

    def lr_at(step):
        if step < warm:
            return a.lr * (step + 1) / warm
        p = (step - warm) / max(1, steps_total - warm)
        return a.lr * (0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(1.0, p))))

    def loss_fn(it):
        return mlx_item_loss(it, [mlx_reply_logps(model, head, ids, mask) for ids, mask in it["seqs"]], a.orpo)

    def pen_fn():
        ov = [m.overlap() for m in loras.values()]
        ov = [x for x in ov if x is not None]
        return mx.stack(ov).mean() if ov else mx.array(0.0)

    loss_grad = mnn.value_and_grad(model, loss_fn)
    pen_grad = mnn.value_and_grad(model, pen_fn)
    step_s = []

    def remaining_cost(from_i):
        per_step = sum(step_s[-20:]) / len(step_s[-20:]) if step_s else 0.0
        return sum(speed.cost(t) or 0 for i in plan[from_i:] for t in seq_tokens(i)) + math.ceil((len(plan) - from_i) / accum) * per_step

    save_est = 10.0
    deadline = a.deadline or None
    emit(event="phase", phase="train", eta_s=round(remaining_cost(0) + save_est), steps=steps_total, targets=len(targets), moe=moe, tier="mlx")
    losses, last_emit, done_tokens = [], 0.0, 0
    step, i, stopped, pen, acc = 0, 0, None, None, None
    t_train = time.time()
    trimmed = False
    try:
        mx.reset_peak_memory()
    except AttributeError:
        pass
    while i < len(plan):
        it = items[plan[i]]
        t0 = time.time()
        try:
            loss, grads = loss_grad(it)
            grads = tree_map(lambda g: g / accum, grads)
            acc = grads if acc is None else tree_map(mx.add, acc, grads)
            mx.eval(loss, acc)
        except (RuntimeError, ValueError) as err:
            if out_of_memory(err) or "memory" in str(err).lower():
                raise TierFailed(f"out of memory on an example of {sum(len(s[0]) for s in it['seqs'])} tokens") from err
            raise
        dt = time.time() - t0
        ntok = sum(len(s[0]) for s in it["seqs"])
        done_tokens += ntok
        if i > 0:
            for ids, _ in it["seqs"]:
                speed.add(len(ids), dt * len(ids) / ntok)
        losses.append(loss.item())
        i += 1
        if i % accum == 0 or i == len(plan):
            t_step = time.time()
            pen = None
            if a.ortho > 0 and any(m.has_prev for m in loras.values()):
                pen, pg = pen_grad()
                acc = tree_map(lambda g, h: g + a.ortho * h, acc, pg)
            acc, _ = optim.clip_grad_norm(acc, 1.0)
            opt.learning_rate = lr_at(step)
            opt.update(model, acc)
            mx.eval(model.trainable_parameters(), opt.state)
            acc = None
            step += 1
            step_s.append(time.time() - t_step)
        if deadline and not trimmed and len(speed.obs) >= 4:
            left = deadline - time.time() - save_est
            cum, keep = 0.0, i
            for j in range(i, len(plan)):
                cum += sum(speed.cost(t) for t in seq_tokens(plan[j])) + (sum(step_s[-20:]) / len(step_s[-20:]) if step_s else 0.0) / accum
                if cum > left:
                    break
                keep = j + 1
            if keep < len(plan):
                say(f"(the time limit fits {keep} of {len(plan)} items; training those)")
                plan = plan[:keep]
                steps_total = max(step + 1, math.ceil(len(plan) / accum))
            trimmed = True
        if deadline and time.time() + save_est > deadline:
            stopped = "time limit"
            break
        now = time.time()
        if now - last_emit > 2 or i == len(plan):
            last_emit = now
            recent = losses[-20:]
            emit(event="progress", elapsed_s=round(now - t_start), item=i, items=len(plan), step=step, steps=steps_total, tokens=done_tokens, tokens_total=total_tokens,
                 tok_s=round(done_tokens / max(1e-6, now - t_train)), loss=round(sum(recent) / len(recent), 4), eta_s=round(remaining_cost(i) + save_est),
                 overlap=round(pen.item(), 5) if pen is not None else None, tier="mlx")

    emit(event="phase", phase="save", elapsed_s=round(time.time() - t_start), eta_s=round(save_est), tier="mlx")
    mods = {}
    for name, m in loras.items():
        A = torch.from_numpy(np.array(m.A.astype(mx.float32)))
        B = torch.from_numpy(np.array(m.B.astype(mx.float32))) * m.scale
        if name in prev:
            pa, pb = prev[name]
            A = torch.cat([pa.float(), A], 0)
            B = torch.cat([pb.float(), B], 1)
        mods[name] = (A, B)
    for name, ab in prev.items():
        if name not in mods:
            mods[name] = ab
    rank = write_adapter(a.out, mods, a.base, {"round_rank": a.rank, "prev_rank": (prev_cfg or {}).get("r", 0), "moe": moe, "tier": "mlx", "mlx_bits": 4 if quant else None})
    m = meter(mods)
    if speed_file:
        rec = {"coef": speed.coef(), "load_s_per_gb": load_s_per_gb, "tier": "mlx", "gpu": "metal" if mlx_state()["metal"] else "mlx-cpu", "updated": time.time()}
        with open(speed_file + ".tmp", "w", encoding="utf8") as f:
            json.dump(rec, f)
        os.replace(speed_file + ".tmp", speed_file)
    try:
        peak = mx.get_peak_memory()
    except AttributeError:
        peak = 0
    emit(event="done", status="partial" if stopped else "ok", stopped=stopped, rank=rank, meter=m, items_trained=i, items_planned=len(plan),
         loss_first=round(sum(losses[:20]) / max(1, len(losses[:20])), 4), loss_last=round(sum(losses[-20:]) / max(1, len(losses[-20:])), 4),
         seconds=round(time.time() - t_start), tokens=done_tokens, targets=len(targets), tier="mlx", peak_gpu_gb=round(peak / 2**30, 2) if peak else None)
    return 0


def mlx_gate_scores(a, items, modes, names, deltas, entry, progress):
    """cmd_gate's scores with MLX: every item's mean reply log-probability per mode; progress(tokens) after each."""
    from mlx.utils import tree_unflatten

    M = mlx_classes()
    mx = M["mx"]
    info = checkpoint_info(a.base)
    try:
        model, conf = mlx_load(a.base, bool(entry.get("quant")))
    except (RuntimeError, ValueError, KeyError, ImportError) as err:
        raise TierFailed(f"loading with MLX: {str(err).splitlines()[0][:200]}") from err
    dtype = mx.float32 if mx.default_device().type == mx.cpu else mx.bfloat16
    named = dict(model.named_modules())
    missing = [n for n in names if n not in named or n + ".weight" not in info["index"]]
    if missing:
        raise SystemExit(f"the adapter names a layer this model does not have: {missing[0]}")
    model.update_modules(tree_unflatten([(n, M["Gate"](named[n], deltas(n), dtype)) for n in sorted(names)]))
    head = mlx_head(model, conf)
    scores = {md: [None] * len(items) for md in modes}
    for md in modes:
        M["Gate"].mode = md
        for k, it in enumerate(items):
            lp = mlx_reply_logps(model, head, it["ids"], it["mask"])
            scores[md][k] = lp.mean().item() if lp.size else None
            progress(len(it["ids"]))
    return scores


def mlx_generate(a, prompts, entry, progress):
    """cmd_generate's answers with MLX (greedy, as the others); progress(answered) after each."""
    from pathlib import Path

    from mlx_lm.generate import generate
    from mlx_lm.utils import load_tokenizer

    model, _ = mlx_load(a.base, bool(entry.get("quant")))
    tok = load_tokenizer(Path(a.base))
    answers = []
    for p in prompts:
        ids = tok.apply_chat_template(p, add_generation_prompt=True)
        answers.append(generate(model, tok, prompt=ids, max_tokens=a.max_new_tokens, verbose=False))
        progress(len(answers))
    return answers


def cmd_mlx_adapter(a):
    """A round (PEFT LoRA) in mlx-lm's adapter layout, for mlx_lm.server --adapter-path:
    adapters.safetensors (lora_a = Aᵀ, lora_b = (B·scaling)ᵀ, scale 1) and adapter_config.json.
    Every layer of the model gets the LoRA layers (their factors zero where the round has none)."""
    import mlx.core as mx

    mods, _ = read_adapter(a.adapter)
    conf = json.load(open(os.path.join(a.base, "config.json"), encoding="utf8"))
    tc = conf.get("text_config") or conf
    layers = tc.get("num_hidden_layers") or (max(layer_of(n) for n in mods) + 1)
    rank = max(A.shape[0] for A, _ in mods.values())
    keys, tensors = set(), {}
    for name, (A, B) in sorted(mods.items()):
        m = re.match(r"^(.*\blayers\.\d+)\.(.+)$", name)
        if not m:
            raise SystemExit(f"not a layer of the model: {name}")
        keys.add(m.group(2))
        pad = rank - A.shape[0]
        if pad:
            A = torch.cat([A, A.new_zeros(pad, A.shape[1])], 0)
            B = torch.cat([B, B.new_zeros(B.shape[0], pad)], 1)
        tensors[f"{name}.lora_a"] = mx.array(A.t().contiguous().numpy()).astype(mx.bfloat16)
        tensors[f"{name}.lora_b"] = mx.array(B.t().contiguous().numpy()).astype(mx.bfloat16)
    os.makedirs(a.out, exist_ok=True)
    tmp = os.path.join(a.out, f"adapters.{os.getpid()}.tmp.safetensors")
    mx.save_safetensors(tmp, tensors)
    os.replace(tmp, os.path.join(a.out, "adapters.safetensors"))
    cfg = {"fine_tune_type": "lora", "num_layers": int(layers), "lora_parameters": {"rank": int(rank), "scale": 1.0, "dropout": 0.0, "keys": sorted(keys)}, "crowdcode": {"from": os.path.abspath(a.adapter)}}
    with open(os.path.join(a.out, "adapter_config.json"), "w", encoding="utf8") as f:
        json.dump(cfg, f, indent=2)
    emit(event="done", status="ok", rank=int(rank), modules=len(mods), layers=int(layers), keys=sorted(keys))
    return 0


MIN_STEPS, MIN_EPOCHS, MAX_EPOCHS = 32, 2, 16


def auto_epochs(items, accum=4):
    """Epochs when none are given: at least 2, enough for MIN_STEPS optimizer steps, at most 16
    (finetune.mjs autoEpochs, where the measurement behind it is written down). A handful of
    lessons at 2 epochs is a few optimizer steps: nothing learned (measured)."""
    if items <= 0:
        return MIN_EPOCHS
    return max(MIN_EPOCHS, min(MAX_EPOCHS, -(-MIN_STEPS * accum // items)))


def cmd_train(a):
    from transformers import AutoConfig, AutoTokenizer

    t_start = time.time()
    torch.manual_seed(a.seed)
    random.seed(a.seed)
    prior_all = None
    cfg = AutoConfig.from_pretrained(a.base)
    moe = is_moe(cfg)
    tok = AutoTokenizer.from_pretrained(a.base)
    items, dropped = load_examples(tok, a.data, a.max_len)
    if not items:
        emit(event="done", status="nothing", dropped=dropped)
        return 0
    # The plan: every epoch all items, shuffled (new lessons and replay mixed).
    if not a.epochs:
        a.epochs = auto_epochs(len(items), a.accum)
    plan0 = []
    for _ in range(a.epochs):
        order = list(range(len(items)))
        random.shuffle(order)
        plan0 += order
    seq_tokens = lambda i: [len(s[0]) for s in items[i]["seqs"]]
    total_tokens = sum(sum(seq_tokens(i)) for i in plan0)
    longest = max(max(seq_tokens(i)) for i in range(len(items)))
    emit(event="data", items=len(items), pairs=sum(1 for x in items if x["kind"] == "pair"), sequences=sum(len(seq_tokens(i)) for i in plan0), tokens=total_tokens, dropped=dropped, moe=moe)

    info = checkpoint_info(a.base)
    allow = tuple(t for t in (a.allow.split(",") if a.allow else TIERS) if t in TIERS)
    forced = "cpu" if a.cpu else a.tier
    # The CPU asked for: the GPU is not touched (not even measured).
    gpu = gpu_state(limit_gb=a.gpu_limit_gb) if forced not in ("cpu", "mlx") else {"device": "cpu", "index": None, "name": None, "free_gb": 0.0, "total_gb": 0.0, "bnb": False, "rocm": False}
    if gpu["index"] is not None:
        torch.cuda.set_device(gpu["index"])
        if a.gpu_limit_gb:
            # A shared GPU: this run never takes more than the limit (going over is running out of memory).
            torch.cuda.set_per_process_memory_fraction(min(1.0, a.gpu_limit_gb / gpu["total_gb"]), gpu["index"])
    considered, chosen = plan_tiers(info, cfg, gpu, ram_gb()[1], longest, allow, a.accum, forced)
    if chosen is None:
        why = "; ".join(f"{x['tier']}: {x['why']}" + (f" (needs {x['need_gb']} GB, {x['have_gb']} available)" if x["need_gb"] > x["have_gb"] else "") for x in considered)
        say(f"no way to train this model here: {why}")
        emit(event="done", status="failed", reason="no tier fits this computer", tiers=considered)
        return 3
    order = [x["tier"] for x in considered]
    tier = chosen["tier"]
    reason = tier_reason(chosen, considered) if chosen["fits"] else f"asked for with --tier ({chosen['why']}; it may not fit: needs about {chosen['need_gb']} GB, {chosen['have_gb']} available)"
    fallback_from = None
    while True:
        emit(event="tier", tier=tier, reason=reason, fallback_from=fallback_from, tiers=considered, gpu=gpu["name"], params_b=round(info["params"] / 1e9, 2))
        failed = None
        try:
            entry = next((x for x in considered if x["tier"] == tier), {})
            if tier == "mlx":
                return train_mlx(a, cfg, moe, items, plan0, seq_tokens, total_tokens, info, t_start, entry)
            return train_tier(a, tier, cfg, moe, items, plan0, seq_tokens, total_tokens, info, t_start, offload=bool(entry.get("offload")))
        except TierFailed as err:
            failed = str(err)
        # The failed attempt's memory is free once its exception is gone: measure again, then the next tier that fits.
        gc.collect()
        if tier not in ("cpu", "mlx") and torch.cuda.is_available():
            torch.cuda.empty_cache()
        considered, _ = plan_tiers(info, cfg, gpu_state(limit_gb=a.gpu_limit_gb) if gpu["index"] is not None else gpu, ram_gb()[1], longest, allow, a.accum, None)
        nxt = next((x for x in considered[order.index(tier) + 1 :] if x["fits"]), None)
        say(f"the {tier} tier could not train here ({failed}){'; trying ' + nxt['tier'] if nxt else ''}")
        if nxt is None:
            emit(event="done", status="failed", reason=f"{tier}: {failed}", tier=tier)
            return 3
        fallback_from, reason, tier = tier, f"{tier} failed here ({failed}); {tier_reason(nxt, considered)}", nxt["tier"]


def train_tier(a, tier, cfg, moe, items, plan, seq_tokens, total_tokens, info, t_start, offload=False):
    """One attempt at training in `tier`. Raises TierFailed on running out of memory (the caller tries the next tier)."""
    device = "cpu" if tier == "cpu" else "cuda"
    speed_file = (re.sub(r"\.json$", "", a.speed) + f"-{tier}.json") if a.speed else None
    prior = None
    if speed_file and os.path.exists(speed_file):
        try:
            prior = json.load(open(speed_file, encoding="utf8"))
        except ValueError:
            prior = None
    size_gb = info["bytes"] / 1e9
    stream = None
    model = None
    if device == "cuda":
        torch.cuda.reset_peak_memory_stats()
    if tier == "cpu":
        total_ram, avail = ram_gb()
        dtype = torch.float32 if 4 * info["params"] / 2**30 + 2 <= avail * 0.85 else torch.bfloat16
    else:
        dtype = torch.bfloat16
    # Loading: from the earlier runs' disk speed, else a guess.
    load_est = (0.2 if tier == "stream" else 1.0) * size_gb * (prior or {}).get("load_s_per_gb", 1.0)
    emit(event="phase", phase="load", eta_s=round(load_est), size_gb=round(size_gb, 1), tier=tier)
    t_load = time.time()
    prev, prev_cfg = (read_adapter(a.prev) if a.prev else ({}, None))
    scale = a.alpha / a.rank
    try:
        if tier == "stream":
            stream = Streamer(a.base, cfg, info, torch.device("cuda", torch.cuda.current_device()), moe, a.rank, scale, prev, offload=offload)
            loras = stream.loras
            targets = list(loras)
        else:
            model = {"bf16": lambda: load_bf16(a.base), "qlora": lambda: load_qlora(a.base), "cpu": lambda: load_cpu(a.base, dtype)}[tier]()
            model.requires_grad_(False)
            model.config.use_cache = False
            targets = pick_targets(model, moe)
            loras = {}
            for name in targets:
                parent_name, leaf = name.rsplit(".", 1)
                parent = model.get_submodule(parent_name)
                loras[name] = LoraLinear(getattr(parent, leaf), a.rank, scale, prev.get(name), dtype=dtype)
                setattr(parent, leaf, loras[name])
    except (RuntimeError, ValueError, ImportError, KeyError, TypeError) as err:
        if out_of_memory(err) or isinstance(err, (ImportError, KeyError)) or tier == "stream":
            model = stream = None
            raise TierFailed("out of GPU memory while loading" if out_of_memory(err) else f"loading: {str(err).splitlines()[0][:200]}") from err
        raise
    load_s_per_gb = (time.time() - t_load) / max(size_gb, 0.01)
    if not targets:
        say("no layers to adapt were found in this model")
        emit(event="done", status="failed", reason="no target layers")
        return 1
    params = [p for m in loras.values() for p in (m.A, m.B)]
    if model is not None:
        # Every layer recomputed in the backward pass (measured: on a 32B model, keeping a layer's
        # activations instead costs ~300 KB per token and is no faster).
        if hasattr(model, "activation_checkpointing_enable"):
            model.activation_checkpointing_enable(activation_checkpointing_kwargs={"use_reentrant": False})
        else:
            model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
        model.train()
    opt = torch.optim.AdamW(params, lr=a.lr, betas=(0.9, 0.99), weight_decay=0.0, **({"fused": True} if device == "cuda" else {}))

    # The first estimate from the GPU's measured matmul speed and the model's active size.
    speed = Speed(prior.get("coef") if prior else None)
    if not speed.prior and device == "cuda":
        tf = matmul_tflops(device)
        tc = text_config(cfg)
        active = info["params"]
        if moe:
            # Attention plus top-k experts per token, roughly.
            h, layers_n = tc.hidden_size, tc.num_hidden_layers
            inter = getattr(tc, "moe_intermediate_size", None) or tc.intermediate_size
            k = getattr(tc, "num_experts_per_tok", 2) or 2
            active = layers_n * (4 * h * h + 3 * h * inter * k) + 2 * tc.vocab_size * h
        att = 4 * tc.num_hidden_layers * tc.hidden_size
        # forward + recompute + backward (no weight gradients for the frozen base) ≈ 6·N per token,
        # at ~70% of the measured matmul speed (measured: 73% on a 32B model, RTX PRO 6000);
        # 4-bit: dequantizing every weight on the way (~1.4×).
        eff = tf * 1e12 * 0.70 / (1.4 if tier == "qlora" else 1.0)
        speed.prior = {"a": 6 * active / eff, "b": 3 * att / eff}

    accum = a.accum
    steps_total = math.ceil(len(plan) / accum)
    warm = max(1, round(0.03 * steps_total))

    def lr_at(step):
        if step < warm:
            return a.lr * (step + 1) / warm
        p = (step - warm) / max(1, steps_total - warm)
        return a.lr * (0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(1.0, p))))

    step_s = []  # measured optimizer-step time (penalty, clipping, AdamW)
    # Stream: reading the layers from disk twice per step (forward, backward), until measured.
    stream_step_guess = 2 * size_gb * (prior or {}).get("read_s_per_gb", 0.5) if stream else 0.0

    def remaining_cost(from_i):
        steps_left = math.ceil((len(plan) - from_i) / accum)
        per_step = sum(step_s[-20:]) / len(step_s[-20:]) if step_s else 0.0
        extra = stream_step_guess if (stream and len(speed.obs) < 2) else 0.0
        return sum(speed.cost(t) or 0 for i in plan[from_i:] for t in seq_tokens(i)) + steps_left * (per_step + extra)

    save_est = 10.0
    deadline = a.deadline or None
    trimmed = False
    emit(event="phase", phase="train", eta_s=round(remaining_cost(0) + save_est), steps=steps_total, targets=len(targets), moe=moe, tier=tier)
    losses, last_emit, done_tokens = [], 0.0, 0
    step = 0
    i = 0
    stopped = None
    pen = None
    t_train = time.time()
    peak = 0
    while i < len(plan):
        # One item at a time (a stream: a whole accumulation group, so each layer is read once for all of it).
        n_unit = min(accum - (i % accum), len(plan) - i) if stream else 1
        unit = [items[plan[j]] for j in range(i, i + n_unit)]
        dev_seqs = [[(torch.tensor(ids, device=device), torch.tensor(mask, device=device, dtype=torch.bool)) for ids, mask in it["seqs"]] for it in unit]
        t0 = time.time()
        try:
            if stream:
                flat = [s for seqs in dev_seqs for s in seqs]
                vals = []

                def loss_of(lps):
                    total, k = 0, 0
                    for it in unit:
                        n = len(it["seqs"])
                        l = item_loss(it, lps[k : k + n], a.orpo)
                        vals.append(l.detach())
                        total = total + l / accum
                        k += n
                    return total

                stream.group(flat, loss_of)
                unit_losses = [v.item() for v in vals]
            else:
                lps = [seq_logps(model, ids, mask) for ids, mask in dev_seqs[0]]
                loss = item_loss(unit[0], lps, a.orpo)
                (loss / accum).backward()
                unit_losses = [loss.item()]
        except (torch.cuda.OutOfMemoryError, RuntimeError, TypeError, ValueError) as err:
            if stream and step == 0 and not out_of_memory(err):
                # A layer that does not run on its own (an architecture the stream tier does not know yet).
                raise TierFailed(f"this architecture does not stream: {str(err).splitlines()[0][:160]}") from err
            if not out_of_memory(err):
                raise
            n = max(sum(len(s[0]) for s in it["seqs"]) for it in unit)
            raise TierFailed(f"out of GPU memory on an example of {n} tokens") from err
        if device == "cuda":
            torch.cuda.synchronize()
            peak = max(peak, torch.cuda.max_memory_reserved())
        dt = time.time() - t0
        ntok = sum(len(s[0]) for it in unit for s in it["seqs"])
        done_tokens += ntok
        # Per-sequence timing (pairs and groups: split by length), the first unit left out (warm-up).
        if i > 0:
            for it in unit:
                for ids, _ in it["seqs"]:
                    speed.add(len(ids), dt * len(ids) / ntok)
        losses += unit_losses
        i += n_unit
        if i % accum == 0 or i == len(plan):
            t_step = time.time()
            pen = None
            if a.ortho > 0:
                ov = [m.overlap() for m in loras.values()]
                ov = [x for x in ov if x is not None]
                if ov:
                    pen = torch.stack(ov).mean()
                    (a.ortho * pen).backward()
            torch.nn.utils.clip_grad_norm_(params, 1.0, foreach=device == "cuda")
            for g in opt.param_groups:
                g["lr"] = lr_at(step)
            opt.step()
            opt.zero_grad(set_to_none=True)
            step += 1
            if device == "cuda":
                torch.cuda.synchronize()
            step_s.append(time.time() - t_step)
        # A deadline: once the speed is known, keep only what fits (the schedule follows).
        if deadline and not trimmed and len(speed.obs) >= 4:
            left = deadline - time.time() - save_est
            cum, keep = 0.0, i
            for j in range(i, len(plan)):
                cum += sum(speed.cost(t) for t in seq_tokens(plan[j])) + (sum(step_s[-20:]) / len(step_s[-20:]) if step_s else 0.0) / accum
                if cum > left:
                    break
                keep = j + 1
            if keep < len(plan):
                say(f"(the time limit fits {keep} of {len(plan)} items; training those)")
                plan = plan[:keep]
                steps_total = max(step + 1, math.ceil(len(plan) / accum))
            trimmed = True
        if deadline and time.time() + save_est > deadline:
            stopped = "time limit"
            break
        now = time.time()
        if now - last_emit > 2 or i == len(plan):
            last_emit = now
            eta = remaining_cost(i) + save_est
            recent = losses[-20:]
            emit(event="progress", elapsed_s=round(now - t_start), item=i, items=len(plan), step=step, steps=steps_total, tokens=done_tokens, tokens_total=total_tokens,
                 tok_s=round(done_tokens / max(1e-6, now - t_train)), loss=round(sum(recent) / len(recent), 4), eta_s=round(eta),
                 overlap=round(pen.item(), 5) if pen is not None else None, tier=tier)

    emit(event="phase", phase="save", elapsed_s=round(time.time() - t_start), eta_s=round(save_est), tier=tier)
    mods = {}
    for name, m in loras.items():
        A = m.A.detach().float()
        B = (m.B.detach() * m.scale).float()
        if m.pA is not None:
            A = torch.cat([m.pA.float(), A], 0)
            B = torch.cat([m.pB.float(), B], 1)
        mods[name] = (A, B)
    for name, ab in prev.items():
        if name not in mods:
            mods[name] = ab  # earlier rounds' modules outside this round's targets, kept as they were
    rank = write_adapter(a.out, mods, a.base, {"round_rank": a.rank, "prev_rank": (prev_cfg or {}).get("r", 0), "moe": moe, "tier": tier})
    m = meter({k: (v[0].to(device), v[1].to(device)) for k, v in mods.items()})
    read = None
    if stream:
        read = stream.feed.read_s / max(1e-9, stream.feed.read_bytes / 1e9)
        stream.feed.close()
    # What this run measured, for the next run's estimates (per tier).
    if speed_file:
        c = speed.coef()
        rec = {"coef": c, "load_s_per_gb": load_s_per_gb, "tier": tier, "gpu": torch.cuda.get_device_name() if device == "cuda" else "cpu", "updated": time.time()}
        if read is not None:
            rec["read_s_per_gb"] = read
        with open(speed_file + ".tmp", "w", encoding="utf8") as f:
            json.dump(rec, f)
        os.replace(speed_file + ".tmp", speed_file)
    emit(event="done", status="partial" if stopped else "ok", stopped=stopped, rank=rank, meter=m, items_trained=i, items_planned=len(plan),
         loss_first=round(sum(losses[:20]) / max(1, len(losses[:20])), 4), loss_last=round(sum(losses[-20:]) / max(1, len(losses[-20:])), 4),
         seconds=round(time.time() - t_start), tokens=done_tokens, targets=len(targets), tier=tier, peak_gpu_gb=round(peak / 2**30, 2) if peak else None)
    return 0


def cmd_plan(a):
    """Which tier `train` would use here, and why, without loading the model."""
    from_cfg = None
    try:
        from transformers import AutoConfig

        from_cfg = AutoConfig.from_pretrained(a.base)
    except ImportError:
        # No transformers (tier selection tests with --assume-*): the config's fields as they are.
        class C:
            def __init__(self, d):
                self.__dict__.update(d)

        from_cfg = C(json.load(open(os.path.join(a.base, "config.json"), encoding="utf8")))
    info = checkpoint_info(a.base)
    if a.assume_device:
        gpu = {"device": a.assume_device, "index": 0 if a.assume_device == "cuda" else None, "name": "assumed", "free_gb": a.assume_gpu_free_gb or 0.0, "total_gb": a.assume_gpu_free_gb or 0.0, "bnb": bool(a.assume_bnb), "rocm": False}
    else:
        gpu = gpu_state(whole=a.whole_gpu, limit_gb=a.gpu_limit_gb)
    ram = a.assume_ram_gb if a.assume_ram_gb is not None else ram_gb()[1]
    if a.assume_mlx_gb is not None:
        mlx = {"available": True, "metal": True, "free_gb": a.assume_mlx_gb, "total_gb": a.assume_mlx_gb}
    elif a.assume_device:
        mlx = {"available": False, "metal": False, "free_gb": 0.0, "total_gb": 0.0}
    else:
        mlx = mlx_state()
    allow = tuple(t for t in (a.allow.split(",") if a.allow else TIERS) if t in TIERS)
    considered, chosen = plan_tiers(info, from_cfg, gpu, ram, a.tokens, allow, a.accum, a.tier, mlx)
    emit(event="plan", tier=chosen["tier"] if chosen else None, reason=(tier_reason(chosen, considered) if chosen and chosen["fits"] else None), tiers=considered,
         gpu=gpu["name"], gpu_free_gb=round(gpu["free_gb"], 1), ram_gb=round(ram, 1), params_b=round(info["params"] / 1e9, 3), size_gb=round(info["bytes"] / 1e9, 2))
    return 0


def cmd_tokenize(a):
    """Gate items for vLLM: token ids and reply masks (vLLM scores them with prompt_logprobs)."""
    from transformers import AutoTokenizer

    tok = AutoTokenizer.from_pretrained(a.base)
    n = 0
    with open(a.data, encoding="utf8") as f, open(a.out, "w", encoding="utf8") as out:
        for line in f:
            if not line.strip():
                continue
            ex = json.loads(line)
            tools = ex.get("tools")
            if ex["kind"] == "pair":
                parts = [("chosen", ex["prompt"] + ex["chosen"]), ("rejected", ex["prompt"] + ex["rejected"])]
            else:
                parts = [(ex["kind"], ex["messages"])]
            rendered = [(role, render(tok, msgs, tools)) for role, msgs in parts]
            if any(r is None or len(r[0]) > a.max_len for _, r in rendered):
                continue
            for role, (ids, mask) in rendered:
                out.write(json.dumps({"id": ex["id"], "kind": ex["kind"], "role": role, "replay": bool(ex.get("replay")), "ids": ids, "mask": mask}, separators=(",", ":")) + "\n")
                n += 1
    emit(event="done", status="ok", items=n)
    return 0


def gate_plan(a, tokens, no_stream=False):
    """The tiers for a forward-only run (the gate, the base model's answers): as for training, the first that fits."""
    from transformers import AutoConfig

    cfg = AutoConfig.from_pretrained(a.base)
    info = checkpoint_info(a.base)
    allow = tuple(t for t in (a.allow.split(",") if a.allow else TIERS) if t in TIERS and not (no_stream and t == "stream"))
    forced = None if a.tier == "auto" else a.tier
    gpu = gpu_state(limit_gb=a.gpu_limit_gb) if forced not in ("cpu", "mlx") else {"device": "cpu", "index": None, "name": None, "free_gb": 0.0, "total_gb": 0.0, "bnb": False, "rocm": False}
    if gpu["index"] is not None:
        torch.cuda.set_device(gpu["index"])
        if a.gpu_limit_gb:
            torch.cuda.set_per_process_memory_fraction(min(1.0, a.gpu_limit_gb / gpu["total_gb"]), gpu["index"])
    considered, chosen = plan_tiers(info, cfg, gpu, ram_gb()[1], tokens, allow, 1, forced)
    return cfg, info, allow, considered, chosen


def gate_tiers(a, tokens, run, no_stream=False):
    """Run `run(tier, cfg, info, entry)` in the first tier that fits, moving to the next on running
    out of memory (as training does). Emits a "tier" event; returns run's result, or None (none fits)."""
    cfg, info, allow, considered, chosen = gate_plan(a, tokens, no_stream)
    if chosen is None:
        why = "; ".join(f"{x['tier']}: {x['why']}" for x in considered)
        emit(event="done", status="failed", reason=f"no tier fits this computer ({why})", tiers=considered)
        return None
    order = [x["tier"] for x in considered]
    tier, reason, fallback_from = chosen["tier"], tier_reason(chosen, considered) if chosen["fits"] else "asked for with --tier", None
    while True:
        emit(event="tier", tier=tier, reason=reason, fallback_from=fallback_from)
        try:
            entry = next((x for x in considered if x["tier"] == tier), {})
            return run(tier, cfg, info, entry)
        except TierFailed as err:
            failed = str(err)
        gc.collect()
        if tier != "cpu" and torch.cuda.is_available():
            torch.cuda.empty_cache()
        considered, _ = plan_tiers(info, cfg, gpu_state(limit_gb=a.gpu_limit_gb), ram_gb()[1], tokens, allow, 1, None)
        nxt = next((x for x in considered[order.index(tier) + 1 :] if x["fits"]), None)
        say(f"the {tier} tier could not run here ({failed}){'; trying ' + nxt['tier'] if nxt else ''}")
        if nxt is None:
            emit(event="done", status="failed", reason=f"{tier}: {failed}", tier=tier)
            return None
        fallback_from, reason, tier = tier, f"{tier} failed here ({failed}); {tier_reason(nxt, considered)}", nxt["tier"]


def load_tier(base, tier):
    """The whole model for a forward-only run in `tier` (bf16, qlora or cpu), frozen, in eval mode."""
    try:
        if tier == "cpu":
            total_ram, avail = ram_gb()
            info = checkpoint_info(base)
            model = load_cpu(base, torch.float32 if 4 * info["params"] / 2**30 + 2 <= avail * 0.85 else torch.bfloat16)
        else:
            model = {"bf16": load_bf16, "qlora": load_qlora}[tier](base)
    except (RuntimeError, ValueError, ImportError, KeyError, TypeError) as err:
        if out_of_memory(err) or isinstance(err, (ImportError, KeyError)):
            raise TierFailed("out of GPU memory while loading" if out_of_memory(err) else f"loading: {str(err).splitlines()[0][:200]}") from err
        raise
    model.requires_grad_(False)
    model.eval()
    return model


def cmd_generate(a):
    """The base model's own answers to the general-coding questions (greedy): what the gate's
    general-coding probe measures drift against. The whole model in bf16, qlora or cpu."""
    from transformers import AutoTokenizer

    prompts = json.load(open(a.prompts, encoding="utf8"))
    tok = AutoTokenizer.from_pretrained(a.base)

    def run(tier, cfg, info, entry):
        if tier == "stream":
            raise TierFailed("answering one token at a time from disk is too slow")
        if tier == "mlx":
            t0 = time.time()
            answers = mlx_generate(a, prompts, entry, lambda n: emit(event="progress", done=n, total=len(prompts), elapsed_s=round(time.time() - t0, 1), tier=tier))
            with open(a.out + ".tmp", "w", encoding="utf8") as f:
                json.dump(answers, f)
            os.replace(a.out + ".tmp", a.out)
            emit(event="done", status="ok", answers=len(answers), seconds=round(time.time() - t0, 1), tier=tier)
            return 0
        model = load_tier(a.base, tier)
        device = "cpu" if tier == "cpu" else "cuda"
        answers = []
        t0 = time.time()
        # A few at a time (padded on the left): the GPU answers them together.
        tok.padding_side = "left"
        pad = tok.pad_token_id if tok.pad_token_id is not None else tok.eos_token_id
        if tok.pad_token_id is None:
            tok.pad_token = tok.eos_token
        for k in range(0, len(prompts), a.batch):
            group = prompts[k : k + a.batch]
            enc = tok.apply_chat_template(group, add_generation_prompt=True, return_tensors="pt", return_dict=True, padding=True)
            ids = enc["input_ids"].to(device)
            try:
                with torch.no_grad():
                    o = model.generate(ids, attention_mask=enc["attention_mask"].to(device), max_new_tokens=a.max_new_tokens, do_sample=False, temperature=None, top_p=None, top_k=None, pad_token_id=pad)
            except (torch.cuda.OutOfMemoryError, RuntimeError) as err:
                if out_of_memory(err):
                    raise TierFailed("out of GPU memory while answering") from err
                raise
            answers += [tok.decode(row[ids.shape[1] :], skip_special_tokens=True) for row in o]
            emit(event="progress", done=len(answers), total=len(prompts), elapsed_s=round(time.time() - t0, 1), tier=tier)
        with open(a.out + ".tmp", "w", encoding="utf8") as f:
            json.dump(answers, f)
        os.replace(a.out + ".tmp", a.out)
        emit(event="done", status="ok", answers=len(answers), seconds=round(time.time() - t0, 1), tier=tier)
        return 0

    r = gate_tiers(a, 2048, run, no_stream=True)
    return 3 if r is None else r


def cmd_gate(a):
    """The regression gate, scored here (not by vLLM): every gate item's reply tokens' mean
    log-probability with no adapter (base), with the current round (current) and with the
    candidate (cand), by this script's own forward pass in the first tier that fits. The
    decision (thresholds) is finetune.mjs gateDecision, the same as for vLLM's scores."""
    items = [json.loads(l) for l in open(a.items, encoding="utf8") if l.strip()]
    cand, _ = read_adapter(a.adapter)
    cur = read_adapter(a.current)[0] if a.current else None
    modes = ["base"] + (["current"] if cur is not None else []) + ["cand"]
    names = set(cand) | set(cur or {})
    longest = max([len(it["ids"]) for it in items] or [256])
    total = sum(len(it["ids"]) for it in items) * len(modes)

    def deltas(name):
        d = {"cand": cand[name]} if name in cand else {}
        if cur is not None and name in cur:
            d["current"] = cur[name]
        return d

    def run(tier, cfg, info, entry):
        moe = is_moe(cfg)
        t0 = time.time()
        scores = {md: [None] * len(items) for md in modes}
        done = 0
        last = 0.0
        if tier == "mlx":

            def tick(n):
                nonlocal done, last
                done += n
                if time.time() - last > 2:
                    last = time.time()
                    emit(event="progress", tokens=done, tokens_total=total, elapsed_s=round(time.time() - t0, 1), tier=tier)

            scores = mlx_gate_scores(a, items, modes, names, deltas, entry, tick)
        elif tier == "stream":
            try:
                st = Streamer(a.base, cfg, info, torch.device("cuda", torch.cuda.current_device()), moe, 8, 1.0, {})
            except (RuntimeError, ValueError, KeyError, TypeError) as err:
                raise TierFailed(f"loading: {str(err).splitlines()[0][:200]}") from err
            if names - set(st.loras):
                raise TierFailed("the adapter changes layers the stream tier does not wrap")
            for name, lora in st.loras.items():
                parent_name, leaf = name.rsplit(".", 1)
                setattr(st.model.get_submodule(parent_name), leaf, GateLora(lora.base, deltas(name), st.device, torch.bfloat16))
            group, budget = [], 0
            order = sorted(range(len(items)), key=lambda k: len(items[k]["ids"]))

            def flush(group):
                nonlocal done, last
                seqs = [(torch.tensor(items[k]["ids"], device=st.device), torch.tensor(items[k]["mask"], device=st.device, dtype=torch.bool)) for k in group]
                try:
                    got = st.score(seqs, modes)
                except (torch.cuda.OutOfMemoryError, RuntimeError) as err:
                    if out_of_memory(err):
                        raise TierFailed("out of GPU memory while scoring") from err
                    raise
                for md in modes:
                    for j, k in enumerate(group):
                        scores[md][k] = got[md][j]
                done += sum(len(items[k]["ids"]) for k in group) * len(modes)
                emit(event="progress", tokens=done, tokens_total=total, elapsed_s=round(time.time() - t0, 1), tier=tier)

            for k in order:
                group.append(k)
                budget += len(items[k]["ids"])
                if budget >= 16384 or len(group) >= 16:
                    flush(group)
                    group, budget = [], 0
            if group:
                flush(group)
            st.feed.close()
        else:
            model = load_tier(a.base, tier)
            device = "cpu" if tier == "cpu" else "cuda"
            dtype = next(model.parameters()).dtype if tier == "cpu" else torch.bfloat16
            for name in sorted(names):
                parent_name, leaf = name.rsplit(".", 1)
                try:
                    parent = model.get_submodule(parent_name)
                    lin = getattr(parent, leaf)
                except AttributeError as err:
                    raise SystemExit(f"the adapter names a layer this model does not have: {name}") from err
                setattr(parent, leaf, GateLora(lin, deltas(name), device, dtype))
            for md in modes:
                GateLora.mode = md
                for k, it in enumerate(items):
                    ids = torch.tensor(it["ids"], device=device)
                    mask = torch.tensor(it["mask"], device=device, dtype=torch.bool)
                    try:
                        with torch.no_grad():
                            h = model.model(input_ids=ids[None], use_cache=False).last_hidden_state[0]
                            lp = reply_logps(h, ids, mask, model.lm_head)
                    except (torch.cuda.OutOfMemoryError, RuntimeError) as err:
                        if out_of_memory(err):
                            raise TierFailed(f"out of GPU memory on a sequence of {len(it['ids'])} tokens") from err
                        raise
                    scores[md][k] = lp.mean().item() if lp.numel() else None
                    done += len(it["ids"])
                    if time.time() - last > 2:
                        last = time.time()
                        emit(event="progress", tokens=done, tokens_total=total, elapsed_s=round(time.time() - t0, 1), tier=tier)
        out = {"base": scores["base"], "current": scores.get("current"), "cand": scores["cand"], "tier": tier, "seconds": round(time.time() - t0, 1), "tokens": total}
        with open(a.out + ".tmp", "w", encoding="utf8") as f:
            json.dump(out, f)
        os.replace(a.out + ".tmp", a.out)
        emit(event="done", status="ok", items=len(items), tier=tier, seconds=out["seconds"], tok_s=round(total / max(1e-6, time.time() - t0)))
        return 0

    r = gate_tiers(a, longest, run)
    return 3 if r is None else r


def cmd_meter(a):
    mods, cfg = read_adapter(a.adapter)
    emit(event="meter", **meter(mods, a.energy), max_rank=a.max_rank)
    return 0


def cmd_compact(a):
    mods, cfg = read_adapter(a.adapter)
    before = meter(mods, a.energy)
    out, info = compact(mods, a.max_rank, a.energy)
    extra = dict(cfg.get("crowdcode") or {})
    extra.update({"compacted_from_rank": before["rank"], **info})
    rank = write_adapter(a.out, out, cfg.get("base_model_name_or_path"), extra)
    emit(event="done", status="ok", before=before, after=meter(out, a.energy), **{**info, "rank": rank})
    return 0


def main():
    p = argparse.ArgumentParser(description="Enclawed CrowdCode™ LoRA fine-tuning")
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("train")
    t.add_argument("--base", required=True)
    t.add_argument("--data", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--prev")
    t.add_argument("--rank", type=int, default=8)
    t.add_argument("--alpha", type=float, default=16.0)
    t.add_argument("--lr", type=float, default=1e-4)
    t.add_argument("--epochs", type=int, default=0, help="passes over the data (0: auto_epochs, from the number of examples)")
    t.add_argument("--accum", type=int, default=4)
    t.add_argument("--max-len", type=int, default=8192)
    t.add_argument("--orpo", type=float, default=0.1)
    t.add_argument("--ortho", type=float, default=0.05)
    t.add_argument("--deadline", type=float, default=0.0, help="stop (and save) by this Unix time")
    t.add_argument("--speed", help="speed record: read for estimates, updated after the run")
    t.add_argument("--seed", type=int, default=0)
    t.add_argument("--tier", choices=("auto",) + TIERS, default="auto", help="where and how: the first that fits (auto), or this one")
    t.add_argument("--allow", help="tiers this Python can use, comma-separated (vLLM's Python: bf16)")
    t.add_argument("--cpu", action="store_true", help="the same as --tier cpu")
    t.add_argument("--gpu-limit-gb", type=float, help="use at most this much GPU memory (a shared GPU)")
    pl = sub.add_parser("plan")
    pl.add_argument("--base", required=True)
    pl.add_argument("--tokens", type=int, default=8192, help="the longest example, in tokens")
    pl.add_argument("--accum", type=int, default=4)
    pl.add_argument("--tier", choices=("auto",) + TIERS, default="auto")
    pl.add_argument("--allow")
    pl.add_argument("--gpu-limit-gb", type=float)
    pl.add_argument("--whole-gpu", action="store_true", help="count the whole GPU as free (before CrowdCode™'s own models are paused)")
    pl.add_argument("--assume-device", choices=("cuda", "cpu"), help="(tests) the GPU as given, not measured")
    pl.add_argument("--assume-gpu-free-gb", type=float)
    pl.add_argument("--assume-ram-gb", type=float)
    pl.add_argument("--assume-bnb", type=int, default=0)
    pl.add_argument("--assume-mlx-gb", type=float, help="(tests) Apple silicon with this much unified memory available")
    k = sub.add_parser("tokenize")
    k.add_argument("--base", required=True)
    k.add_argument("--data", required=True)
    k.add_argument("--out", required=True)
    k.add_argument("--max-len", type=int, default=32000)
    for name in ("generate", "gate"):
        g = sub.add_parser(name)
        g.add_argument("--base", required=True)
        g.add_argument("--out", required=True)
        g.add_argument("--tier", choices=("auto",) + TIERS, default="auto")
        g.add_argument("--allow")
        g.add_argument("--gpu-limit-gb", type=float)
        if name == "generate":
            g.add_argument("--prompts", required=True, help="a JSON list of conversations (messages) to answer")
            g.add_argument("--max-new-tokens", type=int, default=768)
            g.add_argument("--batch", type=int, default=8, help="questions answered together")
        else:
            g.add_argument("--items", required=True, help="the gate items (tokenize's output)")
            g.add_argument("--adapter", required=True, help="the candidate round")
            g.add_argument("--current", help="the round in use now (none: the base model is current)")
    m = sub.add_parser("meter")
    m.add_argument("--adapter", required=True)
    m.add_argument("--energy", type=float, default=0.99)
    m.add_argument("--max-rank", type=int, default=64)
    c = sub.add_parser("compact")
    c.add_argument("--adapter", required=True)
    c.add_argument("--out", required=True)
    c.add_argument("--max-rank", type=int, default=32)
    c.add_argument("--energy", type=float, default=0.995)
    x = sub.add_parser("mlx-adapter", help="a round in mlx-lm's adapter layout (mlx_lm.server --adapter-path)")
    x.add_argument("--adapter", required=True)
    x.add_argument("--base", required=True, help="the model the round applies to (its config.json)")
    x.add_argument("--out", required=True)
    a = p.parse_args()
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    if a.cmd in ("train", "generate", "gate") and (getattr(a, "cpu", False) or a.tier in ("cpu", "mlx")):
        # The CPU asked for: no library opens the GPU behind its back (a CUDA context holds ~0.5 GB of a shared GPU).
        os.environ["CUDA_VISIBLE_DEVICES"] = ""
    return {"train": cmd_train, "plan": cmd_plan, "tokenize": cmd_tokenize, "meter": cmd_meter, "compact": cmd_compact, "generate": cmd_generate, "gate": cmd_gate, "mlx-adapter": cmd_mlx_adapter}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
