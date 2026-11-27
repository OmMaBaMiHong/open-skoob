import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { RunnerControl } from "./control.mjs";
import { LOG_LIMIT_BYTES } from "./capture-protocol.mjs";

const scope = { ownerId: "log-fixture", sessionId: "log-session" }; let imageId;
before(async () => { imageId = (await promisify(execFile)("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim(); });
async function fixture(command, inspect) {
  const root = await mkdtemp(join(tmpdir(), "skoob-log-capture-")); const control = await RunnerControl.open({ root, imageId });
  const workspaceId = randomUUID(); control.create(scope, workspaceId);
  const job = control.execute(scope, workspaceId, { requestId: randomUUID(), expectedRevision: 1, command, timeoutMs: 30000 });
  try {
    const deadline = Date.now() + 45000; let current = job;
    while (!current.result && Date.now() < deadline) { await control.tick(); current = control.job(scope, job.id); if (!current.result) await setTimeout(100); }
    assert.ok(current.result, "Log capture must reach a verified terminal result");
    await inspect(control, current, workspaceId);
  } finally {
    if (!control.job(scope, job.id).result) { control.cancel(scope, job.id); await control.tick(); }
    await control.close();
    const id = control.executionId(job);
    if ((await control.executor.lookup(id))?.State.Running) await control.executor.stop(id);
    await control.executor.remove(id); await rm(root, { recursive: true, force: true });
  }
}
test("archives beginning, end and raw binary bytes beyond the old Docker retention window", { timeout: 60000 }, () => fixture(`python3 - <<'PY'
import os
os.write(1, b'BEGIN\\x00\\xff')
for _ in range(768): os.write(1, b'x'*65536)
os.write(1, b'END\\x00\\xfe')
os.write(2, b'error\\xff')
PY`, async (control, job) => {
  assert.equal(job.status, "succeeded"); assert.equal(job.result.truncated, true);
  assert.equal(job.result.logs.complete, true); assert.equal(job.result.logs.limitExceeded, false);
  const stdout = await control.logs(scope, job.id, "stdout"); const stderr = await control.logs(scope, job.id, "stderr");
  const prefix = Buffer.from([66, 69, 71, 73, 78, 0, 255]); const suffix = Buffer.from([69, 78, 68, 0, 254]);
  assert.equal(stdout.length, 48 * 1024 * 1024 + prefix.length + suffix.length);
  assert.deepEqual(stdout.subarray(0, prefix.length), prefix); assert.deepEqual(stdout.subarray(-suffix.length), suffix);
  const expected = createHash("sha256").update(prefix); for (let i = 0; i < 768; i++) expected.update(Buffer.alloc(65536, "x")); expected.update(suffix);
  assert.equal(job.result.logs.stdout.sha256, expected.digest("hex")); assert.deepEqual(stderr, Buffer.from([101, 114, 114, 111, 114, 255]));
}));
test("stops output beyond the combined budget and reports the retained archive as partial", { timeout: 60000 }, () => fixture(`python3 - <<'PY'
from pathlib import Path
import os
Path('before.txt').write_text('saved before output limit')
for _ in range(1100): os.write(1, b'y'*65536)
PY`, async (control, job, workspaceId) => {
  assert.equal(job.status, "failed"); assert.equal(job.result.error.code, "LOG_LIMIT_EXCEEDED");
  assert.equal(job.result.logs.complete, false); assert.equal(job.result.logs.limitExceeded, true);
  assert.equal(job.result.logs.stdout.byteLength + job.result.logs.stderr.byteLength, LOG_LIMIT_BYTES);
  assert.equal((await control.logs(scope, job.id, "stdout")).length, LOG_LIMIT_BYTES);
  assert.equal(Buffer.from(control.read(scope, workspaceId, "before.txt").data, "base64").toString(), "saved before output limit");
}));
test("accepts exactly the combined limit across stdout and stderr without marking it partial", { timeout: 60000 }, () => fixture(`python3 - <<'PY'
import os
for _ in range(512):
 os.write(1, b'a'*65536)
 os.write(2, b'b'*65536)
PY`, async (control, job) => {
  assert.equal(job.status, "succeeded"); assert.equal(job.result.logs.complete, true);
  assert.equal(job.result.logs.limitExceeded, false);
  for (const [stream, value] of [["stdout", "a"], ["stderr", "b"]]) {
    const bytes = await control.logs(scope, job.id, stream);
    assert.equal(bytes.length, LOG_LIMIT_BYTES / 2);
    const expected = createHash("sha256"); for (let i = 0; i < 512; i++) expected.update(Buffer.alloc(65536, value));
    assert.equal(job.result.logs[stream].sha256, expected.digest("hex"));
  }
}));
test("code cannot truncate the archive or forge the host-only seal flag", { timeout: 30000 }, () => fixture(`python3 - <<'PY'
import os, errno
for path in ['/run/agent-capture/stdout.log', '/run/agent-capture/manifest.json', '/run/agent-capture/seal.request']:
 try:
  os.open(path, os.O_WRONLY|os.O_CREAT|os.O_TRUNC)
  raise AssertionError('capture is writable')
 except OSError as error: assert error.errno in [errno.EROFS, errno.EACCES], error
print('CAPTURE_PROTECTED')
PY`, async (_control, job) => {
  assert.equal(job.status, "succeeded"); assert.equal(job.result.logs.complete, true);
  assert.equal(job.result.stdout, "CAPTURE_PROTECTED\n");
}));
test("a killed forwarding process never produces a complete successful log receipt", { timeout: 30000 }, () => fixture("kill -KILL $PPID", async (_control, job) => {
  assert.equal(job.status, "failed"); assert.equal(job.result.logs.complete, false);
  assert.equal(job.result.error.code, "LOG_CAPTURE_INCOMPLETE");
}));
