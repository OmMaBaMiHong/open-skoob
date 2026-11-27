import { test, before } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createRunnerServer } from "./server.mjs";
import { terminalJob } from "./state-store.mjs";
import { previewResponse } from "./service-preview.mjs";

let imageId;
const scope = { ownerId: "preview-owner", sessionId: "preview-session" };
before(async () => { imageId = (await promisify(execFile)("docker", ["image", "inspect", "skoob-agent-execution:2026-09-11", "--format", "{{.Id}}"])).stdout.trim(); });
test("classifies invalid service output as an upstream failure rather than a rejected input", () => {
  for (const value of [{ status: 200, headers: { location: "bad\r\nheader" }, body: "" }, { status: 200, headers: {}, body: "!bad" },
    { status: 200, headers: {}, body: Buffer.alloc(8 * 1024 * 1024 + 1).toString("base64") }])
    assert.throws(() => previewResponse(value), { code: "PREVIEW_INVALID_RESPONSE" });
});
async function fixture(action) {
  const root = await mkdtemp(join(tmpdir(), "skoob-service-preview-")); const token = randomUUID(); let app; let base;
  const start = async () => {
    app = await createRunnerServer({ root, token, imageId });
    await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve)); base = `http://127.0.0.1:${app.server.address().port}`;
  };
  await start();
  const request = async (method, path, body, actor = scope, extra = {}) => {
    const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, "X-Runner-Owner": actor.ownerId, "X-Runner-Session": actor.sessionId, "Content-Type": "application/json", ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const launch = async (previewPort = 8765) => {
    const id = randomUUID(); await request("POST", "/v1/workspaces", { workspaceId: id });
    const source = `const http = require('node:http'), fs = require('node:fs');
      fs.appendFileSync('starts.txt', '1'); let count = 0;
      http.createServer(async (req, res) => {
        if (req.url === '/slow') { setTimeout(() => res.end('late'), 15000); return; }
        if (req.url === '/brief') { setTimeout(() => res.end('finished'), 500); return; }
        if (req.url === '/large') { res.end(Buffer.alloc(9*1024*1024)); return; }
        if (req.url === '/redirect') { res.writeHead(302, {Location:'http://169.254.169.254/latest/meta-data/'}); res.end(); return; }
        if (req.url === '/compressed') { res.writeHead(200, {'Content-Encoding':'gzip'}); res.end('not identity'); return; }
        let body = ''; for await (const part of req) body += part;
        if(req.method === 'POST') count++;
        res.writeHead(200, {'Content-Type':'application/json', 'Set-Cookie':'injected=1', 'Content-Security-Policy':"default-src *"});
        res.end(JSON.stringify({ count, body, headers:req.headers, method:req.method, starts:fs.readFileSync('starts.txt','utf8') }));
      }).listen(8765,'127.0.0.1');`;
    await request("PUT", `/v1/workspaces/${id}/file`, { requestId: randomUUID(), expectedRevision: 1, path: "server.cjs", expectedHash: null, data: Buffer.from(source).toString("base64") });
    const input = { requestId: randomUUID(), expectedRevision: 2, command: "node server.cjs", timeoutMs: 60000, ...(previewPort === undefined ? {} : { previewPort }) };
    const result = await request("POST", `/v1/workspaces/${id}/execute`, input);
    assert.equal(result.status, 202, JSON.stringify(result.body));
    return { ...result.body, workspaceId: id, input };
  };
  const proxy = (id, path = "/", extra = {}, actor = scope) => request("POST", `/v1/jobs/${id}/preview`, { method: "GET", path, ...extra }, actor);
  const ready = async id => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) { const result = await proxy(id); if (result.status === 200) return result; await delay(100); }
    throw new Error("Preview service did not become readable");
  };
  try { await action({ request, launch, proxy, ready, get app() { return app; }, restart: async () => { await app.close(); await start(); } }); }
  finally {
    for (const job of app.control.store.pending()) if (!terminalJob(job.status)) app.control.cancel(job, job.id);
    await app.control.tick(); await app.close(); await rm(root, { recursive: true, force: true });
  }
}

test("previews a real registered service without publishing ports or forwarding credentials", () => fixture(async f => {
  const job = await f.launch(); const first = await f.ready(job.id);
  assert.equal(job.previewPort, 8765); assert.equal(first.body.status, 200);
  const container = await f.app.control.executor.inspect(f.app.control.executionId(f.app.control.store.job(scope, job.id)));
  assert.equal(container.HostConfig.NetworkMode, "none"); assert.ok(!Object.keys(container.HostConfig.PortBindings ?? {}).length);
  const result = await f.proxy(job.id, "/", { method: "POST", body: Buffer.from("小说🌙").toString("base64"), headers: { "content-type": "text/plain", cookie: "platform=secret", authorization: "Bearer secret", origin: "https://platform.invalid", host: "169.254.169.254" } });
  assert.equal(result.status, 200); const body = JSON.parse(Buffer.from(result.body.body, "base64"));
  assert.equal(body.count, 1); assert.equal(body.body, "小说🌙"); assert.equal(body.headers.host, "127.0.0.1:8765");
  for (const name of ["cookie", "authorization", "origin"]) assert.equal(body.headers[name], undefined);
  assert.deepEqual(Object.keys(result.body.headers), ["content-type"]);
  const head = await f.proxy(job.id, "/", { method: "HEAD" }); assert.equal(head.body.body, "");
  const redirect = await f.proxy(job.id, "/redirect"); assert.equal(redirect.body.status, 302);
  assert.equal(redirect.body.headers.location, "http://169.254.169.254/latest/meta-data/");
  // Raw redirects are returned to the trusted caller, never followed here.
}));

