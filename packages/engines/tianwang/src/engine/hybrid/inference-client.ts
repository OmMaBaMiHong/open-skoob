import { Worker } from "node:worker_threads";
import type { TianwangEmbedder } from "./embeddings.js";

export type InferenceRequest =
  | { kind: "embed"; modelId: string; dimensions: number; texts: string[] }
  | { kind: "rerank"; modelId: string; query: string; texts: string[] };
export interface InferenceResult {
  runtime?: TianwangEmbedder["runtime"];
  vectors?: number[][];
  scores?: number[];
}

/** One reusable model host per process; model work never occupies the HTTP thread. */
export class InferenceClient {
  private worker?: Worker;
  private sequence = 0;
  private readonly pending = new Map<number, { resolve(value: InferenceResult): void; reject(error: unknown): void; cleanup(): void }>();
  constructor(private readonly createWorker = () => new Worker(new URL("./inference-worker.js", import.meta.url))) {}

  request(request: InferenceRequest, options?: { readonly signal?: AbortSignal }): Promise<InferenceResult> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const worker = this.worker ?? this.start();
    const id = ++this.sequence;
    worker.ref();
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", cancel);
      const cancel = () => {
        if (!this.pending.delete(id)) return;
        cleanup();
        if (!this.pending.size) worker.unref();
        reject(signal?.reason ?? new DOMException("Inference cancelled", "AbortError"));
      };
      this.pending.set(id, { resolve, reject, cleanup });
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      try { worker.postMessage({ id, request }); }
      catch (error) {
        this.pending.delete(id);
        cleanup();
        if (!this.pending.size) worker.unref();
        reject(error);
      }
    });
  }

  private start(): Worker {
    const worker = this.createWorker();
    this.worker = worker;
    const fail = (error: Error) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      for (const pending of this.pending.values()) { pending.cleanup(); pending.reject(error); }
      this.pending.clear();
      worker.unref();
    };
    worker.on("message", (message: { id: number; result?: InferenceResult; error?: string }) => {
      if (this.worker !== worker) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      pending?.cleanup();
      if (message.error !== undefined) pending?.reject(new Error(message.error));
      else pending?.resolve(message.result ?? {});
      if (!this.pending.size) worker.unref();
    });
    worker.on("error", fail);
    worker.on("exit", code => fail(new Error(`Local inference worker exited (${code})`)));
    worker.unref();
    return worker;
  }
}

export const localInference = new InferenceClient();
