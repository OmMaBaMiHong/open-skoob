import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, getCurrentTools, type Api, type AssistantMessage, type Context, type Model } from "@earendil-works/pi-ai";
import { GeneralAttachmentService, generalTextResult, type AgentMessageInput, type GeneralCapability, type WorkflowSnapshot } from "@skoob/core";
import { GeneralAgentStore, requirePool, type GeneralExternalTask } from "@skoob/core/db";
import { GeneralCreationTools, type GeneralCreationPorts } from "./creation-tools.js";
import { GeneralNovelWorkflowTools } from "./workflow-tools.js";
import { GeneralAgentWorker, type GeneralWorkerHost } from "./worker.js";
import type { StudioTianwangRuntime } from "../tianwang-runtime.js";

// Keep the worker, pi loop, scheduler, tool adapters and run/tool ledger real.
// Only the model and external workflow engines are fixtures.
const fixtures = vi.hoisted(() => ({
  sources: new Map<string, { ownerUserId: string }>(),
  states: new Map<string, { stage: string; paused: boolean }>(),
}));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readSourceRow: async (id: string) => fixtures.sources.get(id) ?? null,
  readDeconstructionState: async (id: string) => fixtures.states.get(id) ?? null,
  isDeconstructionExecuting: async () => false,
}));

let store: GeneralAgentStore;
const workers: GeneralAgentWorker[] = [];
beforeAll(() => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  store = new GeneralAgentStore(requirePool());
});
beforeEach(async () => {
  const pool = requirePool();
  expect((await pool.query("SELECT current_schema() AS schema")).rows[0]?.schema).toBe("skoob_test");
  await pool.query("TRUNCATE agent_public_event,agent_tool_call,agent_input,agent_run,agent_artifact,agent_workspace,agent_attachment_segment,agent_attachment");
  fixtures.sources.clear(); fixtures.states.clear();
});
afterEach(async () => { await Promise.all(workers.splice(0).map(worker => worker.stop())); });

const model: Model<Api> = { id: "workflow-fixture", name: "Fixture", provider: "fixture", api: "openai-completions",
  baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
function input(sessionId: string, text: string): AgentMessageInput {
  return { sessionId, messageId: randomUUID(), parts: [{ type: "text", text }],
    model: { service: model.provider, model: model.id }, creationStrategy: "fast",
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [] };
}
function call(id: string, name: string, args: Record<string, unknown>): AssistantMessage["content"][number] {
  return { type: "toolCall", id, name, arguments: args };
}
function host(enabled: boolean, prepare: GeneralWorkerHost["prepare"], answer: (context: Context) => AssistantMessage["content"]): GeneralWorkerHost {
  return {
    interactionEnabled: () => enabled,
    runAsOwner: async (_owner, action) => action(),
    resolve: async (_lease, request) => {
      expect(request.model).toEqual({ service: model.provider, model: model.id });
      return { projectRoot: tmpdir(), language: "zh", model, pipeline: {} as never };
    },
    prepare, authorizedEffects: async () => ["read", "private_write"],
    streamFn: (_model, context) => {
      const content = answer(context);
      const result: AssistantMessage = { role: "assistant", content, model: model.id, api: model.api, provider: model.provider,
        timestamp: Date.now(), stopReason: content.some(part => part.type === "toolCall") ? "toolUse" : "stop",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "done", reason: result.stopReason as "stop" | "toolUse", message: result }); stream.end(); });
      return stream;
    },
  };
}
async function tick(h: GeneralWorkerHost) {
  const worker = new GeneralAgentWorker(store, h, 1); workers.push(worker);
  await worker.tick(); await worker.waitForIdle(); await worker.stop();
}
function laterWrite(execute: GeneralCapability["tool"]["execute"]): GeneralCapability {
  return { available: true, effect: "private_write", tool: { name: "later_write", label: "后续写入", description: "Must wait for the prior workflow",
    parameters: { type: "object", properties: {}, additionalProperties: false } as GeneralCapability["tool"]["parameters"], execute } };
}

