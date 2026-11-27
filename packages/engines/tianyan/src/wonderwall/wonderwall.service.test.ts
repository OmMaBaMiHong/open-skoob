import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@xenova/transformers", () => ({ pipeline: async () => { throw new Error("Tests must not call model downloads"); } }));
import type { LlmGateway } from "../services/llm/gateway.js";
import { __resetBookPersistence, getBookPersistence, SimulationDisabledError } from "@skoob/core";
import { setPlatformAlgorithmConfig } from "../services/algorithm-config.js";
import { activationRamp, participationProbability, WonderwallService } from "./wonderwall.service.js";

const tmpDirs: string[] = [];

function fakeLlm(): LlmGateway {
  return {
    async generateText() {
      return {
        text: JSON.stringify({ tool: "do_nothing" }),
        toolCalls: [{ toolName: "do_nothing", args: {} }],
        finishReason: "stop",
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
    async chat() {
      return "ok";
    },
    async chatWithMessages() {
      return "{}";
    },
    async chatJson() {
      return {};
    },
  };
}

it('retains scene/action/dialogue/purpose/source without extra model calls or changing the platform post', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wonderwall-material-'));
  tmpDirs.push(dir);
  const llm = fakeLlm(), content = '我会守在这里。'.repeat(60);
  const generate = vi.spyOn(llm, 'generateText').mockResolvedValue({ text: '{}', finishReason: 'stop',
    toolCalls: [{ toolName: 'create_post', args: { content, performance: { scene: { time: '夜', location: '仓库' },
      purpose: '保护同伴', beats: [{ kind: 'action', text: '侧身挡住门口。' }, { kind: 'dialogue', text: content }] } } }],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
  const graphRecorder = vi.fn(async () => {}), onRoundActions = vi.fn(async () => {});
  const result = await new WonderwallService(llm).runSimulation({ simulationId: 'material-run', simulationDir: dir,
    bookId: 'material-book', materialContext: { stage: 'chapter_write', chapter: 3 },
    agentConfigs: [{ agent_id: 0, agent_uid: 'uid', name: '甲', activity_level: 1, plot_participation: 99 }],
    simulationRequirement: '守住仓库', platforms: ['twitter'], roundsPerPlatform: 1, graphRecorder, onRoundActions });
  expect(result.success).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0]![0].tools!.create_post.parameters.safeParse({ content }).success).toBe(true);
  const trajectory = JSON.parse(readFileSync(join(dir, 'trajectory.json'), 'utf8'));
  expect(trajectory.actions[0]).toMatchObject({ agent_uid: 'uid', action_type: 'create_post', action_args: { content },
    material: { scene: { time: '夜', location: '仓库' }, purpose: '保护同伴', character: { uid: 'uid', name: '甲' },
      source: { runId: 'material-run', bookId: 'material-book', chapter: 3, stage: 'chapter_write', round: 0 } } });
  expect(trajectory.actions[0].material.beats[1].text).toBe(content);
  expect(graphRecorder).toHaveBeenCalledWith(expect.objectContaining({ content, material: trajectory.actions[0].material }));
  expect(onRoundActions).toHaveBeenCalledTimes(1);
});

afterEach(() => {
  __resetBookPersistence();
  setPlatformAlgorithmConfig(null);
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不阻塞测试。
    }
  }
  tmpDirs.length = 0;
});

