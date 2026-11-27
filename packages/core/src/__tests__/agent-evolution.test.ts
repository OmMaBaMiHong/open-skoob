/**
 * 智能体进化链路：残缺档案在后续编排步骤中能不能被认出来、补全、并沉淀回图谱。
 *
 * 覆盖的历史缺陷（2026-08-28 审计）——三个断点让「进化」对残缺档案完全失效：
 *   1. load() 只读 agent_cards.json。「都市怪谈」那本书快照是空的、图谱里躺着
 *      33 个智能体，于是章纲提到它们时全判成「新实体」重造一张卡，已有的
 *      persona 既没当上下文也没被补全。
 *   2. evolveCard 的权重门槛 60 把背景/舆情类（权重 15-20）永远挡在门外——
 *      越是没人管的背景实体越需要补，门槛却是反的。
 *   3. evolveCard 提示词写「未变化字段保持原值不变」+ 整卡 schema 校验：
 *      喂进去残缺卡，模型照抄空值，校验不过整张丢掉，记成 skipped。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const chatMock = vi.fn();
vi.mock("../llm/provider.js", () => ({
  // LLMResponse.usage 是必填：桩只关心 content，这里补一份零账，
  // 让被测代码走真实的 usage 折算路径而不是靠宽容的 undefined。
  chatCompletion: async (...args: unknown[]) => ({
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    ...(await chatMock(...args)),
  }),
}));

import { AgentSync, type AgentCard } from "../agents/agent-sync.js";
import { bookFs } from "../state/book-fs.js";

/** 图谱里真实存在的形状：只有 persona/bio/tier，且 tier 装的是**类型值**（污染）。 */
const GRAPH_THIN = {
  name: "万象公司",
  persona: "基因药剂公司，追求血肉飞升与永生",
  bio: "都市怪谈中的跨国生物公司",
  tier: "faction_leader",
  appearance: "", goal: "", conflict: "", abilities: "", relationships: "", growth: "",
};

const COMPLETED: AgentCard = {
  tier: "major", name: "万象公司", type: "faction_leader",
  persona: "基因药剂公司，追求血肉飞升与永生",
  appearance: "玻璃幕墙总部，标志是缠绕的双螺旋",
  bio: "都市怪谈中的跨国生物公司",
  goal: "垄断生命改造技术，让渴求进化的人都依赖它",
  conflict: "内部激进派与保守派分歧，外部有监管与失控实验体",
  abilities: "尖端基因编辑、批量生产强化药剂、覆盖城市的基因数据库",
  relationships: "与部分高官有利益输送；旗下实验体部分叛逃成敌对势力",
  growth: "从制药公司走向公开的生命秩序统治者",
  plot_weight: 80,
};

function newSync(root: string, graphAgents: ReadonlyArray<Record<string, unknown>>) {
  const written: AgentCard[] = [];
  const sync = new AgentSync({
    projectRoot: root,
    client: {} as never,
    model: "test",
    graph: {
      listProfiles: async () => graphAgents,
      writeProfile: async ({ card }) => { written.push(card); },
    },
  });
  return { sync, written };
}

async function emptyBook(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "skoob-evo-"));
  const dir = join(root, "books", "测试书", "story", "tianyan");
  await bookFs.mkdir(dir, { recursive: true });
  // 快照是空的 —— 「都市怪谈」的真实状态。
  await bookFs.writeFile(join(dir, "agent_cards.json"), "[]", "utf-8");
  return root;
}

describe("进化链路：图谱里的残缺档案能被看见", () => {
  beforeEach(() => { chatMock.mockReset(); });

  it("快照为空时从图谱读入开放 schema 的薄档案，不添加完整度门槛", async () => {
    const root = await emptyBook();
    const { sync } = newSync(root, [GRAPH_THIN]);
    const { cards, defects } = await sync.loadWithDefects("测试书");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ name: "万象公司", persona: GRAPH_THIN.persona, goal: "" });
    expect(defects).toEqual([]);
  });

  it("tier 被写成类型值时归一类型，薄档案仍按开放 schema 读入", async () => {
    const root = await emptyBook();
    const { sync } = newSync(root, [GRAPH_THIN]);
    const { cards, defects } = await sync.loadWithDefects("测试书");
    expect(cards[0]).toMatchObject({ tier: "major", type: "faction_leader" });
    expect(defects).toEqual([]);
  });
});

