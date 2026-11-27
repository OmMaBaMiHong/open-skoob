/**
 * 智能体卡质量门禁。
 *
 * 背景（2026-08-28）：图谱里 49 个智能体的 goal/conflict/abilities/appearance
 * 全是空串，召唤时没有任何有效信息可注入。根因有两条，这个文件锁住第二条：
 *
 *   1. 写入侧：writeAgentProfileToGraph 把缺失字段写成 ""，之后 coalesce
 *      认为空串是有效值，真实画像永远补不进去。（在 tianyan graph-builder 修）
 *   2. 生成侧：LLM 产出不达标时，三处 safeParse 全部**静默丢弃**——
 *      没有日志、没有重试。结果同一套代码，有的书 15 张卡、有的书 0 张，
 *      而没人知道为什么。（本文件覆盖）
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { validateAgentCard } from "../agents/agent-sync.js";

const checkpoints = new Map<string, string>();

const chatMock = vi.fn();
vi.mock("../llm/provider.js", () => ({
  // LLMResponse.usage 是必填：桩只关心 content，这里补一份零账，
  // 让被测代码走真实的 usage 折算路径而不是靠宽容的 undefined。
  chatCompletion: async (...args: unknown[]) => ({
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    ...(await chatMock(...args)),
  }),
}));

const { AgentSync, validateAgentCard, parseAgentCards, normalizeAgentRecord } = await import("../agents/agent-sync.js");

/** 一张合格的完整卡。 */
const fullCard = {
  tier: "major", name: "林默", type: "protagonist",
  persona: "沉默寡言的机械师，习惯用行动代替解释",
  appearance: "灰扑扑的工装，左手戴着改装义肢",
  bio: "铁锈镇唯一会修旧世代机器人的人，靠拾荒维生，被议会盯上",
  goal: "修好那台会做梦的机器人，弄清梦境里的信号来自哪里",
  conflict: "议会忌惮旧技术，教团想抢夺机器人，他两头都得罪不起",
  abilities: "机械维修、旧世代协议解析；随身带一套自制诊断工具",
  relationships: "与老周是旧识；被灰狐追踪；阿萤偶尔向他通风报信",
  growth: "从只想活下去的拾荒者，变成愿意为真相对抗整个镇子的人",
  plot_weight: 99,
};

