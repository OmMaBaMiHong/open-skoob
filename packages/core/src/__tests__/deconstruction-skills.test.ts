/**
 * 拆书 Skill MD 装配层测试。
 *
 * 盯三件事：每一步都有合法的内置件（构建资产完整性）、
 * 占位符注入的漂移门（{{FIELD_DOCS}} 原样发给模型没人会发现）、
 * 覆盖件坏了回落内置而不是卡死。
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DECONSTRUCTION_STEPS, loadDeconstructionSkill, renderDeconstructionPrompt,
} from "../tianwang/deconstruction-skills.js";
import { chapterCardPromptDoc, chapterCardExampleJson } from "../tianwang/card-contract.js";
import {
  relationTypePromptDoc, NOVEL_RELATION_TYPES, normalizeRelationType,
} from "../tianwang/masters.js";

describe("内置件完整性", () => {
  it("每一步都有内置 Skill，且都过三章结构校验", () => {
    expect(DECONSTRUCTION_STEPS.length).toBeGreaterThanOrEqual(11);
    expect(DECONSTRUCTION_STEPS).toContain("golden-three");
    for (const step of DECONSTRUCTION_STEPS) {
      const body = loadDeconstructionSkill(step);
      expect(body.length, step).toBeGreaterThan(100);
      for (const section of ["## 职责", "## 规范", "## 输出"]) {
        expect(body, `${step} 缺 ${section}`).toContain(section);
      }
    }
  });

  /** 需要宿主注入才能渲染的步骤；其余步骤必须自渲染干净。 */
  const NEEDS_INJECTION: ReadonlySet<string> = new Set(["chapter-card", "relations"]);

  it("不需要注入的步骤渲染后没有残留占位符", () => {
    for (const step of DECONSTRUCTION_STEPS) {
      if (NEEDS_INJECTION.has(step)) continue;
      const prompt = renderDeconstructionPrompt(step);
      expect(prompt, step).not.toMatch(/\{\{[A-Z_]+\}\}/u);
    }
  });
});

describe("占位符注入", () => {
  it("requests bilingual metadata for new classifications inside each output item", () => {
    const prompt = renderDeconstructionPrompt("chapter-card", { inject: {
      FIELD_DOCS: chapterCardPromptDoc().join("\n"), EXAMPLE_JSON: chapterCardExampleJson(),
    } });
    expect(prompt).toContain("displayLabels");
    expect(prompt).toContain("不要改变外层 JSON 结构");
    expect(prompt).toContain("新类别自由命名");
    expect(renderDeconstructionPrompt("alias")).not.toContain("displayLabels");
  });
  it("关系步骤把固定类别摆给模型，先分关系与事件，再从类别里选、原词另存", () => {
    const prompt = renderDeconstructionPrompt("relations", {
      inject: { RELATION_TYPES: relationTypePromptDoc() },
    });
    // 类别一个都不能少——漏一类，模型只能落「其他关联」。
    for (const t of NOVEL_RELATION_TYPES) {
      expect(prompt, t.name).toContain(t.name);
      expect(prompt, t.zh).toContain(t.zh);
    }
    expect(prompt).toContain("只能从下面的类别里选");
    // 一次性动作不成类型：这是 3 本书涨出 248 个类型的根源。
    expect(prompt).toContain("nature:\"event\"");
    // 类别管可查询，原词管不失真：「道侣」要能原样留下。
    expect(prompt).toContain("`label` 写原文");
  });

  it("模型照着选出来的受控名，归一层原样放行", () => {
    for (const t of NOVEL_RELATION_TYPES) {
      expect(normalizeRelationType(t.name), t.name).toBe(t.name);
    }
    // 自由描述仍走词表兜底，认不出的交给调用方落 DISCOVERED_RELATION。
    expect(normalizeRelationType("主仆")).toBe("SUBORDINATE_TO");
    expect(normalizeRelationType("共享梦境")).toBeUndefined();
  });

  it("章节卡注入登记表内容后，字段说明与示例都在提示词里", () => {
    const prompt = renderDeconstructionPrompt("chapter-card", {
      inject: {
        FIELD_DOCS: chapterCardPromptDoc().join("\n"),
        EXAMPLE_JSON: chapterCardExampleJson(),
      },
    });
    expect(prompt).toContain("hooks：章末钩子的**内容**");
    expect(prompt).toContain('"chapterNodeId":"chapter-id"');
    expect(prompt).not.toContain("{{");
  });

  it("占位符没有注入值时抛错——原样发给模型等于什么都没说，而且没人会发现", () => {
    expect(() => renderDeconstructionPrompt("chapter-card")).toThrow(/FIELD_DOCS/);
  });
});

describe("覆盖与回落", () => {
  /*
   * 覆盖件由宿主按当前用户从库里取好传进来（override 回调），
   * 加载器本身不碰存储。原来是扫 `.skoob/skills` 磁盘目录——那是全局的，
   * 机器上放一份文件所有人的拆书提示词一起被换掉。
   */
  it("用户的覆盖件生效", () => {
    const body = loadDeconstructionSkill("emotion", {
      override: (id) => id === "deconstruction-emotion"
        ? "## 职责\n自定义情绪标注。\n## 规范\n按我的口味打分。\n## 输出\nJSON。\n"
        : undefined,
    });
    expect(body).toContain("自定义情绪标注");
  });

  it("覆盖件缺章节 → 记诊断、回落内置，不卡死拆书", () => {
    const diagnostics: string[] = [];
    const body = loadDeconstructionSkill("emotion", {
      override: () => "只有一句话，三章都缺。\n",
      onDiagnostic: (d) => diagnostics.push(d.problem),
    });
    expect(body).toContain("情绪曲线标注器"); // 回落到内置
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("缺少必需章节");
  });

  it("覆盖件只对同名那一步生效", () => {
    const body = loadDeconstructionSkill("emotion", {
      override: (id) => id === "deconstruction-chapter-card" ? "## 职责\nX\n## 规范\nX\n## 输出\nX\n" : undefined,
    });
    expect(body).toContain("情绪曲线标注器");
  });
});
