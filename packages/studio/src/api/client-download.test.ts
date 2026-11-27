import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerClientDownload } from "./client-download.js";

describe("client package direct download", () => {
  let dir: string;
  let app: Hono;
  let previousDir: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "skoob-client-dl-"));
    previousDir = process.env.SKOOB_DESKTOP_DOWNLOADS_DIR;
    process.env.SKOOB_DESKTOP_DOWNLOADS_DIR = dir;
    app = new Hono();
    registerClientDownload(app);
  });
  afterEach(async () => {
    if (previousDir === undefined) delete process.env.SKOOB_DESKTOP_DOWNLOADS_DIR;
    else process.env.SKOOB_DESKTOP_DOWNLOADS_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });

  it("streams the newest desktop package as an attachment", async () => {
    await writeFile(join(dir, "Open-Skoob_0.2.2_aarch64.dmg"), "old");
    await writeFile(join(dir, "Open-Skoob_0.2.3_aarch64.dmg"), "package-bytes");
    const response = await app.request("/downloads/client");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="Open-Skoob_0.2.3_aarch64.dmg"');
    expect(response.headers.get("content-length")).toBe(String("package-bytes".length));
    expect(await response.text()).toBe("package-bytes");
  });

  it("falls back to the published mirror when no local package exists", async () => {
    const response = await app.request("/downloads/client");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://files.skoob.cc/skoob-downloads/desktop/v0.2.3/Open-Skoob_0.2.3_aarch64.dmg");
  });

  it("serves the newest Windows installer without choosing a macOS disk image", async () => {
    await writeFile(join(dir, "Open-Skoob_0.2.9_x64_en-US.msi"), "old");
    await writeFile(join(dir, "焚诀_0.2.10_x64-setup.exe"), "windows");
    await writeFile(join(dir, "Open-Skoob_0.3.0_aarch64.dmg"), "macOS");
    const response = await app.request("/downloads/client", { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-msdownload");
    expect(response.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(await response.text()).toBe("windows");
  });

  it("reports Windows unavailable when only a macOS package exists", async () => {
    await writeFile(join(dir, "Open-Skoob_0.3.0_aarch64.dmg"), "macOS");
    const response = await app.request("/downloads/client", { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: "NO_RELEASE" });
  });

  it("redirects the legacy /download address straight to the package", async () => {
    const response = await app.request("/download");
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/downloads/client");
  });
});
