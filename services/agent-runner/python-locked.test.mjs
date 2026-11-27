import { before, test, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout } from "node:timers/promises";
import { Resolver } from "node:dns/promises";
import { createPythonRegistry, resolveLockedPython } from "./python-resolver.mjs";
import { dependencyPlan } from "./dependencies.mjs";
import { RunnerControl } from "./control.mjs";
import { docker } from "./docker-cli.mjs";
import { resolveDependencyLock } from "./dependency-resolver.mjs";

let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const planFor = text => dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(text).toString("base64") }] });
test("locked Python gateway exposes only the exact version and hashes and refuses an undeclared transitive package", async () => {
  const wheel = Buffer.from("verified"); const filename = "example-1.0-py3-none-any.whl";
  const url = `https://files.pythonhosted.org/packages/a/${filename}`; const calls = [];
  const plan = planFor(`example==1.0 --hash=sha256:${sha(wheel)}`);
  const gateway = createPythonRegistry(async (address, kind) => {
    calls.push([address, kind]);
    if (kind === "metadata") return Buffer.from(JSON.stringify({ urls: [
      { filename, url, packagetype: "bdist_wheel", digests: { sha256: sha(wheel) }, requires_python: ">=3.8" },
      { filename: "example-1.0-cp311-cp311-win_amd64.whl", url: "https://files.pythonhosted.org/packages/a/foreign.whl", packagetype: "bdist_wheel", digests: { sha256: "b".repeat(64) } },
    ] }));
    return wheel;
  }, plan.python);
  const response = await gateway("/simple/example/", 1024 * 1024);
  assert.deepEqual(calls, [["https://pypi.org/pypi/example/1.0/json", "metadata"]]);
  const html = response.bytes.toString(); assert.match(html, /example-1.0-py3-none-any.whl/); assert.doesNotMatch(html, /win_amd64/);
  assert.match(html, /data-requires-python="&gt;=3.8"/);
  const path = html.match(/href="([^#]+)#sha256=/)[1];
  assert.deepEqual((await gateway(path, 1024)).bytes, wheel);
  await assert.rejects(gateway("/simple/missing/", 1024), { code: "DEPENDENCY_LOCK_INVALID" });
  assert.equal(calls.length, 2, "An undeclared package must not trigger a registry read");
});
test("an imported lock with only a source archive hash cannot silently install a different wheel", async () => {
  const plan = planFor(`example==1.0 --hash=sha256:${"a".repeat(64)}`);
  const gateway = createPythonRegistry(async () => Buffer.from(JSON.stringify({ urls: [
    { filename: "example-1.0.tar.gz", url: "https://files.pythonhosted.org/packages/a/example-1.0.tar.gz", packagetype: "sdist", digests: { sha256: "a".repeat(64) } },
    { filename: "example-1.0-py3-none-any.whl", url: "https://files.pythonhosted.org/packages/a/example.whl", packagetype: "bdist_wheel", digests: { sha256: "b".repeat(64) } },
  ] })), plan.python);
  const html = (await gateway("/simple/example/", 1024)).bytes.toString();
  assert.match(html, /example-1\.0\.tar\.gz/); assert.doesNotMatch(html, /\.whl/);
});
test("fixed pip selects one native wheel from a portable imported lock, then executes and recovers offline", { timeout: 180000 }, async () => {
  const response = await fetch("https://pypi.org/pypi/MarkupSafe/3.0.3/json", { signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200); const metadata = await response.json();
  const hashes = metadata.urls.filter(file => file.packagetype === "bdist_wheel").map(file => file.digests.sha256);
  assert.ok(hashes.length > 10);
  const lock = `# Original portable lock\nMarkupSafe==3.0.3 ${hashes.map(hash => `--hash=sha256:${hash}`).join(" ")}\n`;
  const scope = { ownerId: "python-locked-owner", sessionId: "python-locked-session" };
  const root = await mkdtemp(join(tmpdir(), "skoob-python-locked-")); let control = await RunnerControl.open({ root, imageId });
  const id = randomUUID(); control.create(scope, id);
  try {
    const workspace = await control.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: 1, path: "requirements.lock", expectedHash: null, data: Buffer.from(lock).toString("base64") });
    const receipt = control.execute(scope, id, { requestId: randomUUID(), expectedRevision: workspace.revision, timeoutMs: 30000,
      command: "python3 -c \"from markupsafe import escape, _speedups; from pathlib import Path; assert _speedups.__file__.endswith('.so'); assert str(escape('<沈星>')) == '&lt;沈星&gt;'; Path('result.txt').write_text('NATIVE_LOCK_OK'); print(_speedups.__file__)\"" });
    const job = control.store.job(scope, receipt.id); await mkdir(control.jobDirectory(job));
    const bundle = await control.dependencies(job);
    assert.equal(bundle.archives.length, 1, "Other OS, interpreter and CPU wheels must not be downloaded");
    assert.match(bundle.archives[0].filename, /cp311.*manylinux/);
    await control.close(); control = await RunnerControl.open({ root, imageId });
    const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("verified imported-lock cache must work offline"); });
    try {
      const deadline = Date.now() + 45000; let done;
      while (Date.now() < deadline) { await control.tick(); done = control.job(scope, job.id); if (done.result) break; await setTimeout(100); }
      assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /_speedups.*\.so/);
      assert.equal(Buffer.from(control.read(scope, id, "requirements.lock").data, "base64").toString(), lock);
      assert.equal(Buffer.from(control.read(scope, id, "result.txt").data, "base64").toString(), "NATIVE_LOCK_OK");
      assert.equal(dns.mock.callCount(), 0);
    } finally { dns.mock.restore(); }
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
});
test("the locked resolver rejects missing hashes before starting a container", async () => {
  await assert.rejects(resolveLockedPython({ requirementsLock: "six==1.17.0", id: randomUUID(), imageId, signal: AbortSignal.timeout(10000) }), { code: "DEPENDENCY_LOCK_INVALID" });
});
test("fixed pip rejects incompatible platform and Requires-Python before downloading any wheel", async () => {
  const lock = `example==1.0 --hash=sha256:${"a".repeat(64)}`; const plan = planFor(lock);
  for (const [filename, requiresPython] of [["example-1.0-cp311-cp311-win_amd64.whl", ">=3.8"], ["example-1.0-py3-none-any.whl", ">=99"]]) {
    const calls = [];
    const gateway = createPythonRegistry(async (_url, kind) => {
      calls.push(kind); assert.equal(kind, "metadata", "Incompatible wheels must never be downloaded");
      return Buffer.from(JSON.stringify({ urls: [{ filename, url: `https://files.pythonhosted.org/packages/a/${filename}`,
        packagetype: "bdist_wheel", digests: { sha256: "a".repeat(64) }, requires_python: requiresPython }] }));
    }, plan.python);
    await assert.rejects(resolveDependencyLock({ id: randomUUID(), imageId, manifest: lock, ecosystem: "python-locked",
      fetchRegistry: gateway, signal: AbortSignal.timeout(20000) }), error => {
      assert.equal(error.code, "DEPENDENCY_RESOLUTION_FAILED"); assert.match(error.message, /No matching distribution/); return true;
    });
    assert.ok(calls.length > 0); assert.equal(gateway.archives.size, 0);
  }
});
