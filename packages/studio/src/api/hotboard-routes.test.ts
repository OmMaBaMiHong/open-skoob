import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "./test-helpers/pg-store.js";
import { createEngineRoutes } from "./engine-routes.js";
import { createStudioHotboardRuntime, type StudioHotboardRuntime } from "./hotboard-runtime.js";
import type { StudioTianmoRuntime } from "./tianmo-runtime.js";
import { saveHotboardSnapshot, insertBrainstormCards } from "@skoob/core/db";
import { HOTBOARD_SOURCES } from "@skoob/tianmo";

const roots: string[] = [];
const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
beforeAll(async () => { if (!hasCatalogDatabase) return; pg = await createPgCatalogSchema("hotboard-routes"); }, 60_000);
beforeEach(async () => { if (pg) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

async function snapshot(boardId: string, titles: readonly string[]): Promise<void> {
  await saveHotboardSnapshot({ boardId, capturedAt: new Date().toISOString(), status: "success",
    items: titles.map((title, index) => ({ id: `${boardId}-${index}`, title, url: `https://example.com/${boardId}/${index}` })),
  }, 48);
}

async function seedSnapshots(): Promise<void> {
  await snapshot("toutiao", ["灵气复苏引发全球热议", "头条独占话题"]);
  await snapshot("zhihu", ["灵气复苏引发全球热议,如何应对?", "知乎独占话题"]);
}

const TOUTIAO_PAYLOAD = JSON.stringify({
  data: [
    { ClusterIdStr: "c-1", Title: "灵气复苏引发全球热议", HotValue: "88888" },
    { ClusterIdStr: "c-2", Title: "头条独占话题", HotValue: "66666" },
  ],
});
const ZHIHU_PAYLOAD = JSON.stringify({
  data: [
    { target: { title_area: { text: "灵气复苏引发全球热议,如何应对?" }, metrics_area: { text: "456 万热度" }, link: { url: "https://www.zhihu.com/question/1" } } },
    { target: { title_area: { text: "知乎独占话题" }, link: { url: "https://www.zhihu.com/question/2" } } },
  ],
});

/** 只让 toutiao/zhihu 成功,其余平台返回空 JSON(触发各自空数据报错→failed 快照)。 */
function mockPlatformFetch(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes("toutiao.com/hot-event")) return new Response(TOUTIAO_PAYLOAD, { status: 200 });
    if (url.includes("zhihu.com/api")) return new Response(ZHIHU_PAYLOAD, { status: 200 });
    return new Response("{}", { status: 200 });
  });
}

async function app() {
  const root = await mkdtemp(join(tmpdir(), "skoob-hotboard-routes-"));
  roots.push(root);
  return createEngineRoutes({ projectRoot: root, hotboardRuntime: createStudioHotboardRuntime({ projectRoot: root }) });
}

