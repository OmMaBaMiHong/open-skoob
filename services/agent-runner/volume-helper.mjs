import { statfs, readFile, writeFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { snapshotWorkspace, restoreWorkspace, runnerError, WORKSPACE_LIMITS } from "./workspace.mjs";
import { CAPTURE_ROOT, LOG_LIMIT_BYTES, LOG_VOLUME_BYTES } from "./capture-protocol.mjs";
import { PACKAGE_ROOT, DEPENDENCY_LIMITS, validateDependencyBundle } from "./dependencies.mjs";

// Fixed helper in a read-only image. The holder never runs user code. Callers
// serialize mutations and stop the execution container before exporting.
try {
  const fs = await statfs("/workspace");
  if (fs.type !== 0x01021994 || fs.blocks * fs.bsize !== WORKSPACE_LIMITS.totalBytes || fs.files > 2048) {
    throw runnerError("RUNNER_POLICY_MISMATCH", "工作区实际文件系统未应用容量和inode限制");
  }
  const action = process.argv[2];
  let result;
  if (action === "limits") result = { byteLimit: fs.blocks * fs.bsize, inodeLimit: fs.files };
  else if (["capture_ready", "seal_logs"].includes(action)) {
    const captureFs = await statfs(CAPTURE_ROOT);
    if (captureFs.type !== 0x01021994 || captureFs.blocks * captureFs.bsize !== LOG_VOLUME_BYTES || captureFs.files > 256) throw runnerError("RUNNER_POLICY_MISMATCH", "日志文件系统未应用实际容量限制");
    if (action === "seal_logs") await writeFile(`${CAPTURE_ROOT}/seal.request`, "seal", { mode: 0o600 });
    const deadline = Date.now() + 5000; let manifest; let ready = false;
    while (Date.now() < deadline) {
      try {
        manifest = JSON.parse(await readFile(`${CAPTURE_ROOT}/manifest.json`, "utf8"));
        if (action === "capture_ready" && (await stat(`${CAPTURE_ROOT}/socket`)).isSocket()) { ready = true; break; }
        if (action === "seal_logs" && manifest.sealed) break;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
      await setTimeout(25);
    }
    if (!manifest || manifest.version !== 1 || manifest.limitBytes !== LOG_LIMIT_BYTES || (action === "seal_logs" && !manifest.sealed) || (action === "capture_ready" && !ready)) throw runnerError("LOG_CAPTURE_PENDING", "日志尚未确认完整归档，请继续核实原任务");
    if (action === "capture_ready") result = { ready: true };
    else {
      const logs = {};
      for (const stream of ["stdout", "stderr"]) {
        const bytes = await readFile(`${CAPTURE_ROOT}/${stream}.log`); const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (bytes.length !== manifest[`${stream}Bytes`] || sha256 !== manifest[`${stream}Sha256`]) throw runnerError("STORAGE_INTEGRITY", "原始日志长度或hash不匹配");
        logs[stream] = { data: bytes.toString("base64"), byteLength: bytes.length, sha256 };
      }
      result = { complete: manifest.complete, limitExceeded: manifest.limitExceeded, limitBytes: LOG_LIMIT_BYTES, error: manifest.error, ...logs };
    }
  }
  else if (action === "snapshot") result = await snapshotWorkspace("/workspace");
  else if (["restore", "restore_dependencies"].includes(action)) {
    let size = 0; const chunks = [];
    for await (const chunk of process.stdin) {
      size += chunk.length; if (size > 90 * 1024 * 1024) throw runnerError("RESOURCE_LIMIT", "快照请求过大"); chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (action === "restore") await restoreWorkspace("/workspace", input);
    else {
      const packageFs = await statfs(PACKAGE_ROOT);
      if (packageFs.type !== 0x01021994 || packageFs.blocks * packageFs.bsize !== DEPENDENCY_LIMITS.volumeBytes || packageFs.files > 256) throw runnerError("RUNNER_POLICY_MISMATCH", "依赖归档文件系统限制无效");
      const bundle = validateDependencyBundle(input);
      for (const archive of bundle.archives) await writeFile(`${PACKAGE_ROOT}/${archive.filename}`, Buffer.from(archive.data, "base64"), { flag: "wx", mode: 0o400 });
      await writeFile(`${PACKAGE_ROOT}/manifest.json`, JSON.stringify({ ...bundle, archives: bundle.archives.map(({ data, ...ref }) => ref) }), { flag: "wx", mode: 0o400 });
    }
    result = { restored: true };
  } else throw runnerError("INVALID_REQUEST", "工作区辅助操作无效");
  process.stdout.write(JSON.stringify({ result }));
} catch (error) {
  // Only the host consumes this envelope. User file contents cannot replace the helper.
  process.stdout.write(JSON.stringify({ error: { code: error.code === "ENOSPC" ? "RESOURCE_LIMIT" : error.expose ? error.code : "EXPORT_FAILED",
    message: error.code === "ENOSPC" ? "工作区文件超过实际文件系统容量或inode限制" : error.expose ? error.message : "工作区快照操作失败" } }));
}
