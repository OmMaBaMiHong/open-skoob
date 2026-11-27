import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { digest } from "./state-store.mjs";
import { DockerExecutor } from "./docker-executor.mjs";
import { removeDependencyResolver } from "./dependency-resolver.mjs";

const exec = promisify(execFile);
test("the packaged Compose controller recovers code once, resolves locks and imports versioned checkpoints", { timeout: 330000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-runner-deployment-"));
  const project = `runner-fixture-${randomUUID()}`; const token = randomUUID() + randomUUID();
  const envFile = join(root, ".env"); const jobs = [];
  const imageId = (await exec("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim();
  const controller = (await exec("docker", ["image", "inspect", process.env.SKOOB_AGENT_RUNNER_TEST_CONTROL_IMAGE ?? "skoob-agent-runner:2026-09-11", "--format", "{{.Id}}"])).stdout.trim();
  const executor = new DockerExecutor(imageId);
  await writeFile(envFile, `SKOOB_AGENT_RUNNER_CONTROL_IMAGE=${controller}\nSKOOB_AGENT_RUNNER_IMAGE=${imageId}\nSKOOB_AGENT_RUNNER_TOKEN=${token}\nSKOOB_AGENT_RUNNER_PORT=0\n`, { mode: 0o600 });
  const composeArgs = ["compose", "--env-file", envFile, "-p", project, "-f", resolve("deploy/agent-runner/compose.yml")];
  const compose = (...args) => exec("docker", [...composeArgs, ...args], { timeout: 60000, maxBuffer: 1024 * 1024 });
  let base;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Runner-Owner": "deployment-owner", "X-Runner-Session": "deployment-session" };
  async function request(method, path, body, expectedStatus = 200) {
    const response = await fetch(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, expectedStatus, `Unexpected HTTP ${response.status}`); return response.json();
  }
  async function healthy() {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) { try { return await request("GET", "/health"); } catch { await setTimeout(100); } }
    throw new Error("Packaged runner did not become healthy");
  }
  try {
    await compose("config", "--quiet"); await compose("up", "-d", "--no-build");
    base = `http://${(await compose("port", "runner", "9087")).stdout.trim()}`;
    assert.equal((await healthy()).imageId, imageId);
    assert.equal((await healthy()).servicePreview, 1);
    const workspaceId = randomUUID(); await request("POST", "/v1/workspaces", { workspaceId }, 201);
    const job = await request("POST", `/v1/workspaces/${workspaceId}/execute`, { requestId: randomUUID(), expectedRevision: 1, timeoutMs: 20000,
      command: "python3 -c \"from pathlib import Path; import time; p=Path('count.txt'); p.write_text(str(int(p.read_text())+1) if p.exists() else '1'); print('PACKAGED_RUNNER_OK', flush=True); time.sleep(10)\"" }, 202);
    jobs.push(`${digest('/var/lib/skoob-runner')}:${job.id}`);
    let current = job; const deadline = Date.now() + 15000;
    while (current.status !== "running" && Date.now() < deadline) { await setTimeout(100); current = await request("GET", `/v1/jobs/${job.id}`); }
    assert.equal(current.status, "running");
    const before = await executor.inspect(jobs[0]);
    await compose("kill", "-s", "SIGKILL", "runner"); await compose("up", "-d", "--no-build");
    base = `http://${(await compose("port", "runner", "9087")).stdout.trim()}`;
    await healthy();
    assert.equal((await executor.inspect(jobs[0])).Id, before.Id, "Controller restart must retain the same execution container");
    const finish = Date.now() + 25000;
    while (!current.result && Date.now() < finish) { await setTimeout(100); current = await request("GET", `/v1/jobs/${job.id}`); }
    assert.equal(current.status, "succeeded"); assert.equal(current.result.exitCode, 0); assert.equal(current.result.workspaceRevision, 2);
    assert.equal(current.result.stdout, "PACKAGED_RUNNER_OK\n");
    assert.equal(current.result.logs.complete, true); assert.equal(current.result.logs.limitExceeded, false);
    const file = await request("GET", `/v1/workspaces/${workspaceId}/file?path=count.txt`);
    assert.equal(Buffer.from(file.data, "base64").toString(), "1");
    const workspace = await request("GET", `/v1/workspaces/${workspaceId}`); assert.equal(workspace.revision, 2);
    await request("PUT", `/v1/workspaces/${workspaceId}/file`, { requestId: randomUUID(), expectedRevision: 2, path: "package.json", expectedHash: null,
      data: Buffer.from(JSON.stringify({ name: "packaged-auto-lock", dependencies: { "is-number": "^7.0.0" } })).toString("base64") });
    const automatic = await request("POST", `/v1/workspaces/${workspaceId}/execute`, { requestId: randomUUID(), expectedRevision: 3, timeoutMs: 30000,
      command: "node -e \"if(!require('is-number')('42'))process.exit(7);console.log('PACKAGED_AUTO_LOCK_OK')\"" }, 202);
    jobs.push(`${digest('/var/lib/skoob-runner')}:${automatic.id}`);
    let resolved = automatic; const resolveDeadline = Date.now() + 155000;
    while (!resolved.result && Date.now() < resolveDeadline) { await setTimeout(100); resolved = await request("GET", `/v1/jobs/${automatic.id}`); }
    assert.equal(resolved.status, "succeeded", JSON.stringify(resolved.result)); assert.match(resolved.result.stdout, /\nPACKAGED_AUTO_LOCK_OK\n$/);
    assert.equal(resolved.result.logs.complete, true);
    const lock = await request("GET", `/v1/workspaces/${workspaceId}/file?path=package-lock.json`);
    assert.equal(JSON.parse(Buffer.from(lock.data, "base64")).packages["node_modules/is-number"].version, "7.0.0");
    await request("PUT", `/v1/workspaces/${workspaceId}/file`, { requestId: randomUUID(), expectedRevision: resolved.result.workspaceRevision, path: "requirements.txt", expectedHash: null,
      data: Buffer.from("six>=1.16,<2\ndocopt==0.6.2\n").toString("base64") });
    const python = await request("POST", `/v1/workspaces/${workspaceId}/execute`, { requestId: randomUUID(), expectedRevision: resolved.result.workspaceRevision + 1, timeoutMs: 30000,
      command: "python3 -c \"import six, docopt; assert six.PY3; assert docopt.__version__=='0.6.2'; print('PACKAGED_PYTHON_LOCK_OK')\"" }, 202);
    jobs.push(`${digest('/var/lib/skoob-runner')}:${python.id}`);
    let pythonResult = python; const pythonDeadline = Date.now() + 155000;
    while (!pythonResult.result && Date.now() < pythonDeadline) { await setTimeout(100); pythonResult = await request("GET", `/v1/jobs/${python.id}`); }
    assert.equal(pythonResult.status, "succeeded", JSON.stringify(pythonResult.result)); assert.match(pythonResult.result.stdout, /PACKAGED_PYTHON_LOCK_OK\n$/);
    const pythonLock = await request("GET", `/v1/workspaces/${workspaceId}/file?path=requirements.lock`);
    assert.match(Buffer.from(pythonLock.data, "base64").toString(), /six==1\.17\.0 --hash=sha256:[a-f0-9]{64}/);
    assert.match(Buffer.from(pythonLock.data, "base64").toString(), /docopt==0\.6\.2 --hash=sha256:[a-f0-9]{64}/);
    assert.match(pythonResult.result.stdout, /Building wheel for docopt/);
    const source = await request("GET", `/v1/workspaces/${workspaceId}`);
    const snapshot = await request("GET", `/v1/workspaces/${workspaceId}/snapshot?incarnation=${source.incarnation}`);
    const copyId = randomUUID();
    const recovered = await request("POST", `/v1/workspaces/${copyId}/recover`, { requestId: randomUUID(), revision: source.revision, snapshot }, 201);
    assert.equal(recovered.revision, source.revision); assert.notEqual(recovered.incarnation, source.incarnation);
    assert.deepEqual(await request("GET", `/v1/workspaces/${copyId}/snapshot?incarnation=${recovered.incarnation}`), snapshot);
    const rejected = await request("POST", `/v1/workspaces/${copyId}/execute`, { requestId: randomUUID(), expectedRevision: source.revision,
      expectedIncarnation: source.incarnation, command: "echo must-not-run > duplicate.txt" }, 409);
    assert.equal(rejected.error.code, "WORKSPACE_REPLACED");
    const previewWorkspace = randomUUID(); await request("POST", "/v1/workspaces", { workspaceId: previewWorkspace }, 201);
    await request("PUT", `/v1/workspaces/${previewWorkspace}/file`, { requestId: randomUUID(), expectedRevision: 1, path: "server.cjs", expectedHash: null,
      data: Buffer.from("const fs=require('node:fs'); fs.appendFileSync('starts.txt','1'); require('node:http').createServer((q,s)=>s.end('PACKAGED_PREVIEW_'+fs.readFileSync('starts.txt','utf8'))).listen(8765,'127.0.0.1')").toString("base64") });
    const preview = await request("POST", `/v1/workspaces/${previewWorkspace}/execute`, { requestId: randomUUID(), expectedRevision: 2,
      command: "node server.cjs", timeoutMs: 30000, previewPort: 8765 }, 202);
    jobs.push(`${digest('/var/lib/skoob-runner')}:${preview.id}`);
    const readPreview = async () => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        try { return await request("POST", `/v1/jobs/${preview.id}/preview`, { method: "GET", path: "/" }); }
        catch { await setTimeout(100); }
      }
      throw new Error("Packaged registered preview unavailable");
    };
    assert.equal(Buffer.from((await readPreview()).body, "base64").toString(), "PACKAGED_PREVIEW_1");
    await compose("kill", "-s", "SIGKILL", "runner"); await compose("up", "-d", "--no-build");
    base = `http://${(await compose("port", "runner", "9087")).stdout.trim()}`; await healthy();
    assert.equal(Buffer.from((await readPreview()).body, "base64").toString(), "PACKAGED_PREVIEW_1");
    await request("POST", `/v1/jobs/${preview.id}/cancel`, {}, 202);
    assert.equal((await request("POST", `/v1/jobs/${preview.id}/preview`, { method: "GET", path: "/" }, 404)).error.code, "NOT_FOUND");
  } finally {
    await compose("stop", "runner").catch(() => undefined);
    for (const id of jobs) { await removeDependencyResolver(id, imageId); if ((await executor.lookup(id))?.State.Running) await executor.stop(id); await executor.remove(id); }
    await compose("down", "--volumes"); await rm(root, { recursive: true, force: true });
  }
});
