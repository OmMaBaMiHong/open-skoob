import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { CloudTemplates, mergeCloudCatalog, templateCloudOrigin } from "./cloud-templates.js";
import { createCatalogResponseCache } from "./catalog-response-cache.js";
import { GeneralExpertTeamTools } from "./general-agent/expert-team-tools.js";

const book = (slug: string, status = "ready") => ({ slug, title: slug, deconstructionStatus: status, coverUrl: "/api/v1/covers/file/asset/1493" });
const catalog = (...books: ReturnType<typeof book>[]) => ({ authors: [{ name: "公开模板", slug: "author", books }] });
const identity = { userId: "reader", accessToken: "reader-token", loggedIn: true };

describe("cloud template references", () => {
  it("preserves the cloud source through selection without binding remote numeric assets to the local database", async () => {
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: async () => Response.json({
      slug: "remote", graphId: "remote", title: "远端母本", skillId: "novel-source-remote-revision", templateAssetId: "12", sourceBookAssetId: "14", sourceBlobKey: "remote-object",
      agents: [{ uid: "a_remote", graphId: "remote" }],
    }) });
    const app = new Hono(); app.use("*", cloud.middleware(async () => identity));
    const selected = await (await app.request("/api/v1/tianwang/books/cloud%3Aremote/use?purpose=reference")).json();
    expect(selected).toMatchObject({ slug: "cloud:remote", graphId: "cloud:remote", skillId: "cloud:remote", sourceBlobKey: null, agents: [{ uid: "cloud:a_remote" }] });
    expect(selected).not.toHaveProperty("templateAssetId"); expect(selected).not.toHaveProperty("sourceBookAssetId");
  });
  it("pages from local cards into cloud cards without skipping remote members", async () => {
    const remoteRows = [{ uid: "remote-1" }, { uid: "remote-2" }, { uid: "remote-3" }];
    const upstream = vi.fn(async (input: string | URL | Request) => {
      const q = new URL(String(input)).searchParams;
      return Response.json({ agents: remoteRows.slice(Number(q.get("offset")), Number(q.get("offset")) + Number(q.get("limit"))) });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    const app = new Hono(); app.use("*", cloud.middleware(async () => identity));
    const locals = [{ uid: "local-1" }, { uid: "local-2" }, { uid: "local-3" }];
    app.get("/api/v1/tianyan/agent-cards", c => c.json({ total: locals.length, agents: locals.slice(Number(c.req.query("offset")), Number(c.req.query("offset")) + 2) }));
    const collected: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = await (await app.request(`/api/v1/tianyan/agent-cards?limit=2&offset=${offset}&q=角色`)).json();
      collected.push(...page.agents.map((a: { uid: string }) => a.uid));
    }
    expect(collected).toEqual(["local-1", "local-2", "local-3", "cloud:remote-1", "cloud:remote-2", "cloud:remote-3"]);
    expect(upstream).toHaveBeenCalledTimes(2);
    for (const filter of ["scope=bot-candidates", "uid=local-3"]) {
      const scoped = await (await app.request(`/api/v1/tianyan/agent-cards?limit=2&offset=2&${filter}`)).json();
      expect(scoped.agents).toEqual([{ uid: "local-3" }]);
    }
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it("uses cloud dossiers and paged chapters in local tools without opening the local graph or preloading profiles", async () => {
    const calls: string[] = [];
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: async input => {
      const path = decodeURIComponent(new URL(String(input)).pathname); calls.push(path);
      if (path.endsWith("/teams")) return Response.json({ teams: [{ bookId: "同名书", title: "云端原作", agentCount: 5000 }] });
      if (path.endsWith("/members")) return Response.json({ agents: [{ uid: "a_one", name: "云端角色", graphId: "同名书" }] });
      if (path.endsWith("/a_one")) return Response.json({ agent: { uid: "a_one", graphId: "同名书", persona: "真实云端人设" } });
      if (path.endsWith("/chapters/1")) return Response.json({ content: "正文".repeat(7000) });
      return Response.json({ categories: [{ kind: "entity:Character", count: 5000 }] });
    } });
    const app = new Hono(); app.use("*", cloud.middleware(async () => identity)); app.get("*", c => c.json({ teams: [] }));
    await app.request("/api/v1/tianyan/teams"); calls.length = 0;
    const graph = vi.fn(async () => { throw new Error("must stay cloud"); });
    const experts = new GeneralExpertTeamTools(graph, cloud);
    const ref = { kind: "book-team", id: "cloud:同名书" };
    expect(await experts.context("reader", ref)).toMatchObject({ bookId: ref.id, totalMembers: 5000, members: [] });
    expect(calls).toEqual(["/api/v1/tianyan/teams"]);
    const tools = experts.capabilities({ ownerId: "reader" }, { capabilityRefs: [ref] } as never);
    const invoke = (name: string, args: Record<string, unknown>) => tools.find(t => t.tool.name === name)!.tool.execute("read", args);
    expect((await invoke("list_book_experts", { bookId: "母本", limit: 40 })).details).toMatchObject({ members: [{ uid: "cloud:a_one", name: "云端角色" }] });
    expect((await invoke("read_book_expert", { uid: "cloud:a_one" })).details).toMatchObject({ agent: { persona: "真实云端人设" } });
    const chapter = (await invoke("read_book_chapter", { bookId: ref.id, chapter: 1 })).details as { text: string; nextOffset: number };
    expect(chapter.text.length).toBe(12000); expect(chapter.nextOffset).toBe(12000);
    expect(graph).not.toHaveBeenCalled();
    await expect(experts.context("another-account", ref)).rejects.toMatchObject({ code: "CLOUD_LOGIN_REQUIRED" });
    await expect(invoke("read_book_expert", { uid: "cloud:../secret" })).rejects.toMatchObject({ code: "INVALID_CLOUD_REFERENCE" });
  });
  it("merges account directories without conflating local and remote IDs, and routes private Chinese references", async () => {
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer reader-token");
      const path = decodeURIComponent(new URL(String(input)).pathname);
      if (path.endsWith("/teams")) return Response.json({ teams: [{ bookId: "同名书", title: "云端私有作品", agentCount: 2 }] });
      if (path.endsWith("/books")) return Response.json({ books: [{ id: "同名书", title: "云端私有作品" }] });
      if (path.endsWith("/members")) return Response.json({ agents: [{ uid: "a_one", graphId: "同名书", name: "真实成员" }] });
      return Response.json({ agent: { uid: "a_one", graphId: "同名书", persona: "完整云端档案" } });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    const app = new Hono();
    app.use("*", cloud.middleware(async () => identity));
    app.get("/api/v1/tianyan/teams", c => c.json({ teams: [{ bookId: "同名书", title: "本地作品", agentCount: 1 }] }));
    app.get("/api/v1/books", c => c.json({ books: [{ id: "同名书", title: "本地作品" }] }));
    app.all("*", c => c.json({ local: true }));
    const teams = await (await app.request("/api/v1/tianyan/teams")).json();
    expect(teams.teams.map((t: { bookId: string }) => t.bookId)).toEqual(["同名书", "cloud:同名书"]);
    expect((await (await app.request("/api/v1/books")).json()).books.map((b: { id: string }) => b.id)).toEqual(["同名书", "cloud:同名书"]);
    const members = await (await app.request("/api/v1/tianyan/teams/cloud%3A%E5%90%8C%E5%90%8D%E4%B9%A6/members?limit=1&offset=0")).json();
    expect(members.agents[0]).toMatchObject({ uid: "cloud:a_one", graphId: "cloud:同名书" });
    expect((await (await app.request("/api/v1/tianyan/agents/cloud%3Aa_one")).json()).agent.persona).toBe("完整云端档案");
  });

  it("reads each library source independently and keeps remote project IDs on the remote origin", async () => {
    const paths = {
      books: ["books", { id: "7", kind: "short" }],
      screenplays: ["projects", { id: "7" }],
      productions: ["projects", { id: "7" }],
      "deconstruction-records": ["records", { slug: "same", coverUrl: "/cover/7" }],
    } as const;
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer reader-token");
      const url = new URL(String(input));
      const endpoint = url.pathname.split("/").at(-1) as keyof typeof paths;
      const [key, item] = paths[endpoint];
      return Response.json({ [key]: [item], nextCursor: "2" });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    const app = new Hono(); app.use("*", cloud.middleware(async () => identity));
    for (const [endpoint, [key]] of Object.entries(paths)) {
      app.get(`/api/v1/${endpoint}`, c => c.json({ [key]: [{ id: "7", title: "本地" }] }));
    }
    for (const [endpoint, [key]] of Object.entries(paths)) {
      const local = await (await app.request(`/api/v1/${endpoint}?librarySource=local`)).json();
      expect(local[key]).toMatchObject([{ id: "7", title: "本地" }]);
    }
    expect(upstream).not.toHaveBeenCalled();
    for (const [endpoint, [key, item]] of Object.entries(paths)) {
      const response = await app.request(`/api/v1/${endpoint}?librarySource=cloud&cursor=6&deleted=1&q=正文&include=cover`);
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toMatchObject({ cloudStatus: "connected", cloudOrigin: "https://skoob.cc", nextCursor: "2" });
      expect(result[key]).toMatchObject([endpoint === "books" ? { id: "cloud:7", kind: "short", resourceOrigin: "cloud" }
        : endpoint === "deconstruction-records" ? { slug: "same", coverUrl: "https://skoob.cc/cover/7" } : item]);
    }
    expect(upstream.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual([
      "", "?q=%E6%AD%A3%E6%96%87&deleted=1&cursor=6", "?q=%E6%AD%A3%E6%96%87&deleted=1&cursor=6", "?deleted=1&include=cover",
    ]);
    upstream.mockRejectedValueOnce(new Error("offline"));
    const unavailable = await app.request("/api/v1/deconstruction-records?librarySource=cloud");
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).not.toHaveProperty("records");
  });

  it("preserves local directories when cloud is offline and never reads private directories anonymously", async () => {
    const upstream = vi.fn(async () => { throw new Error("offline"); });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    let reader = identity;
    const app = new Hono();
    app.use("*", cloud.middleware(async () => reader));
    app.get("/api/v1/tianyan/teams", c => c.json({ teams: [{ bookId: "local" }] }));
    const data = await (await app.request("/api/v1/tianyan/teams")).json();
    expect(data).toMatchObject({ teams: [{ bookId: "local" }], cloudStatus: "unavailable" });
    reader = { userId: null, accessToken: null, loggedIn: false } as never;
    upstream.mockClear();
    await app.request("/api/v1/tianyan/teams");
    expect(upstream).not.toHaveBeenCalled();
  });
  afterEach(() => vi.unstubAllEnvs());
  it("connects local development to the official catalog but never relays production to itself", () => {
    vi.stubEnv("SKOOB_ROLE", ""); vi.stubEnv("SKOOB_CLOUD_ORIGIN", undefined); vi.stubEnv("SKOOB_TIANWANG_ORIGIN", undefined);
    vi.stubEnv("NODE_ENV", "development");
    expect(templateCloudOrigin()).toBe("https://skoob.cc");
    vi.stubEnv("NODE_ENV", "production");
    expect(templateCloudOrigin()).toBeNull();
    vi.stubEnv("SKOOB_TIANWANG_ORIGIN", "https://skoob.cc"); vi.stubEnv("SKOOB_ROLE", "platform");
    expect(templateCloudOrigin()).toBeNull();
  });
  it("merges cloud-only books, replaces local pending previews, and preserves local ready books", () => {
    const result = mergeCloudCatalog(catalog(book("local"), book("both", "not_started")), catalog(book("remote"), book("both"), book("local")), "https://skoob.cc");
    const books = result.authors.flatMap(a => a.books);
    expect(books.map(b => b.slug)).toEqual(["local", "cloud:remote", "cloud:both"]);
    expect(books[1].coverUrl).toBe("https://skoob.cc/api/v1/covers/file/asset/1493");
    expect(books[1]).toMatchObject({ sourceSlug: "remote" });
    expect(result.cloudOrigin).toBe("https://skoob.cc");
    expect(result.totalBooks).toBe(3);
  });
  it("keeps the owner's in-progress local manuscript and never imports private remote uploads", () => {
    const local = { authors: [{ name: "我的母本", slug: "_mine", books: [book("same", "in_progress")] }] };
    const remote = { authors: [...catalog(book("same")).authors, { name: "我的母本", slug: "_mine", books: [book("private")] }] };
    const result = mergeCloudCatalog(local, remote, "https://skoob.cc");
    expect(result.authors.flatMap(a => a.books.map(b => b.slug))).toEqual(["same"]);
  });

  function fixture() {
    const seen: { path: string; purpose: string | null; auth: string | null; user: string | null; method: string; body: string | null }[] = [];
    let publicBook = true;
    let useStatus = 200;
    let skillAvailable = true;
    let referenceSkillId = "novel-source-remote-v1";
    let referenceText = "同进度循环：第 17-18 章的冲突升级与伏笔兑现";
    let unlockStatus = 200;
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsedUrl = new URL(String(url));
      const path = parsedUrl.pathname;
      const headers = new Headers(init?.headers);
      seen.push({ path, purpose: parsedUrl.searchParams.get("purpose"), auth: headers.get("authorization"), user: headers.get("x-skoob-user"), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      expect(headers.get("x-skoob-relay")).toBe("1");
      if (path.endsWith("/catalog")) return Response.json(catalog(book("remote")));
      if (path.endsWith("/book-unlock")) return Response.json(unlockStatus === 200 ? { ok: true, granted: true } : {
        error: { code: "PRICE_CHANGED", unlock: { assetId: "12", graphId: "remote", priceYuan: 2 } },
      }, { status: unlockStatus });
      if (path.endsWith("/publication")) return Response.json({ public: publicBook, canManage: true, canPublish: true });
      if (path.endsWith("/use")) return Response.json(useStatus === 200 ? { slug: "remote", title: "远端书", agents: [], graphId: "remote", ...(skillAvailable ? { skillId: "novel-source-remote-v1" } : {}) } : { error: { code: "MEMBER_REQUIRED", message: "需要权益" } }, { status: useStatus });
      if (!publicBook && !path.endsWith("/publication")) return Response.json({ error: { code: "UNLOCK_REQUIRED", message: "私密模板需要解锁" } }, { status: 403 });
      if (!skillAvailable && path.endsWith("/reference")) return Response.json({ error: { code: "SOURCE_NOT_READY", message: "尚未开放按需查询" } }, { status: 409 });
      if (useStatus !== 200 && path.endsWith("/reference")) return Response.json({ error: { code: "UNLOCK_REQUIRED", message: "需要授权" } }, { status: 403 });
      if (path.endsWith("/assets")) return Response.json({ title: "远端书", categories: [{ kind: "entity:Character", count: 1 }] });
      if (path.endsWith("/entity%3ACharacter")) return Response.json({ items: [{ id: "a", title: "真实角色" }], total: 1 });
      if (path.endsWith("/reference")) return Response.json({ skillId: referenceSkillId, text: referenceText });
      return Response.json({ deconstruction: { title: "远端书", slug: "remote" } });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: fetcher });
    const app = new Hono();
    app.use("*", cloud.middleware(async c => c.req.header("authorization") ? identity : { userId: null, accessToken: null, loggedIn: false }));
    app.use("*", createCatalogResponseCache());
    app.get("/api/v1/tianwang/catalog", c => c.json(catalog(book("local"))));
    app.all("*", c => c.json({ local: true }));
    return { app, cloud, fetcher, seen, changePrice: () => { unlockStatus = 409; }, withdraw: () => { publicBook = false; }, denyUse: () => { useStatus = 403; }, hideSkill: () => { skillAvailable = false; }, setReferenceSkillId: (id: string) => { referenceSkillId = id; }, setReferenceText: (text: string) => { referenceText = text; } };
  }

  it("loads public cloud catalog anonymously and preserves local data", async () => {
    const f = fixture();
    const data = await (await f.app.request("/api/v1/tianwang/catalog")).json();
    expect(data.cloudStatus).toBe("connected");
    expect(data.authors[0].books[0].slug).toBe("local");
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const connected = await (await f.app.request("/api/v1/tianwang/catalog", { headers: { Authorization: "Bearer reader-token" } })).json();
    expect(connected.totalBooks).toBe(2);
    // Directory is public-only even when the reader owns private remote books.
    expect(f.seen[0].auth).toBeNull();
    expect(f.seen[1].auth).toBe("Bearer reader-token");
  });

  it("reads official brainstorm pages, details and images without forwarding local identity", async () => {
    const upstream = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.has("Authorization")).toBe(false);
      expect(headers.has("X-Skoob-User")).toBe(false);
      return String(input).includes("/image")
        ? new Response("image-bytes", { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=3600" } })
        : Response.json({ cards: [{ id: "bs-official" }], nextCursor: "bs-official" });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    const app = new Hono();
    app.use("*", cloud.middleware(async () => identity));
    app.all("*", c => c.json({ local: true }));
    const page = await app.request("/api/v1/tianmo/brainstorm/cards?limit=12&after=bs-before&summary=1&userId=private-reader");
    expect(await page.json()).toEqual({ cards: [{ id: "bs-official" }], nextCursor: "bs-official" });
    expect(String(upstream.mock.calls[0][0])).toBe("https://skoob.cc/api/v1/tianmo/brainstorm/cards?limit=12&after=bs-before&summary=1");
    await app.request("/api/v1/tianmo/brainstorm/cards/bs-official");
    expect(String(upstream.mock.calls[1][0])).toBe("https://skoob.cc/api/v1/tianmo/brainstorm/cards/bs-official");
    const image = await app.request("/api/v1/tianmo/brainstorm/cards/bs-official/image?v=cover-1&variant=preview-v1");
    expect(await image.text()).toBe("image-bytes");
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(String(upstream.mock.calls[2][0])).toBe("https://skoob.cc/api/v1/tianmo/brainstorm/cards/bs-official/image?v=cover-1&variant=preview-v1");
    await app.request("/api/v1/tianmo/brainstorm/cards/bs-official", { method: "POST" });
    await app.request("/api/v1/tianmo/brainstorm/cards/invalid");
    await app.request("/api/v1/tianmo/brainstorm/cards", { headers: { "X-Skoob-Relay": "1" } });
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it("reports unavailable official brainstorms instead of substituting local cards", async () => {
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: async () => { throw new Error("offline"); } });
    const app = new Hono();
    app.use("*", cloud.middleware(async () => identity));
    app.get("*", c => c.json({ cards: [{ id: "bs-local" }] }));
    const response = await app.request("/api/v1/tianmo/brainstorm/cards");
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("CLOUD_UNAVAILABLE");
  });

  it("starts the upstream directory before waiting for the local directory", async () => {
    const upstream = vi.fn(async () => Response.json(catalog(book("remote"))));
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: upstream });
    const app = new Hono();
    app.use("*", cloud.middleware(async () => identity));
    app.get("/api/v1/tianwang/catalog", c => {
      expect(upstream).toHaveBeenCalledTimes(1);
      return c.json(catalog(book("local")));
    });
    const response = await app.request("/api/v1/tianwang/catalog");
    expect(response.status).toBe(200);
    expect((await response.json()).authors.flatMap((a: { books: { slug: string }[] }) => a.books.map(b => b.slug))).toEqual(["local", "cloud:remote"]);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("routes a paid public cloud unlock once to the remote asset and preserves price-change confirmation", async () => {
    const f = fixture();
    const body = JSON.stringify({ assetId: "12", graphId: "cloud:remote", expectedPriceYuan: 0 });
    expect((await f.app.request("/api/v1/book-unlock", { method: "POST", body })).status).toBe(401);
    expect(f.fetcher).not.toHaveBeenCalled();
    const headers = { Authorization: "Bearer reader-token", "Content-Type": "application/json" };
    const result = await f.app.request("/api/v1/book-unlock", { method: "POST", headers, body });
    expect(await result.json()).toEqual({ ok: true, granted: true });
    expect(f.seen).toEqual([expect.objectContaining({ path: "/api/v1/book-unlock", method: "POST", auth: "Bearer reader-token", body: JSON.stringify({ assetId: "12", expectedPriceYuan: 0 }) })]);
    f.changePrice();
    const changed = await f.app.request("/api/v1/book-unlock", { method: "POST", headers, body });
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: { unlock: { graphId: "cloud:remote", priceYuan: 2 } } });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  });

  it("routes a cloud detail to the cloud and never exposes remote management controls", async () => {
    const f = fixture();
    const headers = { Authorization: "Bearer reader-token" };
    const detail = await f.app.request("/api/v1/deconstructions/cloud%3Aremote", { headers });
    expect((await detail.json()).deconstruction.title).toBe("远端书");
    expect(f.seen.at(-1)).toMatchObject({ auth: "Bearer reader-token" });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    const publication = await f.app.request("/api/v1/deconstructions/cloud%3Aremote/publication", { headers });
    expect(await publication.json()).toMatchObject({ public: true, canManage: false, canPublish: false });
    for (const path of ["/deconstructions/cloud%3Aremote/reset", "/tianwang/sources/cloud%3Aremote/original"]) {
      expect((await f.app.request("/api/v1" + path, { method: "POST", headers })).status).toBe(403);
    }
  });

  it("checks the actual data endpoint instead of trusting a cached card", async () => {
    const f = fixture(); const headers = { Authorization: "Bearer reader-token" };
    f.denyUse();
    const denied = await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use", { headers });
    expect(denied.status).toBe(403);
    expect((await denied.json()).error.code).toBe("MEMBER_REQUIRED");
    expect(f.seen.at(-1)).toMatchObject({ path: "/api/v1/tianwang/books/remote/use", purpose: null });
    f.withdraw();
    expect((await f.app.request("/api/v1/deconstructions/cloud%3Aremote/assets", { headers })).status).toBe(403);
  });

  it("forwards only purpose=reference on the cloud book use proxy", async () => {
    const f = fixture();
    const headers = { Authorization: "Bearer reader-token" };

    await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use?purpose=reference", { headers });
    expect(f.seen.at(-1)).toMatchObject({ path: "/api/v1/tianwang/books/remote/use", purpose: "reference" });

    await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use?purpose=create_book", { headers });
    expect(f.seen.at(-1)).toMatchObject({ path: "/api/v1/tianwang/books/remote/use", purpose: null });

    await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use", { headers });
    expect(f.seen.at(-1)).toMatchObject({ path: "/api/v1/tianwang/books/remote/use", purpose: null });
  });

  it("provides a directory and on-demand paging for non-core cloud assets, rechecking withdrawal", async () => {
    const f = fixture();
    await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use", { headers: { Authorization: "Bearer reader-token" } });
    const skill = await f.cloud.creationSkill("reader", "cloud:remote");
    expect(skill.id).toBe("cloud:remote");
    expect(skill.body).toContain("entity:Character");
    expect(skill.body).toContain("read_cloud_book_assets");
    expect(skill.body).toContain("官网现有的母本原文查证入口");
    expect(skill.body).toContain("按目录和 offset 分页");
    expect(skill.body).not.toContain("真实角色");
    await expect(f.cloud.creationSkill("another-reader", "cloud:remote")).resolves.toMatchObject({ id: "cloud:remote" });
    f.withdraw();
    await expect(f.cloud.creationSkill("reader", "cloud:remote")).rejects.toThrow("解锁");

  });

  it("loads only the selected directory and leaves analytical pages to model-driven reads", async () => {
    const requested: string[] = [];
    let useChecks = 0;
    let publicationChecks = 0;
    const categories = [
      { kind: "opening", count: 1 }, { kind: "outlines", count: 51 }, { kind: "golden-three", count: 1 },
      { kind: "writing-knowledge", count: 6 }, { kind: "entity:Rule", count: 8 }, { kind: "entity:Character", count: 80 },
    ];
    const longAnalysis = `开篇分析 ${"分析事实".repeat(7_000)}`;
    const sourceQuotes = ["RAW_OPENING_HOOK_TEXT", "RAW_OPENING_LINE_TEXT", "RAW_GOLDEN_LINE_TEXT", "RAW_CHAPTER_EVIDENCE"];
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith("/publication")) { publicationChecks += 1; return Response.json({ public: true }); }
      if (parsed.pathname.endsWith("/use")) { useChecks += 1; return Response.json({ title: "远端书", slug: "remote" }); }
      if (parsed.pathname.endsWith("/assets")) return Response.json({ categories });
      const kind = decodeURIComponent(parsed.pathname.split("/").at(-1)!);
      const offset = Number(parsed.searchParams.get("offset") ?? 0);
      requested.push(`${kind}:${offset}`);
      if (kind === "outlines") {
        const items = Array.from({ length: Math.max(0, Math.min(50, 51 - offset)) }, (_, i) => ({
          id: `outline-${offset + i}`, name: `大纲 ${offset + i}`, kind: "主线", summary: `逆向大纲完整结构 ${offset + i}`,
          fields: [{ label: "内容", value: `大纲内容 ${offset + i}` }],
        }));
        return Response.json({ items, total: 51 });
      }
      if (kind === "opening") return Response.json({ items: [
        { id: "opening-craft", name: "开篇手法", summary: longAnalysis, fields: [
          { label: "主角亮相", value: "先展示窘境，再亮出应对能力" },
          { label: "金手指", value: "能力在第一次危机中自然呈现" },
          { label: "第一个钩子", value: `设问式（第 1 章）：${sourceQuotes[0]}` },
        ] },
        { id: "style", name: "文风画像", summary: "短句推进", fields: [{ label: "句子节奏", value: "短句快切" }] },
      ], total: 2 });
      return Response.json({ items: [
        { id: "approach", name: "开篇打法", summary: "先立目标，再用小危机验证规则" },
        { id: "golden-lines", name: "开篇金句", kind: "2 句", table: { columns: ["原句", "作用", "章"], rows: [
          [sourceQuotes[1], "开篇第一句", "1"], [sourceQuotes[2], "人物宣言", "2"],
        ] } },
        { id: "chapter-1", name: "第 1 章", kind: "1 个手法", table: { columns: ["手法", "怎么写的", "原文依据"], rows: [
          ["冲突前置", "先让主角做出有代价的选择", sourceQuotes[3]],
        ] } },
        { id: "cautions", name: "照搬注意", table: { columns: ["要点"], rows: [["桥段必须按新人物因果重写"]] } },
      ], total: 4 });
    });
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: fetcher });
    const app = new Hono();
    app.use("*", cloud.middleware(async () => identity));
    app.get("/auth-check", c => c.json({ ok: true }));
    await app.request("/auth-check");
    const skill = await cloud.creationSkill("reader", "cloud:remote");
    expect(requested).toEqual([]);
    expect(skill.id).toBe("cloud:remote");
    expect(useChecks).toBe(0); expect(publicationChecks).toBe(0);
    expect(skill.body).not.toContain(longAnalysis);
    expect(sourceQuotes.every(quote => !skill.body.includes(quote))).toBe(true);
    expect(skill.body).toContain("outlines");
    expect(skill.body).toContain("writing-knowledge");
    expect(skill.body).toContain("entity:Rule");
    const tool = cloud.capabilities("reader", [{ kind: "cloud-template", id: "cloud:remote" }])[0]!.tool;
    const page = await tool.execute("read", { bookId: "cloud:remote", kind: "outlines", offset: 50 });
    expect(requested).toEqual(["outlines:50"]);
    expect(page.details).toMatchObject({ total: 51, items: [{ id: "outline-50" }] });
  });

  it("renders a cloud source reference at the requested writing progress through the official route", async () => {
    const f = fixture();
    await f.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });
    const request = {
      bookId: "local-book-is-not-forwarded",
      templateIds: ["cloud:remote", "fanfic-policy", "untrusted-policy"],
      stage: "chapter" as const,
      query: "背叛后如何兑现代价",
      chapterStart: 17,
      chapterEnd: 18,
      targetChapters: 500,
      direction: "保留背叛代价，重构人物关系",
    };

    const result = await f.cloud.sourceReference("reader", "cloud:remote", request);

    expect(result).toEqual({ skillId: "novel-source-remote-v1", text: "同进度循环：第 17-18 章的冲突升级与伏笔兑现" });
    expect(f.seen.map(entry => entry.path)).toEqual(["/api/v1/tianwang/books/remote/reference"]);
    expect(f.seen.at(-1)).toMatchObject({ method: "POST", body: JSON.stringify({
      stage: "chapter", query: request.query, chapterStart: 17, chapterEnd: 18,
      targetChapters: 500, direction: request.direction, modeId: "fanfic-policy",
    }) });
    expect(f.seen.at(-1)?.body).not.toContain("templateIds");
    expect(f.seen.at(-1)?.body).not.toContain("bookId");
    expect(f.seen.at(-1)?.body).not.toContain("owner");
  });

  it("fails closed on empty reference output or a skill ID different from the authorized /use", async () => {
    const f = fixture();
    await f.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });
    const request = { bookId: "b", templateIds: ["cloud:remote", "remold-policy"], stage: "volume" as const,
      query: "卷目标", chapterStart: 1, chapterEnd: 20, targetChapters: 500 };

    f.setReferenceText("   ");
    await expect(f.cloud.sourceReference("reader", "cloud:remote", request)).rejects.toThrow(/空/u);

    f.setReferenceText("完整循环素材");
    f.setReferenceSkillId("other-skill-id");
    await expect(f.cloud.sourceReference("reader", "cloud:remote", request)).rejects.toThrow(/Skill/u);
  });

  it("propagates cloud withdrawal and use revocation before posting a reference request", async () => {
    const f = fixture();
    await f.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });
    const request = { bookId: "b", templateIds: ["cloud:remote", "mixed-policy"], stage: "chapter" as const,
      query: "当前章目标", chapterStart: 2, chapterEnd: 2, targetChapters: 300 };

    f.withdraw();
    await expect(f.cloud.sourceReference("reader", "cloud:remote", request)).rejects.toThrow(/解锁/u);
    expect(f.seen.some(entry => entry.path.endsWith("/reference"))).toBe(true);

    const noUse = fixture();
    await noUse.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });
    noUse.denyUse();
    await expect(noUse.cloud.sourceReference("reader", "cloud:remote", request)).rejects.toThrow(/授权/u);
    expect(noUse.seen.some(entry => entry.path.endsWith("/reference"))).toBe(true);
  });

  it("marks internal context, asset, and stage-reference use checks as non-counting references", async () => {
    const f = fixture();
    await f.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });

    await f.cloud.context("reader", "cloud:remote");
    await f.cloud.assets("reader", "cloud:remote", "entity:Character", 0);
    await f.cloud.sourceReference("reader", "cloud:remote", {
      bookId: "b", templateIds: ["cloud:remote", "remold-policy"], stage: "chapter",
      query: "本章目标", chapterStart: 17, chapterEnd: 17, targetChapters: 500,
    });

    expect(f.seen.filter(entry => entry.path.endsWith("/use")).map(entry => entry.purpose))
      .toEqual([]);
  });

  it("fails closed when the authorized book has no published skill ID", async () => {
    const f = fixture();
    await f.app.request("/auth-check", { headers: { Authorization: "Bearer reader-token" } });
    f.hideSkill();
    await expect(f.cloud.sourceReference("reader", "cloud:remote", {
      bookId: "b", templateIds: ["cloud:remote", "remold-policy"], stage: "chapter",
      query: "当前章节冲突", chapterStart: 2, chapterEnd: 2, targetChapters: 300,
    })).rejects.toThrow("尚未开放按需查询");
    expect(f.seen.map(entry => entry.path)).toEqual(["/api/v1/tianwang/books/remote/reference"]);

  });

  it("makes the selected book readable by the worker with the same owner's recent login only", async () => {
    const f = fixture();
    await f.app.request("/api/v1/tianwang/books/cloud%3Aremote/use", { headers: { Authorization: "Bearer reader-token" } });
    const context = await f.cloud.context("reader", "cloud:remote");
    expect(context).toMatchObject({ title: "远端书", bookId: "cloud:remote" });
    const page = await f.cloud.assets("reader", "cloud:remote", "entity:Character", 0);
    expect(page).toMatchObject({ items: [{ title: "真实角色" }] });
    await expect(f.cloud.context("another-reader", "cloud:remote")).resolves.toMatchObject({ title: "远端书" });
    const tool = f.cloud.capabilities("reader", [{ kind: "cloud-template", id: "cloud:remote" }])[0].tool;
    await expect(tool.execute("call", { bookId: "cloud:other" })).rejects.toThrow("先选择");
    const result = await tool.execute("call", { bookId: "cloud:remote", kind: "entity:Character" });
    expect(JSON.stringify(result)).toContain("真实角色");
    f.withdraw();
    await expect(f.cloud.assets("reader", "cloud:remote", "entity:Character", 0)).rejects.toThrow("解锁");
  });

  it("does not relay relayed requests, and retains local data with an explicit outage status", async () => {
    const f = fixture();
    await f.app.request("/api/v1/tianwang/catalog", { headers: { Authorization: "Bearer reader-token", "X-Skoob-Relay": "1" } });
    expect(f.fetcher).not.toHaveBeenCalled();
    f.fetcher.mockRejectedValue(new Error("offline"));
    const data = await (await f.app.request("/api/v1/tianwang/catalog", { headers: { Authorization: "Bearer reader-token" } })).json();
    expect(data.cloudStatus).toBe("unavailable");
    expect(data.authors[0].books[0].slug).toBe("local");
  });

  it("does not let a local catalog ETag suppress fresh cloud entries", async () => {
    const f = fixture();
    const local = await f.app.request("/api/v1/tianwang/catalog", { headers: { "X-Skoob-Relay": "1" } });
    const response = await f.app.request("/api/v1/tianwang/catalog", { headers: { Authorization: "Bearer reader-token", "If-None-Match": local.headers.get("etag")! } });
    expect(response.status).toBe(200);
    expect((await response.json()).totalBooks).toBe(2);
    expect(response.headers.get("etag")).toBeNull();
  });

  it("same-process reads reuse the verified owner without making internal HTTP requests", async () => {
    const local = {
      context: vi.fn(async (owner: string) => {
        if (owner !== "reader") throw new Error("无权访问");
        return { title: "贡献成果", categories: [] };
      }),
      assets: vi.fn(async () => ({ items: [], total: 0 })),
      reference: vi.fn(async () => ({ skillId: "novel-source-local", text: "真实引用" })),
    };
    const fetcher = vi.fn();
    const cloud = new CloudTemplates({ origin: () => null, fetch: fetcher, local });
    expect(await cloud.context("reader", "cloud:contributed-test")).toMatchObject({ title: "贡献成果" });
    await expect(cloud.context("other", "cloud:contributed-test")).rejects.toThrow("无权访问");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps a cloud reference on its configured origin even when a same-slug local Skill exists", async () => {
    const local = {
      hasReady: vi.fn(async () => true), // The old heuristic would choose this unverified local copy.
      context: vi.fn(),
      assets: vi.fn(),
      reference: vi.fn(),
    };
    const fetcher = vi.fn<typeof fetch>(async (url) => Response.json(String(url).endsWith("/reference")
      ? { skillId: "novel-source-same-slug-bbbbbbbbbbbb", text: "云端直查素材" }
      : { title: "云端母本", categories: [], items: [], total: 0 }));
    const cloud = new CloudTemplates({ origin: () => "https://skoob.cc", fetch: fetcher, local });
    const ref = "cloud:same-slug";
    const req = {
      bookId: "b", templateIds: [ref, "remold-policy"], stage: "chapter" as const,
      query: "测试", chapterStart: 1, chapterEnd: 1, targetChapters: 100,
    };
    expect(await cloud.context("reader", ref)).toMatchObject({ title: "云端母本" });
    expect(await cloud.assets("reader", ref, "outlines", 0)).toMatchObject({ total: 0 });
    expect(await cloud.sourceReference("reader", ref, req)).toEqual({
      skillId: "novel-source-same-slug-bbbbbbbbbbbb", text: "云端直查素材",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const localRead of Object.values(local)) expect(localRead).not.toHaveBeenCalled();
  });

  it("downloads only the selected authorized mother package and reads its installed copy after that",async()=>{
    let installed:{slug:string;skillId:string}|null=null;
    const copy={slug:"contributed-local-selected",skillId:"novel-source-contributed-local-selected-revision"};
    const fetcher=vi.fn<typeof fetch>(async()=>Response.json({sourceId:"selected"}));
    const local={
      mother:{lookup:vi.fn(async()=>installed),install:vi.fn(async()=>{installed=copy;return copy;})},
      context:vi.fn(async()=>({title:"已下载母本",categories:[]})),
      assets:vi.fn(async()=>({items:[]})),
      reference:vi.fn(async()=>({skillId:copy.skillId,text:"本地素材"})),
    };
    const cloud=new CloudTemplates({origin:()=>"https://skoob.cc",fetch:fetcher,local});
    const app=new Hono();
    app.use("*",cloud.middleware(async()=>identity));
    const request={bookId:"b",templateIds:["cloud:selected"],stage:"chapter" as const,query:"素材",chapterStart:1,chapterEnd:1,targetChapters:10};
    const usePath="/api/v1/tianwang/books/cloud%3Aselected/use?purpose=reference";
    const [use,repeatedUse]=await Promise.all([app.request(usePath),app.request(usePath)]);
    expect(await use.json()).toMatchObject({title:"已下载母本",skillId:"cloud:selected"});
    expect(repeatedUse.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe("https://skoob.cc/api/v1/tianwang/books/selected/mother-package");
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer reader-token");
    expect(local.mother.install).toHaveBeenCalledWith("reader","https://skoob.cc","selected",{sourceId:"selected"});
    fetcher.mockRejectedValue(new Error("offline"));
    await expect(cloud.sourceReference("reader","cloud:selected",request)).resolves.toEqual({skillId:copy.skillId,text:"本地素材"});
    await cloud.assets("reader","cloud:selected","chapters");
    expect(local.reference).toHaveBeenCalledWith("reader",copy.slug,request);
    expect(local.assets).toHaveBeenCalledWith("reader",copy.slug,"chapters",0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports CLOUD_TIMEOUT (504) clearly when remote sourceReference times out", async () => {
    const timeoutErr = Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
    const cloud = new CloudTemplates({
      origin: () => "https://skoob.cc",
      fetch: async () => { throw timeoutErr; },
    });
    await expect(cloud.sourceReference("reader", "cloud:slow-book", {
      bookId: "b", templateIds: ["cloud:slow-book"], stage: "chapter",
      query: "查询", chapterStart: 1, chapterEnd: 1, targetChapters: 100,
    })).rejects.toMatchObject({ code: "CLOUD_TIMEOUT", httpStatus: 504 });
  });
});
