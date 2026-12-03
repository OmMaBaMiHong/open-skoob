// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { cacheScopeKind, cachedApiRequest, invalidateApiCacheForMutation, resetApiCacheIdentity } from "./api-cache";

it.each(["cover", "image", "video", "poster"])("refreshes expired skill %s URLs instead of replaying broken media from memory", async kind => {
  resetApiCacheIdentity();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-25T01:00:00Z"));
  try {
    const signed = (date: string) => `http://127.0.0.1:9000/preview?X-Amz-Date=${date}&X-Amz-Expires=3600&X-Amz-Signature=example`;
    const record = (url: string) => ({ skills: [{ id: "director", ...(kind === "cover" ? { coverUrl: url } : {
      presentation: { media: [{ type: kind === "image" ? "image" : "video", [kind === "poster" ? "posterUrl" : "url"]: url }] },
    }) }] });
    const old = record(signed("20261025T010000Z")), fresh = record(signed("20261025T020001Z"));
    const load = vi.fn().mockResolvedValueOnce(old).mockResolvedValue(fresh);
    const read = () => cachedApiRequest("media-owner", "/skills/store?domain=short_drama", undefined, load);
    expect(await read()).toEqual(old);
    expect(await read()).toEqual(old);
    expect(load).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-10-25T02:00:01Z"));
    expect(await read()).toEqual(fresh);
    expect(load).toHaveBeenCalledTimes(2);
    expect(await read()).toEqual(fresh);
    expect(load).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); resetApiCacheIdentity(); }
});

it("repairs an already-persisted skill summary without changing drafts or replaying expired URLs on failure", async () => {
  resetApiCacheIdentity();
  const path = "/skills?summary=1&domain=short_drama";
  const key = "skoob.api-cache.v7:" + JSON.stringify(["legacy-media-owner", path]);
  localStorage.setItem(key, JSON.stringify({ expiresAt: Date.now() + 31_536_000_000_000, data: { skills: [{
    id: "episode", coverUrl: "/cover?X-Amz-Date=20000101T000000Z&X-Amz-Expires=3600",
  }] } }));
  localStorage.setItem("skoob.draft:media-regression", "existing draft");
  try {
    const failed = vi.fn(async () => { throw new Error("offline"); });
    await expect(cachedApiRequest("legacy-media-owner", path, undefined, failed)).rejects.toThrow("offline");
    const fresh = { skills: [{ id: "episode", coverUrl: "/public-poster.png" }] };
    expect(await cachedApiRequest("legacy-media-owner", path, undefined, async () => fresh)).toEqual(fresh);
    expect(localStorage.getItem("skoob.draft:media-regression")).toBe("existing draft");
  } finally { localStorage.removeItem("skoob.draft:media-regression"); resetApiCacheIdentity(); }
});

it("still caches skill facts with public, non-expiring media permanently", async () => {
  resetApiCacheIdentity();
  const load = vi.fn(async () => ({ skills: [{ id: "episode", coverUrl: "https://cdn.test/public.webp" }] }));
  await cachedApiRequest("public-media-owner", "/skills/store", undefined, load);
  await cachedApiRequest("public-media-owner", "/skills/store", undefined, load);
  expect(load).toHaveBeenCalledOnce();
});

it("clears earlier template catalog caches on upgrade and preserves user drafts", async () => {
  localStorage.setItem("skoob.api-cache.v2:old", "private unfinished book");
  localStorage.setItem("skoob.api-cache.v3:old", "orphan team");
  localStorage.setItem("skoob.draft:book", "user draft");
  vi.resetModules();
  await import("./api-cache");
  expect(localStorage.getItem("skoob.api-cache.v2:old")).toBeNull();
  expect(localStorage.getItem("skoob.api-cache.v3:old")).toBeNull();
  expect(localStorage.getItem("skoob.draft:book")).toBe("user draft");
  localStorage.removeItem("skoob.draft:book");
});

