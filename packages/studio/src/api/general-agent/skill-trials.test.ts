import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Model, type Api, type AssistantMessage, type Context } from "@earendil-works/pi-ai";
import { GeneralAgentStore, SkillLoader, requirePool, type GeneralRunLease, type GeneralExternalTask } from "@skoob/core/db";
import { createGeneralSkillReadTools, type AgentMessageInput, type GeneralCapability } from "@skoob/core";
import { GeneralRunnerClient } from "./runner-client.js";
import { GeneralWorkspaceService } from "./workspace-service.js";
import { GeneralSkillTrialService } from "./skill-trials.js";
import { GeneralAgentWorker } from "./worker.js";
import { GeneralAgentService } from "./service.js";
import { GeneralSkillAuthoringService } from "./skill-authoring.js";
import { readGeneralSkillWorkspace } from "./skill-workspace.js";
import { agentExecutionImageId } from "../test-helpers/agent-execution-image.js";

let child: ChildProcess; let root: string; let workspace: GeneralWorkspaceService; let trials: GeneralSkillTrialService; let store: GeneralAgentStore;
const model: Model<Api> = { id: "skill-trial-fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid",
  input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  root = await mkdtemp(join(tmpdir(), "skoob-skill-trial-"));
  const imageId = await agentExecutionImageId();
  const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  const token = randomUUID() + randomUUID();
  child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: resolve(process.cwd(), "../.."), env: { ...env,
    SKOOB_AGENT_RUNNER_ROOT: join(root, "runner"), SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let stdout = ""; const timeout = setTimeout(() => { child.kill(); reject(new Error("Runner startup timeout")); }, 10000);
    child.stdout!.on("data", chunk => { stdout += String(chunk); const line = stdout.split("\n").find(line => line.includes('"listening"'));
      if (line) { clearTimeout(timeout); resolve(`http://127.0.0.1:${JSON.parse(line).port}`); } });
    child.stderr!.resume(); child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Runner exited ${code}`)); });
  });
  store = new GeneralAgentStore(requirePool());
  workspace = new GeneralWorkspaceService(requirePool(), root, new GeneralRunnerClient(url, token), async () => {});
  trials = new GeneralSkillTrialService(workspace);
}, 20000);
afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; }
  if (root) await rm(root, { recursive: true, force: true });
});
async function invoke(lease: GeneralRunLease, capability: GeneralCapability, args: unknown, stepKey = randomUUID()) {
  await capability.preflight?.(args);
  const call = await store.prepareTool(lease, { stepKey, tool: capability.tool.name, input: args, sideEffect: capability.effect !== "read", replaySafe: capability.replaySafe });
  await store.startTool(lease, call.id);
  const receipt = await capability.tool.execute(stepKey, args);
  await store.finishTool(lease, call.id, { status: "succeeded", receipt, artifacts: await capability.artifacts?.(stepKey) });
  return receipt as { details: any };
}
async function fixture(script?: string) {
  const ownerId = randomUUID(); const { sessionId } = await store.createSession(ownerId, randomUUID());
  const input: AgentMessageInput = { messageId: randomUUID(), sessionId, parts: [{ type: "text", text: "创建反派分析 Skill，私有上下文不应出现在试跑中" }],
    model: { service: "fixture", model: model.id }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
  const { runId } = await store.submitMessage(ownerId, input); const lease = (await store.claimRun(runId, "fixture-parent", 120000))!;
  const workspaceId = workspace.workspaceId(lease); const caps = workspace.capabilities(lease);
  await invoke(lease, caps.find(c => c.tool.name === "workspace_write")!, { workspaceId, expectedRevision: 1, path: "method/SKILL.md", expectedHash: null,
    content: "---\nname: antagonist-analysis\ndescription: 从样例原文分析反派\n---\n读取样例原文，回答反派动机并引用原文。" + (script ? "运行 scripts/count.py。" : "") });
  if (script) await invoke(lease, caps.find(c => c.tool.name === "workspace_write")!, { workspaceId, expectedRevision: 2, path: "method/scripts/count.py", expectedHash: null, content: script });
  async function* bytes() { yield Buffer.from("第一章\n反派寻找雨桥上的红色船灯。\n"); }
  const attachment = await workspace.attachments.upload(ownerId, sessionId, { clientUploadId: randomUUID(), filename: "样例.txt", stream: bytes() });
  await workspace.attachments.parse(ownerId, sessionId, attachment.id, 1);
  const args = { packageRef: { workspaceId, revision: script ? 3 : 2, path: "method" }, sample: { prompt: "根据样例分析反派", resources: [{ kind: "attachment", id: attachment.id, revision: 1 }] }, checks: { responseIncludes: ["红色船灯"] } };
  return { lease, input, args, attachment, sampleHash: createHash("sha256").update((await workspace.attachments.original(ownerId, sessionId, attachment.id, 1)).bytes).digest("hex") };
}
async function parentTask(f: Awaited<ReturnType<typeof fixture>>, stepKey = "trial-once") {
  const result = await invoke(f.lease, trials.capability(f.lease, f.input), f.args, stepKey);
  await store.pauseRun(f.lease, "waiting_external", "等待试跑");
  const run = (await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).runs[0]!;
  return { result, run, task: (run.checkpoint.externalTasks as GeneralExternalTask[]).find(task => task.stepKey === stepKey)! };
}
async function runChild(sessionId: string, answer: (context: Context) => AssistantMessage["content"]) {
  // Restrict this fixture worker to this child without truncating other suites' queue.
  const queue = new GeneralAgentStore(requirePool());
  queue.listRunnableRuns = async () => (await requirePool().query("SELECT slug AS id FROM agent_run WHERE session_id=$1 AND status='queued'", [sessionId])).rows.map(row => row.id);
  const assembly = new GeneralAgentService(requirePool(), root, {
    resolve: async () => ({ projectRoot: root, language: "zh", model, pipeline: {} as never }),
    isolatedPrepare: (lease, input) => trials.prepare(lease, input),
    additionalCapabilities: async () => { throw new Error("Isolated trial must not assemble normal user capabilities"); },
  });
  const worker = new GeneralAgentWorker(queue, {
    runAsOwner: async (_owner, action) => action(), authorizedEffects: async () => ["read", "private_write", "workspace_exec"],
    resolve: async (_lease, input) => { expect(input.model).toEqual({ service: "fixture", model: model.id }); return { projectRoot: root, language: "zh", model, pipeline: {} as never }; },
    prepare: (lease, input) => assembly.prepare(lease, input),
    streamFn: (_model, context) => {
      expect(JSON.stringify(context)).not.toContain("私有上下文不应出现在试跑中");
      const content = answer(context); const output: AssistantMessage = { role: "assistant", content, model: model.id, api: model.api, provider: model.provider,
        stopReason: content.some(item => item.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream(); queueMicrotask(() => { stream.push({ type: "start", partial: output }); stream.push({ type: "done", reason: output.stopReason as "stop" | "toolUse", message: output }); stream.end(); }); return stream;
    },
  }, 1);
  try { await worker.tick(); await worker.waitForIdle(); } finally { await worker.stop(); await assembly.stop(); }
}

it("runs a candidate in an isolated durable session, copies only sample bytes and records actual checks without a quality claim", async () => {
  const f = await fixture(); const { result, run, task } = await parentTask(f);
  expect(result.details.status).toBe("waiting_external");
  await Promise.all([trials.observe(run, task), new GeneralSkillTrialService(workspace).observe(run, task)]);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  expect(trial.child_session_id).not.toBe(f.lease.sessionId);
  const materials = await workspace.attachments.list(f.lease.ownerId, trial.child_session_id);
  expect(materials).toHaveLength(1); expect(materials[0]!.id).not.toBe(f.attachment.id); expect(createHash("sha256").update((await workspace.attachments.original(f.lease.ownerId, trial.child_session_id, materials[0]!.id, 1)).bytes).digest("hex")).toBe(f.sampleHash);
  await new GeneralSkillTrialService(workspace).observe(run, task);
  expect((await store.readSnapshot(f.lease.ownerId, trial.child_session_id)).runs).toHaveLength(1);
  await runChild(trial.child_session_id, context => context.messages.some(message => message.role === "toolResult")
    ? [{ type: "text", text: "反派寻找红色船灯，依据第一章原文。" }]
    : [{ type: "toolCall", id: "read-sample", name: "read_attachment", arguments: { attachmentId: materials[0]!.id, revision: 1 } }]);
  const completed = await trials.observe(run, task);
  expect(completed?.receipt?.details).toMatchObject({ status: "succeeded", checksPassed: true, quality: "not_scored", packageHash: expect.any(String) });
  expect(completed?.artifacts).toHaveLength(1);
  await store.reconcileExternalTask(run.ownerId, run.id, run.revision, task.stepKey, completed!);
  const artifact = completed!.artifacts![0]!;
  const report = JSON.parse(Buffer.from((await workspace.artifacts.read(run.ownerId, run.sessionId, artifact.id, 1)).bytes).toString());
  expect(report.toolTrace).toEqual(expect.arrayContaining([expect.objectContaining({ tool: "read_attachment", status: "succeeded" })]));
  expect(report.sampleResources[0].sha256).toBe(f.sampleHash);
  expect((await workspace.checkpoints.read(f.lease, f.args.packageRef.workspaceId, 2)).files).toHaveLength(1);
}, 30000);

it("rejects a sample from another owner before starting a trial", async () => {
  const f = await fixture(); const other = await fixture();
  f.args.sample.resources[0]!.id = other.attachment.id;
  await expect(trials.capability(f.lease, f.input).preflight!(f.args)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect((await requirePool().query("SELECT slug AS id FROM agent_skill_trial WHERE parent_run_id=$1", [f.lease.id])).rowCount).toBe(0);
});

it("does not accept a script Skill when the model only says the expected answer", async () => {
  const f = await fixture("print('red lamp')\n"); const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  await runChild(trial.child_session_id, () => [{ type: "text", text: "红色船灯，运行成功。" }]);
  expect((await trials.observe(run, task))?.receipt?.details).toMatchObject({ status: "failed", checksPassed: false, failures: expect.arrayContaining(["SCRIPT_NOT_EXECUTED"]) });
});

it("runs the candidate script with the actual runner and retains its terminal receipt", async () => {
  const f = await fixture("from pathlib import Path\nPath('answer.txt').write_text('红色船灯')\nprint('skill-script-real')\n");
  const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  const scope = { ownerId: run.ownerId, sessionId: trial.child_session_id }; const workspaceId = workspace.workspaceId(scope);
  await runChild(scope.sessionId, () => [{ type: "toolCall", id: "execute-sample", name: "workspace_exec", arguments: { workspaceId, expectedRevision: 1, command: "python3 scripts/count.py", timeoutMs: 10000 } }]);
  const deadline = Date.now() + 20000;
  while (true) {
    const childRun = (await store.readSnapshot(scope.ownerId, scope.sessionId)).runs[0]!;
    const external = (childRun.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
    const observed = await workspace.observe(childRun, external);
    await store.reconcileExternalTask(scope.ownerId, childRun.id, childRun.revision, external.stepKey, observed!);
    if (observed!.state !== "running") break;
    if (Date.now() > deadline) throw new Error("Script execution timeout"); await delay(100);
  }
  await runChild(scope.sessionId, () => [{ type: "text", text: "已运行脚本，结果为红色船灯。" }]);
  const completed = await trials.observe(run, task);
  expect(completed?.receipt?.details).toMatchObject({ status: "succeeded", checksPassed: true });
  const evidence = (await requirePool().query("SELECT evidence FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0].evidence;
  expect(evidence.executions).toEqual(expect.arrayContaining([expect.objectContaining({ status: "succeeded", exitCode: 0, stdout: "skill-script-real\n" })]));
  expect(evidence.outputArtifacts.some((artifact: { sha256: string }) => artifact.sha256.length === 64)).toBe(true);
}, 45000);

it("cancels before creating a child run and does not revive a stopped trial", async () => {
  const f = await fixture(); const { task } = await parentTask(f); await store.requestCancel(f.lease.ownerId, f.lease.id);
  const run = (await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).runs[0]!;
  expect((await trials.observe(run, task))?.state).toBe("cancelled");
  const row = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  expect((await store.readSnapshot(run.ownerId, row.child_session_id)).runs).toHaveLength(0);
});

it("replays registration with the same child identity and rejects changed sample arguments", async () => {
  const f = await fixture(); const capability = trials.capability(f.lease, f.input);
  await invoke(f.lease, capability, f.args, "registration-replay");
  const replay = await capability.tool.execute("registration-replay", f.args);
  const rows = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE parent_run_id=$1", [f.lease.id])).rows;
  expect(rows).toHaveLength(1); expect(replay.details).toMatchObject({ trialId: rows[0].id });
  await expect(capability.tool.execute("registration-replay", { ...f.args, sample: { ...f.args.sample, prompt: "不同样例" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
});

it("checks actual output rather than accepting an unsupported success statement", async () => {
  const f = await fixture(); const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  await runChild(trial.child_session_id, () => [{ type: "text", text: "测试全部成功。" }]);
  expect((await trials.observe(run, task))?.receipt?.details).toMatchObject({ checksPassed: false, failures: ["RESPONSE_CHECK_FAILED"] });
});

it("refuses candidate edits and changed trial input at the actual child preparation boundary", async () => {
  const f = await fixture(); const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  const child = (await store.readSnapshot(run.ownerId, trial.child_session_id)).runs[0]!;
  const lease = (await store.claimRun(child.id, "child-boundary", 120000))!;
  const prepared = await trials.prepare(lease, trial.child_input);
  const unavailable = new GeneralAgentService(requirePool(), root, { resolve: async () => ({ projectRoot: root, language: "zh", model, pipeline: {} as never }) });
  await expect(unavailable.prepare(lease, trial.child_input)).rejects.toMatchObject({ code: "TRIAL_RUNTIME_UNAVAILABLE" });
  await unavailable.stop();
  expect(prepared!.capabilities.map(capability => capability.tool.name)).not.toContain("test_skill");
  expect(prepared!.capabilities.map(capability => capability.tool.name)).not.toContain("load_skill");
  expect(prepared!.capabilities.map(capability => capability.tool.name)).not.toContain("workspace_restore");
  await expect(prepared!.capabilities.find(capability => capability.tool.name === "workspace_write")!.preflight!({ path: "SKILL.md" })).rejects.toMatchObject({ code: "TRIAL_CANDIDATE_READONLY" });
  await expect(trials.prepare(lease, { ...trial.child_input, parts: [{ type: "text", text: "换样例" }] })).rejects.toMatchObject({ code: "TRIAL_INPUT_CHANGED" });
  await store.requestCancel(run.ownerId, run.id);
  await expect(prepared!.capabilities.find(capability => capability.tool.name === "list_attachments")!.tool.execute("late-read", {})).rejects.toMatchObject({ code: "RUN_CANCELLED" });
});

it("retains an actual failing script receipt even when the final model reply claims success", async () => {
  const f = await fixture("raise RuntimeError('trial-script-failure')\n"); const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  const scope = { ownerId: run.ownerId, sessionId: trial.child_session_id }; const workspaceId = workspace.workspaceId(scope);
  await runChild(scope.sessionId, () => [{ type: "toolCall", id: "execute-failing", name: "workspace_exec", arguments: { workspaceId, expectedRevision: 1, command: "python3 scripts/count.py", timeoutMs: 10000 } }]);
  const deadline = Date.now() + 20000;
  while (true) {
    const childRun = (await store.readSnapshot(scope.ownerId, scope.sessionId)).runs[0]!;
    const external = (childRun.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
    const observed = await workspace.observe(childRun, external);
    await store.reconcileExternalTask(scope.ownerId, childRun.id, childRun.revision, external.stepKey, observed!);
    if (observed!.state !== "running") break;
    if (Date.now() > deadline) throw new Error("Script execution timeout"); await delay(100);
  }
  await runChild(scope.sessionId, () => [{ type: "text", text: "红色船灯，全部测试成功。" }]);
  const completed = await trials.observe(run, task);
  expect(completed?.receipt?.details).toMatchObject({ status: "failed", failures: expect.arrayContaining(["SCRIPT_EXECUTION_FAILED"]) });
}, 45000);

it("fails an underspecified sample without leaving a hidden question waiting forever", async () => {
  const f = await fixture(); const { run, task } = await parentTask(f); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  await runChild(trial.child_session_id, () => [{ type: "toolCall", id: "missing-sample", name: "request_user_input", arguments: { question: "样例缺少哪个章节？" } }]);
  const result = await trials.observe(run, task);
  expect(result?.receipt?.details).toMatchObject({ status: "failed", failures: ["SAMPLE_NEEDS_INPUT"] });
  expect((await store.readSnapshot(run.ownerId, trial.child_session_id)).runs[0]?.status).toBe("cancelled");
});

it("cancels a provisioned child before its worker can call a model", async () => {
  const f = await fixture(); const { run, task } = await parentTask(f); await trials.observe(run, task);
  await store.requestCancel(run.ownerId, run.id);
  const cancelled = (await store.readSnapshot(run.ownerId, run.sessionId)).runs[0]!;
  expect((await trials.observe(cancelled, task))?.state).toBe("cancelled");
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  expect((await store.readSnapshot(run.ownerId, trial.child_session_id)).runs[0]?.status).toBe("cancelled");
  await runChild(trial.child_session_id, () => { throw new Error("Cancelled trial must not call the model"); });
});

function authoring() {
  return new GeneralSkillAuthoringService(requirePool(), root, (lease, ref) => readGeneralSkillWorkspace(workspace.checkpoints, lease, ref));
}
async function passedTrial(f: Awaited<ReturnType<typeof fixture>>, stepKey = "trial-once") {
  const { run, task } = await parentTask(f, stepKey); await trials.observe(run, task);
  const trial = (await requirePool().query("SELECT *, slug AS id FROM agent_skill_trial WHERE slug=$1", [task.externalId])).rows[0];
  const material = (await workspace.attachments.list(run.ownerId, trial.child_session_id))[0]!;
  await runChild(trial.child_session_id, context => context.messages.some(message => message.role === "toolResult")
    ? [{ type: "text", text: "反派寻找红色船灯，依据第一章。" }]
    : [{ type: "toolCall", id: "sample-proof-read", name: "read_attachment", arguments: { attachmentId: material.id, revision: 1 } }]);
  const completed = (await trials.observe(run, task))!;
  expect(completed.state).toBe("succeeded");
  await store.reconcileExternalTask(run.ownerId, run.id, run.revision, task.stepKey, completed);
  f.lease = (await store.claimRun(run.id, "parent-resumed", 120000))!;
  return { trialId: task.externalId, packageHash: trial.package_hash };
}

it("saves the exact tested private package, publishes a Skill artifact and loads its fixed version", async () => {
  const f = await fixture(); const proof = await passedTrial(f); const service = authoring();
  const agentUid = `a_${randomUUID()}`, foreignUid = `a_${randomUUID()}`;
  await requirePool().query("INSERT INTO agent(uid,name,origin,owner_user_id,profile_extra) VALUES($1,$1,'user',$3,$4),($2,$2,'user','foreign-owner','{}')",
    [agentUid, foreignUid, f.lease.ownerId, { memoryDigest: { private: true }, voice: "沉静" }]);
  const capability = service.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!;
  await expect(capability.preflight!({ ...proof, agentUid: foreignUid })).rejects.toMatchObject({ code: "NOT_YOUR_AGENT" });
  const saved = await invoke(f.lease, capability, { ...proof, agentUid }, "save-tested");
  expect(saved.details).toMatchObject({ status: "succeeded", version: 1, packageHash: proof.packageHash, trialId: proof.trialId, quality: "not_scored" });
  expect(saved.details.artifacts).toHaveLength(1);
  const assetId = saved.details.assetId;
  expect((await requirePool().query("SELECT profile_extra FROM agent WHERE uid=$1", [agentUid])).rows[0].profile_extra)
    .toEqual({ memoryDigest: { private: true }, voice: "沉静", skillAssetIds: [assetId] });
  expect((await requirePool().query("SELECT visibility,creator_user_id FROM asset WHERE id=$1", [assetId])).rows[0]).toEqual({ visibility: "private", creator_user_id: f.lease.ownerId });
  const version = (await requirePool().query("SELECT content FROM asset_version WHERE asset_id=$1 AND version=1", [assetId])).rows[0].content;
  expect(version.validation).toMatchObject({ trialId: proof.trialId, evidenceHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const reads = createGeneralSkillReadTools(new SkillLoader(requirePool()), f.lease.ownerId);
  expect((await reads.find(capability => capability.tool.name === "list_skills")!.tool.execute("discover", {})).details).toMatchObject({ skills: [expect.objectContaining({ assetId, version: 1 })] });
  const loaded = await reads.find(capability => capability.tool.name === "load_skill")!.tool.execute("load-saved", { assetId, version: 1 });
  expect(loaded.details).toMatchObject({ assetId, packageHash: proof.packageHash, instructions: expect.stringContaining("读取样例原文") });
  const artifact = saved.details.artifacts[0];
  expect(JSON.parse(Buffer.from((await workspace.artifacts.read(f.lease.ownerId, f.lease.sessionId, artifact.id, artifact.revision)).bytes).toString())).toMatchObject({ assetId, version: 1, trialId: proof.trialId });
});

it("rejects pending, foreign and wrong-hash trial proofs before asset creation", async () => {
  const f = await fixture(); const { task } = await parentTask(f); const other = await fixture();
  const capability = authoring().capabilities(other.lease).find(capability => capability.tool.name === "save_skill")!;
  await expect(capability.preflight!({ trialId: task.externalId, packageHash: task.metadata.packageHash })).rejects.toMatchObject({ code: "SKILL_TRIAL_NOT_FOUND" });
  const active = await fixture(); const proof = await passedTrial(active);
  const save = authoring().capabilities(active.lease).find(capability => capability.tool.name === "save_skill")!;
  await expect(save.preflight!({ ...proof, packageHash: "0".repeat(64) })).rejects.toMatchObject({ code: "SKILL_TRIAL_MISMATCH" });
  await requirePool().query("UPDATE agent_skill_trial SET status='running' WHERE slug=$1", [proof.trialId]);
  await expect(save.preflight!(proof)).rejects.toMatchObject({ code: "SKILL_TRIAL_NOT_PASSED" });
  expect((await requirePool().query("SELECT id FROM asset WHERE creator_user_id=$1", [active.lease.ownerId])).rowCount).toBe(0);
});

it("recovers a committed save whose artifact receipt was lost without creating another asset or version", async () => {
  const f = await fixture(); const proof = await passedTrial(f); const service = authoring();
  const capability = service.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!;
  const fault = vi.spyOn(service.artifacts, "stage").mockRejectedValueOnce(new Error("simulated artifact storage outage"));
  await expect(invoke(f.lease, capability, proof, "save-recover")).rejects.toThrow("simulated artifact storage outage");
  fault.mockRestore();
  const restarted = authoring().capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!;
  const receipt = await restarted.tool.execute("save-recover", proof);
  const call = (await requirePool().query("SELECT slug AS id FROM agent_tool_call WHERE run_id=$1 AND logical_step_key='save-recover'", [f.lease.id])).rows[0];
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt, artifacts: await restarted.artifacts!("save-recover") });
  const assets = (await requirePool().query("SELECT id,version FROM asset WHERE creator_user_id=$1", [f.lease.ownerId])).rows;
  expect(assets).toHaveLength(1); expect(assets[0].version).toBe(1);
  expect((await requirePool().query("SELECT version FROM asset_version WHERE asset_id=$1", [assets[0].id])).rows).toEqual([{ version: 1 }]);
  expect((await store.readSnapshot(f.lease.ownerId, f.lease.sessionId)).artifacts.filter(artifact => artifact.kind === "skill")).toHaveLength(1);
});

it("updates from a new tested package and restores the prior snapshot as another version without reenabling a disabled subscription", async () => {
  const f = await fixture(); const proof = await passedTrial(f); const service = authoring();
  const first = await invoke(f.lease, service.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!, proof, "save-v1");
  const assetId = first.details.assetId;
  const original = (await workspace.checkpoints.read(f.lease, f.args.packageRef.workspaceId, 2)).files[0]!;
  await invoke(f.lease, workspace.capabilities(f.lease).find(capability => capability.tool.name === "workspace_write")!, { workspaceId: f.args.packageRef.workspaceId, expectedRevision: 2, path: "method/SKILL.md", expectedHash: original.sha256,
    content: Buffer.from(original.data, "base64").toString() + "\n补充分析反派承担的代价。" });
  f.args.packageRef.revision = 3;
  const secondProof = await passedTrial(f, "trial-v2");
  const updated = await invoke(f.lease, service.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!, { ...secondProof, assetId, expectedVersion: 1 }, "save-v2");
  expect(updated.details).toMatchObject({ version: 2 });
  const skills = new SkillLoader(requirePool()); await skills.setEnabled(f.lease.ownerId, assetId, false);
  const restore = service.capabilities(f.lease).find(capability => capability.tool.name === "restore_skill_version")!;
  const restored = await invoke(f.lease, restore, { assetId, expectedVersion: 2, restoreVersion: 1 }, "restore-v1");
  expect(restored.details).toMatchObject({ status: "succeeded", version: 3, restoredFromVersion: 1, packageHash: proof.packageHash });
  await expect(skills.load(f.lease.ownerId, assetId, 3)).rejects.toMatchObject({ code: "SKILL_DISABLED" });
  await skills.setEnabled(f.lease.ownerId, assetId, true);
  expect((await skills.load(f.lease.ownerId, assetId, 2)).packageHash).toBe(secondProof.packageHash);
  expect((await skills.load(f.lease.ownerId, assetId, 3)).packageHash).toBe(proof.packageHash);
  expect((await invoke(f.lease, restore, { assetId, expectedVersion: 2, restoreVersion: 1 }, "stale-restore")).details).toMatchObject({ status: "failed", code: "SKILL_VERSION_CONFLICT" });
});

it("rechecks trial evidence inside the asset transaction after a successful preflight", async () => {
  const f = await fixture(); const proof = await passedTrial(f); const service = authoring();
  const capability = service.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!;
  await capability.preflight!(proof);
  const originalSave = service.skills.save.bind(service.skills);
  const fault = vi.spyOn(service.skills, "save").mockImplementationOnce(async (...args) => {
    await requirePool().query("UPDATE agent_skill_trial SET status='failed' WHERE slug=$1", [proof.trialId]);
    return originalSave(...args);
  });
  try { expect((await invoke(f.lease, capability, proof, "racing-save")).details).toMatchObject({ status: "failed", code: "SKILL_TRIAL_NOT_PASSED" }); }
  finally { fault.mockRestore(); }
  expect((await requirePool().query("SELECT id FROM asset WHERE creator_user_id=$1", [f.lease.ownerId])).rowCount).toBe(0);
  expect((await requirePool().query("SELECT run_id FROM agent_skill_operation WHERE run_id=$1", [f.lease.id])).rowCount).toBe(0);
});

it("refuses a proof whose original tool receipt changed and a reader returning a different package", async () => {
  const f = await fixture(); const proof = await passedTrial(f);
  const wrongReader = new GeneralSkillAuthoringService(requirePool(), root, async () => ({ files: [{ path: "SKILL.md", content: "---\nname: different\ndescription: different sample\n---\nDifferent method." }] }));
  await expect(wrongReader.capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!.preflight!(proof)).rejects.toMatchObject({ code: "SKILL_TRIAL_MISMATCH" });
  const trial = (await requirePool().query("SELECT child_run_id FROM agent_skill_trial WHERE slug=$1", [proof.trialId])).rows[0];
  await requirePool().query("UPDATE agent_tool_call SET receipt=$2 WHERE run_id=$1", [trial.child_run_id, { details: { text: "changed receipt" } }]);
  await expect(authoring().capabilities(f.lease).find(capability => capability.tool.name === "save_skill")!.preflight!(proof)).rejects.toMatchObject({ code: "SKILL_TRIAL_INTEGRITY" });
  expect((await requirePool().query("SELECT id FROM asset WHERE creator_user_id=$1", [f.lease.ownerId])).rowCount).toBe(0);
});

it("does not expose workspace-dependent save when its reader is unavailable, while private version restoration remains available", () => {
  const service = new GeneralSkillAuthoringService(requirePool(), root);
  expect(service.capabilities({} as GeneralRunLease).map(capability => capability.tool.name)).toEqual(["restore_skill_version"]);
});
