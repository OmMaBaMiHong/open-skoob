import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { GeneralAttachmentService } from "@skoob/core";
import { GeneralAgentStore, pauseDeconstruction, clearDeconstructionPause, claimDeconstructionExecution, readDeconstructionState, readDeconstructionPauseVersion } from "@skoob/core/db";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../test-helpers/pg-store.js";
import { executionModel } from "../execution-model.js";
import { createGeneralAgentRoutes } from "./routes.js";
import { createSourceInteraction } from "./source-interaction.js";
import { GeneralNovelWorkflowTools } from "./workflow-tools.js";
import type { StudioTianwangRuntime } from "../tianwang-runtime.js";

const sourceId = "general-source-interaction-fixture", owner = "source-owner";
const binding = { kind: "source" as const, id: sourceId };
const base = `/api/v1/general-agent/interactions/source/${sourceId}`;
const headers = { "X-Owner": owner, "Content-Type": "application/json" };
const promptRefs = [{ kind: "prompt-template-once", id: "private-craft", version: 3 }];
const pause = vi.fn(pauseDeconstruction), resume = vi.fn(async (id: string, _scope?: Parameters<StudioTianwangRuntime["resumeDeconstruction"]>[1]) => { await clearDeconstructionPause(id);return true; });
let schema: PgCatalogSchema, store: GeneralAgentStore;
const runtime = { pauseDeconstruction: pause, resumeDeconstruction: resume };
const app = () => createGeneralAgentRoutes({ store, attachments: {} as GeneralAttachmentService, notify: vi.fn(),
  identify: async c => ({ userId: c.req.header("X-Owner") ?? null }), interactions: { source: createSourceInteraction(store, runtime) } });
const read = async () => { const response = await app().request(base, { headers });expect(response.status).toBe(200);return response.json(); };
const act = async (kind: "pause" | "resume" | "retry" | "cancel", target: unknown, model?: { service: string; model: string }) => app().request(base + "/actions", {
  method: "POST", headers, body: JSON.stringify({ requestId: randomUUID(), binding, kind, target, model }),
});

