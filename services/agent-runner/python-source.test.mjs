import { before, test, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { Resolver } from "node:dns/promises";
import { createPythonRegistry } from "./python-resolver.mjs";
import { dependencyPlan, validatePackageUrl, validateDependencyBundle } from "./dependencies.mjs";
import { RunnerControl } from "./control.mjs";
import { docker } from "./docker-cli.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveDependencyLock } from "./dependency-resolver.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
const scope = { ownerId: "python-source-owner", sessionId: "python-source-session" };
test("source archives and extra build inputs retain registry, hash and source-build boundaries", () => {
  assert.equal(validatePackageUrl("https://files.pythonhosted.org/packages/a/example-1.0.tar.gz", "sdist").hostname, "files.pythonhosted.org");
  for (const url of ["https://elsewhere.test/example.tar.gz", "https://files.pythonhosted.org/packages/a/example.tar.gz?token=x", "https://files.pythonhosted.org/packages/a/example.whl"]) {
    assert.throws(() => validatePackageUrl(url, "sdist"), { code: "DEPENDENCY_SOURCE_DENIED" });
  }
  const bytes = Buffer.from("runtime"); const plan = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(`example==1.0 --hash=sha256:${sha(bytes)}`).toString("base64") }] });
  const archive = { filename: "example-1.0-py3-none-any.whl", data: bytes.toString("base64"), byteLength: bytes.length, sha256: sha(bytes) };
  const build = { ...archive, filename: "backend-1.0-py3-none-any.whl", build: true };
  assert.throws(() => validateDependencyBundle({ version: 1, planHash: plan.hash, npm: false, python: true, archives: [archive, build] }, plan), { code: "DEPENDENCY_INTEGRITY" });
  assert.throws(() => validateDependencyBundle({ version: 1, planHash: plan.hash, npm: false, python: true, archives: [{ ...archive, filename: "../example.tar.gz" }] }, plan), { code: "DEPENDENCY_INTEGRITY" });
});
test("source hashes stay locked while build dependencies use a separate official index", async () => {
  const source = Buffer.from("source"); const backend = Buffer.from("backend");
  const plan = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(`example==1.0 --hash=sha256:${sha(source)}`).toString("base64") }] });
  const filename = "example-1.0.tar.gz"; const url = `https://files.pythonhosted.org/packages/a/${filename}`;
  const buildFile = "example-2.0-py3-none-any.whl"; const buildUrl = `https://files.pythonhosted.org/packages/b/${buildFile}`;
  const calls = [];
  const gateway = createPythonRegistry(async (address, kind) => {
    calls.push([address, kind]);
    if (kind === "metadata") return Buffer.from(JSON.stringify({ urls: [{ filename, url, packagetype: "sdist", digests: { sha256: sha(source) } }] }));
    if (kind === "python-index") return Buffer.from(JSON.stringify({ meta: { "api-version": "1.0" }, files: [{ filename: buildFile, url: buildUrl, hashes: { sha256: sha(backend) } }] }));
    return address === url ? source : backend;
  }, plan.python);
  const runtime = (await gateway("/simple/example/", 1048576)).bytes.toString();
  assert.match(runtime, /example-1\.0\.tar\.gz/);
  await gateway(runtime.match(/href="([^#]+)#/)[1], 1048576);
  const build = (await gateway("/build/simple/example/", 1048576)).bytes.toString();
  assert.match(build, /example-2\.0-py3-none-any\.whl/);
  await gateway(build.match(/href="([^#]+)#/)[1], 1048576);
  assert.equal(gateway.archives.get(buildFile).build, true);
  assert.equal((await gateway("/build/simple/example/", 1048576)).bytes.toString(), build);
  await assert.rejects(gateway("/build/simple/example/", 1), { code: "DEPENDENCY_RESOURCE_LIMIT" });
  await assert.rejects(gateway("/simple/undeclared/", 1048576), { code: "DEPENDENCY_LOCK_INVALID" });
  assert.equal(calls.length, 4);
});
async function fixture(path, contents, action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-python-source-")); let control = await RunnerControl.open({ root, imageId });
  const id = randomUUID(); control.create(scope, id);
  try {
    const workspace = await control.mutate(scope, id, "write", { requestId: randomUUID(), expectedRevision: 1, path, expectedHash: null, data: Buffer.from(contents).toString("base64") });
    await action({ id, revision: workspace.revision, get control() { return control; }, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); } });
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
test("concurrent build fetches share verified bytes while each response keeps its capacity check", async () => {
  const bytes = Buffer.from("shared backend archive"); const filename = "backend-1.0-py3-none-any.whl";
  let downloads = 0; let release; const ready = new Promise(resolve => { release = resolve; });
  const gateway = createPythonRegistry(async (_url, kind) => {
    if (kind === "python-index") return Buffer.from(JSON.stringify({ meta: { "api-version": "1.0" }, files: [{ filename,
      url: `https://files.pythonhosted.org/packages/a/${filename}`, hashes: { sha256: sha(bytes) } }] }));
    downloads++; await ready; return bytes;
  });
  const html = (await gateway("/build/simple/backend/", 1048576)).bytes.toString(); const path = html.match(/href="([^#]+)#/)[1];
  const large = gateway(path, 1048576); const small = gateway(path, 1);
  const rejected = assert.rejects(small, { code: "DEPENDENCY_RESOURCE_LIMIT" }); release();
  assert.deepEqual((await large).bytes, bytes); await rejected; assert.equal(downloads, 1);
  assert.equal(gateway.archives.get(filename).build, true);
});
async function completed(f, job) {
  const deadline = Date.now() + 170000;
  while (Date.now() < deadline) { await f.control.tick(); const done = f.control.job(scope, job.id); if (done.result) return done; await setTimeout(100); }
  throw new Error("Source installation did not finish");
}
test("a real locked native sdist compiles offline after preparation and retains the original source hash", { timeout: 240000 }, async () => {
  const response = await fetch("https://pypi.org/pypi/MarkupSafe/3.0.3/json", { signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200); const metadata = await response.json();
  const source = metadata.urls.find(file => file.packagetype === "sdist"); assert.ok(source);
  const lock = `MarkupSafe==3.0.3 --hash=sha256:${source.digests.sha256}\n`;
  await fixture("requirements.lock", lock, async f => {
    const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 45000,
      command: "python3 -c \"from markupsafe import escape, _speedups; from pathlib import Path; assert _speedups.__file__.endswith('.so'); Path('result.txt').write_text(str(escape('<沈星>'))); print('SOURCE_NATIVE_OK')\"" });
    const job = f.control.store.job(scope, receipt.id); await mkdir(f.control.jobDirectory(job));
    const bundle = await f.control.dependencies(job);
    assert.ok(bundle.archives.some(file => file.filename === source.filename));
    assert.equal(bundle.archives.some(file => /markupsafe.*\.whl$/i.test(file.filename)), false);
    assert.ok(bundle.archives.some(file => file.build === true));
    await f.reopen();
    const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("Source rebuild must use saved verified archives"); });
    try {
      const done = await completed(f, receipt);
      assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /Building wheel for MarkupSafe|Building wheel for markupsafe/); assert.match(done.result.stdout, /SOURCE_NATIVE_OK/);
      assert.equal(Buffer.from(f.control.read(scope, f.id, "requirements.lock").data, "base64").toString(), lock);
      assert.equal(Buffer.from(f.control.read(scope, f.id, "result.txt").data, "base64").toString(), "&lt;沈星&gt;"); assert.equal(dns.mock.callCount(), 0);
      const rebuild = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: done.result.workspaceRevision, timeoutMs: 45000,
        command: "python3 -c \"from markupsafe import _speedups; assert _speedups.__file__.endswith('.so'); print('REBUILD_OK')\"" });
      const rebuilt = await completed(f, rebuild); assert.equal(rebuilt.status, "succeeded", JSON.stringify(rebuilt.result)); assert.match(rebuilt.result.stdout, /REBUILD_OK/);
      assert.equal(dns.mock.callCount(), 0);
      const cache = join(f.control.jobDirectory(f.control.store.job(scope, rebuild.id)), "dependencies.json"); const stored = JSON.parse(await readFile(cache, "utf8"));
      const changed = stored.archives.find(file => file.build); const bad = Buffer.from("changed build backend");
      Object.assign(changed, { data: bad.toString("base64"), byteLength: bad.length, sha256: sha(bad) }); await writeFile(cache, JSON.stringify(stored));
      const next = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: rebuilt.result.workspaceRevision, command: "echo forbidden > must-not-run.txt" });
      const rejected = await completed(f, next); assert.equal(rejected.status, "failed"); assert.equal(rejected.result.error.code, "DEPENDENCY_INTEGRITY");
    } finally { dns.mock.restore(); }
  });
});
test("requirements.txt resolves a source-only package and its build requirements without user-supplied locks", { timeout: 200000 }, () => fixture("requirements.txt", "docopt==0.6.2\n", async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 45000,
    command: "python3 -c \"import docopt; assert docopt.__version__=='0.6.2'; print('AUTO_SOURCE_OK')\"" });
  const done = await completed(f, receipt); assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /AUTO_SOURCE_OK/);
  const lock = Buffer.from(f.control.read(scope, f.id, "requirements.lock").data, "base64").toString(); assert.match(lock, /docopt==0\.6\.2 --hash=sha256:/);
}));
async function backendFixture(code, action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-source-backend-"));
  try {
    await mkdir(join(root, "example-1.0"));
    await writeFile(join(root, "example-1.0", "pyproject.toml"), '[build-system]\nrequires = []\nbuild-backend = "backend"\nbackend-path = ["."]\n');
    await writeFile(join(root, "example-1.0", "backend.py"), code);
    await promisify(execFile)("tar", ["-czf", join(root, "example-1.0.tar.gz"), "-C", root, "example-1.0"]);
    const bytes = await readFile(join(root, "example-1.0.tar.gz"));
    const gateway = createPythonRegistry(async (_url, kind) => kind === "python-index"
      ? Buffer.from(JSON.stringify({ meta: { "api-version": "1.0" }, files: [{ filename: "example-1.0.tar.gz", url: "https://files.pythonhosted.org/packages/a/example-1.0.tar.gz", hashes: { sha256: sha(bytes) } }] })) : bytes);
    await action(gateway);
  } finally { await rm(root, { recursive: true, force: true }); }
}
test("a failing source metadata hook reports its actual error from the isolated resolver", { timeout: 30000 }, () => backendFixture(
  'def get_requires_for_build_wheel(config_settings=None):\n    import os\n    assert os.getuid() == 1000\n    assert not os.path.exists("/var/run/docker.sock")\n    raise RuntimeError("SOURCE_BACKEND_FAILED")\n', async gateway => {
    await assert.rejects(resolveDependencyLock({ id: randomUUID(), imageId, manifest: "example==1.0", ecosystem: "python", fetchRegistry: gateway, signal: AbortSignal.timeout(20000) }), error => {
      assert.equal(error.code, "DEPENDENCY_RESOLUTION_FAILED"); assert.match(error.message, /SOURCE_BACKEND_FAILED/); return true;
    });
  }));
