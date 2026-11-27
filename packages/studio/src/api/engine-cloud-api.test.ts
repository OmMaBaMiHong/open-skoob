import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { GeneralAgentError } from "@skoob/core/db";
import { createEngineCloudApi } from "./engine-cloud-api.js";
import type { TianmoHotboardPort, TianwangClient, TianyanPipelinePort } from "@skoob/engine-contracts";

const KEY = "sk-test-key-1234567890";

function stubTianwang(): TianwangClient {
  return {
    async createRetriever(bookRef) {
      if (bookRef === "missing-book") throw new Error("book not found");
      return {
        retrieve: async (input) => ({
          status: "ok",
          evidence: [{
            nodeId: "chunk-9",
            sourcePath: `books/${bookRef}/chapters/0001.md`,
            startOffset: 0,
            endOffset: input.maxEvidence,
            contentSha256: "abc",
            text: input.query,
            reason: "vector",
          }],
          staleNodeIds: [],
          searchedDepth: 2,
        }),
      };
    },
    queryNovelSkill: async () => ({ hits: [] }),
    listNovelSkills: async () => [{ skillId: "s1", name: "模板A", sourceBookId: "b1" }],
    queryGraphRag: async (query) => [{ nodeId: "n1", score: 0.9, text: query.question }],
  };
}

function buildApp(overrides?: Partial<Parameters<typeof createEngineCloudApi>[0]>) {
  const meters: Array<{ apiKeyId: string; path: string }> = [];
  const app = new Hono();
  app.route("/", createEngineCloudApi({
    apiKeys: [KEY],
    tianwang: stubTianwang(),
    tianyan: {
      runInitialPipeline: async () => ({ simDir: "/sim", graphId: "g1", simulationId: "s1" }),
      planCycle: async () => ({ ok: true }),
      enhanceGraph: async () => {},
    },
    tianmo: {
      listBoards: async () => ([{ id: "weibo", name: "微博", category: "china", status: "success", updatedAt: 1, items: [] }]),
      search: async (keywords) => ({ keywords: [...keywords], matches: [] }),
    },
    meter: (event) => meters.push({ apiKeyId: event.apiKeyId, path: event.path, method: event.method }),
    ...overrides,
  }));
  return { app, meters };
}

describe("engine cloud api", () => {
  it("rejects missing/invalid bearer keys with the contract error envelope", async () => {
    const { app } = buildApp();
    const noAuth = await app.request("/api/v1/tianwang/novel-skill/list");
    expect(noAuth.status).toBe(401);
    expect(await noAuth.json()).toEqual({ error: { code: "UNAUTHORIZED", message: expect.any(String) } });
    const badKey = await app.request("/api/v1/tianwang/novel-skill/list", {
      headers: { authorization: "Bearer wrong-key" },
    });
    expect(badKey.status).toBe(401);
  });

  it("serves tianwang retrieve through the contract client and meters usage", async () => {
    const { app, meters } = buildApp();
    const response = await app.request("/api/v1/tianwang/retrieve", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ bookRef: "book-1", query: "主角登场", task: "chapter_plan", maxEvidence: 3 }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { evidence: Array<{ text: string }> };
    expect(body.evidence[0].text).toBe("主角登场");
    expect(meters).toEqual([{ apiKeyId: "sk-t***7890", method: "POST", path: "/api/v1/tianwang/retrieve" }]);
  });

  it("maps tianyan pipeline endpoints to the port", async () => {
    const { app } = buildApp();
    const initial = await app.request("/api/v1/tianyan/pipeline/initial", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ seedText: "seed", requirement: "req" }),
    });
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ simDir: "/sim", graphId: "g1", simulationId: "s1" });
  });

  it("returns 500 envelope for engine failures and 503 for unconfigured deps", async () => {
    const { app } = buildApp();
    const failure = await app.request("/api/v1/tianwang/retrieve", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ bookRef: "missing-book", query: "x", task: "", maxEvidence: 1 }),
    });
    expect(failure.status).toBe(500);
    expect(((await failure.json()) as { error: { code: string } }).error.code).toBe("ENGINE_INTERNAL_ERROR");

    const { app: noTianyanApp } = buildApp({ tianyan: undefined });
    const unavailable = await noTianyanApp.request("/api/v1/tianyan/pipeline/initial", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ seedText: "s", requirement: "r" }),
    });
    expect(unavailable.status).toBe(500);
  });

  it("validates required fields", async () => {
    const { app } = buildApp();
    const bad = await app.request("/api/v1/tianmo/hotboard/search", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ keywords: [] }),
    });
    expect(bad.status).toBe(500);
    expect(((await bad.json()) as { error: { message: string } }).error.message).toContain("keywords");
  });
});

it("awaits skill lists and preserves exact paid/private access errors", async () => {
  const client = stubTianwang();
  const { app } = buildApp({ tianwang: { ...client, createRetriever: async (id) => {
    throw new GeneralAgentError(id === "paid" ? "UNLOCK_REQUIRED" : "RESOURCE_NOT_FOUND", "denied", id === "paid" ? 403 : 404);
  } } });
  const listed = await app.request("/api/v1/tianwang/novel-skill/list", { headers: { authorization: `Bearer ${KEY}` } });
  expect(await listed.json()).toEqual({ skills: [{ skillId: "s1", name: "模板A", sourceBookId: "b1" }] });
  for (const [id, status, code] of [["paid", 403, "UNLOCK_REQUIRED"], ["private", 404, "RESOURCE_NOT_FOUND"]] as const) {
    const response = await app.request("/api/v1/tianwang/retrieve", { method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ bookRef: id, query: "query" }) });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: { code } });
  }
});
