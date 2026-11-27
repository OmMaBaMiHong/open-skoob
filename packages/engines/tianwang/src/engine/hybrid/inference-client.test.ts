import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { InferenceClient } from "./inference-client.js";

const workerSource = `import { parentPort } from 'node:worker_threads';
parentPort.on('message', ({ id, request }) => {
  if (request.query === 'crash') process.exit(7);
  if (request.query === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  if (request.query === 'error') parentPort.postMessage({ id, error: 'model failed' });
  else parentPort.postMessage({ id, result: { scores: request.texts.map(text => text.length) } });
});`;
const request = (query: string) => ({ kind: "rerank" as const, query, modelId: "test", texts: ["甲", "乙丙"] });

describe("local inference worker transport", () => {
  it("keeps timers responsive during synchronous computation, reuses the worker and routes concurrent results", async () => {
    const workers: Worker[] = [];
    const client = new InferenceClient(() => {
      const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`));
      workers.push(worker); return worker;
    });
    try {
      const slow = client.request(request("slow"));
      expect(await Promise.race([slow.then(() => "inference"), new Promise(resolve => setTimeout(() => resolve("timer"), 30))])).toBe("timer");
      expect(await Promise.all([slow, client.request(request("normal"))])).toEqual([{ scores: [1, 2] }, { scores: [1, 2] }]);
      await expect(client.request(request("error"))).rejects.toThrow("model failed");
      expect(await client.request(request("normal"))).toEqual({ scores: [1, 2] });
      expect(workers).toHaveLength(1);
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  });
  it("cancels only the paused caller while the shared worker finishes other requests", async () => {
    const workers: Worker[] = [];
    const client = new InferenceClient(() => {
      const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`));
      workers.push(worker); return worker;
    });
    try {
      const pause = new AbortController();
      const pending = client.request(request("slow"), { signal: pause.signal });
      const retained = client.request(request("normal"));
      pause.abort(new Error("deconstruction paused"));
      await expect(pending).rejects.toThrow("deconstruction paused");
      await expect(retained).resolves.toEqual({ scores: [1, 2] });
      expect(workers).toHaveLength(1);
      await expect(client.request(request("normal"))).resolves.toEqual({ scores: [1, 2] });
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  });
  it("rejects outstanding work on exit and creates a fresh host for the next request", async () => {
    const workers: Worker[] = [];
    const client = new InferenceClient(() => {
      const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`));
      workers.push(worker); return worker;
    });
    try {
      await expect(client.request(request("crash"))).rejects.toThrow("exited (7)");
      expect(await client.request(request("normal"))).toEqual({ scores: [1, 2] });
      expect(workers).toHaveLength(2);
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
  });
});
