import { vi } from "vitest";

// Same global stub as core's vitest setup: `@skoob/core`'s barrel value-imports
// `@skoob/tianwang`, whose hybrid engine eagerly loads `@xenova/transformers`
// and its absent native `sharp` binding, crashing test collection.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
}));