function tianmoRuntimeStub(): StudioTianmoRuntime & {
  readonly enqueueHotboardInspiration: ReturnType<typeof vi.fn<StudioTianmoRuntime["enqueueHotboardInspiration"]>>;
} {
  return {
    enabled: true,
    async start() {},
    tick: vi.fn(async () => {}),
    async close() {},
    listSchedules: () => [],
    async listScheduleConfigs() { return []; },
    async listSourceConfigs() { return []; },
    listRuns: () => [],
    readRun: () => undefined,
    enqueueImmediateScan() { throw new Error("not used"); },
    enqueueSignalInspiration() { throw new Error("not used"); },
    enqueueHotboardInspiration: vi.fn(() => ({ id: "run-hotboard-1", status: "queued" } as ReturnType<StudioTianmoRuntime["listRuns"]>[number])),
    async updateSchedule() { throw new Error("not used"); },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describeDb("tianmo hotboard routes", () => {
  beforeEach(seedSnapshots);
  it("separates paginated card summaries from complete detail and rejects absent or malformed IDs", async () => {
    const fullPlan = { strategyLabel: "策略", rules: ["完整规则"], outline: "长方案".repeat(2000) };
    const synopsis = "完整简介".repeat(300);
    await insertBrainstormCards("2026-09-30", [{ id: "bs-detail", topicId: "topic-detail", batchDate: "2026-09-30", originalTitle: "来源", originalUrl: null, title: "书名", genre: "奇幻", coreConflict: "冲突", protagonist: "主角", premise: "前提", synopsis, fullPlan }]);
    const routes = await app();
    const summary = await routes.request("/api/v1/tianmo/brainstorm/cards?limit=1&summary=1");
    expect(summary.status).toBe(200);
    const { cards } = await summary.json();
    expect(cards[0]).toMatchObject({ id: "bs-detail", fullPlan: null, strategyLabel: "策略" });
    expect(cards[0].synopsis).toHaveLength(240);
    expect((await (await routes.request("/api/v1/tianmo/brainstorm/cards/bs-detail")).json()).card).toMatchObject({ synopsis, fullPlan });
    expect((await (await routes.request("/api/v1/tianmo/brainstorm/cards?limit=1")).json()).cards[0]).toMatchObject({ synopsis, fullPlan });
    expect((await routes.request("/api/v1/tianmo/brainstorm/cards/bs-missing")).status).toBe(404);
    expect((await routes.request("/api/v1/tianmo/brainstorm/cards/invalid")).status).toBe(404);
  });

  it("reads saved category snapshots without collecting upstream boards", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("reads must not collect"));
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/boards?category=china");
    expect(response.status).toBe(200);
    const payload = await response.json() as {
      categories: ReadonlyArray<{ id: string; boardIds: ReadonlyArray<string> }>;
      boards: ReadonlyArray<{ id: string; status: string }>;
    };
    expect(payload.categories.map((category) => category.id)).toEqual(["fiction", "china", "entertainment", "tech", "finance", "world"]);
    expect(payload.boards).toHaveLength(2);
    expect(payload.boards.find((board) => board.id === "toutiao")).toMatchObject({ status: "success" });
    expect(payload.boards.some((board) => board.id === "baidu")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects unknown categories and boards", async () => {
    mockPlatformFetch();
    const routes = await app();
    expect((await routes.request("/api/v1/tianmo/hotboard/boards?category=nonsense")).status).toBe(400);
    expect((await routes.request("/api/v1/tianmo/hotboard/boards/does-not-exist")).status).toBe(404);
    expect((await routes.request("/api/v1/tianmo/hotboard/search")).status).toBe(400);
  });

  it("serves a persisted board even when an old client requests force refresh", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("upstream offline"));
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/boards/zhihu?refresh=1");
    expect(response.status).toBe(200);
    const { board } = await response.json() as { board: { id: string; items: ReadonlyArray<{ title: string }> } };
    expect(board.id).toBe("zhihu");
    expect(board.items[0]!.title).toContain("灵气复苏");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("aggregates keyword matches across platforms with matchedKeywords", async () => {
    mockPlatformFetch();
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/search?keyword=" + encodeURIComponent("灵气复苏 无关词"));
    expect(response.status).toBe(200);
    const payload = await response.json() as {
      keywords: ReadonlyArray<string>;
      matches: ReadonlyArray<{ boardId: string; rank: number; matchedKeywords: ReadonlyArray<string> }>;
    };
    expect(payload.keywords).toEqual(["灵气复苏", "无关词"]);
    expect(payload.matches).toHaveLength(2);
    expect(payload.matches.map((match) => match.boardId).sort()).toEqual(["toutiao", "zhihu"]);
    for (const match of payload.matches) expect(match.matchedKeywords).toEqual(["灵气复苏"]);
  });

  it("rejects punctuation-only search and ignores empty normalized tokens in mixed search", async () => {
    const routes = await app();
    expect((await routes.request("/api/v1/tianmo/hotboard/search?keyword=!!!")).status).toBe(400);
    const response = await routes.request("/api/v1/tianmo/hotboard/search?keyword=" + encodeURIComponent("!!! 灵气复苏"));
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.keywords).toEqual(["灵气复苏"]);
    expect(payload.matches).toHaveLength(2);
    for (const match of payload.matches) expect(match.matchedKeywords).toEqual(["灵气复苏"]);
  });

  it("does not merge topics whose normalized titles differ", async () => {
    mockPlatformFetch();
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/aggregate");
    expect(response.status).toBe(200);
    const { topics } = await response.json() as { topics: ReadonlyArray<unknown> };
    // 头条「灵气复苏引发全球热议」与知乎「灵气复苏引发全球热议,如何应对?」归一化后不同,不合并;
    // 其余独占话题只覆盖 1 个平台,进不了总榜。
    expect(topics).toHaveLength(0);
  });

  it("merges identical titles across boards", async () => {
    await snapshot("toutiao", ["完全同题话题"]);
    await snapshot("thepaper", ["完全同题话题"]);
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/aggregate");
    const { topics } = await response.json() as { topics: ReadonlyArray<{ title: string; platformCount: number; occurrences: unknown[] }> };
    expect(topics[0]).toMatchObject({ title: "完全同题话题", platformCount: 2 });
    expect(topics[0]!.occurrences).toEqual(expect.arrayContaining([
      expect.objectContaining({ boardId: "toutiao", rank: 1, url: "https://example.com/toutiao/0" }),
      expect.objectContaining({ boardId: "thepaper", rank: 1, url: "https://example.com/thepaper/0" }),
    ]));
    await routes.request("/api/v1/tianmo/hotboard/subscriptions/thepaper", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }),
    });
    expect((await (await routes.request("/api/v1/tianmo/hotboard/aggregate")).json()).topics).toEqual([]);
  });

  it("returns an empty board before the first snapshot without triggering an upstream request", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("upstream offline"));
    const routes = await app();
    const response = await routes.request("/api/v1/tianmo/hotboard/boards/weibo");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ board: { id: "weibo", items: [] } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

