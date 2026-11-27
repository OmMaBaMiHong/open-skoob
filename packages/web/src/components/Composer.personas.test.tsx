// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";
const personas = vi.hoisted(() => [
  { name: "我的智能体", summary: "本人", kind: "user", evolution: { stage: 1 }, skillAssetIds: [], ref: { kind: "user-agent", id: "user-me" } },
  { name: "狗头军师", summary: "选择沟通策略并按反馈调整", kind: "role", evolution: { stage: 3 }, skillAssetIds: ["42"], ref: { kind: "template-resource", id: "template-resource:84:1" } },
  { name: "历练伙伴", summary: "有目标处理与反馈调整能力", kind: "role", evolution: { stage: 3 }, skillAssetIds: [], ref: { kind: "template", id: "experienced" } },
]);
vi.mock("../hooks/use-composer-personas", async original => ({ ...await original<object>(), useComposerPersonas: () => ({ items: personas, loading: false, error: null }) }));
vi.mock("../lib/prompt-library", async original => ({ ...await original<object>(), usePromptLibrary: () => ({ loading: false, error: null, library: { steps: {}, templates: [] } }) }));
it("uses one menu, renders all three suffixes, deduplicates bound methods and selects the original identity", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  let selection = EMPTY_SUMMON;
  function View() {
    const [summoned, setSummoned] = useState<Summoned>(EMPTY_SUMMON); selection = summoned;
    return <Composer value="原草稿" onChange={vi.fn()} onSend={vi.fn()} summoned={summoned} onSummonedChange={setSummoned}
      skills={[{ id: "strategist-romance", assetId: "42", name: "狗头军师", catalogGroup: "strategist" }]}
      agents={[]} genres={[]} templates={[]} files={[]} onFilesChange={vi.fn()} />;
  }
  try {
    await act(async () => root.render(<View />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="添加"]')!.click());
    const menu = document.body.querySelector('[data-testid="composer-add-menu"]')!;
    expect(menu.textContent).not.toContain("天王分身");
    await act(async () => [...menu.querySelectorAll('button')].find(button => button.textContent === "智能体")!.click());
    const list = document.body.querySelector('[data-testid="composer-section-menu"]')!;
    expect(list.textContent).toContain("我的智能体 · 原型体");
    expect(list.textContent).toContain("狗头军师 · 破界者");
    expect(list.textContent).toContain("历练伙伴 · 破界者");
    expect([...list.querySelectorAll('[role="option"]')].filter(button => button.textContent?.includes("狗头军师"))).toHaveLength(1);
    await act(async () => [...list.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(button => button.textContent?.includes("我的智能体"))!.click());
    expect(selection.caps).toEqual([{ ref: { kind: "user-agent", id: "user-me" }, label: "我的智能体" }]);
    expect(host.querySelector('textarea')?.value).toBe("原草稿");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
