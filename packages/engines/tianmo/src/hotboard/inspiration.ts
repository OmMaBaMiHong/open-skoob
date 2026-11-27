import { clusterTrendSignals, type TrendSignalCluster } from "../signal-cluster.js";
import { TrendSnapshotSchema, type RawTrendItem, type TrendSnapshot } from "../model.js";
import { hotboardItemToRawTrendItem } from "./trend-source.js";
import type { HotboardItem } from "./types.js";

export interface HotboardInspirationItem {
  readonly boardId: string;
  readonly item: HotboardItem;
}

export interface HotboardInspirationCheckpoint {
  readonly snapshot: TrendSnapshot;
  readonly clusters: ReadonlyArray<TrendSignalCluster>;
}

/**
 * 热榜条目 → 天魔既有「已聚类」检查点:把选中条目组装成 TrendSnapshot 并跑
 * clusterTrendSignals,让灵感直通完全复用现有魔改/实体审核/Seed 管线。
 */
export function buildHotboardInspirationCheckpoint(input: {
  readonly items: ReadonlyArray<HotboardInspirationItem>;
  readonly scheduledAt: string;
  readonly snapshotId: string;
}): HotboardInspirationCheckpoint {
  if (input.items.length === 0) throw new Error("Hotboard inspiration requires at least one item.");
  const rankByBoard = new Map<string, number>();
  const rawItems: RawTrendItem[] = [];
  for (const entry of input.items) {
    const rank = (rankByBoard.get(entry.boardId) ?? 0) + 1;
    rankByBoard.set(entry.boardId, rank);
    rawItems.push(hotboardItemToRawTrendItem(`hotboard:${entry.boardId}`, entry.item, rank, input.scheduledAt));
  }
  const snapshot = TrendSnapshotSchema.parse({
    id: input.snapshotId,
    scheduledAt: input.scheduledAt,
    items: rawItems,
    sourceHealth: [...rankByBoard.keys()].map((boardId) => ({
      sourceId: `hotboard:${boardId}`,
      status: "healthy" as const,
      latencyMs: 0,
      consecutiveFailures: 0,
    })),
    coverage: 1,
  });
  const clusters = clusterTrendSignals({ snapshot });
  if (clusters.length === 0) throw new Error("Hotboard inspiration produced no signal clusters.");
  return { snapshot, clusters };
}
