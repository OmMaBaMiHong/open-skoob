"""Qwen LoRA research training. Full character coverage, no truncation.

Smoke mode trains a few complete documents and explicitly cannot be released.
Normal mode completes every segment, chooses an epoch on validation, calibrates
on calibration only, freezes the artifact, then opens test once.
"""
import argparse
import hashlib
import json
from pathlib import Path
import random
import time
import numpy as np
from dataset import load_split
from evaluate import choose_threshold, metrics, release_gate, slices

HERE = Path(__file__).resolve().parent


def segment_characters(text, tokenizer, max_tokens):
    """Character spans are nonoverlapping and reconstruct the entire original.

    Binary search finds a fitting prefix; a suboptimal shorter segment is safe.
    Final tokenization is checked again. No split UTF-8 token decoding is used.
    """
    if max_tokens < 8:
        raise ValueError("max_tokens must be >=8")
    segments, start = [], 0
    while start < len(text):
        lo, hi, best = start + 1, len(text), start
        while lo <= hi:
            end = (lo + hi) // 2
            count = len(tokenizer.encode(text[start:end], add_special_tokens=False))
            if count <= max_tokens:
                best, lo = end, end + 1
            else:
                hi = end - 1
        if best == start:
            raise ValueError("A single character exceeds the token budget")
        ids = tokenizer.encode(text[start:best], add_special_tokens=False)
        if not ids or len(ids) > max_tokens:
            raise ValueError("Tokenizer did not preserve a nonempty segment")
        segments.append({"start": start, "end": best, "ids": ids})
        start = best
    assert "".join(text[s["start"]:s["end"]] for s in segments) == text
    return segments


def prepare(rows, tokenizer, max_tokens, for_training=False):
    samples = []
    for row in rows:
        if for_training and row.get("transform") == "mixed":
            raise ValueError("Mixed-span supervision is not implemented; mixed documents are evaluation-only")
        for segment in segment_characters(row["text"], tokenizer, max_tokens):
            samples.append({**segment, "rowId": row["id"], "label": row["label"],
                            "weight": (segment["end"] - segment["start"]) / len(row["text"])})
    return samples


