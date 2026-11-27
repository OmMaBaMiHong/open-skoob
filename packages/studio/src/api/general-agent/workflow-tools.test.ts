import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { GeneralAttachmentService, generalTextResult, type AgentMessageInput } from "@skoob/core";
import { GeneralAgentStore, requirePool, claimDeconstructionExecution, type GeneralRunLease } from "@skoob/core/db";
import { GeneralNovelWorkflowTools } from "./workflow-tools.js";
import type { StudioTianwangRuntime } from "../tianwang-runtime.js";
import { executionModel } from "../execution-model.js";

const fixtures = vi.hoisted(() => ({ sources: new Map<string, any>(), states: new Map<string, any>(), files: new Map<string, unknown>(), reads: [] as string[], executing: false }));
vi.mock("@skoob/core/db", async importOriginal => ({ ...await importOriginal<typeof import("@skoob/core/db")>(),
  readSourceRow: async (id: string) => fixtures.sources.get(id) ?? null,
  readDeconstructionState: async (id: string) => fixtures.states.get(id) ?? null,
  listSources: async () => [...fixtures.sources.values()].filter(source => source.sourceId),
  listSourcesByOriginal: async (owner: string, sha: string) => [...fixtures.sources.values()].filter(source => source.sourceId && source.ownerUserId === owner && source.originalSha256 === sha),
  readAnalysisFile: async (id: string, path: string) => { fixtures.reads.push(id); return fixtures.files.get(`${id}/${path}`) ?? null; },
  isDeconstructionExecuting: async () => fixtures.executing,
}));
vi.mock("../tianwang-source-io.js", () => ({ tianwangSourceWriter: (id: string) => ({
  putOriginal: async (name: string, bytes: Uint8Array) => { fixtures.files.set(`${id}/${name}`, bytes); },
  putCanonical: async (text: string) => { fixtures.files.set(`${id}/canonical`, text); },
  putAnalysisFile: async (path: string, text: string) => { fixtures.files.set(`${id}/${path}`, text); },
  register: async (row: unknown) => { fixtures.files.set(`${id}/record`, row); },
}) }));

let root: string;
let store: GeneralAgentStore;
let attachments: GeneralAttachmentService;
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  root = await mkdtemp(join(tmpdir(), "general-workflow-"));
  store = new GeneralAgentStore(requirePool()); attachments = new GeneralAttachmentService(requirePool(), root);
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
async function fixture(owner = randomUUID()) {
  const { sessionId } = await store.createSession(owner, randomUUID());
  const upload = await attachments.upload(owner, sessionId, { clientUploadId: randomUUID(), filename: "同名小说.txt",
    stream: (async function* () { yield Buffer.from("第一章 雨桥\n暗号是北岸九灯。\n第二章 盐塔\n反派把红色船灯藏在盐塔。"); })() });
  await attachments.parse(owner, sessionId, upload.id, 1);
  const { runId } = await store.submitMessage(owner, { messageId: randomUUID(), sessionId, model: { service: "fixture", model: "fixture" },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast",
    parts: [{ type: "text", text: "拆书" }, { type: "resource", ref: { kind: "attachment", id: upload.id, revision: 1 } }] });
  const lease = (await store.claimRun(runId, "workflow-test", 60_000))!;
  return { owner, sessionId, upload, lease };
}

