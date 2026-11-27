import { test, before, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createPythonRegistry, resolvePythonLock } from "./python-resolver.mjs";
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
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
test("PyPI gateway forwards only registered wheels/metadata and verifies their indexed hashes", async () => {
  const wheel = Buffer.from("test wheel"); const metadata = Buffer.from("Name: example\nVersion: 1.0\n");
  const url = "https://files.pythonhosted.org/packages/a/example-1.0-py3-none-any.whl";
  const index = { meta: { "api-version": "1.4" }, files: [{ filename: "example-1.0-py3-none-any.whl", url, hashes: { sha256: sha(wheel) },
    "core-metadata": { sha256: sha(metadata) }, "requires-python": ">=3.8", yanked: false }] };
  const calls = []; let corrupt = false;
  const gateway = createPythonRegistry(async (address, kind) => {
    calls.push([address, kind]);
    if (kind === "python-index") return Buffer.from(JSON.stringify(index));
    if (corrupt) return Buffer.from("changed");
    return kind === "wheel" ? wheel : metadata;
  });
  for (const path of ["/simple/../secret/", "/simple/example/?token=x", "/files/random.whl", "https://pypi.org/simple/example/", "/simple/%65xample/"]) await assert.rejects(gateway(path, 1024), { code: "DEPENDENCY_SOURCE_DENIED" });
  assert.equal(calls.length, 0);
  const response = await gateway("/simple/example/", 1024);
  const html = response.bytes.toString(); const path = html.match(/href="([^#]+)#sha256=/)[1]; assert.equal(response.contentType, "text/html; charset=utf-8");
  assert.match(path, /^\/files\/[a-f0-9]{64}\/example-/); assert.ok(html.includes(`#sha256=${sha(wheel)}`));
  assert.match(html, /data-requires-python="&gt;=3.8"/);
  corrupt = true; await assert.rejects(gateway(path, 1024), { code: "DEPENDENCY_INTEGRITY" });
  corrupt = false;
  assert.deepEqual((await gateway(path, 1024)).bytes, wheel);
  assert.deepEqual((await gateway(path + ".metadata", 1024)).bytes, metadata);
  assert.deepEqual(calls.at(-1), [url + ".metadata", "wheel-metadata"]);
  corrupt = true; assert.deepEqual((await gateway(path, 1024)).bytes, wheel);
  await assert.rejects(gateway(path + ".metadata", 1024), { code: "DEPENDENCY_INTEGRITY" });
  for (const [address, kind] of calls) validatePackageUrl(address, kind);
});
test("repeated pip requests for the same verified wheel do not download its bytes twice", async () => {
  const wheel = Buffer.from("verified wheel bytes"); let downloads = 0;
  const gateway = createPythonRegistry(async (_address, kind) => {
    if (kind === "python-index") return Buffer.from(JSON.stringify({ meta: { "api-version": "1.4" }, files: [{
      filename: "example-1.0-py3-none-any.whl", url: "https://files.pythonhosted.org/packages/a/example-1.0-py3-none-any.whl", hashes: { sha256: sha(wheel) },
    }] }));
    downloads++; return wheel;
  });
  const { bytes } = await gateway("/simple/example/", 1024);
  const path = bytes.toString().match(/href="([^#]+)#sha256=/)[1];
  assert.deepEqual((await gateway(path, 1024)).bytes, wheel);
  assert.deepEqual((await gateway(path, 1024)).bytes, wheel);
  assert.equal(downloads, 1);
  await assert.rejects(gateway(path, 1), { code: "DEPENDENCY_RESOURCE_LIMIT" });
});
test("real isolated pip resolves ranges and transitive dependencies for the execution platform", { timeout: 150000 }, async () => {
  const requirements = "python-dateutil>=2.8,<3\ncolorama; sys_platform == 'win32'\n";
  const { lock, archives } = await resolvePythonLock({ id: randomUUID(), imageId, requirements, signal: AbortSignal.timeout(120000) });
  const plan = dependencyPlan({ files: [{ path: "requirements.txt", data: Buffer.from(requirements).toString("base64") }, { path: "requirements.lock", data: Buffer.from(lock).toString("base64") }] });
  assert.deepEqual(plan.python.map(item => item.name), ["python-dateutil", "six"]);
  assert.equal(plan.python[0].version, "2.9.0.post0"); assert.equal(plan.python[1].version, "1.17.0");
  assert.ok(plan.python.every(item => item.hashes.length === 1));
  assert.equal(archives.length, 2); assert.ok(archives.every(file => file.byteLength > 0));
});
const scope = { ownerId: "python-owner", sessionId: "python-session" };
async function fixture(requirements, action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-python-lock-")); let control = await RunnerControl.open({ root, imageId });
  const id = randomUUID(); control.create(scope, id); let revision = 1;
  try {
    for (const [path, text] of Object.entries({ "requirements.txt": requirements, "novel.txt": "沈星于2026-09-11推开门。沈星看到雪。" })) revision = (await control.mutate(scope, id, "write", {
      requestId: randomUUID(), expectedRevision: revision, path, expectedHash: null, data: Buffer.from(text).toString("base64") })).revision;
    await action({ get control() { return control; }, id, revision, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); } });
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
async function completed(control, id) {
  const end = Date.now() + 165000;
  while (Date.now() < end) { await control.tick(); const job = control.job(scope, id); if (job.result) return job; await setTimeout(100); }
  throw new Error("Automatic Python execution did not complete");
}
test("requirements.txt alone resolves, installs and runs against the novel while exporting its full lock", { timeout: 180000 }, () => fixture("python-dateutil>=2.8,<3", async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: "python3 -c \"from pathlib import Path; from dateutil.parser import parse; import json; text=Path('novel.txt').read_text(); Path('result.json').write_text(json.dumps({'count':text.count('沈星'),'year':parse('2026-09-11').year})); print('AUTO_PYTHON_OK')\"" });
  const done = await completed(f.control, receipt.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /AUTO_PYTHON_OK/);
  assert.deepEqual(JSON.parse(Buffer.from(f.control.read(scope, f.id, "result.json").data, "base64")), { count: 2, year: 2026 });
  const lock = Buffer.from(f.control.read(scope, f.id, "requirements.lock").data, "base64").toString();
  assert.match(lock, /python-dateutil==2\.9\.0\.post0 --hash=sha256:/); assert.match(lock, /six==1\.17\.0 --hash=sha256:/);
  assert.ok(f.control.store.job(scope, receipt.id).resolvedPythonArchivesHash);
}));
test("prepared Python locks and packages recover offline and do not execute twice", { timeout: 180000 }, () => fixture("six>=1.16,<2", async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: "python3 -c \"import six; from pathlib import Path; p=Path('count.txt'); p.write_text(p.read_text()+'1' if p.exists() else '1'); print(six.PY3)\"" });
  const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
  await f.control.executionSnapshot(job, AbortSignal.timeout(120000));
  const noRedownload = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("resolved packages must not be downloaded twice"); });
  let bundle;
  try { bundle = await f.control.dependencies(job); assert.equal(noRedownload.mock.callCount(), 0); }
  finally { noRedownload.mock.restore(); }
  await f.reopen();
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("offline recovery verification"); });
  try {
    const done = await completed(f.control, job.id);
    assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.equal(done.result.dependencyLockHash, bundle.planHash);
    assert.equal(dns.mock.callCount(), 0); assert.equal(Buffer.from(f.control.read(scope, f.id, "count.txt").data, "base64").toString(), "1");
  } finally { dns.mock.restore(); }
}));
test("a changed prepared Python archive is rejected before installation or user code", { timeout: 150000 }, () => fixture("six==1.17.0", async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo forbidden > output.txt" });
  const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
  await f.control.executionSnapshot(job, AbortSignal.timeout(120000));
  const path = join(f.control.jobDirectory(job), "resolved-python-archives.json"); const archive = JSON.parse(await readFile(path));
  archive.archives[0].data = Buffer.from("changed").toString("base64"); await writeFile(path, JSON.stringify(archive)); await f.reopen();
  const done = await completed(f.control, job.id); assert.equal(done.status, "failed"); assert.equal(done.result.error.code, "DEPENDENCY_INTEGRITY");
  assert.equal(done.result.workspaceRevision, f.revision); assert.equal(await f.control.executor.lookup(f.control.executionId(job)), null);
}));
test("Python input cannot supply pip flags, local projects or direct download URLs", { timeout: 30000 }, async () => {
  for (const requirements of ["--extra-index-url https://example.com/simple", "example @ https://example.com/a.whl", "../private", "-r /etc/passwd"]) {
    await assert.rejects(resolvePythonLock({ id: randomUUID(), imageId, requirements, signal: AbortSignal.timeout(10000) }), { code: "DEPENDENCY_RESOLUTION_FAILED" });
  }
});
test("stopping Python preparation removes the real pip container and never starts user code", { timeout: 30000 }, () => fixture("python-dateutil>=2.8,<3", async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, command: "echo forbidden > output.txt" });
  const name = `skoob-agent-resolver-${sha(f.control.executionId(receipt))}`;
  const running = f.control.tick(); const deadline = Date.now() + 10000; let observed = false;
  try {
    while (Date.now() < deadline) {
      if ((await docker(["container", "ls", "-q", "--filter", `name=^/${name}$`])).stdout.trim()) { observed = true; break; }
      await setTimeout(20);
    }
    assert.equal(observed, true); const start = Date.now(); f.control.cancel(scope, receipt.id); await running; await f.control.tick();
    assert.equal(f.control.job(scope, receipt.id).status, "cancelled"); assert.ok(Date.now() - start < 5000);
    assert.equal((await docker(["container", "ls", "-aq", "--filter", `name=^/${name}$`])).stdout.trim(), "");
    assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "output.txt"), false);
  } finally { f.control.cancel(scope, receipt.id); await running; }
}));
