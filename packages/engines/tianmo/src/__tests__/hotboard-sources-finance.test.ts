import { afterEach, describe, expect, it, vi } from "vitest";
import { clsHotHotboard } from "../hotboard/sources/cls.js";
import { fastbullFlashHotboard } from "../hotboard/sources/fastbull.js";
import { gelonghuiHotboard } from "../hotboard/sources/gelonghui.js";
import { jin10Hotboard } from "../hotboard/sources/jin10.js";
import { mktnewsFlashHotboard } from "../hotboard/sources/mktnews.js";
import { wallstreetcnQuickHotboard } from "../hotboard/sources/wallstreetcn-extra.js";
import { xueqiuHotstockHotboard } from "../hotboard/sources/xueqiu.js";

interface FetchCall {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/** 按 URL 子串路由的 fetch mock(照抄 hotboard.test.ts,扩展记录请求头与响应头,供 Cookie/签名/Referer 断言)。 */
function mockFetchRouting(
  routes: ReadonlyArray<{
    readonly match: string;
    readonly body: () => string;
    readonly responseHeaders?: Record<string, string>;
  }>,
): {
  readonly calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const route = routes.find((candidate) => url.includes(candidate.match));
    return new Response(route ? route.body() : "{}", { status: 200, headers: route?.responseHeaders });
  });
  return { calls };
}