function makeSync(onQuality?: (e: unknown) => void, language: "zh" | "en" = "zh") {
  const sync = new AgentSync({
    projectRoot: "/tmp/__agent_sync_test__",
    client: {} as never,
    model: "test-model",
    language,
    ...(onQuality ? { onQuality: onQuality as never } : {}),
  });
  Object.assign(sync, { bookFs: {
    readFile: async (path: string) => { if (!checkpoints.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" }); return checkpoints.get(path)!; },
    writeFile: async (path: string, value: string) => { checkpoints.set(path, value); },
  } });
  return sync;
}

beforeEach(() => { chatMock.mockReset(); checkpoints.clear(); });

describe("open agent assets", () => {
  it("keeps location category separate from plot role and preserves generated facts", async () => {
    chatMock.mockResolvedValue({ content: JSON.stringify({ name: "铁锈镇", type: "Location", bio: "旧城", plot_weight: 3 }) });
    const result = await makeSync().generateCardResult("bk", { name: "铁锈镇", entityType: "Location" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.card).toMatchObject({ kind: "location", type: "background", bio: "旧城", plot_weight: 3 });
    expect(parseAgentCards({ roles: [{ name: "城门", kind: "Location", type: "background" }] })[0]).toMatchObject({ kind: "location", type: "background" });
    expect(normalizeAgentRecord({ name: "城门", source_entity_type: "Location", agent_type: "background" })).toMatchObject({ kind: "location", type: "background" });
  });

  it("requests and retains new bilingual labels in the existing deconstruction profile call", async () => {
    const displayLabels = [{ dimension: "entity-kind", code: "DreamEcho", zh: "梦境回声", en: "Dream echo" }];
    chatMock.mockResolvedValue({ content: JSON.stringify({ name: "回声", type: "DreamEcho", displayLabels }) });
    const result = await makeSync().generateCardResult("bk", { name: "回声", entityType: "DreamEcho", includeDisplayLabels: true });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.card.displayLabels).toEqual(displayLabels);
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(String(chatMock.mock.calls[0]?.[2]?.[1]?.content)).toContain("displayLabels");
  });
  it.each([126, 500, 700])("简介 %i 字完整保留，字数不触发拒收或截断", length => {
    const bio = "述".repeat(length);
    const raw = { ...fullCard, bio };
    expect(validateAgentCard(raw).card?.bio).toBe(bio);
    expect(parseAgentCards({ roles: [raw] })[0]?.bio).toBe(bio);
  });
  it("accepts partial new types and preserves extension fields", () => {
    const v = validateAgentCard({ name: "过客", tier: "major", type: "梦境载体", persona: "只出现一句话", dreamRules: ["没有影子"] });
    expect(v.ok).toBe(true);
    expect(v.card?.growth).toBeUndefined();
    expect(v.card?.goal).toBe("");
    expect(v.card?.type).toBe("梦境载体");
    expect(v.card?.dreamRules).toEqual(["没有影子"]);
  });
  it("does not retry to invent missing fields", async () => {
    chatMock.mockResolvedValue({ content: JSON.stringify({ roles: [{ name: "过客", persona: "路过的人" }] }) });
    expect((await makeSync().generateCard("bk", { name: "过客", entityType: "Person" }))?.persona).toBe("路过的人");
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(String(chatMock.mock.calls[0]?.[2]?.[1]?.content)).not.toContain("roles:[]");
  });
  it("includes facts after character 800", async () => {
    chatMock.mockResolvedValue({ content: JSON.stringify({ roles: [{ name: "过客", bio: "后期成为守门人" }] }) });
    await makeSync().generateCard("bk", { name: "过客", entityType: "Person", context: "前".repeat(900) + "后期成为守门人" });
    expect(String(chatMock.mock.calls[0]?.[2]?.[1]?.content)).toContain("后期成为守门人");
  });
  it("checkpoints all segments and resumes after a later segment failure", async () => {
    const context = "甲".repeat(6000) + "后期新设定";
    chatMock.mockResolvedValueOnce({ content: JSON.stringify({ roles: [{ name: "过客", bio: "早期事实", newRule: "规则一" }] }) })
      .mockRejectedValueOnce(new Error("upstream unavailable"));
    expect((await makeSync().generateCardResult("bk", { name: "过客", entityType: "Person", context })).ok).toBe(false);
    expect(checkpoints.size).toBe(1);
    chatMock.mockResolvedValueOnce({ content: JSON.stringify({ roles: [{ name: "过客", bio: "后期事实", newRule: "规则二" }] }) });
    const result = await makeSync().generateCardResult("bk", { name: "过客", entityType: "Person", context });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.card.bio).toBe("早期事实\n后期事实");
    expect(result.card.newRule).toBe("规则一\n规则二");
    expect(chatMock).toHaveBeenCalledTimes(3);
    expect(String(chatMock.mock.calls[2]?.[2]?.[1]?.content)).toContain("后期新设定");
  });
  it("re-splits a long segment after repeated JSON errors and reuses completed checkpoints", async () => {
    const response = (content: string, tokens: number, costUsd: number) => ({
      content,
      usage: {
        promptTokens: tokens,
        completionTokens: 0,
        totalTokens: tokens,
        cost: {
          status: "priced" as const,
          inputUsd: costUsd,
          outputUsd: 0,
          cacheReadUsd: 0,
          cacheWriteUsd: 0,
          totalUsd: costUsd,
        },
      },
    });
    chatMock.mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "已保存事实" }), 11, 0.11))
      .mockResolvedValueOnce(response("broken first attempt", 13, 0.13))
      .mockResolvedValueOnce(response("broken retry", 17, 0.17))
      .mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "后段事实甲" }), 19, 0.19))
      .mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "后段事实乙" }), 23, 0.23));
    const context = "甲".repeat(6000) + "乙".repeat(6000);

    const result = await makeSync().generateCardResult("bk", { name: "过客", entityType: "Person", context });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.card.bio).toBe("已保存事实\n后段事实甲\n后段事实乙");
    expect(result.usage.tokens).toBe(83);
    expect(result.usage.costUsd).toBeCloseTo(0.83);
    expect(chatMock).toHaveBeenCalledTimes(5);
    expect(checkpoints.size).toBe(4);
  });
  it("preserves prior usage when a token-limit error re-splits an unfinished segment", async () => {
    const response = (content: string, tokens: number, costUsd: number) => ({
      content,
      usage: {
        promptTokens: tokens,
        completionTokens: 0,
        totalTokens: tokens,
        cost: {
          status: "priced" as const,
          inputUsd: costUsd,
          outputUsd: 0,
          cacheReadUsd: 0,
          cacheWriteUsd: 0,
          totalUsd: costUsd,
        },
      },
    });
    chatMock.mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "已保存事实" }), 11, 0.11))
      .mockResolvedValueOnce(response("broken first attempt", 13, 0.13))
      .mockRejectedValueOnce(new Error("maximum context length exceeded"))
      .mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "后段事实甲" }), 17, 0.17))
      .mockResolvedValueOnce(response(JSON.stringify({ name: "过客", bio: "后段事实乙" }), 19, 0.19));
    const context = "甲".repeat(6000) + "乙".repeat(6000);

    const result = await makeSync().generateCardResult("bk", { name: "过客", entityType: "Person", context });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.card.bio).toBe("已保存事实\n后段事实甲\n后段事实乙");
    expect(result.usage.tokens).toBe(60);
    expect(result.usage.costUsd).toBeCloseTo(0.6);
    expect(chatMock).toHaveBeenCalledTimes(5);
    expect(checkpoints.size).toBe(4);
  });
  it("splits an unfinished segment when the provider reports a token limit", async () => {
    chatMock.mockRejectedValueOnce(new Error("maximum context length exceeded"))
      .mockResolvedValueOnce({ content: JSON.stringify({ name: "过客", bio: "前段" }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ name: "过客", bio: "后段" }) });
    const result = await makeSync().generateCardResult("bk", { name: "过客", entityType: "Person", context: "前".repeat(600) + "后".repeat(600) });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.card.bio).toBe("前段\n后段");
    expect(chatMock).toHaveBeenCalledTimes(3);
    expect(checkpoints.size).toBe(2);
  });
  it("evolves low-weight partial profiles without losing prior facts", async () => {
    chatMock.mockResolvedValue({ content: JSON.stringify({ roles: [{ name: "过客", bio: "新的事实", dream: "另一个世界" }] }) });
    const card = await makeSync().evolveCard("bk", { name: "过客", bio: "原有事实", plot_weight: 2 }, "后来他进入另一个世界");
    // 进化是**改写**不是追加：旧卡整张进 prompt，由模型合并新旧事实，输出整段新版本
    // （以前拼成「原有事实\n新的事实」，人设越写越长，每次进场都多付钱）。
    const prompt = String(chatMock.mock.calls.at(-1)?.[2]?.[1]?.content);
    expect(prompt).toContain("原有事实");
    expect(prompt).toContain("后来他进入另一个世界");
    expect(prompt).toContain("不是在旧文字后面追加");
    expect(card?.bio).toBe("新的事实");
    expect(card?.dream).toBe("另一个世界");
  });
  it.each(["zh", "en"] as const)("derivation keeps sparse child profiles without compulsory fields (%s)", async language => {
    chatMock.mockResolvedValue({ content: JSON.stringify({ roles: [{ name: "守门人", type: "一次性配角", bio: "只负责开门" }] }) });
    const children = await makeSync(undefined, language).deriveSubAgents("bk", { name: "梦境组织", entityType: "Organization", plot_weight: 80 });
    expect(children[0]?.bio).toBe("只负责开门");
    expect(children[0]?.growth).toBeUndefined();
    expect(children[0]?.belongsTo).toBe("梦境组织");
    const prompt = String(chatMock.mock.calls[0]?.[2]?.[1]?.content);
    expect(prompt).not.toMatch(/必须返回全部字段|一律不生成|MUST be complete|missing fields are NOT generated/);
    expect(prompt).toMatch(language === "zh" ? /可留空或省略/ : /may be empty or omitted/);
  });
  it("loads later context documents even when the first exceeds 2400 characters", async () => {
    const prefix = "/tmp/__agent_sync_test__/books/bk/story/";
    checkpoints.set(prefix + "outline/story_frame.md", "框架".repeat(1500));
    checkpoints.set(prefix + "story_bible.md", "后续故事圣经独有事实");
    checkpoints.set(prefix + "synopsis.md", "最后简介独有事实");
    const sync = makeSync() as unknown as { bookContext(bookId: string): Promise<string> };
    const context = await sync.bookContext("bk");
    expect(context).toContain("后续故事圣经独有事实");
    expect(context).toContain("最后简介独有事实");
    expect(context).toContain("框架".repeat(1500));
  });
  it("still rejects missing identity and malformed JSON", async () => {
    expect(validateAgentCard({ persona: "unknown" }).ok).toBe(false);
    chatMock.mockResolvedValue({ content: "broken" });
    expect(await makeSync().generateCard("bk", { name: "X", entityType: "Person" })).toBeNull();
  });
});

