/** 热榜平台分类。fiction(网文)永远排第一——本平台主打小说。 */
export type HotboardCategoryId = "fiction" | "china" | "entertainment" | "tech" | "finance" | "world";

export interface HotboardCategory {
  readonly id: HotboardCategoryId;
  readonly name: string;
}

/**
 * 榜单领域（用户裁决 2026-09-10）：下游消费按它路由——
 * fiction(网文) → 热点榜网文分类直出 + 扫榜分析；
 * news(新闻热点) → tianmo_topic 聚合 → 脑洞卡。
 */
export type HotboardDomain = "fiction" | "news";

/** 单条热榜条目。getter 按榜单名次顺序返回,名次由位置隐含。 */
export interface HotboardItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly mobileUrl?: string;
  /** 数值化热度(平台口径不同,仅用于排序展示)。 */
  readonly heat?: number;
  /** 平台原生热度文案(如知乎「456 万热度」),优先展示。 */
  readonly heatLabel?: string;
  /** 摘要/副标题。 */
  readonly summary?: string;
  /**
   * 领域扩展字段（随 payload JSONB 原样落库）：网文榜放
   * author/category(题材)/tags/wordCount/status/metricLabel(平台核心指标文案) 等，
   * 新闻榜一般不用。展示层按需取用，不做强约束。
   */
  readonly meta?: Readonly<Record<string, string | number>>;
}

export interface HotboardDefinition {
  readonly id: string;
  readonly name: string;
  readonly category: HotboardCategoryId;
  /** 领域类型（fiction/news），下游消费路由的依据。 */
  readonly domain: HotboardDomain;
  /** 平台主页,用于卡片外链。 */
  readonly home?: string;
}

export type HotboardSnapshotStatus = "success" | "cache" | "stale" | "failed";

export interface HotboardSnapshot {
  readonly id: string;
  readonly name: string;
  readonly category: HotboardCategoryId;
  /** 领域类型，随板定义带出（读侧/下游路由用）。 */
  readonly domain: HotboardDomain;
  /** success=本次实时抓取;cache=TTL 内缓存;stale=抓取失败降级旧缓存;failed=无可用数据。 */
  readonly status: HotboardSnapshotStatus;
  readonly updatedAt: number;
  readonly items: ReadonlyArray<HotboardItem>;
  readonly error?: string;
  /** 平台主页。 */
  readonly home?: string;
}

/** 关键词聚合检索命中(方案来自 hotspot-tracking-system:原词+归一化词双重 contains,回标 matchedKeywords)。 */
export interface HotboardSearchMatch {
  readonly boardId: string;
  readonly boardName: string;
  readonly category: HotboardCategoryId;
  readonly item: HotboardItem;
  readonly matchedKeywords: ReadonlyArray<string>;
  /** 该条目在所属榜单上的名次(1 起)。 */
  readonly rank: number;
}

export interface HotboardSearchResult {
  readonly keywords: ReadonlyArray<string>;
  readonly matches: ReadonlyArray<HotboardSearchMatch>;
}

/** 跨平台同题话题(方案来自 hotspot-tracking-system 的 HotTopic:归一化标题合并)。 */
export interface HotboardTopicOccurrence {
  readonly boardId: string;
  readonly boardName: string;
  readonly category: HotboardCategoryId;
  readonly rank: number;
  readonly url: string;
}

export interface HotboardAggregateTopic {
  readonly title: string;
  readonly platformCount: number;
  readonly occurrences: ReadonlyArray<HotboardTopicOccurrence>;
}