test("cancelling a running source metadata hook removes its isolated process promptly", { timeout: 30000 }, () => backendFixture(
  'def get_requires_for_build_wheel(config_settings=None):\n    from pathlib import Path\n    import time\n    Path("/tmp/source-started").write_text("1")\n    while True: time.sleep(1)\n', async gateway => {
    const id = randomUUID(); const name = `skoob-agent-resolver-${sha(id)}`; const stopped = new AbortController();
    const pending = resolveDependencyLock({ id, imageId, manifest: "example==1.0", ecosystem: "python", fetchRegistry: gateway,
      signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(20000)]) }).then(() => null, error => error);
    try {
      let started = false; const deadline = Date.now() + 15000;
      while (Date.now() < deadline) { try { await docker(["exec", name, "test", "-f", "/tmp/source-started"]); started = true; break; } catch { await setTimeout(100); } }
      assert.equal(started, true); const at = Date.now(); stopped.abort();
      const error = await pending; assert.equal(error.code, "DEPENDENCY_FETCH_ABORTED"); assert.ok(Date.now() - at < 5000);
      assert.equal((await docker(["ps", "-aq", "--filter", `name=^/${name}$`])).stdout.trim(), "");
    } finally { stopped.abort(); await pending; }
  }));
test("fixed pip resolves static, dynamic and nested source build requirements separately from the runtime lock", { timeout: 45000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-nested-source-")); const archives = new Map();
  try {
    for (const [name, requires, hook] of [
      ["nested-leaf", [], "return []"],
      ["build-helper", ["nested-leaf==1.0"], "import nested_leaf; assert nested_leaf.VALUE == 1; return []"],
      ["dynamic-helper", ["nested-leaf==1.0"], "import nested_leaf; assert nested_leaf.VALUE == 1; return []"],
      ["example", ["build-helper==1.0"], "import build_helper; assert build_helper.VALUE == 1; return ['dynamic-helper==1.0']"],
    ]) {
      const directory = join(root, `${name}-1.0`); await mkdir(directory);
      const module = name.replaceAll("-", "_");
      await writeFile(join(directory, "pyproject.toml"), `[build-system]\nrequires = ${JSON.stringify(requires)}\nbuild-backend = "backend"\nbackend-path = ["."]\n`);
      await writeFile(join(directory, "backend.py"), `from pathlib import Path\nimport zipfile\nNAME=${JSON.stringify(module)}\nDIST=NAME+'-1.0.dist-info'\nMETA='Metadata-Version: 2.1\\nName: '+NAME+'\\nVersion: 1.0\\n'\nWHEEL='Wheel-Version: 1.0\\nGenerator: source-fixture\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n'\ndef get_requires_for_build_wheel(config_settings=None):\n    ${hook}\ndef prepare_metadata_for_build_wheel(metadata_directory, config_settings=None):\n    ${name === "example" ? "import build_helper, dynamic_helper; assert build_helper.VALUE == dynamic_helper.VALUE == 1" : "pass"}\n    p=Path(metadata_directory)/DIST; p.mkdir(); (p/'METADATA').write_text(META); (p/'WHEEL').write_text(WHEEL); return DIST\ndef build_wheel(wheel_directory, config_settings=None, metadata_directory=None):\n    filename=NAME+'-1.0-py3-none-any.whl'\n    with zipfile.ZipFile(Path(wheel_directory)/filename,'w') as z:\n        z.writestr(NAME+'.py','VALUE = 1\\n'); z.writestr(DIST+'/METADATA',META); z.writestr(DIST+'/WHEEL',WHEEL); z.writestr(DIST+'/RECORD','')\n    return filename\n`);
      const filename = `${name}-1.0.tar.gz`; await promisify(execFile)("tar", ["-czf", join(root, filename), "-C", root, `${name}-1.0`]);
      const bytes = await readFile(join(root, filename)); archives.set(name, { bytes, filename, url: `https://files.pythonhosted.org/packages/a/${filename}`, hash: sha(bytes) });
    }
    const lock = `example==1.0 --hash=sha256:${archives.get("example").hash}`;
    const plan = dependencyPlan({ files: [{ path: "requirements.lock", data: Buffer.from(lock).toString("base64") }] });
    const gateway = createPythonRegistry(async (url, kind) => {
      if (kind === "sdist") return [...archives.values()].find(file => file.url === url).bytes;
      const name = kind === "metadata" ? "example" : new URL(url).pathname.split("/").filter(Boolean).at(-1);
      const file = archives.get(name); assert.ok(file, name);
      return Buffer.from(JSON.stringify(kind === "metadata"
        ? { urls: [{ filename: file.filename, url: file.url, packagetype: "sdist", digests: { sha256: file.hash } }] }
        : { meta: { "api-version": "1.0" }, files: [{ filename: file.filename, url: file.url, hashes: { sha256: file.hash } }] }));
    }, plan.python);
    const selected = await resolveDependencyLock({ id: randomUUID(), imageId, manifest: lock, ecosystem: "python-locked", fetchRegistry: gateway, signal: AbortSignal.timeout(35000) });
    assert.match(selected, /example==1\.0 --hash=sha256:/); assert.doesNotMatch(selected, /helper|leaf/);
    assert.equal(gateway.archives.size, 4);
    for (const name of ["build-helper", "dynamic-helper", "nested-leaf"]) assert.equal(gateway.archives.get(`${name}-1.0.tar.gz`).build, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
