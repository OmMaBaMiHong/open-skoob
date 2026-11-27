/**
 * 一套标准、一套存储：智能体档案与仿真配置的统一契约。
 *
 * 覆盖的历史缺陷（2026-08-28）：
 * 天衍仿真画像与小说智能体卡长成了两套字段名（agent_type/plot_participation
 * vs type/plot_weight），共用同一个 agent_cards.json。实测记忆猎手落盘 15 条，
 * AgentCardSchema 命中 0 条 —— AgentSync 全链路静默空转。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
const chatMock = vi.fn();
vi.mock("../llm/provider.js", () => ({
  // LLMResponse.usage 是必填：桩只关心 content，这里补一份零账，
  // 让被测代码走真实的 usage 折算路径而不是靠宽容的 undefined。
  chatCompletion: async (...args: unknown[]) => ({
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    ...(await chatMock(...args)),
  }),
}));
import { mkdtemp, readFile, mkdir, writeFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSync } from "../agents/agent-sync.js";
import {
  normalizeAgentRecord,
  renderSimulationPersona,
  toSimulationConfig,
  AgentCardSchema,
  type AgentCard,
} from "../agents/agent-sync.js";
import { bookFs } from "../state/book-fs.js";

/** 记忆猎手 agent_cards.json 的真实形状（7 字段薄记录）。 */
const LEGACY_THIN = {
  id: "记忆猎手:沈砚",
  name: "沈砚",
  persona: "记忆猎手，冷峻寡言，靠贩卖他人记忆为生。",
  bio: "忆栈的编外猎手，欠着一笔还不清的记忆债。",
  agent_type: "protagonist",
  plot_participation: 92,
  fromTemplate: "世界观",
} as const;

const FULL_CARD: AgentCard = {
  tier: "major",
  name: "沈砚",
  type: "protagonist",
  persona: "记忆猎手，冷峻寡言，靠贩卖他人记忆为生。",
  appearance: "灰风衣，左眼植入忆核，虹膜泛蓝。",
  bio: "忆栈的编外猎手，欠着一笔还不清的记忆债。",
  goal: "赎回被抵押的母亲记忆",
  conflict: "忆栈以债务胁迫他猎杀旧同伴",
  abilities: "忆核读取、痛觉屏蔽；持有一枚未登记的空白忆核",
  relationships: "与忆栈是债务关系；与林深是背叛过的旧搭档",
  growth: "从麻木的债奴变成掀翻忆栈的人",
  plot_weight: 92,
};

