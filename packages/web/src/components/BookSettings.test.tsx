// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { BookSettingsNavigation, BookSettingsStage } from "./BookSettings";
import { CastPanel } from "./CastPanel";
import { fetchAgentProfile, type GraphAgent } from "../lib/api";

vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchAgentProfile: vi.fn() }));
vi.mock("./simulation/AgentProfileModal", () => ({ AgentProfileModal: ({ target }: { target: { profile: GraphAgent } }) => <div>{target.profile.goal}</div> }));
const agents = [{ uid: "saved-uid", name: "林昭", kind: "character", bio: "已有摘要" },
  { uid: "rule", name: "电梯规则", kind: "rule" }, { uid: "custom", name: "特殊设定", kind: "自定义类别" }] as GraphAgent[];

it("places character settings directly below the graph archive, including empty categories and open kinds", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host), select = vi.fn();
  try {
    await act(async () => root.render(<MemoryRouter><CastPanel bookTitle="原作品" stepsDone={5} stateOf={() => "done"}
      attemptOf={() => 1} activeType="chapter_write" activeStepId="chapter_write-1" viewingSettings graphHref="/workbench/original/graph"
      onPick={vi.fn()} chapters={[{ stepId: "chapter_write-1", number: 1, title: "原章节", wordCount: 1000, state: "review" }]} onPickChapter={vi.fn()}
      settingsNavigation={<BookSettingsNavigation agents={agents} loading={false} error="" selected="character" onSelect={select} onRetry={vi.fn()} />} /></MemoryRouter>));
    const nav = host.querySelector('nav[aria-label="人物与设定"]')!;
    expect(nav.textContent).toContain("角色智能体1"); expect(nav.textContent).toContain("势力查看");
    expect(nav.textContent).toContain("自定义类别查看");
    expect(nav.previousElementSibling).toBe(host.querySelector(".cast-graph"));
    expect(host.textContent!.indexOf("角色智能体")).toBeLessThan(host.textContent!.indexOf("世界观生成"));
    expect(host.querySelector(".cast-item.is-current")).toBeNull();
    expect([...host.querySelectorAll(".cast-toc-item.is-current")]).toEqual([nav.querySelector('[aria-current="page"]')]);
    await act(async () => nav.querySelector<HTMLButtonElement>(".cast-toc-item")!.click());
    expect(select).toHaveBeenCalledWith("character");
    // 卡片级分组头（与图谱档案同级别）：外壳 cast-item，折叠行为与 aria 状态不变。
    const toggle = nav.querySelector<HTMLButtonElement>(".cast-toc.is-card > .cast-item")!;
    const controlled = toggle.getAttribute("aria-controls");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(nav.querySelector(".cast-toc-list")?.id).toBe(controlled);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(nav.querySelector(".cast-toc-list")?.getAttribute("hidden")).not.toBeNull();
    expect(nav.querySelector(".cast-toc-list")?.id).toBe(controlled);
    expect(nav.querySelector(".cast-toc-item")).toBeNull();
    expect(host.textContent).toContain("世界观生成");
    expect(host.querySelector(".cast-toc-head[aria-expanded='true']")?.textContent).toContain("章节目录");
    expect(select).toHaveBeenCalledTimes(1);
    await act(async () => toggle.click());
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toContain("角色智能体");
  } finally { await act(async () => root.unmount()); }
});

it("reads the clicked character by its saved UID and offers retry inside the profile dialog", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host); document.body.appendChild(host);
  vi.mocked(fetchAgentProfile).mockRejectedValueOnce(new Error("档案暂不可用"))
    .mockResolvedValueOnce({ ...agents[0], goal: "完整目标" } as GraphAgent);
  try {
    await act(async () => root.render(<BookSettingsStage kind="character" agents={agents} loading={false} error="" onRetry={vi.fn()} />));
    expect(fetchAgentProfile).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLButtonElement>(".dcw-ecard")!.click());
    expect(fetchAgentProfile).toHaveBeenCalledWith("saved-uid");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("档案暂不可用");
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "重试")!;
    await act(async () => retry.click());
    expect(host.textContent).toContain("完整目标"); expect(fetchAgentProfile).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
