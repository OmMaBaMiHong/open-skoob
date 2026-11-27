import { afterEach, describe, expect, it, vi } from "vitest";
import iconv from "iconv-lite";
import { v2exShareHotboard } from "../hotboard/sources/v2ex.js";
import { kr36Hotboard } from "../hotboard/sources/36kr.js";
import { coolapkHotboard } from "../hotboard/sources/coolapk.js";
import { pcbetaWindows11Hotboard } from "../hotboard/sources/pcbeta.js";
import { solidotHotboard } from "../hotboard/sources/solidot.js";
import { hackernewsHotboard } from "../hotboard/sources/hackernews.js";
import { producthuntHotboard } from "../hotboard/sources/producthunt.js";
import { githubTrendingTodayHotboard } from "../hotboard/sources/github.js";
import { sspaiHotboard } from "../hotboard/sources/sspai.js";
import { aihotHotboard } from "../hotboard/sources/aihot.js";
import { linuxdoHotboard } from "../hotboard/sources/linuxdo.js";
import { zaobaoHotboard } from "../hotboard/sources/zaobao.js";
import { sputniknewscnHotboard } from "../hotboard/sources/sputniknewscn.js";
import { cankaoxiaoxiHotboard } from "../hotboard/sources/cankaoxiaoxi.js";
import { kaopuHotboard } from "../hotboard/sources/kaopu.js";
import { steamHotboard } from "../hotboard/sources/steam.js";

/** 按 URL 子串路由的 fetch mock(照抄 hotboard.test.ts 的写法,body 支持二进制以覆盖 GB2312 页面)。 */
function mockFetchRouting(routes: ReadonlyArray<{ readonly match: string; readonly body: () => BodyInit }>): {
  readonly calls: ReadonlyArray<{ readonly url: string; readonly init?: RequestInit }>;
} {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    const route = routes.find((candidate) => url.includes(candidate.match));
    return new Response(route ? route.body() : "{}", { status: 200 });
  });
  return { calls };
}

