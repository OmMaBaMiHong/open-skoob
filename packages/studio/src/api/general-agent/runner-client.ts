import { createHash } from "node:crypto";
import { z } from "zod";
import { GeneralAgentError } from "@skoob/core/db";

const Id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const Revision = z.number().int().positive();
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const FilePath = z.string().min(1).max(512).refine(path => !/[\\:\x00-\x1f\x7f]/.test(path) && path.split("/").length <= 16 && path.split("/").every(part => part && part !== "." && part !== ".."));
const FileRef = z.object({ path: FilePath, sha256: Sha, byteLength: z.number().int().min(0).max(8 * 1024 * 1024), executable: z.boolean() });
const FileContent = FileRef.extend({ data: z.string().max(Math.ceil(8 * 1024 * 1024 / 3) * 4) }).superRefine((file, ctx) => {
  const bytes = Buffer.from(file.data, "base64");
  if (bytes.toString("base64") !== file.data || bytes.length !== file.byteLength || createHash("sha256").update(bytes).digest("hex") !== file.sha256) ctx.addIssue({ code: "custom", message: "File integrity check failed" });
});
const Workspace = z.object({ id: Id, revision: Revision, incarnation: Id, activeJobId: Id.nullable() });
const Snapshot = z.object({ version: z.literal(1), files: z.array(FileContent).max(256), byteLength: z.number().int().min(0).max(64 * 1024 * 1024) }).superRefine((snapshot, ctx) => {
  if (snapshot.files.reduce((sum, file) => sum + file.byteLength, 0) !== snapshot.byteLength || new Set(snapshot.files.map(file => file.path)).size !== snapshot.files.length) ctx.addIssue({ code: "custom", message: "Snapshot integrity check failed" });
});
const ErrorInfo = z.object({ code: z.string(), message: z.string() });
const Terminal = z.enum(["succeeded", "failed", "cancelled", "timed_out"]);
const LogRef = z.object({ sha256: Sha, byteLength: z.number().int().nonnegative().max(64 * 1024 * 1024) });
const ExecutionResult = z.object({ status: Terminal, exitCode: z.number().int().nullable(), stdout: z.string().max(100000), stderr: z.string().max(100000),
  truncated: z.boolean(), files: z.array(FileRef).max(256), workspaceRevision: Revision, imageId: z.string().optional(), oomKilled: z.boolean().optional(), dependencyLockHash: Sha.optional(), error: ErrorInfo.optional(),
  logs: z.object({ stdout: LogRef, stderr: LogRef, retentionBytes: z.number().int().positive(),
    complete: z.boolean().default(false), limitExceeded: z.boolean().default(false) }).optional() });
