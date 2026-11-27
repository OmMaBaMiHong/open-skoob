import { createHash } from "node:crypto";
import { z } from "zod";
import { createGeneralServicePreviewTools, generalTextResult, GeneralArtifactService, type GeneralServicePreviewInput } from "@skoob/core";
import { GeneralAgentError, GeneralAgentStore, type requirePool, type GeneralRun, type GeneralRunLease, type GeneralExternalTask, type GeneralExternalObservation } from "@skoob/core/db";
import { type GeneralRunnerBackend, RunnerRequestError, type RunnerScope, type RunnerJob, type RunnerPreviewRequest } from "./runner-client.js";
import { WorkspaceCheckpoints } from "./workspace-checkpoints.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const Start = z.object({ workspaceId: Id, expectedRevision: z.number().int().positive(), command: z.string().min(1).max(16000).refine(value => !value.includes("\0")),
  port: z.number().int().min(1).max(65535), entryPath: z.string().max(2048).default("/") }).strict();
function entryPath(value: string) {
  if (!value.startsWith("/") || value.startsWith("//") || /[\\#\x00-\x20\x7f]/.test(value)) throw new GeneralAgentError("INVALID_PREVIEW_PATH", "入口必须是当前服务内的HTTP路径", 400);
  return value;
}
function notFound() { return new GeneralAgentError("PREVIEW_NOT_FOUND", "网页服务不存在或不属于当前会话", 404); }
const terminal = (job: RunnerJob) => Boolean(job.result);

/** A live preview owns a copy of a saved source version. Starting is an external
 * task; HTTP readiness completes that task, while this registry owns its lifetime. */
export class GeneralRunningPreviewService {
  readonly store: GeneralAgentStore;
  readonly artifacts: GeneralArtifactService;
  readonly checkpoints: WorkspaceCheckpoints;
  private reconciling = false;
  constructor(readonly pool: ReturnType<typeof requirePool>, readonly root: string, readonly runner: GeneralRunnerBackend,
    private readonly authorize: (ownerId: string) => Promise<void>) {
    this.store = new GeneralAgentStore(pool); this.artifacts = new GeneralArtifactService(pool, root);
    this.checkpoints = new WorkspaceCheckpoints(pool, root, runner);
  }
  async row(scope: RunnerScope, id: string) {
    Id.parse(id);
    const row = (await this.pool.query("SELECT *, slug AS id FROM agent_running_preview WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [id, scope.ownerId, scope.sessionId])).rows[0];
    if (!row) throw notFound(); return row;
  }
  private async update(id: string, values: { status: string; failure?: unknown; result?: unknown }) {
    await this.pool.query("UPDATE agent_running_preview SET status=$2,failure=COALESCE($3,failure),result=COALESCE($4,result),updated_at=now() WHERE slug=$1",
      [id, values.status, values.failure ?? null, values.result ?? null]);
  }
  capabilities(lease: GeneralRunLease) {
    return createGeneralServicePreviewTools({ preflight: async (name, input) => {
      await this.authorize(lease.ownerId);
      if (name === "workspace_start_preview") {
        const args = Start.parse(input); entryPath(args.entryPath);
        await this.checkpoints.read(lease, args.workspaceId, args.expectedRevision);
      } else await this.row(lease, (input as { serviceId: string }).serviceId);
    }, invoke: async (name, input, callId, signal) => {
      await this.authorize(lease.ownerId); await this.store.readRun(lease); signal?.throwIfAborted();
      if (name === "workspace_start_preview") return this.register(lease, callId, input as GeneralServicePreviewInput<"workspace_start_preview">);
      const { serviceId } = input as { serviceId: string };
      return name === "workspace_stop_preview" ? this.stop(lease, serviceId) : this.describe(lease, serviceId);
    } });
  }
  async register(lease: GeneralRunLease, callId: string, input: GeneralServicePreviewInput<"workspace_start_preview">) {
    const args = Start.parse(input); entryPath(args.entryPath);
    await this.authorize(lease.ownerId); await this.store.readRun(lease);
    const id = `service-${hash([lease.id, callId]).slice(0, 48)}`;
    const old = (await this.pool.query("SELECT *, slug AS id FROM agent_running_preview WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [id, lease.ownerId, lease.sessionId])).rows[0];
    if (old) {
      if (hash([args, old.source_hash]) !== old.input_hash) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一次启动不能更换源版本或命令");
      await this.store.recordExternalTask(lease, { stepKey: callId, kind: "workspace_preview_start", resourceId: id, externalId: id, metadata: { inputHash: old.input_hash } });
      return { status: "waiting_external", serviceId: id, sourceRevision: old.source_revision, summary: "正在恢复原网页启动请求，没有启动第二个服务" };
    }
    const source = (await this.pool.query("SELECT *, slug AS id FROM agent_workspace WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [args.workspaceId, lease.ownerId, lease.sessionId])).rows[0];
    if (!source) throw notFound();
    if (source.revision !== args.expectedRevision) throw new GeneralAgentError("FILE_CHANGED", "源工作区已经改变，请读取后再启动预览");
    const snapshot = await this.checkpoints.read(lease, args.workspaceId, args.expectedRevision);
    const request = { command: args.command, port: args.port, entryPath: args.entryPath };
    const sourceHash = hash(snapshot); const inputHash = hash([args, sourceHash]);
    const inserted = await this.pool.query(`INSERT INTO agent_running_preview
      (slug,owner_id,session_id,run_id,step_key,source_workspace_id,source_revision,source_hash,runner_id,workspace_id,request_id,request,input_hash,status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'starting')
      ON CONFLICT(slug) DO UPDATE SET updated_at=agent_running_preview.updated_at WHERE agent_running_preview.input_hash=EXCLUDED.input_hash RETURNING slug AS id`,
    [id, lease.ownerId, lease.sessionId, lease.id, callId, args.workspaceId, args.expectedRevision, sourceHash, this.runner.identity,
      `preview-${hash(id).slice(0, 48)}`, `serve-${hash(id).slice(0, 48)}`, request, inputHash]);
    if (!inserted.rowCount) throw new GeneralAgentError("IDEMPOTENCY_CONFLICT", "同一次启动不能更换源版本或命令");
    await this.store.recordExternalTask(lease, { stepKey: callId, kind: "workspace_preview_start", resourceId: id, externalId: id, metadata: { inputHash } });
    return { status: "waiting_external", serviceId: id, sourceRevision: args.expectedRevision, summary: "正在从已保存版本启动网页服务，主工作区仍可编辑" };
  }
  private async current(row: any) {
    if (row.runner_id !== this.runner.identity) throw new GeneralAgentError("RUNNER_CHANGED", "原网页服务节点已变化，未重启旧命令");
    const workspace = await this.runner.workspace(rowScope(row), row.workspace_id);
    if (workspace.incarnation !== row.incarnation) throw new GeneralAgentError("WORKSPACE_REPLACED", "原网页服务工作区已更换，未重启旧命令");
    return workspace;
  }
  private async job(row: any) {
    await this.current(row);
    const job = row.job_id ? await this.runner.job(rowScope(row), row.job_id) : (await this.runner.findExecution(rowScope(row), row.workspace_id, row.request_id)).job;
    if (job && (job.workspaceId !== row.workspace_id || job.requestId !== row.request_id || job.baseRevision !== row.source_revision || job.previewPort !== row.request.port)) {
      throw new GeneralAgentError("EXECUTION_CONTEXT_MISMATCH", "网页服务回执与登记请求不一致");
    }
    return job;
  }
  async stop(scope: RunnerScope, id: string) {
    const row = await this.row(scope, id);
    await this.pool.query("UPDATE agent_running_preview SET stop_requested=true,status=CASE WHEN status IN ('stopped','failed') THEN status ELSE 'stopping' END,updated_at=now() WHERE slug=$1", [id]);
    if (row.result) return { serviceId: id, status: row.status, summary: "服务已经结束" };
    if (row.incarnation) {
      await this.current(row);
      const cancelled = await this.runner.cancelExecution(scope, row.workspace_id, row.request_id);
      if (!cancelled.job) {
        const status = row.failure ? "failed" : "stopped";
        await this.update(id, { status });
        return { serviceId: id, status, summary: "已停止尚未执行的服务请求" };
      }
    } else await this.update(id, { status: row.failure ? "failed" : "stopped" });
    return { serviceId: id, status: row.incarnation ? "stopping" : "stopped", summary: row.incarnation ? "已撤销访问，正在停止服务" : "已停止尚未启动的服务" };
  }
  private async settle(row: any, job: RunnerJob) {
    if (!job.result) return;
    await this.checkpoints.persist(rowScope(row), { id: row.workspace_id, revision: job.result.workspaceRevision, incarnation: row.incarnation, activeJobId: null });
    await this.update(row.id, { status: row.failure || (!row.stop_requested && job.result.status !== "succeeded") ? "failed" : "stopped", result: job.result });
  }
  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "workspace_preview_start") return null;
    try { return await this.observeStart(run, task); }
    catch (error) {
      if (error instanceof GeneralAgentError && ["STORAGE_INTEGRITY", "CHECKPOINT_NOT_FOUND"].includes(error.code)) {
        const row = await this.row(run, task.resourceId);
        // No execution is dispatched before the clone incarnation is saved.
        // A missing/corrupt source is a definite startup failure, not a retry loop.
        if (!row.incarnation) {
          const failure = { code: error.code, message: error.message };
          await this.update(row.id, { status: "failed", failure });
          return { state: "failed", summary: "网页服务源版本不可读取，未执行启动命令", receipt: generalTextResult({ status: "failed", serviceId: row.id, error: failure }) };
        }
      }
      if (error instanceof GeneralAgentError && ["RUNNER_CHANGED", "WORKSPACE_REPLACED", "NOT_FOUND"].includes(error.code)) {
        await this.update(task.resourceId, { status: "interrupted", failure: { code: error.code, message: "原服务需要核实，没有重新启动" } });
        return { state: "running", summary: "原网页服务状态需要核实，没有重新启动旧命令" };
      }
      throw error;
    }
  }
  private async observeStart(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation> {
    let row = await this.row(run, task.resourceId);
    if (row.run_id !== run.id || row.step_key !== task.stepKey || row.input_hash !== task.metadata.inputHash) throw new GeneralAgentError("EXECUTION_CONTEXT_MISMATCH", "网页启动记录与原任务不一致");
    if (row.status === "failed" && !row.incarnation) return { state: "failed", summary: "网页服务启动失败，未执行命令",
      receipt: generalTextResult({ status: "failed", serviceId: row.id, error: row.failure }) };
    if (run.cancelRequested || row.stop_requested) {
      await this.stop(run, row.id); row = await this.row(run, row.id);
      const job = row.incarnation ? await this.job(row) : null;
      if (job && !terminal(job)) return { state: "running", summary: "正在停止网页服务" };
      if (job) await this.settle(row, job);
      else await this.update(row.id, { status: row.failure ? "failed" : "stopped" });
      return { state: row.failure ? "failed" : "cancelled", summary: row.failure?.message ?? "网页服务已停止",
        receipt: generalTextResult({ status: row.failure ? "failed" : "cancelled", serviceId: row.id, error: row.failure, result: job?.result }) };
    }
    await this.authorize(run.ownerId); await this.store.assertExternalDispatchActive(run.ownerId, run.id, task.externalId);
    if (row.runner_id !== this.runner.identity) throw new GeneralAgentError("RUNNER_CHANGED", "原网页服务节点已变化");
    if (!row.incarnation) {
      const snapshot = await this.checkpoints.read(run, row.source_workspace_id, row.source_revision);
      if (hash(snapshot) !== row.source_hash) throw new GeneralAgentError("STORAGE_INTEGRITY", "网页服务源版本校验失败");
      const workspace = await this.runner.recover(run, row.workspace_id, { requestId: row.request_id, revision: row.source_revision, snapshot });
      const saved = await this.pool.query("UPDATE agent_running_preview SET incarnation=$2,updated_at=now() WHERE slug=$1 AND (incarnation IS NULL OR incarnation=$2) RETURNING slug AS id", [row.id, workspace.incarnation]);
      if (!saved.rowCount) throw new GeneralAgentError("WORKSPACE_REPLACED", "网页工作区实例已变化");
      row = await this.row(run, row.id);
    }
    await this.current(row);
    await this.pool.query("INSERT INTO agent_workspace(slug,owner_id,session_id,runner_id,status) VALUES($1,$2,$3,$4,'creating') ON CONFLICT(slug) DO NOTHING", [row.workspace_id, run.ownerId, run.sessionId, this.runner.identity]);
    const savedVersion = await this.pool.query("SELECT 1 FROM agent_workspace_version WHERE workspace_id=$1 AND revision=$2", [row.workspace_id, row.source_revision]);
    if (!savedVersion.rowCount) await this.checkpoints.persist(run, { id: row.workspace_id, revision: row.source_revision, incarnation: row.incarnation, activeJobId: null });
    row = await this.row(run, row.id);
    if (row.stop_requested) return this.observeStart(run, task);
    let job = await this.job(row);
    if (!job) {
      await this.store.assertExternalDispatchActive(run.ownerId, run.id, task.externalId);
      try {
        job = await this.runner.execute(run, row.workspace_id, { requestId: row.request_id, expectedRevision: row.source_revision,
          expectedIncarnation: row.incarnation, command: row.request.command, previewPort: row.request.port, ...(this.runner.executionEnvironment === "local" ? {} : { timeoutMs: 600000 }) });
      } catch (error) {
        if (!(error instanceof RunnerRequestError && error.definitive)) throw error;
        if (["NOT_FOUND", "WORKSPACE_REPLACED"].includes(error.code)) throw error;
        await this.update(row.id, { status: "stopping", failure: { code: error.code, message: error.message } });
        await this.stop(run, row.id);
        return this.observeStart(run, task);
      }
    }
    await this.pool.query("UPDATE agent_running_preview SET job_id=$2,updated_at=now() WHERE slug=$1 AND (job_id IS NULL OR job_id=$2)", [row.id, job.id]);
    if (!job.result) await this.pool.query("UPDATE agent_workspace SET status='running',updated_at=now() WHERE slug=$1 AND revision=$2", [row.workspace_id, row.source_revision]);
    row = await this.row(run, row.id);
    if (job.result) {
      await this.update(row.id, { status: "failed", failure: { code: "PREVIEW_EXITED", message: "网页程序在就绪前退出，请查看实际日志后修复" }, result: job.result });
      await this.settle({ ...row, failure: true }, job);
      return { state: "failed", summary: "网页服务启动失败", receipt: generalTextResult({ status: "failed", serviceId: row.id, result: job.result }) };
    }
    if (job.status !== "running") return { state: "running", summary: "正在准备网页服务环境" };
    let probe;
    try { probe = await this.runner.preview(run, job.id, { method: "HEAD", path: row.request.entryPath }); }
    catch (error) { if (error instanceof RunnerRequestError && !error.definitive) return { state: "running", summary: "程序已启动，等待网页入口实际就绪" }; throw error; }
    if (probe.status < 200 || probe.status >= 400) {
      await this.update(row.id, { status: "stopping", failure: { code: "PREVIEW_ENTRY_UNAVAILABLE", message: `网页入口返回HTTP ${probe.status}` } });
      await this.stop(run, row.id); return { state: "running", summary: `网页入口返回HTTP ${probe.status}，正在停止失败服务` };
    }
    row = await this.row(run, row.id);
    if (row.stop_requested) return this.observeStart(run, task);
    const marked = await this.pool.query("UPDATE agent_running_preview SET status='ready',updated_at=now() WHERE slug=$1 AND NOT stop_requested RETURNING slug AS id", [row.id]);
    if (!marked.rowCount) return this.observeStart(run, task);
    const descriptor = { serviceId: row.id, sourceWorkspaceId: row.source_workspace_id, sourceRevision: row.source_revision, sourceHash: row.source_hash, ...row.request };
    const artifact = await this.artifacts.stageExternal(run, task.stepKey, "service-preview", { kind: "code", title: "网页服务预览", filename: "preview-service.json",
      mimeType: "application/json", bytes: Buffer.from(JSON.stringify(descriptor, null, 2)), sourceRefs: [], metadata: { runningPreviewId: row.id } });
    return { state: "succeeded", summary: "网页服务已就绪，主工作区可以继续编辑", artifacts: [artifact],
      receipt: generalTextResult({ status: "succeeded", serviceId: row.id, sourceRevision: row.source_revision, serviceStatus: "ready", summary: "启动步骤完成；服务继续运行，最多600秒，可随时停止",
        artifacts: [{ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }] }) };
  }
  async ready(scope: RunnerScope, id: string) {
    await this.authorize(scope.ownerId); const row = await this.row(scope, id);
    if (row.stop_requested || row.status !== "ready") throw new GeneralAgentError("PREVIEW_NOT_READY", "网页服务尚未就绪或已经停止", 404);
    const origin = (await this.pool.query("SELECT cancel_requested FROM agent_run WHERE slug=$1 AND owner_id=$2", [row.run_id, scope.ownerId])).rows[0];
    if (!origin || origin.cancel_requested) throw notFound();
    const job = await this.job(row);
    if (!job || job.result || job.cancelRequested || job.status !== "running") throw notFound();
    return { row, job };
  }
  async request(scope: RunnerScope, id: string, input: RunnerPreviewRequest) {
    const { job } = await this.ready(scope, id);
    const response = await this.runner.preview(scope, job.id, input);
    // Cancellation may arrive while an HTTP request is in flight. Recheck the
    // originating run as well as the registry before releasing its response.
    await this.ready(scope, id);
    return response;
  }
  async describe(scope: RunnerScope, id: string) {
    await this.authorize(scope.ownerId); const row = await this.row(scope, id);
    const job = row.incarnation ? await this.job(row) : null;
    const status = job?.result ? row.failure || (!row.stop_requested && job.result.status !== "succeeded") ? "failed" : "stopped" : row.stop_requested ? "stopping" : row.status;
    return { serviceId: id, status, sourceWorkspaceId: row.source_workspace_id, sourceRevision: row.source_revision, failure: row.failure,
      result: job?.result ? { status: job.result.status, exitCode: job.result.exitCode, stdout: job.result.stdout, stderr: job.result.stderr, truncated: job.result.truncated, logs: job.result.logs } : null };
  }
  async logs(scope: RunnerScope, id: string, stream: "stdout" | "stderr") {
    await this.authorize(scope.ownerId); const row = await this.row(scope, id); const job = row.incarnation ? await this.job(row) : null;
    if (!job?.result?.logs) throw new GeneralAgentError("LOGS_NOT_READY", "服务退出后才能确认完整日志", 409);
    return this.runner.logs(scope, job.id, stream, job.result.logs[stream]);
  }
  async reconcile() {
    if (this.reconciling) return; this.reconciling = true;
    try {
      const rows = (await this.pool.query("SELECT *, slug AS id FROM agent_running_preview WHERE status IN ('starting','ready','stopping') ORDER BY updated_at LIMIT 30")).rows;
      for (let row of rows) {
        try {
          // Rotate the bounded scan even when a service has no new result.
          await this.pool.query("UPDATE agent_running_preview SET updated_at=clock_timestamp() WHERE slug=$1", [row.id]);
          const run = (await this.pool.query("SELECT cancel_requested,status FROM agent_run WHERE slug=$1 AND owner_id=$2", [row.run_id, row.owner_id])).rows[0];
          let denied = false; try { await this.authorize(row.owner_id); } catch { denied = true; }
          if (!run || run.cancel_requested || denied || row.stop_requested) { await this.stop(rowScope(row), row.id); row = await this.row(rowScope(row), row.id); }
          if (!row.incarnation) continue;
          const job = await this.job(row); if (job?.result) await this.settle(row, job);
        } catch (error) {
          if (error instanceof GeneralAgentError && ["RUNNER_CHANGED", "WORKSPACE_REPLACED", "NOT_FOUND"].includes(error.code)) await this.update(row.id, { status: "interrupted", failure: { code: error.code, message: "原服务需要核实，没有重新启动" } });
        }
      }
    } finally { this.reconciling = false; }
  }
}
function rowScope(row: any): RunnerScope { return { ownerId: row.owner_id, sessionId: row.session_id }; }
