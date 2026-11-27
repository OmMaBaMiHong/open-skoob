import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type Model } from "@earendil-works/pi-ai";
import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { PublicEventSchema, runGeneralAgentSession, type AgentMessageInput, type DurableRuntimeOptions, type PublicEventData } from "@skoob/core";
import type { GeneralAgentStore, GeneralRunLease } from "@skoob/core/db";
import { GeneralAgentWorker } from "./worker.js";

type Storage = Awaited<ReturnType<DurableRuntimeOptions["openStorage"]>>;
type StorageWrites = Parameters<Storage["commit"]>[0];
type Context = Parameters<Storage["commit"]>[1];
type Seq = Awaited<ReturnType<Storage["commit"]>>;
const coreRequire = createRequire(new URL("../../../../core/package.json", import.meta.url));
const { MemoryStorage }: { MemoryStorage: new () => Storage & { prepareCommit(writes: StorageWrites, sequence: Seq): { apply(): Seq } } }
  = await import(coreRequire.resolve("@earendil-works/pi-durable"));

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

class RecordedStorage extends MemoryStorage {
  readonly commits: { writes: StorageWrites; sequence: Seq }[] = [];

  override async commit(writes: StorageWrites, context: Context): Promise<Seq> {
    const sequence = await super.commit(writes, context);
    this.commits.push({ writes: structuredClone([...writes]), sequence });
    return sequence;
  }
}

it.each([false, true])("projects a native assistant into its own run only (recovering the same run: %s)", async sameRun => {
  const oldInput = { role: "user" as const, timestamp: 1, content: "First request", generalMessageId: "first-input", generalRunId: "first-run" };
  const lease = { id: sameRun ? oldInput.generalRunId : "next-run", ownerId: "owner", sessionId: "session",
    checkpoint: { piDurableVersion: 1 } } as GeneralRunLease;
  const oldStorage = new RecordedStorage();
  const prepare = async () => ({ systemPrompt: "Answer the current request", capabilities: [] });
  const authorizedEffects = async () => ["read" as const];
  await runGeneralAgentSession({ model, actorId: lease.ownerId, sessionId: lease.sessionId, history: [], input: oldInput,
    prepareTurn: prepare, authorizedEffects, streamFn: answer("Old unprojected response"),
    durable: { runId: oldInput.generalRunId, openStorage: async () => oldStorage } });
  const resumed = new MemoryStorage();
  for (const commit of oldStorage.commits) resumed.prepareCommit(commit.writes, commit.sequence).apply();

  const input: AgentMessageInput = { messageId: oldInput.generalMessageId, sessionId: lease.sessionId,
    parts: [{ type: "text", text: sameRun ? oldInput.content : "Next request" }],
    model: { service: "fixture", model: model.id }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const published: PublicEventData[] = [];
  const finishRun = vi.fn();
  const store = {
    recoverExpiredRuns: vi.fn(), refreshWaitingResources: vi.fn(), listRunnableRuns: async () => [lease.id], claimRun: async () => lease,
    readRunInputs: async () => [{ input, state: sameRun ? "applied" : "pending" }],
    previousCheckpoint: async () => ({ messages: [oldInput] as AgentMessage[] }),
    mergeConversationHistory: async (_owner: string, _session: string, history: object) => history,
    openDurableRuntime: async () => resumed, finishRun,
    saveRunCheckpoint: async (_lease: GeneralRunLease, _checkpoint: object, _applied: string[], events: PublicEventData[] = []) => {
      for (const event of events) {
        PublicEventSchema.parse({ ...event, runId: lease.id, sessionId: lease.sessionId, eventId: "fixture-event", seq: 1, createdAt: new Date().toISOString() });
        published.push(event);
      }
    },
  } as unknown as GeneralAgentStore;
  const nextAnswer = vi.fn(answer("Next response"));
  const worker = new GeneralAgentWorker(store, { prepare, authorizedEffects, runAsOwner: async (_owner, work) => work(),
    resolve: async () => ({ model, projectRoot: "/unused", language: "en", pipeline: {} as never }), streamFn: nextAnswer });
  await worker.tick();
  await worker.waitForIdle();
  expect(nextAnswer).toHaveBeenCalledTimes(sameRun ? 0 : 1);
  expect(finishRun).toHaveBeenCalledWith(lease, { status: "succeeded", summary: "已完成" });
  const responses = published.filter(event => event.type === "message" && event.payload.role === "assistant" && event.payload.final);
  expect(responses).toHaveLength(1);
  expect(responses[0]).toMatchObject({ payload: { messageId: expect.stringContaining(`${lease.id}:assistant:`),
    parts: [{ text: sameRun ? "Old unprojected response" : "Next response" }] } });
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
  const storage = new MemoryStorage();
  const store = {
    recoverExpiredRuns: vi.fn(), refreshWaitingResources: vi.fn(), listRunnableRuns: async () => [lease.id], claimRun: async () => lease,
    readRunInputs: async () => [{ input, state: "pending" }],
    previousCheckpoint: async () => ({ messages: [oldUser, oldAssistant] }),
    mergeConversationHistory: async (_owner: string, _session: string, history: object) => history,
    openDurableRuntime: async () => storage, finishRun, saveRunCheckpoint: vi.fn(), prepareTool,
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
