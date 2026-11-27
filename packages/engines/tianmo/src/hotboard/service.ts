import { HOTBOARD_CATEGORIES, HOTBOARD_SOURCES, getHotboardSource } from "./registry.js";
import { normalizeHotboardTitle } from "./normalize.js";
import { matchHotboardItems } from "./match.js";
import type {
  HotboardAggregateTopic,
  HotboardCategory,
  HotboardCategoryId,
  HotboardDomain,
  HotboardItem,
  HotboardSearchResult,
  HotboardSnapshot,
  HotboardTopicOccurrence,
} from "./types.js";

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ITEMS = 30;
const MAX_KEYWORDS = 20;

interface CacheEntry {
  readonly fetchedAt: number;
  readonly items: ReadonlyArray<HotboardItem>;
}

export interface HotboardServiceOptions {
  /** 缓存有效期,默认 10 分钟(参考 newsnow interval 默认值)。 */
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** 每个榜单截取的条数,默认 30。 */
  readonly maxItemsPerBoard?: number;
}

export interface HotboardCategoryView extends HotboardCategory {
  readonly boardIds: ReadonlyArray<string>;
}

export interface HotboardBoardsResult {
  readonly categories: ReadonlyArray<HotboardCategoryView>;
  readonly boards: ReadonlyArray<HotboardSnapshot>;
}

/**
 * 热榜服务:内存 TTL 缓存 + 失败降级旧缓存(双层判定移植自 newsnow /api/s),
 * 关键词聚合检索与跨平台同题合并的匹配口径移植自 hotspot-tracking-system。
 */
export class HotboardService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxItems: number;

  constructor(options: HotboardServiceOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? (() => Date.now());
    this.maxItems = options.maxItemsPerBoard ?? DEFAULT_MAX_ITEMS;
  }

  listCategories(): ReadonlyArray<HotboardCategoryView> {
    return HOTBOARD_CATEGORIES.map((category) => ({
      ...category,
      boardIds: HOTBOARD_SOURCES.filter((source) => source.category === category.id).map((source) => source.id),
    }));
  }

  async getBoard(id: string, options: { readonly refresh?: boolean } = {}): Promise<HotboardSnapshot> {
    const source = getHotboardSource(id);
    if (!source) throw new Error(`Unknown hotboard board: ${id}`);
    const cached = this.cache.get(id);
    const now = this.now();
    if (!options.refresh && cached && now - cached.fetchedAt < this.ttlMs) {
      return this.snapshot(source, "cache", cached.fetchedAt, cached.items);
    }
    try {
      const items = (await source.fetch()).slice(0, this.maxItems);
      this.cache.set(id, { fetchedAt: now, items });
      return this.snapshot(source, "success", now, items);
    } catch (error) {
      if (cached) {
        return this.snapshot(source, "stale", cached.fetchedAt, cached.items, errorMessage(error));
      }
      throw error;
    }
  }

  /** 按分类并行拉取,单板失败降级为 failed 快照,不影响其他板;boardIds 用于订阅过滤。 */
  async getBoards(options: {
    readonly category?: HotboardCategoryId;
    readonly boardIds?: ReadonlyArray<string>;
  } = {}): Promise<HotboardBoardsResult> {
    const allowed = options.boardIds ? new Set(options.boardIds) : undefined;
    const sources = (options.category
      ? HOTBOARD_SOURCES.filter((source) => source.category === options.category)
      : [...HOTBOARD_SOURCES]
    ).filter((source) => !allowed || allowed.has(source.id));
    const boards = await Promise.all(sources.map(async (source) => {
      try {
        return await this.getBoard(source.id);
      } catch (error) {
        return this.snapshot(source, "failed", this.now(), [], errorMessage(error));
      }
    }));
    return { categories: this.listCategories(), boards };
  }

  /**
   * 关键词聚合检索:输入按逗号/顿号/空白分词,对全部榜单做
   * 原词+归一化词双重 contains 匹配并回标 matchedKeywords。
   */
  async search(keyword: string, options: { readonly limit?: number; readonly boardIds?: ReadonlyArray<string> } = {}): Promise<HotboardSearchResult> {
    const keywords = splitKeywords(keyword);
    if (keywords.length === 0) throw new Error("keyword is required");
    const limit = options.limit ?? 100;
    const { boards } = await this.getBoards(options.boardIds ? { boardIds: options.boardIds } : {});
    const matches = matchHotboardItems(keywords, boards
      .filter((board) => board.status !== "failed")
      .map((board) => ({ boardId: board.id, boardName: board.name, category: board.category, items: board.items })));
    return {
      keywords,
      matches: matches.slice(0, limit),
    };
  }

  /** 跨平台同题合并(热词聚合榜):归一化标题相同的条目合并为一个话题,仅保留覆盖≥2个平台的。 */
  async aggregate(options: { readonly limit?: number; readonly boardIds?: ReadonlyArray<string> } = {}): Promise<ReadonlyArray<HotboardAggregateTopic>> {
    const limit = options.limit ?? 20;
    const { boards } = await this.getBoards(options.boardIds ? { boardIds: options.boardIds } : {});
    const topics = new Map<string, { title: string; occurrences: HotboardTopicOccurrence[] }>();
    for (const board of boards) {
      if (board.status === "failed") continue;
      board.items.forEach((item, index) => {
        const key = normalizeHotboardTitle(item.title);
        if (!key) return;
        const occurrence: HotboardTopicOccurrence = {
          boardId: board.id,
          boardName: board.name,
          category: board.category,
          rank: index + 1,
          url: item.url,
        };
        const existing = topics.get(key);
        if (existing) {
          existing.occurrences.push(occurrence);
        } else {
          topics.set(key, { title: item.title, occurrences: [occurrence] });
        }
      });
    }
    return [...topics.values()]
      .filter((topic) => new Set(topic.occurrences.map((occurrence) => occurrence.boardId)).size >= 2)
      .map((topic) => ({
        title: topic.title,
        platformCount: new Set(topic.occurrences.map((occurrence) => occurrence.boardId)).size,
        occurrences: topic.occurrences,
      }))
      .sort((left, right) =>
        right.platformCount - left.platformCount
        || Math.min(...left.occurrences.map((occurrence) => occurrence.rank))
          - Math.min(...right.occurrences.map((occurrence) => occurrence.rank)),
      )
      .slice(0, limit);
  }

  private snapshot(
    source: { readonly id: string; readonly name: string; readonly category: HotboardCategoryId; readonly domain: HotboardDomain; readonly home?: string },
    status: HotboardSnapshot["status"],
    updatedAt: number,
    items: ReadonlyArray<HotboardItem>,
    error?: string,
  ): HotboardSnapshot {
    return {
      id: source.id,
      name: source.name,
      category: source.category,
      domain: source.domain,
      status,
      updatedAt,
      items,
      ...(error ? { error } : {}),
      ...(source.home ? { home: source.home } : {}),
    };
  }
}

/** 关键词分词口径与 hotspot-tracking-system 建榜表单一致。 */
export function splitKeywords(keyword: string): string[] {
  return [...new Set(
    keyword
      .split(/[,\n，、\s]+/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  )].slice(0, MAX_KEYWORDS);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
