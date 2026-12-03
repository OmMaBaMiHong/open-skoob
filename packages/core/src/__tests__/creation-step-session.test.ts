import { afterAll, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runCreationStepSession, type CreationStepSessionOptions } from "../creation-loop/step-session.js";
import { PostgresRuntimeStateStore } from "../agent/runtime/state-store.js";
import type { WorkflowSnapshot } from "../workflow/contracts.js";
import { outlineGenerationKey } from "../creation-loop/outline-generation-key.js";

const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
afterAll(() => pool.end());
const model: Model<Api> = { id: "fixture", provider: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (name: string, args: Record<string, unknown> = {}): Pick<AssistantMessage, "content" | "stopReason"> => ({ stopReason: "toolUse", content: [{ type: "toolCall", id: randomUUID(), name, arguments: args }] });
function fixture(answers: Array<Pick<AssistantMessage, "content" | "stopReason">>) {
  const requests: Parameters<StreamFn>[1][] = [];
  const stream: StreamFn = (_model, transcript) => {
    requests.push(structuredClone(transcript));
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
      timestamp: Date.now(), usage, ...(answers.shift() ?? { content: [], stopReason: "error", errorMessage: "fixture exhausted" }) };
    const result = createAssistantMessageEventStream();
    queueMicrotask(() => { result.push({ type: "start", partial: message });
      if (message.stopReason === "error") result.push({ type: "error", reason: "error", error: message });
      else result.push({ type: "done", reason: message.stopReason as "stop" | "toolUse" | "length", message });
      result.end(message); });
    return result;
  };
  return { requests, stream };
}
function setup(stream: StreamFn): CreationStepSessionOptions {
  const scope = `creation-step-test:${randomUUID()}`;
  return { context: { client: { _piModel: model, defaults: { maxTokens: 4000 } } as never, model: model.id, projectRoot: "/tmp" },
    generation: "initial", interactive: true, stream, openStateStore: () => new PostgresRuntimeStateStore(pool),
    execution: { input: { bookId: "step-test", inspiration: "雨港悬疑" }, confirmedOutputs: { intent: { title: "雨港" } }, reviewFeedback: "保留既有主角",
      context: { workflowId: scope, stepId: "outline", attempt: 1, signal: new AbortController().signal,
        artifacts: { write: vi.fn(), verify: vi.fn().mockResolvedValue(true) }, recordUsage: vi.fn(), assertActive: vi.fn() } },
    handler: vi.fn().mockResolvedValue({ artifacts: [], output: { volumeMap: "已保存大纲" }, usage: { tokens: 10, costUsd: 0 } }),
    readPlan: vi.fn().mockResolvedValue({ workflowId: scope, status: "running", currentStepId: "outline", steps: [{ id: "worldview", status: "confirmed" }, { id: "outline", status: "running" }] } as WorkflowSnapshot),
  };
}
it("recovers ordinary tool errors with changed guidance and preserves author feedback and checkpoint identity", async () => {
  const f = fixture([call("read_creation_plan"), call("read_creation_material", { stepId: "missing" }),
    ...Array.from({ length: 2 }, (_, i) => call("execute_creation_step", { guidance: `纠错${i}` })),
    call("execute_creation_step", { guidance: "补齐缺项" })]);
  const options = setup(f.stream);
  let attempts = 0;
  options.handler = vi.fn(async execution => {
    expect(execution.reviewFeedback).toBe("保留既有主角");
    expect(outlineGenerationKey({ input: execution.input, reviewFeedback: execution.reviewFeedback, signal: execution.context.signal, worldview: {} as never, titleSynopsis: {} as never }))
      .toBe(outlineGenerationKey({ input: options.execution.input, reviewFeedback: options.execution.reviewFeedback, signal: execution.context.signal, worldview: {} as never, titleSynopsis: {} as never }));
    if (++attempts <= 2) throw new Error("该批次缺少人物名字；之前的总纲已保存。");
    expect(execution.input.executionGuidance).toBe("补齐缺项");
    return { artifacts: [], output: { volumeMap: "已恢复大纲" }, usage: { tokens: 10, costUsd: 0 } };
  });
  expect((await runCreationStepSession(options)).output.volumeMap).toBe("已恢复大纲");
  expect(attempts).toBe(3);
  expect(JSON.stringify(f.requests)).toContain("之前的总纲已保存");
  expect(options.readPlan).toHaveBeenCalledOnce();
  expect(options.execution.context.recordUsage).toHaveBeenCalledTimes(5);
});
it("pages an explicitly opened historical material from one read and lists only its id", async () => {
  const id = "chapter_plan-10";
  const f = fixture([call("read_creation_material"), call("read_creation_material", { stepId: id, length: 8 }),
    call("read_creation_material", { stepId: id, offset: 8 }), call("execute_creation_step")]);
  const options = setup(f.stream);
  const read = vi.fn().mockResolvedValue({ chapters: [{ title: "作者确认的新章纲" }] });
  const list = vi.fn().mockResolvedValue([id]);
  await runCreationStepSession({ ...options, execution: { ...options.execution, readConfirmedMaterial: read, listConfirmedMaterials: list } });
  expect(read.mock.calls).toEqual([[id]]);
  expect(list).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.requests)).toContain("作者确认的新章纲");
});
it("restores a saved business receipt without another model or handler call", async () => {
  const f = fixture([call("execute_creation_step")]); const options = setup(f.stream);
  const result = await runCreationStepSession(options);
  const resumed = fixture([]);
  expect(await runCreationStepSession({ ...options, stream: resumed.stream, execution: { ...options.execution, context: { ...options.execution.context, attempt: 2 } } })).toEqual(result);
  expect(resumed.requests).toHaveLength(0);
  expect(options.handler).toHaveBeenCalledOnce();
});
it("uses an old paid native receipt in the default direct path without dispatching a model", async () => {
  const first = fixture([call("execute_creation_step")]);
  const options = setup(first.stream);
  const saved = await runCreationStepSession(options);
  const resumed = fixture([]);
  expect(await runCreationStepSession({ ...options, interactive: false, stream: resumed.stream })).toEqual(saved);
  expect(resumed.requests).toHaveLength(0);
  expect(options.handler).toHaveBeenCalledOnce();
});
it.each([
  {agentSync:{ok:false,error:"待同步档案"}},
  {pendingEffects:true,graphSync:{ok:false,error:"待同步关系"}},
])("retries unfinished effects in the default path instead of replaying pending receipts: %j", async pending => {
  const f=fixture([]), options=setup(f.stream);
  delete options.interactive;
  options.handler=vi.fn().mockResolvedValueOnce({artifacts:[],output:{volumeMap:"已付费总纲",...pending}})
    .mockResolvedValue({artifacts:[],output:{volumeMap:"已付费总纲",agentSync:{ok:true},graphSync:{ok:true}}});
  await runCreationStepSession(options);
  const repaired=await runCreationStepSession({...options,execution:{...options.execution,context:{...options.execution.context,attempt:2}}});
  expect(repaired.output).toMatchObject({volumeMap:"已付费总纲",agentSync:{ok:true},graphSync:{ok:true}});
  expect(options.handler).toHaveBeenCalledTimes(2);
  expect(f.requests).toHaveLength(0);
  expect(await runCreationStepSession(options)).toEqual(repaired);
  expect(options.handler).toHaveBeenCalledTimes(2);
});
it("recovers a paid independent receipt even when an interrupted native root has no result", async () => {
  const f=fixture([]),options=setup(f.stream);delete options.interactive;
  options.handler=vi.fn().mockResolvedValue({artifacts:[{id:"saved-outline",kind:"outline"}],output:{volumeMap:"已付费总纲"}});
  const saved=await runCreationStepSession(options);
  vi.mocked(options.execution.context.artifacts.verify).mockResolvedValue(false);
  const interrupted=fixture([{content:[],stopReason:"error"}]);
  await expect(runCreationStepSession({...options,interactive:true,stream:interrupted.stream})).rejects.toThrow();
  vi.mocked(options.execution.context.artifacts.verify).mockResolvedValue(true);
  expect(await runCreationStepSession(options)).toEqual(saved);
  expect(options.handler).toHaveBeenCalledOnce();
  expect(f.requests).toHaveLength(0);
});
it("repairs missing artifacts instead of replaying an unreadable success receipt", async () => {
  const first = fixture([call("execute_creation_step")]); const options = setup(first.stream);
  const artifact = { id: "outline-result", kind: "outline" };
  options.handler = vi.fn().mockResolvedValue({ artifacts: [artifact], output: { volumeMap: "saved" } });
  await runCreationStepSession(options);
  vi.mocked(options.execution.context.artifacts.verify).mockResolvedValue(false);
  const recovery = fixture([call("execute_creation_step", { guidance: "从已有检查点补齐产物" })]);
  const repaired = await runCreationStepSession({ ...options, stream: recovery.stream });
  expect(options.handler).toHaveBeenCalledTimes(2);
  expect(repaired.output.volumeMap).toBe("saved");
  expect(JSON.stringify(recovery.requests)).toContain("产物未能回读");
});
it("resumes the native transcript after model failure and does not claim text-only completion", async () => {
  const first = fixture([{ content: [{ type: "text", text: "完成了" }], stopReason: "stop" }]); const options = setup(first.stream);
  await expect(runCreationStepSession(options)).rejects.toThrow("当前步骤尚未完成");
  expect(options.handler).not.toHaveBeenCalled();
  const callsBeforeResume = vi.mocked(options.execution.context.recordUsage).mock.calls.length;
  const resumed = fixture([call("execute_creation_step")]);
  expect((await runCreationStepSession({ ...options, stream: resumed.stream, execution: { ...options.execution, context: { ...options.execution.context, attempt: 2 } } })).output.volumeMap).toBe("已保存大纲");
  expect(options.execution.context.recordUsage).toHaveBeenCalledTimes(callsBeforeResume + 1);
});
it("stops on explicit billing facts rather than retrying them as creative errors", async () => {
  const f = fixture([call("execute_creation_step")]); const options = setup(f.stream);
  options.handler = vi.fn().mockRejectedValue(new Error("INSUFFICIENT_BALANCE"));
  await expect(runCreationStepSession(options)).rejects.toThrow("INSUFFICIENT_BALANCE");
  expect(f.requests).toHaveLength(1);
});
it("honors pause/cancel during an active business tool", async () => {
  const f = fixture([call("execute_creation_step")]); const options = setup(f.stream);
  const controller = new AbortController(); options.execution = { ...options.execution, context: { ...options.execution.context, signal: controller.signal } };
  options.handler = vi.fn(async () => { controller.abort(new Error("user paused")); controller.signal.throwIfAborted(); return { artifacts: [], output: {} }; });
  await expect(runCreationStepSession(options)).rejects.toThrow("user paused");
  expect(f.requests).toHaveLength(1);
});

