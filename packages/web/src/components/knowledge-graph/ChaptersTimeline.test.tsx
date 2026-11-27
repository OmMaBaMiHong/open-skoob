// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EntityDossierBody } from "./EntityDossierBody";
import { NodeHoverCardBody } from "./NodeHoverCardBody";
import type { EntityDossier, GraphNodeDetail, CharacterDossier } from "../../lib/api";

const dossier = (chapterCount: number): EntityDossier => ({
  id: "e1", name: "何欢", kind: "角色", category: "character",
  aliases: [], summary: "主角。", highlights: [],
  sections: [], structure: null, relations: [],
  chapters: Array.from({ length: chapterCount }, (_, i) => ({
    chapter: 16 + i,
    title: `第 ${16 + i} 章 测试章节${i + 1}`,
    text: `第 ${16 + i} 章的剧情摘要：何欢做了某件事。`,
    linked: i % 3 !== 2,
  })),
  chaptersTruncated: false, relationsTruncated: false,
  plotWeight: 93,
});

it("dossier body renders chapters as a readable timeline (12 shown, rest folded)", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<EntityDossierBody data={dossier(30)} />));
    const rows = host.querySelectorAll(".ed-timeline-row");
    expect(rows.length).toBe(12);
    expect(host.textContent).toContain("第16章");
    expect(host.textContent).toContain("测试章节1");
    expect(host.textContent).toContain("第 16 章的剧情摘要");
    expect(host.textContent).toContain("展开其余 18 条");
    expect(host.textContent).toContain("本书出场");
    // 展开后全部可见
    const more = host.querySelector("button.ed-more")!;
    act(() => { more.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(host.querySelectorAll(".ed-timeline-row").length).toBe(30);
    expect(host.textContent).toContain("收起");
  } finally {
    act(() => root.unmount());
  }
});

it("hover card shows compact chapter trail without duplicated chapter prefix", () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const detail: GraphNodeDetail = {
    card: { name: "何欢", cardType: "Character", summary: "主角", payload: "{}" },
    relations: [], events: [],
    chapters: [
      { number: 16, title: "第16章 元灵之地", summary: "何欢没有翻脸，反而向王增开出三个条件。" },
      { number: 17, title: "燕蝉语", summary: "宋玉代嫁随行。" },
      { number: 18, title: "水霜突破", summary: "" },
      { number: 19, title: "第19章 赫连冬衣", summary: "" },
      { number: 20, title: "第20章 又见故人", summary: "" },
    ],
  };
  const char: CharacterDossier = {
    name: "何欢", tier: "major", plotWeight: 93, type: "Character",
    aliases: [], summary: "", persona: "", appearance: "", bio: "", goal: "",
    conflict: "", abilities: "", relationships: "", growth: "", flowTags: [],
    firstChapter: 16, appearanceCount: 5, timeline: [], cycles: [], foreshadows: [],
  } as unknown as CharacterDossier;
  try {
    act(() => root.render(<NodeHoverCardBody detail={detail} character={char} />));
    const text = host.textContent ?? "";
    // 章号不再重复两遍
    expect(text).not.toContain("第16章 第16章");
    expect(text).toContain("出场轨迹 · 5 处");
    expect(text).toContain("元灵之地");
    expect(text).toContain("何欢没有翻脸");
    // 第 5 条折叠，提示点开档案
    expect(text).toContain("其余 1 处");
    expect(text).not.toContain("又见故人");
  } finally {
    act(() => root.unmount());
  }
});
