#!/usr/bin/env python3
# Enclawed CrowdCode™ fine-tuning: LoRA adapters on the pinned base model, in
# vLLM's own Python environment (its PyTorch, its CUDA, the same model files),
# with nothing else installed. vLLM runs the model everywhere else (serving,
# the regression gate, loading the result); this script is only the part vLLM
# cannot do: the gradient step. DESIGN.md section 10.2.
#
#   crowdcode-train.py train    --base DIR --data FILE --out DIR [--prev DIR] ...
#   crowdcode-train.py tokenize --base DIR --data FILE --out FILE [--max-len N]
#   crowdcode-train.py meter    --adapter DIR
#   crowdcode-train.py compact  --adapter DIR --out DIR [--max-rank N] [--energy E]
#
# Every round's adapter holds the sum of all rounds so far (vLLM applies one
# adapter per request): the earlier rounds' factors frozen, this round's new
# low-rank factors appended next to them, nudged to use directions the earlier
# rounds did not (orthogonal subspaces), so new lessons overwrite as little as
# possible. When the adapter's rank fills up, `compact` folds it into fewer
# directions by SVD, keeping what carries the most weight.
#
# Speed: BF16 base (no dequantizing), loss computed only on the model's own
# replies and in chunks (never the full vocabulary over the whole sequence),
# ORPO for preference pairs (no second, reference pass), fused AdamW, weights
# streamed from disk straight into GPU memory.
#
# Progress goes to stdout as one JSON object per line; messages to stderr.

import argparse
import json
import math
import os
import random
import re
import sys
import time

import torch
from torch import nn
from torch.utils.checkpoint import checkpoint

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
        if not (upto.startswith(pre) and full.startswith(upto)):
            return None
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
            items.append({"id": ex["id"], "kind": ex["kind"], "seqs": seqs, "replay": bool(ex.get("replay"))})
    return items, dropped


# ---------------------------------------------------------------- LoRA


class LoraLinear(nn.Module):
    """A frozen Linear plus the earlier rounds' frozen low-rank delta plus this round's trainable one."""

    def __init__(self, base, r, scale, prev=None):
        super().__init__()
        self.base = base
        dev = base.weight.device
        self.A = nn.Parameter(torch.empty(r, base.in_features, device=dev, dtype=torch.float32))
        nn.init.kaiming_uniform_(self.A, a=math.sqrt(5))
        self.B = nn.Parameter(torch.zeros(base.out_features, r, device=dev, dtype=torch.float32))
        self.scale = scale
        if prev is not None:
            pa, pb = prev
            self.register_buffer("pA", pa.to(dev, torch.bfloat16).contiguous(), persistent=False)
            self.register_buffer("pB", pb.to(dev, torch.bfloat16).contiguous(), persistent=False)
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
            y = y + (x @ self.pA.t()) @ self.pB.t()
        return y + ((x @ self.A.to(x.dtype).t()) @ self.B.to(x.dtype).t()) * self.scale

    def overlap(self):
        """How much this round's directions overlap the earlier rounds' (0: none)."""
        if self.Q is None:
            return None
        return (self.A @ self.Q).pow(2).sum() / self.A.pow(2).sum().clamp_min(1e-12)


def text_config(cfg):
    return cfg.get_text_config() if hasattr(cfg, "get_text_config") else cfg


def is_moe(cfg):
    c = text_config(cfg)
    return any((getattr(c, k, 0) or 0) > 1 for k in ("num_experts", "num_local_experts", "n_routed_experts", "moe_num_experts"))


