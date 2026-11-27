import { before, test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { Resolver } from "node:dns/promises";
import { RunnerControl } from "./control.mjs";
import { docker } from "./docker-cli.mjs";

let imageId;
before(async () => { imageId = JSON.parse((await docker(["image", "inspect", "skoob-agent-execution:2026-09-11"])).stdout)[0].Id; });
const scope = { ownerId: "lifecycle-owner", sessionId: "lifecycle-session" };
async function fixture(pkg, files, action, withLock = true) {
  const root = await mkdtemp(join(tmpdir(), "skoob-lifecycle-")); let control = await RunnerControl.open({ root, imageId });
  const id = randomUUID(); control.create(scope, id); let revision = 1;
  try {
    const all = { "package.json": JSON.stringify({ name: "lifecycle-project", version: "1.0.0", ...pkg }), ...files };
    if (withLock && !pkg.dependencies) all["package-lock.json"] = JSON.stringify({ name: "lifecycle-project", version: "1.0.0", lockfileVersion: 3, packages: { "": JSON.parse(all["package.json"]) } });
    for (const [path, text] of Object.entries(all)) revision = (await control.mutate(scope, id, "write", { path, requestId: randomUUID(), expectedRevision: revision, expectedHash: null, data: Buffer.from(text).toString("base64") })).revision;
    await action({ get control() { return control; }, id, revision, reopen: async () => { await control.close(); control = await RunnerControl.open({ root, imageId }); } });
  } finally {
    for (const job of control.store.pending()) if (!job.result) control.cancel(scope, job.id);
    await control.tick(); await control.close(); await rm(root, { recursive: true, force: true });
  }
}
async function completed(control, id) {
  const deadline = Date.now() + 165000;
  while (Date.now() < deadline) { await control.tick(); const job = control.job(scope, id); if (job.result) return job; await setTimeout(100); }
  throw new Error("Lifecycle execution did not finish");
}
const read = (f, path) => Buffer.from(f.control.read(scope, f.id, path).data, "base64").toString();
test("root install steps run in order in the isolated container and make their files available to the command", { timeout: 45000 }, () => fixture({
  scripts: { preinstall: "node stage.cjs preinstall", install: "node stage.cjs install", postinstall: "node stage.cjs postinstall", prepare: "node stage.cjs prepare" },
}, { "stage.cjs": "const fs=require('fs');if(process.getuid()!==1000||fs.existsSync('/var/run/docker.sock'))process.exit(9);fs.appendFileSync('stages.txt',process.argv[2]+'\\n');console.log('STAGE_'+process.argv[2]);" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 15000,
    command: "node -e \"const fs=require('fs');if(fs.readFileSync('stages.txt','utf8')!=='preinstall\\ninstall\\npostinstall\\nprepare\\n')process.exit(7);console.log('READY')\"" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result));
  assert.match(done.result.stdout, /STAGE_preinstall[\s\S]*STAGE_install[\s\S]*STAGE_postinstall[\s\S]*STAGE_prepare[\s\S]*READY/);
  assert.equal(read(f, "stages.txt"), "preinstall\ninstall\npostinstall\nprepare\n"); assert.equal(done.result.logs.complete, true);
}));
test("an install failure keeps its actual exit and output and never starts the requested command", { timeout: 45000 }, () => fixture({
  scripts: { install: "node -e \"console.error('INSTALL_FAILED');process.exit(37)\"" },
}, {}, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 15000, command: "echo forbidden > must-not-run.txt" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "failed"); assert.equal(done.result.exitCode, 37); assert.match(done.result.stderr, /INSTALL_FAILED/);
  assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "must-not-run.txt"), false);
}));
test("the fixed compiler builds and runs a native program from source during install", { timeout: 45000 }, () => fixture({
  scripts: { install: "make counter" },
}, { "counter.cpp": '#include <iostream>\nint main() { std::cout << "COMPILED_SOURCE_OK\\n"; }\n',
  "Makefile": "counter: counter.cpp\n\tc++ -O2 counter.cpp -o counter\n" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 15000, command: "./counter" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /c\+\+ -O2[\s\S]*COMPILED_SOURCE_OK/);
  const binary = Buffer.from(f.control.read(scope, f.id, "counter").data, "base64"); assert.equal(binary.subarray(1, 4).toString(), "ELF");
}));
test("project ignore-scripts remains effective", { timeout: 45000 }, () => fixture({ scripts: { install: "exit 39" } }, { ".npmrc": "ignore-scripts=true\n" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 15000, command: "echo POLICY_OK" });
  const done = await completed(f.control, job.id); assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /POLICY_OK/);
}));
test("a real dependency install script compiles its addon using local headers and remains usable offline after restart", { timeout: 180000 }, () => fixture({
  dependencies: { bufferutil: "4.0.9" },
}, { ".npmrc": "build-from-source=true\n" }, async f => {
  const receipt = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 45000,
    command: "node -e \"const fs=require('fs');const b=require('./node_modules/bufferutil/build/Release/bufferutil.node');const v=Buffer.from([1,2,3,4]);b.unmask(v,Buffer.from([1,1,1,1]));if(v.toString('hex')!=='00030205')process.exit(7);fs.writeFileSync('compiled.json',JSON.stringify({native:true}));console.log('NATIVE_ADDON_OK')\"" });
  const done = await completed(f.control, receipt.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /CC\(target\)[\s\S]*NATIVE_ADDON_OK/);
  assert.deepEqual(JSON.parse(read(f, "compiled.json")), { native: true });
  await f.reopen();
  const dns = mock.method(Resolver.prototype, "resolve4", async () => { throw new Error("Rebuild must reuse verified packages without network"); });
  try {
    const next = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: done.result.workspaceRevision, timeoutMs: 45000,
      command: "node -e \"require('./node_modules/bufferutil/build/Release/bufferutil.node');console.log('OFFLINE_REBUILD_OK')\"" });
    const rebuilt = await completed(f.control, next.id);
    assert.equal(rebuilt.status, "succeeded", JSON.stringify(rebuilt.result)); assert.match(rebuilt.result.stdout, /CC\(target\)[\s\S]*OFFLINE_REBUILD_OK/);
    assert.equal(dns.mock.callCount(), 0);
  } finally { dns.mock.restore(); }
}));
test("an explicit package script denial is preserved instead of being overridden by the default policy", { timeout: 180000 }, () => fixture({
  dependencies: { bufferutil: "4.0.9" }, allowScripts: { "bufferutil@4.0.9": false },
}, { ".npmrc": "build-from-source=true\n" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 30000,
    command: "node -e \"if(require('fs').existsSync('node_modules/bufferutil/build/Release/bufferutil.node'))process.exit(7);console.log('DENIAL_PRESERVED')\"" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /DENIAL_PRESERVED/);
  assert.doesNotMatch(done.result.stdout, /CC\(target\)/);
}));
test("stopping during install kills the script and never proceeds to the command", { timeout: 45000 }, () => fixture({
  scripts: { install: "node wait.cjs" },
}, { "wait.cjs": "require('fs').writeFileSync('install-started.txt','1');setInterval(()=>{},1000);" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 20000, command: "echo forbidden > must-not-run.txt" });
  await f.control.tick();
  const name = f.control.executor.name(f.control.executionId(job)); let started = false; const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try { await docker(["exec", name, "test", "-f", "/workspace/install-started.txt"]); started = true; break; } catch { await setTimeout(100); }
  }
  assert.equal(started, true, "Expected a running install script before cancellation");
  const at = Date.now(); f.control.cancel(scope, job.id); const done = await completed(f.control, job.id);
  assert.equal(done.status, "cancelled"); assert.ok(Date.now() - at < 5000); assert.equal(read(f, "install-started.txt"), "1");
  assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "must-not-run.txt"), false);
}));
test("controller restart observes the same install process without executing its side effect twice", { timeout: 45000 }, () => fixture({
  scripts: { install: "node once.cjs" },
}, { "once.cjs": "const fs=require('fs');fs.appendFileSync('install-count.txt','1');setTimeout(()=>{},4000);" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 20000, command: "cat install-count.txt" });
  await f.control.tick();
  const executionId = f.control.executionId(job); const before = await f.control.executor.inspect(executionId);
  await f.reopen(); assert.equal((await f.control.executor.inspect(executionId)).Id, before.Id);
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.equal(read(f, "install-count.txt"), "1");
}));
test("the execution deadline also stops a hanging install script", { timeout: 45000 }, () => fixture({
  scripts: { install: "node wait.cjs" },
}, { "wait.cjs": "console.log('INSTALL_WAIT');setInterval(()=>{},1000);" }, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 3000, command: "echo forbidden > must-not-run.txt" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "timed_out", JSON.stringify(done.result)); assert.match(done.result.stdout, /INSTALL_WAIT/);
  assert.equal(f.control.list(scope, f.id).files.some(file => file.path === "must-not-run.txt"), false);
}));
test("a package.json-only project without third-party dependencies still generates its lock and runs install", { timeout: 45000 }, () => fixture({
  scripts: { install: "node -e \"require('fs').writeFileSync('ready.txt','ROOT_INSTALL_OK')\"" },
}, {}, async f => {
  const job = f.control.execute(scope, f.id, { requestId: randomUUID(), expectedRevision: f.revision, timeoutMs: 15000, command: "cat ready.txt" });
  const done = await completed(f.control, job.id);
  assert.equal(done.status, "succeeded", JSON.stringify(done.result)); assert.match(done.result.stdout, /ROOT_INSTALL_OK/);
  assert.equal(JSON.parse(read(f, "package-lock.json")).lockfileVersion, 3);
}, false));
