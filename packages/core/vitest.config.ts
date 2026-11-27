import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: { alias: {
      "@skoob/memory/optional-read": resolve(__dirname, "../memory/src/optional-read.ts"),
      "@skoob/memory/book-recall": resolve(__dirname, "../memory/src/book-recall.ts"),
      "@skoob/memory/fact-sync": resolve(__dirname, "../memory/src/fact-sync.ts"),
      "@skoob/memory/decisions": resolve(__dirname, "../memory/src/decisions/index.ts"),
      "@skoob/memory/eval": resolve(__dirname, "../memory/src/eval/index.ts"),
      "@skoob/memory/novel-knowledge": resolve(__dirname, "../memory/src/novel-knowledge.ts"),
      "@skoob/memory/context": resolve(__dirname, "../memory/src/context/index.ts"),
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
  } },
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    globalSetup: ["./vitest.global-setup.ts"],
    setupFiles: ["./vitest.setup.ts"],
    // Some pipeline-runner tests can approach Vitest's default 5s timeout
    // under full parallel runs; keep this high enough to avoid false kills.
    testTimeout: 30_000,
  },
});
