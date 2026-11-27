import { afterEach, describe, expect, it, vi } from "vitest";
import { createTianwangRetrieval, type TianwangRetrievalChunkStore } from "./retrieval.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createTianwangRetrieval embedder selection", () => {
  it("uses the local ONNX embedder when SKOOB_EMBEDDING_BASE_URL is unset", () => {
    const retrieval = createTianwangRetrieval({});
    expect(retrieval.embedder.modelId).toBe("Xenova/bge-m3");
    expect(retrieval.embedder.dimensions).toBe(1024);
    expect(retrieval.memory).toBeNull();
  });

  it("exposes the injected private memory retrieval boundary", async () => {
    const memoryStore = {
      upsert: vi.fn(async () => ({ digest: "d".repeat(64), chunkIds: ["memory-id"] })),
      invalidate: vi.fn(async () => undefined),
      purge: vi.fn(async () => undefined),
      search: vi.fn(async () => ["memory-id"]),
    };
    const retrieval = createTianwangRetrieval({}, { memoryStore });

    expect(retrieval.memory).toBe(memoryStore);
    await expect(retrieval.memory?.search("scope", ["memory-id"], "query", 1)).resolves.toEqual(["memory-id"]);
  });

  it("uses an OpenAI-compatible embedder when SKOOB_EMBEDDING_BASE_URL is set", async () => {
    const calls: Array<{ readonly url: string; readonly body: unknown }> = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(
        JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch);
    const retrieval = createTianwangRetrieval({
      SKOOB_EMBEDDING_BASE_URL: "http://127.0.0.1:1234/v1",
      SKOOB_EMBEDDING_MODEL: "text-embedding-nomic-embed-text-v1.5",
      SKOOB_EMBEDDING_DIMENSIONS: "3",
      SKOOB_EMBEDDING_API_KEY: "secret",
    });
    expect(retrieval.embedder.modelId).toBe("text-embedding-nomic-embed-text-v1.5");
    expect(retrieval.embedder.dimensions).toBe(3);
    await expect(retrieval.embedder.embed(["风云"])).resolves.toEqual([[0.1, 0.2, 0.3]]);
    expect(calls).toEqual([{
      url: "http://127.0.0.1:1234/v1/embeddings",
      body: { model: "text-embedding-nomic-embed-text-v1.5", input: ["风云"] },
    }]);
  });

  it("defaults SKOOB_EMBEDDING_DIMENSIONS to 1024", () => {
    const retrieval = createTianwangRetrieval({
      SKOOB_EMBEDDING_BASE_URL: "http://127.0.0.1:1234/v1",
      SKOOB_EMBEDDING_MODEL: "text-embedding-bge-m3",
    });
    expect(retrieval.embedder.dimensions).toBe(1024);
  });

  it("requires SKOOB_EMBEDDING_MODEL when the base URL is set", () => {
    expect(() => createTianwangRetrieval({ SKOOB_EMBEDDING_BASE_URL: "http://127.0.0.1:1234/v1" }))
      .toThrow(/SKOOB_EMBEDDING_MODEL/u);
  });

  it("rejects a non-numeric SKOOB_EMBEDDING_DIMENSIONS", () => {
    expect(() => createTianwangRetrieval({
      SKOOB_EMBEDDING_BASE_URL: "http://127.0.0.1:1234/v1",
      SKOOB_EMBEDDING_MODEL: "m",
      SKOOB_EMBEDDING_DIMENSIONS: "abc",
    })).toThrow(/SKOOB_EMBEDDING_DIMENSIONS/u);
  });

  it("prefers the injected embedder override over the environment", () => {
    const retrieval = createTianwangRetrieval(
      {
        SKOOB_EMBEDDING_BASE_URL: "http://127.0.0.1:1234/v1",
        SKOOB_EMBEDDING_MODEL: "m",
      },
      { embedder: { modelId: "fake", dimensions: 4, embed: async () => [] } },
    );
    expect(retrieval.embedder.modelId).toBe("fake");
  });
});

