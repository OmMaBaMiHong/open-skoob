import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import { bookFs } from "@skoob/core";
import { GeneralPreviewService, createGeneralPreviewRoutes } from "./preview-service.js";
import { createGeneralAgentRoutes } from "./routes.js";
import { previewFixture, previewConfig, digest } from "../test-helpers/general-preview.js";

let root: string;
beforeAll(async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  root = await mkdtemp(join(tmpdir(), "skoob-preview-test-"));
});
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

it("requires authentication and exact owner/session/artifact version to issue or revoke a grant", async () => {
  const f = await previewFixture(root);
  const endpoint = `/api/v1/general-agent/sessions/${f.sessionId}/artifacts/${f.artifact.id}/preview`;
  const post = (owner?: string, revision = 1, path = endpoint) => f.app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...(owner ? { "X-Test-Owner": owner } : {}) }, body: JSON.stringify({ revision }) });
  expect((await post()).status).toBe(401);
  expect((await post("stranger")).status).toBe(404);
  expect((await post(f.ownerId, 2)).status).toBe(404);
  expect((await post(f.ownerId, 1, endpoint.replace(f.sessionId, "other-session"))).status).toBe(404);
  expect((await post(f.ownerId, 0)).status).toBe(400);
  const result = await post(f.ownerId); expect(result.status).toBe(201); const grant = await result.json();
  const revokePath = `/api/v1/general-agent/sessions/${f.sessionId}/previews/${grant.previewId}`;
  expect((await f.app.request(revokePath, { method: "DELETE", headers: { "X-Test-Owner": "stranger" } })).status).toBe(404);
  expect((await f.app.request(revokePath, { method: "DELETE", headers: { "X-Test-Owner": f.ownerId } })).status).toBe(200);
  expect((await createGeneralPreviewRoutes(f.service).request(grant.url)).status).toBe(404);
});

