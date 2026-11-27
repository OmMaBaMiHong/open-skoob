/**
 * 写书侧读取专家团 —— 书写完自动成模板时，agents 从 PG 名册读取。
 *
 * 回归（creation-loop-routes.ts:638）：此前用裸 `AgentCardSchema.safeParse` 过滤，
 * 历史记录用的是 agent_type / plot_participation，直接校验全军覆没
 * （记忆猎手实测 15 条命中 0 条）。结果书写完了、模板发布了，**专家团是空的**——
 * 与 AgentSync.load() 同一个病，这里是另一个读取点。
 *
 * 这里锁的是归一逻辑本身：旧字段保留真实类型和权重，稀疏档案保留已知事实；
 * 只有身份或字段结构无效的条目不进入模板，不要求补造未知的文学内容。
 */
import { describe, it, expect } from "vitest";
import { AgentCardSchema, normalizeAgentRecord, type AgentCard } from "@skoob/core";

/** 与 buildBookDataFromWrittenBook 中同一段逻辑。 */
function readAgents(raw: unknown[]): { agents: AgentCard[]; incomplete: string[] } {
  const agents: AgentCard[] = [];
  const incomplete: string[] = [];
  for (const card of raw) {
    const merged = { ...(card as Record<string, unknown>), ...normalizeAgentRecord(card) };
    const parsed = AgentCardSchema.safeParse(merged);
    if (parsed.success) agents.push(parsed.data);
    else if (merged.name) incomplete.push(String(merged.name));
  }
  return { agents, incomplete };
}

/** 内容完整，但用的是旧字段名（agent_type / plot_participation，且没有 tier）。 */
const LEGACY_COMPLETE = {
  name: "沈砚", persona: "记忆猎手，冷峻寡言", appearance: "灰风衣，左眼忆核",
  bio: "忆栈的编外猎手", goal: "赎回母亲记忆", conflict: "被忆栈债务胁迫",
  abilities: "忆核读取、痛觉屏蔽", relationships: "与林深是旧搭档",
  growth: "从债奴到掀翻忆栈",
  agent_type: "protagonist", plot_participation: 92,
};

/** 规范形状。 */
const MODERN: AgentCard = {
  tier: "major", name: "王平", type: "protagonist",
  persona: "主角", appearance: "普通学生", bio: "魂穿蓝星",
  goal: "活下去", conflict: "被设局献祭", abilities: "舔狗术",
  relationships: "与方雨晴", growth: "从债奴到掀翻规则", plot_weight: 99,
};

/** 稀疏但合法：拆书早期只观察到了少量事实。 */
const SPARSE = {
  name: "路人甲", persona: "配角", bio: "打酱油",
  agent_type: "supporting", plot_participation: 55,
};

describe("写书侧专家团读取", () => {
  it("旧字段名 + 内容完整 → 救回来（此前被静默丢弃）", () => {
    const { agents, incomplete } = readAgents([LEGACY_COMPLETE]);
    expect(agents).toHaveLength(1);
    expect(incomplete).toEqual([]);
    // 字段名归一到规范形状
    expect(agents[0]!.type).toBe("protagonist");
    expect(agents[0]!.plot_weight).toBe(92);
    // 没有 tier 时按权重推：92 ≥ 80 → major
    expect(agents[0]!.tier).toBe("major");
  });

  it("裸校验虽可接受旧记录，归一才会保留真实类型和权重", () => {
    expect(AgentCardSchema.parse(LEGACY_COMPLETE)).toMatchObject({ type: "", plot_weight: 50, tier: "minor" });
    expect(readAgents([LEGACY_COMPLETE]).agents[0]).toMatchObject({ type: "protagonist", plot_weight: 92, tier: "major" });
  });

  it("规范形状照常通过，不被改坏", () => {
    const { agents } = readAgents([MODERN]);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ name: "王平", tier: "major", plot_weight: 99 });
  });

  it("稀疏档案保留已知事实，未知文学字段允许为空", () => {
    const { agents, incomplete } = readAgents([SPARSE]);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ name: "路人甲", persona: "配角", bio: "打酱油", type: "supporting", plot_weight: 55, goal: "", conflict: "" });
    expect(incomplete).toEqual([]);
  });

  it("混合场景：合法档案进模板，字段结构错误进告警清单", () => {
    const invalid = { ...SPARSE, name: "标签损坏", flow_tags: "not-an-array" };
    const { agents, incomplete } = readAgents([LEGACY_COMPLETE, MODERN, SPARSE, invalid]);
    expect(agents.map((a) => a.name)).toEqual(["沈砚", "王平", "路人甲"]);
    expect(incomplete).toEqual(["标签损坏"]);
  });

  it("脏数据不炸：非对象/无名字的条目直接跳过", () => {
    const { agents, incomplete } = readAgents([null, 42, "字符串", { persona: "无名" }]);
    expect(agents).toEqual([]);
    expect(incomplete).toEqual([]);   // 没名字的连告警都报不出来，只能跳过
  });
});