it.each([false, true].flatMap(enabled => ["fast", "simulate"].map(strategy => ({ enabled, strategy }))))(
  "preserves creation approval and external handoff (pilot=$enabled, strategy=$strategy)", async ({ enabled, strategy }) => {
    const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
    const request = { ...input(sessionId, "写一部悬疑小说"), creationStrategy: strategy as "fast" | "simulate",
      capabilityRefs: [{ kind: "prompt-template-once" as const, id: "confirmed-outline" }] };
    const { runId } = await store.submitMessage(owner, request);
    let workflow: WorkflowSnapshot | null = null;
    const start = vi.fn<GeneralCreationPorts["start"]>(async task => {
      const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === runId)!;
      expect(run.checkpoint.externalTasks).toEqual([expect.objectContaining({ externalId: task.workflowId, resourceId: task.bookId })]);
      workflow = { id: task.workflowId, status: "awaiting_review", currentStepId: "worldview",
        steps: [{ id: "worldview", status: "awaiting_review", output: { content: "待用户审阅的世界观" } }] } as unknown as WorkflowSnapshot;
    });
    const adapter = new GeneralCreationTools(store, { start, authorize: async () => undefined,
      status: async () => workflow, stop: async () => workflow });
    const forbidden = vi.fn(async () => generalTextResult({ overwritten: true }));
    let proposalId: string | undefined;
    let settled = false;
    const h = host(enabled, async (lease, request) => ({ systemPrompt: "Use the original creation tools", capabilities: [
      ...adapter.capabilities(lease, request).map(capability => ({ ...capability,
        // Force later_write to finish preflight first. Native scheduling must still
        // preserve the model's order and stop after the workflow handoff.
        preflight: async (args: unknown) => {
          await capability.preflight?.(args);
          await new Promise(resolve => setTimeout(resolve, 10));
        },
      })), laterWrite(forbidden),
    ] }), context => {
      expect(getCurrentTools(context.messages).map(tool => tool.name)).toEqual(expect.arrayContaining(["propose_novel_creation", "start_novel_creation"]));
      if (settled) {
        expect(JSON.stringify(context.messages)).toContain("待用户审阅的世界观");
        return [{ type: "text", text: "世界观已生成，请在工作台审阅。" }];
      }
      return [proposalId ? call("start", "start_novel_creation", { proposalId })
        : call("propose", "propose_novel_creation", { title: "雨桥", genre: "悬疑", instruction: "追查来信", targetChapters: 10 }),
      call(proposalId ? "after-start" : "after-proposal", "later_write", {})];
    });
    await tick(h);
    const proposed = await store.readSnapshot(owner, sessionId);
    expect(proposed.runs[0]?.status).toBe("waiting_user");
    expect(start).not.toHaveBeenCalled(); expect(forbidden).not.toHaveBeenCalled();
    const question = proposed.events.find(event => event.type === "question")!;
    proposalId = question.payload.action!.proposalId;
    await store.answerQuestion(owner, runId, question.payload.questionId, question.payload.revision,
      { ...request, messageId: randomUUID(), parts: [{ type: "text", text: "确认意图并开始创作" }] }, 0);
    await tick(h);
    const waiting = await store.readSnapshot(owner, sessionId);
    expect(waiting.runs[0]).toMatchObject({ status: "waiting_external", checkpoint: { interactionVersion: enabled ? 1 : 0 } });
    expect(start).toHaveBeenCalledOnce(); expect(forbidden).not.toHaveBeenCalled();
    expect(start.mock.calls[0]![0].intent).toMatchObject({ model: request.model, strategy, promptRefs: request.capabilityRefs });
    const task = (waiting.runs[0]!.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
    const observation = (await adapter.observe(waiting.runs[0]!, task))!;
    expect(observation.receipt?.details).toMatchObject({ status: "awaiting_review", currentStepId: "worldview",
      workbenchUrl: `/workbench/${task.resourceId}` });
    await store.reconcileExternalTask(owner, runId, waiting.runs[0]!.revision, task.stepKey, observation);
    settled = true;
    await tick({ ...h, interactionEnabled: () => !enabled });
    const done = await store.readSnapshot(owner, sessionId);
    expect(done.runs[0]).toMatchObject({ status: "succeeded", checkpoint: { interactionVersion: enabled ? 1 : 0 } });
    expect(start).toHaveBeenCalledOnce(); expect(forbidden).not.toHaveBeenCalled();
    expect(workflow).toMatchObject({ status: "awaiting_review" });
  },
);