const Job = z.object({ id: Id, workspaceId: Id, requestId: Id, baseRevision: Revision,
  status: z.enum(["queued", "preparing", "start_requested", "running", "interrupted", "succeeded", "failed", "cancelled", "timed_out"]),
  cancelRequested: z.boolean(), result: ExecutionResult.optional(), error: ErrorInfo.optional(), previewPort: z.number().int().min(1).max(65535).optional(),
}).superRefine((job, ctx) => {
  if (Terminal.safeParse(job.status).success && job.result?.status !== job.status) ctx.addIssue({ code: "custom", message: "Terminal execution requires its matching receipt" });
});
export type RunnerScope = { ownerId: string; sessionId: string };
export type RunnerWorkspace = z.infer<typeof Workspace>;
export type RunnerFile = z.infer<typeof FileContent>;
export type RunnerSnapshot = z.infer<typeof Snapshot>;
export type RunnerJob = z.infer<typeof Job>;
export type RunnerExecutionInput = { requestId: string; expectedRevision: number; expectedIncarnation?: string; command: string; timeoutMs?: number; previewPort?: number };
const LspInput = z.object({ action: z.enum(["status", "diagnostics", "hover", "definition", "references", "symbols", "rename", "code_actions"]),
  path: FilePath.optional(), line: z.number().int().nonnegative().optional(), character: z.number().int().nonnegative().optional(),
  endLine: z.number().int().nonnegative().optional(), endCharacter: z.number().int().nonnegative().optional(),
  query: z.string().max(1000).optional(), newName: z.string().trim().min(1).max(256).optional(), apply: z.boolean().optional(), actionId: Sha.optional(),
}).strict().superRefine((input, ctx) => {
  if (input.action !== "status" && !input.path) ctx.addIssue({ code: "custom", message: "LSP path is required" });
  if (["hover", "definition", "references", "rename", "code_actions"].includes(input.action) && (input.line === undefined || input.character === undefined)) ctx.addIssue({ code: "custom", message: "LSP position is required" });
  if (input.action === "rename" && !input.newName) ctx.addIssue({ code: "custom", message: "LSP newName is required" });
  if ((input.endLine === undefined) !== (input.endCharacter === undefined)) ctx.addIssue({ code: "custom", message: "LSP range requires both end coordinates" });
  if (input.apply && (!["rename", "code_actions"].includes(input.action) || input.action === "code_actions" && !input.actionId)) ctx.addIssue({ code: "custom", message: "LSP application requires rename or a selected code action" });
});
/** Fixed image program + base64 data. No caller-controlled executable or shell interpolation. */
export function createRunnerLspCommand(input: unknown) {
  return `node /opt/runner/lsp-command.mjs '${Buffer.from(JSON.stringify(LspInput.parse(input))).toString("base64")}'`;
}
export type RunnerPreviewRequest = { method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"; path: string; headers?: Record<string, string>; body?: string };
const PreviewHeader = z.string().max(4096).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const PreviewResponse = z.object({ status: z.number().int().min(200).max(599), headers: z.object({ "content-type": PreviewHeader.optional(), location: PreviewHeader.optional(),
  etag: PreviewHeader.optional(), "last-modified": PreviewHeader.optional(), "content-range": PreviewHeader.optional(), "accept-ranges": PreviewHeader.optional() }).strict(),
  body: z.string().max(Math.ceil(8 * 1024 * 1024 / 3) * 4),
}).strict().superRefine((value, context) => {
  const bytes = Buffer.from(value.body, "base64");
  if (bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== value.body) context.addIssue({ code: "custom", message: "Preview bytes are invalid" });
});
export function verifyRunnerSnapshot(value: unknown): RunnerSnapshot { return Snapshot.parse(value); }

const messages: Record<string, string> = {
  NOT_FOUND: "执行资源不存在或不属于本会话", WORKSPACE_BUSY: "代码仍在运行或等待核实，请先停止任务", FILE_CHANGED: "工作区已有新版本，请读取后再修改",
  WORKSPACE_REPLACED: "执行节点中的工作区已更换，旧请求不能重放到新工作区",
  IDEMPOTENCY_CONFLICT: "同一请求编号不能更换参数", INVALID_PATH: "文件路径必须位于当前工作区", UNSAFE_FILE: "文件未通过工作区导出校验",
  INVALID_HASH: "写入需要文件的当前hash", INVALID_PATCH: "补丁需要UTF-8文本和明确的替换内容", PATCH_AMBIGUOUS: "补丁原文必须恰好匹配一次",
  RESOURCE_LIMIT: "工作区文件或请求超过执行服务限制", INVALID_REVISION: "需要有效的工作区版本", WORKSPACE_NOT_EMPTY: "节点恢复不能覆盖执行节点已有的工作区",
  INVALID_SNAPSHOT: "工作区快照校验失败", INVALID_COMMAND: "执行命令为空或超过限制", INVALID_TIMEOUT: "执行超时参数无效",
};
export class RunnerRequestError extends GeneralAgentError {
  constructor(code: string, message: string, readonly definitive: boolean, status = 503) { super(code, message, status); }
}
async function boundedBytes(response: Response, max = 90 * 1024 * 1024) {
  const reader = response.body?.getReader(); if (!reader) throw new RunnerRequestError("RUNNER_INVALID_RESPONSE", "执行服务未返回内容", false);
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length;
      if (size > max) throw new RunnerRequestError("RUNNER_INVALID_RESPONSE", "执行服务响应过大", false); chunks.push(part.value); }
    return Buffer.concat(chunks);
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** Server-to-server transport. The endpoint/token come from host configuration,
 * never from tool arguments. Calls are not retried here; durable callers reuse
 * request IDs or query/cancel that same request after a transport failure. */
export class GeneralRunnerClient {
  readonly executionEnvironment: "cloud" | "local" = "cloud";
  readonly baseUrl: string;
  readonly identity: string;
  constructor(baseUrl: string, private readonly token: string) {
    const url = new URL(baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || !/^[\x21-\x7e]{32,512}$/.test(token)) throw new GeneralAgentError("RUNNER_CONFIGURATION", "执行服务地址或认证配置无效");
    this.baseUrl = url.toString().replace(/\/+$/, ""); this.identity = createHash("sha256").update(this.baseUrl).digest("hex");
  }
  protected async response(scope: RunnerScope, method: string, path: string, body?: unknown, signal?: AbortSignal) {
    for (const value of [scope.ownerId, scope.sessionId]) if (!value || value.length > 256 || /[\x00-\x1f]/.test(value)) throw new GeneralAgentError("INVALID_SCOPE", "执行身份或会话无效");
    const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000); combined.throwIfAborted();
    let response: Response;
    try { response = await fetch(this.baseUrl + path, { method, headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json",
      "X-Runner-Owner": encodeURIComponent(scope.ownerId), "X-Runner-Session": encodeURIComponent(scope.sessionId) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: combined, redirect: "error" }); }
    catch { if (signal?.aborted) signal.throwIfAborted(); throw new RunnerRequestError("RUNNER_UNAVAILABLE", "执行服务请求未确认，请查询原请求，不能直接重跑", false); }
    if (!response.ok) {
      const definitive = [400, 401, 403, 404, 409, 413, 422].includes(response.status);
      let code = "RUNNER_REJECTED";
      try { const error = JSON.parse((await boundedBytes(response, 8192)).toString("utf8"))?.error; if (messages[error?.code]) code = error.code; } catch { /* Do not expose upstream bodies or credentials. */ }
      throw new RunnerRequestError(definitive ? code : "RUNNER_UNAVAILABLE", messages[code] ?? `执行服务返回HTTP ${response.status}，未确认请求结果`, definitive, response.status);
    }
    return response;
  }
  private async json<S extends z.ZodTypeAny>(scope: RunnerScope, method: string, path: string, schema: S, body?: unknown, signal?: AbortSignal): Promise<z.output<S>> {
    const response = await this.response(scope, method, path, body, signal);
    try { return schema.parse(JSON.parse((await boundedBytes(response)).toString("utf8"))); }
    catch { throw new RunnerRequestError("RUNNER_INVALID_RESPONSE", "执行服务返回的数据或文件校验失败", false); }
  }
  private path(id: string) { return `/v1/workspaces/${Id.parse(id)}`; }
  health(scope: RunnerScope, signal?: AbortSignal) { return this.json(scope, "GET", "/health", z.object({ status: z.literal("ready"), imageId: z.string(), protocol: z.literal(2), servicePreview: z.literal(1).optional() }), undefined, signal); }
  create(scope: RunnerScope, workspaceId: string, signal?: AbortSignal) { return this.json(scope, "POST", "/v1/workspaces", Workspace, { workspaceId: Id.parse(workspaceId) }, signal); }
  workspace(scope: RunnerScope, id: string, signal?: AbortSignal) { return this.json(scope, "GET", this.path(id), Workspace, undefined, signal); }
  private versionQuery(revision?: number, incarnation?: string) {
    const query = new URLSearchParams(); if (revision !== undefined) query.set("revision", String(Revision.parse(revision))); if (incarnation !== undefined) query.set("incarnation", Id.parse(incarnation)); return query;
  }
  list(scope: RunnerScope, id: string, revision?: number, signal?: AbortSignal, incarnation?: string) { return this.json(scope, "GET", `${this.path(id)}/files?${this.versionQuery(revision, incarnation)}`, Workspace.extend({ files: z.array(FileRef).max(256) }), undefined, signal); }
  read(scope: RunnerScope, id: string, path: string, revision?: number, signal?: AbortSignal, incarnation?: string) { return this.json(scope, "GET", `${this.path(id)}/file?path=${encodeURIComponent(FilePath.parse(path))}&${this.versionQuery(revision, incarnation)}`, FileContent, undefined, signal); }
  snapshot(scope: RunnerScope, id: string, revision?: number, signal?: AbortSignal, incarnation?: string) {
    return this.json(scope, "GET", `${this.path(id)}/snapshot?${this.versionQuery(revision, incarnation)}`, Snapshot, undefined, signal);
  }
  write(scope: RunnerScope, id: string, input: { requestId: string; expectedRevision: number; expectedIncarnation?: string; path: string; expectedHash: string | null; data: string }, signal?: AbortSignal) { return this.json(scope, "PUT", `${this.path(id)}/file`, Workspace, input, signal); }
  patch(scope: RunnerScope, id: string, input: { requestId: string; expectedRevision: number; expectedIncarnation?: string; path: string; expectedHash: string; oldText: string; newText: string }, signal?: AbortSignal) { return this.json(scope, "PATCH", `${this.path(id)}/file`, Workspace, input, signal); }
  restore(scope: RunnerScope, id: string, input: { requestId: string; expectedRevision: number; expectedIncarnation?: string; snapshot: RunnerSnapshot }, signal?: AbortSignal) { return this.json(scope, "POST", `${this.path(id)}/restore`, Workspace, input, signal); }
  recover(scope: RunnerScope, id: string, input: { requestId: string; revision: number; snapshot: RunnerSnapshot }, signal?: AbortSignal) { return this.json(scope, "POST", `${this.path(id)}/recover`, Workspace, input, signal); }
  execute(scope: RunnerScope, id: string, input: RunnerExecutionInput, signal?: AbortSignal) { return this.json(scope, "POST", `${this.path(id)}/execute`, Job, input, signal); }
  job(scope: RunnerScope, id: string, signal?: AbortSignal) { return this.json(scope, "GET", `/v1/jobs/${Id.parse(id)}`, Job, undefined, signal); }
  async preview(scope: RunnerScope, id: string, input: RunnerPreviewRequest, signal?: AbortSignal) {
    const result = await this.json(scope, "POST", `/v1/jobs/${Id.parse(id)}/preview`, PreviewResponse, input, signal);
    return { status: result.status, headers: result.headers, bytes: Buffer.from(result.body, "base64") };
  }
  findExecution(scope: RunnerScope, id: string, requestId: string, signal?: AbortSignal) { return this.json(scope, "GET", `${this.path(id)}/execution?requestId=${Id.parse(requestId)}`, z.object({ job: Job.nullable() }), undefined, signal); }
  cancelExecution(scope: RunnerScope, id: string, requestId: string, signal?: AbortSignal) { return this.json(scope, "POST", `${this.path(id)}/cancel-execution`, z.object({ requestId: Id, cancellationRecorded: z.literal(true), job: Job.nullable() }), { requestId: Id.parse(requestId) }, signal); }
  async logs(scope: RunnerScope, id: string, stream: "stdout" | "stderr", ref: { sha256: string; byteLength: number }, signal?: AbortSignal) {
    const response = await this.response(scope, "GET", `/v1/jobs/${Id.parse(id)}/logs?stream=${stream}`, undefined, signal);
    const bytes = await boundedBytes(response, 64 * 1024 * 1024);
    if (bytes.length !== ref.byteLength || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) throw new RunnerRequestError("RUNNER_INVALID_RESPONSE", "执行日志校验失败", false);
    return bytes;
  }
}

/** Common tool backend: cloud transport or trusted desktop OS adapter. */
export type GeneralRunnerBackend = Pick<GeneralRunnerClient, keyof GeneralRunnerClient>;
