import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { chromium } from "@playwright/test";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { runningPreviewHarness, serviceSource } from "../test-helpers/running-preview.js";

async function listen(app: Hono) {
  let server: Server;
  const port = await new Promise<number>(resolve => { server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, address => resolve(address.port)) as Server; });
  return { port, close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
  }) };
}

it("runs an interactive backend in a Chromium sandbox and revokes access when the service is stopped", async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const harness = await runningPreviewHarness();
  const publicApp = new Hono(), parent = new Hono();
  let f: Awaited<ReturnType<typeof harness.fixture>>;
  const requests: { method: string; path: string; cookie?: string; origin?: string; referer?: string }[] = [];
  publicApp.all("*", c => {
    requests.push({ method: c.req.method, path: new URL(c.req.url).pathname, cookie: c.req.header("cookie"), origin: c.req.header("origin"), referer: c.req.header("referer") });
    return f.publicApp.fetch(c.req.raw);
  });
  const previewServer = await listen(publicApp), parentServer = await listen(parent);
  const applicationOrigin = `http://app.skoob.localhost:${parentServer.port}`;
  const previewOrigin = `http://preview.skoobusercontent.localhost:${previewServer.port}`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    f = await harness.fixture(serviceSource, { applicationOrigin, previewOrigin });
    const start = await f.begin(); const snapshot = await f.completed();
    const artifact = snapshot.artifacts.find(a => a.metadata.runningPreviewId === start.serviceId)!;
    const grant = await f.previews.create(f.ownerId, f.sessionId, artifact.id, 1);
    let platformCookie: string | undefined;
    parent.get("/", c => {
      platformCookie = c.req.header("cookie");
      return c.html(`<!doctype html><meta charset="utf-8"><h1>网页服务预览</h1><p>已保存版本 · 真实 Node 服务</p><iframe title="网页预览" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${grant.url}" style="width:90%;height:400px"></iframe>`);
    });
    browser = await chromium.launch({ headless: true }); const context = await browser.newContext();
    await context.addCookies([{ name: "platform_session", value: "fixture-only-secret", domain: ".skoob.localhost", path: "/", httpOnly: true, secure: false, sameSite: "Lax" }]);
    const page = await context.newPage(); await page.goto(applicationOrigin);
    expect(platformCookie).toContain("platform_session=fixture-only-secret");
    const frame = page.frameLocator('iframe[title="网页预览"]');
    await frame.getByRole("heading", { name: "第一版" }).waitFor();
    await frame.getByRole("button", { name: "增加" }).click();
    await frame.locator("#count").filter({ hasText: /^1$/ }).waitFor();
    expect(requests).toContainEqual(expect.objectContaining({ method: "OPTIONS", path: "/count", origin: "null" }));
    expect(requests).toContainEqual(expect.objectContaining({ method: "POST", path: "/count", origin: "null" }));
    expect(requests.every(request => !request.cookie && !request.referer)).toBe(true);
    expect((await context.cookies(grant.url)).some(cookie => cookie.name === "evil")).toBe(false);
    const count = await f.publicApp.request(new URL("/count", grant.url).href);
    expect(await count.json()).toMatchObject({ count: 1, starts: "1" });
    const screenshots = resolve(process.cwd(), "../../output/playwright/general-agent-preview"); await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, "running-service.png"), fullPage: true });
    await f.resume(); const file = await f.runner.read(f.lease, f.id, "server.cjs");
    await f.act("workspace_write", { workspaceId: f.id, expectedRevision: 2, path: "server.cjs", expectedHash: file.sha256, content: serviceSource.replace("第一版", "第二版") });
    await page.reload(); await frame.getByRole("heading", { name: "第一版" }).waitFor();
    const stop = await f.app.request(`/api/v1/general-agent/sessions/${f.sessionId}/services/${start.serviceId}/stop`, {
      method: "POST", headers: { "X-Test-Owner": f.ownerId, "Content-Type": "application/json" }, body: "{}",
    });
    expect(stop.status).toBe(202); expect(await stop.json()).toMatchObject({ status: "stopping" });
    const response = await fetch(`http://127.0.0.1:${previewServer.port}/`, { headers: { Host: new URL(grant.url).host } });
    expect(response.status).toBe(404);
    await context.close();
  } finally {
    await browser?.close(); await previewServer.close(); await parentServer.close(); await harness.close();
  }
}, 60000);
