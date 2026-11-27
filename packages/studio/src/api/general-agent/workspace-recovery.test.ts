import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { beforeAll, expect, it, vi } from "vitest";
import { GeneralAgentStore, requirePool, type GeneralRunLease, type GeneralExternalTask } from "@skoob/core/db";
import { bookFs } from "@skoob/core";
import { GeneralRunnerClient } from "./runner-client.js";
import { GeneralWorkspaceService } from "./workspace-service.js";
import { WorkspaceCheckpoints } from "./workspace-checkpoints.js";
import { agentExecutionImageId } from "../test-helpers/agent-execution-image.js";

// The real migration fixture uses the database driver's owning package.
const { Pool } = createRequire(resolve(process.cwd(), "../core/package.json"))("pg");

let imageId: string; let store: GeneralAgentStore;
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  imageId = await agentExecutionImageId();
  store = new GeneralAgentStore(requirePool());
});
async function stop(child: ChildProcess) {
  if (child.exitCode === null && child.signalCode === null) { const closed = once(child, "exit"); child.kill("SIGTERM"); await closed; }
}
async function fixture(action: (f: { root: string; lease: GeneralRunLease; id: string; source: GeneralWorkspaceService; target: GeneralWorkspaceService;
  replaceSource: () => Promise<void> }) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "skoob-checkpoint-integration-")); const children: ChildProcess[] = [];
  const token = randomUUID() + randomUUID();
  async function start(directory: string, port = 0) {
    const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
    const child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: resolve(process.cwd(), "../.."), env: { ...env,
      SKOOB_AGENT_RUNNER_ROOT: directory, SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    const assigned = await new Promise<number>((resolve, reject) => {
      let output = ""; child.stderr!.resume(); const timer = setTimeout(() => { child.kill(); reject(new Error("Runner startup timeout")); }, 10000);
      child.stdout!.on("data", bytes => { output += String(bytes); const line = output.split("\n").find(line => line.includes('"listening"'));
        if (line) { clearTimeout(timer); resolve(JSON.parse(line).port); } });
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`Runner startup exited ${code}`)); });
    });
    return { child, port: assigned, runner: new GeneralRunnerClient(`http://127.0.0.1:${assigned}`, token) };
  }
  try {
    const first = await start(join(root, "source")); const second = await start(join(root, "target"));
    const source = new GeneralWorkspaceService(requirePool(), root, first.runner, async () => {});
    const target = new GeneralWorkspaceService(requirePool(), root, second.runner, async () => {});
    const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
    const { runId } = await store.submitMessage(ownerId, { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "恢复代码工作区并继续运行" }],
      model: { service: "fixture", model: "raw" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" });
    const lease = (await store.claimRun(runId, "worker", 120000))!;
    await action({ root, lease, id: source.workspaceId(lease), source, target,
      replaceSource: async () => { await stop(first.child); await start(join(root, "replacement"), first.port); } });
  } finally { for (const child of children) await stop(child); await rm(root, { recursive: true, force: true }); }
}
async function act(service: GeneralWorkspaceService, lease: GeneralRunLease, name: string, args: unknown, step = randomUUID()) {
  const tool = service.capabilities(lease).find(item => item.tool.name === name)!; expect(tool).toBeDefined();
  await tool.preflight?.(args);
  const call = await store.prepareTool(lease, { stepKey: step, tool: name, input: args, sideEffect: tool.effect !== "read", replaySafe: tool.replaySafe });
  if (call.status === "succeeded") return (call.receipt as { details: any }).details;
  await store.startTool(lease, call.id); const receipt = await tool.tool.execute(step, args, undefined, undefined);
  await store.finishTool(lease, call.id, { status: "succeeded", receipt, artifacts: await tool.artifacts?.(step) });
  return receipt.details as any;
}
async function write(service: GeneralWorkspaceService, lease: GeneralRunLease, id: string, path = "main.py", content = "from pathlib import Path\np=Path('count.txt')\np.write_text('1')\nprint('RECOVERED')\n", revision = 1) {
  return act(service, lease, "workspace_write", { workspaceId: id, expectedRevision: revision, path, expectedHash: null, content });
}
async function external(lease: GeneralRunLease) {
  const run = (await store.readSnapshot(lease.ownerId, lease.sessionId)).runs.find(item => item.id === lease.id)!;
  return { run, task: (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.kind === "workspace_exec")! };
}