def pick_targets(model, moe):
    """Linear layers to adapt: attention projections always; the MLP's too on dense models.
    Mixture of experts: routers and experts stay frozen (the adapter stays small, the
    memory and speed of training follow the active parameters, and vLLM serves it)."""
    out = []
    for name, mod in model.named_modules():
        if not isinstance(mod, nn.Linear) or not re.search(r"\.layers\.\d+\.", name):
            continue
        leaf = name.rsplit(".", 1)[-1]
        if re.search(r"\.(experts|shared_experts?|router)\b", name) or leaf in ("gate", "router", "shared_expert_gate"):
            continue
        if re.search(r"\.(self_attn|attention|attn)\.", name) or (not moe and leaf in DENSE_MLP and ".mlp." in name):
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


# ---------------------------------------------------------------- training


def seq_logps(model, ids, mask, chunk=2048):
    """Log-probabilities of the reply tokens only (chunked, never the full-vocabulary logits of the whole sequence)."""
    h = model.model(input_ids=ids[None], use_cache=False).last_hidden_state[0]
    pos = mask[1:].nonzero().squeeze(1)
    hs = h[:-1].index_select(0, pos)
    ys = ids[1:].index_select(0, pos)
    head = model.lm_head

    def part(hh, yy):
        logits = head(hh).float()
        return logits.gather(1, yy[:, None]).squeeze(1) - torch.logsumexp(logits, 1)

    return torch.cat([checkpoint(part, hs[i : i + chunk], ys[i : i + chunk], use_reentrant=False) for i in range(0, len(ys), chunk)])


def log1mexp(x):
    x = x.clamp(max=-1e-6)
    return torch.where(x > -0.693, torch.log(-torch.expm1(x)), torch.log1p(-torch.exp(x)))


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
    if missing:
        raise KeyError(f"weights missing from the checkpoint: {missing[:3]}")
    return model


def load_model(base, device):
    from transformers import AutoModelForCausalLM

    if device == "cuda":
        try:
            return load_direct(base)
        except (KeyError, ImportError, ValueError, TypeError) as err:
            say(f"(direct loading does not fit this checkpoint: {err}; using transformers' loader)")
            torch.cuda.empty_cache()
    return AutoModelForCausalLM.from_pretrained(base, dtype=torch.bfloat16, attn_implementation="sdpa").to(device)


def out_of_memory(err):
    return isinstance(err, torch.cuda.OutOfMemoryError) or "out of memory" in str(err)


