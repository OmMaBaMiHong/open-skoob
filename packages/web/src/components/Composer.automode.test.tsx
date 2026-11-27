// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { EMPTY_SUMMON } from "../types/composer";

vi.mock("../hooks/use-composer-personas", () => ({ useComposerPersonas: () => ({ items: [], loading: false, error: null }) }));
vi.mock("../hooks/use-composer-teams", () => ({ useComposerTeams: () => ({ teams: [], agentCards: [], setTeam: vi.fn(), setAgentCards: vi.fn() }) }));
vi.mock("../lib/prompt-library", async original => ({ ...await original<object>(), usePromptLibrary: () => ({ loading: false, error: null, library: { templates: [], steps: {} } }) }));

/* 推进方式常显 pill（用户裁决 2026-10-20）：挂在附件旁，点 pill 弹菜单选模式；
   自动态橙色点亮（is-auto）；与斜杠「模式」菜单共用同一状态；
   没传 onAutoRunChange 的输入台不出现。 */
it("opens the mode menu from the pill and applies the picked option", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host), onAutoRunChange = vi.fn();
  document.body.append(host);
  const render = (autoRun: boolean) => act(async () => root.render(<Composer value="" onChange={vi.fn()} onSend={vi.fn()}
    summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()} skills={[]} agents={[]} genres={[]} templates={[]}
    files={[]} onFilesChange={vi.fn()} autoRun={autoRun} onAutoRunChange={onAutoRunChange} />));
  try {
    await render(false);
    const pill = host.querySelector<HTMLButtonElement>(".cp-btn.cp-mode")!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("逐步");
    expect(pill.classList.contains("is-auto")).toBe(false);
    // 点 pill = 弹菜单（portal 到 body），不直接切换。
    await act(async () => pill.click());
    const menu = document.querySelector(".cp-mode-menu")!;
    expect(menu).not.toBeNull();
    const options = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];
    expect(options.map(o => o.querySelector(".cp-mode-option-head")?.textContent)).toEqual(["自动 · 一路到底", "逐步 · 每步确认"]);
    // 真实浏览器里 mousedown 先于 click：菜单选项上的 mousedown 不得把菜单关掉（portal 外点坑）。
    await act(async () => options[0]!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(document.querySelector(".cp-mode-menu")).not.toBeNull();
    await act(async () => options[0]!.click());
    expect(onAutoRunChange).toHaveBeenCalledWith(true);
    // 应用后 pill 显示当前模式并点亮。
    await render(true);
    const on = host.querySelector<HTMLButtonElement>(".cp-btn.cp-mode")!;
    expect(on.textContent).toContain("自动");
    expect(on.classList.contains("is-auto")).toBe(true);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("keeps the auto pill out of composers that do not support auto run", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host); document.body.append(host);
  try {
    await act(async () => root.render(<Composer value="" onChange={vi.fn()} onSend={vi.fn()}
      summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()} skills={[]} agents={[]} genres={[]} templates={[]}
      files={[]} onFilesChange={vi.fn()} />));
    expect(host.querySelector(".cp-mode")).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
