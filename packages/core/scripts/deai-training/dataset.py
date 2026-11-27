"""Research corpus import. Source provenance gaps block commercial release."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re
import subprocess
import unicodedata

HERE = Path(__file__).resolve().parent
VERSION = "deai-corpus-v2-official-lineage"


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalized(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text))


class Groups:
    def __init__(self, count):
        self.parent = list(range(count))

    def root(self, i):
        while self.parent[i] != i:
            self.parent[i] = self.parent[self.parent[i]]
            i = self.parent[i]
        return i

    def join(self, a, b):
        a, b = self.root(a), self.root(b)
        self.parent[max(a, b)] = min(a, b)


def near_duplicate_pairs(texts, threshold=0.85):
    """MinHash candidate retrieval, then exact character-shingle Jaccard.

    This is an approximate audit, not proof of semantic independence. 32 hashes,
    8 bands of 4; identical texts are handled separately without approximation.
    """
    import numpy as np
    buckets = defaultdict(list)
    shingle_sets = []
    prime = np.uint64(4294967291)
    rng = np.random.default_rng(20260910)
    a = rng.integers(1, int(prime), size=32, dtype=np.uint64)
    b = rng.integers(0, int(prime), size=32, dtype=np.uint64)
    for i, text in enumerate(texts):
        text = normalized(text)
        shingles = {hashlib.blake2s(text[j:j + 5].encode(), digest_size=4).digest()
                    for j in range(max(1, len(text) - 4))}
        shingle_sets.append(shingles)
        values = np.fromiter((int.from_bytes(x, "little") for x in shingles), dtype=np.uint64)
        signature = ((values[:, None] * a + b) % prime).min(axis=0)
        candidates = set()
        for band in range(8):
            key = (band, signature[band * 4:band * 4 + 4].tobytes())
            candidates.update(buckets[key])
            buckets[key].append(i)
        for other in candidates:
            old = shingle_sets[other]
            if len(old & shingles) / len(old | shingles) >= threshold:
                yield other, i


def assign_splits(rows, near_pairs=()):
    """Connect all known provenance, exact copies and near copies before split.

    Official dev/test stay official. Any connected group across official splits
    is quarantined, rather than silently leaking a rewritten source into train.
    """
    groups = Groups(len(rows))
    seen = {}
    for i, row in enumerate(rows):
        for field in ["groupId", "authorId", "bookId", "promptFamily", "parentId", "normalizedHash"]:
            value = row.get(field)
            if not value:
                continue
            key = (field, value)
            if key in seen:
                groups.join(i, seen[key])
            else:
                seen[key] = i
    for a, b in near_pairs:
        groups.join(a, b)
    members = defaultdict(list)
    for i in range(len(rows)):
        members[groups.root(i)].append(i)
    output, quarantined = [], []
    for indices in members.values():
        splits = {rows[i]["officialSplit"] for i in indices}
        labels_by_text = defaultdict(set)
        for i in indices:
            labels_by_text[rows[i]["normalizedHash"]].add(rows[i]["label"])
        conflict = any(len(labels) > 1 for labels in labels_by_text.values())
        reason = "cross-official-split-connected-group" if len(splits) > 1 else "conflicting-labels" if conflict else None
        group_id = digest("|".join(sorted(rows[i]["id"] for i in indices)))
        # Calibration uses only a group-isolated 20% of official train; dev is
        # validation-only, test is never consulted to select a threshold.
        original = next(iter(splits))
        split = ("calibration" if int(group_id[:8], 16) % 5 == 0 else "train") if original == "train" else original
        unique = set()
        for i in indices:
            row = dict(rows[i], groupId=group_id, split=split)
            if reason:
                quarantined.append(dict(row, quarantineReason=reason))
            elif original == "train" and row["normalizedHash"] in unique:
                quarantined.append(dict(row, quarantineReason="within-train-exact-duplicate"))
            else:
                unique.add(row["normalizedHash"])
                output.append(row)
    return output, quarantined


def import_nlpcc(source, output):
    manifest = json.loads((HERE / "model-manifest.json").read_text())["dataset"]
    actual_revision = subprocess.check_output(["git", "-C", str(source), "rev-parse", "HEAD"], text=True).strip()
    if actual_revision != manifest["revision"]:
        raise ValueError("Dataset checkout does not match pinned revision")
    rows, input_hashes = [], {}
    for filename, split in [("train.json", "train"), ("dev.json", "validation"), ("test_with_label.json", "test")]:
        path = source / "data" / filename
        raw = path.read_bytes()
        input_hashes[filename] = hashlib.sha256(raw).hexdigest()
        data = json.loads(raw)
        # At the pinned source revision, every domain contains N human texts
        # and N outputs from each generator, in corresponding source order:
        # interleaved human/GPT4o, followed by GLM and Qwen blocks. Conservatively
        # connect same-domain ordinals across models. This is inferred grouping,
        # not verified prompt metadata; the release gate remains blocked.
        counts = Counter((row.get("source"), row.get("model")) for row in data)
        ordinals = Counter()
        aligned = split == "train" and all(
            count == counts[(domain, "human")] for (domain, _), count in counts.items())
        for i, row in enumerate(data):
            text = row["text"]
            label = int(row["label"])
            if not text.strip() or label not in (0, 1):
                raise ValueError(f"Invalid row {filename}:{i}")
            key = (row.get("source"), row.get("model"))
            ordinal = ordinals[key]
            ordinals[key] += 1
            pair = f"{key[0]}:{ordinal}" if aligned else None
            scenario = "unspecified"
            if split == "test":
                source_id = int(row["id"])
                # Official documentation: each following 1000-row block is a
                # transformation of IDs 3001..4000, in the same ID order. Input
                # JSON itself is shuffled, so array position must not be used.
                base_id = source_id if source_id <= 4000 else 3001 + (source_id - 4001) % 1000
                pair = f"official-test-origin:{base_id}"
                scenario = "normal" if source_id <= 4000 else "mixed" if source_id <= 5000 else "paraphrase" if source_id <= 6000 else "perturbation" if source_id <= 7000 else "length-variant"
            rows.append({
                "id": f"nlpcc2025:{split}:{row.get('id', i)}", "text": text,
                "label": label, "groupId": f"inferred-pair:{pair}" if pair else digest(normalized(text)),
                "authorId": None, "bookId": None, "promptFamily": None, "parentId": None,
                "groupEvidence": "official-test-id-lineage" if split == "test" else "source-ordinal-across-generators-inferred" if pair else "text-hash-only",
                "source": manifest["id"], "sourceRevision": manifest["revision"],
                "domain": row.get("source", "STORAL-creative-writing" if split == "test" else "unspecified"),
                "generator": row.get("model", "DeepSeek-V3" if split == "test" and label else None),
                "transform": scenario, "sha256": digest(text), "normalizedHash": digest(normalized(text)),
                "license": manifest["license"], "rightsStatus": manifest["rightsStatus"],
                "officialSplit": split,
            })
    print(f"Auditing {len(rows)} rows for exact and near duplicates", flush=True)
    pairs = list(near_duplicate_pairs([row["text"] for row in rows]))
    clean, quarantine = assign_splits(rows, pairs)
    output.mkdir(parents=True, exist_ok=True)
    for split in ["train", "calibration", "validation", "test"]:
        with (output / f"{split}.jsonl").open("w") as f:
            for row in clean:
                if row["split"] == split:
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
    with (output / "quarantine.jsonl").open("w") as f:
        for row in quarantine:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
    summary = {
        "version": VERSION, "source": manifest, "inputHashes": input_hashes,
        "inputRows": len(rows), "retainedRows": len(clean), "nearDuplicatePairs": len(pairs),
        "quarantineReasons": dict(Counter(row["quarantineReason"] for row in quarantine)),
        "splits": {split: {"rows": sum(r["split"] == split for r in clean),
                           "human": sum(r["split"] == split and r["label"] == 0 for r in clean),
                           "ai": sum(r["split"] == split and r["label"] == 1 for r in clean),
                           "groups": len({r["groupId"] for r in clean if r["split"] == split})}
                   for split in ["train", "calibration", "validation", "test"]},
        "limitations": ["Author/book/prompt identifiers unavailable; independence is not certified",
                        "Near-duplicate retrieval is approximate and does not detect all paraphrases",
                        "Official evaluation rows with cross-split leakage are quarantined; metrics are on filtered corpus",
                        "Research benchmark is not representative of modern authorized novels"],
        "commercialRelease": "blocked",
    }
    (output / "corpus-manifest.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2))
    print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)


def load_split(directory, split):
    rows = [json.loads(line) for line in (Path(directory) / f"{split}.jsonl").read_text().splitlines()]
    if any(row["split"] != split for row in rows):
        raise ValueError("Split metadata does not match filename")
    return rows


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    import_nlpcc(args.source, args.output)