it("reads durable history after node replacement, restores the latest revision, and runs real Python on the new node", () => fixture(async f => {
  await write(f.source, f.lease, f.id); await write(f.source, f.lease, f.id, "note.txt", "盐塔", 2);
  const old = await f.source.runner.workspace(f.lease, f.id);
  expect(await act(f.target, f.lease, "workspace_list", {})).toMatchObject({ revision: 3, recoveryRequired: true });
  const file = await act(f.target, f.lease, "workspace_read", { workspaceId: f.id, path: "main.py", revision: 2 });
  expect(file.fromCheckpoint).toBe(true); expect(file.text).toContain("RECOVERED");
  expect(await act(f.target, f.lease, "workspace_recover", { workspaceId: f.id, expectedRevision: 3 })).toMatchObject({ status: "succeeded", revision: 3, recovered: true });
  const current = await f.target.runner.workspace(f.lease, f.id); expect(current.incarnation).not.toBe(old.incarnation);
  expect((await f.source.runner.workspace(f.lease, f.id)).revision).toBe(3);
  // Historical files remain readable from business storage even though only
  // the current checkpoint was imported into the replacement runner.
  expect((await act(f.target, f.lease, "workspace_read", { workspaceId: f.id, path: "main.py", revision: 2 })).fromCheckpoint).toBe(true);
  expect(await act(f.target, f.lease, "workspace_restore", { workspaceId: f.id, expectedRevision: 3, sourceRevision: 2 })).toMatchObject({ revision: 4 });
  expect((await f.target.runner.list(f.lease, f.id)).files.some(file => file.path === "note.txt")).toBe(false);
  await act(f.target, f.lease, "workspace_exec", { workspaceId: f.id, expectedRevision: 4, command: "python3 main.py", timeoutMs: 10000 });
  await store.pauseRun(f.lease, "waiting_external", "代码执行中");
  const end = Date.now() + 15000; let done;
  while (Date.now() < end) {
    const { run, task } = await external(f.lease); const result = (await f.target.observe(run, task))!;
    await store.reconcileExternalTask(run.ownerId, run.id, run.revision, task.stepKey, result);
    if (result.state !== "running") { done = result; break; } await delay(100);
  }
  expect(done?.receipt?.details).toMatchObject({ status: "succeeded", stdout: "RECOVERED\n", workspaceRevision: 5 });
  expect(Buffer.from((await f.target.runner.read(f.lease, f.id, "count.txt")).data, "base64").toString()).toBe("1");
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.some(item => item.title === "count.txt")).toBe(true);
}), 30000);

it("recovers the same imported workspace after the HTTP response is lost and the agent lease restarts", () => fixture(async f => {
  await write(f.source, f.lease, f.id); const step = randomUUID(); const args = { workspaceId: f.id, expectedRevision: 2 };
  const original = f.target.runner.recover.bind(f.target.runner);
  const lost = vi.spyOn(f.target.runner, "recover").mockImplementationOnce(async (...args) => { await original(...args); throw new Error("Lost recovery response"); });
  await expect(act(f.target, f.lease, "workspace_recover", args, step)).rejects.toThrow("Lost recovery response"); lost.mockRestore();
  const imported = await f.target.runner.workspace(f.lease, f.id);
  expect((await requirePool().query("SELECT runner_id FROM agent_workspace WHERE slug=$1", [f.id])).rows[0].runner_id).toBe(f.source.runner.identity);
  await requirePool().query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.lease.id]);
  await store.recoverExpiredRuns(); const recovered = (await store.claimRun(f.lease.id, "recovered", 120000))!;
  expect(await act(f.target, recovered, "workspace_recover", args, step)).toMatchObject({ status: "succeeded", revision: 2 });
  expect(await f.target.runner.workspace(recovered, f.id)).toEqual(imported);
}));

