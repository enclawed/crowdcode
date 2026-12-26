#!/usr/bin/env python3
"""AirLLM behind a small OpenAI-compatible server, for CrowdCode(TM).

AirLLM (github.com/lyogavin/airllm, Apache-2.0) runs models far larger than
the GPU by loading one layer at a time from disk. The price is speed: every
generated token reads the whole model again, so a reply takes minutes, not
seconds. Use it for models nothing else can run here, and for unattended work.

  airllm-serve.py MODEL_DIR --port 8090 [--name NAME] [--ctx 8192]
                  [--compression 4bit|8bit|none] [--shards DIR]

Endpoints: GET /v1/models, POST /v1/chat/completions (plain and streamed).
It binds to 127.0.0.1 only. It does not take `tools`: it answers 400, and
CrowdCode(TM) switches to its text tool calls. One request is generated at a
time; a client that goes away stops its generation at the next token.
"""

import argparse
import inspect
import json
import os
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def parse_args():
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("model")
    p.add_argument("--port", type=int, default=8090)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--name", default=None)
    p.add_argument("--ctx", type=int, default=8192)
    p.add_argument("--compression", default="4bit", choices=["4bit", "8bit", "none"])
    p.add_argument("--shards", default=None, help="where the per-layer split is kept")
    p.add_argument("--max-new-tokens", type=int, default=2048)
    return p.parse_args()


