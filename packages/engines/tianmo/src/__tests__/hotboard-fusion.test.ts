import { afterEach, describe, expect, it, vi } from "vitest";
import { RawTrendItemSchema } from "../model.js";
import { assembleConfiguredTrendSources } from "../configured-sources.js";
import { buildHotboardInspirationCheckpoint } from "../hotboard/inspiration.js";
import { HotboardService } from "../hotboard/service.js";
import { HOTBOARD_SOURCES } from "../hotboard/registry.js";
import { SubscribedHotboardTrendSource, SUBSCRIBED_HOTBOARD_SOURCE_ID } from "../hotboard/subscribed-source.js";
import { HotboardTrendSource, hotboardItemToRawTrendItem } from "../hotboard/trend-source.js";
import type { HotboardItem } from "../hotboard/types.js";

const scheduledAt = "2026-08-23T02:00:00.000Z";

afterEach(async () => {
  vi.restoreAllMocks();
});

function item(overrides: Partial<HotboardItem> = {}): HotboardItem {
  return { id: "i-1", title: "灵气复苏引发全球热议", url: "https://example.com/1", ...overrides };
}

describe("hotboard → TrendSource 适配器(融合既有采集管线)", () => {
  it("rejects unknown board ids at construction", () => {
    expect(() => new HotboardTrendSource({ sourceId: "s", boardId: "does-not-exist" })).toThrow(/Unknown hotboard board/u);
  });

  it("maps hotboard items into RawTrendItem contract with rank and sha256", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      JSON.stringify({ data: [{ target: { title_area: { text: "知乎话题甲" }, link: { url: "https://www.zhihu.com/question/1" } } }] }),
      { status: 200 },
    ));
    const source = new HotboardTrendSource({ sourceId: "hotboard-zhihu", boardId: "zhihu" });
    const items = await source.fetch({ scheduledAt, signal: new AbortController().signal });
    expect(items).toHaveLength(1);
    expect(() => RawTrendItemSchema.parse(items[0])).not.toThrow();
    expect(items[0]).toMatchObject({
      sourceId: "hotboard-zhihu",
      sourceUrl: "https://www.zhihu.com/question/1",
      title: "知乎话题甲",
      rank: 1,
      capturedAt: scheduledAt,
    });
    expect(items[0]!.id).toMatch(/^hotboard-zhihu:/u);
    expect(items[0]!.contentSha256).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("assembles hotboard candidates from project config", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      JSON.stringify({ data: [{ ClusterIdStr: "c-1", Title: "头条热榜甲" }] }),
      { status: 200 },
    ));
    const sources = assembleConfiguredTrendSources([{
      id: "hotboard-china",
      candidates: [{ id: "hotboard-toutiao", type: "hotboard", tier: "hotboard", board: "toutiao" }],
    }]);
    const items = await sources.get("hotboard-china")?.fetch({ scheduledAt, signal: new AbortController().signal });
    expect(items?.[0]).toMatchObject({ sourceId: "hotboard-toutiao", title: "头条热榜甲" });
  });
});

/* 「默认全开 + 显式开关落库」的覆盖随存储一起迁到了 Postgres，
   见 packages/core/src/__tests__/hotboard-store.test.ts。 */
describe("平台订阅(单一配置源,DB 存储)", () => {
  it("scopes getBoards/search/aggregate to the subscribed boards", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(
      JSON.stringify({ data: [{ ClusterIdStr: "c-1", Title: "灵气复苏话题" }] }),
      { status: 200 },
    ));
    const service = new HotboardService();
    const { boards } = await service.getBoards({ boardIds: ["toutiao", "weibo"] });
    expect(boards.map((board) => board.id).sort()).toEqual(["toutiao", "weibo"]);
    const search = await service.search("灵气复苏", { boardIds: ["toutiao"] });
    expect(search.matches.map((match) => match.boardId)).toEqual(["toutiao"]);
  });

  it("expands the reserved hotboard source from live subscriptions with interleaved ranks", async () => {
    const toutiaoPayload = JSON.stringify({ data: [
      { ClusterIdStr: "t-1", Title: "头条榜首" },
      { ClusterIdStr: "t-2", Title: "头条次条" },
    ] });
    const thepaperPayload = JSON.stringify({ data: { hotNews: [
      { contId: "p-1", name: "澎湃榜首" },
      { contId: "p-2", name: "澎湃次条" },
    ] } });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      return new Response(url.includes("toutiao") ? toutiaoPayload : thepaperPayload, { status: 200 });
    });
    const subscriptions = HOTBOARD_SOURCES.map((source) => ({
      boardId: source.id,
      enabled: source.id === "toutiao" || source.id === "thepaper",
    }));
    const source = new SubscribedHotboardTrendSource({ service: new HotboardService(), subscriptions: async () => subscriptions });
    const items = await source.fetch({ scheduledAt, signal: new AbortController().signal });
    expect(source.id).toBe(SUBSCRIBED_HOTBOARD_SOURCE_ID);
    // 停用的其余平台不参与;两个启用平台按名次交错。
    expect(items.map((entry) => entry.title)).toEqual(["头条榜首", "澎湃榜首", "头条次条", "澎湃次条"]);
    expect(items.every((entry) => entry.sourceId.startsWith("hotboard:"))).toBe(true);

    // 全部停用时报错,采集管线健康度落 failed(未列出的平台按默认启用算)。
    const none = new SubscribedHotboardTrendSource({
      service: new HotboardService(),
      subscriptions: async () => HOTBOARD_SOURCES.map((source) => ({ boardId: source.id, enabled: false })),
    });
    await expect(none.fetch({ scheduledAt, signal: new AbortController().signal })).rejects.toThrow(/No hotboard platforms/u);
  });
});

describe("hotboard → 灵感直通检查点", () => {
  it("builds a clustered checkpoint across boards for the existing pipeline", () => {
    const { snapshot, clusters } = buildHotboardInspirationCheckpoint({
      scheduledAt,
      snapshotId: "hotboard:test",
      items: [
        { boardId: "weibo", item: item({ id: "w-1" }) },
        { boardId: "weibo", item: item({ id: "w-2", title: "边城守夜人真实身份" }) },
        { boardId: "baidu", item: item({ id: "b-1", title: "灵气复苏引发全球热议!" }) },
      ],
    });
    expect(snapshot.id).toBe("hotboard:test");
    expect(snapshot.items).toHaveLength(3);
    // 同题(归一化后)跨平台聚成一簇,簇按分数降序。
    expect(clusters[0]!.itemIds).toHaveLength(2);
    expect(snapshot.sourceHealth.map((health) => health.sourceId).sort()).toEqual(["hotboard:baidu", "hotboard:weibo"]);
  });

  it("rejects empty input", () => {
    expect(() => buildHotboardInspirationCheckpoint({ scheduledAt, snapshotId: "x", items: [] })).toThrow(/at least one item/u);
  });

  it("keeps per-board ranks when mapping raw items", () => {
    const raw = [1, 2].map((index) => hotboardItemToRawTrendItem("hotboard:weibo", item({ id: `w-${index}` }), index, scheduledAt));
    expect(raw.map((entry) => entry.rank)).toEqual([1, 2]);
  });
});

/* 封榜快照、保留窗口裁剪、关键词订阅榜的覆盖随存储迁到了 Postgres
   （core/src/__tests__/hotboard-store.test.ts）；名次匹配规则留在引擎这边，
   见 __tests__/rank-history.test.ts —— 现在它是纯函数，不用连库就能测。 */
