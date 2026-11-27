import { createHash } from "node:crypto";
import { z } from "zod";
import type { RawTrendItem, TrendSnapshot } from "./model.js";

export const TrendSignalScoreSchema = z.object({
  freshness: z.number().min(0).max(1),
  rankMomentum: z.number().min(0).max(1),
  engagementGrowth: z.number().min(0).max(1),
  crossSourceSpread: z.number().min(0).max(1),
  persistence: z.number().min(0).max(1),
  dramaticPotential: z.number().min(0).max(1),
  duplicatePenalty: z.number().min(0).max(1),
  total: z.number().min(0).max(1),
}).strict();
export type TrendSignalScore = z.infer<typeof TrendSignalScoreSchema>;

export const TrendSignalClusterSchema = z.object({
  id: z.string().min(1),
  trendSnapshotId: z.string().min(1),
  title: z.string().min(1),
  itemIds: z.array(z.string().min(1)).min(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  score: TrendSignalScoreSchema,
}).strict();
export type TrendSignalCluster = z.infer<typeof TrendSignalClusterSchema>;

export function clusterTrendSignals(input: {
  readonly snapshot: TrendSnapshot;
  readonly previousSnapshots?: ReadonlyArray<TrendSnapshot>;
}): ReadonlyArray<TrendSignalCluster> {
  const groups: RawTrendItem[][] = [];
  for (const item of input.snapshot.items) {
    const group = groups.find((candidate) => titleSimilarity(candidate[0]!.title, item.title) >= 0.55);
    if (group) group.push(item);
    else groups.push([item]);
  }
  const sourceCount = Math.max(1, new Set(input.snapshot.sourceHealth.map((health) => health.sourceId)).size);
  return groups.map((items) => {
    const sourceIds = [...new Set(items.map((item) => item.sourceId))].sort();
    const itemIds = items.map((item) => item.id).sort();
    const score = scoreCluster(items, input.snapshot, input.previousSnapshots ?? [], sourceCount);
    return {
      id: `signal:${createHash("sha256").update(`${input.snapshot.id}\n${itemIds.join("\n")}`).digest("hex").slice(0, 24)}`,
      trendSnapshotId: input.snapshot.id,
      title: representativeTitle(items),
      itemIds,
      sourceIds,
      score,
    };
  }).sort((left, right) => right.score.total - left.score.total || left.id.localeCompare(right.id));
}

function scoreCluster(
  items: ReadonlyArray<RawTrendItem>,
  snapshot: TrendSnapshot,
  previousSnapshots: ReadonlyArray<TrendSnapshot>,
  sourceCount: number,
): TrendSignalScore {
  const freshness = average(items.map((item) => {
    const observed = item.publishedAt ?? item.capturedAt;
    const ageHours = Math.max(0, Date.parse(snapshot.scheduledAt) - Date.parse(observed)) / 3_600_000;
    return clamp(1 - ageHours / 72);
  }));
  const previousItems = previousSnapshots.flatMap((previous) => previous.items);
  const rankMomentum = average(items.map((item) => {
    const previous = previousMatch(item, previousItems);
    if (!previous?.rank || !item.rank) return 0;
    return clamp((previous.rank - item.rank) / previous.rank);
  }));
  const engagementGrowth = average(items.map((item) => {
    const previous = previousMatch(item, previousItems);
    if (previous?.heat === undefined || item.heat === undefined || item.heat <= previous.heat) return 0;
    return clamp((item.heat - previous.heat) / Math.max(item.heat, previous.heat, 1));
  }));
  const crossSourceSpread = clamp(new Set(items.map((item) => item.sourceId)).size / sourceCount);
  const persistence = previousSnapshots.length === 0
    ? 0
    : average(items.map((item) => previousSnapshots.filter((snapshotValue) => snapshotValue.items.some((candidate) => isSameSignal(item, candidate))).length / previousSnapshots.length));
  const dramaticPotential = average(items.map((item) => dramaticScore(`${item.title} ${item.summary}`)));
  const duplicatePenalty = 1 - new Set(items.map((item) => item.contentSha256)).size / items.length;
  const total = clamp(
    freshness * 0.2
      + rankMomentum * 0.15
      + engagementGrowth * 0.15
      + crossSourceSpread * 0.2
      + persistence * 0.1
      + dramaticPotential * 0.2
      - duplicatePenalty * 0.2,
  );
  return mapScore({ freshness, rankMomentum, engagementGrowth, crossSourceSpread, persistence, dramaticPotential, duplicatePenalty, total });
}

function previousMatch(item: RawTrendItem, previousItems: ReadonlyArray<RawTrendItem>): RawTrendItem | undefined {
  return previousItems.find((candidate) => candidate.sourceId === item.sourceId && isSameSignal(item, candidate));
}

function isSameSignal(left: RawTrendItem, right: RawTrendItem): boolean {
  return left.sourceUrl === right.sourceUrl || titleSimilarity(left.title, right.title) >= 0.7;
}

function representativeTitle(items: ReadonlyArray<RawTrendItem>): string {
  return [...items].sort((left, right) => (left.rank ?? Number.MAX_SAFE_INTEGER) - (right.rank ?? Number.MAX_SAFE_INTEGER) || left.title.localeCompare(right.title))[0]!.title;
}

function titleSimilarity(left: string, right: string): number {
  const leftTokens = bigrams(normalizeTitle(left));
  const rightTokens = bigrams(normalizeTitle(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) return normalizeTitle(left) === normalizeTitle(right) ? 1 : 0;
  const intersection = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return intersection / (leftTokens.size + rightTokens.size - intersection);
}

function normalizeTitle(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s的之]/gu, "");
}

function bigrams(value: string): ReadonlySet<string> {
  if (value.length < 2) return new Set(value ? [value] : []);
  const tokens = new Set<string>();
  for (let index = 0; index < value.length - 1; index += 1) tokens.add(value.slice(index, index + 2));
  return tokens;
}

function dramaticScore(value: string): number {
  const signals = ["争", "危机", "规则", "继承", "冲突", "背叛", "失踪", "突变", "反转", "秘密"];
  return clamp(signals.filter((signal) => value.includes(signal)).length / 4);
}

function average(values: ReadonlyArray<number>): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function mapScore(score: TrendSignalScore): TrendSignalScore {
  return {
    freshness: round(score.freshness),
    rankMomentum: round(score.rankMomentum),
    engagementGrowth: round(score.engagementGrowth),
    crossSourceSpread: round(score.crossSourceSpread),
    persistence: round(score.persistence),
    dramaticPotential: round(score.dramaticPotential),
    duplicatePenalty: round(score.duplicatePenalty),
    total: round(score.total),
  };
}

function round(value: number): number {
  return Number(value.toFixed(6));
}
