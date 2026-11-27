/**
 * 写书 agent Skill MD 测试。
 *
 * 迁移的关键断言：**渲染出的提示词必须保住原文的关键约束**——
 * 迁移丢一句「禁止增删情节」，润色就会开始自由发挥，而且没人会发现。
 */
import { describe, it, expect } from "vitest";
import {
  WRITING_AGENT_STEPS, loadWritingAgentSkill, renderWritingAgentPrompt,
} from "../agents/prompt-skills.js";

describe("内置件完整性", () => {
  it("每步都有内置件且过三章校验", () => {
    expect(WRITING_AGENT_STEPS.length).toBeGreaterThanOrEqual(5);
    expect(WRITING_AGENT_STEPS).not.toContain("golden-three-write");
    for (const step of WRITING_AGENT_STEPS) {
      const body = loadWritingAgentSkill(step);
      for (const section of ["## 职责", "## 规范", "## 输出"]) {
        expect(body, `${step} 缺 ${section}`).toContain(section);
      }
    }
  });
});

describe("润色：迁移后关键约束原样在场", () => {
  it("中文版：边界、雷点、硬规约、输出契约一个都不能丢", () => {
    const prompt = renderWritingAgentPrompt("polisher-zh");
    for (const must of [
      "你只改文字层", "禁止增删情节", "[polisher-note]",
      "AI 味痕迹", "群像脸谱化", "3-5 行/段",
      "动词 > 形容词", "禁止破折号", "±15%",
    ]) {
      expect(prompt).toContain(must);
    }
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/u);
  });

  it("英文版同样完整", () => {
    const prompt = renderWritingAgentPrompt("polisher-en");
    expect(prompt).toContain("prose surface only");
    expect(prompt).toContain("[polisher-note]");
  });
});

describe("结构审稿：占位符注入", () => {
  const INJECT = {
    GENRE_NAME: "权谋",
    PROTAGONIST_BLOCK: "\n主角人设锁定：朱慈",
    SEARCH_NOTE: "",
    DIM_LIST: "- OOC 检查\n- 时间线一致",
  };

  it("中文版：流派与维度注入到位，评分校准与雷点清单在场", () => {
    const prompt = renderWritingAgentPrompt("reviewer-zh", { inject: INJECT });
    expect(prompt).toContain("你是一位严格的权谋网络小说结构审稿编辑");
    expect(prompt).toContain("主角人设锁定：朱慈");
    expect(prompt).toContain("- OOC 检查");
    for (const must of [
      "12 条结构类雷点", "repair_scope", "稀疏 memo 是合法状态",
      "overall_score 评分校准", "95-100", "输出格式必须为 JSON",
    ]) {
      expect(prompt).toContain(must);
    }
    expect(prompt).not.toMatch(/\{\{[A-Z_]+\}\}/u);
  });

  it("缺注入值直接抛——占位符原样发给模型没人会发现", () => {
    expect(() => renderWritingAgentPrompt("reviewer-zh", { inject: { GENRE_NAME: "x" } }))
      .toThrow(/PROTAGONIST_BLOCK|SEARCH_NOTE|DIM_LIST/);
  });
});