function rssXml(items: ReadonlyArray<{ title: string; link: string; description?: string }>): string {
  const body = items.map((item) => `
    <item>
      <title>${item.title}</title>
      <link>${item.link}</link>
      <guid>${item.link}</guid>
      ${item.description ? `<description><![CDATA[<p>${item.description}</p>]]></description>` : ""}
    </item>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>测试源</title>${body}</channel></rss>`;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("newsnow-ported hotboard sources (tech)", () => {
  it("v2ex merges four json feeds and sorts by date desc", async () => {
    const feed = (id: string, title: string, updated: string) => JSON.stringify({
      version: "https://jsonfeed.org/version/1.1",
      title: "V2EX",
      items: [{ id, url: `https://www.v2ex.com/t/${id}`, title, date_modified: updated, date_published: updated }],
    });
    mockFetchRouting([
      { match: "v2ex.com/feed/create", body: () => feed("t-create", "V2EX 分享帖-创造", "2026-08-23T08:00:00Z") },
      { match: "v2ex.com/feed/ideas", body: () => feed("t-ideas", "V2EX 分享帖-奇思", "2026-08-22T08:00:00Z") },
      { match: "v2ex.com/feed/programmer", body: () => feed("t-prog", "V2EX 分享帖-程序员", "2026-08-23T09:30:00Z") },
      { match: "v2ex.com/feed/share", body: () => feed("t-share", "V2EX 分享帖-分享", "2026-08-23T10:00:00Z") },
    ]);
    const items = await v2exShareHotboard();
    expect(items.map((item) => item.id)).toEqual(["t-share", "t-prog", "t-create", "t-ideas"]);
    expect(items[0]).toMatchObject({ title: "V2EX 分享帖-分享", url: "https://www.v2ex.com/t/t-share" });
  });

  it("36kr renqi parses article items with heat label and summary", async () => {
    const html = `
      <div>
        <div class="article-item-info">
          <a class="article-item-title weight-bold" href="/p/3111111111111111">36氪人气文章甲</a>
          <a class="article-item-description ellipsis-2">这里是文章摘要</a>
          <div class="kr-flow-bar-author">作者甲</div>
          <div class="kr-flow-bar-hot"><span>12.3万热度</span></div>
        </div>
        <div class="article-item-info"><span>空节点应被忽略</span></div>
      </div>`;
    const { calls } = mockFetchRouting([{ match: "36kr.com/hot-list", body: () => html }]);
    const items = await kr36Hotboard();
    expect(calls[0]?.url).toContain("https://36kr.com/hot-list/renqi/");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "3111111111111111",
      title: "36氪人气文章甲",
      url: "https://36kr.com/p/3111111111111111",
      heatLabel: "作者甲  |  12.3万热度",
      summary: "这里是文章摘要",
    });
  });

  it("coolapk signs the request and falls back to message text for titles", async () => {
    const payload = JSON.stringify({
      data: [
        { id: "ck-1", message: "<p>多行\n内容</p>", editor_title: "酷安热帖甲", url: "/feed/123?shareKey=x", targetRow: { subTitle: "374.4万热度" } },
        { id: "ck-2", message: "酷安热帖乙正文\n第二行", editor_title: "", url: "/feed/456", targetRow: {} },
      ],
    });
    const { calls } = mockFetchRouting([{ match: "api.coolapk.com", body: () => payload }]);
    const items = await coolapkHotboard();
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["X-App-Id"]).toBe("com.coolapk.market");
    expect(headers["X-App-Token"]).toMatch(/^[0-9a-f]{32}/u);
    expect(headers["X-App-Token"]).toContain("0x");
    expect(items[0]).toMatchObject({
      id: "ck-1",
      title: "酷安热帖甲",
      url: "https://www.coolapk.com/feed/123?shareKey=x",
      heatLabel: "374.4万热度",
    });
    expect(items[1]).toMatchObject({ id: "ck-2", title: "酷安热帖乙正文" });
  });

  it("pcbeta windows11 parses the discuz rss feed", async () => {
    const xml = rssXml([{ title: "远景论坛 Win11 帖子甲", link: "https://bbs.pcbeta.com/viewthread-1-1.html", description: "Win11 更新讨论" }]);
    mockFetchRouting([{ match: "pcbeta.com", body: () => xml }]);
    const items = await pcbetaWindows11Hotboard();
    expect(items[0]).toMatchObject({ title: "远景论坛 Win11 帖子甲", url: "https://bbs.pcbeta.com/viewthread-1-1.html", summary: "Win11 更新讨论" });
  });

  it("solidot parses the official rss feed", async () => {
    const xml = rssXml([{ title: "Solidot 资讯甲", link: "https://www.solidot.org/story?sid=1001", description: "内核发布新版本" }]);
    mockFetchRouting([{ match: "solidot.org", body: () => xml }]);
    const items = await solidotHotboard();
    expect(items[0]).toMatchObject({ id: "https://www.solidot.org/story?sid=1001", title: "Solidot 资讯甲", summary: "内核发布新版本" });
  });

  it("hackernews parses rows and score labels from the homepage html", async () => {
    const html = `
      <table>
        <tr class="athing" id="10001"><td><span class="titleline"><a href="https://example.com/one">Show HN: Hacker News 甲</a></span></td></tr>
        <tr><td><span id="score_10001">512 points</span></td></tr>
        <tr class="athing" id="10002"><td><span class="titleline"><a href="https://example.com/two">Hacker News 乙</a></span></td></tr>
        <tr><td><span id="score_10002">1 point</span></td></tr>
      </table>`;
    mockFetchRouting([{ match: "news.ycombinator.com", body: () => html }]);
    const items = await hackernewsHotboard();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "10001", title: "Show HN: Hacker News 甲", url: "https://news.ycombinator.com/item?id=10001", heatLabel: "512 points" });
  });

  it("producthunt uses graphql when the token env exists", async () => {
    const original = process.env.PRODUCTHUNT_API_TOKEN;
    process.env.PRODUCTHUNT_API_TOKEN = "test-token";
    try {
      const payload = JSON.stringify({ data: { posts: { edges: [
        { node: { id: "ph-1", name: "Product Hunt 产品甲", tagline: "一句话口号", votesCount: 233, url: "https://www.producthunt.com/posts/jia", slug: "jia" } },
      ] } } });
      const { calls } = mockFetchRouting([
        { match: "api.producthunt.com", body: () => payload },
        { match: "producthunt.com/feed", body: () => rssXml([{ title: "Product Hunt RSS 甲", link: "https://www.producthunt.com/posts/rss-1" }]) },
      ]);
      const items = await producthuntHotboard();
      const init = calls[0]?.init;
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-token");
      const requestBody = JSON.parse(String(init?.body)) as { variables: { postedAfter: string } };
      expect(requestBody.variables.postedAfter).toMatch(/T00:00:00\.000[+-]\d{2}:\d{2}$/u);
      expect(items[0]).toMatchObject({
        id: "ph-1",
        title: "Product Hunt 产品甲",
        url: "https://www.producthunt.com/posts/jia",
        heat: 233,
        heatLabel: " △︎ 233",
        summary: "一句话口号",
      });
    } finally {
      if (original === undefined) delete process.env.PRODUCTHUNT_API_TOKEN;
      else process.env.PRODUCTHUNT_API_TOKEN = original;
    }
  });

  it("producthunt falls back to rss without the token", async () => {
    const original = process.env.PRODUCTHUNT_API_TOKEN;
    delete process.env.PRODUCTHUNT_API_TOKEN;
    try {
      mockFetchRouting([
        { match: "producthunt.com/feed", body: () => rssXml([{ title: "Product Hunt RSS 甲", link: "https://www.producthunt.com/posts/rss-1" }]) },
      ]);
      const items = await producthuntHotboard();
      expect(items[0]).toMatchObject({ title: "Product Hunt RSS 甲", url: "https://www.producthunt.com/posts/rss-1" });
    } finally {
      if (original !== undefined) process.env.PRODUCTHUNT_API_TOKEN = original;
    }
  });

  it("github trending parses repo title, stars and description", async () => {
    const html = `
      <main><div class="Box"><div data-hpc>
        <article>
          <h2><a href="/owner/repo-a">owner / repo-a</a></h2>
          <p>一个灵气复苏的工具库</p>
          <a href="/owner/repo-a/stargazers">1,234</a>
        </article>
        <article>
          <h2><a href="/owner/repo-b">owner / repo-b</a></h2>
        </article>
      </div></div></main>`;
    mockFetchRouting([{ match: "github.com/trending", body: () => html }]);
    const items = await githubTrendingTodayHotboard();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "/owner/repo-a",
      title: "owner / repo-a",
      url: "https://github.com/owner/repo-a",
      heat: 1234,
      heatLabel: "✰ 1,234",
      summary: "一个灵气复苏的工具库",
    });
    expect(items[1]).not.toHaveProperty("heat");
  });

  it("sspai maps hot-article tag page entries to post urls", async () => {
    const payload = JSON.stringify({ data: [{ id: 800001, title: "少数派热文甲" }, { id: 800002, title: "少数派热文乙" }] });
    const { calls } = mockFetchRouting([{ match: "sspai.com/api", body: () => payload }]);
    const items = await sspaiHotboard();
    expect(calls[0]?.url).toContain("tag=%E7%83%AD%E9%97%A8%E6%96%87%E7%AB%A0");
    expect(items[0]).toMatchObject({ id: "800001", title: "少数派热文甲", url: "https://sspai.com/post/800001" });
    expect(items).toHaveLength(2);
  });

  it("sspai throws when the tag page returns no data", async () => {
    mockFetchRouting([{ match: "sspai.com/api", body: () => JSON.stringify({ data: [] }) }]);
    await expect(sspaiHotboard()).rejects.toThrow("少数派热文未返回可用条目");
  });

  it("aihot maps json items with source/category labels and summary", async () => {
    const payload = JSON.stringify({ items: [
      { id: "ai-1", title: "AIHOT 资讯甲", url: "https://example.com/ai-1", source: "机器之心", category: "模型", summary: "模型摘要" },
      { id: "ai-2", title: "AIHOT 资讯乙", url: "https://example.com/ai-2", source: "量子位" },
    ] });
    mockFetchRouting([
      { match: "aihot.virxact.com/api", body: () => payload },
      { match: "aihot.virxact.com/feed", body: () => rssXml([{ title: "AIHOT RSS 甲", link: "https://example.com/ai-rss" }]) },
    ]);
    const items = await aihotHotboard();
    expect(items[0]).toMatchObject({ id: "ai-1", title: "AIHOT 资讯甲", heatLabel: "机器之心 · 模型", summary: "模型摘要" });
    expect(items[1]).toMatchObject({ heatLabel: "量子位" });
    expect(items[1]).not.toHaveProperty("summary");
  });

  it("aihot falls back to rss when the json api returns no items", async () => {
    mockFetchRouting([
      { match: "aihot.virxact.com/api", body: () => JSON.stringify({ items: [] }) },
      { match: "aihot.virxact.com/feed", body: () => rssXml([{ title: "AIHOT RSS 甲", link: "https://example.com/ai-rss" }]) },
    ]);
    const items = await aihotHotboard();
    expect(items[0]).toMatchObject({ title: "AIHOT RSS 甲", url: "https://example.com/ai-rss" });
  });

  it("linuxdo filters pinned/archived/invisible topics from the daily top", async () => {
    const payload = JSON.stringify({ topic_list: { topics: [
      { id: 1, title: "置顶公告", visible: true, archived: false, pinned: true },
      { id: 2, title: "已归档帖", visible: true, archived: true, pinned: false },
      { id: 3, title: "隐藏帖", visible: false, archived: false, pinned: false },
      { id: 4, title: "LINUX DO 热帖甲", visible: true, archived: false, pinned: false },
      { id: 5, title: "LINUX DO 热帖乙", visible: true, archived: false, pinned: false },
    ] } });
    mockFetchRouting([{ match: "linux.do/top", body: () => payload }]);
    const items = await linuxdoHotboard();
    expect(items.map((item) => item.title)).toEqual(["LINUX DO 热帖甲", "LINUX DO 热帖乙"]);
    expect(items[0]).toMatchObject({ id: "4", url: "https://linux.do/t/topic/4" });
  });
});

