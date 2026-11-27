import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTianyanEngine, type TianyanEngineOptions } from "./engine.js";
import { buildPlotPaths } from "./wonderwall/novel/outline-engine.js";
import { validateCharacterContract } from "./wonderwall/novel/character-engine.js";
import type { LlmGateway } from "./services/llm/gateway.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "tianyan-engine-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function fakeLlm(): LlmGateway {
  return {
    async generateText(opts) {
      const toolName = Object.keys(opts.tools ?? {})[0] ?? "do_nothing";
      return {
        text: JSON.stringify({ tool: toolName }),
        toolCalls: [{ toolName, args: {} }],
        finishReason: "stop",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
    async chat(prompt) {
      return prompt;
    },
    async chatWithMessages() {
      return "{}";
    },
    async chatJson() {
      return { entities: [], relations: [] };
    },
  };
}

function makeEngine(): ReturnType<typeof createTianyanEngine> {
  const options: TianyanEngineOptions = {
    neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
    llm: fakeLlm(),
  };
  return createTianyanEngine(options);
}

describe("tianyan engine assembly", () => {
  it("assembles the engine without NestJS (wonderwall/graphBuilder/simulationManager)", () => {
    const engine = makeEngine();
    expect(engine.novel.characterEngine).toBeDefined();
    expect(engine.novel.outlineEngine).toBeDefined();
    expect(engine.novel.plotLoop).toBeDefined();
    expect(engine.novel.emergence).toBeDefined();
    expect(engine.director.addEvent).toBeDefined();
    expect(engine.counterfactual).toBeDefined();
    // 第二批:完整仿真引擎装配
    expect(engine.wonderwall).toBeDefined();
    expect(engine.graphBuilder).toBeDefined();
    expect(engine.simulationManager).toBeDefined();
    expect(engine.neo4j).toBeDefined();
  });

  it("runs outline path simulation from events", () => {
    const engine = makeEngine();
    // 两条独立因果链(harvest 语义:一条路径 = 一片叶子到根的因果链)
    const harvest = engine.novel.outlineEngine.buildPlotPaths({
      runId: "sim-1",
      metricSnapshotId: "snapshot-latest",
      createdAt: new Date().toISOString(),
      events: [
        { id: "e1", kind: "movement", summary: "主角离开村庄", parentWorldEventIds: [] },
        { id: "e2", kind: "belief_change", summary: "主角信念动摇", parentWorldEventIds: ["e1"] },
        { id: "e3", kind: "conflict", summary: "与剑宗冲突", parentWorldEventIds: ["e2"] },
        { id: "e5", kind: "alliance", summary: "与旧友结盟", parentWorldEventIds: [] },
      ],
      branchCount: 2,
    });
    expect(harvest.paths.length).toBeGreaterThanOrEqual(2);
    expect(harvest.paths[0]?.eventIds.length).toBeGreaterThan(0);
  });

  it("round-trips director events through the file queue", () => {
    const engine = makeEngine();
    const simDir = join(tmpDir, "sim");
    mkdirSync(simDir, { recursive: true });
    engine.director.addEvent(simDir, "主角发现副城主令牌", 2, "revelation");
    const consumed = engine.director.consumePending(simDir, 3);
    expect(consumed).toHaveLength(1);
    expect(consumed[0]?.event_text).toBe("主角发现副城主令牌");
    expect(consumed[0]?.event_type).toBe("revelation");
    expect(engine.director.getHistory(simDir)).toHaveLength(1);
  });

  it("exposes character contract validation", () => {
    const engine = makeEngine();
    const contract = {
      name: "主角",
      cast_role: "主角",
      story_function: "推动主线",
      identity: "隐忍的杂役",
      faction: "城主府",
      outer_goal: "查明灭门真相",
      inner_need: "为家族复仇",
      wound: "灭门之夜",
      fear: "身份暴露",
      flaw: "过度隐忍",
      misbelief: "仇人只有一人",
      secret: "前世记忆",
      moral_line: "不伤无辜",
      ability: "剑术",
      ability_cost: "暴露风险",
      ability_source: "前世记忆",
      ability_limits: "境界压制",
      world_rule_relation: "灵气决定境界",
      speech_pattern: "寡言",
      behavior_habit: "擦剑",
      recognizable_detail: "袖口银线",
      relationships: [
        { target: "副城主", type: "conflict", strength: 0.8, conflict: "城主之位" },
      ],
      conflicts: "与副城主的利益冲突",
      arc_start: "隐忍",
      arc_midpoint: "反击",
      arc_climax: "摊牌",
      arc_end: "复仇",
      arc_triggers: ["副城主摊牌"],
      tags: {
        identity_tag: "杂役",
        performance_tag: "怯懦",
        core_tag: "坚韧",
        evidence: "暗中收集副城主的证据",
      },
      protagonist_statement: "我要夺回城主之位",
      core_desire: "复仇",
      decision_algorithm: "优先保全盟友",
      untouchable_line: "不伤无辜",
      reader_anchor: "隐忍中的亮光",
      ability_progression: [
        { stage: "初期", ability: "剑术", limitation: "境界压制", cost: "暴露风险", tactic: "借商队渗透", rule_conflict: "灵气决定境界" },
      ],
      character_arc: "隐忍→反攻",
    };
    expect(() => validateCharacterContract(contract)).not.toThrow();
  });

  it("builds plot paths with acyclic causal chains", () => {
    const result = buildPlotPaths({
      runId: "sim-2",
      metricSnapshotId: "s",
      createdAt: new Date().toISOString(),
      events: [
        { id: "a", kind: "movement", summary: "a", parentWorldEventIds: [] },
        { id: "b", kind: "conflict", summary: "b", parentWorldEventIds: ["a"] },
        { id: "c", kind: "alliance", summary: "c", parentWorldEventIds: [] },
      ],
      branchCount: 2,
    });
    for (const path of result.paths) {
      expect(path.eventIds.length).toBeGreaterThan(0);
      expect(new Set(path.eventIds).size).toBe(path.eventIds.length);
    }
  });
});