describe("WonderwallService 权重消费(活动门控 + 决策注入)", () => {
  it.each([false, "legacy"])("skips all book simulations when disabled (%s), preserving prior progress", async mode => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-disabled-"));
    tmpDirs.push(dir);
    writeFileSync(join(dir, "run_state.json"), "prior checkpoint");
    const config = mode === false ? { enabled: false } : { stages: ["worldview", "outline", "chapterPlan", "volume", "chapterWrite"].map(stage => ({ stage, enabled: false })) };
    await getBookPersistence().putFile("off-book", "story/tianyan/algorithm_configs.json", JSON.stringify({ platforms: [], ...config }));
    const llm = fakeLlm();
    const generate = vi.spyOn(llm, "generateText");
    await expect(new WonderwallService(llm).runSimulation({ bookId: "off-book", simulationId: "disabled", simulationDir: dir, agentConfigs: [{ name: "A" }], simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 2 })).rejects.toBeInstanceOf(SimulationDisabledError);
    expect(generate).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, "run_state.json"), "utf8")).toBe("prior checkpoint");
    expect(existsSync(join(dir, "trajectory.json"))).toBe(false);
  });

  it("filters the final roster, including avatars, using the book override over platform defaults", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-cast-"));
    tmpDirs.push(dir);
    setPlatformAlgorithmConfig({ platforms: [], cast: ["B"] });
    await getBookPersistence().putFile("cast-book", "story/tianyan/algorithm_configs.json", JSON.stringify({ platforms: [], cast: ["A"] }));
    const llm = fakeLlm();
    const generate = vi.spyOn(llm, "generateText");
    const result = await new WonderwallService(llm).runSimulation({ bookId: "cast-book", simulationId: "cast", simulationDir: dir, agentConfigs: ["A", "B", "个人化身"].map((name, agent_id) => ({ agent_id, name, activity_level: 1, plot_participation: 95 })), simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 1 });
    expect(result.success).toBe(true);
    const trajectory = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf8"));
    expect(trajectory.agent_configs.map((agent: { name: string }) => agent.name)).toEqual(["A"]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("skips when none of the selected cast is present instead of inserting a default hero", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-empty-cast-"));
    tmpDirs.push(dir);
    await getBookPersistence().putFile("empty-book", "story/tianyan/algorithm_configs.json", JSON.stringify({ platforms: [], cast: ["B"] }));
    await expect(new WonderwallService(fakeLlm()).runSimulation({ bookId: "empty-book", simulationId: "empty", simulationDir: dir, agentConfigs: [{ name: "A" }], simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 1 })).rejects.toBeInstanceOf(SimulationDisabledError);
    expect(existsSync(join(dir, "run_state.json"))).toBe(false);
  });

  it("keeps high-weight antagonists and background entities in their own roles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-identity-"));
    tmpDirs.push(dir);
    const llm = fakeLlm();
    const generate = vi.spyOn(llm, "generateText");
    const result = await new WonderwallService(llm).runSimulation({
      simulationId: "identity", simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "沈墨", agent_type: "antagonist", activity_level: 1, plot_participation: 90 },
        { agent_id: 1, name: "宴会厅", agent_type: "background", activity_level: 1, plot_participation: 90 },
        { agent_id: 2, name: "林晚", agent_type: "protagonist", activity_level: 1, plot_participation: 99 },
      ],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 1,
    });
    expect(result.success).toBe(true);
    const prompts = generate.mock.calls.map(([input]) => input.system ?? "");
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).toContain("反派/对立型");
    expect(prompts[0]).not.toContain("你是本作核心主角");
    expect(prompts[0]).toContain("不能把他人的经历、亲属、目标当成自己的");
    expect(prompts[1]).toContain("地点、器物或规则的状态");
    expect(prompts[1]).not.toContain("你是本作核心主角");
    expect(prompts[2]).toContain("主角型");
  });

  it("does not continue after durable round persistence fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-persist-"));
    tmpDirs.push(dir);
    const saved = vi.fn(async () => { throw new Error("round persistence unavailable"); });
    const result = await new WonderwallService(fakeLlm()).runSimulation({
      simulationId: "persist-failure", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 95 }],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 2,
      onRoundActions: saved,
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain("round persistence unavailable");
    expect(saved).toHaveBeenCalledTimes(1);
  });

  it("retains committed progress when the next round is cancelled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-cancel-"));
    tmpDirs.push(dir);
    const controller = new AbortController();
    const result = await new WonderwallService(fakeLlm()).runSimulation({
      simulationId: "cancel-after-round", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 95 }],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 3,
      signal: controller.signal,
      onRoundActions: () => { controller.abort(); },
    });
    expect(result.success).toBe(false);
    const state = JSON.parse(readFileSync(join(dir, "run_state.json"), "utf8"));
    expect(state.current_round).toBe(1);
    expect(state.runner_status).toBe("cancelled");
  });

  it("stops only simulation at a committed round boundary, keeping the task signal and records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-stop-sim-"));
    tmpDirs.push(dir);
    const bookId = "stop-simulation-only";
    const file = "story/tianyan/algorithm_configs.json";
    const controller = new AbortController();
    await getBookPersistence().putFile(bookId, file, JSON.stringify({ platforms: [], enabled: true }));
    const llm = fakeLlm();
    const generate = vi.spyOn(llm, "generateText");
    const rounds = vi.fn(async () => {
      await getBookPersistence().putFile(bookId, file, JSON.stringify({ platforms: [], enabled: false }));
    });
    const result = await new WonderwallService(llm).runSimulation({
      bookId, simulationId: "sim-only", simulationDir: dir, signal: controller.signal,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 95 }],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 3, onRoundActions: rounds,
    });
    expect(result.success).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    expect(rounds).toHaveBeenCalledTimes(1);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(dir, "run_state.json"), "utf8"))).toMatchObject({ runner_status: "completed", current_round: 1, total_rounds: 3 });
    expect(JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf8"))).toMatchObject({ total_rounds: 1 });
    expect(existsSync(join(dir, "checkpoint.bin"))).toBe(true);
  });

  it("participationProbability:核心主角≈每轮行动,路人只偶尔表态", () => {
    expect(participationProbability(0.8, 95)).toBe(1); // 主角:必动
    expect(participationProbability(0.7, 50)).toBeCloseTo(0.7); // 配角
    expect(participationProbability(0.7, 20)).toBeCloseTo(0.42); // 路人:压低
    expect(participationProbability(0.05, 95)).toBe(0.1); // 下限保护
  });

  it("runSimulation 跑通:活动门控 + 权重注入不炸,trajectory 落盘且带权重字段", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-gate-"));
    tmpDirs.push(dir);
    const svc = new WonderwallService(fakeLlm());
    const result = await svc.runSimulation({
      simulationId: "sim_test_gate",
      simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "萧炎", activity_level: 0.9, plot_participation: 95, stance: "supportive", influence_weight: 2.0, posts_per_hour: 2 },
        { agent_id: 1, name: "药老", activity_level: 0.6, plot_participation: 70 },
        { agent_id: 2, name: "路人甲", activity_level: 0.5, plot_participation: 20 },
      ],
      simulationRequirement: "测试:群像多主角权重门控",
      platforms: ["twitter"],
      roundsPerPlatform: 2,
    });
    expect(result.success).toBe(true);

    const trajectoryPath = join(dir, "trajectory.json");
    expect(existsSync(trajectoryPath)).toBe(true);
    const traj = JSON.parse(readFileSync(trajectoryPath, "utf-8")) as {
      agent_configs?: Array<Record<string, unknown>>;
      total_actions?: number;
      actions?: Array<Record<string, unknown>>;
    };
    expect(traj.agent_configs).toHaveLength(3);
    // 权重/行为参数随配置进 trajectory(③ 卡片展示 + 下次消费)。
    const core = (traj.agent_configs ?? []).find((a) => a.name === "萧炎");
    expect(core?.plot_participation).toBe(95);
    expect(core?.stance).toBe("supportive");
    expect(typeof traj.total_actions).toBe("number");
    // do_nothing 门控产生的动作也应被记录(总数 ≥ 0 且为数字)。
    expect(Array.isArray(traj.actions)).toBe(true);
  });

  it("初始激活编排注入:种子帖由对应 agent 发出并进 trajectory,热点/方向不炸", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-activation-"));
    tmpDirs.push(dir);
    const svc = new WonderwallService(fakeLlm());
    const result = await svc.runSimulation({
      simulationId: "sim_test_activation",
      simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "萧炎", activity_level: 0.9, plot_participation: 95 },
        { agent_id: 1, name: "林动", activity_level: 0.8, plot_participation: 88 },
      ],
      simulationRequirement: "测试:初始激活编排注入",
      platforms: ["twitter"],
      roundsPerPlatform: 2,
      activation: {
        initialPosts: [
          { author: "萧炎", content: "三十年河东,三十年河西——这是初始种子帖" },
          { author: "林动", content: "我命由我不由天——第二枚种子帖" },
        ],
        hotTopics: ["魂殿入侵", "炎盟扩张"],
        narrativeDirection: "群像权谋",
        narrativeGuidance: "都市灵异,规则怪谈。",
      },
    });
    expect(result.success).toBe(true);

    const traj = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf-8")) as {
      actions?: Array<Record<string, unknown>>;
    };
    // 种子帖进 trajectory(round 0,create_post)。
    const seeds = (traj.actions ?? []).filter(
      (a) => a.action_type === "create_post"
        && String((a.action_args as Record<string, unknown> | undefined)?.content ?? "").includes("种子帖"),
    );
    expect(seeds).toHaveLength(2);
    expect(seeds[0]?.agent_name).toBe("萧炎");
    expect(seeds[1]?.agent_name).toBe("林动");
  });
});

