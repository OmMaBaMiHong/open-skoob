import { expect, it, vi } from "vitest";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { Type } from "@sinclair/typebox";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type Model, type Api, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runGeneralAgentSession, type GeneralRuntimeConfig } from "../agent/general/runtime.js";
import { generalWaitingStatus, generalUserActionFailure } from "../agent/interaction/execution-outcome.js";
import { buildGeneralPrompt } from "../agent/general/prompt.js";
import { decideToolPolicy } from "../agent/general/policy.js";
import { createGeneralQuestionTool, generalTextResult, type GeneralCapability } from "../agent/general/tools.js";
import { createGeneralSkillReadTools } from "../agent/general/skill-tools.js";
import { GeneralAgentError } from "../db/general-agent-store.js";

const model: Model<Api> = { id: "fixture-raw-model:free", name: "Fixture", api: "openai-completions", provider: "fixture",
  baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function fixtureModel(answer: (context: Context, turn: number) => AssistantMessage["content"]): { stream: StreamFn; requests: Context[] } {
  const requests: Context[] = [];
  return { requests, stream: (_model, context) => {
    const view: Context = { systemPrompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages),
      messages: context.messages.filter(message => message.role !== "system") };
    requests.push(view);
    const content = answer(view, requests.length);
    const message: AssistantMessage = { role: "assistant", content, model: model.id, api: model.api, provider: model.provider,
      usage, stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
    return stream;
  } };
}
function capability(name: string, execute = vi.fn(async () => generalTextResult({ fact: "暗号是雨桥七响" }))): GeneralCapability {
  return { available: true, effect: "read", tool: { name, label: name, description: "Read owned material",
    parameters: Type.Object({ attachmentId: Type.String() }, { additionalProperties: false }), execute } };
}
function config(streamFn: StreamFn, capabilities: GeneralCapability[] = []): GeneralRuntimeConfig {
  return { actorId: "owner", sessionId: "session", model, history: [], streamFn,
    input: { role: "user", content: "分析这份材料", timestamp: Date.now() }, authorizedEffects: async () => ["read", "private_write"],
    prepareTurn: async () => ({ systemPrompt: buildGeneralPrompt({ attachments: [], capabilities: capabilities.filter(c => c.available).map(c => c.tool), creationStrategy: "fast" }), capabilities }),
  };
}

it("answers normal conversation without launching a novel workflow or injecting a mandatory intent card", async () => {
  const fixture = fixtureModel(() => [{ type: "text", text: "你好，可以一起讨论。" }]);
  const result = await runGeneralAgentSession(config(fixture.stream));
  expect(result.responseText).toBe("你好，可以一起讨论。");
  expect(result.messages.map(m => m.role)).toEqual(["system", "user", "assistant"]);
  expect(fixture.requests[0]?.tools).toEqual([]);
  expect(fixture.requests[0]?.systemPrompt).toContain("普通问答可以直接回答");
});

it.each([false, true])("continues the same production run on an unfulfilled delivery (durable=%s)", async durable => {
  const storage = new MemoryStorage();
  const progress = vi.fn<() => Promise<string | undefined>>()
    .mockResolvedValueOnce("成片 0/2，第 1 集只有 4/13 镜").mockResolvedValue(undefined);
  const fixture = fixtureModel((_context, index) => [{ type: "text", text: index === 1 ? "下一轮继续" : "两集已导出" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream),
    ...(durable ? { durable: { runId: "same-run", openStorage: async () => storage } } : {}),
    prepareTurn: async () => ({ systemPrompt: "制作总导演", capabilities: [], pendingDelivery: progress }),
  });
  expect(fixture.requests).toHaveLength(2);
  expect(fixture.requests[1]?.systemPrompt).toContain("成片 0/2");
  expect(result.responseText).toBe("两集已导出");
  expect(result.messages.filter(message => message.role === "user")).toHaveLength(1);
});

it("separates template data from the methods that require skill activation", () => {
  const template = { assetId: "21", revision: 1, title: "导师模板", content: "行动必须有代价" };
  const prompt = buildGeneralPrompt({ attachments: [], capabilities: [], creationStrategy: "fast", skills: [template] });
  expect(prompt).toContain("行动必须有代价");
  expect(prompt).not.toContain("专家/技能版本索引");
  expect(prompt).not.toContain("load_skill(assetId, version)");
  const selected = buildGeneralPrompt({ attachments: [], capabilities: [], creationStrategy: "fast", skills: [template,
    { assetId: "17", revision: 2, title: "狗头军师", description: "感情线咨询", packageHash: "a".repeat(64), content: "不应预塞的技能正文" }] });
  expect(selected).toContain("load_skill(assetId, version)");
  expect(selected).not.toContain("不应预塞的技能正文");
  expect(selected).toContain("行动必须有代价");
});


it("permits delivery when the model does not need selected skill guidance", async () => {
  const fixture = fixtureModel(() => [{ type: "text", text: "这次问题可以直接回答。" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream), prepareTurn: async () => ({
    systemPrompt: "选定专家 #17 v2 只有索引，需要规则时 load_skill", capabilities: [],
  }) });
  expect(result.responseText).toBe("这次问题可以直接回答。");
  expect(result.errorMessage).toBeUndefined();
});

it("permits an authorized write without requiring selected skill activation", async () => {
  const execute = vi.fn(async () => generalTextResult({ ok: true }));
  const write = { ...capability("write_private", execute), effect: "private_write" as const };
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "write-1", name: "write_private", arguments: { attachmentId: "owned" } }]
    : [{ type: "text", text: "操作已完成。" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream), prepareTurn: async () => ({
    systemPrompt: "选定专家 #17 v2，需要规则时 load_skill", capabilities: [write],
  }) });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(result.messages).toContainEqual(expect.objectContaining({ toolName: "write_private", isError: false }));
  expect(result.errorMessage).toBeUndefined();
  expect(result.responseText).toBe("操作已完成。");
});

