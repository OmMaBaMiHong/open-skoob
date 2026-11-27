import { expect, it, vi, beforeEach } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { Type } from "@sinclair/typebox";
import { prepareBookAgentTurn, createBookAgentTurnState, type AgentSessionConfig } from "../agent/agent-session.js";
import { runGeneralAgentSession } from "../agent/general/runtime.js";
import * as transcripts from "../interaction/session-transcript.js";

const transport = vi.hoisted(() => vi.fn());
vi.mock("@earendil-works/pi-ai/compat", async original => ({ ...await original<typeof import("@earendil-works/pi-ai/compat")>(), streamSimple: transport }));
vi.mock("../skills/external-loader.js", async original => ({ ...await original<typeof import("../skills/external-loader.js")>(), loadConfiguredCapabilitySkills: async () => ({ skills: [], diagnostics: [] }) }));
vi.mock("../interaction/session-transcript.js", async original => ({ ...await original<typeof import("../interaction/session-transcript.js")>(),
  appendTranscriptEvents: vi.fn(() => { throw new Error("domain policy must not write legacy history"); }),
  readTranscriptEvents: vi.fn(() => { throw new Error("domain policy must not read legacy history"); }),
}));
vi.mock("../agent/llm-stub.js", () => ({ isLlmStubEnabled: () => false }));

const model: Model<Api> = { id: "business-fixture", name: "Fixture", api: "openai-completions", provider: "fixture", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 8, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const config: AgentSessionConfig = { sessionId: "business-policy", bookId: null, sessionKind: "chat", projectRoot: "/unused", language: "zh", pipeline: {} as never, model, apiKey: "owned-model-key" };
function answer(text: string): AssistantMessage {
  return { role: "assistant", content: [{ type: "text", text }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: Date.now(), usage };
}
beforeEach(() => { vi.clearAllMocks(); transport.mockImplementation(() => {
  const stream = createAssistantMessageEventStream(); const message = answer("原会话模型答复");
  queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(); }); return stream;
}); });

it("prepares original business context and tools without starting a model or a second transcript", async () => {
  const seen: string[][] = [];
  const profile = await prepareBookAgentTurn({ ...config, bookId: "novel-one", sessionKind: "book", requestId: "original-request",
    extraTools: [{ name: "novel_pipeline_status", label: "流程状态", description: "读取原流程", parameters: Type.Object({}), execute: vi.fn() }],
    prepareExtraTools: (tools, request) => { expect(request.requestId).toBe("original-request"); seen.push(tools.map(tool => tool.name)); return []; },
  });
  expect(profile.tools.map(tool => tool.name)).toEqual(seen[0]);
  expect(profile.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["read", "rename_entity", "patch_chapter_text", "load_skill_body", "novel_pipeline_status"]));
  expect(profile.systemPrompt).toContain("novel-one"); expect(transport).not.toHaveBeenCalled();
  expect(transcripts.readTranscriptEvents).not.toHaveBeenCalled(); expect(transcripts.appendTranscriptEvents).not.toHaveBeenCalled();
});

it("runs the book policy within General history, model, usage, event and settlement ownership", async () => {
  const state = createBookAgentTurnState();
  const profile = await prepareBookAgentTurn({ ...config, capabilityContext: "来自已选择母本的原上下文" }, { state });
  const receipts: string[] = []; const forbiddenGeneralStream = vi.fn();
  const result = await runGeneralAgentSession({ actorId: "owner", sessionId: config.sessionId, model, apiKey: config.apiKey,
    history: [{ role: "user", content: "上一轮已确认事实", timestamp: 1 }], input: { role: "user", content: "继续原任务", timestamp: 2 },
    streamFn: forbiddenGeneralStream, prepareTurn: async () => ({ systemPrompt: profile.systemPrompt, capabilities: [], domain: profile }),
    authorizedEffects: async () => [], onEvent: async event => { receipts.push(event.type); },
  });
  expect(transport).toHaveBeenCalledOnce(); expect(forbiddenGeneralStream).not.toHaveBeenCalled();
  expect(transport.mock.calls[0][0]).toBe(model); expect(transport.mock.calls[0][2]).toMatchObject({ apiKey: "owned-model-key" });
  expect(JSON.stringify(transport.mock.calls[0][1].messages)).toContain("来自已选择母本的原上下文");
  expect(result.messages.filter(message => message.role !== "system").map(message => message.role)).toEqual(["user", "user", "assistant"]);
  expect(result.messages.at(-1)).toMatchObject({ usage }); expect(result.responseText).toBe("原会话模型答复");
  expect(receipts.at(-1)).toBe("agent_end"); expect(transcripts.appendTranscriptEvents).not.toHaveBeenCalled();
});

it("carries an explicit workbench choice to the existing proposal tool before confirmation", async () => {
  const draftConfig = { ...config, sessionKind: "book-create" as const,
    actionPayload: { intentOption: "帮我拟一版方案", intentInheritScope: "style-only" as const } };
  const profile = await prepareBookAgentTurn(draftConfig);
  expect(profile.systemPrompt).toContain("调用 propose_action（action=create_book）");
  expect(profile.systemPrompt).toContain("章数较少仍按本次意图卡交付");
  expect(profile.systemPrompt).toContain('"inheritScope":"style-only"');
  expect(profile.tools.map(tool => tool.name)).toContain("propose_action");

  const confirmed = await prepareBookAgentTurn({ ...draftConfig, actionSource: "button", requestedIntent: "create_book" });
  expect(confirmed.systemPrompt).not.toContain("帮我拟一版方案");
});

it("preserves chat drafts and original terminal-tool completion policy", async () => {
  const profile = await prepareBookAgentTurn({ ...config, sessionKind: "book", bookId: "novel-one" });
  const unsafe = answer("# 第2章\n\n我把账页摊在桌上，冷库的灯一盏盏暗下去。".repeat(80));
  await profile.onEvent?.({ type: "message_end", message: unsafe }, new AbortController().signal);
  expect(JSON.stringify(unsafe.content)).toContain("冷库的灯");
  expect(JSON.stringify(unsafe.content)).toContain("尚未保存到作品章节");
  expect(profile.maxTurns).toBeUndefined();
  expect(profile.complete?.([unsafe], 160).errorMessage).toBeUndefined();
  const terminal = { role: "toolResult", toolCallId: "proposal", toolName: "propose_action", content: [{ type: "text", text: "原意图已提交" }], details: {}, isError: false, timestamp: Date.now() } as const;
  await profile.convertToLlm?.([terminal as never]);
  const local = await profile.streamFn(model, { messages: [] }, {}).result();
  expect(local.stopReason).toBe("stop"); expect(transport).not.toHaveBeenCalled();
  expect(profile.complete?.([terminal as never, local], 2).errorMessage).toBeUndefined();
});
