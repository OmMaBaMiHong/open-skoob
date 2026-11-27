// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EntityDossierBody } from "./EntityDossierBody";
import { ProfileRegenButton } from "./ProfileRegenButton";
import type { EntityDossier } from "../../lib/api";

const calls = vi.hoisted(() => ({ regen: vi.fn() }));
vi.mock("../../lib/api", async original => ({
  ...await original<object>(),
  regenEntityProfile: calls.regen,
}));

const dossier = (over: Partial<EntityDossier> = {}): EntityDossier => ({
  id: "e1", name: "丧钟", kind: "角色", category: "character",
  aliases: [], summary: "姜烬的骸骨猎犬。", highlights: [],
  sections: [], structure: null, relations: [],
  chapters: [], chaptersTruncated: false, relationsTruncated: false,
  plotWeight: 102, ...over,
});

it("dossier body shows the plot weight line", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<EntityDossierBody data={dossier()} />));
    expect(host.textContent).toContain("剧情权重 102");
  } finally {
    act(() => root.unmount());
  }
});

it("regen button runs, spins and reports completion", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.regen.mockResolvedValue({ regenerated: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const onRegenerated = vi.fn();
  try {
    await act(async () => root.render(<ProfileRegenButton graphId="g1" name="丧钟" onRegenerated={onRegenerated} />));
    const btn = host.querySelector("button.profile-regen-control")!;
    expect(btn.textContent).toContain("AI 补全档案");
    await act(async () => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(calls.regen).toHaveBeenCalledWith("g1", "丧钟");
    expect(onRegenerated).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("已补全");
  } finally {
    act(() => root.unmount());
  }
});

it("regen button surfaces the skip note when nothing improved", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.regen.mockResolvedValue({ regenerated: false, message: "档案已覆盖全部已知信息。" });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ProfileRegenButton graphId="g1" name="丧钟" />));
    const btn = host.querySelector("button.profile-regen-control")!;
    await act(async () => { btn.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(host.textContent).toContain("档案已覆盖全部已知信息。");
    expect(host.textContent).not.toContain("已补全");
  } finally {
    act(() => root.unmount());
  }
});
