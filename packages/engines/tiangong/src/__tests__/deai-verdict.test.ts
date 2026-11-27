import { describe, it, expect } from "vitest";
import {
  fuseAigc, bandOf, makeSignal, AIGC_BANDS,
} from "../verdict.js";
import {
  parseJudgeResponse, sampleForJudge, buildJudgePrompt, judgeAiFeatures, JUDGE_MAX_CHARS,
} from "../judge.js";

it("keeps a complete verified quote beyond the former 60-character cap", () => {
  const quote = "模型返回并已在原文核实的完整引文。".repeat(10);
  const response = JSON.stringify({ aiProbability: 0.5, evidence: [{ quote, pattern: "完整证据", category: "句式" }] });
  expect(parseJudgeResponse(response, quote).evidence[0]?.quote).toBe(quote);
});

describe("AIGC 三档刻度（对标朱雀）", () => {
  it("0.5 / 0.99 是两条分界线，下界含、上界不含", () => {
    expect(bandOf(0).band).toBe("human");
    expect(bandOf(0.499).band).toBe("human");
    expect(bandOf(0.5).band).toBe("suspect");
    expect(bandOf(0.989).band).toBe("suspect");
    expect(bandOf(0.99).band).toBe("ai");
    expect(bandOf(1).band).toBe("ai");
  });

  it("档位标签与朱雀一致", () => {
    expect(AIGC_BANDS.map((b) => b.label)).toEqual(["人工特征", "疑似 AI", "AI 特征"]);
  });
});

describe("fuseAigc 融合", () => {
  it("只有表层信号时不给 AIGC 值，可信度低", () => {
    const v = fuseAigc([
      makeSignal("surface", 0.16, "ok"),
      makeSignal("perplexity", null, "skipped", "未配置"),
      makeSignal("judge", null, "skipped", "未配置"),
    ]);
    expect(v.aigcValue).toBeNull();
    expect(v.band).toBeNull();
    expect(v.confidence).toBe("low");
    expect(v.warnings.some((w) => w.includes("不给 AIGC 值"))).toBe(true);
    // 缺席信号的原因要透出去
    expect(v.warnings.some((w) => w.includes("困惑度：未配置"))).toBe(true);
  });

  it("只有审校师一路时给值，可信度低；表层弱信号把结论拉回疑似区", () => {
    const v = fuseAigc([
      makeSignal("surface", 0.3, "ok"),
      makeSignal("perplexity", null, "failed", "后端不可达"),
      makeSignal("judge", 0.97, "ok"),
    ]);
    expect(v.aigcValue).not.toBeNull();
    expect(v.aigcValue!).toBeGreaterThan(0.85);
    expect(v.aigcValue!).toBeLessThan(0.99);
    expect(v.band).toBe("suspect");
    expect(v.confidence).toBe("low");
  });

  it("两路模型信号一致且都极高时进 AI 特征档，仍为实验低可信度；表层零命中不拖后腿", () => {
    const v = fuseAigc([
      makeSignal("surface", 0.28, "ok"),
      makeSignal("perplexity", 0.995, "ok"),
      makeSignal("judge", 0.99, "ok"),
    ]);
    expect(v.aigcValue!).toBeGreaterThanOrEqual(0.99);
    expect(v.band).toBe("ai");
    expect(v.confidence).toBe("low");
    expect(v.signals.find((s) => s.id === "surface")!.note).toContain("不参与融合");
  });

  it("表层偏高（≥0.5）时参与融合，把结论往上推", () => {
    const low = fuseAigc([makeSignal("surface", 0.3, "ok"), makeSignal("judge", 0.6, "ok")]);
    const high = fuseAigc([makeSignal("surface", 0.9, "ok"), makeSignal("judge", 0.6, "ok")]);
    expect(high.aigcValue!).toBeGreaterThan(low.aigcValue!);
    expect(low.aigcValue).toBe(fuseAigc([makeSignal("judge", 0.6, "ok")]).aigcValue);
  });

  it("两路模型信号都低时落人工特征档", () => {
    const v = fuseAigc([
      makeSignal("surface", 0.2, "ok"),
      makeSignal("perplexity", 0.2, "ok"),
      makeSignal("judge", 0.1, "ok"),
    ]);
    expect(v.aigcValue!).toBeLessThan(0.5);
    expect(v.band).toBe("human");
    expect(v.confidence).toBe("low");
  });

  it("困惑度与审校师分歧大时可信度保持低并给告警", () => {
    const v = fuseAigc([
      makeSignal("surface", 0.3, "ok"),
      makeSignal("perplexity", 0.9, "ok"),
      makeSignal("judge", 0.3, "ok"),
    ]);
    expect(v.confidence).toBe("low");
    expect(v.warnings.some((w) => w.includes("分歧"))).toBe(true);
  });

  it("困惑度权重最高：与审校师相反时结论跟困惑度走", () => {
    const v = fuseAigc([
      makeSignal("perplexity", 0.9, "ok"),
      makeSignal("judge", 0.3, "ok"),
    ]);
    expect(v.aigcValue!).toBeGreaterThan(0.5);
  });

  it("未标定的困惑度不参与融合", () => {
    const withUncal = fuseAigc([
      makeSignal("surface", 0.3, "ok"),
      makeSignal("perplexity", null, "uncalibrated", "没有标定系数"),
      makeSignal("judge", 0.8, "ok"),
    ]);
    const without = fuseAigc([
      makeSignal("surface", 0.3, "ok"),
      makeSignal("judge", 0.8, "ok"),
    ]);
    expect(withUncal.aigcValue).toBe(without.aigcValue);
  });

  it("makeSignal 把值夹到 0–1 并保留三位小数", () => {
    expect(makeSignal("judge", 1.7, "ok").value).toBe(1);
    expect(makeSignal("judge", -0.2, "ok").value).toBe(0);
    expect(makeSignal("judge", 0.123456, "ok").value).toBe(0.123);
  });
});