/*
 * 这一组碰真存储（封榜快照 / 关键词榜 / 平台订阅都在 Postgres），
 * 与上面的快照读取组共用真实迁移生成的隔离 schema。
 */
describeDb("tianmo hotboard fusion routes (灵感直通 + 关键词订阅榜)", () => {
beforeEach(async () => {
    // 关键词榜写接口收 admin：给测试身份一个管理员行。
    await pg.pool.query(
      `INSERT INTO app_user (slug, email, username, role) VALUES ('1','admin@example.com','admin-a','admin')
       ON CONFLICT (slug) DO UPDATE SET role = 'admin'`,
    );
  });

  async function fusionApp(): Promise<{ routes: ReturnType<typeof createEngineRoutes>; runtime: StudioHotboardRuntime; stub: ReturnType<typeof tianmoRuntimeStub> }> {
    const root = await mkdtemp(join(tmpdir(), "skoob-hotboard-fusion-"));
    roots.push(root);
    const runtime = createStudioHotboardRuntime({ projectRoot: root });
    const stub = tianmoRuntimeStub();
    const routes = createEngineRoutes({ projectRoot: root, tianmoRuntime: stub, hotboardRuntime: runtime });
    return { routes, runtime, stub };
  }

  it("persists snapshots in background and evaluates keyword boards with history", async () => {
    mockPlatformFetch();
    const { routes, runtime } = await fusionApp();
    await runtime.refreshAndPersist();

    expect((await routes.request("/api/v1/tianmo/hotboard/keyword-boards")).status).toBe(200);

    // 关键词榜是平台级资源（写接口收 admin）：用管理员身份创建。
    const created = await routes.request("/api/v1/tianmo/hotboard/keyword-boards", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer test-token", "X-Skoob-User": "1" },
      body: JSON.stringify({ name: "灵气复苏线", keywords: "灵气复苏 修仙" }),
    });
    expect(created.status).toBe(201);
    const { board } = await created.json() as { board: { id: string; keywords: string[] } };
    expect(board.keywords).toEqual(["灵气复苏", "修仙"]);

    const list = await routes.request("/api/v1/tianmo/hotboard/keyword-boards");
    const payload = await list.json() as {
      boards: ReadonlyArray<{
        board: { id: string };
        matches: ReadonlyArray<{ boardId: string; item: { title: string } }>;
        history: ReadonlyArray<{ title: string; entries: ReadonlyArray<{ boardId: string; rank: number }> }>;
      }>;
    };
    expect(payload.boards).toHaveLength(1);
    // 头条与知乎都命中「灵气复苏…」话题。
    expect(payload.boards[0]!.matches.map((match) => match.boardId).sort()).toEqual(["toutiao", "zhihu"]);
    const topic = payload.boards[0]!.history.find((entry) => entry.title.includes("灵气复苏"));
    expect(topic?.entries.length).toBeGreaterThan(0);

    const history = await routes.request(`/api/v1/tianmo/hotboard/boards/toutiao/history?keyword=${encodeURIComponent("灵气复苏")}`);
    const historyPayload = await history.json() as { history: ReadonlyArray<{ boardId: string; rank: number }> };
    expect(historyPayload.history[0]).toMatchObject({ boardId: "toutiao", rank: 1 });

    expect((await routes.request(`/api/v1/tianmo/hotboard/keyword-boards/${board.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json", Authorization: "Bearer test-token", "X-Skoob-User": "1" },
      body: JSON.stringify({ name: "灵气复苏线", keywords: "灵气复苏", enabled: false }),
    })).status).toBe(200);
    // 停用的榜单不再返回。
    const afterDisable = await routes.request("/api/v1/tianmo/hotboard/keyword-boards");
    expect(((await afterDisable.json()) as { boards: unknown[] }).boards).toHaveLength(0);
    expect((await routes.request(`/api/v1/tianmo/hotboard/keyword-boards/${board.id}`, { method: "DELETE", headers: { Authorization: "Bearer test-token", "X-Skoob-User": "1" } })).status).toBe(200);
    runtime.close();
  });

  it("manages platform subscriptions and scopes display/collection to them (单一配置源)", async () => {
    mockPlatformFetch();
    const { routes, runtime } = await fusionApp();

    const list = await routes.request("/api/v1/tianmo/hotboard/subscriptions");
    expect(list.status).toBe(200);
    const payload = await list.json() as {
      subscriptions: ReadonlyArray<{ boardId: string; enabled: boolean }>;
      total: number;
      enabledCount: number;
    };
    expect(payload.total).toBe(HOTBOARD_SOURCES.length);
    expect(payload.enabledCount).toBe(HOTBOARD_SOURCES.length);

    await seedSnapshots();
    const before = await routes.request("/api/v1/tianmo/hotboard/boards?category=china");
    expect(((await before.json()) as { boards: ReadonlyArray<{ id: string }> }).boards).toHaveLength(2);

    // 关掉知乎:热榜页、检索、聚合立即不再包含它(开关即唯一配置)。
    const toggle = await routes.request("/api/v1/tianmo/hotboard/subscriptions/zhihu", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(toggle.status).toBe(200);
    expect(await (await toggle.json() as Promise<{ subscription: { enabled: boolean } }>).subscription.enabled).toBe(false);

    const after = await routes.request("/api/v1/tianmo/hotboard/boards?category=china");
    const afterBoards = ((await after.json()) as { boards: ReadonlyArray<{ id: string }> }).boards;
    expect(afterBoards).toHaveLength(1);
    expect(afterBoards.some((board) => board.id === "zhihu")).toBe(false);

    const search = await routes.request(`/api/v1/tianmo/hotboard/search?keyword=${encodeURIComponent("灵气复苏")}`);
    expect(((await search.json()) as { matches: ReadonlyArray<{ boardId: string }> }).matches.map((match) => match.boardId))
      .not.toContain("zhihu");

    // 配置页渠道列表读取同一订阅块。
    const sourcesPayload = await (await routes.request("/api/v1/tianmo/sources")).json() as {
      hotboard: { total: number; enabledCount: number };
    };
    expect(sourcesPayload.hotboard).toMatchObject({ total: HOTBOARD_SOURCES.length, enabledCount: HOTBOARD_SOURCES.length - 1 });

    expect((await routes.request("/api/v1/tianmo/hotboard/subscriptions/nope", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    })).status).toBe(404);
    expect((await routes.request("/api/v1/tianmo/hotboard/subscriptions/weibo", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: "yes" }),
    })).status).toBe(400);
    runtime.close();
  });

  it("feeds resolved hotboard items into the existing inspiration pipeline", async () => {
    mockPlatformFetch();
    const { routes, runtime, stub } = await fusionApp();
    await runtime.refreshAndPersist();
    const response = await routes.request("/api/v1/tianmo/hotboard/inspirations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ boardId: "toutiao", itemId: "c-1" }, { boardId: "zhihu", itemId: "1" }] }),
    });
    expect(response.status).toBe(202);
    const payload = await response.json() as { runId: string };
    expect(payload.runId).toBe("run-hotboard-1");
    expect(stub.enqueueHotboardInspiration).toHaveBeenCalledWith({
      items: [
        { boardId: "toutiao", item: expect.objectContaining({ id: "c-1", title: "灵气复苏引发全球热议" }) },
        { boardId: "zhihu", item: expect.objectContaining({ id: "1" }) },
      ],
    });
    expect(stub.tick).toHaveBeenCalled();

    const missing = await routes.request("/api/v1/tianmo/hotboard/inspirations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ boardId: "toutiao", itemId: "no-such-item" }] }),
    });
    expect(missing.status).toBe(404);
    runtime.close();
  });
});
