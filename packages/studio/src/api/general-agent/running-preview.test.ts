import { beforeAll, afterAll, expect, it } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { runningPreviewHarness, serviceSource } from "../test-helpers/running-preview.js";

let harness: Awaited<ReturnType<typeof runningPreviewHarness>>;
beforeAll(async () => { expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path="); harness = await runningPreviewHarness(); });
afterAll(async () => { await harness?.close(); });

it("returns from actual HTTP readiness, keeps the source writable and serves an immutable source version", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin(); f.restartObserver();
  const snapshot = await f.completed(); const artifact = snapshot.artifacts.find(a => a.metadata.runningPreviewId === started.serviceId)!;
  expect(artifact).toBeDefined(); expect(snapshot.runs.find(run => run.id === f.runId)?.status).toBe("queued");
  const row = await f.live.row(f.lease, started.serviceId); expect(row.workspace_id).not.toBe(f.id);
  expect((await f.runner.workspace(f.lease, f.id)).activeJobId).toBeNull(); expect((await f.runner.job(f.lease, row.job_id)).status).toBe("running");
  expect((await f.pool.query("SELECT status FROM agent_workspace WHERE slug=$1", [row.workspace_id])).rows[0].status).toBe("running");
  await f.resume(); const original = await f.runner.read(f.lease, f.id, "server.cjs");
  await f.act("workspace_write", { workspaceId: f.id, expectedRevision: 2, path: "server.cjs", expectedHash: original.sha256, content: serviceSource.replace("第一版", "第二版") });
  const grant = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1); expect(grant.runningPreviewId).toBe(started.serviceId);
  const response = await f.publicApp.request(grant.url); expect(response.status).toBe(200); expect(await response.text()).toContain("第一版");
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8"); expect(response.headers.get("set-cookie")).toBeNull();
  const count = await f.publicApp.request(new URL("/count", grant.url).href, { method: "POST", headers: { Cookie: "platform=secret", Authorization: "Bearer secret", "Content-Type": "application/json" }, body: "{}" });
  const result = await count.json(); expect(result.count).toBe(1); expect(result.starts).toBe("1"); expect(result.headers.cookie).toBeUndefined(); expect(result.headers.authorization).toBeUndefined();
  await f.live.stop(f.lease, started.serviceId); expect((await f.publicApp.request(grant.url)).status).toBe(404);
}, 30000);

