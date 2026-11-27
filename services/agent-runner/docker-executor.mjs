import { createHash } from "node:crypto";
import { runnerError } from "./workspace.mjs";
import { docker } from "./docker-cli.mjs";
import { ExecutionVolume } from "./execution-volume.mjs";
import { CAPTURE_MOUNT, LOG_LIMIT_BYTES } from "./capture-protocol.mjs";
import { validateDependencyBundle, PACKAGE_ROOT } from "./dependencies.mjs";
import { selectNpmPlan } from "./npm-resolver.mjs";
import { previewPort, previewRequest, previewResponse, PREVIEW_CLIENT_SOURCE, PREVIEW_LIMITS } from "./service-preview.mjs";

export const EXECUTION_LIMITS = Object.freeze({ cpus: 1, memory: 512 * 1024 * 1024, pids: 128, timeoutMs: 120_000, maxTimeoutMs: 600_000 });
const label = "skoob.general-agent.execution";
function identity(id) {
  if (typeof id !== "string" || id.length < 1 || id.length > 256 || /[\x00-\x1f]/.test(id)) throw runnerError("INVALID_JOB_ID", "执行任务编号无效");
  return createHash("sha256").update(id).digest("hex");
}
/** Low-level control on an isolated runner node. The authenticated service must
 * derive job IDs and snapshots, hold its mutation lock and persist its
 * request before calling create. No browser/model-provided Docker flags exist. */
