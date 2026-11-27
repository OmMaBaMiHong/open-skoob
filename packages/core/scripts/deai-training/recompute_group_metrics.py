"""Correct evaluation lineage without retraining or changing a frozen threshold."""
import argparse
import hashlib
import json
from pathlib import Path
import joblib
from dataset import load_split
from evaluate import metrics, release_gate, slices


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--frozen-run", type=Path, required=True)
    parser.add_argument("--original-data", type=Path, required=True)
    parser.add_argument("--corrected-data", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        raise SystemExit("Correction receipt already exists")
    frozen = json.loads((args.frozen_run / "frozen-before-test.json").read_text())
    artifact_path = args.frozen_run / "baseline.joblib"
    if hashlib.sha256(artifact_path.read_bytes()).hexdigest() != frozen["artifactSha256"]:
        raise ValueError("Frozen artifact has changed")
    artifact = joblib.load(artifact_path)
    old_test = {r["id"]: r for r in load_split(args.original_data, "test")}
    corrected = load_split(args.corrected_data, "test")
    if any(r["id"] not in old_test or r["sha256"] != old_test[r["id"]]["sha256"] for r in corrected):
        raise ValueError("Correction may only regroup/subset existing test texts")
    p = artifact["platt"].predict_proba(artifact["model"].decision_function(
        artifact["vectorizer"].transform([r["text"] for r in corrected]))[:, None])[:, 1]
    result = {"purpose": "official-test-lineage-correction; same model/Platt/threshold; not a fresh independent test",
              "frozenArtifactSha256": frozen["artifactSha256"], "threshold": artifact["threshold"],
              "corpusManifest": json.loads((args.corrected_data / "corpus-manifest.json").read_text()),
              "test": metrics(corrected, p, artifact["threshold"]), "testSlices": slices(corrected, p, artifact["threshold"])}
    result["releaseGate"] = release_gate(result["test"])
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({"test": result["test"], "releaseGate": result["releaseGate"]}, indent=2))


if __name__ == "__main__":
    main()