def predict(model, samples, rows, device):
    import torch
    by_id = {row["id"]: 0.0 for row in rows}
    model.eval()
    with torch.inference_mode():
        for sample in samples:
            ids = torch.tensor([sample["ids"]], device=device)
            logits = model(input_ids=ids, attention_mask=torch.ones_like(ids)).logits.float()[0]
            by_id[sample["rowId"]] += float(logits[1] - logits[0]) * sample["weight"]
    return np.array([by_id[row["id"]] for row in rows])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--config", type=Path, default=HERE / "lora-config.json")
    parser.add_argument("--smoke-documents", type=int, default=0)
    parser.add_argument("--smoke-model-manifest", type=Path)
    args = parser.parse_args()
    if args.output.exists() and any(args.output.iterdir()):
        raise SystemExit("Output must be empty; do not silently retrain against an opened test.")
    args.output.mkdir(parents=True, exist_ok=True)
    import torch
    import transformers
    import peft
    from transformers import AutoModelForSequenceClassification, AutoTokenizer
    from peft import LoraConfig, TaskType, get_peft_model
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import f1_score
    import joblib

    config = json.loads(args.config.read_text())
    if args.smoke_model_manifest and not args.smoke_documents:
        raise SystemExit("Alternative smoke model is only allowed with --smoke-documents")
    manifest = json.loads((args.smoke_model_manifest or HERE / "model-manifest.json").read_text())
    # Inspect all split metadata before optimizing any weights. The test text
    # and labels are not used in fitting; only group membership is audited.
    seen_groups = set()
    for split in ["train", "calibration", "validation", "test"]:
        groups = {r["groupId"] for r in load_split(args.data, split)}
        if seen_groups & groups:
            raise ValueError(f"Group leakage in {split}")
        seen_groups |= groups
    seed = config["seed"]
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
    # Apple MPS BF16 + attention produced non-finite loss in the actual smoke.
    # Use FP32 on Apple/CPU; CUDA BF16 remains the configured GPU path.
    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    tokenizer = AutoTokenizer.from_pretrained(manifest["modelId"], revision=manifest["revision"], local_files_only=True)
    tokenizer.pad_token = tokenizer.eos_token
    print(f"Loading pinned {manifest['modelId']} on {device}", flush=True)
    model = AutoModelForSequenceClassification.from_pretrained(
        manifest["modelId"], revision=manifest["revision"], num_labels=2,
        dtype=dtype, local_files_only=True, attn_implementation="sdpa" if device == "cuda" else "eager")
    model.config.pad_token_id = tokenizer.pad_token_id
    model.config.use_cache = False
    model = get_peft_model(model, LoraConfig(task_type=TaskType.SEQ_CLS, r=config["rank"],
        lora_alpha=config["alpha"], lora_dropout=config["dropout"], target_modules=["q_proj", "v_proj"],
        modules_to_save=["score"]))
    model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={"use_reentrant": False})
    model.to(device)
    train = load_split(args.data, "train")
    random.shuffle(train)
    if args.smoke_documents:
        # A stratified subset of whole documents; all their segments survive.
        n = max(1, args.smoke_documents // 2)
        train = sorted((r for r in train if r["label"] == 0), key=lambda r: len(r["text"]), reverse=True)[:n] + sorted(
            (r for r in train if r["label"] == 1), key=lambda r: len(r["text"]), reverse=True)[:n]
    samples = prepare(train, tokenizer, config["maxTokens"], for_training=True)
    print(f"Training {len(train)} complete documents / {len(samples)} segments / {sum(len(s['ids']) for s in samples)} tokens", flush=True)
    validation = [] if args.smoke_documents else load_split(args.data, "validation")
    valid_samples = prepare(validation, tokenizer, config["maxTokens"])
    optimizer = torch.optim.AdamW((p for p in model.parameters() if p.requires_grad), lr=config["learningRate"])
    history, best_f1, best_state = [], -1, None
    started = time.monotonic()
    for epoch in range(1 if args.smoke_documents else config["epochs"]):
        model.train()
        random.shuffle(samples)
        optimizer.zero_grad(set_to_none=True)
        losses = []
        for i, sample in enumerate(samples):
            ids = torch.tensor([sample["ids"]], device=device)
            logits = model(input_ids=ids, attention_mask=torch.ones_like(ids)).logits.float()
            loss = torch.nn.functional.cross_entropy(logits, torch.tensor([sample["label"]], device=device))
            loss = loss * sample["weight"]
            if not torch.isfinite(loss):
                raise ValueError("Non-finite loss; training stopped")
            # Each document's segment weights sum to one. Normalize each
            # accumulation group by its actual size, including the final tail.
            accumulation = min(config["gradientAccumulation"], len(samples) - (i // config["gradientAccumulation"]) * config["gradientAccumulation"])
            (loss / accumulation).backward()
            losses.append(float(loss.detach().cpu()))
            if (i + 1) % config["gradientAccumulation"] == 0 or i + 1 == len(samples):
                torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
                optimizer.step()
                optimizer.zero_grad(set_to_none=True)
                print(f"epoch={epoch + 1} segment={i + 1}/{len(samples)} loss={losses[-1]:.4f}", flush=True)
        entry = {"epoch": epoch + 1, "meanWeightedLoss": float(np.mean(losses))}
        if validation:
            scores = predict(model, valid_samples, validation, device)
            entry["validationMacroF1"] = float(f1_score([r["label"] for r in validation], scores >= 0, average="macro"))
            if entry["validationMacroF1"] > best_f1:
                best_f1 = entry["validationMacroF1"]
                best_state = {k: v.detach().cpu().clone() for k, v in peft.get_peft_model_state_dict(model).items()}
            else:
                history.append(entry)
                break
        history.append(entry)
    if best_state is not None:
        peft.set_peft_model_state_dict(model, best_state)
    model.save_pretrained(args.output / "adapter")
    tokenizer.save_pretrained(args.output / "adapter")
    receipt = {"model": manifest, "config": config, "device": device, "dtype": str(dtype),
        "versions": {"torch": torch.__version__, "transformers": transformers.__version__, "peft": peft.__version__},
        "documents": len(train), "segments": len(samples), "tokensPerEpoch": sum(len(s["ids"]) for s in samples),
        "charactersPerEpoch": sum(len(r["text"]) for r in train), "characterCoverage": 1.0,
        "documentCharacterLengths": [len(r["text"]) for r in train],
        "history": history, "elapsedSeconds": time.monotonic() - started,
        "status": "smoke-only-not-calibrated" if args.smoke_documents else "trained-pending-evaluation",
        "releaseGate": {"status": "blocked", "reasons": ["research-only-commercial-rights-unresolved"]}}
    (args.output / "training-receipt.json").write_text(json.dumps(receipt, indent=2))
    if args.smoke_documents:
        print(json.dumps(receipt, indent=2), flush=True)
        return
    calibration = load_split(args.data, "calibration")
    raw = predict(model, prepare(calibration, tokenizer, config["maxTokens"]), calibration, device)
    platt = LogisticRegression(C=1.0).fit(raw[:, None], [r["label"] for r in calibration])
    threshold = choose_threshold([r["label"] for r in calibration], platt.predict_proba(raw[:, None])[:, 1])
    joblib.dump({"platt": platt, "threshold": threshold}, args.output / "calibration.joblib")
    frozen = {"threshold": threshold, "thresholdSource": "calibration-only", "modelRevision": manifest["revision"],
              "files": {str(p.relative_to(args.output)): hashlib.sha256(p.read_bytes()).hexdigest()
                        for p in args.output.rglob("*") if p.is_file()}}
    (args.output / "frozen-before-test.json").write_text(json.dumps(frozen, indent=2))
    test = load_split(args.data, "test")
    seen = {r["groupId"] for r in train + calibration + validation}
    if seen & {r["groupId"] for r in test}:
        raise ValueError("Test group leakage")
    p = platt.predict_proba(predict(model, prepare(test, tokenizer, config["maxTokens"]), test, device)[:, None])[:, 1]
    result = {"test": metrics(test, p, threshold), "slices": slices(test, p, threshold)}
    result["releaseGate"] = release_gate(result["test"])
    (args.output / "test-results.json").write_text(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
