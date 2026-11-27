#!/usr/bin/env python3
"""Local teacher-forcing scorer with full-token coverage and bounded admission.

This is a single-model worker for local verification, not a production GPU queue.
The context window bounds each forward pass; it never truncates the document.
Run: python3 packages/core/scripts/reference-scorer.py --port 8129
"""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import BoundedSemaphore

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

TOK = None
MODEL = None
MODEL_ID = ""
MODEL_REVISION = ""
CONTEXT_WINDOW = 1024
STRIDE = 768
MAX_BODY_BYTES = 512_000
MAX_CHARACTERS = 50_000
MAX_INPUT_TOKENS = 100_000
INFERENCE_SLOT = BoundedSemaphore(1)


def score_windows(length: int, context: int, stride: int):
    """Yield (context start, exclusive end, first new target) without gaps/duplicates."""
    if context < 2 or not 0 < stride < context:
        raise ValueError("require context >= 2 and 0 < stride < context")
    previous_end = 1
    end = min(context, length)
    while previous_end < length:
        start = max(0, end - context)
        yield start, end, previous_end
        previous_end = end
        end = min(end + stride, length)


@torch.inference_mode()
def score(text: str, top_k: int, context: int = 1024, stride: int = 768):
    # Keep every original token. The first token has no prefix and no log probability.
    token_ids = TOK(text, truncation=False, add_special_tokens=False).input_ids
    length = len(token_ids)
    if length > MAX_INPUT_TOKENS:
        raise ValueError(f"input exceeds {MAX_INPUT_TOKENS} tokens; no partial scoring performed")
    windows = list(score_windows(length, context, stride))
    tokens = [TOK.decode([token]) for token in token_ids]
    lps, tops, ranks = [None] * length, [None] * length, [None] * length
    for start, end, first_target in windows:
        # Position t predicts the actual input token at t+1, not the most likely candidate.
        ids = torch.tensor([token_ids[start:end - 1]], device=MODEL.device)
        logits = MODEL(ids, use_cache=False).logits[0, first_target - start - 1:].float()
        targets = torch.tensor(token_ids[first_target:end], device=logits.device)
        actual = logits.gather(-1, targets.unsqueeze(-1)).squeeze(-1)
        normalizer = torch.logsumexp(logits, dim=-1)
        lps[first_target:end] = (actual - normalizer).cpu().tolist()
        ranks[first_target:end] = (1 + (logits > actual.unsqueeze(-1)).sum(dim=-1)).cpu().tolist()
        if top_k > 0:
            values, indices = torch.topk(logits, k=min(top_k, logits.shape[-1]), dim=-1)
            values = (values - normalizer.unsqueeze(-1)).cpu().tolist()
            indices = indices.cpu().tolist()
            tops[first_target:end] = [
                {TOK.decode([token]): value for token, value in zip(row_ids, row_values)}
                for row_ids, row_values in zip(indices, values)
            ]
        del ids, logits, targets, actual, normalizer
    scored = sum(value is not None for value in lps)
    expected = max(0, length - 1)
    if scored != expected:
        raise RuntimeError("incomplete token coverage; refusing partial success")
    return {
        "tokens": tokens, "token_logprobs": lps, "top_logprobs": tops, "token_ranks": ranks,
        "scoring": {
            "inputTokens": length, "scoredTokens": scored, "expectedScoredTokens": expected,
            "coverage": scored / expected if expected else 0,
            "windowCount": len(windows), "modelId": MODEL_ID, "modelRevision": MODEL_REVISION,
            "featureVersion": "full-token-v2", "contextWindow": context, "stride": stride,
        },
    }


class BoundedServer(ThreadingHTTPServer):
    """Bound HTTP handler threads too, including clients slowly uploading requests."""
    daemon_threads = True
    request_queue_size = 8

    def __init__(self, *args, **kwargs):
        self.connection_slots = BoundedSemaphore(8)
        super().__init__(*args, **kwargs)

    def process_request(self, request, client_address):
        if not self.connection_slots.acquire(blocking=False):
            try:
                request.sendall(b"HTTP/1.0 503 Service Unavailable\r\nContent-Length: 0\r\nRetry-After: 2\r\n\r\n")
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.connection_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(15)
            super().process_request_thread(request, client_address)
        finally:
            self.connection_slots.release()