it("loads a selected expert through tools without preloading its instructions or bundled resources", async () => {
  const packageHash = "a".repeat(64);
  const store = { catalog: async () => [], loadInstructions: vi.fn(async () => ({ assetId: "17", version: 2, packageHash,
    manifest: { name: "狗头军师" }, instructions: "先定对白主意图，再给方案。", resources: [{ path: "references/private.md" }] })), readResource: vi.fn() };
  const tools = createGeneralSkillReadTools(store as never, "owner", { "17": 2 });
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "activate", name: "load_skill", arguments: { assetId: "17", version: 2 } }]
    : [{ type: "text", text: "按对白主意图给出方案。" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream), prepareTurn: async () => ({
    systemPrompt: "狗头军师 #17 v2：感情线咨询；使用前 load_skill", capabilities: tools,
  }) });
  expect(result.errorMessage).toBeUndefined();
  expect(JSON.stringify(fixture.requests[0])).not.toContain("先定对白主意图");
  expect(JSON.stringify(fixture.requests[1])).toContain("先定对白主意图");
  expect(JSON.stringify(fixture.requests)).not.toContain("只在需要时读取的长资料");
  expect(result.messages).toContainEqual(expect.objectContaining({ toolName: "load_skill", isError: false }));
});

it("runs a real tool round trip and pairs its result before answering", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel((context, turn) => turn === 1 ? [
    { type: "toolCall", id: "read-1", name: "read_attachment", arguments: { attachmentId: "a1" } },
  ] : [{ type: "text", text: JSON.stringify(context.messages.at(-1)?.content) }]);
  const result = await runGeneralAgentSession(config(fixture.stream, [read]));
  expect(read.tool.execute).toHaveBeenCalledOnce();
  expect(result.responseText).toContain("雨桥七响");
  expect(result.messages.filter(m => m.role !== "system").map(m => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  expect(result.messages.find(message => message.role === "toolResult")).toMatchObject({ role: "toolResult", toolCallId: "read-1", toolName: "read_attachment", isError: false });
});

it.each(['SKILL_NOT_FOUND', 'SKILL_VERSION_NOT_FOUND', 'SKILL_RESOURCE_NOT_FOUND'])("continues after a missing skill read with a notice (%s)", async code => {
  const unavailable = async () => { throw new GeneralAgentError(code, '技能暂不可用', 404); };
  const tools = createGeneralSkillReadTools({ catalog: async () => [], loadInstructions: unavailable, readResource: unavailable } as never, 'owner');
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: 'toolCall', id: 'missing-skill', name: 'load_skill', arguments: { assetId: '999', version: 1 } }]
    : [{ type: 'text', text: '这份技能暂不可用，先继续处理你的问题。' }]);
  const result = await runGeneralAgentSession(config(fixture.stream, tools));
  expect(result.errorMessage).toBeUndefined();
  expect(result.responseText).toContain('继续处理');
  expect(result.messages).toContainEqual(expect.objectContaining({ toolName: 'load_skill', isError: false }));
  expect(JSON.stringify(fixture.requests[1])).toContain('skipped');
});

