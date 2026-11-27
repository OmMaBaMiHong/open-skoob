import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

/**
 * 后端源地址 —— 开发期默认值。
 *
 * **这里不再配 proxy。** 前端直连后端，理由：
 *   1. 代理只在 `vite dev` 下存在；`vite build` 出来的静态站点没有代理，
 *      一部署就是满屏 404 —— 那样的前端不叫"独立运行"。
 *   2. 后端地址藏在构建配置里，换环境要改代码重新构建。
 *   3. 同源假象把 CORS / cookie / SSE 凭证这些真实问题全糊住了，
 *      开发期一路顺，上线才一次性爆出来。
 *
 * 运行期优先读 `VITE_API_BASE_URL`（见 src/lib/api-origin.ts），
 * 未配置时，开发服务直连本机 API；生产构建默认同源，避免请求访问者的电脑。
 */
export default defineConfig(({ command }) => ({
  root: path.resolve(__dirname),
  plugins: [react()],
  define: {
    __SKOOB_PLATFORM__: JSON.stringify(process.env.SKOOB_WEB_MODE === "website"),
    __API_ORIGIN__: JSON.stringify(process.env.SKOOB_API_ORIGIN ?? (command === "serve" ? "http://127.0.0.1:4579" : "")),
    // 浏览器无 process：React 等依赖的 process.env.NODE_ENV 分支在构建期固化。
    "process.env.NODE_ENV": JSON.stringify(command === "build" ? "production" : "development"),
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@skoob/core/model-error": path.resolve(__dirname, "../core/src/llm/model-error.ts"),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // 前端产物随客户端安装包分发：不开 sourcemap（默认即是 false，显式写死防患——
    // 泄露源码映射对分发件没有调试价值，只扩大逆向面）
    sourcemap: false,
  },
  server: {
    port: 9002,
    strictPort: true,
    host: true,
  },
  preview: {
    port: 9002,
    strictPort: true,
    host: true,
  },
}));
