import { describe, expect, it } from "vitest";
import { hotboardFreshness, hotboardMetric } from "./hotboard-display";

const item = { id: "book", title: "title" };
describe("source-faithful hotboard metrics", () => {
  it("preserves decimal ratings instead of rounding 7.7 to 8", () => {
    expect(hotboardMetric({ ...item, heatLabel: "7.7分" })).toMatchObject({ value: "7.7", label: "分" });
  });
  it("uses the labeled reading count rather than an unrelated heat score", () => {
    expect(hotboardMetric({ ...item, heat: 75038, heatLabel: "1294890在读" })).toMatchObject({ value: "129.5万", label: "在读" });
  });
  it("prefers monthly votes over word count but retains the full source label", () => {
    const raw = "403.32万字 · 榜单值 4.75万月票";
    expect(hotboardMetric({ ...item, heatLabel: raw })).toEqual({ value: "4.75万", label: "月票", raw });
  });
  it("does not invent metrics from a source byline or a missing value", () => {
    expect(hotboardMetric({ ...item, heatLabel: "X：AI Safety Memes (@AISafetyMemes)" })).toBeNull();
    expect(hotboardMetric(item)).toBeNull();
    expect(hotboardMetric({ ...item, heat: 0 })).toMatchObject({ value: "0", label: "热度" });
  });
  it("keeps units for collection counts and word counts", () => {
    expect(hotboardMetric({ ...item, heatLabel: "76849收藏 · 1,777,916,928积分" })).toMatchObject({ value: "7.7万", label: "收藏" });
    expect(hotboardMetric({ ...item, meta: { metricLabel: "5.19万字" } })).toMatchObject({ value: "5.19万", label: "字" });
  });
});
describe("snapshot freshness", () => {
  const now = Date.parse("2026-09-19T12:30:00Z");
  it("shows the original capture time, marking old data without calling it refreshed", () => {
    const old = Date.parse("2026-09-09T14:06:43Z");
    expect(hotboardFreshness(old, now)).toEqual({ text: "09/09 22:06 采集", stale: true, dateTime: "2026-09-09T14:06:43.000Z" });
    expect(hotboardFreshness(now - 3600_000, now).stale).toBe(false);
  });
  it("does not substitute the current time for a missing capture timestamp", () => {
    expect(hotboardFreshness(undefined, now)).toMatchObject({ text: "采集时间未知", dateTime: undefined });
  });
});
