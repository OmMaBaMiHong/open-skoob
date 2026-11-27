import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOTBOARD_CATEGORIES,
  HOTBOARD_SOURCES,
  HotboardService,
  getHotboardSource,
  isHotboardCategoryId,
  normalizeHotboardTitle,
  splitKeywords,
} from "../hotboard/index.js";

function fixture(path: string): Promise<string> {
  return readFile(new URL(`./fixtures/${path}`, import.meta.url), "utf-8");
}

/** 按 URL 子串路由的 fetch mock;未命中的 URL 一律返回空 JSON(会触发对应 getter 的空数据报错)。 */
function mockFetchRouting(routes: ReadonlyArray<{ readonly match: string; readonly body: () => string }>): {
  readonly calls: string[];
} {
  const calls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    calls.push(url);
    const route = routes.find((candidate) => url.includes(candidate.match));
    return new Response(route ? route.body() : "{}", { status: 200 });
  });
  return { calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("hotboard registry", () => {
  it("registers every platform with a unique id and a known category", () => {
    const ids = HOTBOARD_SOURCES.map((source) => source.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const source of HOTBOARD_SOURCES) {
      expect(isHotboardCategoryId(source.category)).toBe(true);
      expect(typeof source.fetch).toBe("function");
    }
  });

  it("covers the phase categories with board lists", () => {
    const categories = HOTBOARD_CATEGORIES.map((category) => category.id).sort();
    expect(categories).toEqual(["china", "entertainment", "fiction", "finance", "tech", "world"]);
    expect(getHotboardSource("weibo")?.name).toBe("微博热搜");
    expect(getHotboardSource("nope")).toBeUndefined();
  });
});

describe("hotboard getters parse platform payloads", () => {
  it("parses baidu s-data hotList and skips pinned entries", async () => {
    const html = await fixture("baidu-board.html");
    const { calls } = mockFetchRouting([{ match: "top.baidu.com", body: () => html }]);
    const items = await getHotboardSource("baidu")!.fetch();
    expect(calls[0]).toContain("top.baidu.com/board?tab=realtime");
    expect(items.map((item) => item.title)).toEqual(["灵气复苏引发全球热议", "深海实验室最新发现"]);
    expect(items[0]).toMatchObject({ heat: 892311, url: expect.stringContaining("baidu.com") });
  });

  it("parses weibo hot_band and falls back to hotSearch realtime", async () => {
    const hotband = await fixture("weibo-hotband.json");
    const hotsearch = await fixture("weibo-hotsearch.json");
    let body = hotband;
    mockFetchRouting([{ match: "weibo.com/ajax", body: () => body }]);
    const primary = await getHotboardSource("weibo")!.fetch();
    expect(primary[0]).toMatchObject({ title: "灵气复苏引发全球热议", heat: 2389452 });
    expect(primary[0]!.url).toContain("s.weibo.com/weibo?q=");

    body = JSON.stringify({ ok: 1, data: { band_list: [] } });
    vi.restoreAllMocks();
    mockFetchRouting([
      { match: "hot_band", body: () => body },
      { match: "hotSearch", body: () => hotsearch },
    ]);
    const fallback = await getHotboardSource("weibo")!.fetch();
    expect(fallback.map((item) => item.title)).toEqual(["降级接口话题甲", "降级接口话题乙"]);
  });

  it("parses zhihu hot-list with heat labels and summaries", async () => {
    const payload = await fixture("zhihu-hotlist.json");
    mockFetchRouting([{ match: "zhihu.com/api", body: () => payload }]);
    const items = await getHotboardSource("zhihu")!.fetch();
    expect(items[0]).toMatchObject({
      id: "680000001",
      title: "灵气复苏引发全球热议,普通人类如何应对?",
      heatLabel: "456 万热度",
    });
  });

  it("parses the remaining JSON boards into unified items", async () => {
    mockFetchRouting([
      { match: "douyin.com/aweme", body: () => JSON.stringify({ status_code: 0, data: { word_list: [{ word: "抖音热点甲", hot_value: 1234567, sentence_id: "s-1" }] } }) },
      { match: "s.search.bilibili.com", body: () => JSON.stringify({ code: 0, list: [{ keyword: "B站热词甲", show_name: "B站热词甲" }] }) },
      { match: "toutiao.com/hot-event", body: () => JSON.stringify({ data: [{ ClusterIdStr: "c-1", Title: "头条热榜甲", HotValue: "88888" }] }) },
      { match: "thepaper.cn", body: () => JSON.stringify({ data: { hotNews: [{ contId: "9901", name: "澎湃热榜甲" }] } }) },
      { match: "tieba.baidu.com", body: () => JSON.stringify({ data: { bang_topic: { topic_list: [{ topic_id: "t-1", topic_name: "贴吧话题甲", topic_url: "https://tieba.baidu.com/topic/1" }] } } }) },
      { match: "qq.com/web_backend", body: () => JSON.stringify({ data: { tabs: [{ articleList: [{ id: "q-1", title: "腾讯新闻甲", desc: "摘要", link_info: { url: "https://news.qq.com/a/1" } }] }] } }) },
      { match: "douban.com/rexxar", body: () => JSON.stringify({ items: [{ id: "d-1", title: "豆瓣电影甲", card_subtitle: "剧情 / 科幻 / 中国大陆" }] }) },
      { match: "juejin.cn", body: () => JSON.stringify({ data: [{ content: { title: "掘金热榜甲", content_id: "j-1" } }] }) },
      { match: "wallstcn.com", body: () => JSON.stringify({ data: { day_items: [{ id: 1, title: "见闻热文甲", uri: "https://wallstreetcn.com/articles/1" }] } }) },
    ]);
    expect((await getHotboardSource("douyin")!.fetch())[0]).toMatchObject({ title: "抖音热点甲", heat: 1234567 });
    expect((await getHotboardSource("bilibili")!.fetch())[0]).toMatchObject({ title: "B站热词甲" });
    expect((await getHotboardSource("toutiao")!.fetch())[0]).toMatchObject({ title: "头条热榜甲", heatLabel: "88888" });
    expect((await getHotboardSource("thepaper")!.fetch())[0]).toMatchObject({ title: "澎湃热榜甲", mobileUrl: expect.stringContaining("m.thepaper.cn") });
    expect((await getHotboardSource("tieba")!.fetch())[0]).toMatchObject({ title: "贴吧话题甲" });
    expect((await getHotboardSource("tencent")!.fetch())[0]).toMatchObject({ title: "腾讯新闻甲", summary: "摘要" });
    expect((await getHotboardSource("douban")!.fetch())[0]).toMatchObject({ title: "豆瓣电影甲", heatLabel: "剧情 / 科幻 / 中国大陆" });
    expect((await getHotboardSource("juejin")!.fetch())[0]).toMatchObject({ title: "掘金热榜甲" });
    expect((await getHotboardSource("wallstreetcn")!.fetch())[0]).toMatchObject({ title: "见闻热文甲" });
  });

  it("parses HTML boards (hupu topics and ithome list with ad filtering)", async () => {
    const hupuHtml = `
      <ul>
        <li class="bbs-sl-web-post-body"><a href="/36012345.html" class="p-title">虎扑热帖甲</a></li>
        <li class="bbs-sl-web-post-body"><a href="/36012346.html" class="p-title">虎扑热帖乙</a></li>
      </ul>`;
    const ithomeHtml = `
      <div id="list"><div class="fl"><ul>
        <li><a class="t" href="https://www.ithome.com/0/123.htm">IT之家资讯甲</a><i>3分钟前</i></li>
        <li><a class="t" href="https://lapin.ithome.com/0/456.htm">京东神券广告</a><i>1分钟前</i></li>
        <li><a class="t" href="https://www.ithome.com/0/789.htm">IT之家资讯乙</a><i>5分钟前</i></li>
      </ul></div></div>`;
    mockFetchRouting([
      { match: "hupu.com", body: () => hupuHtml },
      { match: "ithome.com", body: () => ithomeHtml },
    ]);
    expect((await getHotboardSource("hupu")!.fetch()).map((item) => item.title)).toEqual(["虎扑热帖甲", "虎扑热帖乙"]);
    expect((await getHotboardSource("ithome")!.fetch()).map((item) => item.title)).toEqual(["IT之家资讯甲", "IT之家资讯乙"]);
  });
});

describe("HotboardService cache and degradation", () => {
  it("serves TTL-window requests from cache and refetches after expiry or refresh", async () => {
    let clock = 1_000_000;
    const weibo = await fixture("weibo-hotband.json");
    const { calls } = mockFetchRouting([{ match: "weibo.com/ajax", body: () => weibo }]);
    const service = new HotboardService({ ttlMs: 60_000, now: () => clock });

    const fresh = await service.getBoard("weibo");
    expect(fresh.status).toBe("success");
    const cached = await service.getBoard("weibo");
    expect(cached.status).toBe("cache");
    expect(calls.filter((url) => url.includes("hot_band"))).toHaveLength(1);

    clock += 61_000;
    const expired = await service.getBoard("weibo");
    expect(expired.status).toBe("success");
    expect(calls.filter((url) => url.includes("hot_band"))).toHaveLength(2);

    const refreshed = await service.getBoard("weibo", { refresh: true });
    expect(refreshed.status).toBe("success");
    expect(calls.filter((url) => url.includes("hot_band"))).toHaveLength(3);
  });

  it("degrades to the stale snapshot when a refresh fails and throws without prior data", async () => {
    let clock = 1_000_000;
    const weibo = await fixture("weibo-hotband.json");
    let body = weibo;
    mockFetchRouting([{ match: "weibo.com/ajax", body: () => body }]);
    const service = new HotboardService({ ttlMs: 60_000, now: () => clock });

    await service.getBoard("weibo");
    clock += 61_000;
    body = "not json";
    const stale = await service.getBoard("weibo");
    expect(stale.status).toBe("stale");
    expect(stale.items).toHaveLength(3);
    expect(stale.error).toBeTruthy();

    await expect(service.getBoard("zhihu")).rejects.toThrow();
  });

  it("isolates board failures in category fan-out", async () => {
    const weibo = await fixture("weibo-hotband.json");
    mockFetchRouting([{ match: "weibo.com/ajax", body: () => weibo }]);
    const service = new HotboardService();
    const { boards } = await service.getBoards({ category: "china" });
    expect(boards).toHaveLength(13);
    expect(boards.find((board) => board.id === "weibo")?.status).toBe("success");
    expect(boards.find((board) => board.id === "baidu")?.status).toBe("failed");
  });
});

describe("HotboardService keyword aggregation (hotspot-tracking-system approach)", () => {
  it("matches original and normalized keywords across boards and tags matchedKeywords with rank", async () => {
    const weibo = await fixture("weibo-hotband.json");
    const baidu = await fixture("baidu-board.html");
    mockFetchRouting([
      { match: "weibo.com/ajax", body: () => weibo },
      { match: "top.baidu.com", body: () => baidu },
    ]);
    const service = new HotboardService();
    const result = await service.search("灵气复苏 深海实验室, 无关词", { limit: 10 });
    expect(result.keywords).toEqual(["灵气复苏", "深海实验室", "无关词"]);
    // 微博命中 2 条(榜首命中"灵气复苏"),百度命中 2 条。
    expect(result.matches).toHaveLength(4);
    // 同名次并列时按 boardId 排序稳定:baidu 在 weibo 前。
    expect(result.matches[0]).toMatchObject({ boardId: "baidu", rank: 1, matchedKeywords: ["灵气复苏"] });
    expect(result.matches.find((match) => match.boardId === "weibo" && match.rank === 1)).toMatchObject({ matchedKeywords: ["灵气复苏"] });
    // 原词不含标点后的"灵气复苏!",靠归一化词命中。
    const normalizedHit = await service.search("灵气复苏!");
    expect(normalizedHit.matches.length).toBeGreaterThan(0);
    expect(normalizedHit.matches[0]!.matchedKeywords).toEqual(["灵气复苏!"]);
  });

  it("splits keywords with hotspot's separator policy", () => {
    expect(splitKeywords("小说, 写作　灵感、穿越\n重生")).toEqual(["小说", "写作", "灵感", "穿越", "重生"]);
    expect(splitKeywords("   ")).toEqual([]);
  });

  it("normalizes titles to a cross-platform key", () => {
    expect(normalizeHotboardTitle("  Hello, 世界! ")).toBe("hello世界");
    expect(normalizeHotboardTitle("AI 崛起")).toBe(normalizeHotboardTitle("ai崛起!"));
  });
});

describe("HotboardService cross-platform aggregate (HotTopic approach)", () => {
  it("merges same-title items across boards and drops single-platform topics", async () => {
    const weibo = await fixture("weibo-hotband.json");
    const baidu = await fixture("baidu-board.html");
    mockFetchRouting([
      { match: "weibo.com/ajax", body: () => weibo },
      { match: "top.baidu.com", body: () => baidu },
    ]);
    const service = new HotboardService();
    const topics = await service.aggregate({ limit: 10 });
    const titles = topics.map((topic) => topic.title);
    // 「灵气复苏引发全球热议」「深海实验室最新发现」双平台同题;「边城守夜人」仅微博,应被过滤。
    expect(titles).toContain("灵气复苏引发全球热议");
    expect(titles).toContain("深海实验室最新发现");
    expect(titles).not.toContain("边城守夜人真实身份");
    const topic = topics.find((entry) => entry.title === "灵气复苏引发全球热议")!;
    expect(topic.platformCount).toBe(2);
    expect(topic.occurrences.map((entry) => entry.boardId).sort()).toEqual(["baidu", "weibo"]);
  });
});
