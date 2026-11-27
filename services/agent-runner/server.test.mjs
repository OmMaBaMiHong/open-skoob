import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

let root; let imageId; let child; let base;
const token = randomUUID() + randomUUID();
const scope = { ownerId: "fixture-owner", sessionId: "fixture-session" };
const headers = actor => ({ Authorization: `Bearer ${token}`, "X-Runner-Owner": actor.ownerId, "X-Runner-Session": actor.sessionId, "Content-Type": "application/json" });
before(async () => {
  root = await mkdtemp(join(tmpdir(), "skoob-runner-api-"));
  imageId = (await promisify(execFile)("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim();
  await start();
});
async function start() {
  child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: process.cwd(), env: { ...process.env,
    SKOOB_AGENT_RUNNER_ROOT: root, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  base = await new Promise((resolve, reject) => {
    let output = ""; let stderr = "";
    child.stderr.on("data", data => { stderr += data.toString(); });
    child.stdout.on("data", data => {
      output += data.toString();
      const line = output.split("\n").find(line => line.includes('"listening"'));
      if (line) resolve(`http://127.0.0.1:${JSON.parse(line).port}`);
    });
    child.once("exit", code => reject(new Error(`Runner exited ${code}: ${stderr}`)));
  });
}
async function stop(signal = "SIGTERM") {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(resolve => child.once("exit", resolve)); child.kill(signal); await exited;
}
after(async () => { await stop(); if (root) await rm(root, { recursive: true, force: true }); });
async function request(method, path, input, actor = scope) {
  const response = await fetch(`${base}${path}`, { method, headers: headers(actor), ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
  return { status: response.status, body: await response.json() };
}
async function workspace() {
  const id = randomUUID(); const created = await request("POST", "/v1/workspaces", { workspaceId: id }); assert.equal(created.status, 201); return id;
}
async function write(id, path, text, rev, expectedHash = null, requestId = randomUUID()) {
  return request("PUT", `/v1/workspaces/${id}/file`, { requestId, expectedRevision: rev, path, data: Buffer.from(text).toString("base64"), expectedHash });
}
async function waitFor(id, predicate = job => ["succeeded", "failed", "cancelled", "timed_out"].includes(job.status)) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) { const response = await request("GET", `/v1/jobs/${id}`); assert.equal(response.status, 200); if (predicate(response.body)) return response.body; await setTimeout(100); }
  throw new Error("Runner did not reach expected state");
}

test("authenticates control requests and isolates owners and sessions", async () => {
  assert.equal((await fetch(`${base}/health`)).status, 401);
  assert.equal((await fetch(`${base}/health`, { headers: { Authorization: `Bearer ${token}`, Origin: "https://untrusted.invalid" } })).status, 403);
  const id = await workspace();
  assert.equal((await request("GET", `/v1/workspaces/${id}`, undefined, { ...scope, ownerId: "stranger" })).status, 404);
  assert.equal((await request("GET", `/v1/workspaces/${id}`, undefined, { ...scope, sessionId: "other-session" })).status, 404);
  assert.equal((await request("POST", "/v1/workspaces", { workspaceId: id, mount: "/etc" })).status, 400);
  const again = await request("POST", "/v1/workspaces", { workspaceId: id }); assert.equal(again.body.revision, 1);
});
test("deduplicates writes, rejects conflicting versions and restores an old snapshot as a new version", async () => {
  const id = await workspace(); const requestId = randomUUID();
  assert.equal((await write(id, "小说.txt", "雨桥🌙", 1, null, requestId)).body.revision, 2);
  assert.equal((await write(id, "小说.txt", "雨桥🌙", 1, null, requestId)).body.revision, 2);
  assert.equal((await write(id, "小说.txt", "changed", 1, null, requestId)).body.error.code, "IDEMPOTENCY_CONFLICT");
  const original = (await request("GET", `/v1/workspaces/${id}/snapshot?revision=2`)).body;
  const hash = original.files[0].sha256;
  const changes = await Promise.all([write(id, "小说.txt", "盐塔", 2, hash), write(id, "小说.txt", "归舟", 2, hash)]);
  assert.equal(changes.filter(result => result.status === 200).length, 1);
  assert.equal(changes.filter(result => result.status === 409).length, 1);
  const restored = await request("POST", `/v1/workspaces/${id}/restore`, { requestId: randomUUID(), expectedRevision: 3, snapshot: original });
  assert.equal(restored.body.revision, 4);
  const file = (await request("GET", `/v1/workspaces/${id}/file?path=${encodeURIComponent("小说.txt")}`)).body;
  assert.equal(Buffer.from(file.data, "base64").toString(), "雨桥🌙");
});
test("executes once across API process death, restores the same result and archives full logs", async () => {
  const id = await workspace();
  await write(id, "count.py", "from pathlib import Path\nimport time\np=Path('counter.txt')\np.write_text(str(int(p.read_text())+1) if p.exists() else '1')\nprint('STARTED',flush=True)\ntime.sleep(2)\nprint('x'*70000)", 1);
  const input = { requestId: randomUUID(), expectedRevision: 2, command: "python3 count.py", timeoutMs: 10000 };
  const submitted = await request("POST", `/v1/workspaces/${id}/execute`, input); assert.equal(submitted.status, 202);
  const jobId = submitted.body.id;
  assert.equal((await request("POST", `/v1/workspaces/${id}/execute`, input)).body.id, jobId);
  assert.equal((await write(id, "other.txt", "must wait", 2)).body.error.code, "WORKSPACE_BUSY");
  await waitFor(jobId, job => job.status === "running");
  await stop("SIGKILL"); await start();
  const completed = await waitFor(jobId); assert.equal(completed.status, "succeeded"); assert.equal(completed.result.truncated, true);
  assert.equal(completed.result.logs.complete, true); assert.equal(completed.result.logs.limitExceeded, false);
  assert.equal(completed.result.workspaceRevision, 3);
  const count = (await request("GET", `/v1/workspaces/${id}/file?path=counter.txt`)).body;
  assert.equal(Buffer.from(count.data, "base64").toString(), "1");
  const logs = await fetch(`${base}/v1/jobs/${jobId}/logs?stream=stdout`, { headers: headers(scope) });
  assert.ok((await logs.text()).length > 70000);
  assert.equal((await request("POST", `/v1/workspaces/${id}/execute`, input)).body.id, jobId);
  assert.equal((await request("GET", `/v1/jobs/${jobId}`, undefined, { ...scope, ownerId: "stranger" })).status, 404);
});
test("cancels a running job and keeps its valid output in the next workspace revision", async () => {
  const id = await workspace();
  const input = { requestId: randomUUID(), expectedRevision: 1, command: "echo saved > result.txt; sleep 1000", timeoutMs: 10000 };
  const job = (await request("POST", `/v1/workspaces/${id}/execute`, input)).body;
  await waitFor(job.id, item => item.status === "running");
  const before = Date.now(); const cancelled = await request("POST", `/v1/jobs/${job.id}/cancel`, {});
  assert.equal(cancelled.status, 202); assert.equal(cancelled.body.cancelRequested, true);
  assert.equal((await waitFor(job.id)).status, "cancelled"); assert.ok(Date.now() - before < 5000);
  assert.equal(Buffer.from((await request("GET", `/v1/workspaces/${id}/file?path=result.txt`)).body.data, "base64").toString(), "saved\n");
});
test("rejects exported symlinks and retains the last valid workspace version", async () => {
  const id = await workspace();
  const job = (await request("POST", `/v1/workspaces/${id}/execute`, { requestId: randomUUID(), expectedRevision: 1, command: "ln -s /etc/passwd escape" })).body;
  const result = await waitFor(job.id); assert.equal(result.status, "failed");
  assert.equal(result.result.error.code, "UNSAFE_FILE"); assert.equal(result.result.workspaceRevision, 1);
  assert.equal((await request("GET", `/v1/workspaces/${id}/files`)).body.files.length, 0);
});
test("records cancellation before dispatch and fences a delayed execution POST", async () => {
  const id = await workspace(); const requestId = randomUUID();
  const cancelled = await request("POST", `/v1/workspaces/${id}/cancel-execution`, { requestId });
  assert.equal(cancelled.body.cancellationRecorded, true); assert.equal(cancelled.body.job, null);
  const submitted = await request("POST", `/v1/workspaces/${id}/execute`, { requestId, expectedRevision: 1, command: "echo must-not-run > late.txt" });
  assert.equal(submitted.body.status, "cancelled");
  const queried = await request("GET", `/v1/workspaces/${id}/execution?requestId=${requestId}`);
  assert.equal(queried.body.job.id, submitted.body.id);
  assert.equal((await request("GET", `/v1/workspaces/${id}/files`)).body.files.length, 0);
});
