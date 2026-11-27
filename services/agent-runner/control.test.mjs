import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { RunnerControl } from "./control.mjs";

let imageId;
const scope = { ownerId: "owner", sessionId: "session" };
before(async () => { imageId = (await promisify(execFile)("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim(); });
async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-runner-recovery-"));
  let control = await RunnerControl.open({ root, imageId });
  const workspaceId = randomUUID(); control.create(scope, workspaceId);
  try { await action({ root, workspaceId, get control() { return control; }, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); return control; } }); }
  finally {
    for (const job of control.store.pending()) { if (!["succeeded", "failed", "cancelled", "timed_out"].includes(job.status)) control.cancel(scope, job.id); }
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
async function prepared(control, workspaceId) {
  const receipt = control.execute(scope, workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo once >> count.txt" });
  const job = control.store.job(scope, receipt.id);
  await mkdir(control.jobDirectory(job), { mode: 0o700 });
  await control.executor.create({ id: control.executionId(job), snapshot: control.snapshot(scope, workspaceId), command: job.command, timeoutMs: job.timeoutMs });
  control.store.updateJob(job.id, { status: "start_requested" });
  return job;
}
async function complete(control, id) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await control.tick(); const job = control.job(scope, id);
    if (["succeeded", "failed", "cancelled", "timed_out"].includes(job.status)) return job;
    await setTimeout(100);
  }
  throw new Error("Runner did not complete");
}
test("does not restart an uncertain start request and releases its workspace only after cancellation", () => fixture(async f => {
  const job = await prepared(f.control, f.workspaceId);
  const control = await f.reopen(); await control.tick();
  assert.equal(control.job(scope, job.id).status, "interrupted");
  assert.equal((await control.executor.inspect(control.executionId(job))).State.Status, "created");
  assert.throws(() => control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo duplicate" }), { code: "WORKSPACE_BUSY" });
  control.cancel(scope, job.id); await control.tick();
  assert.equal(control.job(scope, job.id).status, "cancelled");
  assert.equal(await control.executor.lookup(control.executionId(job)), null);
  assert.equal(control.workspace(scope, f.workspaceId).revision, 1);
}));
test("reconciles a completed external start whose local success receipt was lost", () => fixture(async f => {
  const job = await prepared(f.control, f.workspaceId);
  await f.control.executor.start(f.control.executionId(job));
  const control = await f.reopen(); const done = await complete(control, job.id);
  assert.equal(done.status, "succeeded");
  assert.equal(Buffer.from(control.read(scope, f.workspaceId, "count.txt").data, "base64").toString(), "once\n");
  assert.equal(control.workspace(scope, f.workspaceId).revision, 2);
}));
test("holder loss preserves the prior snapshot and never publishes empty logs as a complete archive", () => fixture(async f => {
  const job = await prepared(f.control, f.workspaceId); const id = f.control.executionId(job);
  await f.control.executor.start(id);
  const deadline = Date.now() + 10000;
  while ((await f.control.executor.status(id)).running && Date.now() < deadline) await setTimeout(100);
  assert.equal((await f.control.executor.status(id)).state, "exited");
  const container = await f.control.executor.inspect(id);
  await promisify(execFile)("docker", ["kill", container.Config.Labels["skoob.workspace-holder"]]);
  const control = await f.reopen(); const done = await complete(control, job.id);
  assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "WORKSPACE_LOST");
  assert.equal(done.result.logs, undefined); assert.equal(done.result.truncated, true);
  assert.equal(done.result.workspaceRevision, 1); assert.deepEqual(control.list(scope, f.workspaceId).files, []);
  await assert.rejects(control.logs(scope, job.id, "stdout"), { code: "NOT_FOUND" });
  assert.equal(await control.executor.volume(id).lookupVolume(control.executor.volume(id).captureName), null);
}));
test("serializes competing controllers and preserves one execution plus one result version", () => fixture(async f => {
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo once >> count.txt" });
  const other = await RunnerControl.open({ root: f.root, imageId });
  try {
    await Promise.all([f.control.tick(), other.tick()]);
    const result = await complete(other, job.id);
    assert.equal(result.status, "succeeded");
    assert.equal(Buffer.from(f.control.read(scope, f.workspaceId, "count.txt").data, "base64").toString(), "once\n");
    assert.equal(f.control.workspace(scope, f.workspaceId).revision, 2);
  } finally { await other.close(); }
}));
test("does not dispatch queued jobs cancelled before a worker claims them", () => fixture(async f => {
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo never" });
  f.control.cancel(scope, job.id); await f.control.tick();
  assert.equal(f.control.job(scope, job.id).status, "cancelled");
  assert.equal(await f.control.executor.lookup(f.control.executionId(job)), null);
}));

test("recovers a holder created before process loss, and cleans its volume after a single execution", () => fixture(async f => {
  const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo once >> count.txt" });
  const job = f.control.store.job(scope, receipt.id); const id = f.control.executionId(job);
  await f.control.executor.volume(id).create(f.control.snapshot(scope, f.workspaceId));
  f.control.store.updateJob(job.id, { status: "preparing" });
  const control = await f.reopen(); const done = await complete(control, job.id);
  assert.equal(done.status, "succeeded");
  assert.equal(Buffer.from(control.read(scope, f.workspaceId, "count.txt").data, "base64").toString(), "once\n");
  assert.equal(await control.executor.volume(id).lookupHolder(), null);
  assert.equal(await control.executor.volume(id).lookupVolume(), null);
}));

test("cancellation cleans a partial volume import even when no job container exists", () => fixture(async f => {
  const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo never" });
  const job = f.control.store.job(scope, receipt.id); const id = f.control.executionId(job);
  await f.control.executor.volume(id).create(f.control.snapshot(scope, f.workspaceId));
  f.control.store.updateJob(job.id, { status: "preparing" }); f.control.cancel(scope, job.id);
  await f.control.tick(); assert.equal(f.control.job(scope, job.id).status, "cancelled");
  assert.equal(await f.control.executor.volume(id).lookupVolume(), null);
  assert.equal(await f.control.executor.volume(id).lookupHolder(), null);
}));

test("a definite preparation rejection releases the workspace instead of retrying forever", () => fixture(async f => {
  const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo never" });
  const actual = f.control.jobExecutor.bind(f.control);
  f.control.jobExecutor = job => {
    const executor = actual(job);
    executor.create = async ({ id }) => { await executor.volume(id).create(f.control.snapshot(scope, f.workspaceId)); throw Object.assign(new Error("input cannot fit"), { code: "RESOURCE_LIMIT" }); };
    return executor;
  };
  await f.control.tick();
  assert.equal(f.control.job(scope, receipt.id).status, "failed");
  assert.equal(f.control.job(scope, receipt.id).result.error.code, "RESOURCE_LIMIT");
  assert.equal(f.control.workspace(scope, f.workspaceId).activeJobId, null);
  assert.equal(await f.control.executor.volume(f.control.executionId(receipt)).lookupVolume(), null);
}));

test("an uncertain export transport preserves the original stopped container for retry", () => fixture(async f => {
  const job = await prepared(f.control, f.workspaceId); const id = f.control.executionId(job);
  await f.control.executor.start(id);
  const deadline = Date.now() + 10000;
  while ((await f.control.executor.status(id)).running && Date.now() < deadline) await setTimeout(100);
  let failOnce = true; const actual = f.control.jobExecutor.bind(f.control);
  f.control.jobExecutor = saved => {
    const executor = actual(saved); const snapshot = executor.snapshot.bind(executor);
    executor.snapshot = async executionId => {
      if (failOnce) { failOnce = false; throw Object.assign(new Error("temporary transport failure"), { code: "RUNNER_DOCKER_FAILED" }); }
      return snapshot(executionId);
    };
    return executor;
  };
  await f.control.tick();
  assert.equal(f.control.job(scope, job.id).result, undefined);
  assert.equal(f.control.workspace(scope, f.workspaceId).activeJobId, job.id);
  assert.ok(await f.control.executor.lookup(id));
  assert.equal((await complete(f.control, job.id)).status, "succeeded");
  assert.equal(Buffer.from(f.control.read(scope, f.workspaceId, "count.txt").data, "base64").toString(), "once\n");
}));

test("preparing and interrupted jobs reserve capacity before another workspace allocates a volume", () => fixture(async f => {
  for (let i = 0; i < 4; i++) {
    const workspaceId = randomUUID(); f.control.create(scope, workspaceId);
    const job = f.control.execute(scope, workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo reserved" });
    f.control.store.updateJob(job.id, { status: i === 0 ? "interrupted" : "preparing" });
  }
  const fifth = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: 1, command: "echo queued" });
  await f.control.advance(f.control.store.job(scope, fifth.id));
  assert.equal(f.control.job(scope, fifth.id).status, "queued");
  assert.equal(await f.control.executor.volume(f.control.executionId(fifth)).lookupVolume(), null);
}));
