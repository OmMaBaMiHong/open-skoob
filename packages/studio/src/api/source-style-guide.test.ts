import { mkdtemp, rm } from "node:fs/promises";
import { bookFs } from "@skoob/core";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SOURCE_STYLE_GUIDE_MARKER, STYLE_EXAMPLES_MARKER, SOURCE_FINALE_MARKER,
  defaultInheritScope, ensureSourceStyleGuide, inheritanceMounts, mountSourceInheritance,
  readSourceWritingProfile, renderSourceStyleGuide,
  type NovelSourceSkill,
} from "./source-style-guide.js";
import type { AuditGraphPort } from "./deconstruction-audit.js";
import { splitSignatureLine } from "./deconstruction-knowledge.js";

const skill: NovelSourceSkill = {
  id: "novel-source-doupo-abcdef123456",
  title: "斗破苍穹",
  graphId: "doupo",
};

const graph: AuditGraphPort = {
  async executeRead<T>(cypher: string): Promise<T[]> {
    // 写法按 skill 的链接从图谱读（Graph 节点上的 style），不读 skill 里的快照。
    if (cypher.includes("coalesce(g.style")) {
      return [{ style: JSON.stringify({ perspective: "第三人称限知", proseRhythm: "短句快切", suspensePattern: "章末钩子" }) }] as T[];
    }
    if (cypher.includes("GoldenThree")) {
      return [{ report: JSON.stringify({ openingApproach: "废柴开局，三章内翻身", observations: [
        { dimension: "金手指", finding: "戒指里的药老第一章就出声", chapter: 1 },
        ...Array.from({ length: 9 }, (_, i) => ({ dimension: "开篇观察", finding: `保留的开篇分析 ${i + 2}`, chapter: (i % 3) + 1 })),
      ], cautions: ["退婚桥段已被用烂"] }) }] as T[];
    }
    if (cypher.includes("signature-line")) {
      return [
        { evidence: "斗之力，三段！", label: "规则外显", chapter: 1 },
        { evidence: "三十年河东，三十年河西，莫欺少年穷！", label: "宣言", chapter: 5 },
      ] as T[];
    }
    return [
      { d: "hook", l: "悬念式", n: 40 },
      { d: "hook", l: "无", n: 9 },
      { d: "climax", l: "medium", n: 12 },
    ] as T[];
  },
};

