import { createHash } from "node:crypto";
import type { RawTrendItem, TrendFetchContext } from "../model.js";
import type { TrendSource } from "../source.js";
import { getHotboardSource } from "./registry.js";
import { HotboardService } from "./service.js";
import type { HotboardItem } from "./types.js";

/**
 * 把热榜平台包成 TrendSource,让 hotboard 源进入既有采集管线
 * (collectTrendSources → 信号聚类 → 魔改 → 故事 Seed)。
 * 共享传入的 HotboardService 时会复用其 TTL 缓存,避免与热榜页重复抓上游。
 */
export class HotboardTrendSource implements TrendSource {
  readonly id: string;
  private readonly boardId: string;
  private readonly service: HotboardService;

  constructor(options: { readonly sourceId: string; readonly boardId: string; readonly service?: HotboardService }) {
    if (!getHotboardSource(options.boardId)) {
      throw new Error(`Unknown hotboard board ${options.boardId} for Tianmo source ${options.sourceId}.`);
    }
    this.id = options.sourceId;
    this.boardId = options.boardId;
    this.service = options.service ?? new HotboardService();
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    const board = await this.service.getBoard(this.boardId);
    return board.items.map((item, index) => hotboardItemToRawTrendItem(this.id, item, index + 1, context.scheduledAt));
  }
}

export function hotboardItemToRawTrendItem(
  sourceId: string,
  item: HotboardItem,
  rank: number,
  capturedAt: string,
): RawTrendItem {
  const summary = item.summary ?? "";
  const contentSha256 = createHash("sha256").update(`${item.title}\n${summary}`).digest("hex");
  const externalId = item.id || `${rank}:${item.title}`;
  return {
    id: `${sourceId}:${externalId}`,
    sourceId,
    sourceUrl: item.url,
    title: item.title,
    summary,
    capturedAt,
    rank,
    ...(item.heat !== undefined && Number.isFinite(item.heat) ? { heat: item.heat } : {}),
    contentSha256,
  };
}
