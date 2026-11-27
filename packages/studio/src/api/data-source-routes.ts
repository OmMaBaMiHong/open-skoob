import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fork, type ChildProcess } from "node:child_process";
import type { Hono } from "hono";
import { isAdminRequest, platformAdminOnly } from "./auth-context.js";
import { openDataSourceTunnel } from "./data-source-tunnel.js";
import { dataSourcePort, onlineDataSourceEnv } from "./data-source-profile.js";

/** Development-only controller. Production and ordinary self-hosted installs
 * do not expose it. Both destinations are loopback hosts running this build. */
export function registerDataSourceRoutes(app: Hono, root: string): void {
  if (process.env.SKOOB_DEV_DATA_SOURCES !== "1") return;
  const profilePath = join(root, ".env.data-source.online");
  let child: ChildProcess | undefined;
  let starting: Promise<void> | undefined;
  let closeTunnel: (() => Promise<void>) | undefined;
  let state: "stopped" | "starting" | "ready" | "failed" = "stopped";
  const currentState = () => state;
  const source = process.env.SKOOB_DATA_SOURCE === "online" ? "online" : "local";
  app.get("/api/v1/dev/data-source", async c => {
    if (!(await isAdminRequest(c))) return c.json({ enabled: false });
    return c.json({ enabled: true, source, execution: "local", pid: process.pid,
      localPort: dataSourcePort("local", process.env), onlinePort: dataSourcePort("online", process.env),
      onlineConfigured: existsSync(profilePath), onlineState: source === "online" ? "ready" : state });
  });
  app.post("/api/v1/dev/data-source/online", platformAdminOnly, async c => {
    if (source === "online" || state === "ready") return c.json({ state: "ready" });
    if (starting || state === "starting") return c.json({ state: "starting" }, 202);
    let env: NodeJS.ProcessEnv;
    let raw: string;
    try { raw = await readFile(profilePath, "utf8"); env = onlineDataSourceEnv(raw, process.env, root); }
    catch (error) {
      const message = (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "尚未配置线上数据源：.env.data-source.online" : (error as Error).message;
      return c.json({ error: { message } }, 400);
    }
    // The profile read above yields; another request may have started it.
    if (starting || currentState() === "starting") return c.json({ state: "starting" }, 202);
    if (currentState() === "ready") return c.json({ state: "ready" });
    state = "starting";
    // Never pass credentials or database URLs to the browser or command line.
    starting = Promise.resolve().then(async () => {
      closeTunnel = await openDataSourceTunnel(raw, root);
      child = fork(new URL("./index.js", import.meta.url), [], { env, cwd: root, stdio: ["ignore", "inherit", "inherit", "ipc"] });
      child.on("message", value => {
        if (value && typeof value === "object" && "event" in value && value.event === "ready") state = "ready";
      });
      child.once("error", () => { state = "failed"; });
      child.once("exit", () => { state = "failed"; child = undefined; void closeTunnel?.(); closeTunnel = undefined; });
    }).catch(error => { state = "failed"; console.warn("[data-source] local runtime startup:", error.message); void closeTunnel?.(); closeTunnel = undefined; }).finally(() => { starting = undefined; });
    // Return immediately; startup and SSH connection are observed by status polling.
    return c.json({ state }, 202);
  });
  // Normal process shutdown gives the same checkpoint/drain path to the child.
  const stop = () => child?.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