it("returns exact standalone bytes with sandbox headers and keeps the platform download path", async () => {
  const f = await previewFixture(root); const grant = await f.open(); const publicApp = createGeneralPreviewRoutes(f.service);
  const response = await publicApp.request(grant.url);
  expect(response.status).toBe(200); expect(await response.text()).toBe(f.html);
  expect(response.headers.get("Content-Security-Policy")).toContain("sandbox allow-scripts");
  expect(response.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
  expect(response.headers.get("Content-Security-Policy")).toContain(`frame-ancestors ${previewConfig.applicationOrigin}`);
  expect(response.headers.get("Cache-Control")).toBe("no-store"); expect(response.headers.get("Set-Cookie")).toBeNull();
  expect(response.headers.get("Access-Control-Allow-Credentials")).toBeNull();
  const head = await publicApp.request(grant.url, { method: "HEAD" }); expect(head.status).toBe(200); expect(await head.text()).toBe("");
  expect((await publicApp.request(new URL("/other.html", grant.url).href)).status).toBe(404);
  const download = await f.app.request(`/api/v1/general-agent/sessions/${f.sessionId}/artifacts/${f.artifact.id}/content?revision=1`, { headers: { "X-Test-Owner": f.ownerId } });
  expect(download.headers.get("Content-Disposition")).toContain("attachment;"); expect(await download.text()).toBe(f.html);
  const disabled = createGeneralAgentRoutes({ ...f.dependencies, previews: undefined });
  expect((await disabled.request(`/api/v1/general-agent/sessions/${f.sessionId}/artifacts/${f.artifact.id}/preview`, { method: "POST", headers: { "X-Test-Owner": f.ownerId, "Content-Type": "application/json" }, body: '{"revision":1}' })).status).toBe(503);
});

it("pins all multi-file resources to the original snapshot even after workspace updates", async () => {
  const files = { "web/页面.html": '<script type="module" src="/app.js"></script>', "app.js": "window.version=1", "style.css": "h1{color:red}", "data.json": '{"version":1}' };
  const f = await previewFixture(root, files, previewConfig, "web/页面.html"); const grant = await f.open(); const app = createGeneralPreviewRoutes(f.service);
  await f.save({ ...files, "app.js": "window.version=2", "data.json": '{"version":2}' });
  expect(decodeURIComponent(new URL(grant.url).pathname)).toBe("/web/页面.html");
  for (const [path, expected] of Object.entries(files)) {
    const response = await app.request(new URL("/" + path, grant.url).href); expect(response.status).toBe(200); expect(await response.text()).toBe(expected);
  }
  expect((await app.request(new URL("/app.js", grant.url).href)).headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
  expect((await app.request(new URL("/style.css", grant.url).href)).headers.get("Content-Type")).toBe("text/css; charset=utf-8");
});

it("persists grants across service restart, stores only token hashes and honors expiry and idempotent revocation", async () => {
  const f = await previewFixture(root); const one = await f.open(), two = await f.open();
  const saved = (await f.pool.query("SELECT * FROM agent_artifact_preview WHERE token_hash=$1", [digest(one.previewId)])).rows[0];
  expect(JSON.stringify(saved)).not.toContain(one.previewId); expect(new Date(one.expiresAt).getTime() - Date.now()).toBeGreaterThan(290_000);
  const restarted = new GeneralPreviewService(f.pool, f.artifacts, f.checkpoints, previewConfig); const app = createGeneralPreviewRoutes(restarted);
  expect((await app.request(one.url)).status).toBe(200);
  await restarted.revoke(f.ownerId, f.sessionId, one.previewId); await restarted.revoke(f.ownerId, f.sessionId, one.previewId);
  expect((await app.request(one.url)).status).toBe(404); expect((await app.request(two.url)).status).toBe(200);
  await f.pool.query("UPDATE agent_artifact_preview SET expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=$1", [digest(two.previewId)]);
  const expired = await app.request(two.url); expect(expired.status).toBe(404); expect(expired.headers.get("Cache-Control")).toBe("no-store");
  await f.open();
  expect((await f.pool.query("SELECT token_hash FROM agent_artifact_preview WHERE token_hash=$1", [digest(two.previewId)])).rowCount).toBe(0);
});

it("rejects unsafe configuration including sibling domains sharing platform cookies", async () => {
  const f = await previewFixture(root);
  for (const config of [
    { applicationOrigin: "https://app.example.com", previewOrigin: "https://preview.example.com" },
    { applicationOrigin: "https://example.co.uk", previewOrigin: "https://preview.example.co.uk" },
    { applicationOrigin: "https://app.example.com", previewOrigin: "https://app.example.com.attacker.test/path" },
    { applicationOrigin: "https://app.example.com", previewOrigin: "http://preview.example.net" },
    { applicationOrigin: "https://app.example.com", previewOrigin: "https://127.0.0.1" },
  ]) expect(() => new GeneralPreviewService(f.pool, f.artifacts, f.checkpoints, config)).toThrow();
  expect(() => new GeneralPreviewService(f.pool, f.artifacts, f.checkpoints, { applicationOrigin: "https://app.example.com", previewOrigin: "https://preview.example.net" })).not.toThrow();
});

it("does not provide platform APIs, arbitrary hosts, filesystem traversal or writable HTTP methods", async () => {
  const f = await previewFixture(root, { "index.html": "<h1>页面</h1>", "private.bin": "binary" }); const grant = await f.open();
  const app = createGeneralPreviewRoutes(f.service); const url = new URL(grant.url);
  for (const host of ["app.skoob.localhost:9100", `x.${url.host}`, url.host + ".attacker.test", url.hostname + ":9102"])
    expect((await app.request(grant.url, { headers: { Host: host } })).status).toBe(404);
  for (const path of ["/..%2fsecret.txt", "/%2fetc/passwd", "/a%5csecret", "/%00", "/%zz", "/a//b"])
    expect((await app.request(url.origin + path)).status).toBe(400);
  expect((await app.request(url.origin + "/api/v1/general-agent/sessions")).status).toBe(404);
  expect((await app.request(url.origin + "/private.bin")).status).toBe(400);
  expect((await app.request(grant.url, { method: "POST", body: "write" })).status).toBe(405);
});

it("refuses incomplete or mismatched workspace references and non-HTML artifacts", async () => {
  const f = await previewFixture(root, { "index.html": "<h1>original</h1>" });
  for (const metadata of [{ workspaceId: f.workspaceId }, { workspaceId: f.workspaceId, workspaceRevision: 1, path: "missing.html" },
    { workspaceId: f.workspaceId, workspaceRevision: 1, path: "index.html" }]) {
    const artifact = await f.publish("<h1>different</h1>", "text/html", metadata);
    await expect(f.service.create(f.ownerId, f.sessionId, artifact.id, 1)).rejects.toThrow();
  }
  const text = await f.publish("plain", "text/plain"); await expect(f.service.create(f.ownerId, f.sessionId, text.id, 1)).rejects.toMatchObject({ code: "PREVIEW_UNSUPPORTED" });
});

it("invalidates every preview resource when committed artifact bytes become corrupt", async () => {
  const f = await previewFixture(root, { "index.html": "<h1>page</h1>", "app.js": "void 0" }); const grant = await f.open();
  await bookFs.writeFileBinary(String(f.artifact.storageRef.key), Buffer.from("tampered"));
  const app = createGeneralPreviewRoutes(f.service);
  expect((await app.request(grant.url)).status).toBeGreaterThanOrEqual(400);
  expect((await app.request(new URL("/app.js", grant.url).href)).status).toBeGreaterThanOrEqual(400);
});

it("refuses a changed snapshot after a grant was issued", async () => {
  const f = await previewFixture(root, { "index.html": "<h1>page</h1>", "data.json": "{}" }); const grant = await f.open();
  const row = (await f.pool.query("SELECT manifest_ref FROM agent_workspace_version WHERE workspace_id=$1 AND revision=1", [f.workspaceId])).rows[0];
  await bookFs.writeFileBinary(row.manifest_ref.key, Buffer.from("tampered snapshot"));
  expect((await createGeneralPreviewRoutes(f.service).request(new URL("/data.json", grant.url).href)).status).toBeGreaterThanOrEqual(400);
});
