import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { RunnerControl } from "./control.mjs";
import { Resolver } from "node:dns/promises";
import { resolveNpmLock } from "./npm-resolver.mjs";

const scope = { ownerId: "dependency-fixture", sessionId: "dependency-session" }; let imageId; let odd; let number; let dateutil; let six;
const imageReference = `skoob-agent-execution:dependency-test-${randomUUID()}`;
async function metadata(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: "error" });
  assert.equal(response.status, 200); return response.json();
}
before(async () => {
  imageId = (await promisify(execFile)("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim();
  await promisify(execFile)("docker", ["image", "tag", imageId, imageReference]);
  [odd, number, dateutil, six] = await Promise.all([
    metadata("https://registry.npmjs.org/is-odd/3.0.1"), metadata("https://registry.npmjs.org/is-number/6.0.0"),
    metadata("https://pypi.org/pypi/python-dateutil/2.9.0.post0/json"), metadata("https://pypi.org/pypi/six/1.17.0/json"),
  ]);
});
after(async () => { if (imageId) await promisify(execFile)("docker", ["image", "rm", imageReference]); });
function npmFiles(integrity = odd.dist.integrity) {
  const pkg = { name: "novel-analysis", version: "1.0.0", dependencies: { "is-odd": "3.0.1" }, scripts: { postinstall: "echo should-not-run > lifecycle.txt" } };
  return { "package.json": JSON.stringify(pkg), "package-lock.json": JSON.stringify({ name: pkg.name, version: pkg.version, lockfileVersion: 3,
    packages: { "": pkg, "node_modules/is-odd": { version: odd.version, resolved: odd.dist.tarball, integrity, dependencies: odd.dependencies },
      "node_modules/is-number": { version: number.version, resolved: number.dist.tarball, integrity: number.dist.integrity } } }) };
}
async function fixture(files, action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-dependency-")); let control = await RunnerControl.open({ root, imageId });
  const workspaceId = randomUUID(); control.create(scope, workspaceId); let revision = 1;
  try {
    for (const [path, text] of Object.entries(files)) revision = (await control.mutate(scope, workspaceId, "write", { requestId: randomUUID(), expectedRevision: revision, path, expectedHash: null, data: Buffer.from(text).toString("base64") })).revision;
    await action({ root, workspaceId, revision, get control() { return control; }, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); return control; } });
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
async function completed(control, id) {
  // Preparation has its own 120-second service budget, then these fixtures use
  // at most 30 seconds of execution. Real registry latency counts toward both.
  const deadline = Date.now() + 165000;
  while (Date.now() < deadline) { await control.tick(); const job = control.job(scope, id); if (job.result) return job; await setTimeout(100); }
  throw new Error("Dependency job did not finish");
}
test("installs a locked npm dependency tree offline, honors project ignore-scripts, and supports ESM resolution", { timeout: 180000 }, () => fixture({ ...npmFiles(), ".npmrc": "ignore-scripts=true\n" }, async f => {
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: `node --input-type=module -e "import odd from 'is-odd'; import fs from 'node:fs'; if(!odd(3)||odd(4)||fs.existsSync('lifecycle.txt'))process.exit(3);fs.writeFileSync('result.json',JSON.stringify({odd:odd(3)})); console.log('NPM_OFFLINE_OK')"` });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /NPM_OFFLINE_OK/);
  assert.match(done.result.dependencyLockHash, /^[a-f0-9]{64}$/); assert.equal(done.result.logs.complete, true);
  assert.equal(f.control.list(scope, f.workspaceId).files.some(file => file.path.startsWith("node_modules")), false);
  assert.deepEqual(JSON.parse(Buffer.from(f.control.read(scope, f.workspaceId, "result.json").data, "base64")), { odd: true });
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("network disabled for cache verification"); });
  try {
    const again = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: done.result.workspaceRevision, timeoutMs: 30000,
      command: "node -e \"if(!require('is-odd')(5))process.exit(3);console.log('CACHED_NPM_OK')\"" });
    const cached = await completed(f.control, again.id);
    assert.equal(cached.status, "succeeded", JSON.stringify(cached.result)); assert.match(cached.result.stdout, /CACHED_NPM_OK/);
    assert.equal(dns.mock.callCount(), 0); assert.equal(f.control.store.job(scope, again.id).dependencyCacheFrom, job.id);
    const stranger = { ownerId: "another-owner", sessionId: "another-session" };
    assert.throws(() => f.control.store.dependencySource(stranger, f.workspaceId, done.result.dependencyLockHash, imageId, again.id), { code: "NOT_FOUND" });
  } finally { dns.mock.restore(); }
}));
test("portable esbuild lock downloads only the execution platform and builds TypeScript with its real native binary", { timeout: 180000 }, async () => {
  const packageJson = JSON.stringify({ name: "native-build", version: "1.0.0", dependencies: { esbuild: "0.25.0" } });
  const lock = await resolveNpmLock({ id: randomUUID(), imageId, packageJson, signal: AbortSignal.timeout(60000) });
  assert.ok(Object.keys(JSON.parse(lock).packages).length > 10, "Expected a full multi-platform upstream lock");
  await fixture({ "package.json": packageJson, "package-lock.json": lock,
    "input.ts": "const name: string = '沈星'; console.log(JSON.stringify({name, count: 3}));",
    "build.cjs": "require('esbuild').buildSync({ entryPoints: ['input.ts'], outfile: 'dist/result.cjs', platform: 'node', bundle: true });",
  }, async f => {
    const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision,
      timeoutMs: 30000, command: "node build.cjs && node dist/result.cjs" });
    const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
    const bundle = await f.control.dependencies(job);
    assert.equal(bundle.archives.length, 2, "Only esbuild and the current platform binary should be downloaded");
    const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("build must use the prepared archives offline"); });
    try {
      const done = await completed(f.control, job.id);
      assert.equal(done.status, "succeeded", JSON.stringify(done.result));
      assert.match(done.result.stdout, /\{"name":"沈星","count":3\}/);
      assert.match(Buffer.from(f.control.read(scope, f.workspaceId, "dist/result.cjs").data, "base64").toString(), /count: 3/);
      assert.equal(Buffer.from(f.control.read(scope, f.workspaceId, "package-lock.json").data, "base64").toString(), lock);
      assert.equal(dns.mock.callCount(), 0);
    } finally { dns.mock.restore(); }
  });
});
test("installs hash-locked Python wheels and transitive dependencies, preserving the lock across controller restart", { timeout: 180000 }, async () => {
  const requirements = [["python-dateutil", "2.9.0.post0", dateutil], ["six", "1.17.0", six]].map(([name, version, data]) => {
    const wheel = data.urls.find(item => item.filename.endsWith("-none-any.whl")); assert.ok(wheel);
    return `${name}==${version} --hash=sha256:${wheel.digests.sha256}`;
  }).join("\n");
  await fixture({ "requirements.lock": requirements }, async f => {
    const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
      command: `python3 -c "from dateutil.parser import parse; from pathlib import Path; assert parse('2026-09-11').year==2026; Path('year.txt').write_text('2026'); print('PYTHON_OFFLINE_OK')"` });
    const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
    const bundle = await f.control.dependencies(job); assert.equal(bundle.archives.length, 2);
    const control = await f.reopen();
    assert.equal((await control.dependencies(job)).planHash, bundle.planHash);
    const done = await completed(control, job.id); assert.equal(done.status, "succeeded", JSON.stringify(done.result));
    assert.match(done.result.stdout, /PYTHON_OFFLINE_OK/);
    assert.equal(Buffer.from(control.read(scope, f.workspaceId, "year.txt").data, "base64").toString(), "2026");
  });
});
test("rejects downloaded bytes with a wrong lock hash without starting code or changing the workspace", { timeout: 180000 }, () => fixture(npmFiles(`sha512-${Buffer.alloc(64).toString("base64")}`), async f => {
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo bad > executed.txt" });
  const done = await completed(f.control, job.id); assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "DEPENDENCY_INTEGRITY");
  assert.equal(done.result.workspaceRevision, f.revision); assert.equal(await f.control.executor.lookup(f.control.executionId(job)), null);
}));
test("rejects corrupt cached archives instead of refetching or executing different bytes", { timeout: 180000 }, () => fixture(npmFiles(), async f => {
  const receipt = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo bad > executed.txt" });
  const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job)); await f.control.dependencies(job);
  const path = join(f.control.jobDirectory(job), "dependencies.json"); const bundle = JSON.parse(await readFile(path, "utf8"));
  const changed = Buffer.from("changed");
  Object.assign(bundle.archives[0], { data: changed.toString("base64"), byteLength: changed.length, sha256: createHash("sha256").update(changed).digest("hex") });
  await writeFile(path, JSON.stringify(bundle));
  const done = await completed(await f.reopen(), job.id);
  assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "DEPENDENCY_INTEGRITY");
  assert.equal(done.result.workspaceRevision, f.revision);
}));
test("cancellation interrupts actual package preparation before user code starts", { timeout: 30000 }, () => fixture(npmFiles(), async f => {
  const original = f.control.dependencies.bind(f.control);
  f.control.dependencies = async job => {
    const pending = original(job); const timer = globalThis.setTimeout(() => f.control.cancel(scope, job.id), 50);
    try { return await pending; } finally { clearTimeout(timer); }
  };
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo forbidden > result.txt" });
  const start = Date.now(); const done = await completed(f.control, job.id);
  assert.equal(done.status, "cancelled"); assert.ok(Date.now() - start < 5000);
  assert.equal(done.result.workspaceRevision, f.revision); assert.equal(await f.control.executor.lookup(f.control.executionId(job)), null);
}));
test("the kernel limits installed-package storage separately and archives stay read-only", { timeout: 30000 }, () => fixture({}, async f => {
  const job = f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 10000, command: `python3 - <<'PY'
import os, errno
from pathlib import Path
for root in ['/workspace/node_modules','/opt/python-dependencies','/opt/dependency-cache']:
 fs=os.statvfs(root)
 assert fs.f_blocks*fs.f_frsize == 128*1024*1024
 assert fs.f_files <= 16384
for root in ['/workspace/node_modules','/opt/python-dependencies']:
 assert not os.statvfs(root).f_flag & os.ST_NOEXEC
root=Path('/opt/python-dependencies')
try:
 for i in range(140): (root/f'quota-{i}').write_bytes(bytes(1024*1024))
 raise AssertionError('missing dependency disk limit')
except OSError as error: assert error.errno==errno.ENOSPC, error
for file in root.glob('quota-*'): file.unlink()
try:
 Path('/opt/agent-packages/manifest.json').write_text('forged')
 raise AssertionError('archive writable')
except OSError as error: assert error.errno in [errno.EROFS,errno.EACCES], error
print('DEPENDENCY_LIMITS_OK')
PY` });
  const done = await completed(f.control, job.id); assert.equal(done.status, "succeeded", JSON.stringify(done.result));
  assert.match(done.result.stdout, /DEPENDENCY_LIMITS_OK/); assert.deepEqual(f.control.list(scope, f.workspaceId).files, []);
}));
test("package downloading yields the dispatcher so stopping another running job stays prompt", { timeout: 30000 }, () => fixture(npmFiles(), async f => {
  const otherWorkspace = randomUUID(); f.control.create(scope, otherWorkspace);
  const other = f.control.execute(scope, otherWorkspace, { requestId: randomUUID(), expectedRevision: 1, command: "sleep 1000", timeoutMs: 20000 });
  await f.control.tick(); assert.equal(f.control.job(scope, other.id).status, "running");
  const original = f.control.dependencies.bind(f.control); let cancellationAt;
  f.control.dependencies = async job => {
    const pending = original(job);
    const timer = globalThis.setTimeout(() => { cancellationAt ??= Date.now(); f.control.cancel(scope, other.id); }, 50);
    try { return await pending; } finally { clearTimeout(timer); }
  };
  f.control.execute(scope, f.workspaceId, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo prepared" });
  f.control.start();
  const deadline = Date.now() + 5000;
  while (!f.control.job(scope, other.id).result && Date.now() < deadline) await setTimeout(50);
  assert.equal(f.control.job(scope, other.id).status, "cancelled"); assert.ok(Date.now() - cancellationAt < 5000);
}));