describe("AI 特征审校师：采样与 prompt", () => {
  it("短文原样送审", () => {
    expect(sampleForJudge("短文。")).toBe("短文。");
  });

  it("长文首/中/尾三段采样，带中略标记", () => {
    const text = "甲".repeat(4000) + "乙".repeat(4000) + "丙".repeat(4000);
    const s = sampleForJudge(text, 3000);
    expect(s.length).toBeLessThan(3200);
    expect(s.startsWith("甲")).toBe(true);
    expect(s.endsWith("丙")).toBe(true);
    expect(s).toContain("乙");
    expect((s.match(/〔……中略……〕/gu) ?? []).length).toBe(2);
    expect(JUDGE_MAX_CHARS).toBeGreaterThan(0);
  });

  it("中文 prompt 带写书侧沉淀的判据与朱雀标尺", () => {
    const p = buildJudgePrompt("他嘴角微微上扬。", "zh");
    expect(p).toContain("翻案腔");
    expect(p).toContain("叙述者替读者下结论");
    expect(p).toContain("嘴角微微上扬");
    expect(p).toContain("人味特征");
    expect(p).toContain("命中一两条规则是证据不是结论");
    expect(p).toContain("≥0.99");
    expect(p).toContain("<<<\n他嘴角微微上扬。\n>>>");
  });

  it("英文文本用英文 prompt", () => {
    expect(buildJudgePrompt("The quick brown fox.", "en")).toContain("AI-writing feature auditor");
  });
});

describe("AI 特征审校师：解析", () => {
  const sample = "他嘴角微微上扬，心中涌起一股暖流。老陈的烟掉在了裤子上。";

  it("解析标准 JSON，校验引文是否真在原文里", () => {
    const raw = JSON.stringify({
      aiProbability: 0.82,
      confidence: "high",
      summary: "模板句密集。",
      patternDensityPerK: 7.5,
      evidence: [
        { quote: "嘴角微微上扬", pattern: "高危模板句", category: "词汇", severity: "high", direction: "ai" },
        { quote: "这句不在原文", pattern: "翻案腔", category: "句式", severity: "medium", direction: "ai" },
        { quote: "老陈的烟掉在了裤子上", pattern: "情绪外化为动作", category: "人味", severity: "low" },
      ],
    });
    const v = parseJudgeResponse(raw, sample);
    expect(v.aiProbability).toBe(0.82);
    expect(v.confidence).toBe("high");
    expect(v.patternDensityPerK).toBe(7.5);
    expect(v.evidence).toHaveLength(3);
    expect(v.evidence[0]!.quote).toBe("嘴角微微上扬");
    // 引文不在原文 → 清空引文但保留证据
    expect(v.evidence[1]!.quote).toBe("");
    expect(v.evidence[1]!.pattern).toBe("翻案腔");
    // category 为人味时 direction 自动归为 human
    expect(v.evidence[2]!.direction).toBe("human");
  });

  it("容忍 markdown 围栏与前后废话", () => {
    const raw = "好的，结论如下：\n```json\n{\"aiProbability\": 0.3, \"evidence\": []}\n```\n以上。";
    expect(parseJudgeResponse(raw).aiProbability).toBe(0.3);
  });

  it("百分制概率自动换算，越界夹到 0–1", () => {
    expect(parseJudgeResponse("{\"aiProbability\": 85}").aiProbability).toBe(0.85);
    expect(parseJudgeResponse("{\"aiProbability\": -3}").aiProbability).toBe(0);
  });

  it("没有 JSON / 没有概率时抛错，而不是给默认值", () => {
    expect(() => parseJudgeResponse("我觉得像 AI 写的。")).toThrow();
    expect(() => parseJudgeResponse("{\"summary\": \"无\"}")).toThrow();
  });

  it("judgeAiFeatures 端到端：注入的 chat 收到 prompt，返回带模型名与送审字数", async () => {
    let seen = "";
    const v = await judgeAiFeatures(sample, async (prompt) => {
      seen = prompt;
      return "{\"aiProbability\":0.6,\"confidence\":\"medium\",\"summary\":\"s\",\"evidence\":[]}";
    }, { model: "deepseek-v4-pro" });
    expect(seen).toContain(sample);
    expect(v.model).toBe("deepseek-v4-pro");
    expect(v.sampledChars).toBe(sample.length);
    expect(v.aiProbability).toBe(0.6);
  });
});