def cmd_train(a):
    from transformers import AutoConfig, AutoTokenizer

    t_start = time.time()
    torch.manual_seed(a.seed)
    random.seed(a.seed)
    device = "cuda" if torch.cuda.is_available() and not a.cpu else "cpu"
    prior = None
    if a.speed and os.path.exists(a.speed):
        try:
            prior = json.load(open(a.speed, encoding="utf8"))
        except ValueError:
            prior = None
    cfg = AutoConfig.from_pretrained(a.base)
    moe = is_moe(cfg)
    tok = AutoTokenizer.from_pretrained(a.base)
    items, dropped = load_examples(tok, a.data, a.max_len)
    if not items:
        emit(event="done", status="nothing", dropped=dropped)
        return 0
    # The plan: every epoch all items, shuffled (new lessons and replay mixed).
    plan = []
    for _ in range(a.epochs):
        order = list(range(len(items)))
        random.shuffle(order)
        plan += order
    seq_tokens = lambda i: [len(s[0]) for s in items[i]["seqs"]]
    total_tokens = sum(sum(seq_tokens(i)) for i in plan)
    emit(event="data", items=len(items), pairs=sum(1 for x in items if x["kind"] == "pair"), sequences=sum(len(seq_tokens(i)) for i in plan), tokens=total_tokens, dropped=dropped, moe=moe)

    # Loading: from the earlier runs' disk speed, else a guess.
    size_gb = sum(os.path.getsize(os.path.join(a.base, f)) for f in os.listdir(a.base) if f.endswith(".safetensors")) / 1e9
    load_est = size_gb * (prior or {}).get("load_s_per_gb", 1.0)
    emit(event="phase", phase="load", eta_s=round(load_est), size_gb=round(size_gb, 1))
    t_load = time.time()
    model = load_model(a.base, device)
    load_s_per_gb = (time.time() - t_load) / max(size_gb, 0.01)
    model.requires_grad_(False)
    model.config.use_cache = False
    targets = pick_targets(model, moe)
    if not targets:
        say("no layers to adapt were found in this model")
        emit(event="done", status="failed", reason="no target layers")
        return 1
    prev, prev_cfg = (read_adapter(a.prev) if a.prev else ({}, None))
    scale = a.alpha / a.rank
    loras = {}
    for name in targets:
        parent_name, leaf = name.rsplit(".", 1)
        parent = model.get_submodule(parent_name)
        loras[name] = LoraLinear(getattr(parent, leaf), a.rank, scale, prev.get(name))
        setattr(parent, leaf, loras[name])
    # Earlier rounds' modules this model has but the targets left out still apply (frozen).
    params = [p for m in loras.values() for p in (m.A, m.B)]
    # Every layer recomputed in the backward pass (measured: on a 32B model, keeping a layer's
    # activations instead costs ~300 KB per token and is no faster).
    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    model.train()
    opt = torch.optim.AdamW(params, lr=a.lr, betas=(0.9, 0.99), weight_decay=0.0, **({"fused": True} if device == "cuda" else {}))

    # The first estimate from the GPU's measured matmul speed and the model's active size.
    speed = Speed(prior.get("coef") if prior else None)
    if not speed.prior and device == "cuda":
        tf = matmul_tflops(device)
        tc = text_config(cfg)
        active = sum(p.numel() for p in model.parameters()) if not moe else None
        if moe:
            # Attention plus top-k experts per token, roughly.
            h, layers_n = tc.hidden_size, tc.num_hidden_layers
            inter = getattr(tc, "moe_intermediate_size", None) or tc.intermediate_size
            k = getattr(tc, "num_experts_per_tok", 2) or 2
            active = layers_n * (4 * h * h + 3 * h * inter * k) + 2 * tc.vocab_size * h
        att = 4 * tc.num_hidden_layers * tc.hidden_size
        # forward + recompute + backward (no weight gradients for the frozen base) ≈ 6·N per token,
        # at ~70% of the measured matmul speed (measured: 73% on a 32B model, RTX PRO 6000).
        eff = tf * 1e12 * 0.70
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

    def remaining_cost(from_i):
        steps_left = math.ceil((len(plan) - from_i) / accum)
        per_step = sum(step_s[-20:]) / len(step_s[-20:]) if step_s else 0.0
        return sum(speed.cost(t) or 0 for i in plan[from_i:] for t in seq_tokens(i)) + steps_left * per_step

    save_est = 10.0
    deadline = a.deadline or None
    trimmed = False
    emit(event="phase", phase="train", eta_s=round(remaining_cost(0) + save_est), steps=steps_total, targets=len(targets), moe=moe)
    losses, last_emit, done_tokens = [], 0.0, 0
    step = 0
    i = 0
    stopped = None
    pen = None
    t_train = time.time()
    while i < len(plan):
        it = items[plan[i]]
        dev_seqs = [(torch.tensor(ids, device=device), torch.tensor(mask, device=device, dtype=torch.bool)) for ids, mask in it["seqs"]]
        t0 = time.time()
        try:
            lps = [seq_logps(model, ids, mask) for ids, mask in dev_seqs]
            if it["kind"] == "pair":
                lc, lr_ = lps[0].mean(), lps[1].mean()
                ratio = (lc - log1mexp(lc)) - (lr_ - log1mexp(lr_))
                loss = -lc - a.orpo * nn.functional.logsigmoid(ratio)
            else:
                loss = -lps[0].mean()
            (loss / accum).backward()
        except (torch.cuda.OutOfMemoryError, RuntimeError) as err:
            if not out_of_memory(err):
                raise
            n = sum(len(s[0]) for s in it["seqs"])
            say(f"out of GPU memory on an example of {n} tokens: something else may be using the GPU, or lower --max-len")
            emit(event="done", status="failed", reason=f"out of GPU memory ({n} tokens)")
            return 3
        if device == "cuda":
            torch.cuda.synchronize()
        dt = time.time() - t0
        ntok = sum(len(s[0]) for s in it["seqs"])
        done_tokens += ntok
        # Per-sequence timing (pairs: split by length), the first step left out (warm-up).
        if i > 0:
            for ids, _ in it["seqs"]:
                speed.add(len(ids), dt * len(ids) / ntok)
        losses.append(loss.item())
        i += 1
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
                 overlap=round(pen.item(), 5) if pen is not None else None)

    emit(event="phase", phase="save", elapsed_s=round(time.time() - t_start), eta_s=round(save_est))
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
    rank = write_adapter(a.out, mods, a.base, {"round_rank": a.rank, "prev_rank": (prev_cfg or {}).get("r", 0), "moe": moe})
    m = meter({k: (v[0].to(device), v[1].to(device)) for k, v in mods.items()})
    # What this run measured, for the next run's estimates.
    if a.speed:
        c = speed.coef()
        with open(a.speed + ".tmp", "w", encoding="utf8") as f:
            json.dump({"coef": c, "load_s_per_gb": load_s_per_gb, "gpu": torch.cuda.get_device_name() if device == "cuda" else "cpu", "updated": time.time()}, f)
        os.replace(a.speed + ".tmp", a.speed)
    emit(event="done", status="partial" if stopped else "ok", stopped=stopped, rank=rank, meter=m, items_trained=i, items_planned=len(plan),
         loss_first=round(sum(losses[:20]) / max(1, len(losses[:20])), 4), loss_last=round(sum(losses[-20:]) / max(1, len(losses[-20:])), 4),
         seconds=round(time.time() - t_start), tokens=done_tokens, targets=len(targets))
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
    p = argparse.ArgumentParser(description="Enclawed CrowdCode™ LoRA fine-tuning (in vLLM's environment)")
    sub = p.add_subparsers(dest="cmd", required=True)
    t = sub.add_parser("train")
    t.add_argument("--base", required=True)
    t.add_argument("--data", required=True)
    t.add_argument("--out", required=True)
    t.add_argument("--prev")
    t.add_argument("--rank", type=int, default=8)
    t.add_argument("--alpha", type=float, default=16.0)
    t.add_argument("--lr", type=float, default=1e-4)
    t.add_argument("--epochs", type=int, default=2)
    t.add_argument("--accum", type=int, default=4)
    t.add_argument("--max-len", type=int, default=8192)
    t.add_argument("--orpo", type=float, default=0.1)
    t.add_argument("--ortho", type=float, default=0.05)
    t.add_argument("--deadline", type=float, default=0.0, help="stop (and save) by this Unix time")
    t.add_argument("--speed", help="speed record: read for estimates, updated after the run")
    t.add_argument("--seed", type=int, default=0)
    t.add_argument("--cpu", action="store_true")
    k = sub.add_parser("tokenize")
    k.add_argument("--base", required=True)
    k.add_argument("--data", required=True)
    k.add_argument("--out", required=True)
    k.add_argument("--max-len", type=int, default=32000)
    m = sub.add_parser("meter")
    m.add_argument("--adapter", required=True)
    m.add_argument("--energy", type=float, default=0.99)
    m.add_argument("--max-rank", type=int, default=64)
    c = sub.add_parser("compact")
    c.add_argument("--adapter", required=True)
    c.add_argument("--out", required=True)
    c.add_argument("--max-rank", type=int, default=32)
    c.add_argument("--energy", type=float, default=0.995)
    a = p.parse_args()
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    return {"train": cmd_train, "tokenize": cmd_tokenize, "meter": cmd_meter, "compact": cmd_compact}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
