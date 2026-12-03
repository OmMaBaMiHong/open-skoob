import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { CreationFoundationAgent, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";
import type { CreationFoundationRequest } from "../creation-loop/foundation-adapter.js";
import { chatCompletion, EmptyLLMResponseError, LLMConnectionError } from "../llm/provider.js";
import { abortableDelay } from "../utils/abortable-delay.js";

vi.mock("../utils/abortable-delay.js", () => ({ abortableDelay: vi.fn(async (_delay, signal) => signal?.throwIfAborted()) }));

vi.mock("../llm/provider.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../llm/provider.js")>(),
  chatCompletion: vi.fn(),
}));
vi.mock("../creation-loop/skill-assembly.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../creation-loop/skill-assembly.js")>(),
  getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "覆盖世界规则与冲突。" }),
}));

describe("Foundation revision recovery", () => {
  beforeEach(() => { vi.mocked(chatCompletion).mockReset(); vi.mocked(abortableDelay).mockClear(); });

  it.each(["worldview", "title_synopsis", "outline"])("streams %s thoughts separately from formal output", async stage => {
    const onThinkingText = vi.fn();
    const onStageText = vi.fn();
    const agent = new CreationFoundationAgent({ model: "model", client: {}, skills: {}, projectRoot: "/tmp",
      onThinkingText, onStageText } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    vi.mocked(chatCompletion).mockImplementationOnce(async (_client, _model, _messages, options) => {
      options?.onStreamProgress?.({ elapsedMs: 10, totalChars: 0, chineseChars: 0, status: "streaming", phase: "reasoning", reasoningDelta: "先确定故事冲突" });
      expect(onThinkingText).toHaveBeenCalledWith("先确定故事冲突", onStageText.mock.calls[0]?.[0].callId);
      expect(onStageText).toHaveBeenCalledTimes(1);
      const content = '{"goal":"完整故事"}';
      await options?.onTextDelta?.(content);
      return { content, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    });
    expect((await complete.complete(stage, { input: {}, signal: new AbortController().signal },
      "JSON", "故事", "zh", z.object({ goal: z.string() }))).output).toEqual({ goal: "完整故事" });
    expect(JSON.stringify(onStageText.mock.calls)).not.toContain("先确定故事冲突");
  });

  it.each(["worldview","summary"])("resumes %s formal draft with the existing continuation and keeps rework independent",async stage=>{
    const drafts=new Map<string,{text:string;structured:boolean;phase:string}>();
    const calls=new Map<string,string>();
    const agent=new CreationFoundationAgent({model:"model",client:{},skills:{},projectRoot:"/tmp",
      readGenerationDraft:async (_stage,key)=>drafts.get(key)??null,
      onStageText:async event=>{
        if(!event.dependencyKey) return;
        if(event.phase==="start") calls.set(event.callId!,"");
        if(event.phase==="delta") {
          const text=(calls.get(event.callId!)??"")+(event.text??"");calls.set(event.callId!,text);
          drafts.set(event.dependencyKey,{text,structured:true,phase:"delta"});
        }
      },
    } as CreationFoundationAgentContext);
    const complete=agent as unknown as {complete:(...args:unknown[])=>Promise<{output:unknown}>};
    const request={input:{creationGenerationRevision:"initial"},signal:new AbortController().signal};
    vi.mocked(chatCompletion).mockImplementationOnce(async (_client,_model,_messages,options)=>{
      await options?.onTextDelta?.('{"goal":"已付费半截');throw new Error("upstream interrupted");
    });
    await expect(complete.complete(stage,request,"JSON","故事","zh",z.object({goal:z.string()}))).rejects.toThrow("upstream interrupted");
    vi.mocked(chatCompletion).mockImplementationOnce(async (_client,_model,_messages,options)=>{
      await options?.onTextDelta?.('继续完善"}');return {content:'继续完善"}',usage:{promptTokens:1,completionTokens:1,totalTokens:2}};
    });
    expect((await complete.complete(stage,request,"JSON","故事","zh",z.object({goal:z.string()}))).output).toEqual({goal:"已付费半截继续完善"});
    expect(vi.mocked(chatCompletion).mock.calls[1]![2].at(-2)).toEqual({role:"assistant",content:'{"goal":"已付费半截'});
    expect(vi.mocked(chatCompletion).mock.calls[1]![3]?.responseFormat).toBeUndefined();
    vi.mocked(chatCompletion).mockResolvedValueOnce({content:'{"goal":"显式重做"}',usage:{promptTokens:1,completionTokens:1,totalTokens:2}});
    expect((await complete.complete(stage,{...request,input:{creationGenerationRevision:"rejected-event"}},"JSON","故事","zh",z.object({goal:z.string()}))).output).toEqual({goal:"显式重做"});
    expect(vi.mocked(chatCompletion).mock.calls[2]![2]).not.toContainEqual(expect.objectContaining({role:"assistant"}));
    expect([...drafts.values()].some(draft=>draft.text==='{"goal":"已付费半截继续完善"}')).toBe(true);
  });

  it("accepts a single-line outer JSON fence without a second generation", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ content: '```json {"goal":"完整故事"}```', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    expect((await complete.complete("summary", { input: {}, signal: new AbortController().signal }, "JSON", "故事", "zh", z.object({ goal: z.string() }))).output).toEqual({ goal: "完整故事" });
    expect(chatCompletion).toHaveBeenCalledOnce();
  });

  it("preserves fenced passages embedded in a complete JSON field", async () => {
    const goal = '故事开头\n```json\n{"letter":"信中原文"}\n```\n故事结尾';
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify({ goal }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    const result = await complete.complete("summary", { input: {}, signal: new AbortController().signal }, "JSON", "故事", "zh", z.object({ goal: z.string() }));
    expect(result.output).toEqual({ goal });
    expect(chatCompletion).toHaveBeenCalledOnce();
  });

  it("keeps every valid title candidate even when more than the input suggestion returns", async () => {
    const candidates = Array.from({ length: 5 }, (_, i) => ({ title: `候选${i + 1}`, reason: "故事依据", corePromise: "故事承诺" }));
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify({ candidates, selectedTitle: "候选1", synopsis: "完整简介" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const result = await agent.generateTitleSynopsis({ input: { bookId: "title-test", platform: "tomato", language: "zh", inspiration: "邮差入梦", genreId: "horror", style: "克制", templateIds: [], targetChapters: 500, chapterWordCount: 2000 }, signal: new AbortController().signal, worldview: { storyFrame: "恐怖邮差", bookRules: "梦境有代价" } } as never);
    expect(result.output.candidates).toEqual(candidates);
    expect(chatCompletion).toHaveBeenCalledOnce();
  });

  it("does not fill an absent structured output limit", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ content: '{"goal":"完整故事"}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    await complete.complete("summary", { input: {}, signal: new AbortController().signal }, "JSON", "故事", "zh", z.object({ goal: z.string() }));
    expect(vi.mocked(chatCompletion).mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  });

  it("creates a brief resource archive with definition and use instead of invented personality", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify({ roles: [{ name: "锚点术符纸", tier: "minor", type: "background", persona: "陈默制作的精神锚点", appearance: "贴在胸口的符纸", bio: "陈默交给苏醒的防护符纸。", goal: "进入梦魇时稳定精神", conflict: "只能使用三次", abilities: "暂时抑制异化", relationships: "制作者陈默，持有者苏醒", plot_weight: 20 }] }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const result = await agent.generateCharacters({ input: { bookId: "archive-test", platform: "tomato", language: "zh", inspiration: "邮差入梦", genreId: "horror", style: "克制", templateIds: [], targetChapters: 500, chapterWordCount: 2000 }, signal: new AbortController().signal, worldview: { storyFrame: "恐怖邮差", bookRules: "符纸只能使用三次" }, titleSynopsis: { title: "入梦", synopsis: "邮差入梦" }, outline: { volumeMap: "苏醒获得符纸", pendingHooks: "梦魇来源" }, characterNames: ["锚点术符纸"], characterContext: "苏醒进入梦魇", characterSkillMarkdown: "角色性格与成长", archiveEntity: { name: "锚点术符纸", type: "道具", description: "只能使用三次" } });
    expect(result.output.roles[0]).toMatchObject({ name: "锚点术符纸", tier: "minor", type: "background" });
    expect(result.output.roles[0].content).toContain("定义与特征");
    expect(vi.mocked(chatCompletion).mock.calls[0][2].some(m => m.content.includes("所有设定都必须有档案"))).toBe(true);
  });

  it("retries only the current structured batch and resets its partial preview", async () => {
    const events: unknown[] = [];
    const raw = new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) });
    vi.mocked(chatCompletion).mockRejectedValueOnce(new LLMConnectionError("连接中断", { cause: raw })).mockResolvedValueOnce({ content: '{"goal":"有效卷规划"}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "selected-model", client: {}, skills: {}, projectRoot: "/tmp", onStageText: e => events.push(e) } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    const result = await complete.complete("volume-B8", { input: {}, signal: new AbortController().signal }, "JSON", "第八卷", "zh", z.object({ goal: z.string() }), "第八卷", true);
    expect(result.output).toEqual({ goal: "有效卷规划" });
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(vi.mocked(chatCompletion).mock.calls.every(call => call[1] === "selected-model" && call[3]?.retry === false)).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ phase: "start", stage: "volume-B8", label: expect.stringContaining("2秒后重试 1/3") }));
  });

  it("bounds persistent batch transport errors and does not retry authentication failures", async () => {
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    const run = () => complete.complete("volume-B8", { input: {}, signal: new AbortController().signal }, "JSON", "第八卷", "zh", z.object({ goal: z.string() }), "第八卷", true);
    vi.mocked(chatCompletion).mockRejectedValue(new Error("fetch failed"));
    await expect(run()).rejects.toThrow("fetch failed");
    expect(chatCompletion).toHaveBeenCalledTimes(4);
    expect(vi.mocked(abortableDelay).mock.calls.map(call => call[0])).toEqual([2000, 4000, 8000]);
    vi.mocked(chatCompletion).mockReset().mockRejectedValue(new Error("401 Unauthorized"));
    vi.mocked(abortableDelay).mockClear();
    await expect(run()).rejects.toThrow("401");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(abortableDelay).not.toHaveBeenCalled();
  });

  it("does not retry an exhausted subscription reported inside a 429", async () => {
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    vi.mocked(chatCompletion).mockRejectedValue(new Error('模型服务返回 HTTP 429（USAGE_LIMIT_EXCEEDED）：{"code":"USAGE_LIMIT_EXCEEDED"}'));
    await expect(complete.complete("volume-B8", { input: {}, signal: new AbortController().signal }, "JSON", "第八卷", "zh", z.object({ goal: z.string() }), "第八卷", true)).rejects.toThrow("USAGE_LIMIT_EXCEEDED");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(abortableDelay).not.toHaveBeenCalled();
  });

  it("stops batch recovery immediately if cancelled during backoff", async () => {
    const controller = new AbortController();
    vi.mocked(abortableDelay).mockImplementationOnce(async () => { controller.abort(new Error("user stopped")); controller.signal.throwIfAborted(); });
    vi.mocked(chatCompletion).mockRejectedValue(new Error("fetch failed"));
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    await expect(complete.complete("volume-B8", { input: {}, signal: controller.signal }, "JSON", "第八卷", "zh", z.object({ goal: z.string() }), "第八卷", true)).rejects.toThrow("user stopped");
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it.each(["]}", "}}", " ] } \n"])("preserves a complete response with redundant closing delimiters %j without regenerating", async suffix => {
    const output = { big_cycles: [{ id: "B3", goal: '保留字符串里的 } ] 和转义引号 "，不截掉内容', small_cycles: [{ id: "B3-S1" }] }], entities: [{ name: "老邮差" }] };
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify(output) + suffix, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    const result = await complete.complete("volume-B3", { input: {}, signal: new AbortController().signal }, "JSON", "第三卷", "zh", z.object({ big_cycles: z.array(z.object({ id: z.string(), goal: z.string(), small_cycles: z.array(z.object({ id: z.string() })) })), entities: z.array(z.object({ name: z.string() })) }));
    expect(result.output).toEqual(output);
    expect(chatCompletion).toHaveBeenCalledTimes(1);
  });

  it.each(['{"storyFrame":"未写完', '{"storyFrame":"完整故事"}]}', '{"storyFrame":"完整故事","bookRules":}'])('does not invent missing data while repairing %s', async content => {
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }).mockRejectedValue(new Error("模型接口报错"));
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    await expect(complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }))).rejects.toThrow("模型接口报错");
  });

  it("does not publish copied example placeholders as a completed worldview", async () => {
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: '{"storyFrame":"...","bookRules":"..."}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "修表人寻找失踪的妹妹。", bookRules: ["齿轮必须由第三方见证并拍照存档。"], roles: [{ tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] }] }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    vi.spyOn(agent as unknown as { buildCommonContext: () => Promise<unknown> }, "buildCommonContext")
      .mockResolvedValue({ input: { language: "zh" }, text: "旧城修表人" });

    const result = await agent.generateWorldview({ input: {}, signal: new AbortController().signal });

    expect(result.output.storyFrame).toBe("修表人寻找失踪的妹妹。");
    expect(result.output.bookRules).toContain("第三方见证");
    expect(chatCompletion).toHaveBeenCalledTimes(2);
  });

  it("keeps author feedback and identifies missing fields when repairing a structured response", async () => {
    const feedback = "每枚齿轮必须先由具名第三方见证并拍照存档。";
    const output = { storyFrame: "旧城修表人寻找妹妹", bookRules: feedback };
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: JSON.stringify({ patch: feedback }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValueOnce({ content: JSON.stringify(output), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as {
      complete: (stage: string, request: CreationFoundationRequest, system: string, user: string, language: "zh", schema: z.ZodType) => Promise<{ output: unknown }>;
    };

    const result = await complete.complete("worldview", {
      input: {}, signal: new AbortController().signal, reviewFeedback: feedback,
    }, "返回 storyFrame 和 bookRules。", "故事：旧城修表人寻找妹妹。", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }));

    expect(result.output).toEqual(output);
    const calls = vi.mocked(chatCompletion).mock.calls;
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const prompt = call[2].filter((message) => message.role === "user").map((message) => message.content).join("\n");
      expect(prompt).toContain(feedback);
      expect(prompt).toContain("完整");
    }
    const repair = calls[1][2].at(-1)?.content;
    expect(repair).toContain("storyFrame");
    expect(repair).toContain("bookRules");
    expect(repair).toContain("schema validation");
    expect(calls[1][2].find(message => message.role === "assistant")?.content).toBe(JSON.stringify({ patch: feedback }));
  });

  it("summarizes repeated validation errors instead of returning a wall of JSON", async () => {
    const fields = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`field${i}`, z.string()]));
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content: "{}", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }).mockRejectedValueOnce(new Error("模型接口报错"));
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    const error = await complete.complete("outline", { input: {}, signal: new AbortController().signal }, "JSON", "大纲", "zh", z.object(fields)).catch(error => error as Error);
    expect((error as Error).message).toBe("模型接口报错");
    const repair=vi.mocked(chatCompletion).mock.calls[1]![2].at(-1)!.content as string;
    expect(repair).toContain("100");expect(repair.length).toBeLessThan(1500);
  });
  // 线上 gaotk 走 pi 通道:流式响应既没有 finish_reason,usage 也常整块缺失(按 0 计)。
  // 只认 usage/finishReason 的旧判据会把"被掐断"当成"JSON 写坏了",用同一个
  // maxTokens 原样重试 → 必然再截断 → 世界观步骤连挂(线上 5 次尝试全败)。
  it("treats an unterminated object as truncated when the gateway reports neither usage nor finish_reason", async () => {
    const truncated = '{"storyFrame":"临江市的规则怪谈,诡异不靠蛮力杀人,靠规则。","bookRules":"1. 诡异不能被杀死,只能被规则约束;\\n2. 规则必须可观察、可试探：';
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: truncated, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } })
      .mockResolvedValueOnce({ content: '规则可以被试探。"}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };

    const result = await complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }));

    expect(result.output).toMatchObject({ storyFrame: "临江市的规则怪谈,诡异不靠蛮力杀人,靠规则。" });
    const calls = vi.mocked(chatCompletion).mock.calls;
    expect(calls[1][3]?.maxTokens).toBe(calls[0][3]?.maxTokens);
    expect(calls[1][3]?.responseFormat).toBeUndefined();
    expect(calls[1][2].at(-1)?.content).toContain("从截断处继续");
  });

  // 线上 2026-09-23:经中转站的 deepseek-flash 开着思考,809 个输出 token 全是 reasoning,
  // 正文为空。空正文没有向用户吐过字,即使本阶段没开传输恢复也要重试,不能整步失败。
  it("retries an empty model response even on stages without transport recovery", async () => {
    const events: unknown[] = [];
    vi.mocked(chatCompletion)
      .mockRejectedValueOnce(new EmptyLLMResponseError("LLM returned empty response from stream (usage=330+809)"))
      .mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "旧城", bookRules: "规则" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp", onStageText: e => events.push(e) } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    const result = await complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }));
    expect(result.output).toEqual({ storyFrame: "旧城", bookRules: "规则" });
    expect(chatCompletion).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({ label: expect.stringContaining("模型返回空内容") }));
  });

  it("bounds empty-response retries on stages without transport recovery", async () => {
    vi.mocked(chatCompletion).mockRejectedValue(new EmptyLLMResponseError("LLM returned empty response from stream (usage=330+809)"));
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<unknown> };
    await expect(complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string() }))).rejects.toThrow("empty response");
    expect(chatCompletion).toHaveBeenCalledTimes(3);
  });

  // 本地留存:worldview maxTokens=8000,completionTokens=12447 其中 reasoning 7162。
  // 思考不占正文,一个逗号写错不该被当成截断、要求模型压缩篇幅。
  it("does not count reasoning tokens as truncation when repairing malformed JSON", async () => {
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: '{"storyFrame":"临江市。","bookRules":}', usage: { promptTokens: 1, completionTokens: 12_447, reasoningTokens: 7_162, totalTokens: 12_448 } })
      .mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "临江市。", bookRules: "规则。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };
    await complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }));
    const calls = vi.mocked(chatCompletion).mock.calls;
    expect(calls[1][3]?.maxTokens).toBe(calls[0][3]?.maxTokens);
    expect(calls[1][2].at(-1)?.content).toContain("修正上述结构问题");
  });

  it("keeps repairing a malformed but complete object without a generated output limit", async () => {
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: '{"storyFrame":"临江市的规则怪谈。","bookRules":}', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "临江市的规则怪谈。", bookRules: "诡异只能被规则约束。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    const complete = agent as unknown as { complete: (...args: unknown[]) => Promise<{ output: unknown }> };

    await complete.complete("worldview", { input: {}, signal: new AbortController().signal }, "JSON", "世界观", "zh", z.object({ storyFrame: z.string(), bookRules: z.string() }));

    const calls = vi.mocked(chatCompletion).mock.calls;
    expect(calls[1][3]?.maxTokens).toBe(calls[0][3]?.maxTokens);
    expect(calls[1][2].at(-1)?.content).toContain("修正上述结构问题");
  });
  it("keeps a valid worldview without automatically buying absent agent cards", async () => {
    vi.mocked(chatCompletion)
      .mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "旧城修表人寻找妹妹。", bookRules: "齿轮必须第三方见证。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValueOnce({ content: JSON.stringify({ roles: [{ tier: "major", name: "林簿", type: "protagonist", persona: "克制的记账人", appearance: "袖口磨白", bio: "寻找失去的姓名。", goal: "找回名字", conflict: "制度要求遗忘", abilities: "记忆术", relationships: "与稽查员互相试探", growth: "从守规到担责", plot_weight: 99, flow_tags: ["悬疑"] }] }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    vi.spyOn(agent as unknown as { buildCommonContext: () => Promise<unknown> }, "buildCommonContext")
      .mockResolvedValue({ input: { language: "zh" }, text: "旧城修表人" });

    const result = await agent.generateWorldview({ input: {}, signal: new AbortController().signal });

    expect(result.output.roles).toEqual([]);
    expect(result.output.storyFrame).toBe("旧城修表人寻找妹妹。");
    const calls = vi.mocked(chatCompletion).mock.calls;
    expect(calls).toHaveLength(1);
    expect(result.usage?.tokens).toBe(2);
  });

  it("retains a generated worldview when optional agent-card backfill cannot finish", async () => {
    vi.mocked(chatCompletion).mockResolvedValueOnce({ content: JSON.stringify({ storyFrame: "旧城修表人寻找妹妹。", bookRules: "齿轮必须第三方见证。" }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
      .mockResolvedValueOnce({ content: '{"roles":[]}',usage: { promptTokens: 1,completionTokens: 1,totalTokens: 2 } })
      .mockRejectedValue(new Error("模型接口报错"));
    const agent = new CreationFoundationAgent({ model: "test-model", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);
    vi.spyOn(agent as unknown as { buildCommonContext: () => Promise<unknown> }, "buildCommonContext")
      .mockResolvedValue({ input: { language: "zh" }, text: "旧城修表人" });

    const result = await agent.generateWorldview({ input: {}, signal: new AbortController().signal });
    expect(result.output).toMatchObject({ storyFrame: "旧城修表人寻找妹妹。", bookRules: "齿轮必须第三方见证。", roles: [] });
  });
});