/** md5(sha1("appName=CailianpressWeb&os=web&sv=7.7.5")) 的预期签名(与 newsnow cls/utils.ts 规则一致)。 */
const CLS_EXPECTED_SIGN = "9c11221af4f6b47b253098a8b9957b8f";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("finance hotboard getters parse platform payloads", () => {
  it("parses wallstreetcn quick lives with content_text fallback", async () => {
    const { calls } = mockFetchRouting([
      {
        match: "api-one.wallstcn.com",
        body: () => JSON.stringify({
          data: {
            items: [
              { id: 101, title: "", content_text: "快讯正文甲(无标题回退)", content_short: "", display_time: 1_724_400_000, uri: "https://wallstreetcn.com/live/global-course/101" },
              { id: 102, title: "见闻快讯标题乙", content_text: "正文乙", content_short: "", display_time: 1_724_400_100, uri: "https://wallstreetcn.com/live/global-course/102" },
            ],
          },
        }),
      },
    ]);
    const items = await wallstreetcnQuickHotboard();
    expect(calls[0].url).toContain("api-one.wallstcn.com/apiv1/content/lives?channel=global-channel&limit=30");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "101", title: "快讯正文甲(无标题回退)", url: "https://wallstreetcn.com/live/global-course/101" });
    expect(items[1]).toMatchObject({ id: "102", title: "见闻快讯标题乙" });
  });

  it("signs the cls hot list request and parses items with brief fallback", async () => {
    const { calls } = mockFetchRouting([
      {
        match: "cls.cn",
        body: () => JSON.stringify({
          data: [
            { id: 1_150_000, title: "财联社热榜甲", brief: "甲简介", shareurl: "https://m.cls.cn/detail/1150000", ctime: 1_724_400_000, is_ad: 0 },
            { id: 1_150_001, title: "", brief: "财联社热榜乙(标题空回退简介)", shareurl: "https://m.cls.cn/detail/1150001", ctime: 1_724_400_100, is_ad: 0 },
          ],
        }),
      },
    ]);
    const items = await clsHotHotboard();
    expect(calls[0].url).toContain("https://www.cls.cn/v2/article/hot/list?");
    expect(calls[0].url).toContain("appName=CailianpressWeb&os=web&sv=7.7.5");
    expect(calls[0].url).toContain(`sign=${CLS_EXPECTED_SIGN}`);
    expect(items[0]).toMatchObject({
      id: "1150000",
      title: "财联社热榜甲",
      url: "https://www.cls.cn/detail/1150000",
      mobileUrl: "https://m.cls.cn/detail/1150000",
    });
    expect(items[1]).toMatchObject({ title: "财联社热榜乙(标题空回退简介)" });
  });

  it("probes xueqiu cookies first, requests hot stocks with them and filters ad rows", async () => {
    const { calls } = mockFetchRouting([
      { match: "xueqiu.com/hq", body: () => "", responseHeaders: { "set-cookie": "acw_tc=probe-token; Path=/; Domain=.xueqiu.com" } },
      {
        match: "stock.xueqiu.com",
        body: () => JSON.stringify({
          data: {
            items: [
              { code: "SH600519", name: "贵州茅台", percent: 1.23, exchange: "SH", ad: 0 },
              { code: "SZ000001", name: "平安银行", percent: -0.5, exchange: "SZ", ad: 0 },
              { code: "AD000001", name: "广告位股票", percent: 9.99, exchange: "AD", ad: 1 },
            ],
          },
        }),
      },
    ]);
    const items = await xueqiuHotstockHotboard();
    expect(calls[0].url).toContain("https://xueqiu.com/hq");
    expect(calls[0].headers["user-agent"]).toContain("Mozilla/5.0");
    expect(calls[1].url).toContain("stock.xueqiu.com/v5/stock/hot_stock/list.json?size=30&_type=10&type=10");
    expect(calls[1].headers["cookie"]).toContain("acw_tc=probe-token");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "SH600519", title: "贵州茅台", url: "https://xueqiu.com/s/SH600519", heatLabel: "1.23% SH" });
  });

  it("scrapes gelonghui news list html into links", async () => {
    const html = `
      <div class="news-list-wrap">
        <div class="article-content">
          <div class="item-body">
            <a href="/subject/1001"><img src="/pic1.jpg" alt="缩略图甲"/></a>
            <div class="detail-right"><a href="/news/1001"><h2>格隆汇资讯甲</h2></a>
              <div class="time"><span>机构</span><span>•</span><span>3分钟前</span></div>
            </div>
          </div>
        </div>
        <div class="article-content">
          <div class="item-body">
            <a href="/subject/1002"><img src="/pic2.jpg" alt="缩略图乙"/></a>
            <div class="detail-right"><a href="/news/1002"><h2>格隆汇资讯乙</h2></a>
              <div class="time"><span>研报</span><span>•</span><span>1小时前</span></div>
            </div>
          </div>
        </div>
      </div>`;
    const { calls } = mockFetchRouting([{ match: "gelonghui.com", body: () => html }]);
    const items = await gelonghuiHotboard();
    expect(calls[0].url).toContain("https://www.gelonghui.com/news/");
    expect(items.map((item) => item.title)).toEqual(["格隆汇资讯甲", "格隆汇资讯乙"]);
    expect(items[0]).toMatchObject({ id: "/news/1001", url: "https://www.gelonghui.com/news/1001" });
  });

  it("scrapes fastbull express news html with bracket-title extraction and path handling", async () => {
    const html = `
      <div class="main-content">
        <div class="content-list news-list" data-date="1724400000000">
          <a class="title_name">【法布快讯标题甲】法布快讯补充说明文字</a>
          <span data-href="/cn/fastshort/20240823/123"></span>
        </div>
        <div class="content-list news-list" data-date="1724400001000">
          <a class="title_name">无括号标题乙</a>
          <span data-id="456"></span>
        </div>
      </div>`;
    const { calls } = mockFetchRouting([{ match: "fastbull.com", body: () => html }]);
    const items = await fastbullFlashHotboard();
    expect(calls[0].url).toContain("https://www.fastbull.com/cn/express-news");
    expect(items).toHaveLength(2);
    // data-href 存在时直接用绝对路径;data-href 缺失回退 data-id 并拼 /cn/fastshort/ 前缀。
    expect(items[0]).toMatchObject({ id: "/cn/fastshort/20240823/123", title: "法布快讯标题甲", url: "https://www.fastbull.com/cn/fastshort/20240823/123" });
    expect(items[1]).toMatchObject({ id: "456", title: "无括号标题乙", url: "https://www.fastbull.com/cn/fastshort/456" });
  });

  it("parses the jin10 flash_newest.js variable payload and filters channel-5 entries", async () => {
    const payload = `var newest = ${JSON.stringify([
      { id: "j10-1", time: "2024-08-23 10:00:00", type: 1, data: { pic: "", title: "【金十快讯标题甲】金十快讯补充内容", source: "", content: "" }, important: 1, tags: [], channel: [1], remark: [] },
      { id: "j10-2", time: "2024-08-23 09:59:00", type: 1, data: { pic: "", source: "", content: "无标题金十<b>加粗</b>快讯乙" }, important: 0, tags: [], channel: [1], remark: [] },
      { id: "j10-3", time: "2024-08-23 09:58:00", type: 1, data: { pic: "", title: "【频道五条目应被过滤】", content: "" }, important: 0, tags: [], channel: [5], remark: [] },
    ])};`;
    const { calls } = mockFetchRouting([{ match: "jin10.com", body: () => payload }]);
    const items = await jin10Hotboard();
    expect(calls[0].url).toContain("https://www.jin10.com/flash_newest.js?t=");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "j10-1", title: "金十快讯标题甲", url: "https://flash.jin10.com/detail/j10-1", summary: "金十快讯补充内容", heatLabel: "✰" });
    // content 回退 + <b> 标签剥离;无括号标题整体作 title,无摘要/标记。
    expect(items[1]).toMatchObject({ id: "j10-2", title: "无标题金十加粗快讯乙", url: "https://flash.jin10.com/detail/j10-2" });
    expect(items[1]!.summary).toBeUndefined();
    expect(items[1]!.heatLabel).toBeUndefined();
  });

  it("parses mktnews flash api with origin headers and important markers", async () => {
    const { calls } = mockFetchRouting([
      {
        match: "api.mktnews.net",
        body: () => JSON.stringify({
          status: 0,
          message: "ok",
          data: [
            { id: "mk-1", type: 1, time: "2024-08-23T10:00:00+08:00", important: 1, data: { content: "【MKTNews标题甲】MKTNews正文甲", pic: "", title: "" }, remark: [], hot: false },
            { id: "mk-2", type: 1, time: "2024-08-23T09:00:00+08:00", important: 0, data: { content: "MKTNews无括号正文乙", pic: "", title: "MKTNews自带标题乙" }, remark: [], hot: false },
          ],
        }),
      },
    ]);
    const items = await mktnewsFlashHotboard();
    expect(calls[0].url).toContain("api.mktnews.net/api/flash?type=0&limit=50");
    expect(calls[0].headers["origin"]).toBe("https://mktnews.net");
    expect(calls[0].headers["referer"]).toBe("https://mktnews.net/");
    expect(items[0]).toMatchObject({
      id: "mk-1",
      title: "MKTNews标题甲",
      url: "https://mktnews.net/flashDetail.html?id=mk-1",
      summary: "【MKTNews标题甲】MKTNews正文甲",
      heatLabel: "Important",
    });
    expect(items[1]).toMatchObject({ id: "mk-2", title: "MKTNews自带标题乙" });
    expect(items[1]!.heatLabel).toBeUndefined();
  });
});

