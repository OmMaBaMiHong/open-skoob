import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";
import { createGeneralWorkspaceTools, generalTextResult, GeneralArtifactService, GeneralAttachmentService,
  type GeneralWorkspaceInput, type GeneralWorkspaceTool } from "@skoob/core";
import { GeneralAgentStore, GeneralAgentError, type requirePool, type GeneralRun, type GeneralRunLease,
  type GeneralExternalTask, type GeneralExternalObservation, type StoredGeneralArtifact } from "@skoob/core/db";
import { type GeneralRunnerBackend, RunnerRequestError, createRunnerLspCommand, type RunnerScope, type RunnerWorkspace, type RunnerExecutionInput } from "./runner-client.js";
import { WorkspaceCheckpoints } from "./workspace-checkpoints.js";

const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const Request = z.object({ requestId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), expectedRevision: z.number().int().positive(),
  expectedIncarnation: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  command: z.string().min(1).max(16000), timeoutMs: z.number().int().min(100).max(600000).optional() }).strict();
function utf8(bytes: Uint8Array) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new GeneralAgentError("BINARY_FILE", "此文件不是UTF-8文本，请使用原件或对应的媒体工具"); }
}
function fileInfo(path: string, bytes: Uint8Array) {
  const extension = extname(path).toLowerCase();
  const code = [".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".css", ".sh", ".json", ".sql", ".yaml", ".yml"].includes(extension);
  let text = false; try { utf8(bytes); text = true; } catch { /* Export binary as a download. */ }
  return { kind: code && text ? "code" as const : "file" as const,
    mimeType: text ? extension === ".html" ? "text/html" : extension === ".json" ? "application/json" : "text/plain" : "application/octet-stream" };
}
function publicRef(artifact: StoredGeneralArtifact) { return { id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }; }

/** Workspace ownership comes only from the lease. Runner request identities survive
 * lost responses; a recorded external task is reconciled before any new execution. */
export class GeneralWorkspaceService {
  readonly store: GeneralAgentStore;
  readonly artifacts: GeneralArtifactService;
  readonly attachments: GeneralAttachmentService;
  readonly checkpoints: WorkspaceCheckpoints;
  constructor(readonly pool: ReturnType<typeof requirePool>, readonly root: string, readonly runner: GeneralRunnerBackend,
    private readonly authorize: (ownerId: string) => Promise<void>) {
    this.store = new GeneralAgentStore(pool); this.artifacts = new GeneralArtifactService(pool, root);
    this.attachments = new GeneralAttachmentService(pool, root);
    this.checkpoints = new WorkspaceCheckpoints(pool, root, runner);
  }
  workspaceId(scope: RunnerScope) { return `ws-${hash(JSON.stringify([scope.ownerId, scope.sessionId])).slice(0, 48)}`; }
  private requestId(run: GeneralRun, callId: string) { return `request-${hash(JSON.stringify([run.id, callId])).slice(0, 48)}`; }
  private async row(scope: RunnerScope, id: string, allowRunnerChange = false) {
    if (id !== this.workspaceId(scope)) throw new GeneralAgentError("NOT_FOUND", "工作区不属于当前会话", 404);
    const result = await this.pool.query("SELECT *, slug AS id FROM agent_workspace WHERE slug=$1 AND owner_id=$2 AND session_id=$3", [id, scope.ownerId, scope.sessionId]);
    const row = result.rows[0];
    if (row && !allowRunnerChange && row.runner_id !== this.runner.identity) throw new GeneralAgentError("RUNNER_CHANGED", "工作区执行节点已变化，请用workspace_recover恢复已保存快照");
    return row;
  }
  private async current(scope: RunnerScope, id: string, signal?: AbortSignal) {
    const row = await this.row(scope, id); const workspace = await this.runner.workspace(scope, id, signal);
    if (row?.manifest_ref.runnerIncarnation && row.manifest_ref.runnerIncarnation !== workspace.incarnation) {
      throw new GeneralAgentError("WORKSPACE_REPLACED", "原工作区已丢失或更换，请先恢复已保存快照");
    }
    return workspace;
  }
  private unavailable(error: unknown) {
    return error instanceof GeneralAgentError && ["RUNNER_CHANGED", "WORKSPACE_REPLACED", "NOT_FOUND", "RUNNER_UNAVAILABLE"].includes(error.code);
  }
  private async snapshot(scope: RunnerScope, workspace: RunnerWorkspace, revision: number, signal?: AbortSignal) {
    try { return await this.runner.snapshot(scope, workspace.id, revision, signal, workspace.incarnation); }
    catch (error) { if (!(error instanceof RunnerRequestError && error.code === "NOT_FOUND")) throw error; }
    return this.checkpoints.read(scope, workspace.id, revision);
  }
  private async ensure(lease: GeneralRunLease, id: string, signal?: AbortSignal) {
    const existing = await this.row(lease, id);
    if (existing?.status !== "creating" && existing) return this.current(lease, id, signal);
    await this.store.readRun(lease);
    await this.pool.query(`INSERT INTO agent_workspace(slug,owner_id,session_id,runner_id,status) VALUES($1,$2,$3,$4,'creating')
      ON CONFLICT(slug) DO NOTHING`, [id, lease.ownerId, lease.sessionId, this.runner.identity]);
    await this.row(lease, id);
    const workspace = await this.runner.create(lease, id, signal);
    await this.persist(lease, workspace, signal);
    return workspace;
  }
  private async persist(scope: RunnerScope, workspace: RunnerWorkspace, signal?: AbortSignal) {
    if (!await this.row(scope, workspace.id)) throw new GeneralAgentError("NOT_FOUND", "工作区尚未登记", 404);
    return this.checkpoints.persist(scope, workspace, signal);
  }

  capabilities(lease: GeneralRunLease) {
    const staged = new Map<string, StoredGeneralArtifact[]>();
    return createGeneralWorkspaceTools({ preflight: async (name, input) => {
      await this.authorize(lease.ownerId);
      if (name !== "workspace_list") await this.row(lease, (input as { workspaceId: string }).workspaceId, ["workspace_read", "workspace_recover"].includes(name));
      if (name === "workspace_import") {
        const { source, format } = input as GeneralWorkspaceInput<"workspace_import">;
        if (source.kind === "attachment") {
          const attachment = await this.attachments.get(lease.ownerId, lease.sessionId, source.id, source.revision);
          if (format === "text" && attachment.status !== "ready") throw new GeneralAgentError("RESOURCE_NOT_READY", "附件正文尚未解析完成");
          if (format === "text" && attachment.kind === "image") throw new GeneralAgentError("IMAGE_REQUIRES_VISION", "图片需要使用original导入，文字识别请使用视觉工具");
        } else await this.store.readArtifact(lease.ownerId, source.id, source.revision, lease.sessionId);
      }
    }, artifacts: async callId => staged.get(callId) ?? [],
      invoke: async (name, input, callId, signal) => {
        await this.authorize(lease.ownerId); await this.store.readRun(lease); signal?.throwIfAborted();
        try { return await this.invoke(lease, name, input, callId, staged, signal); }
        catch (error) {
          // The runner guarantees a rejected request had no effect; uncertain transport
          // failures remain in the ledger and must reuse their original request identity.
          if (error instanceof RunnerRequestError && error.definitive) return { status: "failed", code: error.code, message: error.message };
          if (error instanceof GeneralAgentError && ["BINARY_FILE", "RESOURCE_LIMIT", "RESOURCE_NOT_READY", "IMAGE_REQUIRES_VISION", "WORKSPACE_BUSY", "FILE_CHANGED", "WORKSPACE_REPLACED", "CHECKPOINT_NOT_FOUND", "STORAGE_INTEGRITY"].includes(error.code)) {
            return { status: "failed", code: error.code, message: error.message };
          }
          throw error;
        }
      } });
  }
  private async invoke<N extends GeneralWorkspaceTool>(lease: GeneralRunLease, name: N, input: GeneralWorkspaceInput<N>, callId: string,
    staged: Map<string, StoredGeneralArtifact[]>, signal?: AbortSignal): Promise<unknown> {
    if (name === "workspace_list") {
      const id = this.workspaceId(lease); const row = await this.row(lease, id, true);
      if (!row) return { workspaceId: id, revision: 1, files: [], activeJobId: null, initialized: false };
      try {
        const current = await this.current(lease, id, signal); const workspace = await this.runner.list(lease, id, undefined, signal, current.incarnation);
        return { ...workspace, workspaceId: id, initialized: true, recoveryRequired: false };
      } catch (error) {
        if (!this.unavailable(error)) throw error;
        const snapshot = await this.checkpoints.read(lease, id, row.revision);
        return { workspaceId: id, revision: row.revision, files: snapshot.files.map(({ data: _, ...file }) => file), initialized: true,
          recoveryRequired: true, summary: "执行节点不可用或已更换，当前展示最后保存的文件；恢复工作区后才能继续执行" };
      }
    }
    const id = (input as { workspaceId: string }).workspaceId;
    const row = await this.row(lease, id, ["workspace_read", "workspace_recover"].includes(name));
    if (name === "workspace_recover") {
      const args = input as GeneralWorkspaceInput<"workspace_recover">;
      const workspace = await this.checkpoints.recover(lease, id, args.expectedRevision, callId, signal);
      return { status: "succeeded", workspaceId: id, revision: workspace.revision, recovered: true, summary: "已从持久快照恢复代码文件，旧命令没有重新执行" };
    }
    if (name === "workspace_read") {
      const args = input as GeneralWorkspaceInput<"workspace_read">;
      let revision = args.revision ?? row?.revision; let file; let fromCheckpoint = false;
      try { const workspace = await this.current(lease, id, signal); revision = args.revision ?? workspace.revision; file = await this.runner.read(lease, id, args.path, revision, signal, workspace.incarnation); }
      catch (error) { if (!this.unavailable(error) || !row) throw error; file = (await this.checkpoints.read(lease, id, revision)).files.find(file => file.path === args.path); fromCheckpoint = true; }
      if (!file) throw new GeneralAgentError("NOT_FOUND", "指定版本中没有这个文件", 404);
      const characters = Array.from(utf8(Buffer.from(file.data, "base64"))); const cursor = args.cursor ?? 0;
      const end = Math.min(cursor + (args.maxChars ?? 12000), characters.length);
      return { workspaceId: id, revision, path: file.path, sha256: file.sha256, byteLength: file.byteLength, fromCheckpoint,
        text: characters.slice(cursor, end).join(""), cursor, nextCursor: end < characters.length ? end : null, truncated: end < characters.length };
    }
    const current = await this.ensure(lease, id, signal);
    const requestId = this.requestId(lease, callId);
    if (name === "workspace_exec" || name === "workspace_lsp") {
      const args = name === "workspace_lsp" ? (() => {
        const { workspaceId: _, expectedRevision, ...lsp } = input as GeneralWorkspaceInput<"workspace_lsp">;
        return { expectedRevision, command: createRunnerLspCommand(lsp), timeoutMs: 30000 };
      })() : input as GeneralWorkspaceInput<"workspace_exec">;
      const request = Request.parse({ requestId, expectedRevision: args.expectedRevision, expectedIncarnation: current.incarnation, command: args.command, ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }) });
      await this.store.recordExternalTask(lease, { stepKey: callId, kind: "workspace_exec", resourceId: id, externalId: requestId,
        metadata: { runnerIdentity: this.runner.identity, request, tool: name } });
      // Reconciliation performs the dispatch after the worker has durably yielded.
      // This closes the record-before-POST crash window using the same request ID.
      return { status: "waiting_external", workspaceId: id, requestId, summary: "代码任务已排队，正在等待执行回执" };
    }
    let workspace: RunnerWorkspace;
    if (name === "workspace_restore") {
      const args = input as GeneralWorkspaceInput<"workspace_restore">;
      workspace = await this.runner.restore(lease, id, { requestId, expectedRevision: args.expectedRevision, expectedIncarnation: current.incarnation,
        snapshot: await this.snapshot(lease, current, args.sourceRevision, signal) }, signal);
    } else if (name === "workspace_patch") {
      const { workspaceId: _, ...args } = input as GeneralWorkspaceInput<"workspace_patch">;
      workspace = await this.runner.patch(lease, id, { ...args, requestId, expectedIncarnation: current.incarnation }, signal);
    } else {
      const args = input as GeneralWorkspaceInput<"workspace_write"> | GeneralWorkspaceInput<"workspace_import">;
      let bytes: Uint8Array;
      if ("source" in args) {
        if (args.source.kind === "artifact") bytes = (await this.artifacts.read(lease.ownerId, lease.sessionId, args.source.id, args.source.revision)).bytes;
        else if (args.format === "original") bytes = (await this.attachments.original(lease.ownerId, lease.sessionId, args.source.id, args.source.revision)).bytes;
        else {
          const pieces: Buffer[] = []; let cursor = 0; let size = 0;
          while (true) {
            signal?.throwIfAborted();
            const part = await this.attachments.read(lease.ownerId, lease.sessionId, { attachmentId: args.source.id, revision: args.source.revision, cursor, maxChars: 24000 });
            const piece = Buffer.from(part.text); size += piece.length;
            if (size > 8 * 1024 * 1024) throw new GeneralAgentError("RESOURCE_LIMIT", "导入文件超过8 MiB限制");
            pieces.push(piece); if (part.nextCursor === null) break; cursor = part.nextCursor;
          }
          bytes = Buffer.concat(pieces);
        }
        if (args.format === "text") utf8(bytes);
      } else bytes = Buffer.from(args.content);
      workspace = await this.runner.write(lease, id, { requestId, expectedRevision: args.expectedRevision, expectedIncarnation: current.incarnation, path: args.path, expectedHash: args.expectedHash, data: Buffer.from(bytes).toString("base64") }, signal);
    }
    const snapshot = await this.persist(lease, workspace, signal);
    if (name === "workspace_write" || name === "workspace_patch") {
      const path = (input as { path: string }).path; const file = snapshot.files.find(file => file.path === path)!; const bytes = Buffer.from(file.data, "base64");
      const artifact = await this.artifacts.stage(lease, callId, { ...fileInfo(path, bytes), title: path, filename: basename(path), bytes, sourceRefs: [],
        metadata: { workspaceId: id, workspaceRevision: workspace.revision, path, sha256: file.sha256 } });
      staged.set(callId, [artifact]);
    }
    return { status: "succeeded", workspaceId: id, revision: workspace.revision, files: snapshot.files.map(({ data: _, ...file }) => file), artifacts: (staged.get(callId) ?? []).map(publicRef) };
  }

  async observe(run: GeneralRun, task: GeneralExternalTask): Promise<GeneralExternalObservation | null> {
    if (task.kind !== "workspace_exec") return null;
    const uncertain = (): GeneralExternalObservation => ({ state: "running", summary: "原代码任务结果待核实，执行节点或工作区已变化；没有重跑旧命令" });
    const row = await this.row(run, task.resourceId, true);
    if (!row) throw new GeneralAgentError("NOT_FOUND", "外部任务工作区尚未登记", 404);
    if (row.runner_id !== this.runner.identity || task.metadata.runnerIdentity !== this.runner.identity || !(task.metadata.request as Record<string, unknown>)?.expectedIncarnation) return uncertain();
    const request: RunnerExecutionInput = Request.parse(task.metadata.request);
    if (request.requestId !== task.externalId) throw new GeneralAgentError("EXECUTION_CONTEXT_MISSING", "执行请求编号与任务记录不一致");
    try { if ((await this.current(run, task.resourceId)).incarnation !== request.expectedIncarnation) return uncertain(); }
    catch (error) { if (this.unavailable(error)) return uncertain(); throw error; }
    let job;
    if (run.cancelRequested) {
      // Recording this tombstone is required even when GET currently finds no job:
      // a delayed POST must not start after the conversation says it stopped.
      const cancelled = await this.runner.cancelExecution(run, task.resourceId, task.externalId);
      if (!cancelled.job) return { state: "cancelled", summary: "已停止尚未开始的代码任务", receipt: generalTextResult({ status: "cancelled", requestId: task.externalId }) };
      job = cancelled.job;
    } else {
      job = (await this.runner.findExecution(run, task.resourceId, task.externalId)).job;
      if (!job) {
        await this.authorize(run.ownerId);
        await this.store.assertExternalDispatchActive(run.ownerId, run.id, task.externalId);
        try { job = await this.runner.execute(run, task.resourceId, request); }
        catch (error) {
          if (error instanceof RunnerRequestError && ["WORKSPACE_REPLACED", "NOT_FOUND"].includes(error.code)) return uncertain();
          if (error instanceof RunnerRequestError && error.definitive) return { state: "failed", summary: error.message,
            receipt: generalTextResult({ status: "failed", code: error.code, message: error.message, requestId: task.externalId }) };
          throw error;
        }
      }
    }
    if (job.workspaceId !== task.resourceId || job.requestId !== task.externalId || job.baseRevision !== request.expectedRevision) {
      throw new GeneralAgentError("EXECUTION_CONTEXT_MISMATCH", "执行回执与原始工作区请求不匹配");
    }
    if (!job.result) {
      const summary = run.cancelRequested ? "正在停止代码执行" : job.status === "interrupted" ? "代码执行结果待核实，已暂停自动重跑"
        : job.error ? "暂时无法确认执行环境或任务状态，正在查询原任务" : job.status === "queued" ? "代码任务已排队"
          : job.status === "preparing" ? "正在准备代码执行环境" : job.status === "start_requested" ? "正在确认代码是否启动" : "代码正在执行";
      return { state: "running", summary };
    }
    const result = job.result;
    const workspace = { id: task.resourceId, revision: result.workspaceRevision, incarnation: request.expectedIncarnation!, activeJobId: null };
    const current = await this.persist(run, workspace);
    const before = await this.runner.snapshot(run, task.resourceId, job.baseRevision, undefined, workspace.incarnation);
    const old = new Map(before.files.map(file => [file.path, file.sha256]));
    const artifacts: StoredGeneralArtifact[] = [];
    for (const file of current.files) {
      if (old.get(file.path) === file.sha256) continue;
      const bytes = Buffer.from(file.data, "base64");
      artifacts.push(await this.artifacts.stageExternal(run, task.stepKey, `file-${hash(file.path)}`, {
        ...fileInfo(file.path, bytes), title: file.path, filename: basename(file.path), bytes, sourceRefs: [],
        metadata: { workspaceId: task.resourceId, workspaceRevision: result.workspaceRevision, path: file.path, sha256: file.sha256, executionStatus: result.status, partial: result.status !== "succeeded" },
      }));
    }
    if (result.logs) for (const stream of ["stdout", "stderr"] as const) {
      const bytes = await this.runner.logs(run, job.id, stream, result.logs[stream]);
      artifacts.push(await this.artifacts.stageExternal(run, task.stepKey, `log-${stream}`, { kind: "file", title: `${stream}.log`, filename: `${stream}.log`, mimeType: "application/octet-stream", bytes, sourceRefs: [],
        metadata: { workspaceId: task.resourceId, jobId: job.id, stream, executionStatus: result.status, retentionBytes: result.logs.retentionBytes,
          complete: result.logs.complete, limitExceeded: result.logs.limitExceeded } }));
    }
    const state = result.status === "succeeded" ? "succeeded" : result.status === "cancelled" ? "cancelled" : "failed";
    return { state, summary: state === "succeeded" ? "代码运行完成，输出文件已保存" : state === "cancelled" ? "代码已停止，已保存可用输出" : "代码运行失败，请查看日志后修正",
      artifacts, receipt: generalTextResult({ ...result, workspaceId: task.resourceId, requestId: task.externalId, jobId: job.id, artifacts: artifacts.map(publicRef),
        removedFiles: before.files.filter(file => !current.files.some(after => after.path === file.path)).map(file => file.path) }) };
  }
}
