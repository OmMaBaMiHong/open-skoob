/**
 * 角色回话的四条真相：
 *   1. 逐个串行 —— 后说的人能看到前面那句（群聊的感觉全在这上面）；
 *   2. 每个角色只吃自己的画像 —— 别人的设定不能进他的提示词；
 *   3. 单个角色生成失败不拖垮整群；
 *   4. 模型自带的「名字：」前缀要去掉（前端已经有名字了）。
 */
import { describe, it, expect, vi } from "vitest";
import type { CastMember } from "./cast.js";

const chatCompletion = vi.hoisted(() => vi.fn());
const estimatePiContextTokens = vi.hoisted(() => vi.fn(({ systemPrompt, messages }: {
  systemPrompt: string; messages: ReadonlyArray<{ content: string }>;
}) => Math.ceil((systemPrompt.length + messages.reduce((total, message) => total + message.content.length, 0)) / 4)));
vi.mock("@skoob/core", () => ({ chatCompletion, estimatePiContextTokens }));

const { generateGroupReplies } = await import("./chat.js");

const member = (name: string, over: Partial<CastMember> = {}): CastMember => ({
  name, type: "", plotWeight: 50, persona: "", bio: "", appearance: "",
  goal: "", conflict: "", abilities: "", relationships: "", growth: "", flowTags: [], ...over,
});

/**
 * 路由永远同时给两个客户端：普通的 + 强开流的。
 * 只有 streamingClient 在时才会走流式——见 chat.ts 里 wantsStream。
 */
const deps = { client: {} as never, streamingClient: {} as never, model: "test-model" };

const req = (over: Partial<Parameters<typeof generateGroupReplies>[1]> = {}) => ({
  groupName: "全书大纲推演 · 加演",
  cast: [member("王平", { plotWeight: 90, persona: "沉默的老兵" }), member("方雨晴", { plotWeight: 80, persona: "心思缜密" })],
  history: [],
  content: "都冷静点",
  userMode: "participate",
  mentions: [],
  ...over,
});

describe("generateGroupReplies", () => {
  it("keeps a complete long reply without sending the former token allowance", async () => {
    const content = "这里是完整的角色台词。".repeat(500);
    chatCompletion.mockReset().mockResolvedValue({ content });
    const result = await generateGroupReplies(deps, req({ cast: [member("王平")], max: 1 }));
    expect(result.replies[0]?.content).toBe(content);
    expect(chatCompletion.mock.lastCall![3]).not.toHaveProperty("maxTokens");
  });
  it("同名参与者按 UID 选本人画像，回话携带 UID，原评分仍决定顺序", async () => {
    chatCompletion.mockReset().mockResolvedValue({ content: "我先核对证据。" });
    const result = await generateGroupReplies(deps, req({ cast: [member("同名", { uid: "role", persona: "角色专属画像", plotWeight: 90 }),
      member("同名", { uid: "avatar", persona: "用户专属画像", plotWeight: 80 })] }));
    expect(result.replies.map(reply => reply.uid)).toEqual(["role", "avatar"]);
    expect(JSON.stringify(chatCompletion.mock.calls[0]![2])).toContain("角色专属画像");
    expect(JSON.stringify(chatCompletion.mock.calls[0]![2])).not.toContain("用户专属画像");
    expect(JSON.stringify(chatCompletion.mock.calls[1]![2])).toContain("用户专属画像");
  });
  it("逐个串行：第二个人的上下文里有第一个人刚说的话", async () => {
    chatCompletion.mockReset();
    chatCompletion
      .mockResolvedValueOnce({ content: "我不动手。" })
      .mockResolvedValueOnce({ content: "他既然这么说，那就再等等。" });

    const res = await generateGroupReplies(deps, req());
    expect(res.replies.map((r) => r.name)).toEqual(["王平", "方雨晴"]);

    const secondUserPrompt = chatCompletion.mock.calls[1]![2][1].content as string;
    expect(secondUserPrompt).toContain("我不动手。");
  });

  it("每个角色只看到自己的画像，别人的设定不进他的提示词", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "嗯。" });

    await generateGroupReplies(deps, req({ max: 1 }));
    const system = chatCompletion.mock.calls[0]![2][0].content as string;
    expect(system).toContain("沉默的老兵");
    expect(system).not.toContain("心思缜密");
    // 但要知道谁在场，否则没法对话。
    expect(system).toContain("方雨晴");
  });

  it("单个角色生成失败，别人照说", async () => {
    chatCompletion.mockReset();
    chatCompletion
      .mockRejectedValueOnce(new Error("上游 502"))
      .mockResolvedValueOnce({ content: "那我说两句。" });

    const res = await generateGroupReplies(deps, req());
    expect(res.replies).toHaveLength(1);
    expect(res.replies[0]?.name).toBe("方雨晴");
  });

  it("去掉模型自带的「名字：」前缀", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "王平：我不动手。" });

    const res = await generateGroupReplies(deps, req({ max: 1 }));
    expect(res.replies[0]?.content).toBe("我不动手。");
  });

  it("空回复不入群（宁可没人说话，也不放一条空消息）", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "   " });

    const res = await generateGroupReplies(deps, req());
    expect(res.replies).toEqual([]);
    // 空回复要留下原因——否则私聊里就是「对面永远不吭声」，查无可查。
    expect(res.silenced.map((s) => s.reason)).toEqual(["模型返回了空内容", "模型返回了空内容"]);
  });

  it("每生成一条就回调一次（前端据此一条条渲染）", async () => {
    chatCompletion.mockReset();
    chatCompletion
      .mockResolvedValueOnce({ content: "一。" })
      .mockResolvedValueOnce({ content: "二。" });

    const seen: string[] = [];
    await generateGroupReplies(deps, req(), (r) => { seen.push(r.content); });
    expect(seen).toEqual(["一。", "二。"]);
  });

  it("guide 与 participate 给角色的指示不一样", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "好。" });

    await generateGroupReplies(deps, req({ userMode: "guide", max: 1 }));
    expect(chatCompletion.mock.calls[0]![2][1].content as string).toContain("明确指令");

    chatCompletion.mockClear();
    await generateGroupReplies(deps, req({ userMode: "participate", max: 1 }));
    expect(chatCompletion.mock.calls[0]![2][1].content as string).toContain("场外建议");
  });

  it("按选定模型预算回收旧群聊历史，但保留最新导演发言", async () => {
    chatCompletion.mockReset();
    estimatePiContextTokens.mockClear();
    chatCompletion.mockResolvedValue({ content: "我听见了。" });
    const history = [
      { senderName: "旧角色", kind: "agent" as const, content: `OLD_HISTORY_MARKER ${"背景材料 ".repeat(4000)}` },
      { senderName: "导演", kind: "user" as const, content: "CURRENT_SCENE_MARKER 暂时不要揭穿证人。" },
    ];
    const client = { _piModel: { contextWindow: 1500 } } as never;
    await generateGroupReplies({ ...deps, client }, req({ history, cast: [member("王平")] }));
    const prompt = chatCompletion.mock.calls[0]![2][1].content as string;
    expect(prompt).not.toContain("OLD_HISTORY_MARKER");
    expect(prompt).toContain("CURRENT_SCENE_MARKER");
    expect(estimatePiContextTokens).toHaveBeenCalled();
  });
});