describe("finance hotboard getters throw on empty payloads", () => {
  it("rejects every finance getter when the platform returns no rows", async () => {
    mockFetchRouting([
      { match: "api-one.wallstcn.com", body: () => JSON.stringify({ data: { items: [] } }) },
      { match: "cls.cn", body: () => JSON.stringify({ data: [] }) },
      { match: "xueqiu.com/hq", body: () => "" },
      { match: "stock.xueqiu.com", body: () => JSON.stringify({ data: { items: [{ code: "AD", name: "广告", percent: 1, exchange: "AD", ad: 1 }] } }) },
      { match: "gelonghui.com", body: () => "<html><body>空页面</body></html>" },
      { match: "fastbull.com", body: () => "<html><body>空页面</body></html>" },
      { match: "jin10.com", body: () => "var newest = [];" },
      { match: "api.mktnews.net", body: () => JSON.stringify({ status: 0, message: "ok", data: [] }) },
    ]);
    await expect(wallstreetcnQuickHotboard()).rejects.toThrow("华尔街见闻快讯未返回可用条目");
    await expect(clsHotHotboard()).rejects.toThrow("财联社热门榜未返回可用条目");
    // 雪球:仅剩广告行时过滤后为空。
    await expect(xueqiuHotstockHotboard()).rejects.toThrow("雪球热股榜未返回可用条目");
    await expect(gelonghuiHotboard()).rejects.toThrow("格隆汇资讯未返回可用条目");
    await expect(fastbullFlashHotboard()).rejects.toThrow("法布财经快讯未返回可用条目");
    await expect(jin10Hotboard()).rejects.toThrow("金十数据快讯未返回可用条目");
    await expect(mktnewsFlashHotboard()).rejects.toThrow("MKTNews 快讯未返回可用条目");
  });
});