it("does not advertise unavailable tools and validates schema before host execution", async () => {
  const read = capability("read_attachment");
  const unavailable = { ...capability("generate_image"), available: false };
  const fixture = fixtureModel((_context, turn) => turn === 1 ? [
    { type: "toolCall", id: "invalid", name: "read_attachment", arguments: { attachmentId: 123 } },
  ] : [{ type: "text", text: "参数需要修正" }]);
  const result = await runGeneralAgentSession(config(fixture.stream, [read, unavailable]));
  expect(fixture.requests[0]?.tools?.map(tool => tool.name)).toEqual(["read_attachment"]);
  expect(read.tool.execute).not.toHaveBeenCalled();
  expect(result.messages.find(message => message.role === "toolResult")).toMatchObject({ role: "toolResult", isError: true });
});

it("blocks cross-user resource access and unauthorized publication independently of Skill instructions", async () => {
  expect(decideToolPolicy({ actorId: "owner", toolName: "publish", resources: [], effect: "publish", authorizedEffects: ["read", "private_write"] }))
    .toEqual({ allowed: false, code: "NEEDS_AUTHORIZATION" });
  const read = { ...capability("read_attachment"), resources: async () => [{ id: "other-owner", accessible: false }] };
  const fixture = fixtureModel((_context, turn) => turn === 1 ? [{ type: "toolCall", id: "forbidden", name: "read_attachment", arguments: { attachmentId: "other-owner" } }]
    : [{ type: "text", text: "无法访问该材料" }]);
  await expect(runGeneralAgentSession(config(fixture.stream, [read]))).rejects.toThrow("FORBIDDEN_RESOURCE");
  expect(read.tool.execute).not.toHaveBeenCalled();
});

it("refreshes materials and removes revoked capabilities on the next model turn", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel((_context, turn) => turn === 1 ? [{ type: "toolCall", id: "read", name: "read_attachment", arguments: { attachmentId: "a1" } }]
    : [{ type: "text", text: "已应用新材料" }]);
  let prepared = 0;
  const result = await runGeneralAgentSession({ ...config(fixture.stream), prepareTurn: async () => {
    prepared++;
    return { systemPrompt: prepared === 1 ? "First material" : "Second material", capabilities: prepared === 1 ? [read] : [] };
  } });
  expect(result.errorMessage).toBeUndefined();
  expect(fixture.requests[1]?.systemPrompt).toBe("Second material");
  expect(fixture.requests[1]?.tools).toEqual([]);
});

it("persists a question before stopping and does not fabricate a final answer while waiting", async () => {
  const saved = vi.fn(async () => ({ questionId: "q1", revision: 1 }));
  const fixture = fixtureModel(() => [{ type: "toolCall", id: "question", name: "request_user_input", arguments: { question: "分析哪一份？", options: ["第一份", "第二份"] } }]);
  const result = await runGeneralAgentSession(config(fixture.stream, [createGeneralQuestionTool(saved)]));
  expect(saved).toHaveBeenCalledOnce();
  expect(fixture.requests).toHaveLength(1);
  expect(result.messages.at(-1)).toMatchObject({ role: "toolResult", details: { status: "waiting_user", questionId: "q1" } });
  expect(result.responseText).toBe("");
});

it("keeps previously loaded rules after unbinding without fetching them again", async () => {
  const packageHash = "a".repeat(64); let prepared = 0;
  const read = capability("load_skill", vi.fn(async () => generalTextResult({ assetId: "17", version: 1, packageHash, instructions: "旧技能秘密规则" })));
  const fixture = fixtureModel((_context, turn) => turn === 1 ? [{ type: "toolCall", id: "load-1", name: "load_skill", arguments: { attachmentId: "unused" } }]
    : [{ type: "text", text: "该技能已停用" }]);
  const downstream = vi.fn(async (messages: import("@earendil-works/pi-agent-core").AgentMessage[]) => {
    if (messages.some(message => message.role === "toolResult")) expect(JSON.stringify(messages)).toContain("旧技能秘密规则");
    return messages;
  });
  const result = await runGeneralAgentSession({ ...config(fixture.stream), transformContext: downstream,
    prepareTurn: async () => {
      const enabled = ++prepared === 1;
      return { systemPrompt: enabled ? "选定技能 #17" : "已解除技能绑定", capabilities: enabled ? [read] : [] };
    },
  });
  expect(fixture.requests).toHaveLength(2);
  expect(downstream).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(fixture.requests[1]?.messages)).toContain("旧技能秘密规则");
  expect(JSON.stringify(fixture.requests[1]?.messages)).not.toContain("SKILL_DISABLED");
  expect(JSON.stringify(result.messages)).toContain("旧技能秘密规则");
});

