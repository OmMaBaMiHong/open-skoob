import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrainstormDeck } from "./BrainstormDeck";
import type { BrainstormCard } from "../lib/api";

const card = (id: string, batchDate: string) => ({ id, batchDate, title: `完整书名：${id}`, genre: "都市", originalTitle: "来源", synopsis: "简介", premise: "前提", protagonist: "主角", coreConflict: "冲突" }) as BrainstormCard;

describe("homepage brainstorm deck", () => {
  it("renders every loaded card in one rail across all dates", () => {
    const cards = Array.from({ length: 19 }, (_, i) => card(String(i), i < 13 ? "2026-09-18" : "2026-09-17"));
    const html = renderToStaticMarkup(createElement(BrainstormDeck, { cards, loading: false, error: null, hasMore: true, onOpen: () => {}, onLoadMore: () => {}, onRetry: () => {} }));
    expect((html.match(/class="bs-card(?: |")/g) ?? []).length).toBe(19);
    for (const item of cards) expect(html).toContain(item.title);
    expect(html).toContain('按日期定位脑洞');
    expect(html).not.toContain('第 1 桌');
  });
  it("exposes complete titles through real buttons and a history action", () => {
    const html = renderToStaticMarkup(createElement(BrainstormDeck, { cards: [card("长副标题", "2026-09-18")], loading: false, error: null, hasMore: true, onOpen: () => {}, onLoadMore: () => {}, onRetry: () => {} }));
    expect(html).toContain("完整书名：长副标题");
    expect(html).toMatch(/<button[^>]*class="bs-card/);
    expect(html).toContain("加载更早灵感");
  });
  it("reports an API failure as retryable rather than inventing an in-progress batch", () => {
    const html = renderToStaticMarkup(createElement(BrainstormDeck, { cards: [], loading: false, error: "灵感加载失败，点击重试", hasMore: false, onOpen: () => {}, onLoadMore: () => {}, onRetry: () => {} }));
    expect(html).toContain("灵感加载失败，点击重试");
    expect(html).not.toContain("生成中");
  });
});