export class DockerExecutor {
  constructor(imageId) {
    if (typeof imageId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(imageId)) throw runnerError("UNPINNED_IMAGE", "执行镜像必须固定到实际image ID");
    this.imageId = imageId;
  }
  name(id) { return `skoob-agent-job-${identity(id)}`; }
  volume(id) { return new ExecutionVolume(this.imageId, identity(id)); }
  async verifyImage() {
    const { stdout } = await docker(["image", "inspect", this.imageId]);
    const image = JSON.parse(stdout)[0];
    if (image?.Id !== this.imageId) throw runnerError("UNPINNED_IMAGE", "执行镜像与固定image ID不一致");
    if (image.Config?.Labels?.["skoob.agent.volume-workspace"] !== "3" || image.Config?.Labels?.["skoob.agent.dependency-resolver"] !== "2"
      || image.Config?.Labels?.["skoob.agent.dependency-selection"] !== "2" || image.Config?.Labels?.["skoob.agent.native-build"] !== "1"
      || image.Config?.Labels?.["skoob.agent.python-source"] !== "1") throw runnerError("RUNNER_POLICY_MISMATCH", "执行镜像缺少受限工作区、依赖解析或源码构建支持，请构建新版镜像");
    return { imageId: image.Id, architecture: image.Architecture, os: image.Os };
  }
  async create({ id, snapshot, command, dependencies, timeoutMs = EXECUTION_LIMITS.timeoutMs }) {
    const hash = identity(id);
    if (typeof command !== "string" || !command.trim() || command.length > 32_000 || command.includes("\0")) throw runnerError("INVALID_COMMAND", "命令为空或超过长度限制");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > EXECUTION_LIMITS.maxTimeoutMs) throw runnerError("INVALID_TIMEOUT", "执行超时应在100毫秒至600秒之间");
    if (snapshot.files.some(file => file.path === "node_modules" || file.path.startsWith("node_modules/"))) throw runnerError("DEPENDENCY_PATH_CONFLICT", "node_modules由受限安装目录管理，请用锁文件恢复依赖");
    const plan = await selectNpmPlan({ snapshot, id, imageId: this.imageId, signal: AbortSignal.timeout(30000) });
    dependencies ??= { version: 1, planHash: plan.hash, npm: false, python: false, archives: [] };
    validateDependencyBundle(dependencies, plan);
    if (dependencies.planHash !== plan.hash || dependencies.npm !== plan.hasNpm || dependencies.python !== plan.hasPython) throw runnerError("DEPENDENCY_INTEGRITY", "准备的依赖与工作区锁文件不一致");
    if (await this.lookup(id)) throw runnerError("EXECUTION_ALREADY_CREATED", "同一任务的容器已存在，不能重建工作区");
    await this.verifyImage();
    const volume = this.volume(id); const startedAt = await volume.create(snapshot, dependencies);
    await docker(["create", "--name", this.name(id), "--label", `${label}=${hash}`, "--label", `skoob.timeout-ms=${timeoutMs}`,
      "--label", `skoob.workspace-holder=${volume.holder}`, "--label", `skoob.workspace-started-at=${startedAt}`,
      "--init", "--read-only", "--network", "none", "--cpus", "1", "--memory", "512m", "--memory-swap", "512m", "--pids-limit", "128",
      "--shm-size", "16m",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--workdir", "/workspace",
      "--tmpfs", "/tmp:rw,nosuid,nodev,size=64m,nr_inodes=2048,mode=1777", "--mount", `type=volume,source=${volume.name},target=/workspace,volume-nocopy`,
      "--mount", `type=volume,source=${volume.captureName},target=${CAPTURE_MOUNT},volume-nocopy,readonly`,
      "--mount", `type=volume,source=${volume.packageName},target=${PACKAGE_ROOT},volume-nocopy,readonly`,
      "--tmpfs", "/workspace/node_modules:rw,nosuid,nodev,exec,size=128m,nr_inodes=16384,uid=1000,gid=1000,mode=0700",
      "--tmpfs", "/opt/python-dependencies:rw,nosuid,nodev,exec,size=128m,nr_inodes=16384,uid=1000,gid=1000,mode=0700",
      "--tmpfs", "/opt/dependency-cache:rw,nosuid,nodev,size=128m,nr_inodes=16384,uid=1000,gid=1000,mode=0700",
      "--ulimit", "nofile=1024:1024", "--ulimit", "fsize=67108864:67108864",
      "--log-driver", "none",
      this.imageId, "/usr/bin/timeout", "--signal=TERM", "--kill-after=1", `${timeoutMs / 1000}s`, "node", "/opt/runner/execution-command.mjs", command]);
    const inspected = await this.inspect(id);
    this.verifyPolicy(inspected);
    return inspected;
  }
  verifyPolicy(container) {
    const config = container.HostConfig;
    if (container.Image !== this.imageId || container.Config.User !== "1000:1000" || !config.ReadonlyRootfs || config.Privileged
      || config.NetworkMode !== "none" || config.NanoCpus !== 1_000_000_000 || config.Memory !== EXECUTION_LIMITS.memory
      || config.MemorySwap !== EXECUTION_LIMITS.memory || config.PidsLimit !== 128 || !config.CapDrop?.includes("ALL")
      || !config.SecurityOpt?.some(option => option.startsWith("no-new-privileges")) || !config.Init
      || config.ShmSize !== 16 * 1024 * 1024 || config.Tmpfs?.["/tmp"] !== "rw,nosuid,nodev,size=64m,nr_inodes=2048,mode=1777"
      || Object.keys(config.Tmpfs ?? {}).length !== 4 || container.Mounts.filter(mount => mount.Type !== "tmpfs").length !== 3
      || ["/workspace/node_modules", "/opt/python-dependencies"].some(path => config.Tmpfs?.[path] !== "rw,nosuid,nodev,exec,size=128m,nr_inodes=16384,uid=1000,gid=1000,mode=0700")
      || config.Tmpfs?.["/opt/dependency-cache"] !== "rw,nosuid,nodev,size=128m,nr_inodes=16384,uid=1000,gid=1000,mode=0700"
      || config.LogConfig?.Type !== "none"
      || !container.Mounts.some(mount => mount.Type === "volume" && mount.Destination === "/workspace" && mount.RW && mount.Name === `skoob-agent-volume-${container.Config.Labels[label]}`)
      || !container.Mounts.some(mount => mount.Type === "volume" && mount.Destination === CAPTURE_MOUNT && !mount.RW && mount.Name === `skoob-agent-capture-${container.Config.Labels[label]}`)
      || !container.Mounts.some(mount => mount.Type === "volume" && mount.Destination === PACKAGE_ROOT && !mount.RW && mount.Name === `skoob-agent-packages-${container.Config.Labels[label]}`)) {
      throw runnerError("RUNNER_POLICY_MISMATCH", "容器未实际应用固定执行限制，拒绝启动");
    }
  }
  async inspect(id) {
    const { stdout } = await docker(["inspect", this.name(id)]);
    const result = JSON.parse(stdout)[0];
    if (result?.Config?.Labels?.[label] !== identity(id)) throw runnerError("RUNNER_IDENTITY_MISMATCH", "容器不属于该任务");
    return result;
  }
  async lookup(id) {
    const name = this.name(id);
    const { stdout } = await docker(["container", "ls", "--all", "--filter", `name=${name}`, "--format", "{{.Names}}"]);
    if (!stdout.split(/\r?\n/).includes(name)) return null;
    return this.inspect(id);
  }
  async start(id) {
    const before = await this.inspect(id); this.verifyPolicy(before);
    if (before.State.Status !== "created") throw runnerError("EXECUTION_ALREADY_STARTED", "任务已启动过，不能重复执行同一个任务编号");
    await this.volume(id).verify(before.Config.Labels["skoob.workspace-started-at"]);
    await this.volume(id).helper("limits");
    await docker(["start", this.name(id)]);
  }
  async status(id) {
    const container = await this.inspect(id); const state = container.State;
    const elapsed = Date.parse(state.FinishedAt) - Date.parse(state.StartedAt);
    const timeoutMs = Number(container.Config.Labels["skoob.timeout-ms"]);
    return { state: state.Status, running: state.Running, exitCode: state.Status === "exited" ? state.ExitCode : null,
      oomKilled: state.OOMKilled, timedOut: state.Status === "exited" && !state.OOMKilled && [124, 137].includes(state.ExitCode) && elapsed >= timeoutMs - 50,
      startedAt: state.StartedAt, finishedAt: state.FinishedAt, imageId: container.Image };
  }
  async stop(id) {
    const current = await this.inspect(id);
    if (current.State.Running) {
      try { await docker(["kill", "--signal", "KILL", this.name(id)]); }
      catch (error) { if ((await this.inspect(id)).State.Running) throw error; }
    }
    return this.status(id);
  }
  async preview(id, port, input) {
    previewPort(port); const request = previewRequest(input);
    const container = await this.inspect(id); this.verifyPolicy(container);
    if (!container.State.Running) throw runnerError("PREVIEW_SERVICE_UNAVAILABLE", "登记的预览服务已经停止");
    const { stdout } = await docker(["exec", "-i", "--user", "1000:1000", "--workdir", "/tmp", this.name(id),
      "node", "--input-type=module", "-e", PREVIEW_CLIENT_SOURCE], Math.ceil(PREVIEW_LIMITS.responseBytes / 3) * 4 + 65536, "utf8", JSON.stringify({ port, request }));
    let value; try { value = JSON.parse(stdout); } catch { throw runnerError("PREVIEW_INVALID_RESPONSE", "预览传输回执无效"); }
    return previewResponse(value);
  }
  async logs(id) {
    const container = await this.inspect(id); this.verifyPolicy(container);
    if (container.State.Status !== "exited") throw runnerError("EXECUTION_RUNNING", "执行停止后才能确认原始日志归档");
    await this.volume(id).verify(container.Config.Labels["skoob.workspace-started-at"]);
    const captured = await this.volume(id).helper("seal_logs");
    const buffers = {};
    for (const stream of ["stdout", "stderr"]) {
      const ref = captured[stream]; const bytes = Buffer.from(ref.data, "base64");
      if (bytes.length !== ref.byteLength || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) throw runnerError("STORAGE_INTEGRITY", "日志传输校验失败");
      buffers[stream] = bytes;
    }
    if (captured.limitBytes !== LOG_LIMIT_BYTES || buffers.stdout.length + buffers.stderr.length > LOG_LIMIT_BYTES) throw runnerError("STORAGE_INTEGRITY", "日志归档超过声明的容量限制");
    return { stdout: buffers.stdout.toString("utf8"), stderr: buffers.stderr.toString("utf8"), stdoutBytes: buffers.stdout, stderrBytes: buffers.stderr,
      retentionBytes: LOG_LIMIT_BYTES, complete: captured.complete === true, limitExceeded: captured.limitExceeded === true, captureError: captured.error };
  }
  async remove(id) {
    const container = await this.lookup(id);
    if (container?.State.Running) throw runnerError("EXECUTION_RUNNING", "停止任务后才能清理容器");
    if (container) await docker(["rm", this.name(id)]);
    await this.volume(id).remove();
  }
  async snapshot(id) {
    const container = await this.inspect(id);
    this.verifyPolicy(container);
    if (container.State.Running || container.State.Status !== "exited") throw runnerError("EXECUTION_RUNNING", "执行容器停止后才能导出工作区");
    await this.volume(id).verify(container.Config.Labels["skoob.workspace-started-at"]);
    return this.volume(id).helper("snapshot");
  }
}
