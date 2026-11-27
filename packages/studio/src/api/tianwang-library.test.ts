import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTianyanEngine, type TianyanEngineOptions } from "@skoob/tianyan";
import { queryStrict, syncUserFromSub2api } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";
import { createTianwangLibraryRoutes, type TianwangLibraryRouteOptions } from "./tianwang-library.js";

let projectRoot: string;
let pg: PgCatalogSchema;
beforeAll(async () => {
  pg = await createPgCatalogSchema("library_access");
  await queryStrict("INSERT INTO asset(type,slug,title,author,visibility,review_status) VALUES ('book','douluo_dalu','斗罗大陆','唐家三少','public','approved')", []);
  // 预制判定走库（slug/title/author 三处一致）；douluo_dalu 的 catalog 行只在生产库手工插过、
  // 不在迁移里，fixture 自己补一条，测试 schema 才播得出来。
  await queryStrict("INSERT INTO book_catalog(slug,title,author,category,deconstruction_status,stage) VALUES('douluo_dalu','斗罗大陆','唐家三少','fixture_preset','preset','pending')", []);
  await syncUserFromSub2api({ id: "reader" });
}, 60_000);
afterAll(async () => { await pg.cleanup(); });

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "tianwang-library-"));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function makeApp(member = false, privateResource = false, retrieval?: TianwangLibraryRouteOptions["retrieval"], privateLabel = "TemplateResourceRevision") {
  const options: TianyanEngineOptions = {
    neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
    llm: {
      async generateText() { return { text: "", toolCalls: [], finishReason: "stop" as const, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }; },
      async chat(prompt: string) { return prompt; },
      async chatWithMessages() { return "{}"; },
      async chatJson() { return { entities: [], relations: [] }; },
    },
  };
  const engine = createTianyanEngine(options);
  // 图谱在本套用例中明确为空；不要连接真实 Neo4j。
  vi.spyOn(engine.neo4j, "executeRead").mockResolvedValue(privateResource ? [{ labels: [privateLabel], props: { bundle_json: "private content" } }] : []);
  vi.spyOn(engine.neo4j, "executeWrite").mockResolvedValue([]);
  const app = createTianwangLibraryRoutes({
    getEngine: async () => engine,
    projectRoot,
    retrieval,
    membershipCheck: async () => ({ isMember: member, plan: member ? "year" : null, expiresAt: null }),
  });
  return app;
}

describe("tianwang library routes", () => {
  it("lists builtin book templates publicly (browse, no membership)", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { assets: Array<{ type: string; name: string; source: string }> };
    expect(json.assets.length).toBeGreaterThan(0);
    expect(json.assets.every((a) => a.type === "book")).toBe(true);
    expect(json.assets.some((a) => a.name === "斗罗大陆")).toBe(true);
    expect(json.assets.some((a) => a.source === "builtin")).toBe(true);
  });

  it("returns empty genre/agent lists when the graph has no assets (normal pre-launch state)", async () => {
    const genre = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=genre");
    const agent = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=agent");
    expect(((await genre.json()) as { assets: unknown[] }).assets).toEqual([]);
    expect(((await agent.json()) as { assets: unknown[] }).assets).toEqual([]);
  });

  it("returns builtin book detail publicly", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates/book:douluo_dalu");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { name: string; author?: string };
    expect(json.name).toBe("斗罗大陆");
    expect(json.author).toBe("唐家三少");
  });

  it("includes a public uploaded book without a static catalog entry or legacy graph Skill", async () => {
    await queryStrict("INSERT INTO asset(type,slug,title,visibility,review_status) VALUES ('book','uploaded-public','上传拆书成果','public','pending')", []);
    await queryStrict(`INSERT INTO book_catalog(slug,title,stage,deconstruction_status,graph_id,source_blob_key,agent_count,asset_id,
      book_chapters,scope_chapters,deconstructed_at,audit_report)
      SELECT slug,title,'ready','ready',slug,'fixture',1,id,10,10,now(),'{"passed":true}' FROM asset WHERE slug='uploaded-public'`, []);
    const app = makeApp(false);
    const listed = await (await app.request("/api/v1/tianwang-library/templates?type=book")).json();
    expect(listed.assets).toContainEqual(expect.objectContaining({ id: "book:uploaded-public", name: "上传拆书成果" }));
    const detail = await app.request("/api/v1/tianwang-library/templates/book:uploaded-public");
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ name: "上传拆书成果" });
    await expect(queryStrict("UPDATE asset SET visibility='private' WHERE slug='uploaded-public'", [])).rejects.toThrow("cannot become private");
    expect((await app.request("/api/v1/tianwang-library/templates/book:uploaded-public")).status).toBe(200);
    expect((await (await app.request("/api/v1/tianwang-library/templates?type=book")).json()).assets.some((a: { id: string }) => a.id === "book:uploaded-public")).toBe(true);
  });

  it("keeps an owner's unfinished/private book and orphan team out of the template list", async () => {
    await queryStrict("INSERT INTO asset(type,slug,title,creator_user_id,visibility) VALUES('book','owner-team','作品专家团','reader','private'),('book','orphan-team','残留专家团','reader','public')", []);
    const res = await makeApp(false).request("/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    const json = await res.json();
    expect(json.assets.some((a: { id: string }) => ["book:owner-team", "book:orphan-team"].includes(a.id))).toBe(false);
  });

  it("returns 404 for unknown asset ids", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates/book:nope-not-exist");
    expect(res.status).toBe(404);
  });

  it("blocks anonymous use with login guidance", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates/book:douluo_dalu/use");
    expect(res.status).toBe(401);
    const json = (await res.json()) as { error: string; message: string };
    expect(json.error).toBe("LOGIN_REQUIRED");
    expect(json.message).toContain("登录");
  });

  it("allows logged-in non-members to use default templates", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates/book:douluo_dalu/use", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { asset: { id: string }; graphSubset: unknown; member: { plan: string | null } };
    expect(json.asset.id).toBe("book:douluo_dalu");
    expect(json.member.plan).toBeNull();
    // 图谱未就绪：graphSubset 允许为 null（资产未在线上库生成，正常）
    expect("graphSubset" in json).toBe(true);
  });

  it("rejects incomplete legacy genre uploads instead of reporting empty resources as usable", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "genre", name: "新流派", content: "# 新流派\n设定内容" }),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "TEMPLATE_BUNDLE_REQUIRED" });
  });

  it("does not disclose private revision bodies through the generic graph node endpoint", async () => {
    const res = await makeApp(false, true).request("/api/v1/tianwang-library/graph/node/private-node");
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("private content");
  });

  it("rejects upload without type/name", async () => {
    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/upload", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });
});

