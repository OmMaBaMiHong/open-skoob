import { describe, expect, it } from "vitest";
import { createOpenAiCompatibleEmbedder } from "./openai-embedder.js";

interface RecordedCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function recordingFetch(respond: (call: RecordedCall) => Response): {
  readonly fetchImpl: typeof fetch;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: RecordedCall = {
      url: String(input),
      method: init?.method,
      headers,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    };
    calls.push(call);
    return respond(call);
  };
  return { fetchImpl, calls };
}

function embeddingsResponse(vectors: ReadonlyArray<ReadonlyArray<number>>): Response {
  return new Response(
    JSON.stringify({ data: vectors.map((embedding, index) => ({ embedding, index })) }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("createOpenAiCompatibleEmbedder", () => {
  it("posts batched embedding requests in input order", async () => {
    const { fetchImpl, calls } = recordingFetch((call) => {
      const input = (call.body as { input: string[] }).input;
      return embeddingsResponse(input.map((_, index) => [index + 0.1, index + 0.2]));
    });
    const embedder = createOpenAiCompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1234/v1/",
      model: "text-embedding-bge-m3",
      dimensions: 2,
      apiKey: "secret",
      fetchImpl,
      batchSize: 2,
    });
    expect(embedder.modelId).toBe("text-embedding-bge-m3");
    expect(embedder.dimensions).toBe(2);

    expect(embedder.runtime?.mode).toBe("unloaded");
    const vectors = await embedder.embed(["甲", "乙", "丙", "丁", "戊"]);
    expect(embedder.runtime).toEqual({mode:"semantic",modelId:"text-embedding-bge-m3",dimensions:2});
    expect(vectors).toEqual([
      [0.1, 0.2],
      [1.1, 1.2],
      [0.1, 0.2],
      [1.1, 1.2],
      [0.1, 0.2],
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({
      url: "http://127.0.0.1:1234/v1/embeddings",
      method: "POST",
      body: { model: "text-embedding-bge-m3", input: ["甲", "乙"] },
    });
    expect(calls[1]?.body).toMatchObject({ input: ["丙", "丁"] });
    expect(calls[2]?.body).toMatchObject({ input: ["戊"] });
    expect(calls[0]?.headers["content-type"]).toBe("application/json");
    expect(calls[0]?.headers.authorization).toBe("Bearer secret");
  });

  it("omits the authorization header without an apiKey and returns [] for empty input", async () => {
    const { fetchImpl, calls } = recordingFetch((call) => {
      const input = (call.body as { input: string[] }).input;
      return embeddingsResponse(input.map(() => [0.5, 0.6]));
    });
    const embedder = createOpenAiCompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "m",
      dimensions: 2,
      fetchImpl,
    });
    await expect(embedder.embed([])).resolves.toEqual([]);
    expect(calls).toHaveLength(0);
    await embedder.embed(["一"]);
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });

  it("rejects embeddings whose dimension differs from the configured value", async () => {
    const { fetchImpl } = recordingFetch(() => embeddingsResponse([[1, 2, 3]]));
    const embedder = createOpenAiCompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "m",
      dimensions: 2,
      fetchImpl,
    });
    await expect(embedder.embed(["一"])).rejects.toThrow(/2-dimensional/u);
  });

  it("rejects responses whose data length does not match the batch", async () => {
    const { fetchImpl } = recordingFetch(() => embeddingsResponse([[1, 2], [3, 4]]));
    const embedder = createOpenAiCompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "m",
      dimensions: 2,
      fetchImpl,
    });
    await expect(embedder.embed(["一"])).rejects.toThrow(/length mismatch/iu);
  });

  it("throws a descriptive error with the response body on non-2xx", async () => {
    const { fetchImpl } = recordingFetch(
      () => new Response("model text-embedding-bge-m3 not loaded", { status: 404 }),
    );
    const embedder = createOpenAiCompatibleEmbedder({
      baseUrl: "http://127.0.0.1:1234/v1",
      model: "text-embedding-bge-m3",
      dimensions: 2,
      fetchImpl,
    });
    await expect(embedder.embed(["一"])).rejects.toThrow(/404.*not loaded/su);
  });

  it("rejects invalid configuration", () => {
    expect(() => createOpenAiCompatibleEmbedder({ baseUrl: " ", model: "m", dimensions: 2 })).toThrow(/baseUrl/u);
    expect(() => createOpenAiCompatibleEmbedder({ baseUrl: "http://x/v1", model: " ", dimensions: 2 })).toThrow(/model/u);
    expect(() => createOpenAiCompatibleEmbedder({ baseUrl: "http://x/v1", model: "m", dimensions: 0 })).toThrow(/dimensions/u);
    expect(() => createOpenAiCompatibleEmbedder({ baseUrl: "http://x/v1", model: "m", dimensions: 2, batchSize: 0 })).toThrow(/batchSize/u);
  });
});

