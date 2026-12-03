import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type StudioEnv = Record<string, string | undefined>;

/** Service ownership is independent of the choice of local database adapter. */
export function isLocalService(env: StudioEnv = process.env): boolean {
  return env.SKOOB_ROLE === "client" || env.SKOOB_ROLE === "local" || env.SKOOB_RUNTIME === "local";
}

/** 客户端形态统一收口：角色定 client，云源两键合一。 */
export function configureLocalService(env: StudioEnv = process.env): void {
  env.SKOOB_ROLE = "client";
  env.SKOOB_CLOUD_ORIGIN = resolveCloudOrigin(env) ?? "";
  env.SKOOB_TIANWANG_ORIGIN = env.SKOOB_CLOUD_ORIGIN;
}

/**
 * 云源唯一开关（2026-11-19 用户裁决：要么全云端、要么全本地，不允许各路由各自默认）。
 * 平台形态不连云；客户端读 SKOOB_CLOUD_ORIGIN（兼容旧 SKOOB_TIANWANG_ORIGIN）。
 * 显式空串/none/self = 本地模式（平台数据本机服务，可能为空，属正常）；
 * 两键都未设置才回开发默认生产地址。代理层与模板层共用此解析。
 */
export function resolveCloudOrigin(env: StudioEnv = process.env): string | null {
  if (env.SKOOB_ROLE === "platform") return null;
  const configured = env.SKOOB_CLOUD_ORIGIN ?? env.SKOOB_TIANWANG_ORIGIN;
  const raw = (configured ?? "").trim();
  if (configured !== undefined && (!raw || raw === "none" || raw === "self")) return null;
  const developmentDefault = isLocalService(env) || !["production", "test"].includes(env.NODE_ENV ?? "") ? "https://skoob.cc" : "";
  const value = raw || developmentDefault;
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) throw new Error("SKOOB_CLOUD_ORIGIN 必须是 https 或本机回环");
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid SKOOB_CLOUD_ORIGIN");
  return url.origin;
}

export function resolveStudioPort(env: StudioEnv): number {
  const port = Number(env.SKOOB_STUDIO_PORT ?? (env.SKOOB_SERVE_WEB === "1" ? "9002" : "4579"));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SKOOB_STUDIO_PORT");
  return port;
}

/** Unified distribution serves the current Web build, never the retired Studio UI. */
export function resolveStudioWebRoot(input: {
  readonly env: StudioEnv;
  readonly studioRoot: string;
}): string | undefined {
  if (input.env.SKOOB_SERVE_WEB !== "1") return undefined;
  if (input.env.SKOOB_AGENT_PREVIEW_ORIGIN || input.env.SKOOB_AGENT_APP_ORIGIN) {
    throw new Error("Unified Skoob does not start the separate agent preview listener. Remove SKOOB_AGENT_PREVIEW_ORIGIN and SKOOB_AGENT_APP_ORIGIN; writing, deconstruction and chat do not require it.");
  }
  if (input.env.SKOOB_SERVE_LEGACY_UI === "1") {
    throw new Error("SKOOB_SERVE_WEB cannot be combined with SKOOB_SERVE_LEGACY_UI");
  }
  return resolve(input.studioRoot, "../web/dist");
}

export function resolveStudioProjectRoot(input: {
  readonly argv: readonly string[];
  readonly env: StudioEnv;
  readonly cwd: string;
}): string {
  return resolve(
    input.cwd,
    input.argv[2] ?? input.env.SKOOB_PROJECT_ROOT ?? input.cwd,
  );
}

/**
 * 数据目录：**运行时产物**的落点（上传件、仿真产物、任务快照…）。
 *
 * 为什么不能直接用 projectRoot——那是**代码目录**：
 *
 *   - 容器化部署时它常常是只读的，往里写直接崩；
 *   - 把用户上传的书、仿真产物写进代码仓库，git status 会一片红，
 *     构建还会把运行时脏数据一起打进镜像；
 *   - 也没法单独挂数据卷、单独做备份策略。
 *
 * 未配 `SKOOB_DATA_DIR` 时回落到 `projectRoot/.skoob`——保持现有行为，
 * 不破坏任何人当前的本地环境。配了就完全独立出去（相对路径按 projectRoot 解析）。
 */
export function resolveStudioDataRoot(input: {
  readonly projectRoot: string;
  readonly env: StudioEnv;
}): string {
  const configured = input.env.SKOOB_DATA_DIR?.trim();
  return configured ? resolve(input.projectRoot, configured) : join(input.projectRoot, ".skoob");
}

/** 项目级 .env 路径(skoob 项目目录,与 docker-compose.yml 同源)。 */
export function projectEnvPath(projectRoot: string): string {
  const rootEnv = join(projectRoot, ".env");
  return existsSync(rootEnv) ? rootEnv : join(projectRoot, "packages", "skoob", ".env");
}

/**
 * 启动时把项目级 .env 加载进 process.env(仅当该变量未被环境设置时)。
 * 用途:Neo4j 等本地依赖凭证——服务重启不依赖手工 export,避免空密码连不上库。
 */
export function loadProjectEnvFile(projectRoot: string): void {
  const envPath = projectEnvPath(projectRoot);
  if (!existsSync(envPath)) return;
  let raw: string;
  try {
    raw = readFileSync(envPath, "utf-8");
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
