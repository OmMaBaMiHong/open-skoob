import { afterEach, expect, it, vi } from "vitest";
import { novelItem } from "../hotboard/sources/fiction/template.js";
import { qidianFictionBoard } from "../hotboard/sources/fiction/qidian.js";
import { fanqieFictionBoard } from "../hotboard/sources/fiction/fanqie.js";
import { dianzhongShortBoard } from "../hotboard/sources/fiction/short.js";

afterEach(() => vi.unstubAllGlobals());
it("keeps real cover URLs optional and excludes unsupported schemes", () => {
  const base = { id: "book", title: "书", url: "https://example.com/book" };
  expect(novelItem({ ...base, coverUrl: "https://example.com/cover.jpg" }).meta?.coverUrl).toBe("https://example.com/cover.jpg");
  expect(novelItem(base).meta?.coverUrl).toBeUndefined();
  expect(novelItem({ ...base, coverUrl: "javascript:alert(1)" }).meta?.coverUrl).toBeUndefined();
});
it("matches Qidian covers by book id, not placeholder or image order", async () => {
  const html = `<img src="placeholder.png" data-src="//bookcover.yuewen.com/qdbimg/349573/456/180"><img data-src="//bookcover.yuewen.com/qdbimg/349573/123/180"><script id="vite-plugin-ssr_pageContext">${JSON.stringify({ pageContext: { pageProps: { pageData: { records: [{ bid: "123", bName: "小说", rankCnt: "4.75万月票" }] } } } })}</script>`;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(html)));
  const [item] = await qidianFictionBoard("yuepiao")();
  expect(item?.meta?.coverUrl).toBe("https://bookcover.yuewen.com/qdbimg/349573/123/180");
  expect(item?.heatLabel).toContain("4.75万月票");
});
it("preserves Fanqie's signed thumbnail URL", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { result: [{ book_id: "1", book_name: "小说", thumb_url: "https://example.com/1.jpg?signature=abc" }] } })));
  expect((await fanqieFictionBoard())[0]?.meta?.coverUrl).toBe("https://example.com/1.jpg?signature=abc");
});
it("joins Dianzhong image-only anchors to the correct book and decodes ampersands", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response('<a href="/book/123"><img src="https://example.com/123.jpg?a=1&amp;b=2"></a><a href="/book/123">小说 7.7分</a>')));
  const [item] = await dianzhongShortBoard();
  expect(item?.meta?.coverUrl).toBe("https://example.com/123.jpg?a=1&b=2");
  expect(item?.heatLabel).toBe("7.7分");
});