it("awaits public event persistence before returning and stops at a finite tool budget", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel((_context, turn) => [{ type: "toolCall", id: `read-${turn}`, name: "read_attachment", arguments: { attachmentId: "a1" } }]);
  const saved: string[] = [];
  const result = await runGeneralAgentSession({ ...config(fixture.stream, [read]), maxTurns: 3,
    onEvent: async event => { await Promise.resolve(); saved.push(event.type); },
  });
  expect(fixture.requests).toHaveLength(3);
  expect(result.errorMessage).toContain("执行上限");
  expect(saved.at(-1)).toBe("agent_end");
});

it.each([false, true])("lets the model recover beyond 40 repeated results without a host progress gate (domain=%s)", async domainBound => {
  const read = capability("read_attachment", vi.fn(async () => generalTextResult({ fact: "same evidence" })));
  const fixture = fixtureModel((_context, turn) => turn <= 45
    ? [{ type: "toolCall", id: `read-${turn}`, name: "read_attachment", arguments: { attachmentId: "same" } }]
    : [{ type: "text", text: "已根据工具结果完成整理" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream, [read]), completedTurns: 120,
    prepareTurn: async () => ({ systemPrompt: "由模型决定下一步", capabilities: [read], ...(domainBound ? { domain: {} } : {}) }),
  });
  expect(read.tool.execute).toHaveBeenCalledTimes(45);
  expect(fixture.requests).toHaveLength(46);
  expect(result.errorMessage).toBeUndefined();
  expect(result.responseText).toBe("已根据工具结果完成整理");
});

it("ends failed correction after three retries even when the model changes arguments", async () => {
  const read = capability("read_attachment", vi.fn(async () => { throw new Error("requested section missing; try another section"); }));
  const fixture = fixtureModel((_context, turn) => turn <= 41
    ? [{ type: "toolCall", id: `read-${turn}`, name: "read_attachment", arguments: { attachmentId: `section-${turn}` } }]
    : [{ type: "text", text: "资料不含所需章节，已整理现有证据" }]);
  await expect(runGeneralAgentSession(config(fixture.stream, [read]))).rejects.toThrow("requested section missing; try another section");
  expect(fixture.requests).toHaveLength(4);
  expect(read.tool.execute).toHaveBeenCalledTimes(4);
});

it("pauses the whole batch after asking a question and pairs skipped calls without executing them", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel(() => [
    { type: "toolCall", id: "ask", name: "request_user_input", arguments: { question: "哪份材料？" } },
    { type: "toolCall", id: "later", name: "read_attachment", arguments: { attachmentId: "a1" } },
  ]);
  const result = await runGeneralAgentSession(config(fixture.stream, [createGeneralQuestionTool(async () => ({ questionId: "q", revision: 1 })), read]));
  expect(read.tool.execute).not.toHaveBeenCalled();
  expect(fixture.requests).toHaveLength(1);
  expect(result.errorMessage).toBeUndefined();
  expect(result.messages.filter(message => message.role === "toolResult").map(message => message.toolCallId)).toEqual(["ask", "later"]);
});

it("marks a deterministic business failure as a model tool error", async () => {
  const failed = capability("read_attachment", vi.fn(async () => generalTextResult({ status: "failed", code: "REJECTED", message: "拒绝" })));
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "bad", name: "read_attachment", arguments: { attachmentId: "a1" } }]
    : [{ type: "text", text: "读取失败，已有资料保留。" }]);
  const result = await runGeneralAgentSession(config(fixture.stream, [failed]));
  expect(result.messages.find(message => message.role === "toolResult")).toMatchObject({ isError: true, details: { status: "failed" } });
});

