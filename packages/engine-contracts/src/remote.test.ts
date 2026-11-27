import { describe, expect, it } from "vitest";
import { createRemoteEngineClients, EngineApiError, remoteEngineClientsFromEnv } from "./index.js";
import type { TianwangRetrievalResult } from "./tianwang.js";

function fetchStub(handler: (path: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ path: string; init?: RequestInit }> = [];
  const impl: typeof globalThis.fetch = async (input, init) => {
    const path = String(input).replace("https://engine.test", "");
    calls.push({ path, init });
    return handler(path, init);
  };
  return { calls, impl };
}

const clientsConfig = (impl: typeof globalThis.fetch) =>
  createRemoteEngineClients({ baseUrl: "https://engine.test", apiKey: "sk-test-key-123456", fetchImpl: impl });

describe("remote engine clients", () => {
  it("sends bearer auth and posts JSON to tianwang retrieve", async () => {
    const result: TianwangRetrievalResult = {
      status: "ok",
      evidence: [{
        nodeId: "chunk-1",
        sourcePath: "books/x/chapters/0001.md",
        startOffset: 0,
        endOffset: 10,
        contentSha256: "abc",
        text: "正文",
        reason: "vector",
      }],
      staleNodeIds: [],
      searchedDepth: 2,
    };
    const { calls, impl } = fetchStub((path) => {
      if (path !== "/api/v1/tianwang/retrieve") return new Response("{}", { status: 404 });
      return Response.json(result);
    });
    const clients = clientsConfig(impl);
    const retriever = await clients.tianwang.createRetriever("book-42");
    await expect(retriever.retrieve({ query: "主角登场", task: "chapter_plan", maxEvidence: 5 })).resolves.toEqual(result);
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.method).toBe("POST");
    const headers = new Headers(calls[0].init?.headers);
    expect(headers.get("authorization")).toBe("Bearer sk-test-key-123456");
    const body = JSON.parse(String(calls[0].init?.body));
    expect(body).toMatchObject({ query: "主角登场", task: "chapter_plan", maxEvidence: 5, bookRef: "book-42" });
  });

  it("surfaces server error envelope as EngineApiError", async () => {
    const { impl } = fetchStub(() => Response.json(
      { error: { code: "QUOTA_EXCEEDED", message: "月度配额已用尽" } },
      { status: 429 },
    ));
    const clients = clientsConfig(impl);
    const error = await clients.tianmo.listBoards().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineApiError);
    expect((error as EngineApiError).code).toBe("QUOTA_EXCEEDED");
    expect((error as EngineApiError).status).toBe(429);
  });

  it("tianyan pipeline round-trips planCycle input", async () => {
    const { calls, impl } = fetchStub(() => Response.json({ ok: true, message: "已重规划第 2 卷" }));
    const clients = clientsConfig(impl);
    await expect(clients.tianyan.planCycle({
      simDir: "/tmp/sim",
      outlineContext: "卷二",
      activeChapterNum: 12,
      targetChapters: 40,
      reviewFeedback: "节奏太慢",
    })).resolves.toEqual({ ok: true, message: "已重规划第 2 卷" });
    expect(calls[0].path).toBe("/api/v1/tianyan/pipeline/plan-cycle");
  });

  it("returns null when engine env vars are missing", () => {
    expect(remoteEngineClientsFromEnv({})).toBeNull();
    expect(remoteEngineClientsFromEnv({ SKOOB_ENGINE_API_BASE_URL: "https://engine.test" })).toBeNull();
    expect(remoteEngineClientsFromEnv({
      SKOOB_ENGINE_API_BASE_URL: "https://engine.test",
      SKOOB_ENGINE_API_KEY: "sk-x",
    })).not.toBeNull();
  });
});