describe("normalizeAgentRecord —— 读侧字段名归一", () => {
  it("把天衍薄记录的 agent_type/plot_participation 映射到规范名", () => {
    const n = normalizeAgentRecord(LEGACY_THIN);
    expect(n.type).toBe("protagonist");
    expect(n.plot_weight).toBe(92);
    expect(n.persona).toBe(LEGACY_THIN.persona);
  });

  it("薄记录没有 tier —— 按剧情权重推出 major/minor", () => {
    expect(normalizeAgentRecord({ name: "沈砚", plot_participation: 92 }).tier).toBe("major");
    expect(normalizeAgentRecord({ name: "路人甲", plot_participation: 30 }).tier).toBe("minor");
  });

  it("已是规范形状的卡不被改坏", () => {
    const n = normalizeAgentRecord(FULL_CARD);
    expect(n.type).toBe("protagonist");
    expect(n.tier).toBe("major");
    expect(n.plot_weight).toBe(92);
  });

  it("保留开放类型值，不把新增类别折叠成未知", () => {
    expect(normalizeAgentRecord({ name: "x", agent_type: "梦境载体" }).type).toBe("梦境载体");
  });

  it("user_char/description 也能回读成 persona/bio（仿真配置反向读回）", () => {
    const n = normalizeAgentRecord({ name: "沈砚", user_char: "冷峻寡言", description: "编外猎手" });
    expect(n.persona).toBe("冷峻寡言");
    expect(n.bio).toBe("编外猎手");
  });

  it("归一后的薄记录通过宽 schema，缺失文学字段由默认值表示", () => {
    const merged = { ...LEGACY_THIN, ...normalizeAgentRecord(LEGACY_THIN) };
    const r = AgentCardSchema.safeParse(merged);
    expect(r.success).toBe(true);
    expect(r.success && r.data.type).toBe("protagonist");
    expect(r.success && r.data.plot_weight).toBe(92);
    expect(r.success && r.data.goal).toBe("");
  });

  /*
   * plot_weight 是排序权重,不是正确性不变量。它以前是 min(10).max(100),
   * 于是模型给背景地名打 3 分——一个完全合理的判断——整张已经生成好的
   * 档案卡被整张丢掉。红楼一次拆书掉了 11 张。现在夹取,不拒收。
   */
  it("plot_weight 越界只夹取,不作废整张卡", () => {
    const complete = {
      tier: "minor", name: "大盘岭", type: "background",
      persona: "京郊的一处荒山", appearance: "碎石覆坡,少有人迹",
      bio: "商队北上必经的隘口,近年常有匪患",
      goal: "作为地理屏障存在", conflict: "官军与匪帮反复争夺",
      abilities: "易守难攻的地形", relationships: "紧邻永定门外官道",
    };
    for (const [given, expected] of [[3, 3], [0, 1], [-5, 1], [120, 100]] as const) {
      const r = AgentCardSchema.safeParse({ ...complete, plot_weight: given });
      expect(r.success).toBe(true);
      expect(r.success && r.data.plot_weight).toBe(expected);
    }
  });

  it("plot_weight 完全不是数字时兜个中间值,而不是让整张卡失败", () => {
    const r = AgentCardSchema.safeParse({
      tier: "minor", name: "牛安", type: "supporting",
      persona: "镖局的老账房", appearance: "瘦削,总眯着眼",
      bio: "在镖局管了二十年账,记得每一趟货的去向",
      goal: "把账做平安稳退休", conflict: "东家要他做假账",
      abilities: "过目不忘的记账本事", relationships: "与镖头是同乡",
      plot_weight: "很高",
    });
    expect(r.success).toBe(true);
    expect(r.success && r.data.plot_weight).toBe(50);
  });
});

describe("renderSimulationPersona —— 仿真人设由完整档案渲染", () => {
  it("把目标/冲突/能力/关系一起带进 user_char", () => {
    const p = renderSimulationPersona(FULL_CARD);
    expect(p).toContain("目标：赎回被抵押的母亲记忆");
    expect(p).toContain("处境与阻力：忆栈以债务胁迫他猎杀旧同伴");
    expect(p).toContain("能力与资源：");
    expect(p).toContain("关系：");
    // 这正是修复点：以前喂给仿真的只有 persona 一句话。
    expect(p.length).toBeGreaterThan(FULL_CARD.persona.length);
  });

  it("残缺档案只渲染有的部分，不产出「目标：undefined」这类脏文本", () => {
    const p = renderSimulationPersona({ persona: "冷峻寡言" });
    expect(p).toBe("冷峻寡言");
    expect(p).not.toContain("undefined");
  });
});

describe("toSimulationConfig —— 仿真配置是档案的投影", () => {
  it("投影出 wonderwall 运行时真正消费的字段", () => {
    const cfg = toSimulationConfig(FULL_CARD, 7);
    expect(cfg.agent_id).toBe(7);
    expect(cfg.name).toBe("沈砚");
    expect(cfg.description).toBe(FULL_CARD.bio);
    expect(cfg.agent_type).toBe("protagonist");
    expect(cfg.plot_participation).toBe(92);
    expect(cfg.user_char).toBe(renderSimulationPersona(FULL_CARD));
  });

  it("投影可逆回档案的核心字段（同一份数据，不是两份）", () => {
    const back = normalizeAgentRecord(toSimulationConfig(FULL_CARD, 1));
    expect(back.name).toBe(FULL_CARD.name);
    expect(back.type).toBe(FULL_CARD.type);
    expect(back.plot_weight).toBe(FULL_CARD.plot_weight);
    expect(back.tier).toBe(FULL_CARD.tier);
  });
});

