"""Frozen-threshold evaluation. Never chooses a threshold from test labels."""
from collections import defaultdict
import math
import numpy as np
from sklearn.metrics import (average_precision_score, brier_score_loss, confusion_matrix,
                             f1_score, roc_auc_score)


def wilson(successes, total, z=1.959963984540054):
    if total == 0:
        return [0.0, 1.0]
    p = successes / total
    den = 1 + z * z / total
    center = (p + z * z / (2 * total)) / den
    half = z * math.sqrt(p * (1 - p) / total + z * z / (4 * total * total)) / den
    return [max(0.0, center - half), min(1.0, center + half)]


def cluster_false_positive_interval(group_counts, resamples=2000, seed=20260910):
    """Resample entire sources; estimate row/chapter FPR, not any-error risk.

    group_counts contains (false_positives, human_rows) for each independent
    source. A zero-error bootstrap is degenerate, so keep an explicit separate
    conservative zero-error source guard instead of claiming certain zero risk.
    """
    counts = np.asarray([(fp, total) for fp, total in group_counts if total], dtype=float)
    if len(counts) < 2:
        return {"interval95": [0.0, 1.0], "groups": len(counts), "resamples": 0,
                "seed": seed, "zeroErrorSourceGuardUpper95": 1.0}
    rng = np.random.default_rng(seed)
    rates = []
    # Bounded batches avoid allocating resamples * 20,000 groups at once.
    for start in range(0, resamples, 100):
        selected = rng.integers(0, len(counts), size=(min(100, resamples - start), len(counts)))
        totals = counts[selected].sum(axis=1)
        rates.extend((totals[:, 0] / totals[:, 1]).tolist())
    interval = [float(x) for x in np.quantile(rates, [0.025, 0.975])]
    return {"interval95": interval, "groups": len(counts), "resamples": resamples, "seed": seed,
            "zeroErrorSourceGuardUpper95": wilson(0, len(counts))[1] if counts[:, 0].sum() == 0 else None,
            "method": "percentile cluster bootstrap; resample whole sources including all retained human rows"}


def choose_threshold(calibration_labels, calibration_probabilities, target_fpr=0.01):
    human = np.sort(np.asarray(calibration_probabilities)[np.asarray(calibration_labels) == 0])
    if not len(human):
        raise ValueError("Calibration requires human samples")
    allowed = int(len(human) * target_fpr)
    # Strictly greater than this human quantile, including tied scores.
    return float(np.nextafter(human[max(0, len(human) - allowed - 1)], np.inf))


def metrics(rows, probabilities, threshold):
    y = np.asarray([r["label"] for r in rows])
    p = np.asarray(probabilities, dtype=float)
    if len(y) != len(p) or not len(y) or not np.isfinite(p).all() or (p < 0).any() or (p > 1).any():
        raise ValueError("Invalid probabilities")
    pred = p >= threshold
    tn, fp, fn, tp = confusion_matrix(y, pred, labels=[0, 1]).ravel()
    fpr = float(fp / (tn + fp)) if tn + fp else None
    recall = float(tp / (tp + fn)) if tp + fn else None
    ece = 0.0
    for lower in np.linspace(0, 0.9, 10):
        mask = (p >= lower) & (p < lower + 0.1 if lower < 0.89 else p <= 1)
        if mask.any():
            ece += mask.mean() * abs(p[mask].mean() - y[mask].mean())
    human_groups = defaultdict(list)
    for row, predicted in zip(rows, pred):
        if row["label"] == 0:
            human_groups[row["groupId"]].append(bool(predicted))
    # A human group is a false positive if ANY of its retained variants is
    # called AI. This is conservative, and avoids treating duplicates as IID.
    group_fp = sum(any(v) for v in human_groups.values())
    return {
        "rows": len(rows), "humanRows": int(tn + fp), "aiRows": int(tp + fn),
        "groups": len({r["groupId"] for r in rows}), "threshold": threshold,
        "auroc": float(roc_auc_score(y, p)) if len(set(y)) == 2 else None,
        "auprc": float(average_precision_score(y, p)) if (y == 1).any() else None,
        "macroF1": float(f1_score(y, pred, average="macro", zero_division=0)),
        "brier": float(brier_score_loss(y, p)), "ece10": float(ece),
        "confusion": {"tn": int(tn), "fp": int(fp), "fn": int(fn), "tp": int(tp)},
        "falsePositiveRate": fpr, "aiRecall": recall,
        "humanGroupFalsePositives": group_fp, "humanGroups": len(human_groups),
        "humanGroupAnyFalsePositiveWilson95": wilson(group_fp, len(human_groups)),
        "humanChapterFprClusterBootstrap": cluster_false_positive_interval(
            [(sum(values), len(values)) for values in human_groups.values()]),
        "precisionAtAiPrevalence": {str(base): (base * recall / (base * recall + (1 - base) * fpr)
                                              if recall is not None and fpr is not None and base * recall + (1 - base) * fpr else None)
                                   for base in [0.1, 0.5, 0.9]},
        "coverage": 1.0, "abstentionRate": 0.0,
        "coverageMeaning": "every character used by vectorizer or all neural segments aggregated; no tokenizer truncation",
    }