describe("newsnow-ported hotboard sources (world)", () => {
  it("zaobao decodes gb2312 html from raw bytes", async () => {
    const html = `
      <div class="list-block">
        <a class="item" href="/realtime/1001.html"><div class="eps">联合早报今热闻甲</div><div class="pdt10">08-23 10:00</div></a>
        <a class="item" href="/realtime/1002.html"><div class="eps">联合早报今热闻乙</div><div class="pdt10">08-23 09:00</div></a>
      </div>`;
    const { calls } = mockFetchRouting([
      { match: "zaochenbao.com", body: () => iconv.encode(html, "gb2312") },
    ]);
    const items = await zaobaoHotboard();
    expect(calls[0]?.url).toBe("https://www.zaochenbao.com/realtime/");
    expect(items.map((item) => item.title)).toEqual(["联合早报今热闻甲", "联合早报今热闻乙"]);
    expect(items[0]).toMatchObject({ id: "/realtime/1001.html", url: "https://www.zaochenbao.com/realtime/1001.html" });
  });

  it("sputniknewscn parses the lenta widget html directly", async () => {
    const html = `
      <div>
        <div class="lenta__item"><a href="/20260823-1001.html"><span class="lenta__item-text">卫星通讯社头条甲</span><span class="lenta__item-date" data-unixtime="1755900000"></span></a></div>
        <div class="lenta__item"><a href="/20260823-1002.html"><span class="lenta__item-text">卫星通讯社头条乙</span></a></div>
      </div>`;
    const { calls } = mockFetchRouting([{ match: "sputniknews.cn", body: () => html }]);
    const items = await sputniknewscnHotboard();
    expect(calls[0]?.url).toBe("https://sputniknews.cn/services/widget/lenta/");
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ id: "/20260823-1001.html", title: "卫星通讯社头条甲", url: "https://sputniknews.cn/20260823-1001.html" });
  });

  it("cankaoxiaoxi merges three channel jsons sorted by publish time desc", async () => {
    const channel = (id: string, title: string, publishTime: string) =>
      JSON.stringify({ list: [{ data: { id, title, url: `http://example.com/${id}.html`, publishTime } }] });
    mockFetchRouting([
      { match: "channel/zhongguo", body: () => channel("ckx-1", "参考消息中国甲", "2026-08-23 12:00:00") },
      { match: "channel/guandian", body: () => channel("ckx-2", "参考消息观点甲", "2026-08-23 09:00:00") },
      { match: "channel/gj", body: () => channel("ckx-3", "参考消息国际甲", "2026-08-23 11:00:00") },
    ]);
    const items = await cankaoxiaoxiHotboard();
    expect(items.map((item) => item.title)).toEqual(["参考消息中国甲", "参考消息国际甲", "参考消息观点甲"]);
    expect(items[0]).toMatchObject({ id: "ckx-1", url: "http://example.com/ckx-1.html" });
  });

  it("kaopu parses article cards and dedupes story links", async () => {
    const html = `
      <div>
        <article>
          <h2>靠谱新闻头条甲</h2>
          <p>这是一段摘要</p>
          <a href="/story/abc-1">阅读全文</a>
          <div class="story-meta"><span>2 小时前</span></div>
          <div class="story-provenance">来源:新华报刊</div>
        </article>
        <article>
          <h2>靠谱新闻重复帖</h2>
          <a href="/story/abc-1">阅读全文</a>
        </article>
        <article>
          <h2>靠谱新闻头条乙</h2>
          <a href="/story/abc-2">阅读全文</a>
        </article>
      </div>`;
    mockFetchRouting([{ match: "kaopu.news", body: () => html }]);
    const items = await kaopuHotboard();
    expect(items.map((item) => item.title)).toEqual(["靠谱新闻头条甲", "靠谱新闻头条乙"]);
    expect(items[0]).toMatchObject({ url: "https://kaopu.news/story/abc-1", summary: "这是一段摘要", heatLabel: "来源:新华报刊" });
  });

  it("steam parses current player counts into heat and heatLabel", async () => {
    const html = `
      <div id="detailStats"><table>
        <tr class="player_count_row">
          <td><span class="currentServers">1,234,567</span></td>
          <td><a class="gameLink" href="https://store.steampowered.com/app/730/">Counter-Strike 2</a></td>
        </tr>
        <tr class="player_count_row">
          <td><span class="currentServers">234,567</span></td>
          <td><a class="gameLink" href="https://store.steampowered.com/app/570/">Dota 2</a></td>
        </tr>
      </table></div>`;
    mockFetchRouting([{ match: "steampowered.com/stats", body: () => html }]);
    const items = await steamHotboard();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "https://store.steampowered.com/app/730/",
      title: "Counter-Strike 2",
      url: "https://store.steampowered.com/app/730/",
      heat: 1234567,
      heatLabel: "1,234,567",
    });
  });
});
