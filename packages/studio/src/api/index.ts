import { studioProcessRole } from "./process-role.js";
import { startStudioServer } from "./server.js";
import { resolve, join, dirname } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { dataSourceEnv } from "./data-source-profile.js";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadProjectEnvFile, resolveStudioPort, resolveStudioProjectRoot, resolveStudioWebRoot } from "./runtime-env.js";
import { isLocalRuntime, listenForShellStop, prepareLocalRuntime } from "./local-runtime.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const root = resolveStudioProjectRoot({ argv: process.argv, env: process.env, cwd: process.cwd() });
// 项目级 .env(Neo4j 凭证等):服务启动即加载,重启不依赖手工 export。
if (process.env.SKOOB_DATA_SOURCE !== "online") loadProjectEnvFile(root);
if (process.env.SKOOB_DEV_DATA_SOURCES === "1" && process.env.SKOOB_DATA_SOURCE !== "online") {
  const env = dataSourceEnv("local", readFileSync(join(root, ".env.data-source.local"), "utf8"), process.env, root);
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
}
// 实际服务入口不允许测试身份模拟；历史调试开关已不参与认证。
if (process.env.VITEST) throw new Error("API 服务不能在 Vitest 身份模拟环境中启动。");
if (process.env.SKOOB_AUTH_TRUST_HEADER === "1") {
  console.warn("[auth] SKOOB_AUTH_TRUST_HEADER 已停用，所有请求将验证真实中转站令牌。");
}
const port = resolveStudioPort(process.env);

// `pnpm start` and the unified image serve the current Web build on the API port.
// Explicit API-only/legacy starts remain available for previous release rollback.
const serveLegacyUi = process.env.SKOOB_SERVE_LEGACY_UI === "1";
const studioRoot = resolve(__dirname, "../..");
const distDir = join(studioRoot, "dist");
const webRoot = studioProcessRole() === "worker" ? undefined : resolveStudioWebRoot({ env: process.env, studioRoot });

if (webRoot && !existsSync(join(webRoot, "index.html"))) {
  throw new Error("Skoob Web build is missing. Run 'pnpm build:app' before 'pnpm start'.");
}

if (serveLegacyUi && !existsSync(join(distDir, "index.html"))) {
  console.log("Building legacy frontend...");
  try {
    execSync("npx vite build", { cwd: studioRoot, stdio: "inherit" });
  } catch {
    console.error("Failed to build legacy frontend. Run 'cd packages/studio && pnpm build' manually.");
    process.exit(1);
  }
}

const staticDir = webRoot ?? (serveLegacyUi ? distDir : undefined);
// 本地客户端：先起内嵌库，服务的数据库自检和后续所有连接都指向它。
if (isLocalRuntime()) { await prepareLocalRuntime(root); listenForShellStop(); }
startStudioServer(root, port, staticDir ? { staticDir } : {}).catch((e) => {
  console.error("Failed to start studio:", e);
  process.exit(1);
});
console.log(studioProcessRole() === "worker" ? "[studio] Starting background execution host" : webRoot
  ? `[studio] Skoob Web + API + SSE: http://localhost:${port}`
  : serveLegacyUi
  ? `[studio] API + 旧前端 (SKOOB_SERVE_LEGACY_UI=1)`
  : `[studio] API-only development mode; run 'pnpm start' for unified Skoob on 9002`);