def release_gate(test_metrics, rights_cleared=False, novel_holdout_verified=False, capacity_verified=False, required_slices=None):
    reasons = []
    if not rights_cleared:
        reasons.append("commercial-dataset-rights-unresolved")
    if not novel_holdout_verified:
        reasons.append("independent-author-book-generator-novel-holdout-missing")
    if not capacity_verified:
        reasons.append("production-capacity-unverified")
    if test_metrics.get("humanRows", 0) < 2000:
        reasons.append("fewer-than-2000-human-documents")
    if test_metrics["humanGroups"] < 200:
        reasons.append("fewer-than-200-independent-human-source-groups")
    interval = test_metrics.get("humanChapterFprClusterBootstrap")
    if not interval:
        reasons.append("chapter-fpr-cluster-interval-missing")
    elif max(interval["interval95"][1], interval.get("zeroErrorSourceGuardUpper95") or 0) > 0.01:
        reasons.append("chapter-fpr-upper95-or-zero-error-source-guard-exceeds-1pct")
    if test_metrics["aiRecall"] is None or test_metrics["aiRecall"] < 0.9:
        reasons.append("ai-recall-below-90pct")
    if not required_slices:
        reasons.append("required-novel-domain-length-slice-evidence-missing")
    else:
        for name, evidence in required_slices.items():
            if evidence.get("humanRows", 0) < 300:
                reasons.append(f"slice:{name}:fewer-than-300-human-documents")
            interval = evidence.get("humanChapterFprClusterBootstrap")
            if not interval or max(interval["interval95"][1], interval.get("zeroErrorSourceGuardUpper95") or 0) > 0.01:
                reasons.append(f"slice:{name}:chapter-fpr-upper95-or-zero-error-source-guard-exceeds-1pct")
    return {"status": "blocked" if reasons else "passed", "reasons": reasons}


def slices(rows, probabilities, threshold):
    result = {}
    for name, select in {
        "chars-lt1000": lambda r: len(r["text"]) < 1000,
        "chars-1000to1999": lambda r: 1000 <= len(r["text"]) < 2000,
        "chars-2000to3000": lambda r: 2000 <= len(r["text"]) <= 3000,
        "chars-gt3000": lambda r: len(r["text"]) > 3000,
        **{f"domain:{domain}": lambda r, domain=domain: r["domain"] == domain for domain in {r["domain"] for r in rows}},
    }.items():
        indices = [i for i, row in enumerate(rows) if select(row)]
        result[name] = metrics([rows[i] for i in indices], [probabilities[i] for i in indices], threshold) if indices else {"rows": 0, "status": "missing"}
    return result