describe("durable simulation resume", () => {
  it("restores committed posts and memory after a failed round without generating them again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-resume-")); tmpDirs.push(dir);
    const llm = fakeLlm();
    let calls = 0;
    const generate = vi.spyOn(llm, "generateText").mockImplementation(async () => {
      calls++;
      if (calls === 2) throw new Error("provider timed out");
      return { text: "saved-post", toolCalls: [{ toolName: "create_post", args: { content: "committed content" } }], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    });
    const onRoundActions = vi.fn();
    const config = { simulationId: "resume", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 99 }],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 3, onRoundActions };
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "run_state.json"), "utf8")).current_round).toBe(1);
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    expect(generate.mock.calls.filter(([input]) => input.tools)).toHaveLength(4); // three successful rounds + only the failed call
    expect(onRoundActions.mock.calls.map(([round]) => round)).toEqual([0, 1, 2]);
    const trajectory = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf8"));
    expect(trajectory.actions).toHaveLength(3);
    expect(trajectory.actions.map((a: any) => a.action_args.post_id)).toEqual([1, 2, 3]);
    // 历史经 optionalContext（预算省略语义）进入请求，不再内联进 messages——
    // 断言整个网关调用输入：恢复轮必须带上一轮已提交的行动记录。
    expect(JSON.stringify(generate.mock.calls[2][0])).toContain("committed content");
    // A retry after simulation succeeds but a later creation step fails reuses it.
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    expect(generate.mock.calls.filter(([input]) => input.tools)).toHaveLength(4);
  });
  it("does not reuse a checkpoint when the simulation premise changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "wonderwall-changed-")); tmpDirs.push(parent);
    const dir = join(parent, "run");
    const llm = fakeLlm(); const generate = vi.spyOn(llm, "generateText");
    const config = { simulationId: "changed", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 99 }],
      simulationRequirement: "old premise", platforms: ["twitter"], roundsPerPlatform: 1 };
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    expect((await new WonderwallService(llm).runSimulation({ ...config, simulationRequirement: "new premise" })).success).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it("reuses a transferred checkpoint when a same-name local book required a new identity", async () => {
    const parent=mkdtempSync(join(tmpdir(),"wonderwall-transfer-"));tmpDirs.push(parent);
    const llm=fakeLlm();const generate=vi.spyOn(llm,"generateText");
    const config={simulationId:"transfer",simulationDir:join(parent,"run"),bookId:"cloud-book",
      agentConfigs:[{agent_id:0,name:"A",activity_level:1,plot_participation:99}],
      simulationRequirement:"same premise",platforms:["twitter"],roundsPerPlatform:1};
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    const calls=generate.mock.calls.length;
    expect((await new WonderwallService(llm).runSimulation({...config,bookId:"local-copy",checkpointBookId:"cloud-book"})).success).toBe(true);
    expect(generate).toHaveBeenCalledTimes(calls);
  });
  it("invalidates a completed checkpoint when upstream reviewed content changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "wonderwall-upstream-")); tmpDirs.push(parent);
    const llm = fakeLlm(); const generate = vi.spyOn(llm, "generateText");
    const config = { simulationId: "upstream", simulationDir: join(parent, "run"), checkpointKey: "worldview-v1",
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 99 }],
      simulationRequirement: "same short prompt", platforms: ["twitter"], roundsPerPlatform: 1 };
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    expect((await new WonderwallService(llm).runSimulation({ ...config, checkpointKey: "worldview-v2" })).success).toBe(true);
    expect(generate).toHaveBeenCalledTimes(2);
  });
  it("resumes a paused simulation from the committed round", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-pause-resume-")); tmpDirs.push(dir);
    const controller = new AbortController();
    const llm = fakeLlm(); const generate = vi.spyOn(llm, "generateText");
    const config = { simulationId: "pause", simulationDir: dir,
      agentConfigs: [{ agent_id: 0, name: "A", activity_level: 1, plot_participation: 99 }],
      simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 2 };
    expect((await new WonderwallService(llm).runSimulation({ ...config, signal: controller.signal,
      onRoundActions: () => controller.abort() })).success).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "run_state.json"), "utf8")).runner_status).toBe("cancelled");
    expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
    expect(generate.mock.calls.filter(([input]) => input.tools)).toHaveLength(2);
  });
});

