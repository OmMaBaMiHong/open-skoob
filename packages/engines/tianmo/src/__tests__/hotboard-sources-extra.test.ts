import { afterEach, describe, expect, it, vi } from "vitest";
import type { HotboardItem } from "../hotboard/types.js";
import { kuaishouHotboard } from "../hotboard/sources/kuaishou.js";
import { ifengHotboard } from "../hotboard/sources/ifeng.js";
import { nowcoderHotboard } from "../hotboard/sources/nowcoder.js";
import { qqvideoTvHotsearchHotboard } from "../hotboard/sources/qqvideo.js";
import { iqiyiHotRanklistHotboard } from "../hotboard/sources/iqiyi.js";
import { freebufHotboard } from "../hotboard/sources/freebuf.js";
import { chongbuluoHotHotboard } from "../hotboard/sources/chongbuluo.js";
import { smzdmHotboard } from "../hotboard/sources/smzdm.js";
import { ghxiHotboard } from "../hotboard/sources/ghxi.js";

interface RecordedRequest {
  url: string;
  init?: RequestInit;
}

/** 按 URL 子串路由的 fetch mock(照抄 hotboard.test.ts,额外记录 RequestInit 以校验 POST 体);未命中的 URL 一律返回空 JSON。 */
function mockFetchRouting(routes: ReadonlyArray<{ readonly match: string; readonly body: () => string }>): {
  readonly calls: RecordedRequest[];
} {
  const calls: RecordedRequest[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    const route = routes.find((candidate) => url.includes(candidate.match));
    return new Response(route ? route.body() : "{}", { status: 200 });
  });
  return { calls };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("extra hotboard sources ported from newsnow", () => {
  it("kuaishou parses __APOLLO_STATE__ hot rank and drops pinned entries", async () => {
    const apollo = {
      defaultClient: {
        ROOT_QUERY: { 'visionHotRank({"page":"home"})': { id: "VisionHotRank:home" } },
        "VisionHotRank:home": { items: [{ id: "VisionHotRankItem:1" }, { id: "VisionHotRankItem:2" }] },
        "VisionHotRankItem:1": { name: "快手置顶话题", tagType: "置顶" },
        "VisionHotRankItem:2": { name: "快手热搜甲" },
      },
    };
    const html = `<script>window.__APOLLO_STATE__ = ${JSON.stringify(apollo)};</script>`;
    const { calls } = mockFetchRouting([{ match: "kuaishou.com", body: () => html }]);
    const items = await kuaishouHotboard();
    expect(calls[0]).toMatchObject({ url: "https://www.kuaishou.com/?isHome=1" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "2", title: "快手热搜甲" });
    expect(items[0]!.url).toBe(`https://www.kuaishou.com/search/video?searchKey=${encodeURIComponent("快手热搜甲")}`);
  });

  it("ifeng parses the allData hotNews1 block", async () => {
    const html = `<script>var allData = ${JSON.stringify({
      hotNews1: [
        { url: "https://news.ifeng.com/c/1.shtml", title: "凤凰资讯甲" },
        { url: "https://news.ifeng.com/c/2.shtml", title: "凤凰资讯乙" },
        { url: "", title: "缺链接条目" },
      ],
    })};</script>`;
    mockFetchRouting([{ match: "ifeng.com", body: () => html }]);
    const items = await ifengHotboard();
    expect(items.map((item) => item.title)).toEqual(["凤凰资讯甲", "凤凰资讯乙"]);
    expect(items[0]).toMatchObject({ id: "https://news.ifeng.com/c/1.shtml", url: "https://news.ifeng.com/c/1.shtml" });
  });

  it("nowcoder maps type 74 to feed urls and type 0 to discuss urls", async () => {
    const payload = JSON.stringify({
      data: {
        result: [
          { id: "d-1", title: "牛客热帖甲", type: 74, uuid: "u-1" },
          { id: "d-2", title: "牛客讨论乙", type: 0 },
          { id: "d-3", title: "未知类型丙", type: 99 },
        ],
      },
    });
    const { calls } = mockFetchRouting([{ match: "nowcoder.com", body: () => payload }]);
    const items = await nowcoderHotboard();
    expect(calls[0]!.url).toContain("gw-c.nowcoder.com/api/sparta/hot-search/top-hot-pc");
    expect(items.map((item) => item.url)).toEqual([
      "https://www.nowcoder.com/feed/main/detail/u-1",
      "https://www.nowcoder.com/discuss/d-2",
    ]);
    expect(items[0]).toMatchObject({ id: "u-1", title: "牛客热帖甲" });
  });

  it("qqvideo posts the getCard body and parses the hot-search cards", async () => {
    const payload = JSON.stringify({
      ret: 0,
      msg: "",
      data: {
        card: {
          children_list: {
            list: {
              cards: [
                { id: "m3abcd", params: { title: "腾讯视频热搜甲", sub_title: "副标题甲" } },
                { id: "m3efgh", params: { title: "腾讯视频热搜乙" } },
              ],
            },
          },
        },
      },
    });
    const { calls } = mockFetchRouting([{ match: "pbaccess.video.qq.com", body: () => payload }]);
    const items = await qqvideoTvHotsearchHotboard();
    const request = calls[0]!;
    expect(request.url).toContain("trpc.vector_layout.page_view.PageService/getCard");
    expect(request.init?.method).toBe("POST");
    expect(String(request.init?.body)).toContain('"rank_name":"HotSearch"');
    expect(items.map((item) => item.title)).toEqual(["腾讯视频热搜甲", "腾讯视频热搜乙"]);
    expect(items[0]).toMatchObject({ id: "m3abcd", url: "https://v.qq.com/x/cover/m3abcd.html", summary: "副标题甲" });
    expect(items[1]).toMatchObject({ url: "https://v.qq.com/x/cover/m3efgh.html" });
    expect(items[1]!.summary).toBeUndefined();
  });

  it("iqiyi parses the hot rank list videos with summaries", async () => {
    const payload = JSON.stringify({
      code: 0,
      items: [
        {
          order: 1,
          video: [
            {
              data: [
                { entity_id: 1001, title: "爱奇艺热榜甲", page_url: "https://www.iqiyi.com/v_1.html", desc: "热度理由甲", description: "悬浮说明甲" },
                { entity_id: 1002, title: "爱奇艺热榜乙", page_url: "https://www.iqiyi.com/v_2.html" },
                { entity_id: 1003, title: "缺链接丙" },
              ],
            },
          ],
        },
      ],
    });
    const { calls } = mockFetchRouting([{ match: "mesh.if.iqiyi.com", body: () => payload }]);
    const items = await iqiyiHotRanklistHotboard();
    expect(calls[0]!.url).toContain("device=14a4b5ba98e790dce6dc07482447cf48");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "1001", title: "爱奇艺热榜甲", url: "https://www.iqiyi.com/v_1.html", summary: "热度理由甲" });
    expect(items[1]).toMatchObject({ id: "1002", title: "爱奇艺热榜乙", url: "https://www.iqiyi.com/v_2.html" });
    expect(items[1]!.summary).toBeUndefined();
  });

  it("freebuf parses the RSS feed with guid ids and stripped summaries", async () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel><title>FreeBuf</title>
<item><title>FreeBuf 资讯甲</title><link>https://www.freebuf.com/articles/1.html</link><guid>fb-1</guid><description>&lt;p&gt;安全摘要甲&lt;/p&gt;</description></item>
<item><title>FreeBuf 资讯乙</title><link>https://www.freebuf.com/articles/2.html</link></item>
</channel></rss>`;
    const { calls } = mockFetchRouting([{ match: "freebuf.com/feed", body: () => xml }]);
    const items = await freebufHotboard();
    expect(calls[0]).toMatchObject({ url: "https://www.freebuf.com/feed" });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "fb-1", title: "FreeBuf 资讯甲", url: "https://www.freebuf.com/articles/1.html", summary: "安全摘要甲" });
    expect(items[1]).toMatchObject({ id: "https://www.freebuf.com/articles/2.html" });
  });

  it("chongbuluo parses the Discuz hot thread table", async () => {
    const html = `
      <div class="bmw"><table>
        <tr><td class="common"><a href="thread-100-1-1.html"><span class="xst">虫部落热帖甲</span></a></td></tr>
        <tr><td class="common"><a href="thread-200-1-1.html"><span class="xst">虫部落热帖乙</span></a></td></tr>
        <tr><td class="common"><a href="thread-300-1-1.html"><span class="xst"></span></a></td></tr>
      </table></div>`;
    mockFetchRouting([{ match: "chongbuluo.com", body: () => html }]);
    const items = await chongbuluoHotHotboard();
    expect(items.map((item) => item.title)).toEqual(["虫部落热帖甲", "虫部落热帖乙"]);
    expect(items[0]).toMatchObject({
      id: "https://www.chongbuluo.com/thread-100-1-1.html",
      url: "https://www.chongbuluo.com/thread-100-1-1.html",
    });
  });

  it("smzdm parses the hot deal feed titles", async () => {
    const html = `
      <div id="feed-main-list">
        <div class="z-feed-title"><a href="https://post.smzdm.com/p/1/">什么值得买日报甲</a></div>
        <div class="z-feed-title"><a href="https://post.smzdm.com/p/2/">什么值得买日报乙</a></div>
      </div>`;
    const { calls } = mockFetchRouting([{ match: "smzdm.com", body: () => html }]);
    const items = await smzdmHotboard();
    expect(calls[0]).toMatchObject({ url: "https://post.smzdm.com/hot_1/" });
    expect(items.map((item) => item.title)).toEqual(["什么值得买日报甲", "什么值得买日报乙"]);
    expect(items[0]).toMatchObject({ id: "https://post.smzdm.com/p/1/", url: "https://post.smzdm.com/p/1/" });
  });

  it("ghxi parses the post loop with excerpts and no relative-date parsing", async () => {
    const html = `
      <div class="sec-panel"><div class="sec-panel-body"><ul class="post-loop">
        <li><div class="item-content"><h2 class="item-title"><a href="https://www.ghxi.com/123.html">果核资讯甲</a></h2><div class="item-excerpt">果核摘要甲</div><div class="date">3 天前</div></div></li>
        <li><div class="item-content"><h2 class="item-title"><a href="https://www.ghxi.com/456.html">果核资讯乙</a></h2></div></li>
      </ul></div></div>`;
    mockFetchRouting([{ match: "ghxi.com", body: () => html }]);
    const items = await ghxiHotboard();
    expect(items.map((item) => item.title)).toEqual(["果核资讯甲", "果核资讯乙"]);
    expect(items[0]).toMatchObject({ id: "https://www.ghxi.com/123.html", url: "https://www.ghxi.com/123.html", summary: "果核摘要甲" });
    expect(items[1]!.summary).toBeUndefined();
  });

  it("throws when a source returns no usable entries", async () => {
    const getters: ReadonlyArray<() => Promise<ReadonlyArray<HotboardItem>>> = [
      kuaishouHotboard,
      ifengHotboard,
      nowcoderHotboard,
      qqvideoTvHotsearchHotboard,
      iqiyiHotRanklistHotboard,
      freebufHotboard,
      chongbuluoHotHotboard,
      smzdmHotboard,
      ghxiHotboard,
    ];
    for (const getter of getters) {
      mockFetchRouting([]);
      await expect(getter()).rejects.toThrow();
      vi.restoreAllMocks();
    }
  });
});
