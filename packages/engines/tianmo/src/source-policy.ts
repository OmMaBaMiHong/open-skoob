import type { TrendFetchContext, RawTrendItem } from "./model.js";
import type { TrendSource } from "./source.js";

export type TrendSourceTier = "official-api" | "official-feed" | "rsshub" | "static-html" | "crawlee" | "hotboard";

const TIER_ORDER: Readonly<Record<TrendSourceTier, number>> = {
  "official-api": 0,
  hotboard: 0,
  "official-feed": 1,
  rsshub: 2,
  "static-html": 3,
  crawlee: 4,
};

export interface TrendSourceCandidate {
  readonly id: string;
  readonly tier: TrendSourceTier;
  readonly source: TrendSource;
}

/** Selects the first usable source while preserving a deterministic priority order. */
export class PrioritizedTrendSource implements TrendSource {
  readonly id: string;
  private readonly candidates: ReadonlyArray<TrendSourceCandidate>;

  constructor(options: { readonly sourceId: string; readonly candidates: ReadonlyArray<TrendSourceCandidate> }) {
    if (options.candidates.length === 0) throw new Error("PrioritizedTrendSource requires at least one candidate.");
    const ids = new Set<string>();
    for (const candidate of options.candidates) {
      if (ids.has(candidate.id)) throw new Error(`Duplicate trend source candidate ${candidate.id}.`);
      ids.add(candidate.id);
    }
    this.id = options.sourceId;
    // 排序: 按 tier(官方 feed 优先);同 tier 保持配置顺序(不按 id 重排——
    // 配置里的候选顺序即优先级,中文源(google-news-cn)放第一位即可优先)。
    this.candidates = [...options.candidates].sort((left, right) =>
      TIER_ORDER[left.tier] - TIER_ORDER[right.tier],
    );
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    const failures: string[] = [];
    for (const candidate of this.candidates) {
      try {
        const items = [...await candidate.source.fetch(context)];
        if (items.length > 0) return items;
      } catch (error) {
        failures.push(`${candidate.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(`All prioritized trend sources failed for ${this.id}: ${failures.join("; ")}`);
    }
    return [];
  }
}