const scopes = [{ kind: "additionalChapters", count: 10 }, { kind: "remaining" }, { kind: "retry" }];
it.each([false, true].flatMap(enabled => scopes.map(scope => ({ enabled, scope }))))(
  "preserves deconstruction continuation and reconciles after restart (pilot=$enabled, scope=$scope.kind)", async ({ enabled, scope }) => {
    const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
    const request = input(sessionId, "拆书");
    const first = await store.submitMessage(owner, request);
    const lease = (await store.claimRun(first.runId, "original", 60000))!;
    await store.consumeInputs(lease);
    const sourceId = `general-${randomUUID()}`;
    const trace = { source: { kind: "source", id: sourceId, revision: 1 }, scope: { kind: "chapters", chapterIds: ["chapter-2"] } };
    const promptRefs = [{ kind: "prompt-template-once", id: "original-analysis" }];
    const original = await store.prepareTool(lease, { stepKey: "original", tool: "tianwang_deconstruct_source", input: {}, sideEffect: true });
    await store.startTool(lease, original.id);
    await store.recordExternalTask(lease, { stepKey: "original", kind: "deconstruction", externalId: "original-workflow", resourceId: sourceId,
      metadata: { trace, promptRefs, model: request.model } });
    await store.finishTool(lease, original.id, { status: "succeeded", receipt: generalTextResult({ status: "waiting_external" }) });
    await store.pauseRun(lease, "waiting_external", "等待拆书");
    await store.requestCancel(owner, first.runId);
    const old = (await store.readSnapshot(owner, sessionId)).runs[0]!;
    await store.reconcileExternalTask(owner, first.runId, old.revision, "original", {
      state: "cancelled", summary: "已暂停", receipt: generalTextResult({ status: "cancelled" }),
    });
    fixtures.sources.set(sourceId, { ownerUserId: owner });
    fixtures.states.set(sourceId, { stage: "indexing", paused: true });
    const next = await store.submitMessage(owner, { ...input(sessionId, "继续拆书"), capabilityRefs: [{ kind: "prompt-template-once", id: "new-unrelated-reference" }] });
    const start = vi.fn();
    const resume = vi.fn(async () => {
      const run = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)!;
      expect(run.checkpoint.externalTasks).toEqual([expect.objectContaining({ resourceId: sourceId, metadata: expect.objectContaining({ trace, promptRefs, model: request.model }) })]);
      fixtures.states.set(sourceId, { stage: "indexing", paused: false }); return true;
    });
    const runtime = { resumeDeconstruction: resume, startSourceDeconstruction: start,
      readDeconstruction: async () => ({ summary: "原任务完成的拆书报告" }) } as unknown as StudioTianwangRuntime;
    const adapter = new GeneralNovelWorkflowTools(store, new GeneralAttachmentService(requirePool(), tmpdir()), runtime);
    const forbidden = vi.fn(async () => generalTextResult({ overwritten: true }));
    let settled = false;
    const h = host(enabled, async (lease, request) => ({ systemPrompt: "Continue the original deconstruction", capabilities: [
      ...adapter.capabilities(lease, request), laterWrite(forbidden),
    ] }), context => {
      expect(getCurrentTools(context.messages).map(tool => tool.name)).toContain("tianwang_resume_deconstruction");
      if (settled) {
        expect(JSON.stringify(context.messages)).toContain("原任务完成的拆书报告");
        return [{ type: "text", text: "本次拆书结果已就绪。" }];
      }
      return [call("resume", "tianwang_resume_deconstruction", { sourceId, scope }), call("after-resume", "later_write", {})];
    });
    await tick(h);
    const waiting = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)!;
    expect(waiting).toMatchObject({ status: "waiting_external", checkpoint: { interactionVersion: enabled ? 1 : 0 } });
    expect(resume).toHaveBeenCalledExactlyOnceWith(sourceId, { workflowId: "original-workflow", promptRefs,
      ...(scope.kind === "additionalChapters" ? { additionalChapters: 10 } : scope.kind === "remaining" ? { remaining: true } : {}) });
    expect(start).not.toHaveBeenCalled(); expect(forbidden).not.toHaveBeenCalled();
    const task = (waiting.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
    expect((await adapter.observe(waiting, task))?.state).toBe("running");
    await tick(h);
    expect(resume).toHaveBeenCalledOnce();
    fixtures.states.set(sourceId, { stage: "ready", paused: false });
    const observation = (await adapter.observe(waiting, task))!;
    await store.reconcileExternalTask(owner, next.runId, waiting.revision, task.stepKey, observation);
    settled = true;
    await tick({ ...h, interactionEnabled: () => !enabled });
    const done = (await store.readSnapshot(owner, sessionId)).runs.find(run => run.id === next.runId)!;
    expect(done).toMatchObject({ status: "succeeded", checkpoint: { interactionVersion: enabled ? 1 : 0 } });
    expect(resume).toHaveBeenCalledOnce(); expect(start).not.toHaveBeenCalled(); expect(forbidden).not.toHaveBeenCalled();
  },
);
