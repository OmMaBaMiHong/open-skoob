import type { HotboardItem, HotboardMatch } from "./api";

/** PG 搜索返回扁平条目；兼容携带榜单信息的旧响应，不伪造平台 id。 */
export function normalizeHotboardMatches(matches: ReadonlyArray<HotboardMatch | HotboardItem>): HotboardMatch[] {
  return matches.map(match => {
    if ("item" in match) return match;
    let source = "热点来源";
    if (match.url) {
      try { source = new URL(match.url).hostname; } catch { /* 无法解析时保留通用来源名。 */ }
    }
    return { boardId: "", boardName: source, item: match };
  });
}
