/**
 * 题材策略包测试 —— 「模板+策略」基线内置。
 *
 * 关键断言：恋爱类流派自动装填（用户无感），非恋爱流派零开销（不注入）；
 * 策略包文件过 step-skill-loader 三章结构校验；英文书不注入中文策略。
 */
import { describe, it, expect } from "vitest";
import {
  packForGenre, proseStrategyGuidance, pacingStrategyGuidance, simulationDialogueGuidance,
} from "../agents/strategy-packs.js";

describe("策略包流派映射", () => {
  it("恋爱类流派命中 romance 包", () => {
    expect(packForGenre("romance-sweet")).toBe("romance");
    expect(packForGenre("romance-palace")).toBe("romance");
    expect(packForGenre("romantasy")).toBe("romance");
  });

  it("非恋爱流派与缺失流派 ID 零开销（不注入）", () => {
    expect(packForGenre("classic-xianxia")).toBeNull();
    expect(packForGenre("other")).toBeNull();
    expect(packForGenre(undefined)).toBeNull();
    expect(packForGenre("")).toBeNull();
  });
});

describe("写正文策略块", () => {
  it("恋爱流派:对话策略+句式模式齐装", () => {
    const block = proseStrategyGuidance("romance-sweet", "zh");
    for (const must of [
      "对白意图表", "一句话只干一件事", "口吻校准", "潜台词原则",
      "心动瞬间", "道歉", "告白", "正反例速查",
    ]) {
      expect(block, must).toContain(must);
    }
    expect(block).not.toMatch(/\{\{[A-Z_]+\}\}/u);
  });

  it("英文书返回空串——中文策略不进英文正文提示词", () => {
    expect(proseStrategyGuidance("romance-sweet", "en")).toBe("");
  });

  it("非恋爱流派返回空串", () => {
    expect(proseStrategyGuidance("xianxia", "zh")).toBe("");
    expect(proseStrategyGuidance(undefined, "zh")).toBe("");
  });
});

describe("章纲节拍与仿真话术", () => {
  it("推进节拍:阶段/信号链/波折/修复齐装", () => {
    const block = pacingStrategyGuidance("romance-palace");
    for (const must of ["关系阶段", "升温信号链", "波折类型库", "修复节拍", "甜虐分布"]) {
      expect(block, must).toContain(must);
    }
  });

  it("仿真话术:身份分化与站队指引在场", () => {
    const block = simulationDialogueGuidance("romantasy");
    expect(block).toContain("站队");
    expect(block).toContain("甜虐反应分化");
  });

  it("非恋爱流派两处都返回空串", () => {
    expect(pacingStrategyGuidance("urban-power")).toBe("");
    expect(simulationDialogueGuidance(undefined)).toBe("");
  });
});
