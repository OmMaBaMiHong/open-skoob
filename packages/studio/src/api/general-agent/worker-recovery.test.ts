import { expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type Model } from "@earendil-works/pi-ai";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { PublicEventSchema, type AgentMessageInput, type PublicEventData } from "@skoob/core";
import type { GeneralAgentStore, GeneralRunLease } from "@skoob/core/db";
import { GeneralAgentWorker } from "./worker.js";

const model: Model<Api> = { id: "recovery-test", provider: "fixture", name: "Recovery test", api: "openai-completions",
  baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 16000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

function answer(text: string): StreamFn {
  return () => {
    const stream = createAssistantMessageEventStream();
    const message = { role: "assistant" as const, content: [{ type: "text" as const, text }], timestamp: Date.now(),
      model: model.id, provider: model.provider, api: model.api, stopReason: "stop" as const,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
    return stream;
  };
}

it("settles an already-completed checkpoint without calling the model again", async () => {
  const oldInput = { role: "user" as const, timestamp: 1, content: "First request", generalMessageId: "first-input", generalRunId: "first-run" };
  const completedAssistant = { role: "assistant" as const, content: [{ type: "text" as const, text: "Old settled response" }],
    timestamp: 2, model: model.id, provider: model.provider, api: model.api, stopReason: "stop" as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const lease = { id: oldInput.generalRunId, ownerId: "owner", sessionId: "session",
    checkpoint: { messages: [oldInput, completedAssistant] } } as unknown as GeneralRunLease;
  const input: AgentMessageInput = { messageId: oldInput.generalMessageId, sessionId: lease.sessionId,
    parts: [{ type: "text", text: oldInput.content }],
    model: { service: "fixture", model: model.id }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const finishRun = vi.fn();
  const store = {
    recoverExpiredRuns: vi.fn(), refreshWaitingResources: vi.fn(), listRunnableRuns: async () => [lease.id], claimRun: async () => lease,
    readRunInputs: async () => [{ input, state: "applied" }],
    previousCheckpoint: async () => ({ messages: [oldInput, completedAssistant] as AgentMessage[] }),
    mergeConversationHistory: async (_owner: string, _session: string, history: object) => history,
    finishRun, saveRunCheckpoint: vi.fn(),
  } as unknown as GeneralAgentStore;
  const nextAnswer = vi.fn(answer("Should not be called"));
  const worker = new GeneralAgentWorker(store, {
    prepare: async () => ({ systemPrompt: "Answer", capabilities: [] }),
    authorizedEffects: async () => ["read" as const], runAsOwner: async (_owner, work) => work(),
    resolve: async () => ({ model, projectRoot: "/unused", language: "en", pipeline: {} as never }), streamFn: nextAnswer,
  });
  await worker.tick();
  await worker.waitForIdle();
  expect(nextAnswer).not.toHaveBeenCalled();
  expect(finishRun).toHaveBeenCalledWith(lease, { status: "succeeded", summary: "已完成" });
});

it("projects a new run's assistant response into its own run without leaking prior responses", async () => {
  const oldInput = { role: "user" as const, timestamp: 1, content: "First request", generalMessageId: "first-input", generalRunId: "first-run" };
  const oldAssistant = { role: "assistant" as const, content: [{ type: "text" as const, text: "Old response" }],
    timestamp: 2, model: model.id, provider: model.provider, api: model.api, stopReason: "stop" as const,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const lease = { id: "next-run", ownerId: "owner", sessionId: "session", checkpoint: {} } as GeneralRunLease;
  const input: AgentMessageInput = { messageId: "next-input", sessionId: lease.sessionId,
    parts: [{ type: "text", text: "Next request" }],
    model: { service: "fixture", model: model.id }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const published: PublicEventData[] = [];
  const finishRun = vi.fn();
  const store = {
    recoverExpiredRuns: vi.fn(), refreshWaitingResources: vi.fn(), listRunnableRuns: async () => [lease.id], claimRun: async () => lease,
    readRunInputs: async () => [{ input, state: "pending" }],
    previousCheckpoint: async () => ({ messages: [oldInput, oldAssistant] as AgentMessage[] }),
    mergeConversationHistory: async (_owner: string, _session: string, history: object) => history,
    finishRun,
    saveRunCheckpoint: async (_lease: GeneralRunLease, _checkpoint: object, _applied: string[], events: PublicEventData[] = []) => {
      for (const event of events) {
        PublicEventSchema.parse({ ...event, runId: lease.id, sessionId: lease.sessionId, eventId: "fixture-event", seq: 1, createdAt: new Date().toISOString() });
        published.push(event);
      }
    },
  } as unknown as GeneralAgentStore;
  const nextAnswer = vi.fn(answer("Next response"));
  const worker = new GeneralAgentWorker(store, {
    prepare: async () => ({ systemPrompt: "Answer the current request", capabilities: [] }),
    authorizedEffects: async () => ["read" as const], runAsOwner: async (_owner, work) => work(),
    resolve: async () => ({ model, projectRoot: "/unused", language: "en", pipeline: {} as never }), streamFn: nextAnswer,
  });
  await worker.tick();
  await worker.waitForIdle();
  expect(nextAnswer).toHaveBeenCalledTimes(1);
  expect(finishRun).toHaveBeenCalledWith(lease, { status: "succeeded", summary: "已完成" });
  const responses = published.filter(event => event.type === "message" && event.payload.role === "assistant" && event.payload.final);
  expect(responses).toHaveLength(1);
  expect(responses[0]).toMatchObject({ payload: { messageId: expect.stringContaining(`${lease.id}:assistant:`), parts: [{ text: "Next response" }] } });
});

it("does not execute a previous run's pending write when a new user message starts a run", async () => {
  const lease = { id: "new-run", ownerId: "owner", sessionId: "session", checkpoint: {} } as GeneralRunLease;
  const input: AgentMessageInput = { messageId: "new-message", sessionId: lease.sessionId,
    parts: [{ type: "text", text: "Read the existing project first." }],
    model: { service: "fixture", model: model.id }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const oldAssistant = { role: "assistant", timestamp: 2, stopReason: "toolUse", provider: model.provider, model: model.id, api: model.api,
    content: [{ type: "toolCall", id: "old-call", name: "write_fixture", arguments: {} }] } as AgentMessage;
  const oldUser = { role: "user" as const, timestamp: 1, content: "First request", generalMessageId: "old-message", generalRunId: "old-run" };
  const execute = vi.fn();
  const prepareTool = vi.fn(async () => { throw new Error("Previous writes cannot enter the new run"); });
  const finishRun = vi.fn();
  const store = {
    recoverExpiredRuns: vi.fn(), refreshWaitingResources: vi.fn(), listRunnableRuns: async () => [lease.id], claimRun: async () => lease,
    readRunInputs: async () => [{ input, state: "pending" }],
    previousCheckpoint: async () => ({ messages: [oldUser, oldAssistant] }),
    mergeConversationHistory: async (_owner: string, _session: string, history: object) => history,
    finishRun, saveRunCheckpoint: vi.fn(), prepareTool,
  } as unknown as GeneralAgentStore;
  const worker = new GeneralAgentWorker(store, {
    prepare: async () => ({ systemPrompt: "Answer the current request", capabilities: [{
      available: true, effect: "private_write", tool: { name: "write_fixture", label: "Write", description: "Write",
        parameters: { type: "object", properties: {} }, execute },
    }] }),
    authorizedEffects: async () => ["private_write" as const], runAsOwner: async (_owner, work) => work(),
    resolve: async () => ({ model, projectRoot: "/unused", language: "en", pipeline: {} as never }),
    streamFn: answer("Reviewed the new request."),
  });
  await worker.tick();
  await worker.waitForIdle();
  expect(prepareTool).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
  expect(finishRun).toHaveBeenCalledWith(lease, { status: "succeeded", summary: "已完成" });
});