// Cross-book search must filter at recall, before any private text is returned.
it("scopes global recall to readable books and performs no recall for an empty scope", async () => {
  const fulltextSearch = vi.fn(async (_bookId: string) => []);
  const vectorSearch = vi.fn(async (_bookId: string) => []);
  const embed = vi.fn(async () => [[1]]);
  const retrieval = createTianwangRetrieval({}, {
    chunkStore: { ensureSchema: async () => {}, fulltextSearch, vectorSearch } as unknown as TianwangRetrievalChunkStore,
    embedder: { modelId: "test", dimensions: 1, embed },
  });
  await expect(retrieval.searchGlobal("private query", 5, [])).resolves.toEqual([]);
  expect(fulltextSearch).not.toHaveBeenCalled();
  await retrieval.searchGlobal("query", 5, ["free-book", "purchased-book"]);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(fulltextSearch.mock.calls.map(call => call[0])).toEqual(["free-book", "purchased-book"]);
  expect(vectorSearch.mock.calls.map(call => call[0])).toEqual(["free-book", "purchased-book"]);
});

it("preserves completed index batches and repairs only missing vectors after recreating the retrieval service", async () => {
  const saved = new Map<string, any>();
  const chunkStore = {
    ensureSchema: async () => {},
    collectionChunks: async (keys: string[], ids?: string[]) => [...saved.values()].filter(c => keys.includes(c.bookId) && (ids ? ids.includes(c.id) : c.embeddingPending)),
    upsertChunks: async (bookId: string, chunks: any[]) => { for (const chunk of chunks) saved.set(chunk.id, {...chunk,bookId}); },
    completeCollectionEmbeddings: async (_key: string, chunks: any[]) => { for (const chunk of chunks) {
      const current = saved.get(chunk.id);if(current.embeddingFingerprint===chunk.embeddingFingerprint)saved.set(chunk.id,{...current,embedding:chunk.embedding,embeddingPending:false});
    } },
  } as unknown as TianwangRetrievalChunkStore;
  const embed = vi.fn(async (texts: readonly string[]) => texts.map(()=>[1,2]));
  embed.mockRejectedValueOnce(new Error("temporarily offline"));
  const first = createTianwangRetrieval({}, {chunkStore,embedder:{modelId:"m",dimensions:2,embed}});
  const items = Array.from({length:17},(_,id)=>({id:String(id),title:String(id),text:`内容${id}`,assetType:"chapter"}));
  await expect(first.upsertCollection("book:source:chapters",items)).rejects.toThrow("temporarily offline");
  expect(saved.size).toBe(17);
  embed.mockImplementationOnce(async texts=>texts.map(()=>[1,2])).mockRejectedValueOnce(new Error("second batch failed"));
  await expect(first.repairCollections(["book:source:chapters"])).rejects.toThrow("second batch failed");
  expect([...saved.values()].filter(c=>!c.embeddingPending)).toHaveLength(16);
  const recovered = createTianwangRetrieval({}, {chunkStore,embedder:{modelId:"m",dimensions:2,embed}});
  await recovered.repairCollections(["book:source:chapters"]);
  expect(embed.mock.calls.at(-1)?.[0]).toEqual(["内容16"]);
  const calls = embed.mock.calls.length;
  await recovered.upsertCollection("book:source:chapters",items);expect(embed).toHaveBeenCalledTimes(calls);
  await recovered.upsertCollection("book:source:chapters",[{...items[0]!,text:"更新内容"}]);
  expect(embed.mock.calls.at(-1)?.[0]).toEqual(["更新内容"]);
  expect(saved.size).toBe(17);
});


