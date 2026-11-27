import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runGeneralDeconstruction: vi.fn(),
  readSourceRow: vi.fn(), readDeconstructionState: vi.fn(), readDeconstructionExecution: vi.fn(),
  readDeconstructionRecordLifecycle: vi.fn(), isDeconstructionExecuting: vi.fn(),
  bindExternalTaskExecution: vi.fn(), recordExternalTask: vi.fn(), readExternalExecutionTask: vi.fn(), readRun: vi.fn(),
  resumeDeconstruction: vi.fn(), startSourceDeconstruction: vi.fn(), readDeconstruction: vi.fn(),
  pauseDeconstruction: vi.fn(),
}));

vi.mock("@skoob/core", () => ({
  requestThinkingOverride: () => undefined,
  generalTextResult: (details: unknown) => ({ details }),
  runGeneralDeconstruction: mocks.runGeneralDeconstruction,
  ResourceRefSchema: { safeParse: (value: any) => value?.kind ? { success: true, data: value } : { success: false } },
}));
vi.mock("@skoob/core/db", () => ({
  GeneralAgentError: class GeneralAgentError extends Error { constructor(readonly code: string, message: string) { super(message); } },
  readSourceRow: mocks.readSourceRow,
  readDeconstructionState: mocks.readDeconstructionState,
  readDeconstructionExecution: mocks.readDeconstructionExecution,
  readDeconstructionRecordLifecycle: mocks.readDeconstructionRecordLifecycle,
  isDeconstructionExecuting: mocks.isDeconstructionExecuting,
  readAnalysisFile: vi.fn(), readSourceOriginal: vi.fn(), assertDeconstructionRecordActive: vi.fn(),
  claimDeconstructionExecution: vi.fn(), withDeconstructionRequestLock: vi.fn((_key: string, _signal: unknown, fn: () => unknown) => fn()),
  withSourceStoreSignal: vi.fn((_signal: unknown, fn: () => unknown) => fn()), listSources: vi.fn(async () => []), listSourcesByOriginal: vi.fn(async () => []),
}));
vi.mock("../execution-model.js", () => ({ withExecutionModel: (_owner: string, _model: unknown, fn: () => unknown) => fn() }));
vi.mock("../tianwang-source-io.js", () => ({ tianwangSourceWriter: vi.fn() }));
vi.mock("../deconstruction-template-match.js", () => ({ findPublicDeconstructionTemplates: vi.fn() }));
vi.mock("../novel-source-service.js", () => ({ findPublishedNovelSources: vi.fn() }));

import { GeneralAgentError } from "@skoob/core/db";
import { GeneralNovelWorkflowTools } from "./workflow-tools.js";

const lease: any = { id: "general-run", ownerId: "owner", sessionId: "session", signal: undefined };
const input: any = { model: { service: "provider", model: "model" }, capabilityRefs: [] };
const execution = { id: "cost-run" } as any;
const store: any = {
  bindExternalTaskExecution: mocks.bindExternalTaskExecution,
  recordExternalTask: mocks.recordExternalTask,
  readExternalExecutionTask: mocks.readExternalExecutionTask,
  readRun: mocks.readRun,
};
const runtime: any = {
  startSourceDeconstruction: mocks.startSourceDeconstruction,
  resumeDeconstruction: mocks.resumeDeconstruction,
  readDeconstruction: mocks.readDeconstruction,
  pauseDeconstruction: mocks.pauseDeconstruction,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readSourceRow.mockResolvedValue({ sourceId: "general-book", ownerUserId: "owner", originalSha256: "a", canonicalSha256: "b", chapterCount: 10 });
  mocks.readDeconstructionRecordLifecycle.mockResolvedValue(null);
  mocks.readDeconstructionState.mockResolvedValue({ stage: "chaptering", paused: true, scopeChapters: 2, bookChapters: 10 });
  mocks.isDeconstructionExecuting.mockResolvedValue(false);
  mocks.readExternalExecutionTask.mockResolvedValue({ externalId: "workflow", metadata: { trace: { source: { kind: "attachment", id: "a", revision: 1 } }, promptRefs: [] } });
  mocks.readRun.mockResolvedValue({});
  mocks.pauseDeconstruction.mockResolvedValue(true);
  mocks.bindExternalTaskExecution.mockResolvedValue({ sessionId: "session", runId: lease.id, callId: "call" });
  mocks.resumeDeconstruction.mockImplementation(async (_id: string, options: any) => { await options.onExecutionStarted(execution); return true; });
  mocks.startSourceDeconstruction.mockImplementation(async (options: any) => { await options.onExecutionStarted(execution); return { title: "书", chapterCount: 10 }; });
});

