/**
 * 仿真收口器的纯函数部分：一场 trajectory → 角色表现 → 并入角色摘要 → 进场渲染。
 * 定位：docs/product-positioning.md 第三节（智能体 = 身份 + 画像 + 独立记忆 + 技能）。
 */
import { describe, expect, it } from "vitest";
import {
  distillSimulationRun,
  mergeRunIntoDigest,
  readAgentMemoryDigest,
  renderAgentMemoryDigest,
  DIGEST_LIMITS,
  type AgentMemoryDigest,
} from "../agent-memory/digest.js";

function trajectory(round: number) {
  return {
    agent_configs: [{ name: "宁王" }, { name: "裴照" }, { name: "路人" }],
    actions: [
      { agent_name: "裴照", action_type: "create_post", action_args: { content: `京西大营调防频繁，第${round}次粮车夜半出入。` } },
      { agent_name: "宁王", action_type: "send_dm", action_args: { content: "你站哪边？" } },
      { agent_name: "路人", action_type: "do_nothing", action_args: {} },
    ],
    board_log: [
      { agent_name: "宁王", kind: "CLAIM", text: "以观星为名试探京西大营调防风声" },
      { agent_name: "宁王", kind: "FAIL", text: `第${round}次公开逼问兵部毫无水花` },
      { agent_name: "裴照", kind: "FACT", text: "漕运改走夜航" },
    ],
    dm_log: { twitter: [{ sender: "宁王", receiver: "裴照", content: "京西大营换的是哪一营？你站哪边？" }] },
    director_events: [{ event_text: "兵部尚书暴毙" }],
  };
}

describe("distillSimulationRun", () => {
  it("同名私信分别按发送和接收 UID 回到本人", () => {
    const run = distillSimulationRun({ agent_configs: [{ agent_id: 1, agent_uid: "role", name: "军师" }, { agent_id: 2, agent_uid: "avatar", name: "军师" }],
      dm_log: { twitter: [{ sender_uid: "role", receiver_uid: "avatar", sender: "军师", receiver: "军师", content: "私下核对密信" }] } }, { runId: "uid-dm", stage: "chapter" });
    expect(run.agents.find(agent => agent.uid === "role")!.dmSentTo).toEqual({ avatar: 1 });
    expect(run.agents.find(agent => agent.uid === "avatar")!.dmReceivedFrom).toEqual({ role: 1 });
  });
  it("按角色提炼经历、私下往来、底账，并提炼世界定论", () => {
    const run = distillSimulationRun(trajectory(1), { runId: "r1", stage: "volume" });
    const ningwang = run.agents.find(a => a.name === "宁王")!;
    expect(ningwang.experiences[0]).toContain("推进：以观星为名");
    expect(ningwang.relations[0]).toContain("私下联络裴照");
    expect(ningwang.fails).toEqual(["第1次公开逼问兵部毫无水花"]);
    expect(ningwang.dmSentTo).toEqual({ 裴照: 1 });
    const peizhao = run.agents.find(a => a.name === "裴照")!;
    expect(peizhao.dmReceivedFrom).toEqual({ 宁王: 1 });
    expect(peizhao.facts).toEqual(["漕运改走夜航"]);
    expect(run.agents.find(a => a.name === "路人")!.active).toBe(false);
    expect(run.world.some(line => line.includes("兵部尚书暴毙"))).toBe(true);
    expect(run.world.some(line => line.includes("裴照确认：漕运改走夜航"))).toBe(true);
  });
});

describe("mergeRunIntoDigest", () => {
  const merge = (runs: number): AgentMemoryDigest => {
    let digest: AgentMemoryDigest | null = null;
    for (let i = 1; i <= runs; i += 1) {
      const run = distillSimulationRun(trajectory(i), { runId: `r${i}`, stage: "chapter", chapter: i });
      digest = mergeRunIntoDigest(digest, run.agents.find(a => a.name === "宁王")!, run, new Date("2026-10-01T00:00:00Z"));
    }
    return digest!;
  };

  it("同一场重复并入是幂等的", () => {
    const run = distillSimulationRun(trajectory(1), { runId: "r1", stage: "volume" });
    const agent = run.agents.find(a => a.name === "宁王")!;
    const once = mergeRunIntoDigest(null, agent, run);
    expect(mergeRunIntoDigest(once, agent, run)).toBe(once);
  });

  it("不到印证门槛不长技能；够了才长", () => {
    expect(merge(DIGEST_LIMITS.skillMinRuns - 1).skills).toEqual([]);
    const grown = merge(DIGEST_LIMITS.skillMinRuns);
    expect(grown.skills.map(s => s.key)).toContain("dm");
    // 措辞相同的 CLAIM 归并成同一条行动线，推进满三场即成技能。
    expect(grown.threads[0]!.runs).toBe(DIGEST_LIMITS.skillMinRuns);
    expect(grown.skills.some(s => s.key.startsWith("thread:"))).toBe(true);
  });

  it("摘要有界：跑再多场，经历与底账条数封顶", () => {
    const digest = merge(40);
    expect(digest.stats.runs).toBe(40);
    expect(digest.experiences.length).toBeLessThanOrEqual(DIGEST_LIMITS.experiences);
    expect(digest.fails.length).toBeLessThanOrEqual(DIGEST_LIMITS.fails);
    expect(digest.fails.at(-1)!.text).toContain("第40次");
  });

  it("渲染块有硬上限，且手段与底账优先保留", () => {
    const block = renderAgentMemoryDigest(merge(40), 400);
    expect(block.length).toBeLessThanOrEqual(400);
    expect(block).toContain("历次推演沉淀·40 场");
    expect(block).toContain("手段");
  });
});