it("reports an incomplete delivery for reasoning-only output without public text or artifacts", async () => {
  const fixture = fixtureModel(() => [{ type: "thinking", thinking: "private reasoning" }]);
  const result = await runGeneralAgentSession(config(fixture.stream));
  expect(result.responseText).toBe("");
  expect(result.errorMessage).toContain("未生成可交付");
  expect(result.errorMessage).not.toContain("private reasoning");
});

it("does not treat previous-turn artifacts as delivery for a new empty answer", async () => {
  const fixture = fixtureModel(() => []);
  const prior = { role: "toolResult", toolCallId: "old", toolName: "research_web", content: [], isError: false, timestamp: 0,
    details: { artifacts: [{ id: "old-report", revision: 1, kind: "report", title: "Old" }] } } as const;
  const result = await runGeneralAgentSession({ ...config(fixture.stream), history: [prior as never] });
  expect(result.errorMessage).toContain("未生成可交付");
});

it("accepts a new structured artifact delivery even when the final text is empty", async () => {
  const artifact = capability("read_attachment", vi.fn(async () => generalTextResult({ status: "succeeded", artifacts: [{ id: "report", revision: 1, kind: "report", title: "Report" }] })));
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "deliver", name: "read_attachment", arguments: { attachmentId: "a1" } }] : []);
  const result = await runGeneralAgentSession(config(fixture.stream, [artifact]));
  expect(result.errorMessage).toBeUndefined();
});

it("gives a corrective hint after repeated calls without changing the selected model", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel((_context, turn) => turn <= 5
    ? [{ type: "toolCall", id: `same-${turn}`, name: "read_attachment", arguments: { attachmentId: "a1" } }]
    : [{ type: "text", text: "已有证据已整理" }]);
  await runGeneralAgentSession({ ...config(fixture.stream, [read]), interactionEnabled: true });
  expect(fixture.requests[5]?.systemPrompt).toContain("重复调用");
  expect(read.tool.execute).toHaveBeenCalledTimes(5);
});

it.each([false, true])("preserves Pi read concurrency and ordered mixed batches (mixed=%s)", async mixed => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const shared = { ...capability("read_attachment", vi.fn(async (_id, args) => {
    started.push(args.attachmentId); await gate; return generalTextResult({ ok: true });
  })), concurrency: "shared" as const };
  const write = { ...capability("write_private", vi.fn(async () => { started.push("write"); return generalTextResult({ ok: true }); })), effect: "private_write" as const, concurrency: "shared" as const };
  const fixture = fixtureModel((_context, turn) => turn === 1 ? [
    { type: "toolCall", id: "r1", name: "read_attachment", arguments: { attachmentId: "a1" } },
    { type: "toolCall", id: "r2", name: "read_attachment", arguments: { attachmentId: "a2" } },
    ...(mixed ? [{ type: "toolCall" as const, id: "w", name: "write_private", arguments: { attachmentId: "a1" } }] : []),
  ] : !mixed && turn === 2 ? [{ type: "toolCall", id: "w", name: "write_private", arguments: { attachmentId: "a1" } }]
    : [{ type: "text", text: "完成" }]);
  const pending = runGeneralAgentSession({ ...config(fixture.stream, [shared, write]), interactionEnabled: true });
  try { await vi.waitFor(() => expect(started).toEqual(mixed ? ["a1"] : ["a1", "a2"])); }
  finally { release(); await pending; }
  expect(started).toEqual(["a1", "a2", "write"]);
});

it("does not admit tools after an exclusive question in the concurrent pilot", async () => {
  const read = { ...capability("read_attachment"), concurrency: "shared" as const };
  const fixture = fixtureModel(() => [
    { type: "toolCall", id: "ask", name: "request_user_input", arguments: { question: "确认哪份？" } },
    { type: "toolCall", id: "after", name: "read_attachment", arguments: { attachmentId: "a1" } },
  ]);
  await runGeneralAgentSession({ ...config(fixture.stream, [createGeneralQuestionTool(async () => ({ questionId: "q", revision: 1 })), read]), interactionEnabled: true });
  expect(read.tool.execute).not.toHaveBeenCalled();
  expect(fixture.requests).toHaveLength(1);
});


