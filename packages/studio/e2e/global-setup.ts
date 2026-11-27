import { execSync } from "child_process";
import { fileURLToPath } from "url";
import path from "path";

/**
 * Rebuild @skoob/core before E2E tests start.
 *
 * The E2E API server (tsx watch src/api/index.ts) imports core via the npm
 * workspace symlink, which resolves to packages/skoob/core/dist/index.js — the
 * compiled output, not the TypeScript source.  If dist/ is stale the server
 * runs old code regardless of what the TypeScript sources say, causing
 * otherwise-correct agent logic (e.g. the terminalToolResultTail guard) to be
 * silently absent at runtime.
 *
 * Rebuilding here ensures the dist is always fresh before tests run.
 */
export default function globalSetup(): void {
  const thisFile = fileURLToPath(import.meta.url);
  // From packages/skoob/studio/e2e, four parent segments reach the pi workspace root.
  const workspaceRoot = path.resolve(path.dirname(thisFile), "../../../../");
  execSync("npm --prefix packages/skoob/core run build", {
    cwd: workspaceRoot,
    stdio: "inherit",
  });
}
