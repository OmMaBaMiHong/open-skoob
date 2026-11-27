import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { DockerExecutor } from "./docker-executor.mjs";

const exec = promisify(execFile); const jobs = []; let executor; let imageId;
before(async () => { imageId = (await exec("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim(); executor = new DockerExecutor(imageId); });
after(async () => { for (const id of jobs) { const job = await executor.lookup(id); if (job?.State.Running) await executor.stop(id); await executor.remove(id); } });
async function run(command) {
  const id = randomUUID(); jobs.push(id);
  await executor.create({ id, snapshot: { version: 1, files: [], byteLength: 0 }, command, timeoutMs: 10000 });
  await executor.start(id);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { const result = await executor.status(id); if (result.state === "exited") return { id, result }; await setTimeout(100); }
  throw new Error("Quota test did not finish");
}
test("the kernel bounds many-file storage while code runs and completed output survives a new controller", async () => {
  const { id, result } = await run(`python3 - <<'PY'
import os, errno, pathlib
fs=os.statvfs('/workspace')
assert fs.f_blocks*fs.f_frsize == 64*1024*1024
assert fs.f_files <= 2048
written=0
try:
 for i in range(200):
  with open(f'piece-{i}', 'wb') as f:
   f.write(bytes(1024*1024))
   written += 1024*1024
 raise AssertionError('disk limit missing')
except OSError as error:
 assert error.errno == errno.ENOSPC, error
assert written <= 64*1024*1024
for p in pathlib.Path('.').glob('piece-*'): p.unlink()
pathlib.Path('quota.txt').write_text('ENOSPC enforced')
print('DISK_QUOTA_OK')
PY`);
  assert.equal(result.exitCode, 0); assert.match((await executor.logs(id)).stdout, /DISK_QUOTA_OK/);
  const snapshot = await new DockerExecutor(imageId).snapshot(id);
  assert.equal(Buffer.from(snapshot.files[0].data, "base64").toString(), "ENOSPC enforced");
  assert.equal((await executor.inspect(id)).Mounts.some(mount => mount.Type === "bind"), false);
});
test("the kernel bounds zero-byte files by inode count", async () => {
  const { id, result } = await run(`python3 - <<'PY'
import errno, pathlib
try:
 for i in range(5000): pathlib.Path(f'empty-{i}').touch()
 raise AssertionError('inode limit missing')
except OSError as error:
 assert error.errno == errno.ENOSPC, error
for p in pathlib.Path('.').glob('empty-*'): p.unlink()
print('INODE_QUOTA_OK')
PY`);
  assert.equal(result.exitCode, 0); assert.match((await executor.logs(id)).stdout, /INODE_QUOTA_OK/);
});
test("a lost volume holder cannot be reported as a successfully exported empty workspace", async () => {
  const { id, result } = await run("echo saved > output.txt"); assert.equal(result.exitCode, 0);
  const container = await executor.inspect(id);
  await exec("docker", ["kill", container.Config.Labels["skoob.workspace-holder"]]);
  await assert.rejects(executor.snapshot(id), { code: "WORKSPACE_LOST" });
});