it("binds executions from the initial start and initial resumed-source dispatches", async () => {
  const portsSeen: any[] = [];
  mocks.runGeneralDeconstruction.mockImplementation(async (_context: any, _args: any, ports: any) => {
    portsSeen.push(ports);
    await ports.recordExternal({ sourceId: "general-book", externalId: "workflow", trace: {} });
    if (portsSeen.length === 1) await ports.start({ sourceId: "general-book" });
    else await ports.resume({ sourceId: "general-book" });
    return { status: "waiting_external", sourceId: "general-book" };
  });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const deconstruct = tools.capabilities(lease, input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const args = { source: { kind: "attachment", id: "attachment", revision: 1 }, scope: { kind: "full" } };
  await deconstruct.execute("start-step", args);
  await deconstruct.execute("resume-step", args);
  expect(mocks.startSourceDeconstruction).toHaveBeenCalledTimes(1);
  expect(mocks.resumeDeconstruction).toHaveBeenCalledTimes(1);
  expect(mocks.bindExternalTaskExecution.mock.calls.map(call => call.slice(0, 3))).toEqual([
    [lease, "start-step", "cost-run"], [lease, "resume-step", "cost-run"],
  ]);
});

it.each(["chapters", "full"])("only expands a resumed source when its requested scope is explicitly %s", async kind => {
  mocks.runGeneralDeconstruction.mockImplementation(async (_context: any, _args: any, ports: any) => {
    await ports.resume({ sourceId: "general-book" });
    return { status: "waiting_external", sourceId: "general-book" };
  });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const tool = tools.capabilities(lease, { ...input, thinking: false }).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  await tool.execute("resume", { source: { kind: "attachment", id: "a", revision: 1 }, scope: kind === "full" ? { kind } : { kind, chapterIds: ["chapter-1"] } });
  const options = mocks.resumeDeconstruction.mock.calls[0]![1];
  if (kind === "full") expect(options.remaining).toBe(true);
  else expect(options).not.toHaveProperty("remaining");
  expect(options).toMatchObject({ workflowId: "workflow", thinking: false });
});

it.each([false, true])("persists and dispatches thinking=%s for start, continue and additional chapters", async thinking => {
  mocks.runGeneralDeconstruction.mockImplementation(async (_context: any, _args: any, ports: any) => {
    await ports.recordExternal({ sourceId: "general-book", externalId: "workflow", trace: {} });
    await ports.start({ sourceId: "general-book" });
    await ports.resume({ sourceId: "general-book" });
    return { status: "waiting_external", sourceId: "general-book" };
  });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const capabilities = tools.capabilities(lease, { ...input, thinking });
  await capabilities.find(item => item.tool.name === "tianwang_deconstruct_source")!.tool.execute("start", { source: { kind: "attachment", id: "a", revision: 1 }, scope: { kind: "full" } });
  await capabilities.find(item => item.tool.name === "tianwang_resume_deconstruction")!.tool.execute("continue", { sourceId: "general-book", scope: { kind: "additionalChapters", count: 1 } });
  expect(mocks.startSourceDeconstruction.mock.calls[0]![0].thinking).toBe(thinking);
  expect(mocks.resumeDeconstruction.mock.calls.map(call => call[1].thinking)).toEqual([thinking, thinking]);
  expect(mocks.recordExternalTask.mock.calls.map(call => call[1].metadata.thinking)).toEqual([thinking, thinking]);
});

it.each([false, true])("inherits the saved thinking=%s when a paused source resumes without a new choice", async thinking => {
  mocks.readExternalExecutionTask.mockResolvedValue({ externalId: "workflow", metadata: { thinking, trace: {}, promptRefs: [] } });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const tool = tools.capabilities(lease, input).find(item => item.tool.name === "tianwang_resume_deconstruction")!.tool;
  await tool.execute("resume", { sourceId: "general-book" });
  expect(mocks.resumeDeconstruction.mock.calls[0]![1]).toMatchObject({ thinking, workflowId: "workflow" });
  expect(mocks.resumeDeconstruction.mock.calls[0]![1]).not.toHaveProperty("remaining");
  expect(mocks.recordExternalTask.mock.calls[0]![1].metadata.thinking).toBe(thinking);
});

it("binds tianwang_resume_deconstruction; ordinary bind failures degrade but lease/cancel boundaries propagate", async () => {
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const resume = tools.capabilities(lease, input).find(item => item.tool.name === "tianwang_resume_deconstruction")!.tool;
  await resume.execute("resume-step", { sourceId: "general-book", scope: { kind: "additionalChapters", count: 1 } });
  expect(mocks.bindExternalTaskExecution).toHaveBeenCalledWith(lease, "resume-step", "cost-run");

  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mocks.bindExternalTaskExecution.mockRejectedValueOnce(new Error("visibility write failed"));
  await expect(resume.execute("resume-step-2", { sourceId: "general-book" })).resolves.toMatchObject({ details: { status: "waiting_external" } });
  expect(warn).toHaveBeenCalledOnce();
  warn.mockRestore();

  mocks.bindExternalTaskExecution.mockRejectedValueOnce(new GeneralAgentError("LEASE_LOST", "lease lost"));
  await expect(resume.execute("resume-step-3", { sourceId: "general-book" })).rejects.toMatchObject({ code: "LEASE_LOST" });
  mocks.bindExternalTaskExecution.mockRejectedValueOnce(new GeneralAgentError("RUN_CANCELLED", "cancelled"));
  await expect(resume.execute("resume-step-4", { sourceId: "general-book" })).rejects.toMatchObject({ code: "RUN_CANCELLED" });
});

it.each([
  ["failed", "failed", "本轮拆书未完成"],
  ["partial", "succeeded", "本轮拆书部分执行结束，已完成进度保留"],
] as const)("freezes the General receipt to its linked %s execution", async (status, expectedState, expectedSummary) => {
  const oldExecution = { id: "old-cost-run", status, operation: { label: "本轮拆书已暂停", detail: "原执行事实",
  } };
  mocks.readDeconstructionExecution.mockResolvedValue(oldExecution);
  // The source's current state belongs to a newer REST execution; this receipt must stay attributed to the linked cost run.
  mocks.readDeconstructionState.mockResolvedValue({ stage: "chaptering", paused: false, failedReason: "new REST failure", stageDone: 8 });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: oldExecution.id, trace: { source: { kind: "attachment", id: "a", revision: 1 } } },
  } as any);
  expect(observation).toMatchObject({ state: expectedState, summary: expectedSummary,
    receipt: { details: { execution: { id: "old-cost-run", status }, status: status === "failed" ? "failed" : "partial" } } });
  expect((observation as any).receipt.details).toMatchObject({
    analyzedChapters: null, totalChapters: null, resultUrl: "/deconstruction/general-book",
    resumable: true,
  });
  if (status === "partial") expect((observation as any).receipt.details.paused).toBeNull();
  if (status === "failed") expect((observation as any).receipt.details).toMatchObject({ failedStage: null, failedReason: "原执行事实" });
  expect(mocks.readDeconstructionState).not.toHaveBeenCalled();
});