describe("readAgentMemoryDigest", () => {
  it("不认识的形状当空", () => {
    expect(readAgentMemoryDigest({})).toBeNull();
    expect(readAgentMemoryDigest({ memoryDigest: { version: 2 } })).toBeNull();
    expect(renderAgentMemoryDigest(null)).toBe("");
  });
});

describe("agentProfileExtra", () => {
  it("卡片投影来回写时不带回记忆摘要（摘要只由收口器写）", async () => {
    const { agentProfileExtra } = await import("../agents/agent-sync.js");
    const extra = agentProfileExtra({ name: "宁王", voice: "低沉", memoryDigest: { version: 1 }, profileExtra: { mood: "阴", memoryDigest: { version: 1 } } });
    expect(extra).toEqual({ voice: "低沉", mood: "阴" });
  });
});

describe("大模型进化：改写 + 技能", () => {
  it("解析 {card,skills,changes}，也兼容直接返回整卡", async () => {
    const { parseAgentRewrite } = await import("../agents/agent-sync.js");
    const wrapped = parseAgentRewrite({ card: { persona: "隐忍的藩王" }, skills: [{ situation: "被当众逼问", tactic: "示弱后私信结盟", evidence: "第2章" }, { situation: "", tactic: "x" }], changes: "收紧人设" }, "宁王")!;
    expect(wrapped.card).toMatchObject({ persona: "隐忍的藩王", name: "宁王" });
    expect(wrapped.skills).toEqual([{ situation: "被当众逼问", tactic: "示弱后私信结盟", evidence: "第2章" }]);
    expect(parseAgentRewrite({ persona: "直接整卡" }, "宁王")!.card.persona).toBe("直接整卡");
  });

  it("合并：非空字段完整替换，空字段保留旧值，权重只升不降", async () => {
    const { mergeRewrittenCard, AgentCardSchema } = await import("../agents/agent-sync.js");
    const prior = AgentCardSchema.parse({ name: "宁王", persona: "旧人设", bio: "旧简介", plot_weight: 90 });
    const merged = mergeRewrittenCard(prior, { persona: "新".repeat(1000), bio: "", plot_weight: 10, name: "别人" });
    expect(merged.persona).toBe("新".repeat(1000));
    expect(merged.bio).toBe("旧简介");
    expect(merged.plot_weight).toBe(90);
    expect(merged.name).toBe("宁王");
  });

  it("进化时机：主要角色第一场后就进化，其余每累计两场一次", async () => {
    const { shouldEvolve } = await import("../agent-memory/digest.js");
    const run = distillSimulationRun(trajectory(1), { runId: "r1", stage: "volume" });
    const once = mergeRunIntoDigest(null, run.agents.find(a => a.name === "宁王")!, run);
    expect(shouldEvolve(once, 90)).toBe(true);
    expect(shouldEvolve(once, 50)).toBe(false);
    expect(shouldEvolve({ ...once, evolvedAtRuns: 1 }, 90)).toBe(false);
    expect(shouldEvolve({ ...once, stats: { ...once.stats, runs: 3 }, evolvedAtRuns: 1 }, 50)).toBe(true);
  });

  it("进化后渲染用大模型提炼的手段", () => {
    const run = distillSimulationRun(trajectory(1), { runId: "r1", stage: "volume" });
    const digest = { ...mergeRunIntoDigest(null, run.agents.find(a => a.name === "宁王")!, run), evolvedSkills: [{ situation: "被当众逼问", tactic: "示弱后私信结盟", evidence: "r1" }] };
    expect(renderAgentMemoryDigest(digest)).toContain("被当众逼问 → 示弱后私信结盟");
  });
});

describe("成长轨迹视图", () => {
  it("没跑过推演为空；进化前给统计倾向，进化后给大模型手段与进化记录（新的在前）", async () => {
    const { agentJourney } = await import("../agent-memory/digest.js");
    expect(agentJourney(null)).toBeNull();
    let digest: AgentMemoryDigest | null = null;
    for (let i = 1; i <= 3; i += 1) {
      const run = distillSimulationRun(trajectory(i), { runId: `r${i}`, stage: "chapter", chapter: i });
      digest = mergeRunIntoDigest(digest, run.agents.find(a => a.name === "宁王")!, run);
    }
    const ruleView = agentJourney(digest)!;
    expect(ruleView.skillSource).toBe("rule");
    expect(ruleView.runs).toBe(3);
    expect(ruleView.fails.at(-1)).toContain("第3次");
    const evolved = agentJourney({ ...digest!, evolvedSkills: [{ situation: "被逼问", tactic: "私信结盟", evidence: "r2" }],
      evolutionLog: [{ at: "2026-10-01T00:00:00Z", runId: "r1", runs: 1, changes: "首次" }, { at: "2026-10-02T00:00:00Z", runId: "r3", runs: 3, changes: "收紧" }] })!;
    expect(evolved.skillSource).toBe("llm");
    expect(evolved.skills[0]!.tactic).toBe("私信结盟");
    expect(evolved.evolutions.map(e => e.changes)).toEqual(["收紧", "首次"]);
  });
});