it("shares a template prefetch with the tab read and invalidates it after publication or identity changes", async () => {
  resetApiCacheIdentity();
  let resolve!: (data: { books: string[] }) => void;
  const load = vi.fn(() => new Promise<{ books: string[] }>(done => { resolve = done; }));
  const read = () => cachedApiRequest("alice", "/tianwang/catalog", undefined, load);
  const prefetch = read(), tab = read();
  expect(load).toHaveBeenCalledOnce();
  resolve({ books: ["real template"] });
  expect(await prefetch).toEqual(await tab);
  await read(); expect(load).toHaveBeenCalledOnce();
  invalidateApiCacheForMutation("/tianwang-library/templates/book/publish");
  const refreshed = read(); resolve({ books: ["published"] }); await refreshed;
  expect(load).toHaveBeenCalledTimes(2);
  resetApiCacheIdentity();
  const afterLogin = read(); resolve({ books: ["current identity"] }); await afterLogin;
  expect(load).toHaveBeenCalledTimes(3);
});

it("reuses menu lists only within one identity, invalidates edits, and bypasses sensitive reads", async () => {
  resetApiCacheIdentity(); const load = vi.fn(async () => ({ books: ["original"] }));
  const read = (scope: string, path = "/tianyan/teams", init?: RequestInit) => cachedApiRequest<{ books: string[] }>(scope, path, init, load);
  const first = await read("alice"); first.books.push("edited in UI");
  expect((await read("alice")).books).toEqual(["original"]); expect(load).toHaveBeenCalledTimes(1);
  await read("bob"); expect(load).toHaveBeenCalledTimes(2);
  invalidateApiCacheForMutation("/books/book"); await read("alice"); expect(load).toHaveBeenCalledTimes(3);
  await read("alice", "/tianyan/teams", { cache: "no-store" }); expect(load).toHaveBeenCalledTimes(4);
  // 权限、账号和带短效签名链接的单人详情实时读取，团队目录照常缓存。
  for (const path of ["/account/status", "/services/config"]) {
    await read("alice", path); await read("alice", path);
  }
  expect(load).toHaveBeenCalledTimes(8);
  await read("alice", "/tianyan/agents/uid"); await read("alice", "/tianyan/agents/uid");
  await read("alice", "/tianyan/teams/book/profiles"); await read("alice", "/tianyan/teams/book/profiles");
  expect(load).toHaveBeenCalledTimes(11);
  resetApiCacheIdentity(); await read("alice"); expect(load).toHaveBeenCalledTimes(12); // 登录态切换全清后重拉
  const fail = vi.fn(async () => { throw new Error("temporarily unavailable"); });
  for (let i = 0; i < 2; i++) await expect(cachedApiRequest("alice", "/tianyan/agent-cards", undefined, fail)).rejects.toThrow("temporarily unavailable");
  expect(fail).toHaveBeenCalledTimes(2);
});

it.each(["/agents/hero/media", "/agents/hero/media/generate", "/agents/hero/media/42/primary"])("refreshes character cards after a media write at %s", async (path) => {
  resetApiCacheIdentity();
  let primary = "old-image";
  const load = vi.fn(async () => ({ cards: [{ uid: "hero", cover: primary }] }));
  const read = () => cachedApiRequest("media-owner", "/tianyan/agent-cards", undefined, load);
  expect((await read()).cards[0]?.cover).toBe("old-image");
  primary = "selected-image";
  expect((await read()).cards[0]?.cover).toBe("old-image");
  invalidateApiCacheForMutation(path);
  expect((await read()).cards[0]?.cover).toBe("selected-image");
  expect(load).toHaveBeenCalledTimes(2);
});

it("shares the public evaluation chart directory, refresh invalidates it, and prose reads are not cached", async () => {
  resetApiCacheIdentity(); const load = vi.fn(async () => ({ reports: [] }));
  const path = "/tianmo/model-eval/reports?summary=1";
  await Promise.all([cachedApiRequest("public", path, undefined, load), cachedApiRequest("public", path, undefined, load)]);
  expect(load).toHaveBeenCalledOnce();
  invalidateApiCacheForMutation("/tianmo/model-eval/refresh");
  await cachedApiRequest("public", path, undefined, load); expect(load).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 2; i++) await cachedApiRequest("public", "/tianmo/model-eval/reports/issue", undefined, load);
  expect(load).toHaveBeenCalledTimes(4);
});