it("isolates grant/status/stop/log access and rewrites only redirects within the registered service", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin(); const snapshot = await f.completed();
  const artifact = snapshot.artifacts.find(a => a.metadata.runningPreviewId === started.serviceId)!;
  await expect(f.previews.create("stranger", f.sessionId, artifact.id, 1)).rejects.toMatchObject({ httpStatus: 404 });
  const grant = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1);
  const local = await f.publicApp.request(new URL("/redirect-local", grant.url).href); expect(local.status).toBe(302);
  expect(local.headers.get("location")).toBe(new URL("/?from=redirect", grant.url).href);
  expect((await f.publicApp.request(new URL("/redirect-external", grant.url).href)).status).toBe(502);
  const preflight = await f.publicApp.request(new URL("/count", grant.url).href, { method: "OPTIONS", headers: { Origin: "null", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  expect(preflight.status).toBe(204); expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  const url = `/api/v1/general-agent/sessions/${f.sessionId}/services/${started.serviceId}`;
  expect((await f.app.request(url, { headers: { "X-Test-Owner": "stranger" } })).status).toBe(404);
  expect((await f.app.request(url + "/stop", { method: "POST", headers: { "X-Test-Owner": "stranger", "Content-Type": "application/json" }, body: "{}" })).status).toBe(404);
  expect((await f.app.request(url + "/logs?stream=stdout", { headers: { "X-Test-Owner": "stranger" } })).status).toBe(404);
  await f.previews.revoke(f.ownerId, f.sessionId, grant.previewId); expect((await f.publicApp.request(grant.url)).status).toBe(404);
  expect((await f.live.describe(f.lease, started.serviceId)).status).toBe("ready");
  await f.live.stop(f.lease, started.serviceId);
}, 30000);

it("cancels a startup before dispatch without creating or executing a runner copy", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin(); await f.store.requestCancel(f.ownerId, f.runId);
  const snapshot = await f.completed(); expect(snapshot.runs.find(run => run.id === f.runId)?.status).toBe("cancelled");
  const row = await f.live.row(f.lease, started.serviceId); expect(row.incarnation).toBeNull(); expect(row.job_id).toBeNull();
  await expect(f.runner.workspace(f.lease, row.workspace_id)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("reports actual startup failure and preserves logs rather than claiming a ready preview", async () => {
  const f = await harness.fixture("console.error('真实启动失败'); process.exit(7)"); const started = await f.begin();
  const snapshot = await f.completed(); expect(snapshot.artifacts.some(a => a.metadata.runningPreviewId === started.serviceId)).toBe(false);
  const status = await f.live.describe(f.lease, started.serviceId); expect(status.status).toBe("failed"); expect(status.result?.exitCode).toBe(7); expect(status.result?.stderr).toContain("真实启动失败");
  expect((await f.live.logs(f.lease, started.serviceId, "stderr")).toString()).toContain("真实启动失败");
}, 30000);

it("rejects a missing source checkpoint without dispatching or retrying a startup", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin();
  await f.pool.query("UPDATE agent_workspace_version SET manifest_ref='{}'::jsonb WHERE workspace_id=$1 AND revision=2", [f.id]);
  const snapshot = await f.completed();
  expect(snapshot.artifacts.some(a => a.metadata.runningPreviewId === started.serviceId)).toBe(false);
  const row = await f.live.row(f.lease, started.serviceId);
  expect(row.status).toBe("failed"); expect(row.failure.code).toBe("STORAGE_INTEGRITY"); expect(row.incarnation).toBeNull();
  await expect(f.runner.workspace(f.lease, row.workspace_id)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("records an interrupted startup when its assigned runner changes instead of starting a replacement", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin();
  await f.pool.query("UPDATE agent_running_preview SET runner_id='original-runner' WHERE slug=$1", [started.serviceId]);
  await f.observe(); await f.observe();
  const row = await f.live.row(f.lease, started.serviceId);
  expect(row.status).toBe("interrupted"); expect(row.failure.code).toBe("RUNNER_CHANGED"); expect(row.incarnation).toBeNull();
  expect((await f.live.describe(f.lease, started.serviceId)).status).toBe("interrupted");
  await expect(f.runner.workspace(f.lease, row.workspace_id)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("settles a definite execution rejection without endlessly retrying the rejected command", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin("   ");
  const snapshot = await f.completed(); const row = await f.live.row(f.lease, started.serviceId);
  expect(row.status).toBe("failed"); expect(row.failure.code).toBe("INVALID_COMMAND"); expect(row.stop_requested).toBe(true);
  expect((await f.runner.findExecution(f.lease, row.workspace_id, row.request_id)).job).toBeNull();
  expect(snapshot.artifacts.some(a => a.metadata.runningPreviewId === started.serviceId)).toBe(false);
  await f.observe(); expect((await f.live.row(f.lease, started.serviceId)).status).toBe("failed");
  expect((await f.live.stop(f.lease, started.serviceId)).status).toBe("failed");
});

it("stops a program whose registered entry returns HTTP 404 and reports the actual failure", async () => {
  const f = await harness.fixture("require('node:http').createServer((req,res)=>{res.writeHead(404);res.end('Missing entry')}).listen(8765,'127.0.0.1')");
  const started = await f.begin(); const snapshot = await f.completed();
  expect(snapshot.artifacts.some(a => a.metadata.runningPreviewId === started.serviceId)).toBe(false);
  const row = await f.live.row(f.lease, started.serviceId);
  expect(row.status).toBe("failed"); expect(row.failure.code).toBe("PREVIEW_ENTRY_UNAVAILABLE");
  expect((await f.runner.job(f.lease, row.job_id)).result?.status).toBe("cancelled");
}, 30000);

it("recovers the same registered startup after source edits and cancels a ready service with its originating run", async () => {
  const f = await harness.fixture(serviceSource);
  const input = { workspaceId: f.id, expectedRevision: 2, command: "node server.cjs", port: 8765 };
  const { callId, receipt } = await f.act("workspace_start_preview", input);
  const serviceId = (receipt.details as { serviceId: string }).serviceId;
  const file = await f.runner.read(f.lease, f.id, "server.cjs");
  await f.act("workspace_write", { workspaceId: f.id, expectedRevision: 2, path: "server.cjs", expectedHash: file.sha256, content: serviceSource.replace("第一版", "新源码") });
  expect((await f.live.register(f.lease, callId, input)).serviceId).toBe(serviceId);
  await f.store.pauseRun(f.lease, "waiting_external", "恢复原启动请求"); const snapshot = await f.completed();
  const artifact = snapshot.artifacts.find(a => a.metadata.runningPreviewId === serviceId)!;
  const grant = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1);
  expect(await (await f.publicApp.request(grant.url)).text()).toContain("第一版");
  const pending = f.publicApp.request(new URL("/slow", grant.url).href); await delay(150);
  await f.store.requestCancel(f.ownerId, f.runId); expect((await pending).status).toBe(404);
  expect((await f.publicApp.request(grant.url)).status).toBe(404);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { await f.live.reconcile(); if ((await f.live.describe(f.lease, serviceId)).status === "stopped") break; await delay(100); }
  expect((await f.live.describe(f.lease, serviceId)).status).toBe("stopped");
}, 30000);

it("revokes an in-flight response and refuses expired links without stopping another active grant", async () => {
  const f = await harness.fixture(serviceSource); const started = await f.begin(); const snapshot = await f.completed();
  const artifact = snapshot.artifacts.find(a => a.metadata.runningPreviewId === started.serviceId)!;
  const first = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1), second = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1);
  const pending = f.publicApp.request(new URL("/slow", first.url).href); await delay(150);
  await f.previews.revoke(f.ownerId, f.sessionId, first.previewId); expect((await pending).status).toBe(404);
  expect((await f.publicApp.request(second.url)).status).toBe(200);
  await f.pool.query("UPDATE agent_artifact_preview SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [createHash("sha256").update(second.previewId).digest("hex")]);
  expect((await f.publicApp.request(second.url)).status).toBe(404); await f.live.stop(f.lease, started.serviceId);
}, 30000);
