import base from "./vitest.config";

// These tests use mocks or direct in-memory PGlite; no database service is started.
export default {
  ...base,
  test: {
    ...base.test,
    globalSetup: [],
    setupFiles: [],
    include: [
      "src/__tests__/work-team-*.test.ts",
      "src/__tests__/general-agent-run-input.test.ts",
      "src/__tests__/agent-media-*.test.ts",
      "src/__tests__/agent-sync-identity.test.ts",
      "src/__tests__/novel-kb-tools.test.ts",
      "src/__tests__/kb-qa.test.ts",
      "src/__tests__/cover-agent-media-preservation.test.ts",
      "src/__tests__/production-*.test.ts",
      "src/__tests__/skill-taxonomy.test.ts",
      "src/__tests__/agent-session-skill-freeze.test.ts",
      "src/__tests__/external-skill-loader.test.ts",
    ],
  },
};