describe.runIf(hasCatalogDatabase)("source interaction with real persisted progress and execution locks", () => {
  beforeAll(async () => { schema = await createPgCatalogSchema("source_interaction");store = new GeneralAgentStore(schema.pool); }, 60_000);
  afterAll(async () => { await schema?.cleanup(); });
  beforeEach(async () => {
    vi.clearAllMocks();await schema.truncateAll();
    await schema.pool.query("INSERT INTO tianwang_source(source_id,title,author,source_encoding,original_sha256,canonical_sha256,original_file_name,owner_user_id) VALUES($1,'原拆书','作者','utf-8','raw','canonical','book.txt',$2)",[sourceId,owner]);
    await schema.pool.query("INSERT INTO book_catalog(slug,title,stage,deconstruction_status,stage_done,stage_total,book_chapters,scope_chapters) VALUES($1,'原拆书','outlining','in_progress',3,13,100,13)",[sourceId]);
  });

  it("returns the real row revision and cooperative stopping, then resumes showing the original progress", async () => {
    const before = await read();
    const version = (await schema.pool.query("SELECT (extract(epoch FROM updated_at)*1000000)::bigint AS revision FROM book_catalog WHERE slug=$1",[sourceId])).rows[0].revision;
    expect(before.target).toEqual({ workflowId: sourceId, version: Number(version), stepId: "outlining" });
    expect(before.status).toBe("running");expect((await read()).target.version).toBe(before.target.version);
    const lease = await claimDeconstructionExecution(sourceId);expect(lease).not.toBeNull();
    try {
      await schema.pool.query("UPDATE book_catalog SET stage_done=4 WHERE slug=$1",[sourceId]);
      const response = await act("pause",before.target);expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "stopping", running: true });
      expect(pause).toHaveBeenCalledExactlyOnceWith(sourceId);
      expect(await readDeconstructionState(sourceId)).toMatchObject({ stage:"outlining",paused:true,stageDone:4,scopeChapters:13,bookChapters:100 });
    } finally { await lease!.release(); }
    expect(await read()).toMatchObject({ status:"paused",running:false,actions:[{kind:"resume",label:"继续生成",modelSelection:"current"}] });
  });

  it.each(["failed", "ready"])("allows only active repair to pause a saved %s book and preserves its facts", async stage => {
    await schema.pool.query("UPDATE tianwang_source SET chapter_count=100 WHERE source_id=$1", [sourceId]);
    const { rows: [asset] } = await schema.pool.query(
      "INSERT INTO asset(type,slug,title,graph_id) VALUES('book',$1,'原拆书',$1) RETURNING id", [sourceId]);
    await schema.pool.query(`UPDATE book_catalog SET stage=$2,deconstruction_status=$2,paused_at=NULL,
      graph_id=$1,asset_id=$3,source_blob_key='fixture/book.txt',
      failed_stage=CASE WHEN $2='failed' THEN 'chaptering' ELSE NULL END,
      failed_reason=CASE WHEN $2='failed' THEN 'provider failure' ELSE NULL END,
      book_chapters=100,scope_chapters=100,audit_report='{"passed":true}',
      deconstructed_at=CASE WHEN $2='ready' THEN now() ELSE NULL END WHERE slug=$1`, [sourceId, stage, asset.id]);
    const saved = (await schema.pool.query("SELECT deconstructed_at,audit_report FROM book_catalog WHERE slug=$1", [sourceId])).rows[0];
    expect(await pauseDeconstruction(sourceId)).toBe(false);
    const lease = await claimDeconstructionExecution(sourceId);
    try {
      expect(await read()).toMatchObject({ status: "running", running: true });
      expect(await pauseDeconstruction(sourceId)).toBe(true);
      expect(await read()).toMatchObject({ status: "stopping", running: true });
      const originalPause = await readDeconstructionPauseVersion(sourceId);
      await schema.pool.query("UPDATE book_catalog SET paused_at=paused_at+interval '1 microsecond' WHERE slug=$1", [sourceId]);
      const newerPause = await readDeconstructionPauseVersion(sourceId);
      expect(newerPause).not.toBe(originalPause);
      await clearDeconstructionPause(sourceId, { preserveCompletion: true, expectedPauseVersion: originalPause });
      expect(await readDeconstructionPauseVersion(sourceId)).toBe(newerPause);
      await clearDeconstructionPause(sourceId, { preserveCompletion: true, expectedPauseVersion: newerPause });
      expect((await schema.pool.query("SELECT stage,deconstructed_at,audit_report,paused_at FROM book_catalog WHERE slug=$1", [sourceId])).rows[0])
        .toMatchObject({ stage, ...saved, paused_at: null });
    } finally { await lease!.release(); }
    expect(await read()).toMatchObject({ status: stage === "ready" ? "succeeded" : "failed", running: false,
      ...(stage === "failed" ? { message: "生成失败 · 纪事师" } : {}) });
  });

  it("uses the current selected model and original workflow/prompt references without expanding scope or recreating a run", async () => {
    const { sessionId } = await store.createSession(owner,randomUUID());
    const { runId } = await store.submitMessage(owner,{ messageId:randomUUID(),sessionId,parts:[{type:"text",text:"原来的试拆13章"}],model:{service:"old-service",model:"old-model"},selectedSkillAssetIds:[],selectedAgentAssetIds:[],capabilityRefs:[],creationStrategy:"fast" });
    const lease = (await store.claimRun(runId,"source-fixture",60_000))!;
    const call=await store.prepareTool(lease,{stepKey:"deconstruct",tool:"tianwang_deconstruct_source",input:{},sideEffect:true});
    await store.startTool(lease,call.id);
    await store.recordExternalTask(lease,{stepKey:"deconstruct",kind:"deconstruction",externalId:"original-source-execution",resourceId:sourceId,metadata:{model:{service:"old-service",model:"old-model"},promptRefs}});
    await pauseDeconstruction(sourceId);
    const before = await read(), selected = { service:"selected-service",model:"selected-model" };
    resume.mockImplementationOnce(async (id, scope) => {
      expect(executionModel(owner)).toEqual(selected);
      expect(scope).toEqual({workflowId:"original-source-execution",promptRefs});
      expect(scope).not.toHaveProperty("remaining");expect(scope).not.toHaveProperty("chapterNumbers");
      await clearDeconstructionPause(id);return true;
    });
    const response = await act("resume",before.target,selected);expect(response.status).toBe(200);
    expect((await response.json()).status).toBe("running");expect(resume).toHaveBeenCalledTimes(1);
    expect(executionModel(owner)).toBeUndefined();
    expect(await readDeconstructionState(sourceId)).toMatchObject({stageDone:3,stageTotal:13,scopeChapters:13,bookChapters:100});
    expect((await schema.pool.query("SELECT slug FROM agent_run")).rows).toEqual([{slug:runId}]);
    const tools = new GeneralNovelWorkflowTools(store,{} as GeneralAttachmentService,runtime as StudioTianwangRuntime);
    const conversation = await tools.conversation(owner,sourceId);
    expect(conversation).toEqual({sessionId,model:{service:"old-service",model:"old-model"}});
    expect(await store.interactionSession(owner,binding)).toBe(sessionId);
  });

  it("does not reinterpret unsupported cancel as resume or change persisted source progress", async () => {
    const before = await read(), saved = await readDeconstructionState(sourceId);
    const response = await act("cancel", before.target);
    expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: { code: "INTERACTION_UNAVAILABLE" } });
    expect(resume).not.toHaveBeenCalled(); expect(pause).not.toHaveBeenCalled();
    expect(await readDeconstructionState(sourceId)).toEqual(saved);
  });

  it("retries legacy source tasks through their saved runtime context and preserves a busy executor's refusal", async () => {
    await pauseDeconstruction(sourceId);const before = await read();
    expect((await act("retry",before.target,{service:"chosen",model:"chosen"})).status).toBe(200);
    expect(resume).toHaveBeenCalledExactlyOnceWith(sourceId,undefined);
    resume.mockResolvedValueOnce(false);
    const busy = await act("resume",before.target);expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({error:{code:"DECONSTRUCTION_BUSY"}});
  });

  it("keeps the original owner, deleted-record and template-only mutation rules", async () => {
    const before = await read();
    expect((await app().request(base,{headers:{"X-Owner":"stranger"}})).status).toBe(404);
    await schema.pool.query("UPDATE book_catalog SET template_only=true WHERE slug=$1",[sourceId]);
    const template = await act("resume",before.target);expect(template.status).toBe(409);expect(await template.json()).toMatchObject({error:{code:"TEMPLATE_ONLY"}});
    await schema.pool.query("UPDATE book_catalog SET template_only=false WHERE slug=$1",[sourceId]);
    await schema.pool.query("INSERT INTO deconstruction_record_lifecycle(slug,deleted_at,owner_user_id) VALUES($1,now(),$2)",[sourceId,owner]);
    const deleted = await act("resume",before.target);expect(deleted.status).toBe(409);
    expect(await deleted.json()).toMatchObject({error:{code:"RECORD_DELETED"}});
    expect(resume).not.toHaveBeenCalled();expect(pause).not.toHaveBeenCalled();
  });
});
