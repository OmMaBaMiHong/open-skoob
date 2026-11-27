import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const envFile = fileURLToPath(new URL("../.env", import.meta.url));
if (existsSync(envFile)) loadEnvFile(envFile);
process.env.SKOOB_SERVE_WEB = "1";
process.env.SKOOB_STUDIO_PORT = "9002";
process.env.SKOOB_PROJECT_ROOT ??= root;
const entry = new URL("../packages/studio/dist/api/index.js", import.meta.url);
if (!existsSync(entry)) throw new Error("Skoob build is missing. Run 'pnpm build:app' first.");
// Runtime, memory and web research execute within the Skoob Node host.
await import(entry.href);
