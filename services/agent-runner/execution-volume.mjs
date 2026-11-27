import { docker } from "./docker-cli.mjs";
import { runnerError } from "./workspace.mjs";
import { LOG_VOLUME_BYTES, CAPTURE_ROOT } from "./capture-protocol.mjs";
import { DEPENDENCY_LIMITS, PACKAGE_ROOT } from "./dependencies.mjs";

const label = "skoob.general-agent.workspace";
const options = "size=67108864,nr_inodes=2048,uid=1000,gid=1000,mode=0777,nosuid,nodev";
const captureOptions = `size=${LOG_VOLUME_BYTES},nr_inodes=256,uid=1000,gid=1000,mode=0700,nosuid,nodev`;
const packageOptions = `size=${DEPENDENCY_LIMITS.volumeBytes},nr_inodes=256,uid=1000,gid=1000,mode=0700,nosuid,nodev`;
/** A bounded tmpfs volume remains mounted by a non-executing holder while the
 * job stops. Final snapshots live in SQLite/managed storage; reboot loss of the
 * temporary volume is reported explicitly, never as an empty successful export. */
export class ExecutionVolume {
  constructor(imageId, hash) {
    this.imageId = imageId; this.hash = hash;
    this.name = `skoob-agent-volume-${hash}`; this.holder = `skoob-agent-holder-${hash}`;
    this.captureName = `skoob-agent-capture-${hash}`;
    this.packageName = `skoob-agent-packages-${hash}`;
  }
  async lookupHolder() {
    const list = await docker(["container", "ls", "--all", "--filter", `name=${this.holder}`, "--format", "{{.Names}}"]);
    if (!list.stdout.split(/\r?\n/).includes(this.holder)) return null;
    const container = JSON.parse((await docker(["inspect", this.holder])).stdout)[0];
    if (container.Config?.Labels?.[label] !== this.hash) throw runnerError("RUNNER_IDENTITY_MISMATCH", "工作区保留容器不属于该任务");
    return container;
  }
  async lookupVolume(name = this.name) {
    if (![this.name, this.captureName, this.packageName].includes(name)) throw runnerError("RUNNER_IDENTITY_MISMATCH", "临时卷不属于该任务");
    const list = await docker(["volume", "ls", "--filter", `name=${name}`, "--format", "{{.Name}}"]);
    if (!list.stdout.split(/\r?\n/).includes(name)) return null;
    const volume = JSON.parse((await docker(["volume", "inspect", name])).stdout)[0];
    if (volume.Labels?.[label] !== this.hash) throw runnerError("RUNNER_IDENTITY_MISMATCH", "临时卷不属于该任务");
    return volume;
  }
  async verify(startedAt) {
    const container = await this.lookupHolder();
    if (!container?.State.Running || (startedAt && container.State.StartedAt !== startedAt)) throw runnerError("WORKSPACE_LOST", "临时工作区已丢失或重启，保留上次持久快照");
    const config = container.HostConfig; const mounts = container.Mounts.filter(mount => mount.Type !== "tmpfs");
    if (container.Image !== this.imageId || container.Config.User !== "1000:1000" || !config.ReadonlyRootfs || config.Privileged || config.NetworkMode !== "none"
      || config.Memory !== 536870912 || config.MemorySwap !== 536870912 || config.PidsLimit !== 32 || config.NanoCpus !== 500000000 || !config.Init || !config.CapDrop?.includes("ALL")
      || !config.SecurityOpt?.some(option => option.startsWith("no-new-privileges")) || mounts.length !== 3
      || !mounts.some(mount => mount.Type === "volume" && mount.Name === this.name && mount.Destination === "/workspace" && mount.RW)
      || !mounts.some(mount => mount.Type === "volume" && mount.Name === this.captureName && mount.Destination === CAPTURE_ROOT && mount.RW)
      || !mounts.some(mount => mount.Type === "volume" && mount.Name === this.packageName && mount.Destination === PACKAGE_ROOT && mount.RW)) throw runnerError("RUNNER_POLICY_MISMATCH", "工作区保留容器的隔离策略无效");
    const volume = await this.lookupVolume();
    if (volume?.Driver !== "local" || volume.Options?.type !== "tmpfs" || volume.Options?.device !== "tmpfs" || volume.Options?.o !== options) throw runnerError("RUNNER_POLICY_MISMATCH", "临时卷未应用固定容量限制");
    const capture = await this.lookupVolume(this.captureName);
    if (capture?.Driver !== "local" || capture.Options?.type !== "tmpfs" || capture.Options?.device !== "tmpfs" || capture.Options?.o !== captureOptions) throw runnerError("RUNNER_POLICY_MISMATCH", "日志卷未应用固定容量限制");
    const packages = await this.lookupVolume(this.packageName);
    if (packages?.Driver !== "local" || packages.Options?.type !== "tmpfs" || packages.Options?.device !== "tmpfs" || packages.Options?.o !== packageOptions) throw runnerError("RUNNER_POLICY_MISMATCH", "依赖包卷未应用固定容量限制");
    return container;
  }
  async helper(action, input) {
    const output = await docker(["exec", "-i", this.holder, "node", "/opt/runner/volume-helper.mjs", action], 90 * 1024 * 1024, "utf8", input === undefined ? undefined : JSON.stringify(input));
    let payload; try { payload = JSON.parse(output.stdout); }
    catch { throw runnerError("WORKSPACE_RESULT_UNCERTAIN", "工作区辅助进程回执不完整，请核实原结果"); }
    if (payload.error) throw runnerError(payload.error.code, payload.error.message);
    return payload.result;
  }
  async create(snapshot, dependencies = { version: 1, planHash: "0".repeat(64), npm: false, python: false, archives: [] }) {
    // The caller established that no execution container exists. A partial import
    // before a process crash can therefore be discarded and restored safely.
    await this.remove();
    await docker(["volume", "create", "--driver", "local", "--label", `${label}=${this.hash}`, "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", `o=${options}`, this.name]);
    await docker(["volume", "create", "--driver", "local", "--label", `${label}=${this.hash}`, "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", `o=${captureOptions}`, this.captureName]);
    await docker(["volume", "create", "--driver", "local", "--label", `${label}=${this.hash}`, "--opt", "type=tmpfs", "--opt", "device=tmpfs", "--opt", `o=${packageOptions}`, this.packageName]);
    await docker(["create", "--name", this.holder, "--label", `${label}=${this.hash}`, "--init", "--read-only", "--network", "none",
      "--cpus", "0.5", "--memory", "512m", "--memory-swap", "512m", "--pids-limit", "32", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", "1000:1000", "--workdir", "/", "--log-driver", "none", "--mount", `type=volume,source=${this.name},target=/workspace,volume-nocopy`,
      "--mount", `type=volume,source=${this.captureName},target=${CAPTURE_ROOT},volume-nocopy`,
      "--mount", `type=volume,source=${this.packageName},target=${PACKAGE_ROOT},volume-nocopy`,
      this.imageId, "node", "/opt/runner/log-collector.mjs"]);
    await docker(["start", this.holder]);
    const holder = await this.verify();
    await this.helper("restore", snapshot);
    await this.helper("restore_dependencies", dependencies);
    await this.helper("capture_ready");
    return holder.State.StartedAt;
  }
  async remove() {
    const holder = await this.lookupHolder();
    if (holder) await docker(["rm", "--force", this.holder]);
    for (const name of [this.name, this.captureName, this.packageName]) if (await this.lookupVolume(name)) await docker(["volume", "rm", name]);
  }
}
