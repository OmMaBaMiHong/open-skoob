import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { GeneralAgentStore, requirePool, type GeneralRunLease, type GeneralExternalTask } from "@skoob/core/db";
import { bookFs, createGeneralSkillValidationTool, type GeneralCapability } from "@skoob/core";
import { GeneralRunnerClient } from "./runner-client.js";
import { GeneralWorkspaceService } from "./workspace-service.js";
import { readGeneralSkillWorkspace } from "./skill-workspace.js";
import { agentExecutionImageId } from "../test-helpers/agent-execution-image.js";

let child: ChildProcess; let root: string; let client: GeneralRunnerClient; let service: GeneralWorkspaceService; let store: GeneralAgentStore;
const authorize = vi.fn(async (_ownerId: string) => {});
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  root = await mkdtemp(join(tmpdir(), "skoob-workspace-integration-"));
  const imageId = await agentExecutionImageId();
  const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  const token = randomUUID() + randomUUID();
  child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: resolve(process.cwd(), "../.."), env: { ...env,
    SKOOB_AGENT_RUNNER_ROOT: join(root, "runner"), SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let stdout = ""; let stderr = "";
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Runner startup timeout")); }, 10000);
    child.stderr!.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
    child.stdout!.on("data", chunk => { stdout += String(chunk); const line = stdout.split("\n").find(line => line.includes('"listening"'));
      if (line) { clearTimeout(timeout); resolve(`http://127.0.0.1:${JSON.parse(line).port}`); } });
    child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Runner exited ${code}: ${stderr}`)); });
  });
  client = new GeneralRunnerClient(url, token); store = new GeneralAgentStore(requirePool());
  service = new GeneralWorkspaceService(requirePool(), root, client, authorize);
}, 20000);
afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; }
  if (root) await rm(root, { recursive: true, force: true });
  // 全量并发跑时 runner 子进程与 Docker 收尾都可能被调度挤压，放宽清理钩子上限。
}, 60000);
async function fixture() {
  const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const { runId } = await store.submitMessage(ownerId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "写代码统计小说角色" }],
    model: { service: "fixture", model: "raw" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
  const lease = (await store.claimRun(runId, "worker", 120000))!;
  return { lease, workspaceId: service.workspaceId(lease), capabilities: service.capabilities(lease) };
}
async function invoke(lease: GeneralRunLease, capabilities: GeneralCapability[], name: string, args: unknown, stepKey = randomUUID()) {
  const capability = capabilities.find(capability => capability.tool.name === name)!;
  await capability.preflight?.(args);
  const call = await store.prepareTool(lease, { stepKey, tool: name, input: args, sideEffect: capability.effect !== "read", replaySafe: capability.replaySafe });
  if (call.status === "succeeded") return call.receipt as { details: any };
  await store.startTool(lease, call.id);
  const receipt = await capability.tool.execute(stepKey, args, undefined, undefined);
  await store.finishTool(lease, call.id, { status: "succeeded", receipt, artifacts: await capability.artifacts?.(stepKey) });
  if ((receipt.details as { status?: string }).status === "waiting_external") await store.pauseRun(lease, "waiting_external", "代码执行中");
  return receipt as { details: any };
}
async function observe(runId: string) {
  const run = (await store.listExternalRuns(100)).find(run => run.id === runId)!;
  const task = (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => ["pending", "running"].includes(task.state))!;
  const result = (await service.observe(run, task))!;
  const applied = await store.reconcileExternalTask(run.ownerId, runId, run.revision, task.stepKey, result);
  return { run, task, result, applied };
}
async function completed(runId: string, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const observed = await observe(runId); if (observed.result.state !== "running") return observed; await delay(100); }
  throw new Error("Workspace did not complete");
}

it("validates a Skill package from its owned immutable workspace version", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 1, path: "skills/analysis/SKILL.md", expectedHash: null,
    content: "---\nname: analysis\ndescription: 统计小说角色\n---\n运行 scripts/count.py 并核对结果。" });
  await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 2, path: "skills/analysis/scripts/count.py", expectedHash: null, content: "print('角色')\n" });
  const cap = createGeneralSkillValidationTool(ref => readGeneralSkillWorkspace(service.checkpoints, f.lease, ref), ["workspace_exec"]);
  const result = await invoke(f.lease, [cap], "validate_skill_package", { workspaceId: f.workspaceId, revision: 3, path: "skills/analysis" });
  expect(result.details).toMatchObject({ valid: true, scripts: [{ path: "scripts/count.py", runtime: "python" }], manifest: { id: "analysis" } });
  const earlier = await cap.tool.execute("old", { workspaceId: f.workspaceId, revision: 2, path: "skills/analysis" });
  expect(earlier.details).toMatchObject({ valid: false, issues: [expect.objectContaining({ code: "MISSING_RESOURCE" })] });
  await expect(readGeneralSkillWorkspace(service.checkpoints, { ...f.lease, ownerId: "another-user" }, { workspaceId: f.workspaceId, revision: 3 })).rejects.toMatchObject({ code: "CHECKPOINT_NOT_FOUND" });
  await expect(cap.tool.execute("escape", { workspaceId: f.workspaceId, revision: 3, path: "../other" })).rejects.toMatchObject({ code: "INVALID_SKILL_PATH" });
});

it("imports the actual novel, runs Python and returns versioned result files and real logs to the original conversation", async () => {
  const f = await fixture();
  const first = await invoke(f.lease, f.capabilities, "workspace_list", {});
  expect(first.details).toMatchObject({ workspaceId: f.workspaceId, initialized: false, files: [] });
  expect((await requirePool().query("SELECT slug AS id FROM agent_workspace WHERE slug=$1", [f.workspaceId])).rowCount).toBe(0);
  async function* bytes() { yield Buffer.from("第一章 雨桥\n沈星走过雨桥。\n沈星回头看着盐塔。\n", "utf16le"); }
  const attachment = await service.attachments.upload(f.lease.ownerId, f.lease.sessionId, { clientUploadId: randomUUID(), filename: "小说.txt", stream: bytes() });
  await service.attachments.parse(f.lease.ownerId, f.lease.sessionId, attachment.id, 1, "utf-16le");
  const imported = await invoke(f.lease, f.capabilities, "workspace_import", { workspaceId: f.workspaceId, expectedRevision: 1, path: "novel.txt", expectedHash: null,
    source: { kind: "attachment", id: attachment.id, revision: 1 }, format: "text" });
  expect(imported.details.revision).toBe(2);
  const script = "import json\nfrom pathlib import Path\ntext=Path('novel.txt').read_text()\ncount=text.count('沈星')\nPath('counts.json').write_text(json.dumps({'沈星':count},ensure_ascii=False))\nprint(count)\n";
  const written = await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 2, path: "count.py", expectedHash: null, content: script });
  expect(written.details.revision).toBe(3); expect(written.details.artifacts).toHaveLength(1);
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 3, command: "python3 count.py", timeoutMs: 10000 });
  expect((await observe(f.lease.id)).result).toMatchObject({ state: "running", summary: "代码任务已排队" });
  const done = await completed(f.lease.id);
  expect(done.result.receipt?.details).toMatchObject({ status: "succeeded", exitCode: 0, stdout: "2\n", workspaceRevision: 4 });
  expect(done.result.artifacts?.map(artifact => artifact.title)).toEqual(["counts.json", "stdout.log", "stderr.log"]);
  for (const log of done.result.artifacts!.filter(artifact => artifact.title.endsWith(".log"))) {
    expect(log.metadata).toMatchObject({ complete: true, limitExceeded: false });
  }
  const artifact = done.result.artifacts![0]!;
  expect(JSON.parse(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, artifact.id, 1)).bytes).toString())).toEqual({ 沈星: 2 });
  await expect(service.artifacts.read("stranger", f.lease.sessionId, artifact.id, 1)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await store.reconcileExternalTask(f.lease.ownerId, f.lease.id, done.run.revision, done.task.stepKey, done.result)).toBe(false);
  const row = (await requirePool().query("SELECT *, slug AS id FROM agent_workspace WHERE slug=$1", [f.workspaceId])).rows[0];
  expect(row.revision).toBe(4); expect(JSON.parse(Buffer.from(await bookFs.readFileBinary(row.manifest_ref.key)).toString()).files).toHaveLength(3);
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts).toHaveLength(4);
}, 20000);

it("returns real installed-package output and the locked dependency identity to the original conversation", async () => {
  const response = await fetch("https://registry.npmjs.org/is-number/7.0.0", { signal: AbortSignal.timeout(15000), redirect: "error" });
  expect(response.ok).toBe(true); const metadata = await response.json();
  const f = await fixture();
  const pkg = { name: "number-analysis", version: "1.0.0", dependencies: { "is-number": "7.0.0" } };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { "": pkg,
    "node_modules/is-number": { version: metadata.version, resolved: metadata.dist.tarball, integrity: metadata.dist.integrity } } };
  for (const [index, [path, content]] of [["package.json", pkg], ["package-lock.json", lock]].entries()) {
    await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: index + 1, expectedHash: null, path, content: JSON.stringify(content) });
  }
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 3, timeoutMs: 30000,
    command: "node -e \"const n=require('is-number'); require('fs').writeFileSync('number.json', JSON.stringify({valid:n('42')}))\"" });
  const done = await completed(f.lease.id, 120000);
  expect(done.result.state).toBe("succeeded");
  expect(done.result.receipt?.details).toMatchObject({ status: "succeeded", dependencyLockHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const result = done.result.artifacts!.find(artifact => artifact.title === "number.json")!;
  expect(JSON.parse(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, result.id, 1)).bytes).toString())).toEqual({ valid: true });
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(artifact => artifact.id === result.id)).toBe(true);
}, 45000);

it("generates a missing npm lock and returns it with actual installed-package output through the original conversation", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 1, expectedHash: null, path: "package.json",
    content: JSON.stringify({ name: "auto-number-analysis", dependencies: { "is-number": "^7.0.0" } }) });
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 2, timeoutMs: 30000,
    command: "node -e \"require('fs').writeFileSync('number.json', JSON.stringify({valid:require('is-number')('42')}))\"" });
  const done = await completed(f.lease.id, 300000);
  expect(done.result.state).toBe("succeeded");
  expect(done.result.receipt?.details).toMatchObject({ status: "succeeded", workspaceRevision: 3, dependencyLockHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const lock = done.result.artifacts!.find(artifact => artifact.title === "package-lock.json")!;
  expect(lock).toBeDefined();
  const content = JSON.parse(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, lock.id, 1)).bytes).toString());
  expect(content.packages["node_modules/is-number"].version).toBe("7.0.0");
  const output = done.result.artifacts!.find(artifact => artifact.title === "number.json")!;
  expect(JSON.parse(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, output.id, 1)).bytes).toString())).toEqual({ valid: true });
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(artifact => artifact.id === lock.id)).toBe(true);
}, 180000);

it("resolves Python requirements and returns a platform-compatible native wheel result plus the full lock", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 1, expectedHash: null, path: "requirements.txt", content: "MarkupSafe==3.0.2\n" });
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 2, timeoutMs: 30000,
    command: "python3 -c \"from markupsafe import escape, _speedups; from pathlib import Path; Path('escaped.txt').write_text(str(escape('<沈星>'))); print(_speedups.__name__)\"" });
  const done = await completed(f.lease.id, 300000);
  expect(done.result.state).toBe("succeeded");
  expect(done.result.receipt?.details).toMatchObject({ status: "succeeded", workspaceRevision: 3, dependencyLockHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const lock = done.result.artifacts!.find(artifact => artifact.title === "requirements.lock")!;
  expect(lock).toBeDefined();
  const content = Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, lock.id, 1)).bytes).toString();
  expect(content).toMatch(/markupsafe==3\.0\.2 --hash=sha256:[a-f0-9]{64}/);
  const output = done.result.artifacts!.find(artifact => artifact.title === "escaped.txt")!;
  expect(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, output.id, 1)).bytes).toString()).toBe("&lt;沈星&gt;");
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(artifact => artifact.id === lock.id)).toBe(true);
}, 180000);

it("builds a hash-locked Python source distribution and returns its actual native result to the original conversation", async () => {
  const response = await fetch("https://pypi.org/pypi/MarkupSafe/3.0.3/json", { signal: AbortSignal.timeout(20000) });
  expect(response.ok).toBe(true); const metadata = await response.json();
  const source = metadata.urls.find((file: { packagetype: string }) => file.packagetype === "sdist");
  expect(source).toBeDefined(); const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: 1, expectedHash: null, path: "requirements.lock",
    content: `MarkupSafe==3.0.3 --hash=sha256:${source.digests.sha256}\n` });
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 2, timeoutMs: 45000,
    command: "python3 -c \"from markupsafe import escape, _speedups; from pathlib import Path; assert _speedups.__file__.endswith('.so'); Path('source-result.txt').write_text(str(escape('<沈星>'))); print('SOURCE_BUILD_IN_CONVERSATION')\"" });
  const done = await completed(f.lease.id, 300000);
  expect(done.result.receipt?.details, JSON.stringify(done.result.receipt?.details)).toMatchObject({ status: "succeeded", exitCode: 0, stdout: expect.stringContaining("SOURCE_BUILD_IN_CONVERSATION") });
  expect((done.result.receipt?.details as { stdout: string }).stdout).toMatch(/Building wheel for [Mm]arkup[Ss]afe/);
  const output = done.result.artifacts!.find(artifact => artifact.title === "source-result.txt")!;
  expect(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, output.id, 1)).bytes).toString()).toBe("&lt;沈星&gt;");
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(artifact => artifact.id === output.id)).toBe(true);
}, 210000);

it("runs project install scripts and returns a compiled native program and its result to the original conversation", async () => {
  const f = await fixture();
  const pkg = { name: "compiled-project", version: "1.0.0", scripts: { install: "c++ -O2 counter.cpp -o counter" } };
  const files = { "package.json": JSON.stringify(pkg), "package-lock.json": JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { "": pkg } }),
    "counter.cpp": '#include <fstream>\n#include <iostream>\nint main() { std::ofstream("result.json") << "{\\"count\\":3}"; std::cout << "CPP_IN_CONVERSATION\\n"; }\n' };
  for (const [index, [path, content]] of Object.entries(files).entries()) {
    await invoke(f.lease, f.capabilities, "workspace_write", { workspaceId: f.workspaceId, expectedRevision: index + 1, expectedHash: null, path, content });
  }
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 4, timeoutMs: 15000, command: "./counter" });
  const done = await completed(f.lease.id, 120000);
  expect(done.result.state).toBe("succeeded");
  expect(done.result.receipt?.details).toMatchObject({ status: "succeeded", exitCode: 0, workspaceRevision: 5, stdout: expect.stringContaining("CPP_IN_CONVERSATION") });
  const output = done.result.artifacts!.find(artifact => artifact.title === "result.json")!;
  expect(JSON.parse(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, output.id, 1)).bytes).toString())).toEqual({ count: 3 });
  const binary = done.result.artifacts!.find(artifact => artifact.title === "counter")!;
  expect(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, binary.id, 1)).bytes).subarray(1, 4).toString()).toBe("ELF");
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(artifact => artifact.id === binary.id)).toBe(true);
}, 45000);

it("keeps exact versions, rejects conflicting writes, and recovers a lost write receipt with the same request", async () => {
  const f = await fixture(); const step = randomUUID(); const args = { workspaceId: f.workspaceId, expectedRevision: 1, path: "index.ts", expectedHash: null, content: "console.log('雪夜')" };
  const capability = f.capabilities.find(capability => capability.tool.name === "workspace_write")!;
  const call = await store.prepareTool(f.lease, { stepKey: step, tool: "workspace_write", input: args, sideEffect: true, replaySafe: true });
  await store.startTool(f.lease, call.id);
  expect((await capability.tool.execute(step, args, undefined, undefined)).details).toMatchObject({ revision: 2 });
  await requirePool().query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.lease.id]);
  await store.recoverExpiredRuns();
  const recovered = (await store.claimRun(f.lease.id, "recovered", 120000))!;
  const replay = await invoke(recovered, service.capabilities(recovered), "workspace_write", args, step);
  expect(replay.details.revision).toBe(2);
  const conflict = await invoke(recovered, service.capabilities(recovered), "workspace_write", { ...args, content: "overwritten" });
  expect(conflict.details).toMatchObject({ status: "failed", code: "FILE_CHANGED" });
  const read = await invoke(recovered, service.capabilities(recovered), "workspace_read", { workspaceId: f.workspaceId, path: "index.ts" });
  expect(read.details.text).toBe(args.content);
  const patch = await invoke(recovered, service.capabilities(recovered), "workspace_patch", { workspaceId: f.workspaceId, expectedRevision: 2, path: "index.ts", expectedHash: read.details.sha256, oldText: "雪夜", newText: "雨桥" });
  expect(patch.details.revision).toBe(3);
  const restored = await invoke(recovered, service.capabilities(recovered), "workspace_restore", { workspaceId: f.workspaceId, expectedRevision: 3, sourceRevision: 2 });
  expect(restored.details.revision).toBe(4);
  expect((await invoke(recovered, service.capabilities(recovered), "workspace_read", { workspaceId: f.workspaceId, path: "index.ts", revision: 3 })).details.text).toContain("雨桥");
  expect((await invoke(recovered, service.capabilities(recovered), "workspace_read", { workspaceId: f.workspaceId, path: "index.ts" })).details.text).toContain("雪夜");
});

it("records cancellation before dispatch and prevents a late POST from starting code", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 1, command: "echo forbidden > late.txt" });
  await store.requestCancel(f.lease.ownerId, f.lease.id);
  const stopped = await observe(f.lease.id);
  expect(stopped.result.state).toBe("cancelled");
  const job = await client.execute(f.lease, f.workspaceId, stopped.task.metadata.request as any);
  expect(job.status).toBe("cancelled"); expect((await client.list(f.lease, f.workspaceId)).files).toHaveLength(0);
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).runs[0]?.status).toBe("cancelled");
});

it("keeps a failed execution and its actual stderr without reporting success", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 1, command: "python3 -c 'raise ValueError(\"fixture failure\")'", timeoutMs: 10000 });
  const done = await completed(f.lease.id);
  expect(done.result.state).toBe("failed"); expect(done.result.receipt?.details).toMatchObject({ exitCode: 1, status: "failed" });
  const stderr = done.result.artifacts!.find(artifact => artifact.title === "stderr.log")!;
  expect(Buffer.from((await service.artifacts.read(f.lease.ownerId, f.lease.sessionId, stderr.id, 1)).bytes).toString()).toContain("ValueError: fixture failure");
}, 20000);

it("rejects foreign workspaces and attachments before creating a side-effect ledger entry", async () => {
  const first = await fixture(); const second = await fixture();
  await expect(invoke(second.lease, second.capabilities, "workspace_write", { workspaceId: first.workspaceId, expectedRevision: 1, path: "stolen.txt", expectedHash: null, content: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  async function* bytes() { yield Buffer.from("秘密小说"); }
  const attachment = await service.attachments.upload(first.lease.ownerId, first.lease.sessionId, { clientUploadId: randomUUID(), filename: "private.txt", stream: bytes() });
  await expect(invoke(second.lease, second.capabilities, "workspace_import", { workspaceId: second.workspaceId, expectedRevision: 1, path: "stolen.txt", expectedHash: null,
    source: { kind: "attachment", id: attachment.id, revision: 1 }, format: "text" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await requirePool().query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1", [second.lease.id])).rowCount).toBe(0);
  expect((await requirePool().query("SELECT slug AS id FROM agent_workspace WHERE slug=$1", [second.workspaceId])).rowCount).toBe(0);
});

it("reconciles a lost execution POST response by querying the original request, without running a counter twice", async () => {
  const f = await fixture();
  await invoke(f.lease, f.capabilities, "workspace_exec", { workspaceId: f.workspaceId, expectedRevision: 1,
    command: "python3 -c \"from pathlib import Path; p=Path('counter.txt'); p.write_text(str(int(p.read_text())+1) if p.exists() else '1')\"", timeoutMs: 10000 });
  const dispatch = client.execute.bind(client);
  const uncertain = vi.spyOn(client, "execute").mockImplementationOnce(async (...args) => { await dispatch(...args); throw new Error("Lost response after dispatch"); });
  await expect(observe(f.lease.id)).rejects.toThrow("Lost response");
  uncertain.mockRestore();
  const secondPost = vi.spyOn(client, "execute");
  try {
    const done = await completed(f.lease.id);
    expect(done.result.state).toBe("succeeded"); expect(secondPost).not.toHaveBeenCalled();
    expect(Buffer.from((await client.read(f.lease, f.workspaceId, "counter.txt")).data, "base64").toString()).toBe("1");
  } finally { secondPost.mockRestore(); }
}, 20000);