it("keeps the bound completed execution terminal and reads its report only from a completed source", async () => {
  mocks.readDeconstructionExecution.mockResolvedValue({ id: "old-cost-run", status: "completed", operation: { label: "已完成" } });
  mocks.readDeconstructionState.mockResolvedValue({ stage: "ready", hasCompleted: true, scopeChapters: 12, bookChapters: 12 });
  mocks.readDeconstruction.mockResolvedValue({ slug: "general-book", scopeChapters: 12, bookChapters: 12, status: "ready" });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: "old-cost-run" },
  } as any);
  expect(observation).toMatchObject({ state: "succeeded", receipt: { details: {
    status: "succeeded", report: { status: "ready" }, analyzedChapters: 12, totalChapters: 12,
    resultUrl: "/deconstruction/general-book",
  } } });
  expect(mocks.readDeconstruction).toHaveBeenCalledWith("general-book");
});

it.each([undefined, "run.succeeded"])("reads the persisted pause even when the latest activity is %s", async kind => {
  mocks.readDeconstructionExecution.mockResolvedValue({ id: "old-cost-run", status: "partial", paused: true,
    ...(kind ? { operation: { label: "本范围拆完", kind } } : {}) });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: "old-cost-run" },
  } as any);
  expect((observation as any).receipt.details).toMatchObject({ status: "partial", paused: true, resumable: true });
});

