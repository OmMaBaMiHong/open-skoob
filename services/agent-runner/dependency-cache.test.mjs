import { test, mock, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { RunnerControl } from "./control.mjs";
import { dependencyPlan } from "./dependencies.mjs";
import { docker } from "./docker-cli.mjs";

const scope = { ownerId: "cache-owner", sessionId: "cache-session" };
let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
const bytes = Buffer.from("fixture archive; not used for installation");
const sha = value => createHash("sha256").update(value).digest("hex");
async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-dependency-cache-"));
  let control = await RunnerControl.open({ root, imageId }); const id = "workspace";
  try {
    control.create(scope, id);
    const pkg = { dependencies: { example: "1.0.0" } };
    const lock = { lockfileVersion: 3, packages: { "": pkg, "node_modules/example": { version: "1.0.0", resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz", integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } } };
    let revision = 1;
    for (const [path, value] of [["package.json", pkg], ["package-lock.json", lock]]) revision = (await control.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: revision, path, expectedHash: null, data: Buffer.from(JSON.stringify(value)).toString("base64") })).revision;
    const plan = dependencyPlan(control.snapshot(scope, id));
    const first = control.execute(scope, id, { requestId: "first", expectedRevision: revision, command: "true" });
    const source = control.store.updateJob(first.id, { dependencyLockHash: plan.hash });
    await mkdir(control.jobDirectory(source));
    const bundle = { version: 1, planHash: plan.hash, npm: true, python: false, archives: [{ filename: "0.tgz", data: bytes.toString("base64"), byteLength: bytes.length, sha256: sha(bytes) }] };
    const cachePath = join(control.jobDirectory(source), "dependencies.json"); await writeFile(cachePath, JSON.stringify(bundle));
    control.store.settle(source.id, { status: "succeeded" }, null);
    const next = control.execute(scope, id, { requestId: "next", expectedRevision: revision, command: "true" });
    const job = control.store.job(scope, next.id); await mkdir(control.jobDirectory(job));
    await action({ get control() { return control; }, id, job, source, plan, bundle, cachePath,
      reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); } });
  } finally { await control.close(); await rm(root, { recursive: true, force: true }); }
}
test("dependency sources are isolated by owner, session, workspace, lock and image", () => fixture(async f => {
  assert.equal(f.control.store.dependencySource(scope, f.id, f.plan.hash, imageId, f.job.id).id, f.source.id);
  assert.equal(f.control.store.dependencySource(scope, f.id, "b".repeat(64), imageId, f.job.id), null);
  assert.equal(f.control.store.dependencySource(scope, f.id, f.plan.hash, `sha256:${"b".repeat(64)}`, f.job.id), null);
  for (const foreign of [{ ...scope, ownerId: "foreign" }, { ...scope, sessionId: "foreign" }]) {
    assert.throws(() => f.control.store.dependencySource(foreign, f.id, f.plan.hash, imageId, f.job.id), { code: "NOT_FOUND" });
    f.control.create(foreign, f.id);
    assert.equal(f.control.store.dependencySource(foreign, f.id, f.plan.hash, imageId, f.job.id), null);
  }
  f.control.create(scope, "other-workspace");
  assert.equal(f.control.store.dependencySource(scope, "other-workspace", f.plan.hash, imageId, f.job.id), null);
}));
test("a restarted controller revalidates and copies the original cache without DNS", () => fixture(async f => {
  await f.reopen();
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("offline"); });
  try {
    assert.deepEqual(await f.control.dependencies(f.job), f.bundle);
    assert.equal(f.control.store.job(scope, f.job.id).dependencyCacheFrom, f.source.id);
    await rm(f.cachePath);
    assert.deepEqual(await f.control.dependencies(f.job), f.bundle);
    assert.equal(dns.mock.callCount(), 0);
  } finally { dns.mock.restore(); }
}));
test("a corrupt previous archive fails against the original lock even if its own checksum was changed", () => fixture(async f => {
  const changed = Buffer.from("tampered");
  Object.assign(f.bundle.archives[0], { data: changed.toString("base64"), byteLength: changed.length, sha256: sha(changed) });
  await writeFile(f.cachePath, JSON.stringify(f.bundle));
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("must not silently refetch"); });
  try {
    await assert.rejects(f.control.dependencies(f.job), { code: "DEPENDENCY_INTEGRITY" });
    assert.equal(dns.mock.callCount(), 0);
  } finally { dns.mock.restore(); }
}));
test("a missing previous archive attempts a fresh official-source download", () => fixture(async f => {
  await rm(f.cachePath);
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("offline"); });
  try {
    await assert.rejects(f.control.dependencies(f.job), { code: "DEPENDENCY_FETCH_FAILED" });
    assert.equal(dns.mock.callCount(), 1);
  } finally { dns.mock.restore(); }
}));