it("shares identical in-flight inputs without sharing cancellation across callers", async () => {
  const calls: string[][] = [];
  const releases: Array<() => void> = [];
  const embedder = createOpenAiCompatibleEmbedder({ baseUrl: "http://embedding/v1", model: "m", dimensions: 2,
    fetchImpl: async (_url, init) => {
      const texts = JSON.parse(String(init?.body)).input as string[]; calls.push(texts);
      await new Promise<void>(resolve => releases.push(resolve));
      return embeddingsResponse(texts.map(text => [text.charCodeAt(0), 1]));
    } });
  const a = embedder.embed(["a", "b"]); const b = embedder.embed(["b", "c"]);
  expect(calls).toEqual([["a", "b"], ["c"]]);
  releases.forEach(release=>release());
  expect(await a).toEqual([[97,1],[98,1]]);expect(await b).toEqual([[98,1],[99,1]]);
});

it("waits for explicit worker backpressure, resumes the same batch and supports cancellation", async () => {
  let calls = 0;
  const embedder = createOpenAiCompatibleEmbedder({ baseUrl: "http://embedding/v1", model: "m", dimensions: 2,
    fetchImpl: async () => ++calls === 1
      ? new Response("embedding worker is busy; retry later", {status:429,headers:{"retry-after":"0.001"}})
      : embeddingsResponse([[1,2]]) });
  expect(await embedder.embed(["same input"])).toEqual([[1,2]]);expect(calls).toBe(2);
  const controller = new AbortController();
  const busy = createOpenAiCompatibleEmbedder({ baseUrl: "http://embedding/v1", model: "m", dimensions: 2,
    fetchImpl: async () => new Response("embedding worker is busy",{status:429,headers:{"retry-after":"60"}}) });
  const request = busy.embed(["cancel me"],{signal:controller.signal});controller.abort();
  await expect(request).rejects.toMatchObject({name:"AbortError"});
});

it("does not retry a quota rejection as worker congestion", async () => {
  let calls=0;
  const embedder=createOpenAiCompatibleEmbedder({baseUrl:"http://embedding/v1",model:"m",dimensions:2,
    fetchImpl:async()=>{calls++;return new Response("insufficient_quota",{status:429,headers:{"retry-after":"1"}});}});
  await expect(embedder.embed(["query"])).rejects.toThrow("insufficient_quota");expect(calls).toBe(1);
});

it("reuses repeated texts across batches in the same request", async () => {
  const { fetchImpl, calls } = recordingFetch(call => embeddingsResponse((call.body as { input: string[] }).input.map(text => [text.length, 1])));
  const embedder = createOpenAiCompatibleEmbedder({ baseUrl: "http://embed/v1", model: "m", dimensions: 2, batchSize: 2, fetchImpl });
  expect(await embedder.embed(["a", "bb", "a", "ccc", "bb"])).toEqual([[1,1],[2,1],[1,1],[3,1],[2,1]]);
  expect(calls.map(call => (call.body as { input: string[] }).input)).toEqual([["a","bb"],["ccc"]]);
});
