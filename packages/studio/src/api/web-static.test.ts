import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWebStatic } from "./web-static.js";

describe("unified Skoob Web and API", () => {
  let root: string;
  let app: Hono;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "skoob-web-static-"));
    await mkdir(join(root, "web/site/docs"), { recursive: true });
    await mkdir(join(root, "web/assets"), { recursive: true });
    await writeFile(join(root, "web/index.html"), "<main>Application</main>");
    await writeFile(join(root, "web/site/docs/index.html"), "<main>SEO documentation</main>");
    await writeFile(join(root, "web/assets/index-123.js"), "export const app = true;");
    await writeFile(join(root, "web/robots.txt"), "User-agent: *");
    await writeFile(join(root, "secret.txt"), "outside web root");
    await symlink(join(root, "secret.txt"), join(root, "web/link.txt"));
    app = new Hono();
    app.get("/api/v1/status", (c) => c.json({ ready: true }));
    app.get("/api/v1/events", () => new Response("event: progress\ndata: ready\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    }));
    await registerWebStatic(app, join(root, "web"));
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

  it("本机实际业务 HTML 有 CSP，模块脚本可用，禁止 inline/eval 和外部脚本", async () => {
    vi.stubEnv("SKOOB_DESKTOP_SHELL", "1");
    for (const path of ["/create", "/index.html", "/site/docs"]) {
      const response = await app.request(path);
      const csp = response.headers.get("content-security-policy")!;
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/u);
      expect(csp).toContain("connect-src 'self'");
      expect(csp.split("; ")).toContain("frame-src 'self' blob: skoob:");
    }
  });

  it("serves the application, API and event stream on the same handler", async () => {
    expect(await (await app.request("/workbench/book-1")).text()).toContain("Application");
    expect(await (await app.request("/api/v1/status")).json()).toEqual({ ready: true });
    const stream = await app.request("/api/v1/events");
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(await stream.text()).toContain("event: progress");
  });

  it("allows HTTPS ranking/cover images and signed storage reads without allowing external scripts", async () => {
    const csp = (await app.request("/create")).headers.get("content-security-policy")!;
    const directives = csp.split("; ");
    expect(directives).toContain("img-src 'self' data: blob: https:");
    expect(directives.find(value => value.startsWith("connect-src "))).toContain("https://files.skoob.cc");
    expect(directives).toContain("script-src 'self'");
  });

  it.each(["/site/docs", "/site/docs/", "/site/docs/index.html"])("retains prerendered route %s", async (path) => {
    const response = await app.request(path);
    expect(await response.text()).toContain("SEO documentation");
    expect(response.headers.get("cache-control")).toBe("no-cache");
  });

  it("serves SEO files and immutable assets with their original content types", async () => {
    expect(await (await app.request("/robots.txt")).text()).toBe("User-agent: *");
    const asset = await app.request("/assets/index-123.js");
    expect(asset.headers.get("content-type")).toContain("application/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
  });

  it("serves the existing WebM brand animation as video", async () => {
    await writeFile(join(root, "web/flame.webm"), new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]));
    const video = await app.request("/flame.webm");
    expect(video.status).toBe(200);
    expect(video.headers.get("content-type")).toBe("video/webm");
    expect([...new Uint8Array(await video.arrayBuffer())]).toEqual([0x1a, 0x45, 0xdf, 0xa3]);
  });

  it("下发的 CSP 覆盖页面与资产（T0 加固：真实页面 CSP 由后端响应头承载）", async () => {
    // 本地 Web 和云端静态资源共用 HTTP 响应策略。
    const page = await app.request("/workbench/book-1");
    const asset = await app.request("/assets/index-123.js");
    for (const response of [page, asset]) {
      const csp = response.headers.get("content-security-policy");
      expect(csp).toBeTruthy();
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self' https://skoob.cc https://gaotk.com");
      expect(csp).toContain("object-src 'none'");
    }
    expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each(["/api", "/api/missing", "/api/v1/missing", "/assets/missing.js", "/assets/missing", "/missing.txt", "/link.txt", "/%2e%2e%2fsecret.txt", "/%ZZ"])
    ("never falls back to HTML for missing/private path %s", async (path) => {
      expect((await app.request(path)).status).toBe(404);
    });
});

describe("cloud website serves the full SPA alongside SEO snapshots", () => {
  let root: string;
  let app: Hono;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "skoob-web-cloud-"));
    await mkdir(join(root, "web/site/docs"), { recursive: true });
    await mkdir(join(root, "web/assets"), { recursive: true });
    await writeFile(join(root, "web/index.html"), "<main>Website SPA</main>");
    await writeFile(join(root, "web/site/index.html"), "<main>SEO home</main>");
    await writeFile(join(root, "web/site/docs/index.html"), "<main>SEO documentation</main>");
    await writeFile(join(root, "web/assets/index-123.js"), "export const app = true;");
    app = new Hono();
    app.get("/api/v1/health", (c) => c.json({ ok: true }));
    await registerWebStatic(app, join(root, "web"));
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it.each(["/", "/resources", "/tasks", "/knowledge-graph", "/pricing", "/site/connect", "/site/docs/usage"])
    ("serves the website SPA for official route %s", async (path) => {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Website SPA");
      expect(response.headers.get("content-security-policy")?.split("; ")).toContain("frame-src 'self' blob: skoob:");
    });

  it.each(["/create", "/workbench/book-1", "/library", "/agents", "/settings"])
    ("falls back to the SPA for workbench route %s (web version open to logged-in users)", async (path) => {
      const response = await app.request(path);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("Website SPA");
    });

  it("keeps SEO snapshots, assets and API on the same handler", async () => {
    expect(await (await app.request("/site/docs")).text()).toContain("SEO documentation");
    const home = await app.request("/site");
    expect(await home.text()).toContain("SEO home");
    expect(home.headers.get("content-security-policy")?.split("; ")).toContain("frame-src 'self' blob: skoob:");
    expect((await app.request("/assets/index-123.js")).status).toBe(200);
    expect(await (await app.request("/api/v1/health")).json()).toEqual({ ok: true });
    expect((await app.request("/api/v1/missing")).status).toBe(404);
  });
});
