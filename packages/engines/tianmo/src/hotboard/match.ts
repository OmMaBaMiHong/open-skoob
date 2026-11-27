import { normalizeHotboardTitle } from "./normalize.js";
import type { HotboardCategoryId, HotboardItem, HotboardSearchMatch } from "./types.js";

export interface HotboardMatchInput {
  readonly boardId: string;
  readonly boardName: string;
  readonly category: HotboardCategoryId;
  readonly items: ReadonlyArray<HotboardItem>;
}

/**
 * 关键词聚合匹配(hotspot-tracking-system 口径):原词/归一化词双重 contains,
 * 回标 matchedKeywords 与榜单名次。即时检索与关键词订阅榜共用。
 */
export function matchHotboardItems(
  keywords: ReadonlyArray<string>,
  boards: ReadonlyArray<HotboardMatchInput>,
): ReadonlyArray<HotboardSearchMatch> {
  const normalizedKeywords = keywords.map((keyword) => ({ keyword, normalized: normalizeHotboardTitle(keyword) }));
  const matches: HotboardSearchMatch[] = [];
  for (const board of boards) {
    board.items.forEach((item, index) => {
      const normalizedTitle = normalizeHotboardTitle(item.title);
      const matchedKeywords = normalizedKeywords
        .filter((entry) => item.title.includes(entry.keyword) || normalizedTitle.includes(entry.normalized))
        .map((entry) => entry.keyword);
      if (matchedKeywords.length === 0) return;
      matches.push({
        boardId: board.boardId,
        boardName: board.boardName,
        category: board.category,
        item,
        matchedKeywords,
        rank: index + 1,
      });
    });
  }
  return matches.sort((left, right) =>
    right.matchedKeywords.length - left.matchedKeywords.length
    || left.rank - right.rank
    || left.boardId.localeCompare(right.boardId),
  );
}
