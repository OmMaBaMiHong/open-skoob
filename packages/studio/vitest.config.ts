import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@skoob/web-research": resolve(__dirname, "../web-research/src/index.ts"),
      "@skoob/memory/optional-read": resolve(__dirname, "../memory/src/optional-read.ts"),
      "@skoob/memory/book-recall": resolve(__dirname, "../memory/src/book-recall.ts"),
      "@skoob/memory/fact-sync": resolve(__dirname, "../memory/src/fact-sync.ts"),
      "@skoob/memory/novel-knowledge": resolve(__dirname, "../memory/src/novel-knowledge.ts"),
      "@skoob/memory/context": resolve(__dirname, "../memory/src/context/index.ts"),
      "@skoob/memory/decisions": resolve(__dirname, "../memory/src/decisions/index.ts"),
      "@skoob/memory/eval": resolve(__dirname, "../memory/src/eval/index.ts"),
      "@skoob/memory/native": resolve(__dirname, "../memory/src/native/index.ts"),
      "@skoob/memory/contracts": resolve(__dirname, "../memory/src/contracts.ts"),
      "@skoob/memory/projection": resolve(__dirname, "../memory/src/projection.ts"),
      "@skoob/memory/storage/agent-memory-store": resolve(__dirname, "../memory/src/storage/agent-memory-store.ts"),
      "@skoob/memory/maintenance-worker": resolve(__dirname, "../memory/src/maintenance-worker.ts"),
      "@skoob/memory/storage/narrative-store": resolve(__dirname, "../memory/src/storage/narrative-store.ts"),
      "@skoob/memory/narrative-memory": resolve(__dirname, "../memory/src/narrative-memory.ts"),
      "@skoob/memory/narrative-hooks": resolve(__dirname, "../memory/src/narrative-hooks.ts"),
      "@skoob/memory/narrative-retrieval": resolve(__dirname, "../memory/src/narrative-retrieval.ts"),
      "@skoob/memory/simulation/chat-memory": resolve(__dirname, "../memory/src/simulation/chat-memory.ts"),
      "@skoob/memory/simulation/message-types": resolve(__dirname, "../memory/src/simulation/message-types.ts"),
      "@skoob/memory/simulation/observation-context": resolve(__dirname, "../memory/src/simulation/observation-context.ts"),
      "@skoob/memory/simulation/round-memory": resolve(__dirname, "../memory/src/simulation/round-memory.ts"),
      "@skoob/memory": resolve(__dirname, "../memory/src/index.ts"),

      "@": resolve(__dirname, "src"),
      // Subpath aliases must precede the bare package alias: a string alias also
      // matches `<key>/...`, so the bare entry would otherwise swallow these.
      // The app/build resolves these subpaths via core's package.json "exports"
      // (browser-safe, zod-only); tests resolve them to source like the bare pkg.
      "@skoob/core/interactive-film/evaluator": resolve(__dirname, "../core/src/interactive-film/evaluator.ts"),
      "@skoob/core/interactive-film/graph-schema": resolve(__dirname, "../core/src/interactive-film/graph-schema.ts"),
      "@skoob/core/creation-strategies": resolve(__dirname, "../core/src/creation-loop/creation-strategies.ts"),
      "@skoob/core/creation-loop/step-labels": resolve(__dirname, "../core/src/creation-loop/step-labels.ts"),
      "@skoob/core/general-agent": resolve(__dirname, "../core/src/agent/general/contracts.ts"),
      // 事件日志迁到 Postgres 后 studio 侧要用 requirePool；不加这条，
      // 裸包名 alias 会把 `@skoob/core/db` 一起吞掉，整份用例在收集阶段就崩。
      "@skoob/core/creative-styles/creative-styles": resolve(__dirname, "../core/src/creative-styles/creative-styles.ts"),
      "@skoob/core/production/media-contracts": resolve(__dirname, "../core/src/production/media-contracts.ts"),
      "@skoob/core/model-error": resolve(__dirname, "../core/src/llm/model-error.ts"),
      "@skoob/core/llm/rental-video-service": resolve(__dirname, "../core/src/llm/rental-video-service.ts"),
      "@skoob/core/db": resolve(__dirname, "../core/src/db/index.ts"),
      "@skoob/core": resolve(__dirname, "../core/src/index.ts"),
      "@skoob/tianmo": resolve(__dirname, "../engines/tianmo/src/index.ts"),
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    fileParallelism: false,
    globalSetup: ["./vitest.global-setup.ts"],
    setupFiles: ["./vitest.setup.ts"],
    // server.ts is large enough that first-load esbuild transforms can exceed
    // Vitest's default 5s timeout on a cold full-suite run.
    testTimeout: 30_000,
  },
});