it("persists paused chapter chunks without inference and restores their missing vectors on resume", async () => {
  const saved = new Map<string, any>();
  const chunkStore = {
    ensureSchema: async () => {},
    collectionChunks: async (keys: string[], ids?: string[]) => [...saved.values()].filter(c => keys.includes(c.bookId) && (ids ? ids.includes(c.id) : c.embeddingPending)),
    upsertChunks: async (bookId: string, chunks: any[]) => { for (const chunk of chunks) saved.set(chunk.id, { ...chunk, bookId }); },
    completeCollectionEmbeddings: async (_key: string, chunks: any[]) => { for (const chunk of chunks) {
      saved.set(chunk.id, { ...saved.get(chunk.id), embedding: chunk.embedding, embeddingPending: false });
    } },
  } as unknown as TianwangRetrievalChunkStore;
  const embed = vi.fn(async (texts: readonly string[]) => texts.map(() => [1, 2]));
  const dependencies = { chunkStore, embedder: { modelId: "m", dimensions: 2, embed } };
  const first = createTianwangRetrieval({}, dependencies);
  const items = [{ id: "107", title: "第107章", text: "已保存章纲及原文", assetType: "chapter", chapterNumber: 107 }];
  await first.upsertCollection("book:source:chapters", items, { deferEmbeddings: true });
  expect(embed).not.toHaveBeenCalled();
  expect(saved.get("107")).toMatchObject({ text: items[0]!.text, chapterNumber: 107, embeddingPending: true, embedding: [] });
  const recovered = createTianwangRetrieval({}, dependencies);
  await recovered.repairCollections(["book:source:chapters"]);
  expect(embed).toHaveBeenCalledExactlyOnceWith([items[0]!.text], { signal: undefined });
  expect(saved.get("107")).toMatchObject({ text: items[0]!.text, embeddingPending: false, embedding: [1, 2] });
});


it.each(["during chunk persistence", "during inference"])("keeps pending chunks when pause arrives %s", async timing => {
  let paused = false;
  const pause = new AbortController();
  const saved = new Map<string, any>();
  const chunkStore = {
    ensureSchema: async () => {},
    collectionChunks: async (keys: string[], ids?: string[]) => [...saved.values()].filter(c => keys.includes(c.bookId) && (ids ? ids.includes(c.id) : c.embeddingPending)),
    upsertChunks: async (bookId: string, chunks: any[]) => {
      for (const chunk of chunks) saved.set(chunk.id, { ...chunk, bookId });
      if (timing === "during chunk persistence") paused = true;
    },
    completeCollectionEmbeddings: async (_key: string, chunks: any[]) => { for (const chunk of chunks) saved.set(chunk.id, { ...saved.get(chunk.id), embedding: chunk.embedding, embeddingPending: false }); },
  } as unknown as TianwangRetrievalChunkStore;
  const embed = vi.fn(async (_texts: readonly string[], request?: { signal?: AbortSignal }): Promise<number[][]> =>
    await new Promise((_resolve, reject) => request?.signal?.addEventListener("abort", () => reject(request.signal!.reason), { once: true })));
  const retrieval = createTianwangRetrieval({}, { chunkStore, embedder: { modelId: "m", dimensions: 2, embed } });
  const pending = retrieval.upsertCollection("book:source:chapters", [{ id: "1", title: "章", text: "已生成成果", assetType: "chapter" }],
    { inferenceSignal: pause.signal, shouldDeferEmbeddings: async () => paused });
  if (timing === "during inference") {
    const ended = expect(pending).rejects.toThrow("paused");
    await vi.waitFor(() => expect(embed).toHaveBeenCalledOnce());
    pause.abort(new Error("paused"));
    await ended;
  } else { await pending; expect(embed).not.toHaveBeenCalled(); }
  expect(saved.get("1")).toMatchObject({ text: "已生成成果", embeddingPending: true, embedding: [] });
  paused = false;
  embed.mockResolvedValue([[1, 2]]);
  await retrieval.repairCollections(["book:source:chapters"]);
  expect(saved.get("1")).toMatchObject({ text: "已生成成果", embeddingPending: false, embedding: [1, 2] });
});