it("does not borrow a later execution's global pause or infer pause from a display event", async () => {
  mocks.readDeconstructionExecution.mockResolvedValue({ id: "old-cost-run", status: "partial", paused: null, operation: { label: "已暂停", kind: "run.paused" } });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow", metadata: { executionId: "old-cost-run" },
  } as any);
  expect((observation as any).receipt.details.paused).toBeNull();
  expect(mocks.readDeconstructionState).not.toHaveBeenCalled();
});

it.each([2, 10])("keeps a paused legacy execution waiting for the user at %s/10 chapters", async scopeChapters => {
  mocks.readDeconstructionState.mockResolvedValue({ stage: "chaptering", paused: true, scopeChapters, bookChapters: 10 });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow", metadata: {},
  } as any);
  expect(observation).toMatchObject({ state: "succeeded", receipt: { details: { status: "partial", paused: true, resumable: true, analyzedChapters: scopeChapters } } });
});

it("pauses the source for a General cancellation only while its bound execution remains current", async () => {
  mocks.readDeconstructionExecution.mockResolvedValue({ id: "bound-run", status: "running" });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner", cancelRequested: true } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: "bound-run" },
  } as any);
  expect(mocks.readDeconstructionExecution).toHaveBeenCalledTimes(1);
  expect(mocks.pauseDeconstruction).toHaveBeenCalledWith("general-book", "bound-run");
  expect(observation).toEqual({ state: "running", summary: "正在完成当前批次并停止拆书" });
});

it("does not pause a newer REST execution while cancelling an older linked General run", async () => {
  mocks.readDeconstructionExecution.mockResolvedValueOnce({ id: "bound-run", status: "running" });
  // The existing pause mutation checks the expected execution atomically and rejects a superseded run.
  mocks.pauseDeconstruction.mockResolvedValueOnce(false);
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner", cancelRequested: true } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: "bound-run" },
  } as any);
  expect(mocks.pauseDeconstruction).toHaveBeenCalledWith("general-book", "bound-run");
  expect(observation).toEqual({ state: "running", summary: "正在核实本轮拆书执行状态" });
});

it.each([
  ["missing execution read", "ready", async () => undefined],
  ["still-running execution", "failed", async () => ({ id: "old-cost-run", status: "running" })],
  ["unavailable execution read", "ready", async () => { throw new Error("read unavailable"); }],
] as const)("keeps a linked task running when its %s cannot prove a terminal result", async (_case, currentStage, readExecution) => {
  mocks.readDeconstructionExecution.mockImplementation(readExecution as any);
  mocks.readDeconstructionState.mockResolvedValue({ stage: currentStage, paused: false, failedReason: "new REST failure", hasCompleted: currentStage === "ready" });
  const tools = new GeneralNovelWorkflowTools(store, {} as any, runtime);
  const observation = await tools.observe({ ownerId: "owner" } as any, {
    kind: "deconstruction", resourceId: "general-book", state: "running", callId: "call", stepKey: "step", externalId: "workflow",
    metadata: { executionId: "old-cost-run" },
  } as any);
  expect(observation).toEqual({ state: "running", summary: "正在核实本轮拆书执行状态" });
  expect(mocks.readDeconstructionState).not.toHaveBeenCalled();
});