describe("进化链路：编排步骤中残缺档案被补全", () => {
  beforeEach(() => { chatMock.mockReset(); });

  it("章纲提到它 → 走补全（不是重造），persona 原样保留，结果回写图谱", async () => {
    const root = await emptyBook();
    const { sync, written } = newSync(root, [GRAPH_THIN]);
    chatMock.mockResolvedValue({ content: JSON.stringify(COMPLETED) });

    const result = await sync.syncAfterStep("测试书", {
      stepType: "chapter_plan",
      outputText: "",
      // 章纲的结构化出场名单里点到了这个已存在的智能体。
      structuredEntities: [{ name: "万象公司", type: "Faction", description: "本卷主要对手" }],
      derive: false,
    });

    expect(result.evolved).toBe(1);
    expect(result.added).toBe(0);          // 是进化，不是新造

    // 新信息会送入进化请求；既定人设由合并逻辑保留。
    const prompt = chatMock.mock.calls
      .map((c) => String(c[2]?.[1]?.content ?? ""))
      .find((t) => t.includes("万象公司")) ?? "";
    expect(prompt).toContain("本卷主要对手");

    // 补全结果沉淀回图谱 —— 否则下次进来还是残缺的。
    expect(written.map((c) => c.name)).toContain("万象公司");
    const onDisk = JSON.parse(
      await bookFs.readFile(join(root, "books", "测试书", "story", "tianyan", "agent_cards.json"), "utf-8"),
    ) as Array<Record<string, unknown>>;
    const card = onDisk.find((c) => c.name === "万象公司")!;
    expect(card.persona).toBe(GRAPH_THIN.persona);   // 既定设定不许被改写
    expect(card.goal).toBe(COMPLETED.goal);
  });

  it("低权重背景智能体也能补全 —— 权重门槛只管进化，不管补全（断点 2）", async () => {
    const root = await emptyBook();
    // background 权重 20，远低于 EVOLVE_WEIGHT_THRESHOLD=60。
    const thin = { ...GRAPH_THIN, name: "封印物", tier: "background" };
    const { sync } = newSync(root, [thin]);
    chatMock.mockResolvedValue({
      content: JSON.stringify({ ...COMPLETED, name: "封印物", tier: "minor", type: "background", plot_weight: 20 }),
    });

    const result = await sync.syncAfterStep("测试书", {
      stepType: "chapter_plan",
      outputText: "",
      structuredEntities: [{ name: "封印物", type: "Artifact", description: "异调局编号物品" }],
      derive: false,
    });
    expect(result.evolved).toBe(1);
    expect(chatMock).toHaveBeenCalled();
  });

  it("已完整的卡没有新信息时不调 LLM（进化门槛仍然有效，不白烧钱）", async () => {
    const root = await emptyBook();
    const { sync } = newSync(root, [COMPLETED as unknown as Record<string, unknown>]);
    const result = await sync.syncAfterStep("测试书", {
      stepType: "chapter_plan",
      outputText: "",
      structuredEntities: [{ name: "万象公司", type: "Faction", description: "" }],
      derive: false,
    });
    expect(chatMock).not.toHaveBeenCalled();
    expect(result.evolved).toBe(0);
  });

  it("模型补全时返回空字段，不许把已有设定洗掉", async () => {
    const root = await emptyBook();
    const { sync } = newSync(root, [GRAPH_THIN]);
    chatMock.mockResolvedValue({
      content: JSON.stringify({ ...COMPLETED, persona: "", bio: "" }),
    });
    const result = await sync.syncAfterStep("测试书", {
      stepType: "chapter_plan",
      outputText: "",
      structuredEntities: [{ name: "万象公司", type: "Faction", description: "本卷主要对手" }],
      derive: false,
    });
    expect(result.evolved).toBe(1);
    const cards = await sync.load("测试书");
    expect(cards.find((c) => c.name === "万象公司")!.persona).toBe(GRAPH_THIN.persona);
  });
});
