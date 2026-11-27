import type { SequenceClassifierOutput } from "@xenova/transformers";
import { isMainThread } from "node:worker_threads";
import { localInference } from "./inference-client.js";
import { localInferenceCacheDirectory } from "./inference-cache.js";

export const TIANWANG_RERANKER_MODEL = "Xenova/bge-reranker-base";

type RerankPipeline = (pairs: Array<{ text: string; text_pair: string }>) => Promise<number[]>;
type PipelineFactory = () => Promise<RerankPipeline>;

export interface TianwangReranker {
  readonly modelId: string;
  rerank(query: string, texts: ReadonlyArray<string>): Promise<number[]>;
}

// bge-reranker-base is a single-logit cross-encoder (num_labels = 1), so the
// text-classification pipeline cannot be used: it never passes text pairs to
// the tokenizer, and its softmax over one logit would collapse every score to
// 1. Raw logits are ranking signals, so run tokenizer + model directly.
async function defaultPipelineFactory(modelId: string): Promise<RerankPipeline> {
  const { AutoTokenizer, AutoModelForSequenceClassification } = await import("@xenova/transformers");
  const cache_dir = localInferenceCacheDirectory();
  const tokenizer = await AutoTokenizer.from_pretrained(modelId, { cache_dir });
  const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { quantized: true, cache_dir });
  return async (pairs) => {
    const inputs = tokenizer(
      pairs.map((pair) => pair.text),
      { text_pair: pairs.map((pair) => pair.text_pair), padding: true, truncation: true },
    );
    const outputs = await model(inputs) as SequenceClassifierOutput;
    const rows = outputs.logits.tolist() as number[][];
    return rows.map((row) => row[0] ?? 0);
  };
}

export function createTianwangReranker(options?: {
  readonly modelId?: string;
  readonly pipelineFactory?: PipelineFactory;
}): TianwangReranker {
  const modelId = options?.modelId ?? TIANWANG_RERANKER_MODEL;
  let cached: Promise<RerankPipeline> | undefined;
  let failure: unknown;
  let retryAfter=0;
  return {
    modelId,
    async rerank(query, texts) {
      if (texts.length === 0) return [];
      if (isMainThread && !options?.pipelineFactory) {
        const result = await localInference.request({ kind: "rerank", modelId, query, texts: [...texts] });
        return result.scores!;
      }
      if(Date.now()<retryAfter) throw failure;
      cached ??= (options?.pipelineFactory ?? (() => defaultPipelineFactory(modelId)))().catch(error=>{
        failure=error;retryAfter=Date.now()+60_000;cached=undefined;throw error;
      });
      const instance=await cached;
      return instance(texts.map((text) => ({ text: query, text_pair: text })));
    },
  };
}
