import { describe, expect, it, vi } from "vitest";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BoardCard } from "./HotboardPanel";
import type { HotboardSnapshot } from "../lib/api";

vi.mock("../lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/api")>(),
  reportFunnelEvents: vi.fn().mockResolvedValue(undefined),
}));
const board: HotboardSnapshot = {
  id: "fiction-test", name: "小说榜", category: "fiction", domain: "fiction", status: "cache",
  home: "https://example.com",
  items: [{ id: "book-1", title: "一个完整的长书名", summary: "故事简介", url: "https://example.com/book", heat: 12345, meta: { author: "作者甲", category: "奇幻" } }],
};

describe("compact homepage boards", () => {
  it("keeps readable titles and one preview action with source metrics and no platform disclosures", () => {
    const html = renderToStaticMarkup(createElement(BoardCard, { board, compact: true, onPick: vi.fn(), onPreview: vi.fn() }));
    expect(html).toContain(board.items[0].title);
    expect(html.match(/aria-label="查看改写方案"/g)).toHaveLength(1);
    for (const restored of ["作者甲", "奇幻", "hb-heat", "1.2万", "热度", "采集时间未知"]) expect(html).toContain(restored);
    for (const removed of ["hb-sources", "暂无原文链接", "缓存"]) expect(html).not.toContain(removed);
  });
  it("both title and eye open the same source with full metrics", () => {
    const onPreview = vi.fn();
    const onPick = vi.fn();
    const buttons: { className?: string; onClick?: () => void }[] = [];
    const visit = (node: ReactNode): void => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!isValidElement<{ children?: ReactNode; className?: string; onClick?: () => void }>(node)) return;
      if (node.type === "button") buttons.push(node.props);
      // 预览钮已收编 IconButton（组件元素，type 不是字面 button）：按类名收，意图不变。
      if (typeof node.props.className === "string" && node.props.className.includes("hb-preview-btn")) buttons.push(node.props);
      visit(node.props.children);
    };
    visit(BoardCard({ board, compact: true, onPick, onPreview }));
    buttons.find(b => b.className === "hb-item")!.onClick!();
    // 预览钮已收编 IconButton：className 里带组件基类，按包含匹配（意图不变：找到那只眼睛）。
    buttons.find(b => b.className?.includes("hb-preview-btn"))!.onClick!();
    expect(onPick).not.toHaveBeenCalled();
    expect(onPreview).toHaveBeenCalledTimes(2);
    expect(onPreview.mock.calls[0][0]).toEqual(onPreview.mock.calls[1][0]);
    expect(onPreview.mock.calls[0][0]).toMatchObject({ itemId: "book-1", boardId: "fiction-test", url: board.items[0].url, domain: "fiction", sourceMetrics: { rank: 1, heat: 12345, metrics: { author: "作者甲", category: "奇幻" } } });
  });
});