it("serializes six sessions uploading the same bytes through real PG locks and reuses one durable task identity", async () => {
  const owner = randomUUID(); const requests = await Promise.all(Array.from({ length: 6 }, () => fixture(owner)));
  const start = vi.fn(async ({ sourceId }: { sourceId: string }) => {
    await new Promise(resolve => setTimeout(resolve, 20));
    fixtures.sources.set(sourceId, { ...fixtures.files.get(`${sourceId}/record`) as object, ownerUserId: owner });
    fixtures.states.set(sourceId, { stage: "indexing", title: "同名小说" });
    return { title: "同名小说", chapterCount: 2 };
  });
  const results = await Promise.all(requests.map(async f => {
    const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
    const tool = adapter.capabilities(f.lease, (await store.readRunInputs(f.lease))[0]!.input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
    const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" } };
    const call = await store.prepareTool(f.lease, { stepKey: "deconstruct", tool: tool.name, input: args, sideEffect: true });
    await store.startTool(f.lease, call.id);
    return (await tool.execute("deconstruct", args)).details as { sourceId: string; externalId: string };
  }));
  expect(start).toHaveBeenCalledTimes(1);
  expect(new Set(results.map(result => result.sourceId)).size).toBe(1);
  expect(new Set(results.map(result => result.externalId)).size).toBe(1);
  expect((await store.readExternalExecutionTask(owner, "deconstruction", results[0]!.sourceId)).externalId).toBe(results[0]!.externalId);
});

it("requeues a crashed idempotent tool even with a saved external identity and recovers the same started task", async () => {
  const f = await fixture();
  const start = vi.fn(async ({ sourceId }: { sourceId: string }) => {
    fixtures.sources.set(sourceId, { ...fixtures.files.get(`${sourceId}/record`) as object, ownerUserId: f.owner });
    fixtures.states.set(sourceId, { stage: "indexing", title: "同名小说" });
    return { title: "同名小说", chapterCount: 2 };
  });
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
  const input = (await store.readRunInputs(f.lease))[0]!.input;
  const capability = adapter.capabilities(f.lease, input).find(item => item.tool.name === "tianwang_deconstruct_source")!;
  expect(capability.replaySafe).toBe(true);
  const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" } };
  const call = await store.prepareTool(f.lease, { stepKey: "crash", tool: capability.tool.name, input: args, sideEffect: true, replaySafe: capability.replaySafe });
  await store.startTool(f.lease, call.id);
  const first = await capability.tool.execute("crash", args);
  // Simulate process loss between dispatch and the durable tool receipt.
  await requirePool().query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.lease.id]);
  await store.recoverExpiredRuns();
  expect((await store.readSnapshot(f.owner, f.sessionId)).runs[0]!.status).toBe("queued");
  const next = (await store.claimRun(f.lease.id, "recovered", 60_000))!;
  const recovered = adapter.capabilities(next, input).find(item => item.tool.name === capability.tool.name)!;
  const prepared = await store.prepareTool(next, { stepKey: "crash", tool: recovered.tool.name, input: args, sideEffect: true, replaySafe: recovered.replaySafe });
  expect(prepared.status).toBe("prepared");
  await store.startTool(next, prepared.id);
  const receipt = await recovered.tool.execute("crash", args);
  expect(receipt.details).toMatchObject({ sourceId: (first.details as any).sourceId, externalId: (first.details as any).externalId, reused: true });
  expect(start).toHaveBeenCalledTimes(1);
});

