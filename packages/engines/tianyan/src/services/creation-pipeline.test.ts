import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmGateway } from "./llm/gateway.js";
import { SimulationDisabledError } from "@skoob/core";
import { createTianyanEngine } from "../engine.js";
import { createCreationPipeline, mergeAgentBehaviorOverrides, type PipelineEngine } from "./creation-pipeline.js";

const memory = vi.hoisted(() => ({ read: vi.fn(async () => ""), record: vi.fn(async () => ({})), cast: vi.fn(async () => []) }));
vi.mock("@skoob/core", async importOriginal => ({
  ...await importOriginal<typeof import("@skoob/core")>(),
  readWorldConsensus: memory.read, recordSimulationMemory: memory.record,
  getBookPersistence: () => ({ readFile: async () => null }),
}));
vi.mock("@skoob/core/db", async importOriginal => ({ ...await importOriginal<typeof import("@skoob/core/db")>(), listBookCast: memory.cast }));

// This suite tests pipeline orchestration, not the platform prompt database.
vi.mock("../wonderwall/novel/skill-loader.js", () => ({ stepSkillMarkdown: async () => "章节目录协议" }));

let tmpDir: string;

describe("mergeAgentBehaviorOverrides", () => {
  it("按名字合并覆盖,优先级最高;无覆盖不动", () => {
    const agentConfigs: Array<Record<string, unknown>> = [
      { agent_id: 0, name: "萧炎", activity_level: 0.8, stance: "neutral" },
      { agent_id: 1, name: "林动", activity_level: 0.6 },
    ];
    mergeAgentBehaviorOverrides(agentConfigs, [
      { name: "萧炎", activity_level: 0.95, plot_participation: 95, stance: "supportive" },
    ]);
    expect(agentConfigs[0]).toMatchObject({ activity_level: 0.95, plot_participation: 95, stance: "supportive" });
    // 无覆盖的 agent 不受影响。
    expect(agentConfigs[1]).toMatchObject({ activity_level: 0.6 });
    expect(agentConfigs[1].plot_participation).toBeUndefined();
  });

  it("空覆盖是安全 no-op", () => {
    const agentConfigs = [{ name: "萧炎", activity_level: 0.8 }];
    mergeAgentBehaviorOverrides(agentConfigs, []);
    expect(agentConfigs).toEqual([{ name: "萧炎", activity_level: 0.8 }]);
  });
});

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "tianyan-pipeline-"));
  memory.read.mockClear(); memory.record.mockClear();
  memory.read.mockResolvedValue("- 甲乙约定在码头会面");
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
    async chat() {
      return "";
    },
    async chatWithMessages() {
      return JSON.stringify({ entities: [], relations: [] });
    },
    async chatJson() {
      return {
        entity_types: [
          { name: "修士", description: "修炼者", attributes: ["境界", "灵根"] },
          { name: "宗门", description: "势力", attributes: ["传承"] },
        ],
        relation_types: [{ name: "拜入", description: "加入宗门" }],
        world_rules: [{ rule: "灵根决定修炼上限", implication: "无灵根者无法修炼" }],
        analysis_summary: "玄幻世界",
      };
    },
  };
}

