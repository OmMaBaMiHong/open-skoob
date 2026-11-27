/**
 * 智能体生成：区分「调用失败」与「质量不达标」。
 *
 * 回归 2026-08-29：拆书发布步以前是
 * ```ts
 * const card = await agentCardFactory(...).catch(() => null);
 * if (card) agents.push(card);
 * ```
 * 一个 `.catch(() => null)` 把两种完全不同的失败抹成同一种结果——
 * 静悄悄的 `null`。于是「模型全挂」（重试就能好）与「这本书压根没抽出角色」
 * （重试一百次还是空）没人分得清，21 个角色 0 张卡照样发布成功。
 *
 * 分清它们不是洁癖：前者该重试，后者该停下来改提示词或换模型。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { AgentSync } from "../agents/agent-sync.js";

/**
 * 打桩到 provider 层而不是 AgentSync 内部：`chat()` 是私有方法，
 * 从外面替换它等于测一个自己造的对象。桩在这里，走的就是真实的
 * 「解析 → 校验 → 打回重做」全流程。
 */
const chatCompletion = vi.hoisted(() => vi.fn());
vi.mock("../llm/provider.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../llm/provider.js")>()),
  chatCompletion,
}));

/** 14 字段齐全的一张卡。 */
const COMPLETE = {
  roles: [{
    tier: "major", name: "吕阳", type: "protagonist",
    persona: "初圣宗外门弟子，谨慎、能忍",
    appearance: "青衫，眉眼沉静",
    bio: "带着百世书重生的魔门弟子，靠苟活积累资源。",
    goal: "在魔门活下去并证道",
    conflict: "宗门倾轧与百世书的代价",
    abilities: "百世书；金性功法",
    relationships: "与玉素真亦敌亦友；受制于补天峰主",
    growth: "从苟活到主动落子",
    plot_weight: 99, flow_tags: ["气运之子"],
  }],
};

function service(reply: () => Promise<string>): AgentSync {
  // LLMResponse.usage 是必填；桩不给的话 chat() 里折算 usage 会直接抛，
  // 成功路径就会被误判成 call-failed。
  chatCompletion.mockImplementation(async () => ({
    content: await reply(),
    usage: {
      promptTokens: 10, completionTokens: 20, totalTokens: 30,
      cost: { status: "not_billed", reason: "test_stub" },
    },
  }));
  return new AgentSync({
    projectRoot: "/tmp/agent-outcome",
    client: {} as never,
    model: "stub-model",
    language: "zh",
    onQuality: () => {},
  });
}

beforeEach(() => { chatCompletion.mockReset(); });

const ENTITY = { name: "吕阳", entityType: "Character", context: "主角" };

describe("成功", () => {
  it("14 字段齐全 → ok，带回卡", async () => {
    const svc = service(async () => JSON.stringify(COMPLETE));
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.card.name).toBe("吕阳");
  });

  it("generateCard 仍是旧签名（只关心拿没拿到卡的调用方不受影响）", async () => {
    const svc = service(async () => JSON.stringify(COMPLETE));
    expect((await svc.generateCard("bk", ENTITY))?.name).toBe("吕阳");
  });
});

describe("调用失败 —— 可重试", () => {
  it("模型抛错 → call-failed，且带上服务端原话", async () => {
    const svc = service(async () => { throw new Error("429 rate limit exceeded"); });
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out).toMatchObject({ ok: false, kind: "call-failed", name: "吕阳" });
    if (!out.ok) expect(out.reason).toContain("429 rate limit exceeded");
  });

  it("上下文超限也是调用失败 —— 不能被当成「这本书没有角色」", async () => {
    const svc = service(async () => { throw new Error("context window exceeded"); });
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out).toMatchObject({ ok: false, kind: "call-failed" });
  });

  it("第一次就挂 → 不再浪费第二次调用", async () => {
    const chat = vi.fn(async () => { throw new Error("connection reset"); });
    await service(chat as never).generateCardResult("bk", ENTITY);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe("质量不达标 —— 重试无益", () => {
  it("连续两次输出非 JSON → quality，并保留解析原因", async () => {
    const svc = service(async () => "这不是 JSON");
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out).toMatchObject({ ok: false, kind: "quality", name: "吕阳" });
    if (!out.ok) expect(out.reason).toMatch(/JSON/i);
  });

  it("稀疏但合法的档案直接保存，不为省略的字段发起重试", async () => {
    const sparse = { roles: [{ name: "吕阳", persona: "主角" }] };
    const svc = service(async () => JSON.stringify(sparse));
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.card).toMatchObject({ name: "吕阳", persona: "主角", appearance: "", goal: "" });
      expect(out.card).not.toHaveProperty("growth");
    }
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("首次 JSON 损坏、第二次修正 → 成功", async () => {
    let call = 0;
    const svc = service(async () => {
      call += 1;
      return call === 1
        ? "{ broken"
        : JSON.stringify(COMPLETE);
    });
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out.ok).toBe(true);
    expect(call).toBe(2);
  });

  it("输出不是合法 JSON → 也算质量问题，不算调用失败", async () => {
    const svc = service(async () => "这不是 JSON");
    const out = await svc.generateCardResult("bk", ENTITY);
    expect(out).toMatchObject({ ok: false, kind: "quality" });
  });

  it("两种失败必须可区分 —— 这正是当初全退化成 null 的那个坑", async () => {
    const callFailed = await service(async () => { throw new Error("500"); })
      .generateCardResult("bk", ENTITY);
    const badQuality = await service(async () => "not JSON")
      .generateCardResult("bk", ENTITY);
    expect(callFailed.ok).toBe(false);
    expect(badQuality.ok).toBe(false);
    if (!callFailed.ok && !badQuality.ok) {
      expect(callFailed.kind).not.toBe(badQuality.kind);
    }
  });
});