it("classifies cache scope by data identity: global assets share one key, per-user data keys by viewer", () => {
  expect(cacheScopeKind("/genres")).toBe("global");
  expect(cacheScopeKind("/tianwang/catalog/books")).toBe("global");
  expect(cacheScopeKind("/tianmo/brainstorm/cards")).toBe("global");
  expect(cacheScopeKind("/tianmo/model-eval/reports?summary=1")).toBe("global");
  expect(cacheScopeKind("/tianyan/teams")).toBe("user");
  expect(cacheScopeKind("/tianyan/teams/guimi/members")).toBe("user");
  expect(cacheScopeKind("/tianyan/agents/uid")).toBeNull();
  expect(cacheScopeKind("/knowledge-graph/overview")).toBe("user");
  expect(cacheScopeKind("/skills")).toBe("user"); // 响应含 isMine（按请求者算）
  expect(cacheScopeKind("/account/status")).toBeNull();
});

it("replays an expired entry instantly via SWR instead of deleting it", async () => {
  resetApiCacheIdentity();
  vi.useFakeTimers();
  try {
    const load = vi.fn(async () => ({ agents: ["new"] }));
    const staleLoad = vi.fn(async () => ({ agents: ["old"] }));
    // 第一版写入短 TTL 条目（模拟从旧版本升级过来的过期数据）
    vi.useRealTimers();
    await cachedApiRequest("alice", "/tianyan/teams/guimi/members", undefined, staleLoad);
    vi.useFakeTimers();
    vi.advanceTimersByTime(31_536_000_000_000 + 1); // 推进 10 年：条目过期（永久 TTL 兜底也过）
    // 过期 ≠ 删除：旧值立即毫秒回放，网络在后台静默刷新
    const data = await cachedApiRequest("alice", "/tianyan/teams/guimi/members", undefined, load);
    expect(data).toEqual({ agents: ["old"] }); // 旧值立即返回——不等网络结果
    await vi.advanceTimersByTimeAsync(0); // 后台刷新落地（发起即走，未被等待）
    expect(load).toHaveBeenCalledTimes(1);
    const fresh = await cachedApiRequest("alice", "/tianyan/teams/guimi/members", undefined, load);
    expect(fresh).toEqual({ agents: ["new"] });
    expect(load).toHaveBeenCalledTimes(1); // 新值入缓存，不再打网络
  } finally { vi.useRealTimers(); }
});

it("caches team member pages with a short TTL and keys offset/query separately", async () => {
  resetApiCacheIdentity(); const load = vi.fn(async () => ({ agents: [] }));
  const path = "/tianyan/teams/guimi/members";
  await Promise.all([cachedApiRequest("alice", path, undefined, load), cachedApiRequest("alice", path, undefined, load)]);
  expect(load).toHaveBeenCalledOnce(); // 30s TTL 内重开菜单零请求
  await cachedApiRequest("alice", `${path}?offset=100`, undefined, load);
  await cachedApiRequest("alice", `${path}?q=%E5%85%8B`, undefined, load);
  expect(load).toHaveBeenCalledTimes(3); // 翻页/搜索各自成键
  await cachedApiRequest("alice", path, { signal: new AbortController().signal }, load);
  expect(load).toHaveBeenCalledTimes(4); // 打字搜索带 signal 保持缓存旁路
});

it("caches only public template resource cards and invalidates them after writes", async () => {
  resetApiCacheIdentity(); const load = vi.fn(async () => ({ items: [] }));
  const path = "/template-resources?scope=public&summary=1&type=agent";
  await Promise.all([cachedApiRequest("alice", path, undefined, load), cachedApiRequest("alice", path, undefined, load)]);
  expect(load).toHaveBeenCalledOnce();
  invalidateApiCacheForMutation("/template-resources/42/visibility");
  await cachedApiRequest("alice", path, undefined, load); expect(load).toHaveBeenCalledTimes(2);
  for (const scope of ["mine", "admin"]) for (let i = 0; i < 2; i++) await cachedApiRequest("alice", `/template-resources?scope=${scope}&summary=1&type=agent`, undefined, load);
  expect(load).toHaveBeenCalledTimes(6);
});

