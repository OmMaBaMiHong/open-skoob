// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrainstormGallery } from "./BrainstormGallery";

let host: HTMLDivElement, stage: HTMLDivElement, root: Root;
let props: ComponentProps<typeof BrainstormGallery>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); stage = document.createElement("div");
  document.body.append(stage, host); root = createRoot(host);
  props = { shell: "web", featuredTarget: stage, cards: [], loading: true, error: null, hasMore: false,
    onOpen: vi.fn(), onChoose: vi.fn(), choosingId: null, chooseError: null,
    onRetry: vi.fn(), onLoadMore: vi.fn(), onBrowseChange: vi.fn() };
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); stage.remove(); });
async function render(next: Partial<typeof props> = {}) {
  props = { ...props, ...next };
  await act(async () => root.render(<BrainstormGallery {...props} />));
}
const card = (id: string) => ({ id, title: `真实故事 ${id}`, genre: "奇幻", premise: "故事前提", synopsis: "故事摘要", imageUrl: null,
  fullPlan: null, originalTitle: "来源话题", coreConflict: "冲突", protagonist: "主角", batchDate: "2026-10-04" }) as ComponentProps<typeof BrainstormGallery>["cards"][number];

it("keeps loading, empty and retry feedback in the featured stage", async () => {
  await render();
  expect(stage.textContent).toContain("正在寻找故事灵感");
  expect(host.querySelector("[aria-label='故事灵感']")?.hasAttribute("hidden")).toBe(true);
  await render({ loading: false });
  expect(stage.textContent).toContain("好故事，从你的一个想法开始");
  await render({ error: "connection failed" });
  expect(stage.textContent).toContain("灵感暂时未能加载");
  await act(async () => stage.querySelector("button")!.click());
  expect(props.onRetry).toHaveBeenCalledOnce();
});

it("replaces stage feedback with a real card and keeps recommendations and details interactive", async () => {
  await render({ loading: false, error: "failed" });
  await render({ cards: [card("1"), card("2"), card("3")], error: null });
  expect(stage.querySelector("[role='status']")).toBeNull();
  expect(stage.querySelectorAll("article")).toHaveLength(1);
  expect(host.querySelectorAll("article")).toHaveLength(2);
  expect(host.querySelector("[aria-label='故事灵感']")?.hasAttribute("hidden")).toBe(false);
  await act(async () => stage.querySelector<HTMLButtonElement>(".inspiration-open")!.click());
  expect(props.onOpen).toHaveBeenCalledWith(props.cards[0]);
  await act(async () => host.querySelector<HTMLButtonElement>(".inspiration-use")!.click());
  expect(props.onChoose).toHaveBeenCalledWith(props.cards[1]);
});

it("releases the web stage when its source is hidden and keeps the client gallery in its own flow", async () => {
  await render({ cards: [card("1")] });
  expect(stage.querySelector("article")).not.toBeNull();
  await render({ featuredTarget: null });
  expect(stage.childElementCount).toBe(0);
  await render({ shell: "desktop", featuredTarget: stage });
  expect(stage.childElementCount).toBe(0);
  expect(host.querySelectorAll("article")).toHaveLength(1);
});


it("shows four equal client cards, pages by four and keeps search and per-card detail actions", async () => {
  await render({ shell: "desktop", featuredTarget: null, loading: false, cards: Array.from({ length: 8 }, (_, i) => card(String(i + 1))) });
  expect(host.querySelectorAll("article")).toHaveLength(4);
  expect(host.querySelector(".is-featured")).toBeNull();
  expect(host.querySelectorAll(".inspiration-open")).toHaveLength(4);
  expect(host.querySelectorAll("time")).toHaveLength(4);
  await act(async () => host.querySelector<HTMLButtonElement>(".inspiration-paging button")!.click());
  expect(host.querySelector("article")?.textContent).toContain("真实故事 5");
  await act(async () => host.querySelector<HTMLButtonElement>("article .inspiration-open")!.click());
  expect(props.onOpen).toHaveBeenCalledWith(props.cards[4]);
  await act(async () => host.querySelector<HTMLButtonElement>("[aria-label='上一组故事灵感']")!.click());
  expect(host.querySelector("article")?.textContent).toContain("真实故事 1");
  const search = host.querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "真实故事 8");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(host.querySelectorAll("article")).toHaveLength(1);
  expect(host.querySelector("article")?.textContent).toContain("真实故事 8");
});


it("opens newly requested older cards while preserving the server's order", async () => {
  await render({ shell: "desktop", featuredTarget: null, loading: false, hasMore: true, cards: [card("1"), card("2"), card("3"), card("4")] });
  await act(async () => host.querySelector<HTMLButtonElement>(".inspiration-toolbar button")!.click());
  expect(props.onLoadMore).toHaveBeenCalledOnce();
  await render({ cards: [...props.cards, card("5"), card("6")] });
  expect(host.querySelector("article")?.textContent).toContain("真实故事 5");
  expect(props.onBrowseChange).toHaveBeenLastCalledWith(false);
});
