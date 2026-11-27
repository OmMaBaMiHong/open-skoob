import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { RunnerControl } from "./control.mjs";

const scope = { ownerId: "recovery-owner", sessionId: "recovery-session" };
const imageId = "sha256:" + "a".repeat(64);
async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-node-recovery-"));
  const source = await RunnerControl.open({ root: join(root, "source"), imageId });
  let target = await RunnerControl.open({ root: join(root, "target"), imageId });
  try { await action({ source, get target() { return target; }, reopen: async () => {
    await target.close(); target = await RunnerControl.open({ root: join(root, "target"), imageId });
  } }); } finally { await source.close(); await target.close(); await rm(root, { recursive: true, force: true }); }
}
async function written(control, id) {
  control.create(scope, id);
  return control.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: 1, path: "小说.txt", expectedHash: null, data: Buffer.from("沈星推开盐塔。\u0000").toString("base64") });
}
test("a new node recovers exact bytes and revision with a new durable incarnation, without executing code", () => fixture(async f => {
  const id = randomUUID(); const original = await written(f.source, id);
  const input = { requestId: randomUUID(), revision: original.revision, snapshot: f.source.snapshot(scope, id) };
  const [recovered, duplicate] = await Promise.all([f.target.recover(scope, id, input), f.target.recover(scope, id, input)]);
  assert.deepEqual(duplicate, recovered);
  assert.equal(recovered.revision, original.revision); assert.notEqual(recovered.incarnation, original.incarnation);
  assert.deepEqual(f.target.snapshot(scope, id), input.snapshot); assert.equal(f.target.store.pending().length, 0);
  await f.reopen(); assert.deepEqual(f.target.workspace(scope, id), recovered);
  await f.target.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: 2, expectedIncarnation: recovered.incarnation,
    path: "new.txt", expectedHash: null, data: Buffer.from("new version").toString("base64") });
  assert.deepEqual(await f.target.recover(scope, id, input), recovered);
  assert.equal(f.target.workspace(scope, id).revision, 3);
  await assert.rejects(f.target.recover(scope, id, { ...input, revision: 9 }), { code: "IDEMPOTENCY_CONFLICT" });
  await assert.rejects(f.target.recover(scope, id, { ...input, requestId: randomUUID() }), { code: "WORKSPACE_NOT_EMPTY" });
  assert.throws(() => f.target.workspace({ ...scope, ownerId: "other" }, id), { code: "NOT_FOUND" });
}));
test("late writes and execution from a lost incarnation cannot affect the recovered workspace", () => fixture(async f => {
  const id = randomUUID(); const old = await written(f.source, id);
  await f.target.recover(scope, id, { requestId: randomUUID(), revision: old.revision, snapshot: f.source.snapshot(scope, id) });
  await assert.rejects(f.target.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: 2, expectedIncarnation: old.incarnation,
    path: "late.txt", expectedHash: null, data: Buffer.from("late").toString("base64") }), { code: "WORKSPACE_REPLACED" });
  assert.throws(() => f.target.execute(scope, id, { requestId: randomUUID(), expectedRevision: 2, expectedIncarnation: old.incarnation,
    command: "echo duplicate > duplicate.txt" }), { code: "WORKSPACE_REPLACED" });
  assert.equal(f.target.workspace(scope, id).revision, 2); assert.equal(f.target.store.pending().length, 0);
}));
test("invalid recovery snapshots leave no workspace or partial version", () => fixture(async f => {
  const id = randomUUID(); const old = await written(f.source, id); const snapshot = f.source.snapshot(scope, id);
  snapshot.files[0].data = Buffer.from("changed").toString("base64");
  await assert.rejects(f.target.recover(scope, id, { requestId: randomUUID(), revision: old.revision, snapshot }), { code: "INVALID_SNAPSHOT" });
  assert.throws(() => f.target.workspace(scope, id), { code: "NOT_FOUND" });
}));