test("preserves the registered port across restart and fences access immediately on cancellation", () => fixture(async f => {
  const job = await f.launch(); await f.ready(job.id); await f.restart(); await f.ready(job.id);
  const value = await f.proxy(job.id); assert.equal(JSON.parse(Buffer.from(value.body.body, "base64")).starts, "1");
  const duplicate = await f.request("POST", `/v1/workspaces/${job.workspaceId}/execute`, job.input); assert.equal(duplicate.body.id, job.id);
  const changed = await f.request("POST", `/v1/workspaces/${job.workspaceId}/execute`, { ...job.input, previewPort: 9999 }); assert.equal(changed.status, 409);
  await f.request("POST", `/v1/jobs/${job.id}/cancel`, {}); assert.equal((await f.proxy(job.id)).status, 404);
}));

test("rejects foreign sessions, unregistered ports, arbitrary target URLs and browser control access", () => fixture(async f => {
  const job = await f.launch(); await f.ready(job.id);
  assert.equal((await f.proxy(job.id, "/", {}, { ...scope, ownerId: "stranger" })).status, 404);
  assert.equal((await f.proxy(job.id, "/", {}, { ...scope, sessionId: "other-session" })).status, 404);
  for (const extra of [{ port: 9999 }, { url: "http://169.254.169.254" }, { method: "CONNECT" }]) assert.equal((await f.proxy(job.id, "/", extra)).status, 400);
  for (const path of ["http://127.0.0.1:9999/", "//169.254.169.254/", "/bad\r\nHeader: x", "/bad\\path"])
    assert.equal((await f.proxy(job.id, path)).status, 400);
  assert.equal((await f.request("POST", `/v1/jobs/${job.id}/preview`, { method: "GET", path: "/" }, scope, { Origin: "https://browser.invalid" })).status, 403);
  const id = randomUUID(); await f.request("POST", "/v1/workspaces", { workspaceId: id });
  for (const previewPort of [0, -1, 65536, 2.5, "8765"]) {
    const response = await f.request("POST", `/v1/workspaces/${id}/execute`, { requestId: randomUUID(), expectedRevision: 1, command: "sleep 20", previewPort });
    assert.equal(response.status, 400);
  }
  const unregistered = await f.request("POST", `/v1/workspaces/${id}/execute`, { requestId: randomUUID(), expectedRevision: 1, command: "sleep 20" });
  assert.equal((await f.proxy(unregistered.body.id)).status, 404);
}));

test("bounds response/request bytes and request time without retrying a slow user service", () => fixture(async f => {
  const job = await f.launch(); await f.ready(job.id);
  assert.equal((await f.proxy(job.id, "/", { method: "POST", body: Buffer.alloc(1024*1024+1).toString("base64") })).status, 413);
  assert.equal((await f.proxy(job.id, "/large")).body.error.code, "PREVIEW_RESPONSE_LIMIT");
  assert.equal((await f.proxy(job.id, "/compressed")).body.error.code, "PREVIEW_ENCODING_UNSUPPORTED");
  const started = Date.now(); const slow = await f.proxy(job.id, "/slow");
  assert.equal(slow.body.error.code, "PREVIEW_REQUEST_TIMEOUT"); assert.ok(Date.now() - started < 12000);
  assert.equal((await f.proxy(job.id)).status, 200);
}));

test("limits concurrent preview requests and discards in-flight replies when stopped", () => fixture(async f => {
  const job = await f.launch(); await f.ready(job.id);
  const pending = Array.from({ length: 4 }, () => f.proxy(job.id, "/slow"));
  const deadline = Date.now() + 5000;
  while ((f.app.control.previewRequests.get(job.id) ?? 0) < 4 && Date.now() < deadline) await delay(10);
  assert.equal(f.app.control.previewRequests.get(job.id), 4);
  const busy = await f.proxy(job.id); assert.equal(busy.status, 503); assert.equal(busy.body.error.code, "PREVIEW_BUSY");
  const stoppedAt = Date.now(); await f.request("POST", `/v1/jobs/${job.id}/cancel`, {});
  assert.ok((await Promise.all(pending)).every(result => result.status === 404));
  assert.ok(Date.now() - stoppedAt < 5000); assert.equal(f.app.control.previewRequests.has(job.id), false);
}));

test("drains an active preview request before closing its state database", () => fixture(async f => {
  const job = await f.launch(); await f.ready(job.id);
  const pending = f.proxy(job.id, "/brief");
  const deadline = Date.now() + 5000;
  while (!f.app.control.previewRequests.get(job.id) && Date.now() < deadline) await delay(10);
  assert.equal(f.app.control.previewRequests.get(job.id), 1);
  await f.restart(); const result = await pending;
  assert.equal(result.status, 200); assert.equal(Buffer.from(result.body.body, "base64").toString(), "finished");
  assert.equal(JSON.parse(Buffer.from((await f.ready(job.id)).body.body, "base64")).starts, "1");
}));
