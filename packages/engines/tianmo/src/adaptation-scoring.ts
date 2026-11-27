/** Shared, deterministic selection policy. Missing evidence never changes weights. */
export const ADAPTATION_POLICY_VERSION = "tianmo-score-v1-20260913";
export interface EvidenceScore { value: number; low: number; high: number; missing: string[] }
export const clipScore = (n: number): number => Math.max(0, Math.min(100, n));
export function known(value: number): EvidenceScore {
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error("Score must be finite and within 0–100");
  return { value, low: value, high: value, missing: [] };
}
export function unknown(reason: string): EvidenceScore { return { value: 50, low: 0, high: 100, missing: [reason] }; }
export function weighted(parts: ReadonlyArray<readonly [EvidenceScore, number]>): EvidenceScore {
  if (Math.abs(parts.reduce((n, [, w]) => n + w, 0) - 1) > 1e-9 || parts.some(([, w]) => w < 0)) throw new Error("Weights must sum to one");
  return {
    value: parts.reduce((n, [s, w]) => n + s.value * w, 0),
    low: parts.reduce((n, [s, w]) => n + s.low * w, 0),
    high: parts.reduce((n, [s, w]) => n + s.high * w, 0),
    missing: [...new Set(parts.flatMap(([s]) => s.missing))],
  };
}
export function median(values: readonly number[]): number {
  if (!values.length) throw new Error("Median requires observations");
  const ordered = [...values].sort((a, b) => a - b), mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[mid]! : (ordered[mid - 1]! + ordered[mid]!) / 2;
}
export function medianEvidence(values: readonly EvidenceScore[], reason: string): EvidenceScore {
  if (!values.length) return unknown(reason);
  return { value: median(values.map(s => s.value)), low: median(values.map(s => s.low)), high: median(values.map(s => s.high)), missing: [...new Set(values.flatMap(s => s.missing))] };
}
export function percentile(value: number, samples: readonly number[]): number {
  if (!samples.length || !Number.isFinite(value) || samples.some(n => !Number.isFinite(n))) throw new Error("Percentile requires finite observations");
  return 100 * (samples.filter(n => n < value).length + samples.filter(n => n === value).length / 2) / samples.length;
}
export function rankScore(rank: number, sampleSize: number, complete: boolean): EvidenceScore {
  if (!complete || sampleSize < 15 || !Number.isInteger(rank) || rank < 1 || rank > sampleSize) return unknown("榜单不完整或样本不足15条");
  return known(100 * (sampleSize - rank) / (sampleSize - 1));
}
export function shrinkRating(rating: number, count: number, mean: number): number {
  if (![rating, count, mean].every(Number.isFinite) || count < 0) throw new Error("Invalid rating evidence");
  return (count * rating + 100 * mean) / (count + 100);
}
export const ADAPTATION_WEIGHTS = { D: .30, M: .20, X: .20, H: .15, O: .10, E: .05 } as const;
export type AdaptationDimensions = Record<keyof typeof ADAPTATION_WEIGHTS, EvidenceScore>;
export type AdaptationDecision = "eligible" | "needs_material" | "material_only" | "not_suitable";
export function scoreAdaptation(dimensions: AdaptationDimensions) {
  const parts = Object.entries(ADAPTATION_WEIGHTS).map(([key, weight]) => [dimensions[key as keyof AdaptationDimensions], weight] as const);
  const combined = weighted(parts);
  const contributions = Object.fromEntries(Object.entries(ADAPTATION_WEIGHTS).map(([key, weight]) => [key, dimensions[key as keyof AdaptationDimensions].value * weight])) as Record<keyof AdaptationDimensions, number>;
  const capped = contributions.D < 18 || contributions.X < 12;
  const score = capped ? Math.min(combined.value, 74) : combined.value;
  const low = capped ? Math.min(combined.low, 74) : combined.low;
  const high = capped ? Math.min(combined.high, 74) : combined.high;
  const coreUnknown = dimensions.D.missing.length > 0 || dimensions.X.missing.length > 0;
  const decision: AdaptationDecision = coreUnknown || (!capped && low < 75 && high >= 75)
    ? "needs_material" : low >= 75 ? "eligible" : score >= 60 ? "material_only" : "not_suitable";
  return { version: ADAPTATION_POLICY_VERSION, score, rawScore: combined.value, low, high, contributions, dimensions,
    decision, priority: decision === "eligible" && low >= 85, missing: combined.missing,
    reasons: capped ? ["故事潜力不足18/30或写法匹配不足12/20，封顶74分"] : [] };
}
export type AdaptationScore = ReturnType<typeof scoreAdaptation>;

export interface AdaptationRubric {
  conflict: number; agency: number; progression: number; emotion: number;
  mapping: number; expectation: number; length: number; platform: number;
  difference: number; hook: number;
}
export function contentDimensions(r: AdaptationRubric) {
  for (const n of Object.values(r)) if (!Number.isInteger(n) || n < 0 || n > 4) throw new Error("Rubric grades must be integers 0–4");
  return {
    D: known((10*r.conflict + 8*r.agency + 7*r.progression + 5*r.emotion)/1.2),
    X: known((8*r.mapping + 6*r.expectation + 4*r.length + 2*r.platform)/.8),
    O: known((6*r.difference + 4*r.hook)/.4),
  };
}