it("caches the model catalog permanently per user, refresh=1 stays live, service writes invalidate it", async () => {
  resetApiCacheIdentity(); const load = vi.fn(async () => ({ models: [{ id: "deepseek-flash" }] }));
  // 2026-10-07 老板定案：模型目录永久缓存，更新只走显式动作。
  const models = "/services/gaotk/models";
  await Promise.all([cachedApiRequest("alice", models, undefined, load), cachedApiRequest("alice", models, undefined, load)]);
  await cachedApiRequest("alice", "/services", undefined, load);
  expect(load).toHaveBeenCalledTimes(2); // 目录与清单各自成键，命中后零请求
  await cachedApiRequest("alice", `${models}?refresh=1`, undefined, load);
  expect(load).toHaveBeenCalledTimes(3); // 手动刷新永远真请求
  invalidateApiCacheForMutation("/services/gaotk"); // 保存/删除服务配置
  await cachedApiRequest("alice", models, undefined, load);
  await cachedApiRequest("alice", "/services", undefined, load);
  expect(load).toHaveBeenCalledTimes(5); // 写动作把目录组整体失效后冷拉
  resetApiCacheIdentity();
  await cachedApiRequest("alice", models, undefined, load);
  expect(load).toHaveBeenCalledTimes(6); // 授权登录全清后重拉
});

it("coalesces live deconstruction reads, isolates users and does not retain stale results", async () => {
  let finish!: (value: number) => void;
  const load = vi.fn(() => new Promise<number>(resolve => { finish = resolve; }));
  const a = cachedApiRequest("owner", "/deconstructions/book/assets", undefined, load);
  const b = cachedApiRequest("owner", "/deconstructions/book/assets", undefined, load);
  await Promise.resolve(); expect(load).toHaveBeenCalledTimes(1); finish(1);
  expect(await Promise.all([a,b])).toEqual([1,1]);
  expect(await cachedApiRequest("owner", "/deconstructions/book/assets", undefined, async()=>2)).toBe(2);
  const old = cachedApiRequest("owner", "/deconstructions/book/assets", undefined, load); await Promise.resolve();
  invalidateApiCacheForMutation("/deconstructions/book/assets/chapter");
  expect(await cachedApiRequest("owner", "/deconstructions/book/assets", undefined, async()=>3)).toBe(3);
  finish(1); await expect(old).rejects.toThrow("数据已更新");
});

it("keys catalog caches by cloud origin so switching clouds never replays the old cloud's list", async () => {
  const catalog = "/tianwang/catalog";
  const loadLocal = vi.fn(async () => ({ books: ["local book"] }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ origin: "http://127.0.0.1:9292" })));
  vi.resetModules();
  const localCache = await import("./api-cache");
  await localCache.cachedApiRequest("alice", catalog, undefined, loadLocal);
  await localCache.cachedApiRequest("alice", catalog, undefined, loadLocal);
  expect(loadLocal).toHaveBeenCalledOnce();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ origin: "https://skoob.cc" })));
  vi.resetModules();
  const cloudCache = await import("./api-cache");
  const loadCloud = vi.fn(async () => ({ books: ["cloud book"] }));
  expect(await cloudCache.cachedApiRequest("alice", catalog, undefined, loadCloud)).toEqual({ books: ["cloud book"] });
  expect(loadCloud).toHaveBeenCalledOnce();
  // 精确失效按路径清掉所有云源下的键，而不是只清当前云源那一份。
  cloudCache.invalidateApiCacheKey("alice", catalog);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ origin: "http://127.0.0.1:9292" })));
  vi.resetModules();
  const backCache = await import("./api-cache");
  expect(await backCache.cachedApiRequest("alice", catalog, undefined, loadLocal)).toEqual({ books: ["local book"] });
  expect(loadLocal).toHaveBeenCalledTimes(2);
  vi.unstubAllGlobals();
  resetApiCacheIdentity();
});

