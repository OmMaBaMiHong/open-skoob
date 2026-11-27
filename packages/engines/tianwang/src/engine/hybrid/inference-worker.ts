import { parentPort } from "node:worker_threads";
import { createTianwangEmbedder } from "./embeddings.js";
import { createTianwangReranker } from "./reranker.js";
import type { InferenceRequest, InferenceResult } from "./inference-client.js";

const embedders = new Map<string, ReturnType<typeof createTianwangEmbedder>>();
const rerankers = new Map<string, ReturnType<typeof createTianwangReranker>>();
async function execute(request: InferenceRequest): Promise<InferenceResult> {
  if (request.kind === "rerank") {
    let model = rerankers.get(request.modelId);
    if (!model) { model = createTianwangReranker({ modelId: request.modelId }); rerankers.set(request.modelId, model); }
    return { scores: await model.rerank(request.query, request.texts) };
  }
  const key = JSON.stringify([request.modelId, request.dimensions]);
  let model = embedders.get(key);
  if (!model) {
    model = createTianwangEmbedder({ modelId: request.modelId, dimensions: request.dimensions });
    embedders.set(key, model);
  }
  return { vectors: await model.embed(request.texts), runtime: model.runtime };
}

// Native ONNX calls are synchronous. Queue them here, away from requests and leases.
let tail = Promise.resolve();
parentPort!.on("message", ({ id, request }: { id: number; request: InferenceRequest }) => {
  tail = tail.then(async () => {
    try { parentPort!.postMessage({ id, result: await execute(request) }); }
    catch (error) { parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) }); }
  });
});
