/**
 * 名次历史 —— 「这个话题昨天排第几」。
 *
 * 原来是 `HotboardStore.rankHistory()`：一边查 SQLite 一边做归一化匹配。
 * 快照搬去 Postgres（`@skoob/core/db` 的 hotboard-store）之后，**匹配规则留在
 * 引擎这边**并抽成纯函数 —— `normalizeHotboardTitle` 是天魔自己的一套规则，
 * 搬进 SQL 等于抄第二遍，两边一漂移就是「查不出来而没人发现」。
 *
 * 纯函数还有个好处：这套匹配终于能不连数据库单测了。
 */
import { normalizeHotboardTitle } from "./normalize.js";
import type { HotboardItem } from "./types.js";

export interface HotboardSnapshotRecord {
  readonly boardId: string;
  readonly capturedAt: string;
  readonly status: string;
  readonly items: ReadonlyArray<HotboardItem>;
}

export interface HotboardRankHistoryEntry {
  readonly boardId: string;
  readonly capturedAt: string;
  readonly rank: number;
  readonly title: string;
  readonly url: string;
}

export const DEFAULT_HISTORY_LIMIT = 60;

/**
 * 在一串快照（**新的在前**）里找关键词的名次历史。
 *
 * 匹配是「归一化后相等或包含」，名次就是它在那次榜单里的下标 + 1。
 */
export function rankHistoryFrom(
  snapshots: ReadonlyArray<HotboardSnapshotRecord>,
  input: { readonly keyword: string; readonly limit?: number },
): ReadonlyArray<HotboardRankHistoryEntry> {
  const normalized = normalizeHotboardTitle(input.keyword);
  if (!normalized) return [];
  const limit = input.limit ?? DEFAULT_HISTORY_LIMIT;
  const history: HotboardRankHistoryEntry[] = [];
  for (const snapshot of snapshots) {
    const index = snapshot.items.findIndex((item) => {
      const candidate = normalizeHotboardTitle(item.title);
      return candidate === normalized || candidate.includes(normalized);
    });
    if (index === -1) continue;
    const hit = snapshot.items[index]!;
    history.push({
      boardId: snapshot.boardId,
      capturedAt: snapshot.capturedAt,
      rank: index + 1,
      title: hit.title,
      url: hit.url,
    });
    if (history.length >= limit) break;
  }
  return history;
}
