import { isMainThread } from "node:worker_threads";
import { localInference } from "./inference-client.js";
import { localInferenceCacheDirectory } from "./inference-cache.js";

export const TIANWANG_EMBEDDING_MODEL = "Xenova/bge-m3";
export const TIANWANG_EMBEDDING_DIMENSIONS = 1024;
export const TIANWANG_EMBEDDING_BATCH_SIZE = 16;

type EmbeddingPipeline = (texts: string[]) => Promise<Array<Float32Array | number[]>>;
type PipelineFactory = () => Promise<EmbeddingPipeline>;

export interface TianwangEmbedder {
  readonly modelId: string;
  readonly dimensions: number;
  /** Actual mode, not the configured model name. Missing means an unverified external adapter. */
  readonly runtime?: { readonly mode: "unloaded" | "semantic" | "hash"; readonly modelId: string; readonly dimensions: number };
  embed(texts: ReadonlyArray<string>, options?: { readonly signal?: AbortSignal }): Promise<number[][]>;
}

async function defaultPipelineFactory(modelId: string, dimensions: number, onHash: () => void): Promise<EmbeddingPipeline> {
  try {
    const { pipeline } = await import("@xenova/transformers");
    const extractor = await pipeline("feature-extraction", modelId, { quantized: true, cache_dir: localInferenceCacheDirectory() });
    return async (texts: string[]) => {
      const output = await extractor(texts, { pooling: "cls", normalize: true });
      return output.tolist() as number[][];
    };
  } catch (error) {
    onHash();
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[tianwang] local embedding model ${modelId} unavailable (${message}); ` +
      `falling back to deterministic hash embeddings. ` +
      `Set SKOOB_EMBEDDING_BASE_URL/SKOOB_EMBEDDING_MODEL to restore semantic embeddings.`,
    );
    return async (texts: string[]) => texts.map((text) => deterministicHashEmbedding(text, dimensions));
  }
}

function deterministicHashEmbedding(text: string, dimensions: number): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = text.toLocaleLowerCase().replace(/\s+/gu, "").split("");
  for (let index = 0; index < tokens.length; index += 1) {
    const gram = index + 1 < tokens.length ? `${tokens[index]}${tokens[index + 1]}` : (tokens[index] ?? "");
    let hash = 2166136261;
    for (let position = 0; position < gram.length; position += 1) {
      hash ^= gram.charCodeAt(position);
      hash = Math.imul(hash, 16777619);
    }
    const slot = (hash >>> 0) === 0 ? 0 : (hash >>> 0) % dimensions;
    vector[slot] = (vector[slot] ?? 0) + 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
}

export function createTianwangEmbedder(options?: {
  readonly modelId?: string;
  readonly dimensions?: number;
  readonly pipelineFactory?: PipelineFactory;
}): TianwangEmbedder {
  const modelId = options?.modelId ?? TIANWANG_EMBEDDING_MODEL;
  const dimensions = options?.dimensions ?? TIANWANG_EMBEDDING_DIMENSIONS;
  let runtime: NonNullable<TianwangEmbedder["runtime"]> = { mode: "unloaded", modelId, dimensions };
  let cached: Promise<EmbeddingPipeline> | undefined;
  const resolvePipeline = (): Promise<EmbeddingPipeline> => {
    cached ??= (options?.pipelineFactory ?? (() => defaultPipelineFactory(modelId, dimensions, () => {
      runtime = { mode: "hash", modelId: "character-bigram-hash-v1", dimensions };
    })))().then(instance => {
      if (runtime.mode !== "hash") runtime = { mode: "semantic", modelId, dimensions };
      return instance;
    }).catch(error => { cached = undefined; throw error; });
    return cached;
  };
  return {
    modelId,
    dimensions,
    get runtime() { return runtime; },
    async embed(texts, request) {
      request?.signal?.throwIfAborted();
      if (texts.length === 0) return [];
      if (isMainThread && !options?.pipelineFactory) {
        const result = await localInference.request({ kind: "embed", modelId, dimensions, texts: [...texts] }, request);
        if (result.runtime) runtime = result.runtime;
        return result.vectors!;
      }
      const instance = await resolvePipeline();
      const vectors: number[][] = [];
      for (let start = 0; start < texts.length; start += TIANWANG_EMBEDDING_BATCH_SIZE) {
        const batch = texts.slice(start, start + TIANWANG_EMBEDDING_BATCH_SIZE);
        for (const vector of await instance([...batch])) vectors.push(Array.from(vector));
      }
      return vectors;
    },
  };
}
