import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, chmod, rm, rename, open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DockerExecutor, EXECUTION_LIMITS } from "./docker-executor.mjs";
import { RunnerStateStore, digest, checkId, terminalJob } from "./state-store.mjs";
import { runnerError, restoreWorkspace, snapshotWorkspace, readWorkspaceFile, writeWorkspaceFile, WORKSPACE_LIMITS, validateFilePath } from "./workspace.mjs";
import { dependencyPlan, fetchDependencyBundle, validateDependencyBundle } from "./dependencies.mjs";
import { resolveNpmLock, selectNpmPlan } from "./npm-resolver.mjs";
import { resolvePythonLock, resolveLockedPython } from "./python-resolver.mjs";
import { removeDependencyResolver } from "./dependency-resolver.mjs";
import { previewPort, previewRequest, PREVIEW_LIMITS } from "./service-preview.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export function exactKeys(value, allowed) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw runnerError("INVALID_REQUEST", "请求包含不支持的字段");
}
function revision(value) { if (!Number.isInteger(value) || value < 1) throw runnerError("INVALID_REVISION", "需要有效工作区版本"); }
function bytesFromBase64(data) {
  if (typeof data !== "string" || data.length > Math.ceil(WORKSPACE_LIMITS.fileBytes / 3) * 4) throw runnerError("RESOURCE_LIMIT", "文件超过8MiB限制");
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) throw runnerError("INVALID_FILE", "文件编码无效");
  return bytes;
}
async function atomicFile(path, bytes) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  await rename(temporary, path);
  const directory = await open(dirname(path), "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

export class RunnerControl {
  static async open({ root, imageId }) {
    root = resolve(root); await mkdir(root, { recursive: true, mode: 0o700 }); await chmod(root, 0o700);
    await mkdir(join(root, "jobs"), { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    await mkdir(join(root, "staging"), { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    return new this(root, imageId);
  }
  constructor(root, imageId, executor = new DockerExecutor(imageId)) {
    this.root = root; this.namespace = digest(root); this.executor = executor;
    this.store = new RunnerStateStore(root);
    // This separate SQLite connection is an OS-released process mutex. A live
    // controller retains it across Docker dispatch; a crashed process cannot keep
    // the mutex. It never locks API writes to the actual state database.
    this.lock = new DatabaseSync(join(root, "control-lock.sqlite"));
    this.lock.exec("PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS mutex(id INTEGER);");
    this.ticking = null; this.timer = null;
    this.previewRequests = new Map();
    this.previewPending = new Set();
    this.closing = false;
  }
  start() { if (!this.timer) { this.timer = setInterval(() => void this.tick().catch(() => undefined), 250); this.timer.unref(); void this.tick().catch(() => undefined); } }
  async close() { this.closing = true; if (this.timer) clearInterval(this.timer); this.timer = null; try { await this.ticking; await Promise.allSettled([...this.previewPending]); } finally { this.store.close(); this.lock.close(); } }
  executionId(job) { return `${this.namespace}:${job.id}`; }
  jobExecutor(job) { return new DockerExecutor(job.imageId); }
  jobDirectory(job) { return join(this.root, "jobs", checkId(job.id)); }
  create(scope, id) { return this.store.createWorkspace(scope, id); }
  async recover(scope, id, input) {
    exactKeys(input, ["requestId", "revision", "snapshot"]); checkId(input.requestId); revision(input.revision);
    const staging = join(this.root, "staging", randomUUID());
    try {
      await restoreWorkspace(staging, input.snapshot);
      return this.store.recoverWorkspace(scope, id, input, await snapshotWorkspace(staging));
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  workspace(scope, id) { return this.store.publicWorkspace(this.store.workspace(scope, id)); }
  snapshot(scope, id, rev) { return this.store.snapshot(scope, id, rev); }
  list(scope, id, rev) {
    const workspace = this.workspace(scope, id);
    return { ...workspace, revision: rev ?? workspace.revision, files: this.snapshot(scope, id, rev).files.map(({ data, ...file }) => file) };
  }
  read(scope, id, path, rev) {
    validateFilePath(path);
    const snapshot = this.snapshot(scope, id, rev);
    const file = snapshot.files.find(file => file.path === path);
    if (!file) throw runnerError("NOT_FOUND", "工作区文件不存在");
    return file;
  }
  async mutate(scope, id, operation, input) {
    exactKeys(input, operation === "restore" ? ["requestId", "expectedRevision", "expectedIncarnation", "snapshot"] : operation === "patch"
      ? ["requestId", "expectedRevision", "expectedIncarnation", "path", "expectedHash", "oldText", "newText"] : ["requestId", "expectedRevision", "expectedIncarnation", "path", "expectedHash", "data"]);
    checkId(input.requestId); revision(input.expectedRevision);
    if (input.expectedIncarnation !== undefined) checkId(input.expectedIncarnation);
    const hash = digest({ operation, ...input });
    const receipt = this.store.mutationReceipt(scope, id, input.requestId, hash); if (receipt) return receipt;
    const workspace = this.store.workspace(scope, id); this.store.checkWritable(workspace, input.expectedRevision, input.expectedIncarnation);
    const staging = join(this.root, "staging", randomUUID());
    try {
      await restoreWorkspace(staging, operation === "restore" ? input.snapshot : this.snapshot(scope, id, input.expectedRevision));
      if (operation !== "restore") {
        let bytes;
        if (operation === "patch") {
          if (typeof input.oldText !== "string" || !input.oldText || typeof input.newText !== "string") throw runnerError("INVALID_PATCH", "替换需要非空原文和新文本");
          const original = await readWorkspaceFile(staging, input.path);
          if (original.sha256 !== input.expectedHash) throw runnerError("FILE_CHANGED", "文件已有新版本，请先读取");
          const text = original.bytes.toString("utf8");
          if (!Buffer.from(text).equals(original.bytes)) throw runnerError("INVALID_PATCH", "只支持对UTF-8文本做精确替换");
          if (text.split(input.oldText).length !== 2) throw runnerError("PATCH_AMBIGUOUS", "替换原文必须在文件中恰好出现一次");
          bytes = Buffer.from(text.replace(input.oldText, () => input.newText));
        } else bytes = bytesFromBase64(input.data);
        await writeWorkspaceFile(staging, input.path, bytes, input.expectedHash);
      }
      const snapshot = await snapshotWorkspace(staging);
      return this.store.commitMutation(scope, id, input.requestId, hash, input.expectedRevision, snapshot, input.expectedIncarnation);
    } finally { await rm(staging, { recursive: true, force: true }); }
  }
  execute(scope, id, input) {
    exactKeys(input, ["requestId", "expectedRevision", "expectedIncarnation", "command", "timeoutMs", "previewPort"]); checkId(input.requestId); revision(input.expectedRevision);
    if (input.previewPort !== undefined) previewPort(input.previewPort);
    if (input.expectedIncarnation !== undefined) checkId(input.expectedIncarnation);
    if (typeof input.command !== "string" || !input.command.trim() || input.command.length > 32_000 || input.command.includes("\0")) throw runnerError("INVALID_COMMAND", "命令为空或超过长度限制");
    const timeoutMs = input.timeoutMs ?? EXECUTION_LIMITS.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > EXECUTION_LIMITS.maxTimeoutMs) throw runnerError("INVALID_TIMEOUT", "超时应在100毫秒至600秒之间");
    return this.store.submit(scope, id, { ...input, timeoutMs }, this.executor.imageId);
  }
  job(scope, id) { return this.store.publicJob(this.store.job(scope, id)); }
  jobByRequest(scope, id, requestId) { const job = this.store.jobByRequest(scope, id, requestId); return { job: job ? this.store.publicJob(job) : null }; }
  cancelRequest(scope, id, requestId) { return this.store.cancelRequest(scope, id, requestId); }
  cancel(scope, id) { return this.store.cancel(scope, id); }
  preview(scope, id, input) {
    if (this.closing) return Promise.reject(runnerError("PREVIEW_SERVICE_UNAVAILABLE", "执行服务正在关闭"));
    const pending = this.requestPreview(scope, id, input); this.previewPending.add(pending);
    void pending.then(() => this.previewPending.delete(pending), () => this.previewPending.delete(pending));
    return pending;
  }
  async requestPreview(scope, id, input) {
    const job = this.store.job(scope, id); const request = previewRequest(input);
    if (!job.previewPort || job.cancelRequested || terminalJob(job.status)) throw runnerError("NOT_FOUND", "预览服务未登记或已经停止");
    if (job.status !== "running") throw runnerError("PREVIEW_SERVICE_UNAVAILABLE", "登记的预览服务尚未就绪");
    const active = this.previewRequests.get(id) ?? 0;
    if (active >= PREVIEW_LIMITS.perJob || [...this.previewRequests.values()].reduce((sum, value) => sum + value, 0) >= PREVIEW_LIMITS.perController) throw runnerError("PREVIEW_BUSY", "预览请求过多，请稍后重试");
    this.previewRequests.set(id, active + 1);
    try {
      const result = await this.jobExecutor(job).preview(this.executionId(job), job.previewPort, request);
      const current = this.store.job(scope, id);
      if (current.cancelRequested || terminalJob(current.status)) throw runnerError("NOT_FOUND", "预览已经停止");
      return result;
    } catch (error) {
      const current = this.store.job(scope, id);
      if (current.cancelRequested || terminalJob(current.status)) throw runnerError("NOT_FOUND", "预览已经停止");
      throw error;
    } finally {
      const remaining = this.previewRequests.get(id) - 1;
      if (remaining) this.previewRequests.set(id, remaining); else this.previewRequests.delete(id);
    }
  }
  async executionSnapshot(job, signal) {
    const original = this.snapshot(job, job.workspaceId, job.expectedRevision);
    const pending = [];
    const pkg = original.files.find(file => file.path === "package.json");
    if (pkg && !original.files.some(file => file.path === "package-lock.json")) {
      try { JSON.parse(Buffer.from(pkg.data, "base64")); } catch { throw runnerError("DEPENDENCY_LOCK_INVALID", "package.json不是有效JSON"); }
      // A project with only its own install/prepare scripts still needs npm ci.
      // Resolve the empty dependency tree too; never silently skip those steps.
      pending.push({ source: pkg, path: "package-lock.json", field: "resolvedNpmLockHash", input: "packageJson", resolve: resolveNpmLock });
    }
    const requirements = original.files.find(file => file.path === "requirements.txt");
    if (requirements && Buffer.from(requirements.data, "base64").toString("utf8").trim() && !original.files.some(file => file.path === "requirements.lock")) {
      pending.push({ source: requirements, path: "requirements.lock", field: "resolvedPythonLockHash", input: "requirements", resolve: resolvePythonLock });
    }
    if (!pending.length) return original;
    const files = [...original.files]; let byteLength = original.byteLength;
    for (const item of pending) {
      const saved = this.store.job(job, job.id); const path = join(this.jobDirectory(job), item.path); let bytes;
      if (saved[item.field]) {
        try { bytes = await readFile(path); } catch { throw runnerError("DEPENDENCY_INTEGRITY", "已解析锁文件缺失，不能静默解析其他版本"); }
        if (sha(bytes) !== saved[item.field]) throw runnerError("DEPENDENCY_INTEGRITY", "已解析锁文件hash不匹配");
      } else {
        if (!signal) throw runnerError("DEPENDENCY_LOCK_REQUIRED", "尚未完成依赖解析");
        this.store.updateJob(job.id, { resolvingDependencies: true });
        const resolved = await item.resolve({ id: this.executionId(job), imageId: job.imageId, [item.input]: Buffer.from(item.source.data, "base64").toString("utf8"), signal });
        bytes = Buffer.from(typeof resolved === "string" ? resolved : resolved.lock);
        signal.throwIfAborted();
        // Validate before committing either generated lock. An incomplete
        // metadata-only attempt can resume; a committed lock must not drift.
        const plan = dependencyPlan({ files: [item.source, { path: item.path, data: bytes.toString("base64") }] });
        let resolvedPythonArchivesHash;
        if (typeof resolved !== "string") {
          const archives = Buffer.from(JSON.stringify(validateDependencyBundle({ version: 1, planHash: plan.hash, npm: false, python: plan.hasPython, archives: resolved.archives })));
          await atomicFile(join(this.jobDirectory(job), "resolved-python-archives.json"), archives);
          resolvedPythonArchivesHash = sha(archives);
        }
        await atomicFile(path, bytes);
        this.store.updateJob(job.id, { [item.field]: sha(bytes), resolvingDependencies: false, ...(resolvedPythonArchivesHash ? { resolvedPythonArchivesHash } : {}) });
      }
      byteLength += bytes.length;
      if (bytes.length > WORKSPACE_LIMITS.fileBytes || files.length >= WORKSPACE_LIMITS.files || byteLength > WORKSPACE_LIMITS.totalBytes) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "生成锁文件后工作区超过容量限制");
      files.push({ path: item.path, data: bytes.toString("base64"), byteLength: bytes.length, sha256: sha(bytes), executable: false });
    }
    return { ...original, byteLength, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
  }
  async dependencies(job) {
    const cancelled = new AbortController();
    const check = setInterval(() => {
      if (this.store.job(job, job.id).cancelRequested) cancelled.abort();
      else if (this.store.pending().some(other => other.id !== job.id && other.cancelRequested && !other.result)) {
        // Registry reads are safe to resume. Release the dispatcher promptly so
        // a slow package source cannot delay stopping another user's live code.
        cancelled.abort(runnerError("DEPENDENCY_PREEMPTED", "先处理正在等待的执行停止请求"));
      }
    }, 100);
    // 依赖解析（拉注册表/索引）放宽到 300 秒：跨境外网源（pypi/npm）慢的时候
    // 120 秒会把正常构建整单杀掉（容器都没起，exitCode=null）。其他执行的
    // 停止请求仍由上面的 100ms 轮询抢先，不受此上限影响。
    const signal = AbortSignal.any([cancelled.signal, AbortSignal.timeout(300000)]);
    try {
      const snapshot = await this.executionSnapshot(job, signal);
      const plan = await selectNpmPlan({ snapshot, id: this.executionId(job), imageId: job.imageId, signal });
      const path = join(this.jobDirectory(job), "dependencies.json");
      const readCache = async source => {
        const bytes = await readFile(join(this.jobDirectory(source), "dependencies.json"));
        const bundle = validateDependencyBundle(JSON.parse(bytes), plan);
        const saved = this.store.job(source, source.id);
        // Build requirements are not runtime lock entries. Bind all verified
        // build inputs to the durable ledger, not a cache's self-reported hashes.
        if ((saved.dependencyBundleHash && saved.dependencyBundleHash !== sha(bytes))
          || (bundle.archives.some(file => file.build) && !saved.dependencyBundleHash)) throw runnerError("DEPENDENCY_INTEGRITY", "已保存构建依赖与账本hash不匹配");
        return bundle;
      };
      let cached;
      try { cached = await readCache(job); }
      catch (error) { if (error.code !== "ENOENT") throw runnerError("DEPENDENCY_INTEGRITY", "已保存依赖归档校验失败，不能自动替换内容"); }
      if (cached) return cached;
      const source = this.store.dependencySource(job, job.workspaceId, plan.hash, job.imageId, job.id);
      if (source) {
        try { cached = await readCache(source); }
        catch (error) { if (error.code !== "ENOENT") throw runnerError("DEPENDENCY_INTEGRITY", "同工作区已保存依赖归档校验失败，不能复用或自动替换内容"); }
        if (cached) {
          const bytes = Buffer.from(JSON.stringify(cached)); await atomicFile(path, bytes);
          this.store.updateJob(job.id, { dependencyCacheFrom: source.id, dependencyBundleHash: sha(bytes) });
          return cached;
        }
      }
      let preparedArchives = [];
      const saved = this.store.job(job, job.id);
      if (saved.resolvedPythonArchivesHash) {
        let bytes; try { bytes = await readFile(join(this.jobDirectory(job), "resolved-python-archives.json")); } catch { throw runnerError("DEPENDENCY_INTEGRITY", "已解析Python依赖归档缺失"); }
        if (sha(bytes) !== saved.resolvedPythonArchivesHash) throw runnerError("DEPENDENCY_INTEGRITY", "已解析Python依赖归档hash不匹配");
        preparedArchives = validateDependencyBundle(JSON.parse(bytes)).archives;
      }
      if (plan.python.some(item => !preparedArchives.some(file => file.packageName === item.name && item.hashes.includes(file.sha256)))) {
        preparedArchives = await resolveLockedPython({ id: this.executionId(job), imageId: job.imageId, signal,
          requirementsLock: Buffer.from(snapshot.files.find(file => file.path === "requirements.lock").data, "base64").toString("utf8") });
      }
      const bundle = await fetchDependencyBundle(plan, signal, preparedArchives); signal.throwIfAborted();
      const bytes = Buffer.from(JSON.stringify(bundle)); await atomicFile(path, bytes);
      this.store.updateJob(job.id, { dependencyBundleHash: sha(bytes) }); return bundle;
    } catch (error) {
      if (cancelled.signal.reason?.code === "DEPENDENCY_PREEMPTED") throw cancelled.signal.reason;
      if (signal.aborted) throw runnerError("DEPENDENCY_FETCH_ABORTED", "依赖准备已取消或超过120秒，未启动用户代码");
      throw error;
    } finally { clearInterval(check); }
  }
  async logs(scope, id, stream) {
    const job = this.store.job(scope, id);
    if (!job.result?.logs || !["stdout", "stderr"].includes(stream)) throw runnerError("NOT_FOUND", "已归档日志不存在");
    const bytes = await readFile(join(this.jobDirectory(job), `${stream}.log`));
    const ref = job.result.logs[stream];
    if (sha(bytes) !== ref.sha256 || bytes.length !== ref.byteLength) throw runnerError("STORAGE_INTEGRITY", "日志校验失败");
    return bytes;
  }
  tick() {
    if (this.ticking) return this.ticking;
    this.ticking = this.advancePending().finally(() => { this.ticking = null; }); return this.ticking;
  }
  async advancePending() {
    try { this.lock.exec("BEGIN IMMEDIATE"); }
    catch (error) { if (String(error.message).includes("locked")) return; throw error; }
    try {
      for (const job of this.store.pending()) {
        try { await this.advance(job); }
        catch (error) {
          // A Docker daemon outage is not evidence that an execution is gone.
          // Retain the durable state and query this same container next tick.
          this.store.updateJob(job.id, { error: { code: "RUNNER_OBSERVATION_FAILED", message: "执行状态暂时无法确认，正在保留任务并重新查询" } });
        }
      }
    } finally { this.lock.exec("ROLLBACK"); }
  }
  async advance(saved) {
    let job = this.store.job(saved, saved.id);
    const executor = this.jobExecutor(job);
    const executionId = this.executionId(job);
    let container = await executor.lookup(executionId);
    if (job.resolvingDependencies && (terminalJob(job.status) || job.cancelRequested)) await removeDependencyResolver(executionId, job.imageId);
    if (terminalJob(job.status)) {
      if (container) await executor.stop(executionId);
      await executor.remove(executionId);
      this.store.updateJob(job.id, { containerRemoved: true }); return;
    }
    if (job.cancelRequested) {
      if (!container || container.State.Status === "created") {
        await executor.remove(executionId);
        this.store.settle(job.id, { status: "cancelled", exitCode: null, stdout: "", stderr: "", truncated: false, files: [] }, null);
        this.store.updateJob(job.id, { containerRemoved: true });
        return;
      }
      await executor.stop(executionId); container = await executor.inspect(executionId);
    }
    if (!container && ["queued", "preparing"].includes(job.status)) {
      if (this.store.pending().filter(item => item.id !== job.id && ["preparing", "start_requested", "running", "interrupted"].includes(item.status)).length >= 4) return;
      job = this.store.updateJob(job.id, { status: "preparing", error: null });
      await mkdir(this.jobDirectory(job), { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
      if (this.store.job(job, job.id).cancelRequested) return;
      try {
        const dependencies = await this.dependencies(job);
        if (this.store.job(job, job.id).cancelRequested) return;
        job = this.store.updateJob(job.id, { dependencyLockHash: dependencies.planHash });
        container = await executor.create({ id: executionId, snapshot: await this.executionSnapshot(job), command: job.command, timeoutMs: job.timeoutMs, dependencies });
      }
      catch (error) {
        if (error.code === "DEPENDENCY_PREEMPTED") return;
        if (!["RESOURCE_LIMIT", "INVALID_SNAPSHOT", "INVALID_PATH", "RUNNER_POLICY_MISMATCH", "EXPORT_FAILED", "DEPENDENCY_LOCK_INVALID", "DEPENDENCY_LOCK_REQUIRED",
          "DEPENDENCY_SOURCE_DENIED", "DEPENDENCY_RESOURCE_LIMIT", "DEPENDENCY_INTEGRITY", "DEPENDENCY_FETCH_FAILED", "DEPENDENCY_FETCH_ABORTED", "DEPENDENCY_RESOLUTION_FAILED", "DEPENDENCY_PATH_CONFLICT"].includes(error.code)) throw error;
        // These are definite preparation failures; no user command was started.
        // Clean up a partial import before releasing the workspace, rather than
        // endlessly retrying an input that cannot fit its actual filesystem.
        if (this.store.job(job, job.id).resolvingDependencies) await removeDependencyResolver(executionId, job.imageId);
        await executor.remove(executionId);
        this.store.settle(job.id, { status: "failed", exitCode: null, stdout: "", stderr: "", truncated: false, files: [],
          error: { code: error.code, message: error.code.startsWith("DEPENDENCY_") ? error.message : "执行环境或输入快照未通过准备校验，代码没有启动" } }, null);
        this.store.updateJob(job.id, { containerRemoved: true }); return;
      }
    }
    if (!container) {
      this.store.updateJob(job.id, { status: "interrupted", error: { code: "EXECUTION_MISSING", message: "原执行容器不存在，不能确认结果或自动重跑，请停止该任务后决定是否新建执行" } }); return;
    }
    if (container.State.Status === "created") {
      if (!["queued", "preparing"].includes(job.status)) {
        this.store.updateJob(job.id, { status: "interrupted", error: { code: "DISPATCH_UNCERTAIN", message: "启动回执未确认，不会自动再次执行；可停止该任务后重新提交" } }); return;
      }
      if (this.store.job(job, job.id).cancelRequested) return;
      this.store.updateJob(job.id, { status: "start_requested", error: null });
      await executor.start(executionId);
      this.store.updateJob(job.id, { status: "running" }); return;
    }
    if (container.State.Running) { this.store.updateJob(job.id, { status: "running", error: null }); return; }
    if (container.State.Status !== "exited") throw runnerError("EXECUTION_STATE_UNKNOWN", "容器状态需要核实");
    await this.collect(job);
  }
  async collect(job) {
    const executor = this.jobExecutor(job);
    const executionId = this.executionId(job); const state = await executor.status(executionId);
    if (state.running || state.state !== "exited") return;
    let logs; let error;
    try { logs = await executor.logs(executionId); }
    catch (cause) {
      if (cause.code !== "WORKSPACE_LOST") throw cause;
      error = { code: "WORKSPACE_LOST", message: "临时日志存储已丢失，无法提供完整原始输出，保留上次持久版本" };
    }
    const stdout = logs?.stdoutBytes ?? Buffer.alloc(0); const stderr = logs?.stderrBytes ?? Buffer.alloc(0);
    if (logs) {
      await atomicFile(join(this.jobDirectory(job), "stdout.log"), stdout);
      await atomicFile(join(this.jobDirectory(job), "stderr.log"), stderr);
    }
    let snapshot;
    try { snapshot = await executor.snapshot(executionId); }
    catch (cause) {
      if (["RUNNER_DOCKER_FAILED", "WORKSPACE_RESULT_UNCERTAIN"].includes(cause.code)) throw cause;
      error = { code: cause.code === "UNSAFE_FILE" ? "UNSAFE_FILE" : cause.code === "WORKSPACE_LOST" ? "WORKSPACE_LOST" : "EXPORT_FAILED", message: "执行产物未通过工作区导出校验，保留执行前版本" };
    }
    if (logs?.limitExceeded) error ??= { code: "LOG_LIMIT_EXCEEDED", message: "stdout/stderr超过64 MiB上限，执行已停止；已保存的原始日志不包含超限部分" };
    else if (logs && !logs.complete && !state.timedOut && !state.oomKilled && !job.cancelRequested) error ??= { code: "LOG_CAPTURE_INCOMPLETE", message: "日志传输未完整结束，不能确认完整输出；已保留采集到的原始字节" };
    const status = error || state.oomKilled ? "failed" : state.timedOut ? "timed_out" : state.exitCode === 0 ? "succeeded" : "failed";
    this.store.settle(job.id, { status, exitCode: state.exitCode, stdout: stdout.subarray(0, 65536).toString("utf8"), stderr: stderr.subarray(0, 65536).toString("utf8"),
      truncated: !logs?.complete || stdout.length > 65536 || stderr.length > 65536, imageId: state.imageId, oomKilled: state.oomKilled, dependencyLockHash: job.dependencyLockHash,
      ...(error ? { error } : {}), files: snapshot?.files.map(({ data, ...file }) => file) ?? [],
      ...(logs ? { logs: { stdout: { sha256: sha(stdout), byteLength: stdout.length }, stderr: { sha256: sha(stderr), byteLength: stderr.length },
        retentionBytes: logs.retentionBytes, complete: logs.complete, limitExceeded: logs.limitExceeded } } : {}) }, snapshot);
    await executor.remove(executionId);
    this.store.updateJob(job.id, { containerRemoved: true });
  }
}