it('returns incomplete profile details to the same Agent for local correction without discarding saved prose',async()=>{
  const f=fixture([call('execute_creation_step'),call('execute_creation_step',{guidance:'复用正文和观察，只修正档案字段块'})]);
  const options=setup(f.stream);
  options.handler=vi.fn().mockResolvedValueOnce({artifacts:[],output:{content:'已保存正文',agentSync:{ok:false,error:'档案字段块缺失'}}})
    .mockResolvedValueOnce({artifacts:[],output:{content:'已保存正文'}});
  const result=await runCreationStepSession(options);
  expect(result.output.content).toBe('已保存正文');
  expect(options.handler).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.requests)).toContain('档案字段块缺失');
});

it('allows the Agent to deliver saved prose with explicit pending profiles and repairs that pending receipt on resume',async()=>{
  const f=fixture([call('execute_creation_step'),{content:[{type:'text',text:'正文已保存，档案暂未完成，保留缺项。'}],stopReason:'stop'}]);
  const options=setup(f.stream);
  options.handler=vi.fn().mockResolvedValueOnce({artifacts:[],output:{content:'已保存正文',agentSync:{ok:false,error:'档案待补'}}})
    .mockResolvedValueOnce({artifacts:[],output:{content:'已保存正文'}});
  const first=await runCreationStepSession(options);
  expect(first.output.agentSync).toMatchObject({ok:false});
  const resumed=fixture([call('execute_creation_step',{guidance:'只补缺失档案'})]);
  const result=await runCreationStepSession({...options,stream:resumed.stream,execution:{...options.execution,context:{...options.execution.context,attempt:2}}});
  expect(result.output.agentSync).toBeUndefined();
  expect(options.handler).toHaveBeenCalledTimes(2);
});
