/**
 * 天魔引擎(Tianmo)热榜只读契约。
 *
 * 类型与 packages/engines/tianmo 的 hotboard/types.ts 保持结构一致。
 * 天魔的采集管线与数据源是闭源护城河:客户端只允许通过本端口
 * 读取聚合结果,不允许触碰 sources/scheduler 等实现。
 */

/** 网文(fiction)恒排第一——本平台主打小说；领域字段见 HotboardDomain。 */
export type HotboardCategoryId = "fiction" | "china" | "entertainment" | "tech" | "finance" | "world";

/** 榜单领域（fiction 网文 / news 新闻），下游消费路由依据。 */
export type HotboardDomain = "fiction" | "news";

export interface HotboardCategory {
  readonly id: HotboardCategoryId;
  readonly name: string;
}

export interface HotboardItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly mobileUrl?: string;
  /** 数值化热度(平台口径不同,仅用于排序展示)。 */
  readonly heat?: number;
  /** 平台原生热度文案(如知乎「456 万热度」),优先展示。 */
  readonly heatLabel?: string;
  readonly summary?: string;
  /** 领域扩展字段（网文榜：author/category/wordCount/metricLabel 等）。 */
  readonly meta?: Readonly<Record<string, string | number>>;
}

export type HotboardSnapshotStatus = "success" | "cache" | "stale" | "failed";

export interface HotboardSnapshot {
  readonly id: string;
  readonly name: string;
  readonly category: HotboardCategoryId;
  /** 领域类型，随板定义带出。 */
  readonly domain: HotboardDomain;
  /** success=实时抓取;cache=TTL 内缓存;stale=失败降级旧缓存;failed=无可用数据。 */
  readonly status: HotboardSnapshotStatus;
  readonly updatedAt: number;
  readonly items: ReadonlyArray<HotboardItem>;
  readonly error?: string;
  readonly home?: string;
}

export interface HotboardSearchResult {
  readonly keywords: ReadonlyArray<string>;
  readonly matches: ReadonlyArray<{
    readonly boardId: string;
    readonly boardName: string;
    readonly category: HotboardCategoryId;
    readonly item: HotboardItem;
    readonly matchedKeywords: ReadonlyArray<string>;
    readonly rank: number;
  }>;
}

/** 天魔热榜只读端口(remote 实现即天魔云 API)。 */
export interface TianmoHotboardPort {
  listBoards(input?: { readonly categoryId?: HotboardCategoryId }): Promise<ReadonlyArray<HotboardSnapshot>>;
  search(keywords: ReadonlyArray<string>): Promise<HotboardSearchResult>;
}
