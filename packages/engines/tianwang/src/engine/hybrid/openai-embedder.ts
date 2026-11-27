import type { TianwangEmbedder } from "./embeddings.js";
import { setTimeout as delay } from "node:timers/promises";

export const TIANWANG_OPENAI_EMBEDDING_BATCH_SIZE = 16;

const ERROR_SNIPPET_LENGTH = 500;

/**
 * Embedder backed by an OpenAI-compatible `/embeddings` endpoint (LM Studio,
 * vLLM, Ollama's OpenAI shim, hosted gateways). No local ONNX runtime needed.
 */
export function createOpenAiCompatibleEmbedder(options: {
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly batchSize?: number;
}): TianwangEmbedder {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/u, "");
  if (!baseUrl) throw new Error("OpenAI-compatible embedder baseUrl is required.");
  const model = options.model.trim();
  if (!model) throw new Error("OpenAI-compatible embedder model is required.");
  if (!Number.isInteger(options.dimensions) || options.dimensions < 1) {
    throw new Error("OpenAI-compatible embedder dimensions must be a positive integer.");
  }
  const batchSize = options.batchSize ?? TIANWANG_OPENAI_EMBEDDING_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("OpenAI-compatible embedder batchSize must be a positive integer.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.apiKey?.trim()) headers.authorization = `Bearer ${options.apiKey.trim()}`;
  let loaded = false;
  const shared = new Map<string, Promise<number[]>>();
  const scoped = new WeakMap<AbortSignal, Map<string, Promise<number[]>>>();
  return {
    modelId: model,
    get runtime() { return { mode: loaded ? "semantic" as const : "unloaded" as const, modelId: model, dimensions: options.dimensions }; },
    dimensions: options.dimensions,
    async embed(texts, request) {
      if (texts.length === 0) return [];
      request?.signal?.throwIfAborted();
      const pending = request?.signal ? scoped.get(request.signal) ?? new Map<string, Promise<number[]>>() : shared;
      if (request?.signal) scoped.set(request.signal, pending);
      const vectors: Promise<number[]>[] = [];
      const requested = new Map<string, Promise<number[]>>();
      for (let start = 0; start < texts.length; start += batchSize) {
        const batch = texts.slice(start, start + batchSize);
        const fresh = [...new Set(batch)].filter(text => !pending.has(text) && !requested.has(text));
        const run = async (): Promise<number[][]> => {
          if (!fresh.length) return [];
          let response: Response;
          for (;;) {
            request?.signal?.throwIfAborted();
            response = await fetchImpl(`${baseUrl}/embeddings`, {
              method: "POST",
              headers,
              body: JSON.stringify({ model, input: fresh }),
              signal: request?.signal,
            });
            if (response.status !== 429) break;
            const body = await response.clone().text();
            const retryAfter = response.headers.get("retry-after");
            // Only the embedding worker's explicit busy response is recoverable here.
            if (!retryAfter || !/embedding worker is busy/i.test(body)) break;
            const ms = /^\d+(?:\.\d+)?$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
            if (!Number.isFinite(ms) || ms <= 0) break;
            await response.body?.cancel();
            await delay(ms, undefined, { signal: request?.signal });
          }
          if (!response.ok) {
            const snippet = (await response.text()).slice(0, ERROR_SNIPPET_LENGTH);
            throw new Error(`OpenAI-compatible embeddings request failed with HTTP ${response.status}: ${snippet}`);
          }
          const payload = (await response.json()) as { data?: unknown };
          if (!Array.isArray(payload.data) || payload.data.length !== fresh.length) {
            const received = Array.isArray(payload.data) ? payload.data.length : "none";
            throw new Error(
              `OpenAI-compatible embeddings response data length mismatch: expected ${fresh.length}, received ${received}.`,
            );
          }
          return payload.data.map((item, position) => parseEmbedding(item, options.dimensions, start + position));
        };
        const work = run();
        for (const [index, text] of fresh.entries()) {
          const vector = work.then(values => values[index]!);
          pending.set(text, vector);
          void vector.finally(() => { if (pending.get(text) === vector) pending.delete(text); }).catch(() => undefined);
        }
        for (const text of batch) if (!requested.has(text)) requested.set(text, pending.get(text)!);
        vectors.push(...batch.map(text => requested.get(text)!));
        await Promise.all(vectors);
      }
      loaded = true;
      return (await Promise.all(vectors)).map(vector => [...vector]);
    },
  };
}

function parseEmbedding(item: unknown, dimensions: number, index: number): number[] {
  const embedding = (item as { embedding?: unknown } | null)?.embedding;
  if (!Array.isArray(embedding) || embedding.length !== dimensions) {
    throw new Error(`OpenAI-compatible embeddings item ${index} must be a ${dimensions}-dimensional vector.`);
  }
  return embedding.map((value: unknown, position: number) => {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error(`OpenAI-compatible embeddings item ${index} position ${position} must be a finite number.`);
    }
    return value;
  });
}