describe("creation pipeline", () => {
  it("keeps graph and profiles when simulation is disabled, but propagates genuine failures", async () => {
    const profiles = [{ user_id: 1, name: "主角", persona: "守城" }];
    const runSimulation = vi.fn().mockRejectedValue(new SimulationDisabledError("仿真已关闭"));
    const graphBuilder = { createGraph: vi.fn().mockResolvedValue("graph"), setOntology: vi.fn(), addText: vi.fn() };
    const engine = { llm: fakeLlm(), graphBuilder, simulationManager: { createSimulation: vi.fn(), prepareSimulation: vi.fn(), getProfiles: () => profiles }, wonderwall: { runSimulation } } as unknown as PipelineEngine;
    const pipeline = createCreationPipeline({ engine, runsRoot: tmpDir });
    const result = await pipeline.runInitialPipeline({ bookId: "book", seedText: "守城", requirement: "玄幻", rounds: 72 });
    expect(result.graphId).toBe("graph");
    expect(result.profiles).toEqual(profiles);
    expect(result.trajectory).toEqual({});
    expect(runSimulation.mock.calls[0]![0].bookId).toBe("book");
    expect(runSimulation.mock.calls[0]![0].simulationGuidance).toContain("码头会面");
    expect(memory.record).not.toHaveBeenCalled();
    runSimulation.mockRejectedValue(new Error("model unavailable"));
    await expect(pipeline.runInitialPipeline({ bookId: "book", seedText: "守城", requirement: "玄幻" })).rejects.toThrow("model unavailable");
  });

  it("assembles the pipeline without NestJS", () => {
    const engine = createTianyanEngine({
      neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
      llm: fakeLlm(),
    });
    const pipeline = createCreationPipeline({
      engine,
      runsRoot: tmpDir,
    });
    expect(pipeline.runInitialPipeline).toBeDefined();
    expect(pipeline.enhanceGraph).toBeDefined();
    expect(pipeline.planCycle).toBeDefined();
  });

  it("planCycle writes a valid cycle_plan.json for the planner", async () => {
    const cycleLlm: LlmGateway = {
      ...fakeLlm(),
      async chatJson() {
        return {
          cycle: {
            id: "cycle-1",
            index: 1,
            title: "立足边城",
            target_word_count: 30000,
            chapter_range: "1-10",
            cycle_goal: "主角站稳脚跟并结识盟友",
            core_conflict: "守脉人与游侠对立",
            start_state: "孤身入城",
            end_state: "建立据点",
            escalations: ["小冲突", "试探", "对决"],
            midpoint_reversal: "盟友背叛",
            climax: "夜袭北岭",
            settlement: "守住据点",
            next_hook: "神秘信物",
          },
          chapter_range: "1-10",
          chapters: Array.from({ length: 10 }, (_, i) => ({
            id: `ch-${i + 1}`,
            chapter_num: i + 1,
            title: `第${i + 1}章`, 
            role_in_cycle: i === 0 ? "铺垫" : "推进",
            summary: "主角在边城的日常推进与冲突升级，为卷末对决积累条件",
            purpose: "推进",
            core_event: "事件推进",
            state_delta: "状态变化",
            ending_hook: "countdown",
            next_chapter_bridge: "下一事件",
          })),
          active_chapter: {
            chapter_id: "ch-1",
            chapter_num: 1,
            purpose: "引入主角与世界观",
            pov: "主角",
            opening_hook: "灵脉苏醒之夜",
            five_part_arc: Array.from({ length: 5 }, (_, i) => ({
              stage: i + 1,
              cause: `因${i + 1}`,
              action: `行动${i + 1}`,
              consequence: `果${i + 1}`,
            })),
            scenes: [
              { beat: "入城", characters: ["主角"], location: "城门", outcome: "安顿" },
            ],
            protagonist_reaction: "警惕",
            bystander_feedback: "议论",
            reversal: "信物失窃",
            payoff: "确认灵脉",
            gain_review: "获得线索",
            state_changes: ["入城"],
            foreshadow: null,
            ending_hook: "mysterious_item",
            hook_reason: "信物引出下一章",
          },
        };
      },
    };
    const engine = createTianyanEngine({
      neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
      llm: cycleLlm,
    });
    const pipeline = createCreationPipeline({
      engine,
      runsRoot: tmpDir,
    });
    const simDir = join(tmpDir, "sim-1");
    mkdirSync(simDir, { recursive: true });
    vi.spyOn(engine.graphBuilder, "getGraphData").mockResolvedValue({ nodes: [{ name: "甲", persona: "守城" }], edges: [] } as never);
    const simulation = vi.spyOn(engine.wonderwall, "runSimulation").mockImplementation(async input => {
      mkdirSync(input.simulationDir, { recursive: true });
      writeFileSync(join(input.simulationDir, "trajectory.json"), JSON.stringify({ actions: [{ agent_name: "甲", action_type: "create_post", action_args: { content: "码头出现追兵" } }] }));
      return { success: true, message: "ok" };
    });

    const result = await pipeline.planCycle({
      simDir,
      bookId: "book",
      outlineContext: "第一卷:立足边城,10 章",
      activeChapterNum: 1,
    });
    expect(result.ok).toBe(true);
    expect(simulation.mock.calls[0]![0].simulationGuidance).toContain("码头会面");
    expect(memory.record).toHaveBeenCalledWith(expect.objectContaining({ bookId: "book", stage: "cycle", llm: cycleLlm }));
    const written = JSON.parse(readFileSync(join(simDir, "cycle_plan.json"), "utf-8"));
    expect(written.cycle.title).toBe("立足边城");
    expect(written.chapters).toHaveLength(10);
    expect(written.active_chapter.chapter_num).toBe(1);
  });

  it("planCycle degrades gracefully when outline context is empty", async () => {
    const pipeline = createCreationPipeline({
      engine: createTianyanEngine({
        neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
        llm: fakeLlm(),
      }),
      runsRoot: tmpDir,
    });
    const result = await pipeline.planCycle({
      simDir: join(tmpDir, "sim-empty"),
      outlineContext: "   ",
      activeChapterNum: 1,
    });
    expect(result.ok).toBe(false);
  });
});
