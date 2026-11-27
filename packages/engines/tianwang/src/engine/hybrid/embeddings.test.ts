import { describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createTianwangEmbedder, TIANWANG_EMBEDDING_DIMENSIONS, TIANWANG_EMBEDDING_MODEL } from "./embeddings.js";
import { createTianwangReranker, TIANWANG_RERANKER_MODEL } from "./reranker.js";

// Exercise the worker-side model logic without downloading a model in unit tests.
vi.mock("node:worker_threads", async importOriginal => ({
  ...await importOriginal<typeof import("node:worker_threads")>(), isMainThread: false,
}));

// Unit tests inject pipeline factories and never call the real transformers.js
// pipelines. The real module is mocked out because importing it eagerly loads
// `sharp`, whose native binding is absent when dependencies are installed with
// --ignore-scripts.
const modelLoad = vi.hoisted(() => ({ pipeline: vi.fn(async () => {
    throw new Error("unit tests must inject pipelineFactory");
  }), tokenizer: vi.fn(async () => {
    throw new Error("unit tests must inject pipelineFactory");
  }), classifier: vi.fn(async () => {
    throw new Error("unit tests must inject pipelineFactory");
  }) }));
vi.mock("@xenova/transformers", () => ({ pipeline: modelLoad.pipeline,
  AutoTokenizer: { from_pretrained: modelLoad.tokenizer }, AutoModelForSequenceClassification: { from_pretrained: modelLoad.classifier } }));

it("loads local embedding and reranker files into the existing persistent app data cache", async () => {
  vi.clearAllMocks();
  vi.stubEnv("SKOOB_DATA_DIR", "/persistent-skoob-data");
  try {
    await createTianwangEmbedder().embed(["同盟"]);
    await expect(createTianwangReranker().rerank("同盟", ["结盟"])).rejects.toThrow("unit tests must inject pipelineFactory");
    const cache_dir = join("/persistent-skoob-data", "cache", "transformers");
    expect(modelLoad.pipeline).toHaveBeenCalledWith("feature-extraction", TIANWANG_EMBEDDING_MODEL, { quantized: true, cache_dir });
    expect(modelLoad.tokenizer).toHaveBeenCalledWith(TIANWANG_RERANKER_MODEL, { cache_dir });
  } finally { vi.unstubAllEnvs(); }
});

describe("createTianwangEmbedder", () => {
  it("reports hash fallback instead of advertising semantic vectors", async () => {
    const embedder = createTianwangEmbedder();
    await embedder.embed(["同盟"]);
    expect((embedder as any).runtime).toMatchObject({ mode: "hash", modelId: "character-bigram-hash-v1" });
  });
  it("reports the loaded semantic model and shares concurrent initialization", async () => {
    const factory = vi.fn(async () => async (texts: string[]) => texts.map(() => [1, 0]));
    const embedder = createTianwangEmbedder({ dimensions: 2, modelId: "test-semantic", pipelineFactory: factory });
    await Promise.all([embedder.embed(["结盟"]), embedder.embed(["同盟"])]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect((embedder as any).runtime).toEqual({ mode: "semantic", modelId: "test-semantic", dimensions: 2 });
  });
  it("embeds texts through the injected pipeline factory", async () => {
    const calls: string[] = [];
    const embedder = createTianwangEmbedder({
      pipelineFactory: async () => async (texts: string[]) => {
        calls.push(...texts);
        return texts.map(() => new Array(TIANWANG_EMBEDDING_DIMENSIONS).fill(0.5));
      },
    });
    const vectors = await embedder.embed(["甲", "乙"]);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(TIANWANG_EMBEDDING_DIMENSIONS);
    expect(calls).toEqual(["甲", "乙"]);
    expect(TIANWANG_EMBEDDING_MODEL).toContain("bge-m3");
  });
});

describe("createTianwangReranker", () => {
  it("does not reload an unavailable local model on every vocabulary term", async()=>{
    const factory=vi.fn(async()=>{throw new Error("local model missing");});
    const reranker=createTianwangReranker({pipelineFactory:factory});
    await expect(reranker.rerank("同盟",["结盟"])).rejects.toThrow("local model missing");
    await expect(reranker.rerank("帮助",["协助"])).rejects.toThrow("local model missing");
    expect(factory).toHaveBeenCalledTimes(1);
  });
  it("scores query/text pairs through the injected pipeline factory", async () => {
    const reranker = createTianwangReranker({
      pipelineFactory: async () => async (pairs) => pairs.map((_: unknown, index: number) => index),
    });
    const scores = await reranker.rerank("问", ["答一", "答二"]);
    expect(scores).toEqual([0, 1]);
    expect(TIANWANG_RERANKER_MODEL).toContain("bge-reranker");
  });
});