/**
 * `name` 缺失不该废掉整张档案卡。
 *
 * 2026-09-21《诡律禁区》实测：目标 60 份档案只落库 8 份，日志里全是
 * 「缺失=[name] name: Required」——打回重做一次仍不带就放弃，用户看到满屏
 * 「档案未生成」。
 *
 * 而这 14 个字段里**只有 name 是必填**，其余都有默认值：也就是说一份内容
 * 完整的档案，唯一可能被拒的原因就是它没复述一遍我们已经知道的实体名。
 * 提示词自己还写着「未提及或不适用的字段留空或省略」，而名字就在问题里
 * （「为『涅槃团队』生成 1 张完整智能体卡」）——模型省掉它完全合理。
 *
 * 和 `plot_weight` 那次是同一个错，只挪了一个字段：拿一个我们自己就能填的
 * 字段，去废掉一整份已经生成好的内容。
 */
describe("档案卡的 name 由调用方兜底", () => {
  it("只有 name 是必填 —— 其余字段缺失都不该导致拒收", () => {
    const onlyName = validateAgentCard({ name: "涅槃团队" });
    expect(onlyName.ok).toBe(true);
    expect(onlyName.card?.tier).toBe("minor");
    expect(onlyName.card?.persona).toBe("");
  });

  it("缺 name 才会被拒 —— 这正是需要兜底的那一个", () => {
    const v = validateAgentCard({ persona: "冷静的指挥者", bio: "涅槃团队的核心" });
    expect(v.ok).toBe(false);
    expect(v.missing).toContain("name");
  });

  it("补上已知实体名之后，同一份内容就能通过", () => {
    // 生成侧做的就是这一步：name 缺了用 entity.name 填。
    const fromModel: Record<string, unknown> = { persona: "冷静的指挥者", bio: "涅槃团队的核心" };
    if (!String(fromModel.name ?? "").trim()) fromModel.name = "涅槃团队";
    const v = validateAgentCard(fromModel);
    expect(v.ok).toBe(true);
    expect(v.card?.name).toBe("涅槃团队");
    expect(v.card?.persona).toBe("冷静的指挥者");   // 内容没丢
  });

  it("模型自己给了 name 就用它的，不被兜底覆盖", () => {
    const fromModel: Record<string, unknown> = { name: "涅槃小队", persona: "x" };
    if (!String(fromModel.name ?? "").trim()) fromModel.name = "涅槃团队";
    expect(validateAgentCard(fromModel).card?.name).toBe("涅槃小队");
  });
});