/*
 * 逐字流。
 *
 * 值得单独测的只有一件事：模型自带的「名字：」前缀必须在**流出去之前**剪掉。
 * 等全文出完再 replace 的话，那几个字早就一个一个显示在屏幕上、然后突然
 * 消失了——看起来像 bug。
 */
describe("逐字流", () => {
  /** 把一段话按 chunk 吐给 onTextDelta，模拟真实的流式响应。 */
  const streamOut = (chunks: ReadonlyArray<string>) =>
    async (_c: unknown, _m: unknown, _msgs: unknown, options?: { onTextDelta?: (t: string) => void }) => {
      for (const chunk of chunks) options?.onTextDelta?.(chunk);
      return { content: chunks.join("") };
    };

  it("增量拼起来 = 最终落盘的那句", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockImplementation(streamOut(["我", "不", "动", "手", "。"]));

    const deltas: string[] = [];
    const res = await generateGroupReplies(
      deps,
      req({ cast: [member("王平")] }),
      { onDelta: (_n, t) => deltas.push(t) },
    );

    expect(deltas.join("")).toBe("我不动手。");
    expect(res.replies[0]!.content).toBe("我不动手。");
  });

  it("「名字：」前缀不会先流出去再消失", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockImplementation(streamOut(["王", "平", "：", "我", "不", "动", "手"]));

    const deltas: string[] = [];
    const res = await generateGroupReplies(
      deps,
      req({ cast: [member("王平")] }),
      { onDelta: (_n, t) => deltas.push(t) },
    );

    // 屏幕上出现过的字里，一个「王平：」都不该有。
    expect(deltas.join("")).toBe("我不动手");
    expect(res.replies[0]!.content).toBe("我不动手");
  });

  it("名字里带括号也不会把正则搞炸", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockImplementation(streamOut(["计划照常。"]));

    const deltas: string[] = [];
    const res = await generateGroupReplies(
      deps,
      req({ cast: [member("旧世界基因净化计划（原型）")] }),
      { onDelta: (_n, t) => deltas.push(t) },
    );

    expect(res.replies).toHaveLength(1);
    expect(deltas.join("")).toBe("计划照常。");
  });

  it("先报是谁要说，说完/说砸了都要收尾——临时气泡不能一直挂着", async () => {
    chatCompletion.mockReset();
    chatCompletion
      .mockImplementationOnce(streamOut(["我不动手。"]))
      .mockRejectedValueOnce(new Error("模型超时"));

    const started: string[] = [];
    const replied: string[] = [];
    const aborted: string[] = [];
    await generateGroupReplies(deps, req(), {
      onSpeakerStart: (n) => started.push(n),
      onReply: (r) => { replied.push(r.name); },
      onSpeakerAbort: (n) => aborted.push(n),
    });

    expect(started).toEqual(["王平", "方雨晴"]);
    expect(replied).toEqual(["王平"]);
    expect(aborted).toEqual(["方雨晴"]);
  });

  it("空回复也算说砸了，要撤气泡", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "   " });

    const aborted: string[] = [];
    const res = await generateGroupReplies(deps, req({ cast: [member("王平")] }), {
      onSpeakerAbort: (n) => aborted.push(n),
    });

    expect(res.replies).toEqual([]);
    expect(aborted).toEqual(["王平"]);
  });

  it("不传 onDelta 时不开流：老调用方拿到的还是整段", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "我不动手。" });

    const res = await generateGroupReplies(deps, req({ cast: [member("王平")] }));
    expect(chatCompletion.mock.calls[0]![3]).not.toHaveProperty("onTextDelta");
    expect(res.replies[0]!.content).toBe("我不动手。");
  });

  it("传函数当第三参（老写法）仍然是 onReply", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "我不动手。" });

    const seen: string[] = [];
    await generateGroupReplies(deps, req({ cast: [member("王平")] }), (r) => { seen.push(r.content); });
    expect(seen).toEqual(["我不动手。"]);
  });

  it("网关不支持流式：退回普通调用，回话照出", async () => {
    chatCompletion.mockReset();
    chatCompletion
      .mockRejectedValueOnce(new Error("stream not supported"))
      .mockResolvedValueOnce({ content: "我不动手。" });

    const deltas: string[] = [];
    const res = await generateGroupReplies(
      deps,
      req({ cast: [member("王平")] }),
      { onDelta: (_n, t) => deltas.push(t) },
    );

    expect(res.replies[0]!.content).toBe("我不动手。");
    expect(res.silenced).toEqual([]);
    // 退回的那次不带 onTextDelta——已经流出去半句再重来会让内容跳变。
    expect(chatCompletion.mock.calls[1]![3]).not.toHaveProperty("onTextDelta");
  });

  it("已经流出去字了就不回退：宁可这个人不说话，也不让内容跳变", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockImplementationOnce(
      async (_c: unknown, _m: unknown, _msgs: unknown, o?: { onTextDelta?: (t: string) => void }) => {
        o?.onTextDelta?.("我不动手，因为");
        throw new Error("连接断了");
      },
    );

    const deltas: string[] = [];
    const res = await generateGroupReplies(deps, req({ cast: [member("王平")] }), {
      onDelta: (_n, t) => deltas.push(t),
    });

    expect(res.replies).toEqual([]);
    expect(res.silenced[0]!.reason).toBe("连接断了");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it("没有 streamingClient 就不开流（调用方没给就是不想流）", async () => {
    chatCompletion.mockReset();
    chatCompletion.mockResolvedValue({ content: "我不动手。" });

    const deltas: string[] = [];
    await generateGroupReplies(
      { client: {} as never, model: "test-model" },
      req({ cast: [member("王平")] }),
      { onDelta: (_n, t) => deltas.push(t) },
    );
    expect(chatCompletion.mock.calls[0]![3]).not.toHaveProperty("onTextDelta");
    expect(deltas).toEqual([]);
  });
});


describe("theater cancellation", () => {
  it("passes the run signal and never falls back or starts another actor after stop", async () => {
    const abort = new AbortController();
    const ended = vi.fn();
    chatCompletion.mockReset().mockImplementationOnce(async (_client, _model, _messages, options) => {
      expect(options.signal).toBe(abort.signal);
      abort.abort(new Error("stopped"));
      throw abort.signal.reason;
    });
    await expect(generateGroupReplies({ ...deps, signal: abort.signal }, req(), { onDelta: () => {}, onSpeakerAbort: ended })).rejects.toThrow("stopped");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("keeps the completed actor receipt and stops before the next actor", async () => {
    const abort = new AbortController();
    const saved: string[] = [];
    chatCompletion.mockReset().mockResolvedValue({ content: "这一句已经完成。" });
    await expect(generateGroupReplies({ ...deps, signal: abort.signal }, req(), { onReply: reply => { saved.push(reply.content); abort.abort(new Error("stopped")); } })).rejects.toThrow("stopped");
    expect(saved).toEqual(["这一句已经完成。"]);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });
});
