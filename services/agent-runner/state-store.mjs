import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { runnerError } from "./workspace.mjs";

export const digest = value => createHash("sha256").update(JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest("hex");
export const terminalJob = status => ["succeeded", "failed", "cancelled", "timed_out"].includes(status);
export function checkId(value) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw runnerError("INVALID_ID", "资源编号无效");
  return value;
}
export function checkScope(scope) {
  for (const field of ["ownerId", "sessionId"]) if (typeof scope?.[field] !== "string" || !scope[field] || scope[field].length > 256 || /[\x00-\x1f]/.test(scope[field])) throw runnerError("INVALID_SCOPE", "执行身份或会话无效");
  return { ownerId: scope.ownerId, sessionId: scope.sessionId };
}
const decode = row => row ? JSON.parse(row.value) : null;
const emptySnapshot = { version: 1, files: [], byteLength: 0 };

/** Runner-local metadata only. It does not connect to the business database or
 * store user/provider credentials. All public methods require explicit scope. */
export class RunnerStateStore {
  constructor(root) {
    this.db = new DatabaseSync(join(root, "state.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=100;
      CREATE TABLE IF NOT EXISTS workspace (id TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS version (workspace TEXT NOT NULL, revision INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(workspace,revision));
      CREATE TABLE IF NOT EXISTS mutation (workspace TEXT NOT NULL, request TEXT NOT NULL, hash TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(workspace,request));
      CREATE TABLE IF NOT EXISTS cancelled_request (workspace TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(workspace,request));
      CREATE TABLE IF NOT EXISTS job (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, request TEXT NOT NULL, hash TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(workspace,request));`);
    this.db.exec("UPDATE workspace SET value=json_set(value,'$.incarnation',lower(hex(randomblob(16)))) WHERE json_extract(value,'$.incarnation') IS NULL");
  }
  close() { this.db.close(); }
  transaction(action) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = action(); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  key(scope, id) { return digest({ ...checkScope(scope), id: checkId(id) }); }
  createWorkspace(scope, id) {
    const key = this.key(scope, id);
    return this.transaction(() => {
      const old = decode(this.db.prepare("SELECT value FROM workspace WHERE id=?").get(key));
      if (old) return this.publicWorkspace(old);
      const value = { key, id, ...checkScope(scope), revision: 1, incarnation: randomUUID(), activeJob: null, createdAt: Date.now() };
      this.db.prepare("INSERT INTO workspace VALUES(?,?)").run(key, JSON.stringify(value));
      this.db.prepare("INSERT INTO version VALUES(?,?,?)").run(key, 1, JSON.stringify(emptySnapshot));
      return this.publicWorkspace(value);
    });
  }
  recoverWorkspace(scope, id, input, snapshot) {
    const key = this.key(scope, id); const hash = digest({ recovery: true, ...input });
    return this.transaction(() => {
      const old = decode(this.db.prepare("SELECT value FROM workspace WHERE id=?").get(key));
      if (old) {
        const receipt = this.mutationReceipt(scope, id, input.requestId, hash);
        if (receipt) return receipt;
        throw runnerError("WORKSPACE_NOT_EMPTY", "节点恢复只能导入尚不存在的工作区，不能覆盖现有版本");
      }
      const value = { key, id, ...checkScope(scope), revision: input.revision, incarnation: randomUUID(), activeJob: null, createdAt: Date.now() };
      const result = this.publicWorkspace(value);
      this.db.prepare("INSERT INTO workspace VALUES(?,?)").run(key, JSON.stringify(value));
      this.db.prepare("INSERT INTO version VALUES(?,?,?)").run(key, value.revision, JSON.stringify(snapshot));
      this.db.prepare("INSERT INTO mutation VALUES(?,?,?,?)").run(key, input.requestId, hash, JSON.stringify(result));
      return result;
    });
  }
  workspace(scope, id) {
    const value = decode(this.db.prepare("SELECT value FROM workspace WHERE id=?").get(this.key(scope, id)));
    if (!value) throw runnerError("NOT_FOUND", "工作区不存在");
    return value;
  }
  publicWorkspace(value) { return { id: value.id, revision: value.revision, incarnation: value.incarnation, activeJobId: value.activeJob }; }
  snapshot(scope, id, revision) {
    const workspace = this.workspace(scope, id);
    if (revision !== undefined && (!Number.isInteger(revision) || revision < 1)) throw runnerError("INVALID_REVISION", "版本编号无效");
    const result = decode(this.db.prepare("SELECT value FROM version WHERE workspace=? AND revision=?").get(workspace.key, revision ?? workspace.revision));
    if (!result) throw runnerError("NOT_FOUND", "工作区版本不存在");
    return result;
  }
  checkWritable(workspace, expectedRevision, expectedIncarnation) {
    if (expectedIncarnation !== undefined && workspace.incarnation !== expectedIncarnation) throw runnerError("WORKSPACE_REPLACED", "执行节点中的工作区已更换，旧请求不能重放到新工作区");
    if (workspace.activeJob) throw runnerError("WORKSPACE_BUSY", "代码仍在运行或等待核实，请先停止任务");
    if (workspace.revision !== expectedRevision) throw runnerError("FILE_CHANGED", "工作区已有新版本，请读取后再修改");
  }
  mutationReceipt(scope, id, requestId, hash) {
    const workspace = this.workspace(scope, id); checkId(requestId);
    const row = this.db.prepare("SELECT hash,value FROM mutation WHERE workspace=? AND request=?").get(workspace.key, requestId);
    if (row && row.hash !== hash) throw runnerError("IDEMPOTENCY_CONFLICT", "同一请求编号不能更换内容");
    const receipt = decode(row);
    return receipt ? { ...receipt, incarnation: receipt.incarnation ?? workspace.incarnation } : null;
  }
  commitMutation(scope, id, requestId, hash, expectedRevision, snapshot, expectedIncarnation) {
    return this.transaction(() => {
      const receipt = this.mutationReceipt(scope, id, requestId, hash); if (receipt) return receipt;
      const workspace = this.workspace(scope, id); this.checkWritable(workspace, expectedRevision, expectedIncarnation);
      workspace.revision++;
      this.db.prepare("INSERT INTO version VALUES(?,?,?)").run(workspace.key, workspace.revision, JSON.stringify(snapshot));
      this.db.prepare("UPDATE workspace SET value=? WHERE id=?").run(JSON.stringify(workspace), workspace.key);
      const result = this.publicWorkspace(workspace);
      this.db.prepare("INSERT INTO mutation VALUES(?,?,?,?)").run(workspace.key, requestId, hash, JSON.stringify(result));
      return result;
    });
  }
  submit(scope, id, input, imageId) {
    checkId(input.requestId);
    const hash = digest(input);
    return this.transaction(() => {
      const workspace = this.workspace(scope, id);
      const old = this.db.prepare("SELECT hash,value FROM job WHERE workspace=? AND request=?").get(workspace.key, input.requestId);
      if (old) {
        if (old.hash !== hash) throw runnerError("IDEMPOTENCY_CONFLICT", "同一执行请求不能更换命令或参数");
        return this.publicJob(decode(old));
      }
      const cancelled = Boolean(this.db.prepare("SELECT request FROM cancelled_request WHERE workspace=? AND request=?").get(workspace.key, input.requestId));
      if (!cancelled) this.checkWritable(workspace, input.expectedRevision, input.expectedIncarnation);
      const job = { id: digest({ workspace: workspace.key, request: input.requestId }), workspaceKey: workspace.key, workspaceId: id,
        ...checkScope(scope), ...input, imageId, status: cancelled ? "cancelled" : "queued", cancelRequested: cancelled, createdAt: Date.now(),
        result: cancelled ? { status: "cancelled", exitCode: null, stdout: "", stderr: "", truncated: false, files: [], workspaceRevision: workspace.revision } : null };
      this.db.prepare("INSERT INTO job VALUES(?,?,?,?,?)").run(job.id, workspace.key, input.requestId, hash, JSON.stringify(job));
      if (!cancelled) {
        workspace.activeJob = job.id;
        this.db.prepare("UPDATE workspace SET value=? WHERE id=?").run(JSON.stringify(workspace), workspace.key);
      }
      return this.publicJob(job);
    });
  }
  job(scope, id) {
    checkScope(scope); checkId(id);
    const job = decode(this.db.prepare("SELECT value FROM job WHERE id=?").get(id));
    if (!job || job.ownerId !== scope.ownerId || job.sessionId !== scope.sessionId) throw runnerError("NOT_FOUND", "执行任务不存在");
    return job;
  }
  publicJob(job) {
    return { id: job.id, workspaceId: job.workspaceId, requestId: job.requestId, status: job.status, cancelRequested: job.cancelRequested,
      baseRevision: job.expectedRevision, ...(job.previewPort ? { previewPort: job.previewPort } : {}), ...(job.error ? { error: job.error } : {}), ...(job.result ? { result: job.result } : {}) };
  }
  jobByRequest(scope, id, requestId) {
    const workspace = this.workspace(scope, id); checkId(requestId);
    return decode(this.db.prepare("SELECT value FROM job WHERE workspace=? AND request=?").get(workspace.key, requestId));
  }
  dependencySource(scope, id, lockHash, imageId, excludeJobId) {
    const workspace = this.workspace(scope, id);
    return decode(this.db.prepare(`SELECT value FROM job WHERE workspace=? AND id<>?
      AND json_extract(value,'$.dependencyLockHash')=? AND json_extract(value,'$.imageId')=?
      ORDER BY json_extract(value,'$.createdAt') DESC,id DESC LIMIT 1`).get(workspace.key, excludeJobId, lockHash, imageId));
  }
  cancelRequest(scope, id, requestId) {
    return this.transaction(() => {
      const workspace = this.workspace(scope, id); checkId(requestId);
      this.db.prepare("INSERT INTO cancelled_request VALUES(?,?) ON CONFLICT DO NOTHING").run(workspace.key, requestId);
      const job = this.jobByRequest(scope, id, requestId);
      if (job && !terminalJob(job.status)) {
        job.cancelRequested = true; this.db.prepare("UPDATE job SET value=? WHERE id=?").run(JSON.stringify(job), job.id);
      }
      return { requestId, cancellationRecorded: true, job: job ? this.publicJob(job) : null };
    });
  }
  updateJob(id, patch) {
    return this.transaction(() => {
      const job = decode(this.db.prepare("SELECT value FROM job WHERE id=?").get(id));
      if (!job) throw runnerError("NOT_FOUND", "执行任务不存在");
      Object.assign(job, patch); this.db.prepare("UPDATE job SET value=? WHERE id=?").run(JSON.stringify(job), id); return job;
    });
  }
  cancel(scope, id) {
    return this.transaction(() => {
      const job = this.job(scope, id);
      if (!terminalJob(job.status)) {
        job.cancelRequested = true;
        this.db.prepare("UPDATE job SET value=? WHERE id=?").run(JSON.stringify(job), id);
      }
      return this.publicJob(job);
    });
  }
  pending() {
    return this.db.prepare("SELECT value FROM job WHERE json_extract(value,'$.status') NOT IN ('succeeded','failed','cancelled','timed_out') OR coalesce(json_extract(value,'$.containerRemoved'),0)=0 ORDER BY json_extract(value,'$.cancelRequested') DESC,json_extract(value,'$.createdAt') LIMIT 100").all().map(decode);
  }
  settle(id, result, snapshot) {
    return this.transaction(() => {
      const job = decode(this.db.prepare("SELECT value FROM job WHERE id=?").get(id));
      if (!job || terminalJob(job.status)) return;
      const workspace = this.workspace(job, job.workspaceId);
      if (workspace.activeJob !== id || workspace.revision !== job.expectedRevision) throw runnerError("WORKSPACE_CONFLICT", "执行工作区版本已变化，不能覆盖");
      if (snapshot) {
        workspace.revision++;
        this.db.prepare("INSERT INTO version VALUES(?,?,?)").run(workspace.key, workspace.revision, JSON.stringify(snapshot));
      }
      workspace.activeJob = null;
      this.db.prepare("UPDATE workspace SET value=? WHERE id=?").run(JSON.stringify(workspace), workspace.key);
      job.status = job.cancelRequested ? "cancelled" : result.status;
      job.result = { ...result, status: job.status, workspaceRevision: workspace.revision };
      this.db.prepare("UPDATE job SET value=? WHERE id=?").run(JSON.stringify(job), id);
    });
  }
}
