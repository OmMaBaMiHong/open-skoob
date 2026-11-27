import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it } from "vitest";
import { GeneralRunnerClient, type RunnerJob } from "./runner-client.js";
import { agentExecutionImageId } from "../test-helpers/agent-execution-image.js";

let child: ChildProcess; let root: string; let client: GeneralRunnerClient; let baseUrl: string;
const token = randomUUID() + randomUUID();
const actor = { ownerId: "fixture-owner-雪%", sessionId: randomUUID() };
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "skoob-studio-runner-"));
  const imageId = await agentExecutionImageId();
  const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "TMPDIR"].flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []));
  child = spawn(process.execPath, ["services/agent-runner/server.mjs"], { cwd: resolve(process.cwd(), "../.."), env: { ...env,
    SKOOB_AGENT_RUNNER_ROOT: root, SKOOB_AGENT_RUNNER_IMAGE: imageId, SKOOB_AGENT_RUNNER_TOKEN: token, SKOOB_AGENT_RUNNER_PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  baseUrl = await new Promise<string>((resolve, reject) => {
    let stdout = ""; let stderr = "";
    const timeout = setTimeout(() => { child.kill(); reject(new Error("Runner startup timeout")); }, 10_000);
    child.stderr!.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
    child.stdout!.on("data", chunk => {
      stdout += String(chunk); const line = stdout.split("\n").find(line => line.includes('"listening"'));
      if (line) { clearTimeout(timeout); resolve(`http://127.0.0.1:${JSON.parse(line).port}`); }
    });
    child.once("exit", code => { clearTimeout(timeout); reject(new Error(`Runner exited ${code}: ${stderr}`)); });
  });
  client = new GeneralRunnerClient(baseUrl, token);
}, 20_000);
afterAll(async () => {
  if (child?.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; }
  if (root) await rm(root, { recursive: true, force: true });
});
async function completed(job: RunnerJob, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { const result = await client.job(actor, job.id); if (result.result) return result; await delay(100); }
  throw new Error("Real runner did not produce a result");
}

it("uses the authenticated runner for real files, exact patches, execution receipts and verified logs", async () => {
  expect((await client.health(actor)).protocol).toBe(2);
  const id = randomUUID(); expect((await client.create(actor, id)).revision).toBe(1);
  const write = { requestId: randomUUID(), expectedRevision: 1, path: "角色.py", expectedHash: null, data: Buffer.from("print('雨桥')").toString("base64") };
  expect((await client.write(actor, id, write)).revision).toBe(2);
  expect((await client.write(actor, id, { data: write.data, path: write.path, requestId: write.requestId, expectedHash: null, expectedRevision: 1 })).revision).toBe(2);
  const read = await client.read(actor, id, "角色.py");
  const patch = { requestId: randomUUID(), expectedRevision: 2, path: "角色.py", expectedHash: read.sha256, oldText: "雨桥", newText: "盐塔" };
  expect((await client.patch(actor, id, patch)).revision).toBe(3);
  expect(Buffer.from((await client.read(actor, id, "角色.py", 2)).data, "base64").toString()).toBe("print('雨桥')");
  expect((await client.list(actor, id, 2)).revision).toBe(2);
  const requestId = randomUUID();
  const task = { requestId, expectedRevision: 3, command: "python3 角色.py", timeoutMs: 10000 };
  const job = await client.execute(actor, id, task);
  expect((await client.findExecution(actor, id, requestId)).job?.id).toBe(job.id);
  const done = await completed(job);
  expect(done).toMatchObject({ status: "succeeded", result: { exitCode: 0, stdout: "盐塔\n", workspaceRevision: 4, logs: { complete: true, limitExceeded: false } } });
  expect((await client.logs(actor, job.id, "stdout", done.result!.logs!.stdout)).toString()).toBe("盐塔\n");
  expect((await client.execute(actor, id, task)).id).toBe(job.id);
  await expect(client.job({ ...actor, ownerId: "stranger" }, job.id)).rejects.toMatchObject({ code: "NOT_FOUND", definitive: true });
  await expect(client.workspace({ ...actor, sessionId: "other" }, id)).rejects.toMatchObject({ code: "NOT_FOUND", definitive: true });
}, 15_000);

it("downloads and verifies a complete binary log beyond the former transport limit", async () => {
  const id = randomUUID(); await client.create(actor, id);
  const job = await client.execute(actor, id, { requestId: randomUUID(), expectedRevision: 1, timeoutMs: 30000,
    command: "python3 -c \"import os; [os.write(1, bytes([255])*65536) for _ in range(768)]\"" });
  const done = await completed(job, 30000);
  expect(done).toMatchObject({ status: "succeeded", result: { truncated: true, logs: { complete: true, limitExceeded: false } } });
  const ref = done.result!.logs!.stdout;
  expect(ref.byteLength).toBe(48 * 1024 * 1024);
  const bytes = await client.logs(actor, job.id, "stdout", ref);
  const expected = createHash("sha256");
  for (let i = 0; i < 768; i++) expected.update(Buffer.alloc(65536, 255));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(expected.digest("hex"));
}, 45000);

it("persists cancellation by request before a delayed POST reaches the execution service", async () => {
  const id = randomUUID(); await client.create(actor, id);
  const requestId = randomUUID(); expect((await client.cancelExecution(actor, id, requestId)).cancellationRecorded).toBe(true);
  const result = await client.execute(actor, id, { requestId, expectedRevision: 1, command: "echo forbidden > late.txt" });
  expect(result.status).toBe("cancelled"); expect((await client.list(actor, id)).files).toHaveLength(0);
});

it("reads a registered live HTTP service through the authenticated transport and stops access on cancel", async () => {
  expect((await client.health(actor)).servicePreview).toBe(1);
  const id = randomUUID(); await client.create(actor, id);
  await client.write(actor, id, { requestId: randomUUID(), expectedRevision: 1, path: "server.cjs", expectedHash: null,
    data: Buffer.from("require('node:http').createServer((req,res)=>{res.setHeader('content-type','text/plain');res.end('盐塔 '+req.url)}).listen(8765,'127.0.0.1')").toString("base64") });
  const job = await client.execute(actor, id, { requestId: randomUUID(), expectedRevision: 2, command: "node server.cjs", timeoutMs: 20000, previewPort: 8765 });
  expect(job.previewPort).toBe(8765);
  try {
    const deadline = Date.now() + 10000; let result;
    while (Date.now() < deadline) {
      try { result = await client.preview(actor, job.id, { method: "GET", path: "/characters?q=1" }); break; }
      catch (error) { if ((error as { code?: string }).code !== "RUNNER_UNAVAILABLE") throw error; await delay(100); }
    }
    expect(result?.status).toBe(200); expect(result?.bytes.toString()).toBe("盐塔 /characters?q=1");
    expect(result?.headers["content-type"]).toBe("text/plain");
    await expect(client.preview({ ...actor, ownerId: "stranger" }, job.id, { method: "GET", path: "/" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally { await client.cancelExecution(actor, id, job.requestId); await completed(job); }
  await expect(client.preview(actor, job.id, { method: "GET", path: "/" })).rejects.toMatchObject({ code: "NOT_FOUND" });
}, 20000);

it("keeps the draft unchanged after a version conflict and aborts before dispatch", async () => {
  const id = randomUUID(); await client.create(actor, id);
  await client.write(actor, id, { requestId: randomUUID(), expectedRevision: 1, path: "one.txt", expectedHash: null, data: Buffer.from("one").toString("base64") });
  await expect(client.write(actor, id, { requestId: randomUUID(), expectedRevision: 1, path: "one.txt", expectedHash: null, data: "" })).rejects.toMatchObject({ code: "FILE_CHANGED", definitive: true });
  const controller = new AbortController(); controller.abort();
  await expect(client.execute(actor, id, { requestId: randomUUID(), expectedRevision: 2, command: "echo no" }, controller.signal)).rejects.toBeDefined();
  expect((await client.workspace(actor, id)).activeJobId).toBeNull();
});

it("rejects malformed terminal receipts, corrupt file bytes and redirects without disclosing the service token", async () => {
  let payload: unknown = {}; let status = 200; let attempts = 0;
  const fixture: Server = createServer((_req, res) => { attempts++; res.writeHead(status, { "Content-Type": "application/json", ...(status === 302 ? { Location: "http://127.0.0.1:1/private" } : {}) }); res.end(JSON.stringify(payload)); });
  fixture.listen(0, "127.0.0.1"); await once(fixture, "listening");
  const untrusted = new GeneralRunnerClient(`http://127.0.0.1:${(fixture.address() as { port: number }).port}`, token);
  try {
    payload = { status: "ready", imageId: "sha256:" + "a".repeat(64), protocol: 1 };
    await expect(untrusted.health(actor)).rejects.toMatchObject({ code: "RUNNER_INVALID_RESPONSE" });
    payload = { id: "job", workspaceId: "workspace", requestId: "request", status: "succeeded", baseRevision: 1, cancelRequested: false };
    await expect(untrusted.job(actor, "job")).rejects.toMatchObject({ code: "RUNNER_INVALID_RESPONSE", definitive: false });
    payload = { path: "one.txt", sha256: "0".repeat(64), byteLength: 3, executable: false, data: Buffer.from("one").toString("base64") };
    await expect(untrusted.read(actor, "workspace", "one.txt")).rejects.toMatchObject({ code: "RUNNER_INVALID_RESPONSE" });
    const emptyLog = { sha256: createHash("sha256").update("").digest("hex"), byteLength: 0 };
    payload = { id: "job", workspaceId: "workspace", requestId: "request", status: "succeeded", baseRevision: 1, cancelRequested: false,
      result: { status: "succeeded", exitCode: 0, stdout: "", stderr: "", truncated: false, files: [], workspaceRevision: 2,
        logs: { stdout: emptyLog, stderr: emptyLog, retentionBytes: 32 * 1024 * 1024 } } };
    expect((await untrusted.job(actor, "job")).result?.logs).toMatchObject({ complete: false, limitExceeded: false });
    status = 409; payload = { error: { code: "FILE_CHANGED", message: token } };
    const error = await untrusted.workspace(actor, "workspace").catch(error => error);
    expect(error.message).not.toContain(token); expect(error.definitive).toBe(true);
    status = 200;
    for (const invalid of [
      { status: 200, headers: { "set-cookie": "must-not-pass" }, body: "" },
      { status: 200, headers: {}, body: "corrupt-base64" },
      { status: 101, headers: {}, body: "" },
    ]) {
      payload = invalid;
      await expect(untrusted.preview(actor, "job", { method: "GET", path: "/" })).rejects.toMatchObject({ code: "RUNNER_INVALID_RESPONSE" });
    }
    const before = attempts; status = 302;
    await expect(untrusted.workspace(actor, "workspace")).rejects.toMatchObject({ code: "RUNNER_UNAVAILABLE", definitive: false });
    expect(attempts).toBe(before + 1);
  } finally { fixture.close(); fixture.closeAllConnections(); await once(fixture, "close"); }
});