it("does not restore a waiting question after its answer was already checkpointed", () => {
  const waitingResult = { role: "toolResult" as const, toolCallId: "question", toolName: "ask_user_question",
    ...generalTextResult({ status: "waiting_user" }), isError: false, timestamp: 2 };
  expect(generalWaitingStatus([waitingResult])).toBe("waiting_user");
  expect(generalWaitingStatus([waitingResult, { role: "user", content: "我的回答", timestamp: 3 }])).toBeUndefined();
});

it.each([true, null])("only waits for the user after an explicitly paused partial tool receipt (paused=%s)", async paused => {
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "deconstruct", name: "tianwang_deconstruct_source", arguments: { attachmentId: "source" } }]
    : [{ type: "text", text: "普通部分结果可继续处理" }]);
  const tool = capability("tianwang_deconstruct_source", vi.fn(async () => generalTextResult({ status: "partial", paused, resumable: true })));
  const result = await runGeneralAgentSession({ ...config(fixture.stream, [tool]), interactionEnabled: true });
  expect(fixture.requests).toHaveLength(paused === true ? 1 : 2);
  expect(generalWaitingStatus(result.messages)).toBe(paused === true ? "waiting_user" : undefined);
});

it("projects only model context after permission transforms and reserves the actual output cap", async () => {
  const fixture = fixtureModel(() => [{ type: "text", text: "已回答" }]);
  const stream = vi.fn(fixture.stream);
  const projected = { role: "user" as const, content: "短摘要", timestamp: 1 };
  const project = vi.fn<NonNullable<GeneralRuntimeConfig["projectContext"]>>(async () => [projected]);
  const result = await runGeneralAgentSession({ ...config(stream), maxOutputTokens: 100, projectContext: project,
    prepareTurn: async () => ({ systemPrompt: "当前权限", capabilities: [],
      transformContext: async () => [{ role: "user", content: "权限过滤后", timestamp: 1 }] }),
  });
  expect(project.mock.calls[0]?.[0]).toEqual([{ role: "user", content: "权限过滤后", timestamp: 1 }]);
  expect(project.mock.calls[0]?.[1]).toMatchObject({ systemPrompt: "当前权限", reservedOutputTokens: 100 });
  expect(stream.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 100 });
  expect(fixture.requests[0]?.messages).toEqual([projected]);
  expect(result.messages.find(message => message.role === "user")).toMatchObject({ role: "user", content: "分析这份材料" });
});


it("keeps truncated text and reports incomplete delivery for an explicitly bounded internal operation", async () => {
  const partial: AssistantMessage = { role: "assistant", content: [{ type: "text", text: "报告还没有写完…" }],
    model: model.id, api: model.api, provider: model.provider, usage, stopReason: "length", timestamp: Date.now() };
  const stream = createAssistantMessageEventStream();
  queueMicrotask(() => { stream.push({ type: "done", reason: "length", message: partial }); stream.end(); });
  const result = await runGeneralAgentSession({ ...config(() => stream), maxTurns: 1 });
  expect(result.responseText).toBe("报告还没有写完…");
  expect(result.errorMessage).toContain("长度上限");
});


it.each([false, true])("stops the batch after an actionable failure without executing later tools (interaction=%s)", async interactionEnabled => {
  const receipt = generalTextResult({ status: "failed", requiresUserAction: true, message: "入库失败，原件已保留" });
  const failed = { ...capability("deconstruct", vi.fn(async () => receipt)), effect: "private_write" as const };
  const later = { ...capability("read_attachment"), concurrency: "shared" as const };
  const fixture = fixtureModel(() => [
    { type: "toolCall", id: "failed-ingest", name: "deconstruct", arguments: { attachmentId: "a1" } },
    { type: "toolCall", id: "later", name: "read_attachment", arguments: { attachmentId: "a1" } },
  ]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream, [failed, later]), interactionEnabled });
  expect(failed.tool.execute).toHaveBeenCalledOnce();
  expect(later.tool.execute).not.toHaveBeenCalled();
  expect(fixture.requests).toHaveLength(1);
  expect(result.messages.find(message => message.role === "toolResult" && message.toolCallId === "failed-ingest"))
    .toMatchObject({ isError: true, details: receipt.details });
  expect(result.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "later", isError: true });
  expect(result.errorMessage).toBe(receipt.details.message);
});