it("rolls back partial round posts before retrying, preserving committed history", async () => {  const dir = mkdtempSync(join(tmpdir(), "wonderwall-partial-")); tmpDirs.push(dir);
  const llm = fakeLlm(); let calls = 0;
  vi.spyOn(llm, "generateText").mockImplementation(async input => {
    if (!input.tools) return { text: "summary", toolCalls: [], finishReason: "stop", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
    calls++;
    // 单个智能体的瞬时失败现在只降级该智能体；用账户类错误触发整轮中止来验证回滚。
    if (calls === 4) { await new Promise(resolve => setTimeout(resolve, 10)); throw new Error('403: {"message":"insufficient balance"}'); }
    return { text: "post", toolCalls: [{ toolName: "create_post", args: { content: `content ${calls}` } }], finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
  });
  const config = { simulationId: "partial", simulationDir: dir,
    agentConfigs: [0, 1].map(agent_id => ({ agent_id, name: `A${agent_id}`, activity_level: 1, plot_participation: 99 })),
    simulationRequirement: "test", platforms: ["twitter"], roundsPerPlatform: 2 };
  expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(false);
  expect((await new WonderwallService(llm).runSimulation(config)).success).toBe(true);
  expect(calls).toBe(6); // completed first round reused; incomplete second round retried
  const trajectory = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf8"));
  expect(trajectory.actions).toHaveLength(4);
  expect(trajectory.actions.map((a: any) => a.action_args.post_id).sort()).toEqual([1, 2, 3, 4]);
  expect(readFileSync(join(dir, "events.jsonl"), "utf8")).not.toContain('content 3');
});

it("activationRamp:核心角色全场,配角第2轮起,路人前6轮爬坡", () => {
  expect(activationRamp(0, 95)).toBe(1);
  expect(activationRamp(9, 95)).toBe(1);
  expect(activationRamp(0, 60)).toBe(0.5);
  expect(activationRamp(2, 60)).toBe(1);
  expect(activationRamp(0, 20)).toBe(0);
  expect(activationRamp(3, 20)).toBeCloseTo(0.5);
  expect(activationRamp(6, 20)).toBe(1);
});

describe("认知板 + 私信密谋线(端到端,走完整渠道协议)", () => {
  /** 按角色名+调用序次编排工具调用的 fake LLM;收集每次完整输入供断言。 */
  function scriptedLlm(
    script: (agentName: string, callIndex: number) => Array<{ toolName: string; args: Record<string, unknown> }>,
    inputs: Array<unknown> = [],
  ): LlmGateway {
    const calls = new Map<string, number>();
    return {
      async generateText(input: { system?: string }) {
        inputs.push(input);
        const matched = /你始终是「(.+?)」/.exec(input.system ?? "");
        const agentName = matched?.[1] ?? "?";
        const index = calls.get(agentName) ?? 0;
        calls.set(agentName, index + 1);
        return {
          text: "",
          toolCalls: script(agentName, index),
          finishReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        };
      },
      async chat() { return "ok"; },
      async chatWithMessages() { return "{}"; },
      async chatJson() { return {}; },
    } as unknown as LlmGateway;
  }

  it("私信只达收件人,memo 落认知板并回注,trajectory 带 board_log/dm_log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-dm-board-"));
    tmpDirs.push(dir);
    const inputs: Array<unknown> = [];
    const llm = scriptedLlm((name, index) => {
      if (name === "张三" && index === 0) {
        return [
          { toolName: "send_dm", args: { target: "李四", content: "三更粮仓见" } },
          { toolName: "record_memo", args: { kind: "CLAIM", text: "推进夜袭粮仓线" } },
        ];
      }
      return [{ toolName: "do_nothing", args: {} }];
    }, inputs);
    const result = await new WonderwallService(llm).runSimulation({
      simulationId: "dm-board", simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "张三", activity_level: 1, plot_participation: 95 },
        { agent_id: 1, name: "李四", activity_level: 1, plot_participation: 92 },
      ],
      simulationRequirement: "测试:私信密谋+认知板",
      platforms: ["twitter"], roundsPerPlatform: 2,
      agentRelations: {
        "张三": [{ other: "李四", rel: "ALLIED_WITH" }],
        "李四": [{ other: "张三", rel: "ALLIED_WITH" }],
      },
    });
    expect(result.success).toBe(true);

    // 认知板落盘 + trajectory 收割
    expect(existsSync(join(dir, "shared_board.jsonl"))).toBe(true);
    const traj = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf-8")) as {
      board_log?: Array<Record<string, unknown>>;
      dm_log?: Record<string, Array<Record<string, unknown>>>;
      actions?: Array<Record<string, unknown>>;
    };
    expect(traj.board_log).toHaveLength(1);
    expect(traj.board_log?.[0]?.kind).toBe("CLAIM");
    expect(traj.board_log?.[0]?.text).toBe("推进夜袭粮仓线");
    expect(traj.dm_log?.twitter).toHaveLength(1);
    expect(traj.dm_log?.twitter?.[0]?.sender).toBe("张三");
    expect(traj.dm_log?.twitter?.[0]?.receiver).toBe("李四");
    // send_dm 是真动作,进 trajectory.actions;record_memo 不占动作位
    const dmActions = (traj.actions ?? []).filter((a) => a.action_type === "send_dm");
    expect(dmActions).toHaveLength(1);
    expect((traj.actions ?? []).some((a) => a.action_type === "record_memo")).toBe(false);

    // 投递时序:第 0 轮谁都看不到私信;第 1 轮只有收件人李四看得到
    const callsFor = (name: string) => (inputs as Array<{ system?: string }>).filter((i) => i.system?.includes(`你始终是「${name}」`));
    expect(JSON.stringify(callsFor("李四")[0])).not.toContain("三更粮仓见");
    expect(JSON.stringify(callsFor("李四")[1])).toContain("三更粮仓见");
    // 张三(发件人)第 1 轮看得到自己的认知底账,但李四看不到张三的私有 CLAIM
    expect(JSON.stringify(callsFor("张三")[1])).toContain("认知底账");
    expect(JSON.stringify(callsFor("张三")[1])).toContain("推进夜袭粮仓线");
    expect(JSON.stringify(callsFor("李四")[1])).not.toContain("认知底账");
    expect(JSON.stringify(callsFor("李四")[1])).not.toContain("推进夜袭粮仓线");
  });

  it("私信白名单:图谱外角色发不出去,渠道里没有这条私信", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-dm-gate-"));
    tmpDirs.push(dir);
    const llm = scriptedLlm((name) => (
      name === "王五"
        ? [{ toolName: "send_dm", args: { target: "李四", content: "陌生人搭话" } }]
        : [{ toolName: "do_nothing", args: {} }]
    ));
    const result = await new WonderwallService(llm).runSimulation({
      simulationId: "dm-gate", simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "张三", activity_level: 1, plot_participation: 95 },
        { agent_id: 1, name: "李四", activity_level: 1, plot_participation: 92 },
        { agent_id: 2, name: "王五", activity_level: 1, plot_participation: 90 },
      ],
      simulationRequirement: "测试:私信白名单",
      platforms: ["twitter"], roundsPerPlatform: 1,
      // 王五不在关系表里 → dmTargets 为空集 → 私信必须被拦
      agentRelations: {
        "张三": [{ other: "李四", rel: "ALLIED_WITH" }],
        "李四": [{ other: "张三", rel: "ALLIED_WITH" }],
      },
    });
    expect(result.success).toBe(true);
    const traj = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf-8")) as {
      dm_log?: Record<string, Array<Record<string, unknown>>>;
    };
    expect(traj.dm_log?.twitter).toHaveLength(0);
  });

  it("无图谱数据时不设防:没传 agentRelations 也能私信", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-dm-open-"));
    tmpDirs.push(dir);
    const llm = scriptedLlm((name) => (
      name === "张三"
        ? [{ toolName: "send_dm", args: { target: "李四", content: "初次见面,直奔主题" } }]
        : [{ toolName: "do_nothing", args: {} }]
    ));
    const result = await new WonderwallService(llm).runSimulation({
      simulationId: "dm-open", simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "张三", activity_level: 1, plot_participation: 95 },
        { agent_id: 1, name: "李四", activity_level: 1, plot_participation: 92 },
      ],
      simulationRequirement: "测试:无图谱不设防",
      platforms: ["twitter"], roundsPerPlatform: 1,
    });
    expect(result.success).toBe(true);
    const traj = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf-8")) as {
      dm_log?: Record<string, Array<Record<string, unknown>>>;
    };
    expect(traj.dm_log?.twitter).toHaveLength(1);
  });

  it("memo 搭车:动作 JSON 里的可选 memo 字段落认知板,不占动作位", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wonderwall-memo-ride-"));
    tmpDirs.push(dir);
    // studio 网关的真实形状:text=模型原始 JSON(含 memo),toolCalls=解析出的动作。
    const llm = scriptedLlm((name) => {
      if (name !== "张三") return [{ toolName: "do_nothing", args: {} }];
      return [{ toolName: "create_post", args: { content: "今日朝议,波澜不惊" } }];
    });
    const originalGenerate = llm.generateText.bind(llm);
    (llm as { generateText: unknown }).generateText = async (input: { system?: string } & Record<string, unknown>) => {
      const result = await (originalGenerate as (i: unknown) => Promise<{ text: string; toolCalls: Array<{ toolName: string; args: Record<string, unknown> }>; finishReason: string; usage: unknown }>)(input);
      if (result.toolCalls[0]?.toolName === "create_post") {
        return { ...result, text: JSON.stringify({ action: "create_post", args: result.toolCalls[0]!.args, memo: { kind: "FAIL", text: "朝议话题无水花" } }) };
      }
      return result;
    };
    const result = await new WonderwallService(llm).runSimulation({
      simulationId: "memo-ride", simulationDir: dir,
      agentConfigs: [
        { agent_id: 0, name: "张三", activity_level: 1, plot_participation: 95 },
        { agent_id: 1, name: "李四", activity_level: 1, plot_participation: 92 },
      ],
      simulationRequirement: "测试:memo 搭车",
      platforms: ["twitter"], roundsPerPlatform: 2,
    });
    expect(result.success).toBe(true);
    const traj = JSON.parse(readFileSync(join(dir, "trajectory.json"), "utf-8")) as {
      board_log?: Array<Record<string, unknown>>;
      actions?: Array<Record<string, unknown>>;
    };
    // memo 落板:FAIL 条目进了认知板
    expect(traj.board_log).toHaveLength(1);
    expect(traj.board_log?.[0]?.kind).toBe("FAIL");
    expect(traj.board_log?.[0]?.text).toBe("朝议话题无水花");
    // 不占动作位:轨迹里只有 create_post,没有 record_memo
    expect((traj.actions ?? []).some((a) => a.action_type === "create_post")).toBe(true);
    expect((traj.actions ?? []).some((a) => a.action_type === "record_memo")).toBe(false);
  });
});
