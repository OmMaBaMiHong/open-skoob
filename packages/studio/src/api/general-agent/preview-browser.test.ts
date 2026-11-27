import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { chromium } from "@playwright/test";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { createGeneralPreviewRoutes } from "./preview-service.js";
import { previewFixture } from "../test-helpers/general-preview.js";

async function listen(app: Hono) {
  let server: Server;
  const port = await new Promise<number>(resolve => { server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, address => resolve(address.port)) as Server; });
  return { server: server!, port, close: () => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve()); server.closeAllConnections();
  }) };
}

it("runs multi-file HTML in Chromium while blocking platform access, top navigation and external requests", async () => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  const root = await mkdtemp(join(tmpdir(), "skoob-preview-browser-"));
  const previews = new Hono(); const parent = new Hono();
  let previewApp: ReturnType<typeof createGeneralPreviewRoutes>;
  const previewRequests: { path: string; cookie?: string; authorization?: string; referer?: string }[] = []; let escapedRequests = 0; let platformCookie: string | undefined;
  previews.all("*", c => {
    previewRequests.push({ path: new URL(c.req.url).pathname, cookie: c.req.header("cookie"), authorization: c.req.header("authorization"), referer: c.req.header("referer") });
    return previewApp.fetch(c.req.raw);
  });
  const previewServer = await listen(previews); const parentServer = await listen(parent);
  const applicationOrigin = `http://app.skoob.localhost:${parentServer.port}`;
  const previewOrigin = `http://preview.skoobusercontent.localhost:${previewServer.port}`;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    const f = await previewFixture(root, {
      "index.html": '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"></head><body><h1>角色统计</h1><button id="count">次数：0</button><button id="escape">尝试越界导航</button><img alt="灯塔" src="/image.svg"><output id="checks">loading</output><script type="module" src="/app.js"></script></body></html>',
      "app.js": `import { initial } from '/lib.js';
        const data = await fetch('/data.json').then(r => r.json()); let count = initial + data.count;
        const button = document.querySelector('#count'); button.textContent = '次数：' + count;
        button.onclick = () => { button.textContent = '次数：' + (++count); };
        const checks = {};
        for (const [key, action] of Object.entries({parent: () => parent.document.body, cookie: () => document.cookie, storage: () => localStorage.getItem('platform-secret')})) {
          try { action(); checks[key] = 'allowed'; } catch { checks[key] = 'blocked'; }
        }
        try { await fetch('${applicationOrigin}/escape'); checks.network = 'allowed'; } catch { checks.network = 'blocked'; }
        document.querySelector('#checks').textContent = JSON.stringify(checks);
        document.querySelector('#escape').onclick = () => { try { top.location.href = '${applicationOrigin}/escape'; } catch { document.body.dataset.navigation = 'blocked'; } };
      `,
      "lib.js": "export const initial = 1;", "data.json": '{"count":1}', "style.css": "h1 { color: rgb(12, 34, 56); } body { font-family: sans-serif; padding: 20px; }",
      "image.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="navy"/></svg>',
    }, { applicationOrigin, previewOrigin });
    const grant = await f.open(); previewApp = createGeneralPreviewRoutes(f.service);
    parent.get("/", c => {
      platformCookie = c.req.header("cookie");
      return c.html(`<!doctype html><h1 id="parent-title">平台会话</h1><button id="parent-button" onclick="this.textContent='平台仍可操作'">平台按钮</button><iframe title="代码预览" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${grant.url}" style="display:block;width:90%;height:430px"></iframe>`);
    });
    parent.get("/escape", c => { escapedRequests++; return c.text("unexpected request"); });
    const context = await browser.newContext();
    await context.addCookies([{ name: "platform_session", value: "fixture-platform-secret", domain: ".skoob.localhost", path: "/", httpOnly: true, secure: false, sameSite: "Lax" }]);
    const page = await context.newPage(); await page.goto(applicationOrigin);
    expect(platformCookie).toContain("platform_session=fixture-platform-secret");
    await page.evaluate(() => localStorage.setItem("platform-secret", "fixture-only"));
    const frame = page.frameLocator('iframe[title="代码预览"]');
    await frame.getByRole("button", { name: "次数：2", exact: true }).click();
    expect(await frame.getByRole("button", { name: "次数：3", exact: true }).textContent()).toBe("次数：3");
    await page.waitForFunction(() => !!document.querySelector("iframe"));
    expect(await frame.locator("#checks").textContent()).toBe('{"parent":"blocked","cookie":"blocked","storage":"blocked","network":"blocked"}');
    expect(await frame.locator("h1").evaluate(element => getComputedStyle(element).color)).toBe("rgb(12, 34, 56)");
    expect(await frame.locator("img").evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(32);
    await frame.getByRole("button", { name: "尝试越界导航" }).click();
    expect(await frame.locator("body").getAttribute("data-navigation")).toBe("blocked");
    expect(page.url()).toBe(applicationOrigin + "/"); expect(escapedRequests).toBe(0);
    await page.getByRole("button", { name: "平台按钮" }).click(); expect(await page.locator("#parent-button").textContent()).toBe("平台仍可操作");
    expect(previewRequests.map(request => request.path)).toEqual(expect.arrayContaining(["/index.html", "/app.js", "/lib.js", "/style.css", "/data.json", "/image.svg"]));
    expect(previewRequests.every(request => !request.cookie && !request.authorization && !request.referer)).toBe(true);
    const screenshots = resolve(process.cwd(), "../../output/playwright/general-agent-preview"); await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, "isolated-html.png"), fullPage: true });
    await f.save({ "index.html": "<h1>第二版</h1>", "data.json": '{"count":99}' });
    await page.reload(); await frame.getByRole("button", { name: "次数：2", exact: true }).waitFor();
    await f.service.revoke(f.ownerId, f.sessionId, grant.previewId);
    await page.evaluate(() => document.querySelector("iframe")!.remove());
    // A direct HTTP request after closing proves the server-side capability is
    // revoked too; removing an iframe alone would not revoke its URL.
    const response = await fetch(`http://127.0.0.1:${previewServer.port}/data.json`, { headers: { Host: new URL(grant.url).host } });
    expect(response.status).toBe(404);
    await context.close();
  } finally {
    await browser?.close(); await previewServer.close(); await parentServer.close(); await rm(root, { recursive: true, force: true });
  }
}, 60_000);