it("rejects corrupt checkpoints and cross-owner recovery before creating a target workspace", () => fixture(async f => {
  await write(f.source, f.lease, f.id);
  const row = (await requirePool().query("SELECT manifest_ref FROM agent_workspace_version WHERE workspace_id=$1 AND revision=2", [f.id])).rows[0];
  await bookFs.writeFileBinary(row.manifest_ref.key, Buffer.from("corrupt snapshot"));
  expect(await act(f.target, f.lease, "workspace_recover", { workspaceId: f.id, expectedRevision: 2 })).toMatchObject({ status: "failed", code: "STORAGE_INTEGRITY" });
  await expect(f.target.runner.workspace(f.lease, f.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  const foreign = { ...f.lease, ownerId: randomUUID() };
  await expect(f.target.capabilities(foreign).find(tool => tool.tool.name === "workspace_recover")!.preflight!({ workspaceId: f.id, expectedRevision: 2 })).rejects.toMatchObject({ code: "NOT_FOUND" });
}));

it("does not migrate a workspace with an unresolved external operation", () => fixture(async f => {
  await write(f.source, f.lease, f.id);
  await act(f.source, f.lease, "workspace_exec", { workspaceId: f.id, expectedRevision: 2, command: "echo uncertain > uncertain.txt" });
  expect(await act(f.target, f.lease, "workspace_recover", { workspaceId: f.id, expectedRevision: 2 })).toMatchObject({ status: "failed", code: "WORKSPACE_BUSY" });
  await expect(f.target.runner.workspace(f.lease, f.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
}));

it("detects empty and recovered replacement nodes at the same URL and never redispatches an old execution", () => fixture(async f => {
  await write(f.source, f.lease, f.id); const snapshot = await f.source.checkpoints.read(f.lease, f.id, 2);
  await act(f.source, f.lease, "workspace_exec", { workspaceId: f.id, expectedRevision: 2, command: "echo duplicate > duplicate.txt" });
  await store.pauseRun(f.lease, "waiting_external", "代码执行中"); const { run, task } = await external(f.lease);
  await f.replaceSource();
  expect(await f.source.observe(run, task)).toMatchObject({ state: "running", summary: expect.stringContaining("没有重跑旧命令") });
  await expect(f.source.runner.workspace(f.lease, f.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  await f.source.runner.recover(f.lease, f.id, { requestId: randomUUID(), revision: 2, snapshot });
  expect(await f.source.observe(run, task)).toMatchObject({ state: "running", summary: expect.stringContaining("没有重跑旧命令") });
  expect((await f.source.runner.findExecution(f.lease, f.id, task.externalId)).job).toBeNull();
  await expect(f.source.runner.execute(f.lease, f.id, task.metadata.request as any)).rejects.toMatchObject({ code: "WORKSPACE_REPLACED", definitive: true });
  expect((await f.source.runner.list(f.lease, f.id)).files.some(file => file.path === "duplicate.txt")).toBe(false);
}));

it("keeps an uncertain receipt when the node changes between lookup and execution POST", () => fixture(async f => {
  await write(f.source, f.lease, f.id); const snapshot = await f.source.checkpoints.read(f.lease, f.id, 2);
  await act(f.source, f.lease, "workspace_exec", { workspaceId: f.id, expectedRevision: 2, command: "echo duplicate > duplicate.txt" });
  await store.pauseRun(f.lease, "waiting_external", "代码执行中"); const { run, task } = await external(f.lease);
  const execute = f.source.runner.execute.bind(f.source.runner);
  const changed = vi.spyOn(f.source.runner, "execute").mockImplementationOnce(async (...args) => {
    await f.replaceSource(); await f.source.runner.recover(f.lease, f.id, { requestId: randomUUID(), revision: 2, snapshot });
    return execute(...args);
  });
  try { expect(await f.source.observe(run, task)).toMatchObject({ state: "running", summary: expect.stringContaining("没有重跑旧命令") }); }
  finally { changed.mockRestore(); }
  expect((await f.source.runner.findExecution(f.lease, f.id, task.externalId)).job).toBeNull();
}));

it("does not switch the business workspace when the recovery worker loses its lease after importing files", () => fixture(async f => {
  await write(f.source, f.lease, f.id);
  const snapshot = f.target.runner.snapshot.bind(f.target.runner);
  const expired = vi.spyOn(f.target.runner, "snapshot").mockImplementationOnce(async (...args) => {
    const result = await snapshot(...args);
    await requirePool().query("UPDATE agent_run SET lease_until=now()-interval '1 second' WHERE slug=$1", [f.lease.id]);
    return result;
  });
  try { await expect(act(f.target, f.lease, "workspace_recover", { workspaceId: f.id, expectedRevision: 2 })).rejects.toMatchObject({ code: "LEASE_LOST" }); }
  finally { expired.mockRestore(); }
  expect((await requirePool().query("SELECT runner_id FROM agent_workspace WHERE slug=$1", [f.id])).rows[0].runner_id).toBe(f.source.runner.identity);
}));

it("backfills an existing latest checkpoint idempotently without inventing historical versions", () => fixture(async f => {
  await write(f.source, f.lease, f.id);
  const row = (await requirePool().query("SELECT manifest_ref FROM agent_workspace WHERE slug=$1", [f.id])).rows[0];
  const schema = `checkpoint_upgrade_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(process.env.SKOOB_DATABASE_URL!); url.searchParams.delete("options");
  const pool = new Pool({ connectionString: url.toString(), max: 1, options: `-c search_path=${schema}` });
  const migrations = resolve(process.cwd(), "../core/src/db/migrations");
  const files = (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort();
  const apply = async (file: string) => pool.query(await readFile(join(migrations, file), "utf8"));
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    // Replay the real upgrade order: 061 reads the legacy text id; 096 later
    // renames it to slug. Replaying 061 against today's numeric id is invalid.
    for (const file of files.filter(file => file < "061_")) await apply(file);
    await pool.query(`INSERT INTO agent_workspace(id,owner_id,session_id,revision,manifest_ref,status)
      VALUES($1,$2,$3,2,$4,'ready')`, [f.id, f.lease.ownerId, f.lease.sessionId, row.manifest_ref]);
    await apply("061_general_agent_workspace_versions.sql");
    await apply("061_general_agent_workspace_versions.sql");
    const versions = await pool.query("SELECT workspace_id,revision,manifest_ref FROM agent_workspace_version");
    expect(versions.rows).toEqual([{ workspace_id: f.id, revision: 2, manifest_ref: row.manifest_ref }]);
    for (const file of files.filter(file => file >= "062_" && file < "097_")) await apply(file);
    const checkpoints = new WorkspaceCheckpoints(pool, f.root, f.target.runner);
    expect((await checkpoints.read(f.lease, f.id, 2)).files[0].path).toBe("main.py");
    await expect(checkpoints.read(f.lease, f.id, 1)).rejects.toMatchObject({ code: "CHECKPOINT_NOT_FOUND" });
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}));
