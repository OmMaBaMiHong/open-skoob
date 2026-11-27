export type {
  HotboardAggregateTopic,
  HotboardCategory,
  HotboardCategoryId,
  HotboardDefinition,
  HotboardDomain,
  HotboardItem,
  HotboardSearchMatch,
  HotboardSearchResult,
  HotboardSnapshot,
  HotboardSnapshotStatus,
  HotboardTopicOccurrence,
} from "./types.js";
export { normalizeHotboardTitle } from "./normalize.js";
export { fetchHotboardRss } from "./rss.js";
export { matchHotboardItems, type HotboardMatchInput } from "./match.js";
export { HotboardTrendSource, hotboardItemToRawTrendItem } from "./trend-source.js";
export { buildHotboardInspirationCheckpoint, type HotboardInspirationItem } from "./inspiration.js";
/* 热榜的持久化已迁 Postgres（@skoob/core/db 的 hotboard-store）；
   留在引擎这边的是**匹配规则**，纯函数、不碰数据库。 */
export {
  rankHistoryFrom, DEFAULT_HISTORY_LIMIT,
  type HotboardRankHistoryEntry,
  type HotboardSnapshotRecord,
} from "./rank-history.js";
export {
  SubscribedHotboardTrendSource,
  SUBSCRIBED_HOTBOARD_SOURCE_ID,
  type SubscribedHotboardTrendSourceOptions,
} from "./subscribed-source.js";
export {
  HOTBOARD_CATEGORIES,
  HOTBOARD_SOURCES,
  getHotboardSource,
  isHotboardCategoryId,
  type HotboardGetter,
  type HotboardSource,
} from "./registry.js";
export {
  HotboardService,
  splitKeywords,
  type HotboardBoardsResult,
  type HotboardCategoryView,
  type HotboardServiceOptions,
} from "./service.js";