it("purges foreign-origin and unknown-origin residue once the cloud origin resolves", async () => {
  const entry = (data: unknown) => JSON.stringify({ expiresAt: Date.now() + 31_536_000_000_000, data });
  const foreign = "skoob.api-cache.v7:" + JSON.stringify(["alice", "/tianwang/catalog", "https://old.cloud"]);
  const unknown = "skoob.api-cache.v7:" + JSON.stringify(["alice", "/services/gaotk/models", ""]);
  const current = "skoob.api-cache.v7:" + JSON.stringify(["alice", "/tianwang/masters", "http://127.0.0.1:9292"]);
  localStorage.setItem(foreign, entry({ books: ["old cloud list"] }));
  localStorage.setItem(unknown, entry({ models: ["stale"] }));
  localStorage.setItem(current, entry({ masters: ["keep"] }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ origin: "http://127.0.0.1:9292" })));
  vi.resetModules();
  const cache = await import("./api-cache");
  await cache.cachedApiRequest("alice", "/tianwang/catalog", undefined, async () => ({ books: ["local"] }));
  expect(localStorage.getItem(foreign)).toBeNull();
  expect(localStorage.getItem(unknown)).toBeNull();
  expect(localStorage.getItem(current)).not.toBeNull();
  vi.unstubAllGlobals();
  resetApiCacheIdentity();
});

it("drops pre-origin two-part catalog keys on upgrade without touching drafts", async () => {
  const legacy = "skoob.api-cache.v7:" + JSON.stringify(["alice", "/tianwang/catalog"]);
  localStorage.setItem(legacy, JSON.stringify({ expiresAt: Date.now() + 31_536_000_000_000, data: { books: ["stale production list"] } }));
  localStorage.setItem("skoob.draft:origin-upgrade", "user draft");
  vi.resetModules();
  await import("./api-cache");
  expect(localStorage.getItem(legacy)).toBeNull();
  expect(localStorage.getItem("skoob.draft:origin-upgrade")).toBe("user draft");
  localStorage.removeItem("skoob.draft:origin-upgrade");
});

it("shares active workbench reads for the same account and projection and discards superseded reads", async () => {
  const path = "/books/book?view=workbench-assets";
  let finish!: (value: { styleAssetIds: string[] }) => void;
  const load = vi.fn(() => new Promise<{ styleAssetIds: string[] }>(resolve => { finish = resolve; }));
  const first = cachedApiRequest("alice", path, undefined, load);
  const second = cachedApiRequest("alice", path, undefined, load);
  await Promise.resolve();
  expect(load).toHaveBeenCalledTimes(1);
  await expect(cachedApiRequest("bob", path, undefined, async () => "bob")).resolves.toBe("bob");
  await expect(cachedApiRequest("alice", "/books/book", undefined, async () => "full")).resolves.toBe("full");
  invalidateApiCacheForMutation("/books/book/style-assets");
  await expect(cachedApiRequest("alice", path, undefined, async () => "updated")).resolves.toBe("updated");
  finish({ styleAssetIds: ["old"] });
  expect((await Promise.allSettled([first, second])).every(result => result.status === "rejected")).toBe(true);
  await expect(cachedApiRequest("alice", path, undefined, async () => "latest")).resolves.toBe("latest");
});

it("rechecks legacy and degraded image catalogs, then caches a confirmed empty directory", async () => {
  resetApiCacheIdentity();
  const old = { groups: [] }, degraded = { groups: [], errors: { relay: "503" } }, empty = { groups: [], errors: {} };
  const load = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(degraded).mockResolvedValue(empty);
  const read = () => cachedApiRequest("image-owner", "/services/image-models", undefined, load);
  expect(await read()).toEqual(old);
  expect(await read()).toEqual(degraded);
  expect(await read()).toEqual(empty);
  expect(await read()).toEqual(empty);
  expect(load).toHaveBeenCalledTimes(3);
});
