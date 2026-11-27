import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// Bundled clients always request this Skoob process, regardless of a developer's
// separate-API environment settings. The application uses the shared in-process runtime.
const env = { ...process.env, SKOOB_API_ORIGIN: "", VITE_API_BASE_URL: "" };
for (const [command, args] of [
  ["pnpm", ["-r", "--filter", "@skoob/studio...", "--filter", "@skoob/studio-v2...", "build"]],
  [process.execPath, ["packages/web/scripts/apply-prerendered.mjs"]],
]) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
