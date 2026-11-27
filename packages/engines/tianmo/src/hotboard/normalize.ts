/**
 * 热榜标题归一化:跨平台同题合并与关键词匹配的公共口径。
 * 移植自 hotspot-tracking-system 的 normalizeTitle(NFKC + 小写 + 去空白 + 去非字母数字)。
 */
export function normalizeHotboardTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLocaleLowerCase("zh-CN")
    .replace(/\s+/gu, "")
    .replace(/[^\p{L}\p{N}]/gu, "");
}
