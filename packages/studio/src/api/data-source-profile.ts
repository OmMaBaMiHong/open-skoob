import { parseEnv } from "node:util";
import { hostname } from "node:os";
import { resolve } from "node:path";

export type DataSourceName = "local" | "online";

const PROFILE_KEY = /^SKOOB_(DATABASE_|S3_|NEO4J_|SECRET_KEY$|SUB2API_|OAUTH_|ADMIN_EMAILS$|GAOTK_LLM_BASE$|CLOUD_ORIGIN$|ENGINE_API_BASE_URL$|ENGINE_API_KEY$|TIANWANG_ORIGIN$|TIANYAN_ORIGIN$)/;

/** Storage, identity and billing belong to one environment. Execution always
 * stays in this build, with separate pools, credentials and process caches. */
export function dataSourceEnv(source: DataSourceName, raw: string, base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const profile = parseEnv(raw);
  const required = ["SKOOB_DATABASE_URL", "SKOOB_NEO4J_URI", "SKOOB_NEO4J_USER", "SKOOB_NEO4J_PASSWORD",
    "SKOOB_S3_ENDPOINT", "SKOOB_S3_ACCESS_KEY", "SKOOB_S3_SECRET_KEY", "SKOOB_S3_BUCKET", "SKOOB_SECRET_KEY", "SKOOB_SUB2API_URL"];
  const missing = required.filter(key => !profile[key]?.trim());
  if (missing.length) throw new Error(`${source === "online" ? "线上" : "本地"}环境配置缺少：${missing.join("、")}`);
  const env = { ...base };
  // Do not accidentally read local graph/files with online SQL, or forward an
  // execution to a remote engine. A profile is a complete storage configuration.
  for (const key of Object.keys(env)) if (PROFILE_KEY.test(key)) delete env[key];
  for (const [key, value] of Object.entries(profile)) {
    if (PROFILE_KEY.test(key)) env[key] = value;
  }
  const port = dataSourcePort(source, base);
  const apiPort = source === "local" && base.SKOOB_STUDIO_PORT ? base.SKOOB_STUDIO_PORT : String(port);
  return { ...env, SKOOB_PUBLIC_BASE_URL: `http://localhost:${port}`,
    SKOOB_CLOUD_ORIGIN: `http://localhost:${port}`,
    SKOOB_ALLOWED_ORIGINS: `http://localhost:${port},http://127.0.0.1:${port}`,
    SKOOB_DEV_DATA_SOURCES: "1", SKOOB_DATA_SOURCE: source,
    SKOOB_STUDIO_PORT: apiPort, SKOOB_STUDIO_HOST: "127.0.0.1",
    SKOOB_SERVE_WEB: apiPort === String(port) ? "1" : "0", SKOOB_PROJECT_ROOT: root, SKOOB_RUNTIME: "",
    SKOOB_PROCESS_ROLE: "combined", SKOOB_DATA_DIR: source === "online" ? resolve(root, ".skoob/data-sources/online") : base.SKOOB_DATA_DIR || resolve(root, ".skoob"),
    SKOOB_EXECUTION_HOST: source === "online" ? base.SKOOB_DEV_EXECUTION_HOST || `dev:${hostname().replace(/[^a-zA-Z0-9_.:-]/g, "_")}` : base.SKOOB_EXECUTION_HOST || "shared",
    SKOOB_DEV_DATA_CHILD: source === "online" ? "1" : "",
    SKOOB_TIANWANG_ORIGIN: "", SKOOB_TIANYAN_ORIGIN: "", SKOOB_ENGINE_API_BASE_URL: "", SKOOB_ENGINE_API_KEY: "",
    SKOOB_GAOTK_LLM_BASE: profile.SKOOB_GAOTK_LLM_BASE || (source === "local" ? `${profile.SKOOB_SUB2API_URL!.replace(/\/$/, "")}/v1` : "https://lai.gaotk.com/v1"),
  };
}

export function onlineDataSourceEnv(raw: string, base: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  return dataSourceEnv("online", raw, base, root);
}

export function dataSourcePort(source: DataSourceName, env: NodeJS.ProcessEnv): number {
  return Number(source === "online" ? env.SKOOB_ONLINE_DATA_PORT || 9004 : env.SKOOB_LOCAL_DATA_PORT || 9002);
}