describe("source style guide", () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

  it("splits 原句｜作用 and keeps unlabeled lines whole", () => {
    expect(splitSignatureLine("斗之力，三段！｜规则外显")).toEqual(["斗之力，三段！", "规则外显"]);
    expect(splitSignatureLine("先有安澜后有天")).toEqual(["先有安澜后有天", ""]);
  });

  it("renders style, the complete opening analysis and aggregate distributions without source quotes", async () => {
    const profile = await readSourceWritingProfile(graph, skill);
    const md = renderSourceStyleGuide([profile]);
    expect(md.startsWith(SOURCE_STYLE_GUIDE_MARKER)).toBe(true);
    expect(md).toContain("《斗破苍穹》");
    expect(md).toContain("- 视角：第三人称限知");
    expect(md).toContain("- 总体：废柴开局，三章内翻身");
    expect(md).toContain("保留的开篇分析 10");
    expect(md).toContain("照搬注意：退婚桥段已被用烂");
    expect(md).toContain("章末钩子：悬念式×40");
    expect(md).not.toContain("无×9");
    expect(md).not.toContain("斗之力，三段！");
    expect(md).not.toContain("三十年河东，三十年河西");
    expect(md).not.toContain("关键句样本");
    expect(md).toContain("不复述母本原句");
    expect(md).not.toContain("叙事距离");
  });

  it("retains legacy opening analysis while excluding its quoted hook", async () => {
    const legacyGraph: AuditGraphPort = { executeRead: async <T,>(cypher: string): Promise<T[]> =>
      cypher.includes("GoldenThree") ? [{ report: JSON.stringify({
        chapter1: { hookText: "原文钩子不能预载", personaContrast: "弱势身份和专业能力形成反差", immersionDesign: "先展示迫切困境" },
        chapter2: { goalStated: "让目标和代价同时出现" },
        chapter3: { advantageShown: "用行动展示优势" },
      }) }] as T[] : [] };
    const md = renderSourceStyleGuide([await readSourceWritingProfile(legacyGraph, skill)]);
    expect(md).toContain("弱势身份和专业能力形成反差");
    expect(md).toContain("让目标和代价同时出现");
    expect(md).toContain("用行动展示优势");
    expect(md).not.toContain("原文钩子不能预载");
  });

  it("writes the guide for source-template books and never overwrites an author's own guide", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-style-"));
    dirs.push(root);
    const deps = { projectRoot: root, graph, readSkill: async () => skill };
    const b1 = `style-a-${Date.now()}`, b2 = `style-b-${Date.now()}`;
    expect(await ensureSourceStyleGuide(b1, ["fresh-policy"], deps)).toMatchObject({ status: "off" });
    expect(await ensureSourceStyleGuide(b1, [skill.id], deps)).toMatchObject({ status: "written" });
    const written = await bookFs.readFile(join(root, "books", b1, "story", "style_guide.md"), "utf-8");
    expect(written).toContain("保留的开篇分析 10");
    expect(written).not.toContain("斗之力，三段！");
    // 同内容不重写
    expect(await ensureSourceStyleGuide(b1, [skill.id], deps)).toMatchObject({ status: "skipped" });

    await bookFs.mkdir(join(root, "books", b2, "story"), { recursive: true });
    await bookFs.writeFile(join(root, "books", b2, "story", "style_guide.md"), "# 我自己的文风\n", "utf-8");
    expect(await ensureSourceStyleGuide(b2, [skill.id], deps)).toMatchObject({ status: "skipped" });
    expect(await bookFs.readFile(join(root, "books", b2, "story", "style_guide.md"), "utf-8")).toBe("# 我自己的文风\n");

    const b3 = `style-c-${Date.now()}`;
    const editedGenerated = `${SOURCE_STYLE_GUIDE_MARKER}\n# 已生成指南中的作者修改\n请保留这段文字。\n`;
    await bookFs.mkdir(join(root, "books", b3, "story"), { recursive: true });
    await bookFs.writeFile(join(root, "books", b3, "story", "style_guide.md"), editedGenerated, "utf-8");
    expect(await ensureSourceStyleGuide(b3, [skill.id], { ...deps, preserveExisting: true })).toMatchObject({ status: "skipped" });
    expect(await bookFs.readFile(join(root, "books", b3, "story", "style_guide.md"), "utf-8")).toBe(editedGenerated);
  });

  it("mounts guide, expression examples and the finale card by scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-mount-"));
    dirs.push(root);
    const sequelSkill: NovelSourceSkill = { id: "novel-source-doupo-abcdef123456", title: "斗破苍穹", graphId: "doupo" };
    const serviceModule = await import("./novel-source-service.js");
    const readEvidence = vi.fn(async ({ nodeId, offset, maxCharacters }: { nodeId: string; offset?: number; maxCharacters?: number }) => {
      if (!/chapter-\d+/u.test(nodeId)) return { skillId: sequelSkill.id, found: false as const, message: "no chapter" };
      const total = 2_000;
      const corpus = "萧炎握紧了手中的重尺，一步一步走上台阶。".repeat(120).slice(0, total);
      const start = Math.min(offset ?? 0, total - 1);
      return {
        skillId: sequelSkill.id, found: true as const, text: corpus.slice(start, start + (maxCharacters ?? 320)),
        offset: start, totalCharacters: total, hasMore: start + (maxCharacters ?? 320) < total, nextOffset: null,
        citation: {},
      };
    });
    vi.spyOn(serviceModule, "novelSkillService").mockReturnValue({ readEvidence } as never);
    // 图谱：写法事实 + 开篇报告 + 章节数 + 大纲尾 + major 角色
    const mountGraph: AuditGraphPort = {
      async executeRead<T>(cypher: string): Promise<T[]> {
        if (cypher.includes("coalesce(g.style")) {
          return [{ style: JSON.stringify({ perspective: "第三人称限知", dialoguePattern: "短对话推进" }) }] as T[];
        }
        if (cypher.includes("GoldenThree")) return [{ report: null }] as T[];
        if (cypher.includes("count(c)")) return [{ n: 20 }] as T[];
        if (cypher.includes("HAS_OUTLINE")) {
          return [{ kind: "卷纲", title: "终局卷", summary: "双帝之战落幕" }] as T[];
        }
        if (cypher.includes("e.tier = 'major'")) {
          return [{ name: "萧炎", type: "主角", persona: "斗帝" }] as T[];
        }
        if (cypher.includes("HAS_CHAPTER")) {
          return [{ number: 20, title: "终章", summary: "尘埃落定" }] as T[];
        }
        return [] as T[];
      },
    };
    const sequelIds = [sequelSkill.id, "sequel-policy"];
    const deps = { projectRoot: root, graph: mountGraph, readSkill: async () => sequelSkill, explicitScope: "full" };
    const b1 = `mount-a-${Date.now()}`;
    const report = await mountSourceInheritance(b1, sequelIds, deps);
    expect(report.scope).toBe("full");
    expect(report.styleGuide).toMatchObject({ status: "written" });
    expect(report.examples).toMatchObject({ status: "written" });
    expect(report.finale).toMatchObject({ status: "written" });
    const storyDir = join(root, "books", b1, "story");
    const examples = await bookFs.readFile(join(storyDir, "style_guide.examples.md"), "utf-8");
    expect(examples.startsWith(STYLE_EXAMPLES_MARKER)).toBe(true);
    expect(examples).toContain("章尾钩子样本");
    const finale = await bookFs.readFile(join(storyDir, "source_finale.md"), "utf-8");
    expect(finale.startsWith(SOURCE_FINALE_MARKER)).toBe(true);
    expect(finale).toContain("终局走向");
    expect(finale).toContain("萧炎");
    // 只借写法：例证照给，终局卡不挂；角色/境界由 server 侧 inheritanceMounts 分流
    const b2 = `mount-b-${Date.now()}`;
    const styleOnly = await mountSourceInheritance(b2, sequelIds, { ...deps, explicitScope: "style-only" });
    expect(styleOnly.scope).toBe("style-only");
    expect(styleOnly.examples).toMatchObject({ status: "written" });
    expect(styleOnly.finale).toMatchObject({ status: "off" });
    await expect(bookFs.readFile(join(root, "books", b2, "story", "source_finale.md"), "utf-8")).rejects.toThrow();
    // none：三件全 off，一个文件都不落
    const b3 = `mount-c-${Date.now()}`;
    const none = await mountSourceInheritance(b3, sequelIds, { ...deps, explicitScope: "none" });
    expect(none.styleGuide).toMatchObject({ status: "off" });
    expect(none.examples).toMatchObject({ status: "off" });
    expect(none.finale).toMatchObject({ status: "off" });
    // 档位推导与挂载开关
    expect(defaultInheritScope([sequelSkill.id, "sequel-policy"])).toBe("full");
    expect(defaultInheritScope([sequelSkill.id])).toBe("style-only");
    expect(defaultInheritScope(["fresh-policy"])).toBe("none");
    expect(inheritanceMounts("style-only", sequelIds)).toMatchObject({ styleGuide: true, cast: false, realmLadder: false, finale: false });
    expect(inheritanceMounts("full", sequelIds)).toMatchObject({ cast: true, realmLadder: true, finale: true });
    vi.restoreAllMocks();
  });
});