it("retains an actionable failure through skipped receipts until the user continues", () => {
  const failed = { role: "toolResult" as const, toolCallId: "failed", toolName: "deconstruct",
    ...generalTextResult({ status: "failed", requiresUserAction: true, message: "上传原件保留" }), isError: true, timestamp: 1 };
  const skipped = { role: "toolResult" as const, toolCallId: "skipped", toolName: "read_attachment",
    ...generalTextResult({ status: "failed", message: "TOOL_SKIPPED" }), isError: true, timestamp: 2 };
  expect(generalUserActionFailure([failed, skipped])).toEqual(failed.details);
  expect(generalUserActionFailure([failed, skipped, { role: "user", content: "修正后继续", timestamp: 3 }])).toBeUndefined();
});

it("runs business context, model conversion and event policies inside the durable general lifecycle", async () => {
  const fixture = fixtureModel(() => [{ type: "text", text: "原领域结果" }]);
  const converted: string[] = []; const events: string[] = [];
  const result = await runGeneralAgentSession({ ...config(fixture.stream),
    prepareTurn: async () => ({ systemPrompt: "原工作台", capabilities: [], domain: {
      transformContext: async messages => [...messages, { role: "user", content: "领域来源锚点", timestamp: Date.now() }],
      convertToLlm: messages => { converted.push("convert"); return messages as import("@earendil-works/pi-ai").Message[]; },
      onEvent: async event => { if (event.type === "message_end" && event.message.role === "assistant") event.message.content = [{ type: "text", text: "领域确认后的结果" }]; events.push(`domain:${event.type}`); },
    } }),
    onEvent: async event => { events.push(`durable:${event.type}`); },
  });
  expect(converted).toHaveLength(1);
  expect(JSON.stringify(fixture.requests[0]?.messages)).toContain("领域来源锚点");
  expect(result.responseText).toBe("领域确认后的结果");
  const lastDomain = events.indexOf("domain:agent_end"); expect(events[lastDomain + 1]).toBe("durable:agent_end");
});

it("retains a bound business turn budget without applying general-only validation", async () => {
  const read = capability("read_attachment");
  const fixture = fixtureModel((_context, turn) => turn === 1
    ? [{ type: "toolCall", id: "read", name: "read_attachment", arguments: { attachmentId: "a1" } }]
    : [{ type: "text", text: "旧业务正常交付" }]);
  const result = await runGeneralAgentSession({ ...config(fixture.stream), maxTurns: 1,
    prepareTurn: async () => ({ systemPrompt: "旧业务", capabilities: [read], domain: { maxTurns: 101 } }),
  });
  expect(fixture.requests).toHaveLength(2); expect(result.responseText).toBe("旧业务正常交付");
  await expect(runGeneralAgentSession({ ...config(fixture.stream), maxTurns: 101 })).resolves.toMatchObject({ responseText: "旧业务正常交付" });
  await expect(runGeneralAgentSession({ ...config(fixture.stream), maxTurns: 0 })).rejects.toThrow("Invalid general agent turn budget");
});

it("retains the domain completion rule after a successful terminal delivery", async () => {
  const fixture = fixtureModel(() => []);
  const result = await runGeneralAgentSession({ ...config(fixture.stream), prepareTurn: async () => ({
    systemPrompt: "原终结工具已交付", capabilities: [], domain: { complete: messages => ({ responseText: "", messages }) },
  }) });
  expect(result.errorMessage).toBeUndefined(); expect(fixture.requests).toHaveLength(1);
});

it("retains the original book parallel tool policy without adding Generic scheduling gates", async () => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const started: string[] = [];
  const tools = ["original-one", "original-two"].map(name => ({ ...capability(name, async () => { started.push(name); await barrier; return generalTextResult({ ok: true }); }), effect: "private_write" as const }));
  const fixture = fixtureModel((_context, turn) => turn === 1 ? tools.map((tool, index) => ({ type: "toolCall" as const, id: `book-${index}`, name: tool.tool.name, arguments: { attachmentId: "original" } })) : [{ type: "text", text: "原工具执行方式保留" }]);
  const running = runGeneralAgentSession({ ...config(fixture.stream), interactionEnabled: true,
    prepareTurn: async () => ({ systemPrompt: "Original book strategy", capabilities: tools, domain: { toolExecution: "parallel" } }) });
  try { await vi.waitFor(() => expect(started).toHaveLength(2)); }
  finally { release(); }
  expect((await running).responseText).toBe("原工具执行方式保留");
});
