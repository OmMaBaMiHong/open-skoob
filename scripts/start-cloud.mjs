/**
 * 云端统一进程入口（2026-11-20）：完整业务装配 + 官网静态，工作台 Web 入口静默。
 * 开发源码直跑 9292（SKOOB_PLATFORM_PORT 可改）；生产由 compose/nginx 对外 443 收口。
 * 客户端形态仍是 `pnpm start`（9002 单进程统一服务），两形态共用同一套 studio/web 代码。
 */
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const envFile = new URL("../.env", import.meta.url);
if (existsSync(envFile)) loadEnvFile(envFile);
process.env.SKOOB_ROLE = "platform";
delete process.env.SKOOB_RUNTIME;
const { startCloudWebsite } = await import("../packages/studio/dist/api/server.js");
// 官网形态是独立构建产物（__SKOOB_PLATFORM__ 构建期固化），与客户端 dist 并存互不覆盖。
const webRoot = fileURLToPath(new URL("../packages/web/dist-platform", import.meta.url));
if (!existsSync(webRoot)) {
  throw new Error("packages/web/dist-platform 不存在：先运行 pnpm build:platform");
}
await startCloudWebsite({
  projectRoot: process.env.SKOOB_PROJECT_ROOT || fileURLToPath(new URL("../", import.meta.url)),
  webRoot,
});
