"""Evaluate every supplied chapter against the existing frozen lexical detector.

No fitting, threshold selection, network calls or manuscript uploads. Results
include every input character, chapter-level and whole-book-group false alarms.
"""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import time
import joblib
import numpy as np
from evaluate import wilson, cluster_false_positive_interval


def iter_batches(path, size=32):
    batch = []
    characters = 0
    with path.open() as stream:
        for line in stream:
            row = json.loads(line)
            if row["label"] != 0 or row["split"] != "new-human-ood-test":
                raise ValueError("Expected new human-only test, not training data")
            batch.append(row)
            characters += len(row["text"])
            if len(batch) >= size or characters >= 500000:
                yield batch
                batch, characters = [], 0
    if batch:
        yield batch


def slice_cluster_intervals(predictions_path):
    grouped = defaultdict(lambda: defaultdict(lambda: [0, 0]))
    with predictions_path.open() as stream:
        for line in stream:
            row = json.loads(line)
            # user-human:<whole-book-sha256>:<chapter index>
            book = row["id"].split(":")[1]
            length = row["characters"]
            band = "lt1000" if length < 1000 else "1000to1999" if length < 2000 else "2000to3000" if length <= 3000 else "gt3000"
            for key in [band, "kind:" + row["kind"]]:
                grouped[key][book][0] += int(row["predictedAi"])
                grouped[key][book][1] += 1
    return {key: cluster_false_positive_interval(list(books.values())) for key, books in grouped.items()}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--frozen-run", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if (args.output / "novel-test-results.json").exists():
        raise SystemExit("This test run is already recorded; do not tune and relabel it independent")
    args.output.mkdir(parents=True, exist_ok=True)
    frozen = json.loads((args.frozen_run / "frozen-before-test.json").read_text())
    artifact_path = args.frozen_run / "baseline.joblib"
    if hashlib.sha256(artifact_path.read_bytes()).hexdigest() != frozen["artifactSha256"]:
        raise ValueError("Frozen artifact changed")
    artifact = joblib.load(artifact_path)
    threshold = artifact["threshold"]
    # Persist provenance before reading any new test document.
    (args.output / "frozen-before-new-test.json").write_text(json.dumps({
        "artifactSha256": frozen["artifactSha256"], "threshold": threshold,
        "sourceRun": str(args.frozen_run), "trainingOnTheseNovels": False,
    }, indent=2))
    manifest = json.loads((args.data / "novel-manifest.json").read_text())
    books = defaultdict(lambda: {"units": 0, "falsePositives": 0, "characters": 0,
                                 "chapterUnits": 0, "chapterFalsePositives": 0, "maxProbability": 0.0})
    slices = defaultdict(lambda: {"units": 0, "falsePositives": 0, "characters": 0})
    count, characters, fp, chapter_count, chapter_fp = 0, 0, 0, 0, 0
    started = time.monotonic()
    with (args.output / "chapter-predictions.jsonl").open("w") as output:
        for rows in iter_batches(args.data / "human-novels.jsonl"):
            x = artifact["vectorizer"].transform([r["text"] for r in rows])
            probabilities = artifact["platt"].predict_proba(artifact["model"].decision_function(x)[:, None])[:, 1]
            if not np.isfinite(probabilities).all():
                raise ValueError("Non-finite prediction")
            for row, probability in zip(rows, probabilities):
                length = len(row["text"])
                prediction = bool(probability >= threshold)
                book = books[row["bookId"]]
                book.update(bookTitle=row["bookTitle"])
                book["units"] += 1
                book["falsePositives"] += int(prediction)
                book["characters"] += length
                book["maxProbability"] = max(book["maxProbability"], float(probability))
                count += 1
                characters += length
                fp += int(prediction)
                if row["kind"] == "chapter":
                    chapter_count += 1
                    chapter_fp += int(prediction)
                    book["chapterUnits"] += 1
                    book["chapterFalsePositives"] += int(prediction)
                band = "lt1000" if length < 1000 else "1000to1999" if length < 2000 else "2000to3000" if length <= 3000 else "gt3000"
                for key in [band, "kind:" + row["kind"]]:
                    slices[key]["units"] += 1
                    slices[key]["falsePositives"] += int(prediction)
                    slices[key]["characters"] += length
                output.write(json.dumps({"id": row["id"], "bookTitle": row["bookTitle"], "kind": row["kind"],
                    "startChar": row["startChar"], "endChar": row["endChar"], "characters": length,
                    "experimentalProbability": float(probability), "predictedAi": prediction,
                    "frozenThreshold": threshold}, ensure_ascii=False) + "\n")
            if count % 320 == 0:
                print(f"Analyzed {count} units / {characters} characters", flush=True)
    if characters != manifest["characters"] or count != manifest["units"]:
        raise ValueError("Whole-corpus coverage mismatch")
    for book in books.values():
        book["chapterFalsePositiveRate"] = book["chapterFalsePositives"] / book["chapterUnits"] if book["chapterUnits"] else None
    for value in slices.values():
        value["falsePositiveRate"] = value["falsePositives"] / value["units"]
    book_fp = sum(b["chapterFalsePositives"] > 0 for b in books.values())
    result = {"purpose": "new user-confirmed-human OOD test; existing frozen baseline, no retraining",
              "artifactSha256": frozen["artifactSha256"], "threshold": threshold,
              "books": list(books.values()), "bookGroups": len(books), "bookGroupsWithAnyChapterFalsePositive": book_fp,
              "bookGroupAnyFalsePositiveWilson95": wilson(book_fp, len(books)),
              "chapterFprClusterBootstrap": cluster_false_positive_interval(
                  [(b["chapterFalsePositives"], b["chapterUnits"]) for b in books.values()]),
              "units": count, "characters": characters, "characterCoverage": 1.0,
              "falsePositives": fp, "unitFalsePositiveRate": fp / count,
              "chapters": chapter_count, "chapterFalsePositives": chapter_fp,
              "chapterFalsePositiveRate": chapter_fp / chapter_count if chapter_count else None,
              "slices": dict(slices), "elapsedSeconds": time.monotonic() - started,
              "aiRecall": None, "accuracy": None, "limitations": manifest["limitations"],
              "releaseGate": {"status": "blocked", "reasons": ["human-only-test-cannot-estimate-recall",
                  "fewer-than-200-independent-book-groups", "author-identities-unverified", "commercial-training-rights-unspecified"]}}
    result["sliceChapterFprClusterBootstrap"] = slice_cluster_intervals(args.output / "chapter-predictions.jsonl")
    if result["chapterFprClusterBootstrap"]["interval95"][1] > 0.01:
        result["releaseGate"]["reasons"].append("chapter-fpr-cluster-upper95-exceeds-1pct")
    (args.output / "novel-test-results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({k: result[k] for k in ["bookGroups", "chapters", "characters", "chapterFalsePositiveRate", "slices", "elapsedSeconds", "releaseGate"]}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