describe("repairDefects —— 补全，不是删除", () => {
  beforeEach(() => { chatMock.mockReset(); });

  async function seedBook(records: unknown[]): Promise<{ root: string; cards: string; sync: AgentSync }> {
    const root = await mkdtemp(join(tmpdir(), "skoob-repair-"));
    const dir = join(root, "books", "测试书", "story", "tianyan");
    await bookFs.mkdir(dir, { recursive: true });
    const cards = join(dir, "agent_cards.json");
    await bookFs.writeFile(cards, JSON.stringify(records, null, 2), "utf-8");
    const outline = join(root, "books", "测试书", "story", "outline");
    await bookFs.mkdir(outline, { recursive: true });
    await bookFs.writeFile(join(outline, "story_frame.md"), "沈砚为赎回母亲的记忆追查忆栈，途中发现记忆交易背后的牺牲。", "utf-8");
    const sync = new AgentSync({ projectRoot: root, client: {} as never, model: "test" });
    return { root, cards, sync };
  }

  const brokenOf = (n: string) => ({ ...FULL_CARD, id: `x:${n}`, name: n, flow_tags: ["有效标签", ""] });

  it("current sparse profiles load without being classified as defects", async () => {
    const sparse = { name: "梦境载体", type: "梦境载体", bio: "只保存已确认事实" };
    const { sync } = await seedBook([sparse]);
    const loaded = await sync.loadWithDefects("测试书");
    expect(loaded.cards).toHaveLength(1);
    expect(loaded.cards[0]).toMatchObject({ name: sparse.name, bio: sparse.bio, persona: "" });
    expect(loaded.cards[0]).not.toHaveProperty("growth");
    expect(loaded.defects).toEqual([]);
  });

  it("limit=1 只修一条：修好的升级为完整卡，其余残缺记录一条不少", async () => {
    // 回归 2026-08-28：save() 整体覆盖文件，只传达标卡等于把没修好的删光。
    // 实测一次 limit=2 的修复把记忆猎手的 15 条打到只剩 2 条。
    // 补全模式（evolveCard）返回顶层完整档案对象，不是 generateCard 的 {roles:[…]}。
    chatMock.mockResolvedValue({
      content: JSON.stringify({ ...FULL_CARD, name: "角色1" }),
    });
    const { cards, sync } = await seedBook(["角色1", "角色2", "角色3"].map(brokenOf));

    const original = JSON.parse(await readFile(cards, "utf-8")) as Array<Record<string, unknown>>;
    expect(original[0]!.flow_tags).toEqual(["有效标签", ""]);
    const before = await sync.loadWithDefects("测试书");
    expect(before.cards).toHaveLength(0);
    expect(before.defects).toHaveLength(3);
    expect(before.defects[0]!.missing).toContain("flow_tags.1");

    const result = await sync.repairDefects("测试书", { limit: 1 });
    const onDisk = JSON.parse(await readFile(cards, "utf-8")) as Array<Record<string, unknown>>;

    expect(result.repaired).toBe(1);
    // 关键断言：总数不掉。修好的 + 没修的 = 原来的条数。
    expect(onDisk).toHaveLength(3);
    expect(new Set(onDisk.map((c) => c.name))).toEqual(new Set(["角色1", "角色2", "角色3"]));
    // 修好的那条拿到了合法字段；没轮到的仍是原样结构错误记录。
    const fixed = onDisk.find((c) => c.name === "角色1")!;
    expect(fixed.goal).toBe(FULL_CARD.goal);
    expect(fixed.conflict).toBe(FULL_CARD.conflict);
    expect(fixed.persona).toBe(FULL_CARD.persona);
    expect(fixed.flow_tags).toEqual(["有效标签"]);
    const untouched = onDisk.find((c) => c.name === "角色2")!;
    expect(untouched.goal).toBe(FULL_CARD.goal);
    expect(untouched.flow_tags).toEqual(["有效标签", ""]);
  });

  it("生成失败也不能删记录 —— 补全永远只加不减", async () => {
    chatMock.mockResolvedValue({ content: "抱歉，我无法生成。" });
    const { cards, sync } = await seedBook(["角色1", "角色2"].map(brokenOf));

    const result = await sync.repairDefects("测试书");
    const onDisk = JSON.parse(await readFile(cards, "utf-8")) as Array<Record<string, unknown>>;

    expect(result.repaired).toBe(0);
    expect(result.failed).toHaveLength(2);
    expect(onDisk).toHaveLength(2);
  });

  it("没有残缺档案时不动盘（幂等）", async () => {
    const { cards, sync } = await seedBook([FULL_CARD]);
    const before = await readFile(cards, "utf-8");
    expect(await sync.repairDefects("测试书")).toEqual({ repaired: 0, failed: [] });
    expect(await readFile(cards, "utf-8")).toBe(before);
    expect(chatMock).not.toHaveBeenCalled();
  });
});
