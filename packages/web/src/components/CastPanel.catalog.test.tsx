// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { CastPanel } from "./CastPanel";

it("lists saved pending chapters under the planning stage and permits preview clicks", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const pick = vi.fn();
  try {
    await act(async () => root.render(<MemoryRouter><CastPanel bookTitle="书" stepsDone={4} stateOf={() => "waiting"} attemptOf={() => 1} activeType="chapter_plan" activeStepId={null} onPick={vi.fn()} chapters={[{ stepId: "chapter_write-1", number: 1, title: "已保存目录", wordCount: 0, state: "waiting" }]} onPickChapter={pick} /></MemoryRouter>));
    const plan = [...host.querySelectorAll('.cast-item-t')].find(node => node.textContent === "卷与循环")!;
    expect(plan.closest('.cast-item')?.parentElement?.querySelector('.cast-toc')).not.toBeNull();
    const chapter = host.querySelector<HTMLButtonElement>('.cast-toc-item')!;
    expect(chapter.textContent).toContain("待写");
    await act(async () => chapter.click());
    expect(pick).toHaveBeenCalledWith("chapter_write-1");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("preserves novel archive versions, graph navigation and the theater's initially collapsed catalog", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host), pick = vi.fn(), openGraph = vi.fn(), pickChapter = vi.fn();
  try {
    await act(async () => root.render(<MemoryRouter><CastPanel bookTitle="已保存的作品" stepsDone={2}
      stateOf={type => type === "intent" ? "done" : type === "worldview" ? "review" : type === "outline" ? "failed" : "waiting"}
      attemptOf={type => type === "intent" ? 3 : 1} activeType="worldview" activeStepId="chapter_write-2" onPick={pick}
      simulationEnabled={false} initialChaptersOpen={false} graphHref="/workbench/original/graph" onOpenGraph={openGraph}
      chapters={[{ stepId: "chapter_write-1", number: 1, title: "原稿", wordCount: 1200, state: "done" },
        { stepId: "chapter_write-2", number: 2, title: "候选稿", wordCount: 900, state: "review" }]}
      onPickChapter={pickChapter} /></MemoryRouter>));
    expect(host.querySelector(".cast-title")?.textContent).toBe("已保存的作品");
    expect(host.querySelector(".cast-meta")?.textContent).toBe("世界铸造中 · 2 / 6");
    expect(host.querySelector(".cast-bar i")?.getAttribute("style")).toBe("width: 33%;");
    expect(host.querySelector(".cast-item.is-done")?.textContent).toContain("√ v3");
    const current = host.querySelector<HTMLButtonElement>(".cast-item.is-current")!;
    expect(current.textContent).toContain("世界观生成");expect(current.textContent).toContain("待审阅");
    await act(async () => current.click());expect(pick).toHaveBeenCalledWith("worldview");
    await act(async () => host.querySelector<HTMLButtonElement>(".cast-item.is-waiting")!.click());
    expect(pick).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".cast-item.is-failed")?.textContent).toContain("失败");
    expect(host.textContent).toContain("按已确认章纲成文，完成审校与结算。");
    const graph = host.querySelector<HTMLAnchorElement>(".cast-graph")!;
    expect(graph.getAttribute("href")).toBe("/workbench/original/graph");
    await act(async () => graph.click());expect(openGraph).toHaveBeenCalledOnce();
    expect(host.querySelector(".cast-toc-list[hidden]")).not.toBeNull();
    const toggle = host.querySelector<HTMLButtonElement>(".cast-toc-head")!;
    await act(async () => toggle.click());
    expect(host.querySelector(".cast-toc-item.is-done")?.textContent).toContain("1200字");
    const selected = host.querySelector<HTMLButtonElement>(".cast-toc-item.is-current")!;
    expect(selected.textContent).toContain("候选稿");expect(selected.textContent).toContain("待审阅");
    await act(async () => selected.click());expect(pickChapter).toHaveBeenCalledWith("chapter_write-2");
    await act(async () => toggle.click());expect(host.querySelector(".cast-toc-list[hidden]")).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
