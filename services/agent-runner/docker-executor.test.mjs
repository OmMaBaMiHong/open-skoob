import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { DockerExecutor } from "./docker-executor.mjs";
import { writeWorkspaceFile, snapshotWorkspace } from "./workspace.mjs";

const exec = promisify(execFile);
let root; let imageId; let executor;
const jobs = [];
before(async () => {
  // An unavailable Docker/image is a failing prerequisite, never a skipped pass.
  imageId = (await exec("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim();
  executor = new DockerExecutor(imageId);
  root = await mkdtemp(join(tmpdir(), "skoob-runner-live-"));
});
after(async () => {
  for (const id of jobs) { if ((await executor.lookup(id))?.State.Running) await executor.stop(id); await executor.remove(id); }
  if (root) await rm(root, { recursive: true, force: true });
});
async function create(command, files = {}, timeoutMs = 10_000) {
  const id = randomUUID(); const workspace = join(root, id); await mkdir(workspace); await chmod(workspace, 0o777);
  for (const [path, text] of Object.entries(files)) await writeWorkspaceFile(workspace, path, Buffer.from(text), null);
  jobs.push(id); await executor.create({ id, snapshot: await snapshotWorkspace(workspace), command, timeoutMs });
  return { id, workspace };
}
async function finish(id, instance = executor) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { const state = await instance.status(id); if (state.state === "exited") return state; await setTimeout(100); }
  throw new Error("Execution did not stop in time");
}
test("runs Python, Node and TypeScript with actual workspace output and enforced container settings", async () => {
  const job = await create("python3 count.py && node check.cjs && tsx summary.ts", {
    "novel.txt": "沈星去雨桥，沈星见蓝鹊。",
    "count.py": "import json\nfrom pathlib import Path\nPath('counts.json').write_text(json.dumps({'沈星': Path('novel.txt').read_text().count('沈星')}, ensure_ascii=False))\nprint('PYTHON_OK')",
    "check.cjs": "const fs=require('node:fs'); const counts=JSON.parse(fs.readFileSync('counts.json')); if(counts['沈星']!==2) process.exit(3); console.log('NODE_OK');",
    "summary.ts": "enum Mode { Novel = 'novel' }; const mode:Mode=Mode.Novel; console.log('TYPESCRIPT_OK', mode);",
  });
  const config = await executor.inspect(job.id); executor.verifyPolicy(config);
  await executor.start(job.id);
  assert.equal((await finish(job.id)).exitCode, 0);
  const logs = await executor.logs(job.id);
  assert.match(logs.stdout, /PYTHON_OK/); assert.match(logs.stdout, /NODE_OK/); assert.match(logs.stdout, /TYPESCRIPT_OK/);
  const snapshot = await executor.snapshot(job.id);
  assert.deepEqual(JSON.parse(Buffer.from(snapshot.files.find(file => file.path === "counts.json").data, "base64").toString()), { 沈星: 2 });
  assert.equal(snapshot.files.length, 5);
  await assert.rejects(executor.start(job.id), { code: "EXECUTION_ALREADY_STARTED" });
});
test("has no host files, control socket, credentials, network or writable root; cgroup limits are active", async () => {
  const job = await create("python3 boundaries.py", { "boundaries.py": `import os, socket, pathlib
assert os.getuid() == 1000
assert not pathlib.Path('/var/run/docker.sock').exists()
assert not pathlib.Path(${JSON.stringify(process.cwd())}).exists()
assert not os.environ.get('SKOOB_DATABASE_URL')
assert pathlib.Path('/sys/fs/cgroup/memory.max').read_text().strip() == '536870912'
assert pathlib.Path('/sys/fs/cgroup/pids.max').read_text().strip() == '128'
assert pathlib.Path('/sys/fs/cgroup/cpu.max').read_text().split() == ['100000', '100000']
assert os.statvfs('/dev/shm').f_blocks * os.statvfs('/dev/shm').f_frsize == 16*1024*1024
assert os.statvfs('/tmp').f_files <= 2048
try:
 pathlib.Path('/usr/runner-should-not-write').write_text('bad')
 raise AssertionError('root is writable')
except OSError: pass
for file in ['/etc/hosts', '/etc/hostname', '/etc/resolv.conf']:
 try:
  open(file, 'a').close()
  raise AssertionError(file+' is writable')
 except OSError: pass
s=socket.socket(); s.settimeout(1)
try:
 s.connect(('1.1.1.1',443)); raise AssertionError('network available')
except OSError: pass
print('BOUNDARIES_OK')
` });
  await executor.start(job.id); assert.equal((await finish(job.id)).exitCode, 0);
  assert.match((await executor.logs(job.id)).stdout, /BOUNDARIES_OK/);
});
test("retains a real failing exit and stderr instead of claiming code execution success", async () => {
  const job = await create("echo intentional-failure >&2; exit 7"); await executor.start(job.id);
  assert.equal((await finish(job.id)).exitCode, 7);
  assert.match((await executor.logs(job.id)).stderr, /intentional-failure/);
});
test("preserves raw log bytes even when output is not UTF-8 text", async () => {
  const job = await create("python3 -c 'import os; os.write(1, bytes([255, 0, 98]))'");
  await executor.start(job.id); assert.equal((await finish(job.id)).exitCode, 0);
  assert.deepEqual((await executor.logs(job.id)).stdoutBytes, Buffer.from([255, 0, 98]));
});
test("enforces timeout inside the container even when a fresh controller observes the job", async () => {
  const job = await create("python3 -c 'while True: pass'", {}, 600); await executor.start(job.id);
  const fresh = new DockerExecutor(imageId);
  const result = await finish(job.id, fresh);
  assert.equal(result.timedOut, true); assert.equal(result.running, false);
});
test("kills the whole container and its child process promptly when stopped", async () => {
  const job = await create("sleep 1000 & wait"); await executor.start(job.id);
  const before = Date.now(); const result = await executor.stop(job.id);
  assert.equal(result.running, false); assert.ok(Date.now() - before < 5000);
});
test("the kernel enforces the memory limit and the runner reports OOM as a failure", async () => {
  const job = await create("exec python3 -c 'data=bytearray(700*1024*1024); print(len(data))'");
  await executor.start(job.id);
  const result = await finish(job.id);
  assert.notEqual(result.exitCode, 0); assert.equal(result.oomKilled, true); assert.equal(result.timedOut, false);
});
test("rejects mutable image tags and invalid executor input before dispatch", async () => {
  assert.throws(() => new DockerExecutor("node:latest"), { code: "UNPINNED_IMAGE" });
  await assert.rejects(executor.create({ id: "bad", snapshot: { version: 1, files: [], byteLength: 0 }, command: "echo ok", timeoutMs: 600001 }), { code: "INVALID_TIMEOUT" });
});
