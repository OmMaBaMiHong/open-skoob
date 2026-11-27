import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { docker } from "./docker-cli.mjs";
import { runnerError } from "./workspace.mjs";

const identity = id => createHash("sha256").update(id).digest("hex");
export async function removeDependencyResolver(id, imageId) {
  const key = identity(id); const name = `skoob-agent-resolver-${key}`;
  const { stdout } = await docker(["container", "ls", "-aq", "--filter", `name=^/${name}$`]);
  if (!stdout.trim()) return;
  const container = JSON.parse((await docker(["container", "inspect", name])).stdout)[0];
  if (container.Image !== imageId || container.Config?.Labels?.["skoob.agent.resolver"] !== key) throw runnerError("RUNNER_POLICY_MISMATCH", "解析容器身份不匹配");
  await docker(["container", "rm", "--force", name]);
}
export async function resolveDependencyLock({ id, imageId, manifest, ecosystem, fetchRegistry, signal }) {
  const maxManifestBytes = ecosystem === "npm-plan" ? 10 * 1024 * 1024 : 1024 * 1024;
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId) || typeof manifest !== "string" || Buffer.byteLength(manifest) > maxManifestBytes || !["npm", "python", "npm-plan", "python-locked"].includes(ecosystem)) throw runnerError("DEPENDENCY_LOCK_INVALID", "依赖解析需要固定镜像及有界依赖清单");
  const image = JSON.parse((await docker(["image", "inspect", imageId])).stdout)[0];
  if (image.Config?.Labels?.["skoob.agent.dependency-resolver"] !== "2") throw runnerError("RUNNER_POLICY_MISMATCH", "执行镜像尚未提供完整依赖解析，请构建新版镜像");
  if (["npm-plan", "python-locked"].includes(ecosystem) && image.Config?.Labels?.["skoob.agent.dependency-selection"] !== "2") throw runnerError("RUNNER_POLICY_MISMATCH", "执行镜像尚未提供完整平台依赖选择，请构建新版镜像");
  const python = ecosystem.startsWith("python");
  if (python && image.Config?.Labels?.["skoob.agent.python-source"] !== "1") throw runnerError("RUNNER_POLICY_MISMATCH", "执行镜像尚未提供Python源码构建，请构建新版镜像");
  // Python source metadata/build hooks can load native modules or run a compiler.
  // npm's metadata-only resolver retains noexec; neither gets user workspaces.
  const tmpfs = `rw,nosuid,nodev,${python ? "" : "noexec,"}size=134217728,nr_inodes=16384,mode=1777`;
  const key = identity(id); const name = `skoob-agent-resolver-${key}`;
  await removeDependencyResolver(id, imageId); signal.throwIfAborted();
  try {
    await docker(["create", "--name", name, "--label", `skoob.agent.resolver=${key}`, "--interactive", "--network=none", "--read-only", "--user=1000:1000",
      "--cap-drop=ALL", "--security-opt=no-new-privileges", "--init", "--cpus=1", "--memory=512m", "--memory-swap=512m", "--pids-limit=64", "--log-driver=none",
      "--tmpfs", `/tmp:${tmpfs}`, imageId,
      "/usr/bin/timeout", "--signal=TERM", "--kill-after=1", "300s", "node", `/opt/runner/resolve-${ecosystem}.mjs`]);
    const container = JSON.parse((await docker(["container", "inspect", name])).stdout)[0]; const policy = container.HostConfig;
    if (container.Image !== imageId || container.Config.User !== "1000:1000" || container.Config.Labels?.["skoob.agent.resolver"] !== key
      || policy.NetworkMode !== "none" || !policy.ReadonlyRootfs || policy.Privileged || !policy.Init || !policy.CapDrop?.includes("ALL")
      || !policy.SecurityOpt?.some(value => value.startsWith("no-new-privileges")) || policy.NanoCpus !== 1000000000
      || policy.Memory !== 512 * 1024 * 1024 || policy.MemorySwap !== policy.Memory || policy.PidsLimit !== 64 || container.Mounts.length !== 0
      || policy.LogConfig?.Type !== "none" || Object.keys(policy.Tmpfs ?? {}).length !== 1
      || policy.Tmpfs["/tmp"] !== tmpfs) throw runnerError("RUNNER_POLICY_MISMATCH", "依赖解析器未实际应用固定隔离限制");
    signal.throwIfAborted();
    return await new Promise((resolve, reject) => {
      const child = spawn("docker", ["start", "--attach", "--interactive", name], { stdio: ["pipe", "pipe", "pipe"] });
      let buffer = ""; let lock; let failure; let count = 0; let total = 0; let active = 0; const requests = new Set();
      const network = new AbortController(); const requestSignal = AbortSignal.any([signal, network.signal]);
      const fail = error => { failure ??= error; network.abort(); child.stdin.destroy(); child.kill(); };
      const abort = () => fail(runnerError("DEPENDENCY_FETCH_ABORTED", "依赖解析已取消或超时"));
      signal.addEventListener("abort", abort, { once: true }); if (signal.aborted) abort();
      child.stdin.on("error", () => {}); child.stdout.setEncoding("utf8");
      // stderr 留尾部 4KB：解析容器挂掉时把它附进错误，否则只有一句「未生成完整锁文件」无从排查。
      let stderrTail = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderrTail = (stderrTail + chunk).slice(-4096); });
      child.stdout.on("data", data => {
        buffer += data;
        if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) { fail(runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析输出超过上限")); return; }
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          let message; try { message = JSON.parse(line); } catch { fail(runnerError("DEPENDENCY_LOCK_INVALID", "依赖解析响应无效")); return; }
          if (message.type === "lock" && typeof message.lock === "string" && !lock) lock = message.lock;
          else if (message.type === "error") fail(runnerError("DEPENDENCY_RESOLUTION_FAILED", `${ecosystem}依赖解析失败：${String(message.message).slice(0, 65536)}`));
          else if (message.type === "registry" && Number.isSafeInteger(message.id) && !requests.has(message.id) && ++count <= 256 && active < 8) {
            requests.add(message.id); active++;
            void (async () => {
              const { bytes, contentType } = await fetchRegistry(message.path, Math.min(32 * 1024 * 1024, 64 * 1024 * 1024 - total), requestSignal);
              total += bytes.length;
              if (bytes.length > 32 * 1024 * 1024 || total > 64 * 1024 * 1024) throw runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析响应超过容量限制");
              if (!child.stdin.destroyed) child.stdin.write(JSON.stringify({ id: message.id, ok: true, contentType, data: bytes.toString("base64") }) + "\n");
            })().catch(fail).finally(() => { active--; });
          } else { fail(runnerError("DEPENDENCY_RESOURCE_LIMIT", "依赖解析请求无效或超过256次上限")); return; }
        }
      });
      child.once("error", () => fail(runnerError("RUNNER_DOCKER_FAILED", "无法连接依赖解析容器")));
      child.once("close", code => {
        signal.removeEventListener("abort", abort); network.abort();
        const stderrNote = stderrTail.trim() ? `：${stderrTail.trim().slice(-2048)}` : "";
        if (failure) reject(failure);
        else if (code !== 0 || !lock) reject(runnerError("DEPENDENCY_RESOLUTION_FAILED", `未生成完整锁文件，用户代码未启动${stderrNote}`));
        else resolve(lock);
      });
      child.stdin.write(JSON.stringify({ type: "manifest", manifest }) + "\n");
    });
  } finally { await removeDependencyResolver(id, imageId); }
}