def text_of(content):
    """A message's text: strings as they are, the text parts of a list (images are dropped)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(str(x.get("text", "")) for x in content if isinstance(x, dict) and x.get("type") == "text")
    return "" if content is None else str(content)


def plain_messages(messages):
    """Roles a chat template knows: tool results become user turns (text tool calls work this way)."""
    out = []
    for m in messages:
        role = m.get("role", "user")
        text = text_of(m.get("content"))
        if role == "tool":
            role, text = "user", f"Tool result:\n{text}"
        elif role not in ("system", "user", "assistant"):
            role = "user"
        if out and out[-1]["role"] == role and role != "system":
            out[-1]["content"] += "\n\n" + text
        else:
            out.append({"role": role, "content": text})
    return out


class Model:
    def __init__(self, a):
        import torch  # noqa: F401  (fail early, with a clear message, when the runtime is incomplete)
        from airllm import AutoModel

        kw = {}
        accepted = None
        try:
            accepted = set(inspect.signature(AutoModel.from_pretrained).parameters)
        except (TypeError, ValueError):
            pass

        def maybe(k, v):
            if accepted is None or k in accepted or "kwargs" in accepted:
                kw[k] = v

        if a.compression != "none":
            maybe("compression", a.compression)
        if a.shards:
            os.makedirs(a.shards, exist_ok=True)
            maybe("layer_shards_saving_path", a.shards)
        maybe("max_seq_len", a.ctx)
        self.m = AutoModel.from_pretrained(a.model, **kw)
        self.tok = self.m.tokenizer
        self.ctx = a.ctx
        self.max_new = a.max_new_tokens
        self.lock = threading.Lock()

    def prompt(self, messages):
        ids = self.tok.apply_chat_template(plain_messages(messages), add_generation_prompt=True, return_tensors="pt", return_dict=True)
        return ids

    def generate(self, inputs, max_tokens, temperature, on_text, stopped):
        """Generate; on_text(str) gets each piece; stopped() ends it early. Returns (text, n_new, finish)."""
        import torch
        from transformers import StoppingCriteria, StoppingCriteriaList, TextIteratorStreamer

        class Stop(StoppingCriteria):
            def __call__(self, input_ids, scores, **kw):
                return stopped()

        device = getattr(self.m, "device", "cuda:0")
        inputs = {k: v.to(device) for k, v in inputs.items()}
        n_prompt = inputs["input_ids"].shape[1]
        streamer = TextIteratorStreamer(self.tok, skip_prompt=True, skip_special_tokens=True)
        gen = dict(inputs, max_new_tokens=max_tokens, use_cache=True, streamer=streamer, stopping_criteria=StoppingCriteriaList([Stop()]))
        if temperature and temperature > 0:
            gen.update(do_sample=True, temperature=float(temperature), top_p=0.95)
        else:
            gen.update(do_sample=False)
        result = {}

        def work():
            try:
                with torch.inference_mode():
                    result["out"] = self.m.generate(**gen)
            except Exception as e:  # reported to the client below
                result["err"] = e
                streamer.end()

        t = threading.Thread(target=work, daemon=True)
        t.start()
        parts = []
        for piece in streamer:
            if piece:
                parts.append(piece)
                on_text(piece)
        t.join()
        if "err" in result:
            raise result["err"]
        out = result.get("out")
        seq = getattr(out, "sequences", out)
        n_new = int(seq.shape[1] - n_prompt) if seq is not None and hasattr(seq, "shape") else len(parts)
        return "".join(parts), n_new, "length" if n_new >= max_tokens else "stop"


def make_handler(model, name):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

        def send_json(self, code, obj):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def error(self, code, msg):
            self.send_json(code, {"error": {"message": msg, "type": "invalid_request_error", "code": code}})

        def do_GET(self):
            if self.path.rstrip("/") in ("/v1/models", "/models"):
                self.send_json(200, {"object": "list", "data": [{"id": name, "object": "model", "owned_by": "airllm", "max_model_len": model.ctx}]})
            elif self.path.rstrip("/") in ("/health", "/v1/health"):
                self.send_json(200, {"ok": True})
            else:
                self.error(404, "not found")

        def do_POST(self):
            if self.path.rstrip("/") not in ("/v1/chat/completions", "/chat/completions"):
                return self.error(404, "not found")
            try:
                n = int(self.headers.get("content-length", "0"))
                req = json.loads(self.rfile.read(n) or b"{}")
            except (ValueError, json.JSONDecodeError):
                return self.error(400, "the body is not JSON")
            if req.get("tools"):
                return self.error(400, "tools are not supported by this AirLLM server: use text tool calls")
            msgs = req.get("messages")
            if not isinstance(msgs, list) or not msgs:
                return self.error(400, "messages are missing")
            inputs = model.prompt(msgs)
            n_prompt = int(inputs["input_ids"].shape[1])
            if n_prompt >= model.ctx:
                return self.error(400, f"This model's maximum context length is {model.ctx} tokens; the messages take {n_prompt}.")
            max_tokens = min(int(req.get("max_tokens") or req.get("max_completion_tokens") or model.max_new), model.ctx - n_prompt, model.max_new)
            stream = bool(req.get("stream"))
            usage_wanted = bool((req.get("stream_options") or {}).get("include_usage"))
            cid = "chatcmpl-" + uuid.uuid4().hex
            created = int(time.time())
            gone = {"v": False}

            def chunk(delta, finish=None, usage=None):
                obj = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": name, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
                if usage is not None:
                    obj = {**obj, "choices": [], "usage": usage}
                data = ("data: " + json.dumps(obj) + "\n\n").encode()
                try:
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    gone["v"] = True

            with model.lock:
                if stream:
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.send_header("transfer-encoding", "chunked")
                    self.end_headers()
                    chunk({"role": "assistant", "content": ""})
                try:
                    text, n_new, finish = model.generate(inputs, max_tokens, req.get("temperature", 0.2), (lambda p: chunk({"content": p})) if stream else (lambda p: None), lambda: gone["v"])
                except Exception as e:  # noqa: BLE001
                    if stream:
                        chunk({"content": f"\n[AirLLM error: {e}]"}, "stop")
                        self.wfile.write(b"0\r\n\r\n")
                        return
                    return self.error(500, f"AirLLM: {e}")
                usage = {"prompt_tokens": n_prompt, "completion_tokens": n_new, "total_tokens": n_prompt + n_new}
                if stream:
                    chunk({}, finish)
                    if usage_wanted:
                        chunk({}, usage=usage)
                    try:
                        done = b"data: [DONE]\n\n"
                        self.wfile.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(done), done))
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                else:
                    self.send_json(200, {"id": cid, "object": "chat.completion", "created": created, "model": name, "choices": [{"index": 0, "message": {"role": "assistant", "content": text}, "finish_reason": finish}], "usage": usage})

    return H


def main():
    a = parse_args()
    name = a.name or os.path.basename(os.path.normpath(a.model))
    sys.stderr.write(f"AirLLM: loading {a.model} (the first start splits it into layers: this takes a while and needs disk space)\n")
    model = Model(a)
    srv = ThreadingHTTPServer((a.host, a.port), make_handler(model, name))
    sys.stderr.write(f"AirLLM: serving {name} on http://{a.host}:{a.port}/v1 ({a.ctx} tokens of context)\n")
    srv.serve_forever()


if __name__ == "__main__":
    main()