class Handler(BaseHTTPRequestHandler):
    # No persistent connection can occupy a worker after the response.
    protocol_version = "HTTP/1.0"

    def _send(self, code: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        if code in (429, 503):
            self.send_header("Retry-After", "2")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def log_message(self, *_args):
        pass

    def do_GET(self):
        if self.path.rstrip("/") == "/v1/models":
            self._send(200, {"object": "list", "data": [{"id": MODEL_ID, "object": "model"}]})
        elif self.path.rstrip("/") == "/health":
            self._send(200, {"ready": MODEL is not None, "model": MODEL_ID, "revision": MODEL_REVISION,
                             "device": str(MODEL.device), "featureVersion": "full-token-v2"})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path.rstrip("/") != "/v1/completions":
            self._send(404, {"error": "only /v1/completions is implemented"})
            return
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if not 0 < n <= MAX_BODY_BYTES:
                self._send(413, {"error": f"request must be 1..{MAX_BODY_BYTES} bytes"})
                return
            req = json.loads(self.rfile.read(n))
            if not isinstance(req, dict):
                raise ValueError("request must be an object")
            prompt = req.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                raise ValueError("prompt must be a non-empty string")
            if len(prompt) > MAX_CHARACTERS:
                self._send(413, {"error": f"prompt exceeds {MAX_CHARACTERS} characters; not truncated"})
                return
            if req.get("model", MODEL_ID) != MODEL_ID:
                self._send(404, {"error": "requested model is not loaded"})
                return
            top_k = req.get("logprobs", req.get("prompt_logprobs", 0))
            if isinstance(top_k, bool) or not isinstance(top_k, int) or not 0 <= top_k <= 50:
                raise ValueError("logprobs must be an integer from 0 to 50")
            if req.get("max_model_len", CONTEXT_WINDOW) != CONTEXT_WINDOW:
                raise ValueError("context window is server-controlled; client cannot change feature version")
        except (ValueError, TypeError, TimeoutError) as error:
            self._send(400, {"error": str(error)})
            return
        if not INFERENCE_SLOT.acquire(blocking=False):
            self._send(429, {"error": "scorer is busy; retry later"})
            return
        try:
            result = score(prompt, top_k, CONTEXT_WINDOW, STRIDE)
            metadata = result.pop("scoring")
            self._send(200, {
                "object": "text_completion", "model": MODEL_ID,
                "choices": [{"index": 0, "text": prompt, "finish_reason": "stop", "logprobs": result}],
                "scoring": metadata,
                "usage": {"prompt_tokens": metadata["inputTokens"], "completion_tokens": 0,
                          "total_tokens": metadata["inputTokens"]},
            })
        except ValueError as error:
            self._send(400, {"error": str(error)})
        except Exception as error:
            print(f"scoring failed: {type(error).__name__}: {error}", flush=True)
            self._send(500, {"error": "model scoring failed; no complete result available"})
        finally:
            INFERENCE_SLOT.release()


def main():
    global TOK, MODEL, MODEL_ID, MODEL_REVISION, CONTEXT_WINDOW, STRIDE
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="Qwen/Qwen2.5-0.5B")
    ap.add_argument("--revision", default=None)
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--device", choices=["auto", "cpu", "mps", "cuda"], default="auto")
    ap.add_argument("--context-window", type=int, default=1024)
    ap.add_argument("--stride", type=int, default=768)
    args = ap.parse_args()
    list(score_windows(2, args.context_window, args.stride))
    CONTEXT_WINDOW, STRIDE = args.context_window, args.stride
    MODEL_ID = args.model
    device = args.device
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    print(f"loading {MODEL_ID} on {device} …", flush=True)
    TOK = AutoTokenizer.from_pretrained(MODEL_ID, revision=args.revision)
    MODEL = AutoModelForCausalLM.from_pretrained(
        MODEL_ID, revision=args.revision, torch_dtype=torch.float32, low_cpu_mem_usage=True,
    ).to(device)
    MODEL.eval()
    MODEL_REVISION = getattr(MODEL.config, "_commit_hash", None) or args.revision or "unversioned-local"
    if CONTEXT_WINDOW > MODEL.config.max_position_embeddings:
        raise ValueError("configured window exceeds model context")
    print(f"reference scorer on http://{args.host}:{args.port}/v1 revision={MODEL_REVISION}", flush=True)
    BoundedServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
