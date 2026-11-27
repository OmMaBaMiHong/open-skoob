import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    environmentOptions: {
      jsdom: {
        // jsdom 对 opaque origin（about:blank）不提供 localStorage——
        // 组件与 hook 大量使用 localStorage 存模型选择等窗口级状态。
        url: "http://localhost:5173",
      },
    },
  },
});