/**
 * 官网库联动 —— 「A 用户上传 → B 用户的客户端看得见」这一跳。
 *
 * 客户端浏览时先打官网、再并上本地。三条不能破的规矩：
 *   1. **防自环**：官网自己不能再去请求上游，否则套娃到超时；
 *   2. **本地优先**：同 id 保留本地那条（本地的已经能直接用，官网那条还要下载）；
 *   3. **离线可用**：官网连不上就只显示本地资产，绝不卡住用户。
 */
describe("官网库联动", () => {
  const OLD = { ...process.env };
  afterEach(() => {
    process.env = { ...OLD };
    vi.unstubAllGlobals();
  });

  /** 假官网：只回一条别人上传的书。 */
  function stubPlatform(assets: unknown[], seen?: { relay?: string | null; url?: string }) {
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      if (seen) {
        seen.url = String(url);
        seen.relay = (init?.headers as Record<string, string> | undefined)?.["X-Skoob-Relay"] ?? null;
      }
      return new Response(JSON.stringify({ assets }), { status: 200 });
    }));
  }

  const REMOTE_BOOK = {
    id: "book:novel-source-someone-else", type: "book", name: "别人上传的书",
    tags: [], summary: "另一台机器拆的", source: "graph", canUse: true, origin: "platform",
  };

  it("云端已公开的资源不需要再登记到本地数据库", async () => {
    process.env.SKOOB_TIANWANG_ORIGIN = "https://platform.test";
    delete process.env.SKOOB_ROLE;
    const seen: { relay?: string | null; url?: string } = {};
    stubPlatform([REMOTE_BOOK], seen);

    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    const json = (await res.json()) as { assets: Array<{ id: string; origin: string }>; platformReachable: boolean };

    expect(json.assets.some((a) => a.id === "book:cloud:novel-source-someone-else")).toBe(true);
    expect(json.platformReachable).toBe(true);
    // 转发请求必须带 relay 头，让对端知道别再往上转
    expect(seen.relay).toBe("1");
    expect(seen.url).toContain("https://platform.test");
  });

  it("本机就是官网（SKOOB_ROLE=platform）→ 不向上游转发", async () => {
    process.env.SKOOB_ROLE = "platform";
    process.env.SKOOB_TIANWANG_ORIGIN = "https://platform.test";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("带 X-Skoob-Relay 的请求不再转发 —— 防套娃的第二道闸", async () => {
    delete process.env.SKOOB_ROLE;            // 故意不配角色，只靠 relay 头拦住
    process.env.SKOOB_TIANWANG_ORIGIN = "https://platform.test";
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const res = await makeApp(false).request(
      "http://localhost/api/v1/tianwang-library/templates?type=book",
      { headers: { "X-Skoob-Relay": "1" } },
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(((await res.json()) as { platformReachable: null }).platformReachable).toBeNull();
  });

  it("官网连不上 → 只显示本地资产，不报错不卡住", async () => {
    process.env.SKOOB_TIANWANG_ORIGIN = "https://platform.test";
    delete process.env.SKOOB_ROLE;
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED"); }));

    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    const json = (await res.json()) as { assets: unknown[]; platformReachable: boolean };
    expect(res.status).toBe(200);
    expect(json.assets.length).toBeGreaterThan(0);   // 内置书单还在
    expect(json.platformReachable).toBe(false);
  });

  it("同 id 时本地优先 —— 本地的能直接用，官网那条还要下载", async () => {
    process.env.SKOOB_TIANWANG_ORIGIN = "https://platform.test";
    delete process.env.SKOOB_ROLE;
    // 官网也有「斗罗大陆」，但本地内置书单已经有了
    stubPlatform([{ ...REMOTE_BOOK, id: "book:douluo_dalu", name: "斗罗大陆(官网版)" }]);

    const res = await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    const json = (await res.json()) as { assets: Array<{ id: string; name: string; origin: string }> };
    const hits = json.assets.filter((a) => a.id === "book:douluo_dalu");
    expect(hits).toHaveLength(1);
    expect(hits[0]!.origin).toBe("local");
    expect(hits[0]!.name).toBe("斗罗大陆");
  });

  it("origin 配成 self/none → 当作本机即官网", async () => {
    delete process.env.SKOOB_ROLE;
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const v of ["self", "none", ""]) {
      process.env.SKOOB_TIANWANG_ORIGIN = v;
      await makeApp(false).request("http://localhost/api/v1/tianwang-library/templates?type=book", { headers: { Authorization: "Bearer test", "X-Skoob-User": "reader" } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

it("prices public metadata consistently and denies private/unpaid content", async () => {
  const slug = `scope-${Date.now()}`;
  await queryStrict(`INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility,unlock_price_yuan,origin,lifecycle)
    VALUES('book',$1,'收费',$1,'system','public',2,'deconstructed','ready'),
    ('book',$2,'私密',$2,'other','private',0,'deconstructed','ready')`, [slug, `${slug}-private`]);
  await queryStrict(`INSERT INTO book_catalog(slug,title,stage,deconstruction_status,graph_id,source_blob_key,agent_count,asset_id,
    book_chapters,scope_chapters,deconstructed_at,audit_report)
    SELECT slug,title,'ready','ready',slug,'fixture',1,id,10,10,now(),'{"passed":true}' FROM asset WHERE slug=$1`, [slug]);
  const app = makeApp();
  const catalog = await (await app.request('/api/v1/tianwang-library/templates?type=book')).json();
  expect(catalog.assets).toContainEqual(expect.objectContaining({ id: `book:${slug}`, priceYuan: 2, unlocked: false, ownerId: 'system' }));
  expect(JSON.stringify(catalog)).not.toContain(`${slug}-private`);
  expect((await app.request(`/api/v1/tianwang-library/templates/book:${slug}`)).status).toBe(200);
  expect((await app.request(`/api/v1/tianwang-library/book-detail/${slug}`)).status).toBe(403);
  expect((await app.request(`/api/v1/tianwang-library/book-detail/${slug}-private`)).status).toBe(404);
});

it("scopes semantic search to the real chapter/agent collections, excluding private and unpaid books", async () => {
  await queryStrict("INSERT INTO asset(type,slug,title,graph_id,visibility,unlock_price_yuan) VALUES ('book','scope-private','private','scope-private','private',0),('book','scope-paid','paid','scope-paid','public',2)", []);
  const searchGlobal = vi.fn(async (_query: string, _limit?: number, _ids?: readonly string[]) => []);
  const response = await makeApp(false, false, { searchGlobal }).request("/api/v1/tianwang-library/graph/search?q=query&mode=rag");
  expect(response.status).toBe(200);
  expect(searchGlobal).toHaveBeenCalledWith("query", expect.any(Number), expect.arrayContaining(["douluo_dalu", "book:douluo_dalu:chapters", "book:douluo_dalu:agents"]));
  const scope = searchGlobal.mock.calls[0]![2] as string[];
  expect(scope).not.toContain("book:scope-private:chapters");
  expect(scope).not.toContain("book:scope-paid:chapters");
});

for (const label of ["ScreenplayProject","ScreenplayVersion","SourceWorkRef","AgentRef"]) {
  it(`keeps ${label} out of the public graph node endpoint`,async () => {
    const response=await makeApp(false,true,undefined,label).request("/api/v1/tianwang-library/graph/node/private-test-id");
    expect(response.status).toBe(404);
  });
}
