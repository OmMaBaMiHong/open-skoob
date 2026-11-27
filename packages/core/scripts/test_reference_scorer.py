"""No model download required: regression for coverage, alignment and resource limits."""
import importlib.util
import math
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch, MagicMock
from threading import Thread
import urllib.error
import urllib.request

import torch

spec = importlib.util.spec_from_file_location("reference_scorer", Path(__file__).with_name("reference-scorer.py"))
scorer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scorer)


class Tokenizer:
    def __call__(self, text, **kwargs):
        assert not kwargs.get("truncation"), "Full text must never be truncated"
        return SimpleNamespace(input_ids=[ord(c) % 17 for c in text])

    def decode(self, ids):
        return str(ids[0])


class Model:
    device = torch.device("cpu")

    def __call__(self, ids, **kwargs):
        # Prediction depends on preceding token, allowing alignment checks at window boundaries.
        vocab = torch.arange(17).reshape(1, 1, 17)
        logits = -abs(vocab - ids.unsqueeze(-1)).float()
        return SimpleNamespace(logits=logits)


class ScorerTests(unittest.TestCase):
    def setUp(self):
        scorer.TOK, scorer.MODEL = Tokenizer(), Model()
        scorer.MODEL_ID, scorer.MODEL_REVISION = "test-model", "test-revision"

    def test_loader_supports_deployed_transformers_dtype_argument(self):
        loaded = MagicMock()
        loaded.to.return_value = loaded
        loaded.config.max_position_embeddings = 32768
        loaded.config._commit_hash = "fixed-revision"
        with patch("sys.argv", ["scorer", "--device", "cpu"]), \
             patch.object(scorer.AutoTokenizer, "from_pretrained"), \
             patch.object(scorer.AutoModelForCausalLM, "from_pretrained", return_value=loaded) as loader, \
             patch.object(scorer, "BoundedServer"):
            scorer.main()
        self.assertEqual(loader.call_args.kwargs.get("torch_dtype"), torch.float32)
        self.assertNotIn("dtype", loader.call_args.kwargs)
        self.assertTrue(loader.call_args.kwargs.get("low_cpu_mem_usage"))

    def test_every_target_once_including_long_tail(self):
        for length in [0, 1, 2, 1023, 1024, 1025, 2048, 3000, 5401]:
            positions = []
            for start, end, target_start in scorer.score_windows(length, 1024, 768):
                self.assertLessEqual(end - start, 1024)
                self.assertGreater(target_start, start)
                positions.extend(range(target_start, end))
            self.assertEqual(positions, list(range(1, length)))

    def test_scores_all_3000_characters_and_correct_targets(self):
        text = "甲乙丙丁戊己庚辛壬癸" * 300
        result = scorer.score(text, 5, 1024, 768)
        self.assertEqual(result["scoring"]["inputTokens"], 3000)
        self.assertEqual(result["scoring"]["scoredTokens"], 2999)
        self.assertEqual(result["scoring"]["coverage"], 1)
        self.assertEqual(result["scoring"]["windowCount"], 4)
        lps = result["token_logprobs"]
        self.assertIsNone(lps[0])
        for i in [1, 1023, 1024, 1791, 1792, 2999]:
            prev, actual = ord(text[i - 1]) % 17, ord(text[i]) % 17
            expected = -abs(actual - prev) - math.log(sum(math.exp(-abs(k - prev)) for k in range(17)))
            self.assertAlmostEqual(lps[i], expected, places=5)

    def test_changing_only_tail_changes_scores_after_2048(self):
        first = scorer.score("甲" * 2500 + "乙" * 500, 0, 1024, 768)
        second = scorer.score("甲" * 2500 + "丙" * 500, 0, 1024, 768)
        self.assertEqual(first["token_logprobs"][:2500], second["token_logprobs"][:2500])
        self.assertNotEqual(first["token_logprobs"][2500:], second["token_logprobs"][2500:])

    def test_rank_is_actual_token_rank_not_top_one(self):
        result = scorer.score("ab", 1, 32, 16)
        self.assertGreater(result["token_ranks"][1], 1)

    def test_single_token_is_insufficient(self):
        result = scorer.score("甲", 0, 32, 16)
        self.assertEqual(result["scoring"]["scoredTokens"], 0)
        self.assertEqual(result["scoring"]["coverage"], 0)

    def test_invalid_window_settings_rejected(self):
        for window, stride in [(1, 1), (32, 32), (32, 0), (32, 33)]:
            with self.assertRaises(ValueError):
                list(scorer.score_windows(3000, window, stride))

    def test_model_admission_does_not_queue(self):
        self.assertTrue(scorer.INFERENCE_SLOT.acquire(blocking=False))
        try:
            self.assertFalse(scorer.INFERENCE_SLOT.acquire(blocking=False))
        finally:
            scorer.INFERENCE_SLOT.release()

    def test_http_health_remains_available_when_model_busy(self):
        server = scorer.BoundedServer(("127.0.0.1", 0), scorer.Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        scorer.INFERENCE_SLOT.acquire()
        try:
            with urllib.request.urlopen(base + "/health", timeout=2) as response:
                self.assertTrue(json.load(response)["ready"])
            request = urllib.request.Request(base + "/v1/completions", data=json.dumps({"prompt": "完整正文"}).encode())
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(request, timeout=2)
            self.assertEqual(error.exception.code, 429)
            self.assertEqual(error.exception.headers["Retry-After"], "2")
        finally:
            scorer.INFERENCE_SLOT.release()
            server.shutdown()
            server.server_close()
            thread.join()

    def test_http_model_mismatch_and_input_limit_are_explicit(self):
        server = scorer.BoundedServer(("127.0.0.1", 0), scorer.Handler)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{server.server_port}/v1/completions"
        try:
            for payload, expected in [({"prompt": "正文", "model": "wrong-model"}, 404),
                                      ({"prompt": "a" * (scorer.MAX_CHARACTERS + 1)}, 413)]:
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(urllib.request.Request(url, data=json.dumps(payload).encode()), timeout=2)
                self.assertEqual(error.exception.code, expected)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


if __name__ == "__main__":
    unittest.main()
