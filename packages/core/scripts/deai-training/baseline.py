"""Actual full-text TF-IDF baseline, independent calibration and frozen test."""
import argparse
import hashlib
import json
from pathlib import Path
import time
import joblib
import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import LogisticRegression
from dataset import load_split
from evaluate import choose_threshold, metrics, release_gate, slices


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if (args.output / "test-results.json").exists():
        raise SystemExit("Test already opened for this run. Use a new version and new frozen acceptance set; do not tune on this test.")
    args.output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    train, calibration = load_split(args.data, "train"), load_split(args.data, "calibration")
    if {r["groupId"] for r in train} & {r["groupId"] for r in calibration}:
        raise ValueError("Training/calibration group leakage")
    vectorizer = TfidfVectorizer(analyzer="char", ngram_range=(2, 4), max_features=100000,
                                 min_df=3, sublinear_tf=True, dtype=np.float32)
    print(f"Training full-text baseline: {len(train)} documents", flush=True)
    x = vectorizer.fit_transform([r["text"] for r in train])
    model = LogisticRegression(C=1.0, max_iter=500, class_weight="balanced", solver="liblinear", random_state=20260910)
    model.fit(x, [r["label"] for r in train])
    raw = model.decision_function(vectorizer.transform([r["text"] for r in calibration]))
    platt = LogisticRegression(C=1.0, solver="lbfgs", random_state=20260910)
    platt.fit(raw[:, None], [r["label"] for r in calibration])
    calibrated = platt.predict_proba(raw[:, None])[:, 1]
    threshold = choose_threshold([r["label"] for r in calibration], calibrated)
    artifact = args.output / "baseline.joblib"
    joblib.dump({"vectorizer": vectorizer, "model": model, "platt": platt, "threshold": threshold}, artifact)
    frozen = {
        "algorithm": "char-2to4-tfidf100k-logreg-C1-balanced-platt-v1",
        "seed": 20260910, "threshold": threshold,
        "artifactSha256": hashlib.sha256(artifact.read_bytes()).hexdigest(),
        "thresholdSource": "calibration-only-target-empirical-human-fpr1pct",
        "calibrationMetrics": metrics(calibration, calibrated, threshold),
        "corpusManifest": json.loads((args.data / "corpus-manifest.json").read_text()),
    }
    (args.output / "frozen-before-test.json").write_text(json.dumps(frozen, ensure_ascii=False, indent=2))
    seen_groups = {r["groupId"] for r in train + calibration}
    results = dict(frozen)
    for split in ["validation", "test"]:
        rows = load_split(args.data, split)
        if seen_groups & {r["groupId"] for r in rows}:
            raise ValueError(f"Leakage into {split}")
        seen_groups.update(r["groupId"] for r in rows)
        p = platt.predict_proba(model.decision_function(vectorizer.transform([r["text"] for r in rows]))[:, None])[:, 1]
        results[split] = metrics(rows, p, threshold)
        results[split + "Slices"] = slices(rows, p, threshold)
    results["releaseGate"] = release_gate(results["test"])
    results["elapsedSeconds"] = time.monotonic() - started
    results["limitations"] = ["Research-only lexical baseline; no claim of novel-domain accuracy",
                               "Public labels/provenance are not independently author-verified",
                               "No commercial deployment or database configuration mutation"]
    (args.output / "test-results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print(json.dumps({k: results[k] for k in ["validation", "test", "releaseGate", "elapsedSeconds"]}, indent=2), flush=True)


if __name__ == "__main__":
    main()
