import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      // Tests resolve the workspace dependency to core sources (like studio's
      // vitest alias) so spies on `chatCompletion` share the module graph with
      // the code under test instead of hitting core's built dist.
      "@skoob/core": resolve(__dirname, "../../core/src/index.ts"),
    },
  },
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    testTimeout: 30_000,
  },
});
