import { test, before, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { resolveNpmLock, npmMetadataUrl } from "./npm-resolver.mjs";
import { dependencyPlan, validatePackageUrl } from "./dependencies.mjs";
import { docker } from "./docker-cli.mjs";
import { RunnerControl } from "./control.mjs";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Resolver } from "node:dns/promises";

let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
test("metadata gateway accepts package names only, including encoded scoped names", () => {
  assert.equal(npmMetadataUrl("/is-odd"), "https://registry.npmjs.org/is-odd");
  assert.equal(npmMetadataUrl("/@types%2fnode"), "https://registry.npmjs.org/@types%2Fnode");
  validatePackageUrl(npmMetadataUrl("/@types%2fnode"), "npm-metadata");
  for (const path of ["//example.com", "/../secret", "/foo?auth=secret", "/%252f", "/foo/-/foo.tgz", "/@a/b/c", "/%00", "https://registry.npmjs.org/foo"]) assert.throws(() => npmMetadataUrl(path), { code: "DEPENDENCY_SOURCE_DENIED" });
});
test("real isolated npm resolves a version range and full transitive lock without running scripts", { timeout: 90000 }, async () => {
  const packageJson = JSON.stringify({ name: "resolver-fixture", version: "1.0.0", dependencies: { "is-odd": "^3.0.0" },
    scripts: { preinstall: "exit 73", postinstall: "exit 74" } });
  const lock = await resolveNpmLock({ id: randomUUID(), imageId, packageJson, signal: AbortSignal.timeout(60000) });
  const parsed = JSON.parse(lock); assert.equal(parsed.packages["node_modules/is-odd"].version, "3.0.1");
  assert.equal(parsed.packages["node_modules/is-number"].version, "6.0.0");
  assert.equal(dependencyPlan({ files: [{ path: "package.json", data: Buffer.from(packageJson).toString("base64") },
    { path: "package-lock.json", data: Buffer.from(lock).toString("base64") }] }).npm.length, 2);
});
const scope = { ownerId: "resolver-owner", sessionId: "resolver-session" };
async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-auto-lock-")); let control = await RunnerControl.open({ root, imageId });
  const id = randomUUID(); control.create(scope, id); let revision = 1;
  try {
    const files = { "package.json": JSON.stringify({ name: "automatic-lock", dependencies: { "is-odd": "^3.0.0" } }),
      "novel.txt": "沈星在雪夜里推开门。", ".npmrc": "registry=http://127.0.0.1:1\n" };
    for (const [path, text] of Object.entries(files)) revision = (await control.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: revision, path, expectedHash: null, data: Buffer.from(text).toString("base64") })).revision;
    await action({ get control() { return control; }, id, revision, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); } });
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
async function completed(control, id) {
  const end = Date.now() + 165000;
  while (Date.now() < end) { await control.tick(); const job = control.job(scope, id); if (job.result) return job; await setTimeout(100); }
  throw new Error("Automatic lock execution did not complete");
}
test("package.json alone resolves, installs and runs while preserving material and returning the generated lock", { timeout: 180000 }, () => fixture(async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: "node -e \"const fs=require('fs');if(!require('is-odd')(3)||!fs.readFileSync('novel.txt','utf8').includes('沈星'))process.exit(7);fs.writeFileSync('result.json',JSON.stringify({odd:true}));console.log('AUTO_LOCK_OK')\"" });
  const result = await completed(f.control, receipt.id);
  assert.equal(result.status, "succeeded", JSON.stringify(result.result)); assert.match(result.result.stdout, /AUTO_LOCK_OK/);
  assert.equal(JSON.parse(Buffer.from(f.control.read(scope, f.id, "package-lock.json").data, "base64")).packages["node_modules/is-odd"].version, "3.0.1");
  assert.deepEqual(JSON.parse(Buffer.from(f.control.read(scope, f.id, "result.json").data, "base64")), { odd: true });
  assert.ok(f.control.store.job(scope, receipt.id).resolvedNpmLockHash);
}));
test("a prepared automatic lock survives controller restart and refuses a changed saved lock", { timeout: 180000 }, () => fixture(async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000, command: "node -e \"console.log(require('is-odd')(3))\"" });
  const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
  const snapshot = await f.control.executionSnapshot(job, AbortSignal.timeout(60000));
  await f.reopen(); assert.deepEqual(await f.control.executionSnapshot(job), snapshot);
  const path = join(f.control.jobDirectory(job), "package-lock.json"); const original = await readFile(path);
  await writeFile(path, Buffer.concat([original, Buffer.from(" ")]));
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "DEPENDENCY_INTEGRITY");
  assert.equal(done.result.workspaceRevision, f.revision);
  assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "package-lock.json"), false);
}));
test("a fully prepared automatic lock and packages run once after restart without another registry read", { timeout: 180000 }, () => fixture(async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: "node -e \"if(!require('is-odd')(3))process.exit(3);require('fs').appendFileSync('count.txt','1');console.log('RESTARTED_AUTO_LOCK_OK')\"" });
  const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
  const bundle = await f.control.dependencies(job); await f.reopen();
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("offline restart verification"); });
  try {
    const done = await completed(f.control, job.id);
    assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.equal(done.result.dependencyLockHash, bundle.planHash);
    assert.equal(dns.mock.callCount(), 0); assert.match(done.result.stdout, /RESTARTED_AUTO_LOCK_OK/);
    assert.equal(Buffer.from(f.control.read(scope, f.id, "count.txt").data, "base64").toString(), "1");
  } finally { dns.mock.restore(); }
}));
test("stopping automatic resolution removes its isolated container without starting code", { timeout: 30000 }, () => fixture(async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo should-not-run > result.txt" });
  const key = createHash("sha256").update(f.control.executionId(receipt)).digest("hex");
  const name = `skoob-agent-resolver-${key}`;
  const running = f.control.tick(); let container; const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if ((await docker(["container", "ls", "-q", "--filter", `name=^/${name}$`])).stdout.trim()) {
      container = JSON.parse((await docker(["container", "inspect", name])).stdout)[0]; break;
    }
    await setTimeout(20);
  }
  try {
    assert.ok(container, "Expected an actual running dependency resolver");
    assert.equal(container.HostConfig.NetworkMode, "none"); assert.equal(container.HostConfig.ReadonlyRootfs, true);
    assert.equal(container.Config.User, "1000:1000"); assert.equal(container.HostConfig.Memory, 512 * 1024 * 1024);
    assert.equal(container.HostConfig.PidsLimit, 64); assert.equal(container.HostConfig.NanoCpus, 1000000000);
    assert.deepEqual(container.Mounts, []); assert.match(container.HostConfig.Tmpfs["/tmp"], /size=134217728/);
    const start = Date.now(); f.control.cancel(scope, receipt.id); await running; await f.control.tick();
    assert.ok(Date.now() - start < 5000, "Cancellation should remove the resolver within five seconds");
    assert.equal(f.control.job(scope, receipt.id).status, "cancelled");
    assert.equal((await docker(["container", "ls", "-aq", "--filter", `name=^/${name}$`])).stdout.trim(), "");
    assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "result.txt"), false);
  } finally { f.control.cancel(scope, receipt.id); await running; }
}));
test("an unsatisfiable version reports npm's actual error without executing user code", { timeout: 90000 }, () => fixture(async f => {
  const pkg = f.control.read(scope, f.id, "package.json");
  const updated = await f.control.mutate(scope, f.id, "write", { requestId: randomUUID(), expectedRevision: f.revision, path: "package.json", expectedHash: pkg.sha256,
    data: Buffer.from(JSON.stringify({ dependencies: { "is-odd": "99999.0.0" } })).toString("base64") });
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: updated.revision, command: "echo forbidden > result.txt" });
  const done = await completed(f.control, receipt.id);
  assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "DEPENDENCY_RESOLUTION_FAILED");
  assert.match(done.result.error.message, /ETARGET|No matching version/);
  assert.equal(done.result.workspaceRevision, updated.revision);
  assert.equal(await f.control.executor.lookup(f.control.executionId(receipt)), null);
}));