it("dispatches the uploaded revision through the existing ingestion port and records its identity before start", async () => {
  const f = await fixture(); const starts: string[] = [];
  const runtime = { startSourceDeconstruction: async (input: { sourceId: string }) => {
    const run = await store.readRun(f.lease);
    expect(executionModel(f.owner)).toEqual((await store.readRunInputs(f.lease))[0]!.input.model);
    expect(JSON.stringify(run.checkpoint.externalTasks)).toContain(input.sourceId);
    starts.push(input.sourceId); return { title: "同名小说", chapterCount: 2 };
  } } as unknown as StudioTianwangRuntime;
  const adapter = new GeneralNovelWorkflowTools(store, attachments, runtime);
  const tool = adapter.capabilities(f.lease, (await store.readRunInputs(f.lease))[0]!.input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" } };
  const call = await store.prepareTool(f.lease, { stepKey: "deconstruct", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.lease, call.id);
  const result = await tool.execute("deconstruct", args);
  expect(result.details).toMatchObject({ status: "waiting_external", chapterCount: 2, trace: { source: args.source } });
  expect(starts).toHaveLength(1);
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt: result });
  expect((await store.readSnapshot(f.owner, f.sessionId)).events.find(event => event.type === "tool" && event.payload.status === "succeeded"))
    .toMatchObject({ payload: { destination: { kind: "deconstruction", sourceId: starts[0] } } });
  expect(fixtures.files.get(`${starts[0]}/canonical`)).toContain("北岸九灯");
  expect(fixtures.files.get(`${starts[0]}/canonical`)).toContain("红色船灯");
  await expect(adapter.loadSource({ ...f.lease, ownerId: "stranger" } as GeneralRunLease, args.source as never)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("does not write an uploaded source while deletion holds the same execution lock", async () => {
  const f = await fixture(); const start = vi.fn();
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
  const tool = adapter.capabilities(f.lease, (await store.readRunInputs(f.lease))[0]!.input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const source = { kind: "attachment", id: f.upload.id, revision: 1 };
  const original = await attachments.original(f.owner, f.sessionId, f.upload.id, 1);
  const sourceId = `general-${createHash("sha256").update(JSON.stringify({ ownerId: f.owner, originalSha256: createHash("sha256").update(original.bytes).digest("hex") })).digest("hex").slice(0, 40)}`;
  const args = { source, scope: { kind: "full" } };
  const call = await store.prepareTool(f.lease, { stepKey: "deconstruct", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.lease, call.id);
  const deleting = await claimDeconstructionExecution(sourceId);
  expect(deleting).not.toBeNull();
  try {
    await expect(tool.execute("deconstruct", args)).rejects.toMatchObject({ code: "DECONSTRUCTION_BUSY" });
    expect([...fixtures.files.keys()].some(key => key.startsWith(`${sourceId}/`))).toBe(false);
    expect(start).not.toHaveBeenCalled();
  } finally { await deleting?.release(); }
});

it.each([false, true])("public exact template discovery creates no task until independent work is explicit (newAttempt=%s)", async newAttempt => {
  const f = await fixture(); const original = await attachments.original(f.owner, f.sessionId, f.upload.id, 1);
  const slug = `public-${randomUUID()}`;
  const pool = requirePool();
  await pool.query(`INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id,chapter_count)
    VALUES($1,'公开成果','他人','utf-8',$2,$3,'other.txt','other-owner',2)`, [slug, createHash("sha256").update(original.bytes).digest("hex"), "c".repeat(64)]);
  const asset = (await pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,lifecycle)
    VALUES('book',$1,'公开成果','other-owner','public','approved','ready') RETURNING id`, [slug])).rows[0];
  await pool.query(`INSERT INTO book_catalog(slug,title,stage,deconstruction_status,asset_id,graph_id,source_blob_key,book_chapters,scope_chapters)
    VALUES($1,'公开成果','ready','ready',$2,$1,'source/',2,2)`, [slug, asset.id]);
  await pool.query(`UPDATE book_catalog SET deconstructed_at=now(),audit_report='{"passed":true}' WHERE slug=$1`, [slug]);
  const start = vi.fn(async () => ({ title: "独立任务", chapterCount: 2 }));
  const record = vi.spyOn(store, "recordExternalTask");
  try {
    const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
    const tool = adapter.capabilities(f.lease, (await store.readRunInputs(f.lease))[0]!.input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
    const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" }, newAttempt };
    const call = await store.prepareTool(f.lease, { stepKey: "deconstruct", tool: tool.name, input: args, sideEffect: true });
    await store.startTool(f.lease, call.id);
    const files = fixtures.files.size;
    const result = await tool.execute("deconstruct", args);
    expect(result.details).toMatchObject({ status: newAttempt ? "waiting_external" : "template_available" });
    expect(start).toHaveBeenCalledTimes(newAttempt ? 1 : 0);
    expect(record).toHaveBeenCalledTimes(newAttempt ? 1 : 0);
    if (!newAttempt) {
      expect(fixtures.files.size).toBe(files);
      expect((await store.readRun(f.lease)).checkpoint.externalTasks ?? []).toEqual([]);
      expect(result.details).toMatchObject({ templates: [{ slug, href: `/create?tianmo=book&template=${slug}` }] });
    }
  } finally {
    record.mockRestore();
    await pool.query("DELETE FROM book_catalog WHERE slug=$1", [slug]);
    await pool.query("DELETE FROM asset WHERE id=$1", [asset.id]);
    await pool.query("DELETE FROM tianwang_source WHERE source_id=$1", [slug]);
  }
});

it.each(["ready", "running", "deleted", "foreign", "hash", "focus", "scope", "partial", "partialMismatch", "newAttempt"])("matches same bytes from a new attachment only when owner and analysis agree (%s)", async variant => {
  const f = await fixture(); const start = vi.fn(async () => ({ title: "同名小说", chapterCount: 2 }));
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
  const original = await attachments.original(f.owner, f.sessionId, f.upload.id, 1);
  const oldId = `general-prior-${randomUUID()}`;
  fixtures.sources.set(oldId, { sourceId: oldId, ownerUserId: variant === "foreign" ? "another-owner" : f.owner,
    title: "改名不影响精确内容复用", chapterCount: 2, originalSha256: variant === "hash" ? "different-content" : createHash("sha256").update(original.bytes).digest("hex") });
  fixtures.states.set(oldId, { stage: variant === "running" ? "chaptering" : "ready", title: "已有成果" });
  fixtures.files.set(`${oldId}/general-source-trace.json`, JSON.stringify({ source: { kind: "attachment", id: "old-upload", revision: 1 },
    scope: ["scope", "partial", "partialMismatch"].includes(variant) ? { kind: "chapters", chapterIds: ["old-chapter"] } : { kind: "full" },
    chapterMap: [{ number: 1, chapterId: "old-chapter" }], ...(variant === "focus" ? { focus: "不同分析重点" } : {}) }));
  if (variant === "deleted") await requirePool().query("INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,deleted_at) VALUES($1,$2,now())", [oldId, f.owner]);
  const tool = adapter.capabilities(f.lease, (await store.readRunInputs(f.lease))[0]!.input).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 },
    scope: variant === "partial" || variant === "partialMismatch" ? { kind: "chapters", chapterIds: [variant === "partial" ? "chapter-1" : "chapter-2"] } : { kind: "full" },
    ...(variant === "newAttempt" ? { newAttempt: true } : {}) };
  const call = await store.prepareTool(f.lease, { stepKey: "deconstruct", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.lease, call.id);
  if (variant === "deleted") {
    await expect(tool.execute("deconstruct", args)).rejects.toThrow(/恢复/u);
    expect(start).not.toHaveBeenCalled();
  } else {
    const result = await tool.execute("deconstruct", args);
    const reused = variant === "ready" || variant === "running" || variant === "partial";
    expect(result.details).toMatchObject({ reused, ...(reused ? { sourceId: oldId } : {}) });
    expect(start).toHaveBeenCalledTimes(reused ? 0 : 1);
    if (variant === "foreign") expect(fixtures.reads).not.toContain(oldId);
  }
});

it("does not mistake a pause request for an executor that has already stopped", async () => {
  const f = await fixture(); const resourceId = `general-${randomUUID()}`;
  fixtures.sources.set(resourceId, { ownerUserId: f.owner });
  fixtures.states.set(resourceId, { stage: "indexing", paused: true, stageDone: 1, stageTotal: 2 });
  const pause = vi.fn(async () => true);
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { pauseDeconstruction: pause } as unknown as StudioTianwangRuntime);
  const task = { callId: "call", stepKey: "step", externalId: "workflow", resourceId, kind: "deconstruction", metadata: {}, state: "running" as const };
  fixtures.executing = true;
  expect((await adapter.observe({ ...f.lease, cancelRequested: true }, task))?.state).toBe("running");
  fixtures.executing = false;
  expect((await adapter.observe({ ...f.lease, cancelRequested: true }, task))?.state).toBe("cancelled");
  expect(pause).toHaveBeenCalledTimes(2);
});

async function pausedTask(
  promptRefs?: Array<{ kind: "prompt-template" | "prompt-template-once"; id: string }>,
  models: { original?: AgentMessageInput["model"]; selected?: AgentMessageInput["model"] } = {},
) {
  const f = await fixture();
  const sourceId = `general-${randomUUID()}`;
  const trace = { originalSha256: "a".repeat(64), source: { kind: "attachment", id: f.upload.id, revision: 1 },
    scope: { kind: "chapters", chapterIds: ["chapter-2"] }, chapterMap: [{ number: 1, chapterId: "chapter-2" }] };
  const input = (await store.readRunInputs(f.lease))[0]!.input;
  const call = await store.prepareTool(f.lease, { stepKey: "original", tool: "tianwang_deconstruct_source", input: {}, sideEffect: true });
  await store.startTool(f.lease, call.id);
  await store.recordExternalTask(f.lease, { stepKey: "original", kind: "deconstruction", externalId: "original-job", resourceId: sourceId,
    metadata: { trace, model: models.original ?? input.model, ...(promptRefs ? { promptRefs } : {}) } });
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt: generalTextResult({ status: "waiting_external" }) });
  await store.pauseRun(f.lease, "waiting_external", "等待拆书");
  await store.requestCancel(f.owner, f.lease.id);
  const run = (await store.readSnapshot(f.owner, f.sessionId)).runs[0]!;
  await store.reconcileExternalTask(f.owner, f.lease.id, run.revision, "original", { state: "cancelled", summary: "已暂停", receipt: generalTextResult({ status: "cancelled" }) });
  const nextInput = { ...input, ...(models.selected ? { model: models.selected } : {}), messageId: randomUUID(), parts: [{ type: "text" as const, text: "继续拆书" }] };
  const next = await store.submitMessage(f.owner, nextInput);
  const lease = (await store.claimRun(next.runId, "resume-worker", 60_000))!;
  fixtures.sources.set(sourceId, { ownerUserId: f.owner });
  fixtures.states.set(sourceId, { stage: "indexing", paused: true, stageDone: 1, stageTotal: 2 });
  fixtures.executing = false;
  return { ...f, sourceId, trace, nextInput, nextLease: lease };
}

it.each(["paused", "failed", "running", "ready"] as const)("uses the latest execution model only when default source reuse actually resumes (%s)", async status => {
  const originalModel = { service: "deleted-provider", model: "removed-model" };
  const selectedModel = { service: "gaotk", model: "selected-B" };
  const reportModel = { service: "gaotk", model: "report-C" };
  const promptRefs = [{ kind: "prompt-template-once" as const, id: "original-style" }];
  const f = await pausedTask(promptRefs, { original: originalModel, selected: selectedModel });
  const bytes = (await attachments.original(f.owner, f.sessionId, f.upload.id, 1)).bytes;
  fixtures.sources.set(f.sourceId, { sourceId: f.sourceId, ownerUserId: f.owner, title: "原拆书", chapterCount: 2,
    originalSha256: createHash("sha256").update(bytes).digest("hex") });
  fixtures.files.set(`${f.sourceId}/general-source-trace.json`, JSON.stringify(f.trace));
  fixtures.states.set(f.sourceId, { stage: status === "paused" ? "indexing" : status === "running" ? "chaptering" : status, paused: status === "paused" });
  const resumes = status === "paused" || status === "failed";
  if (!resumes) {
    const call = await store.prepareTool(f.nextLease, { stepKey: "prior-resume", tool: "tianwang_resume_deconstruction", input: {}, sideEffect: true });
    await store.startTool(f.nextLease, call.id);
    await store.recordExternalTask(f.nextLease, { stepKey: "prior-resume", kind: "deconstruction", externalId: "prior-resume-job",
      resourceId: f.sourceId, metadata: { model: selectedModel, operation: "resume" } });
    await store.finishTool(f.nextLease, call.id, { status: "succeeded", receipt: generalTextResult({ status: "waiting_external" }) });
  }
  const resume = vi.fn(async (id: string) => {
    expect(executionModel(f.owner)).toEqual(selectedModel);
    expect(await new GeneralAgentStore(requirePool()).readExternalExecutionModel(f.owner, "deconstruction", id)).toEqual(selectedModel);
    return true;
  });
  const start = vi.fn();
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { resumeDeconstruction: resume, startSourceDeconstruction: start } as unknown as StudioTianwangRuntime);
  const tool = adapter.capabilities(f.nextLease, resumes ? f.nextInput : { ...f.nextInput, model: reportModel })
    .find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" } };
  const call = await store.prepareTool(f.nextLease, { stepKey: "reuse-source", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.nextLease, call.id);
  await tool.execute("reuse-source", args);
  expect(resume).toHaveBeenCalledTimes(resumes ? 1 : 0);
  if (resumes) expect(resume).toHaveBeenCalledWith(f.sourceId, { remaining: true, workflowId: "original-job", promptRefs });
  expect(start).not.toHaveBeenCalled();
  const persisted = (await store.readRun(f.nextLease)).checkpoint.externalTasks as any[];
  expect(persisted.at(-1).metadata.operation).toBe(resumes ? "resume" : undefined);
  expect(await new GeneralAgentStore(requirePool()).readExternalExecutionModel(f.owner, "deconstruction", f.sourceId)).toEqual(selectedModel);
  expect(await store.readExternalConversation(f.owner, "deconstruction", f.sourceId)).toMatchObject({
    task: { externalId: "original-job", metadata: { trace: f.trace, model: originalModel, promptRefs } },
  });
});

it("executes a resume with its selected model while preserving original source context", async () => {
  const promptRefs = [{ kind: "prompt-template" as const, id: "resume-style" }];
  const originalModel = { service: "deleted-provider", model: "removed-model" };
  const selectedModel = { service: "gaotk", model: "deepseek-flash" };
  const f = await pausedTask(promptRefs, { original: originalModel, selected: selectedModel });
  const resume = vi.fn(async (id: string) => {
    const run = await store.readRun(f.nextLease);
    expect(JSON.stringify(run.checkpoint.externalTasks)).toContain(f.sourceId);
    // Historical selections remain audit data; runtime receives the current execution context.
    expect(executionModel(f.owner)).toEqual(selectedModel);
    expect(await store.readExternalExecutionModel(f.owner, "deconstruction", id)).toEqual(selectedModel);
    fixtures.states.set(id, { stage: "failed", paused: false, failedStage: "indexing" });
    fixtures.executing = true; // Startup still exposes the previous failed stage.
    return true;
  });
  const runtime = { resumeDeconstruction: resume, readDeconstruction: vi.fn(async () => ({ status: "ready", summary: "第二章反派分析" })) } as unknown as StudioTianwangRuntime;
  const adapter = new GeneralNovelWorkflowTools(store, attachments, runtime);
  const capability = adapter.capabilities(f.nextLease, f.nextInput).find(item => item.tool.name === "tianwang_resume_deconstruction")!;
  await capability.preflight!({ sourceId: f.sourceId });
  const call = await store.prepareTool(f.nextLease, { stepKey: "resume", tool: capability.tool.name, input: { sourceId: f.sourceId }, sideEffect: true });
  await store.startTool(f.nextLease, call.id);
  expect((await capability.tool.execute("resume", { sourceId: f.sourceId })).details).toMatchObject({ status: "waiting_external", sourceId: f.sourceId, trace: f.trace });
  expect(resume).toHaveBeenCalledExactlyOnceWith(f.sourceId, { workflowId: "original-job", promptRefs });
  const run = await store.readRun(f.nextLease);
  const task = (run.checkpoint.externalTasks as any[])[0]!;
  expect(task.metadata).toMatchObject({ trace: f.trace, model: selectedModel, promptRefs, operation: "resume" });
  const sourceContext = await store.readExternalConversation(f.owner, "deconstruction", f.sourceId);
  expect(sourceContext).toMatchObject({ sessionId: f.sessionId, task: { externalId: "original-job", metadata: {
    trace: f.trace, model: originalModel, promptRefs,
  } } });
  expect((await adapter.observe(run, task))?.state).toBe("running");
  fixtures.executing = false; fixtures.states.set(f.sourceId, { stage: "ready", paused: false });
  expect((await adapter.observe(run, task))?.receipt?.details).toMatchObject({ status: "succeeded", sourceId: f.sourceId, trace: f.trace });
});

it("allows a changed model but refuses another owner's source or an executor that is still stopping before dispatch", async () => {
  const f = await pausedTask(); const resume = vi.fn();
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { resumeDeconstruction: resume } as unknown as StudioTianwangRuntime);
  const changed = adapter.capabilities(f.nextLease, { ...f.nextInput, model: { service: "paid", model: "other" } }).find(item => item.tool.name === "tianwang_resume_deconstruction")!;
  await changed.preflight!({ sourceId: f.sourceId });
  const valid = adapter.capabilities(f.nextLease, f.nextInput).find(item => item.tool.name === "tianwang_resume_deconstruction")!;
  fixtures.executing = true;
  await expect(valid.preflight!({ sourceId: f.sourceId })).rejects.toMatchObject({ code: "DECONSTRUCTION_BUSY" });
  fixtures.executing = false;
  fixtures.sources.set(f.sourceId, { ownerUserId: "stranger" });
  await expect(valid.preflight!({ sourceId: f.sourceId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(resume).not.toHaveBeenCalled();
});

it("rejects soft-deleted resume and settles its external task without resurrecting it", async () => {
  const f = await pausedTask(); const resume = vi.fn();
  await requirePool().query("INSERT INTO deconstruction_record_lifecycle(slug,owner_user_id,deleted_at) VALUES($1,$2,now())", [f.sourceId, f.owner]);
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { resumeDeconstruction: resume } as unknown as StudioTianwangRuntime);
  const capability = adapter.capabilities(f.nextLease, f.nextInput).find(item => item.tool.name === "tianwang_resume_deconstruction")!;
  await expect(capability.preflight!({ sourceId: f.sourceId })).rejects.toThrow(/恢复/u);
  const result = await adapter.observe(await store.readRun(f.nextLease), {
    callId: "original", stepKey: "original", externalId: "original-job", resourceId: f.sourceId,
    kind: "deconstruction", state: "running", metadata: {},
  });
  expect(result?.state).toBe("cancelled");
  expect(resume).not.toHaveBeenCalled();
});

it("recognizes a saved completion even if a later startup error overwrote the stage", async () => {
  const f = await pausedTask(); const resume = vi.fn();
  fixtures.states.set(f.sourceId, { stage: "failed", hasCompleted: true, paused: false });
  const adapter = new GeneralNovelWorkflowTools(store, attachments, {
    resumeDeconstruction: resume, readDeconstruction: async () => ({ status: "failed", assetCount: 12 }),
  } as unknown as StudioTianwangRuntime);
  const capability = adapter.capabilities(f.nextLease, f.nextInput).find(item => item.tool.name === "tianwang_resume_deconstruction")!;
  await expect(capability.preflight!({ sourceId: f.sourceId })).rejects.toMatchObject({ code: "REPORT_ALREADY_READY" });
  const result = await adapter.observe(await store.readRun(f.nextLease), {
    callId: "original", stepKey: "original", externalId: "original-job", resourceId: f.sourceId,
    kind: "deconstruction", state: "running", metadata: {},
  });
  expect(result?.state).toBe("succeeded");
  expect(resume).not.toHaveBeenCalled();
});

it("settles an externally paused task instead of leaving the conversation waiting forever", async () => {
  const f = await pausedTask();
  const adapter = new GeneralNovelWorkflowTools(store, attachments, {} as StudioTianwangRuntime);
  const run = await store.readRun(f.nextLease);
  const observed = await adapter.observe(run, { callId: "original", stepKey: "original", externalId: "original-job", resourceId: f.sourceId,
    kind: "deconstruction", state: "running", metadata: { trace: f.trace } });
  expect(observed?.state).toBe("cancelled");
  expect(observed?.receipt?.details).toMatchObject({ sourceId: f.sourceId, resumable: true, trace: f.trace });
});

it("binds a persistent book conversation to its owner and restores the original model", async () => {
  const f = await pausedTask();
  const adapter = new GeneralNovelWorkflowTools(store, attachments, {} as StudioTianwangRuntime);
  const first = await adapter.conversation(f.owner, f.sourceId);
  expect(first.sessionId).toBe(f.sessionId);
  expect(await adapter.conversation(f.owner, f.sourceId)).toEqual(first);
  expect(first.model).toEqual(f.nextInput.model);
  await expect(adapter.conversation("another-owner", f.sourceId)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it.each([{ kind: "additionalChapters", count: 10 }, { kind: "remaining" }])("passes the explicit continuation scope to the existing workflow: %j", async scope => {
  const f = await pausedTask(), resume = vi.fn(async () => true);
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { resumeDeconstruction: resume } as unknown as StudioTianwangRuntime);
  const tool = adapter.capabilities(f.nextLease, f.nextInput).find(item => item.tool.name === "tianwang_resume_deconstruction")!.tool;
  const call = await store.prepareTool(f.nextLease, { stepKey: "continue", tool: tool.name, input: { sourceId: f.sourceId, scope }, sideEffect: true });
  await store.startTool(f.nextLease, call.id);
  await tool.execute("continue", { sourceId: f.sourceId, scope });
  expect(resume).toHaveBeenCalledWith(f.sourceId, { ...(scope.kind === "remaining" ? { remaining: true } : { additionalChapters: 10 }), workflowId: "original-job" });
});


it("records selected prompt references before deconstruction dispatch and forwards both lifetimes", async () => {
  const f = await fixture();
  const promptRefs = [{ kind: "prompt-template" as const, id: "deconstruction-opening" }, { kind: "prompt-template-once" as const, id: "style-suspense" }];
  const startSourceDeconstruction = vi.fn(async (input: { sourceId: string; promptRefs?: unknown }) => {
    const run = await store.readRun(f.lease);
    expect((run.checkpoint.externalTasks as any[])[0].metadata.promptRefs).toEqual(promptRefs);
    expect(input.promptRefs).toEqual(promptRefs);
    return { title: "同名小说", chapterCount: 2 };
  });
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { startSourceDeconstruction } as unknown as StudioTianwangRuntime);
  const input = (await store.readRunInputs(f.lease))[0]!.input;
  const tool = adapter.capabilities(f.lease, { ...input, capabilityRefs: promptRefs }).find(item => item.tool.name === "tianwang_deconstruct_source")!.tool;
  const args = { source: { kind: "attachment", id: f.upload.id, revision: 1 }, scope: { kind: "full" } };
  const call = await store.prepareTool(f.lease, { stepKey: "refs", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.lease, call.id);
  await tool.execute("refs", args);
  expect(startSourceDeconstruction).toHaveBeenCalledOnce();
});

it("restores once-only deconstruction references from the original task, not the continuation message", async () => {
  const promptRefs = [{ kind: "prompt-template-once" as const, id: "deconstruction-opening" }];
  const f = await pausedTask(promptRefs), resume = vi.fn(async () => true);
  const adapter = new GeneralNovelWorkflowTools(store, attachments, { resumeDeconstruction: resume } as unknown as StudioTianwangRuntime);
  const tool = adapter.capabilities(f.nextLease, { ...f.nextInput, capabilityRefs: [{ kind: "prompt-template", id: "replacement" }] })
    .find(item => item.tool.name === "tianwang_resume_deconstruction")!.tool;
  const args = { sourceId: f.sourceId, scope: { kind: "remaining" } };
  const call = await store.prepareTool(f.nextLease, { stepKey: "resume-refs", tool: tool.name, input: args, sideEffect: true });
  await store.startTool(f.nextLease, call.id);
  await tool.execute("resume-refs", args);
  expect(resume).toHaveBeenCalledExactlyOnceWith(f.sourceId, { remaining: true, promptRefs, workflowId: "original-job" });
  expect(((await store.readRun(f.nextLease)).checkpoint.externalTasks as any[])[0].metadata.promptRefs).toEqual(promptRefs);
});
