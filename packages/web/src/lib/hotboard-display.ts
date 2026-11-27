import type { HotboardItem } from "./api";

export interface HotboardMetric { value: string; label: string; raw: string; }
const UNITS: Record<string, number> = { 亿: 1e8, 万: 1e4, 千: 1e3, k: 1e3, K: 1e3, m: 1e6, M: 1e6 };

function compact(value: number): string {
  const format = (n: number) => n.toLocaleString("zh-CN", { maximumFractionDigits: 1, useGrouping: false });
  return value >= 1e8 ? `${format(value / 1e8)}亿` : value >= 1e4 ? `${format(value / 1e4)}万` : format(value);
}

/** 来源标签优先于 heat：例如黑马榜的在读人数与热度不是同一个指标。 */
export function hotboardMetric(item: HotboardItem): HotboardMetric | null {
  const raw = (item.heatLabel || String(item.meta?.metricLabel ?? "")).trim();
  const matches = [...raw.matchAll(/([\d,]+(?:\.\d+)?)\s*(亿|万|千|[kKmM])?\s*(月票|推荐票|在读|收藏|积分|热度|阅读|播放|讨论|分|字)/gu)];
  // 有榜单排名指标时，不拿作品字数替代它。
  const preferred = matches.find(match => !["字", "分"].includes(match[3]!)) ?? matches[0];
  if (preferred) {
    const value = Number(preferred[1]!.replace(/,/gu, "")) * (UNITS[preferred[2] ?? ""] ?? 1);
    return { value: preferred[2] ? `${preferred[1]!.replace(/,/gu, "")}${preferred[2]}` : preferred[3] === "分" ? preferred[1]! : compact(value), label: preferred[3]!, raw };
  }
  if (/^[\d,]+(?:\.\d+)?$/u.test(raw)) return { value: compact(Number(raw.replace(/,/gu, ""))), label: "热度", raw };
  if (typeof item.heat === "number" && Number.isFinite(item.heat)) {
    return { value: compact(item.heat), label: "热度", raw: `热度 ${item.heat.toLocaleString("zh-CN")}` };
  }
  return null;
}

/** 时间来自服务端采集快照；页面同步时间不能替代采集时间。 */
export function hotboardFreshness(updatedAt: number | undefined, now = Date.now()) {
  if (!updatedAt || !Number.isFinite(updatedAt)) return { text: "采集时间未知", stale: false, dateTime: undefined };
  const text = new Date(updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  return { text: `${text} 采集`, stale: now - updatedAt > 6 * 60 * 60_000, dateTime: new Date(updatedAt).toISOString() };
}
