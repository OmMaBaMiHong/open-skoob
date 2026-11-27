import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerTianmoScanRoutes } from "./tianmo-scan-routes.js";
import { listScanReports, getScanReport, latestHotboardSnapshots, saveScanReport } from "@skoob/core/db";

vi.mock("@skoob/core/db", () => ({ listScanReports: vi.fn().mockResolvedValue([]), getScanReport: vi.fn(), latestHotboardSnapshots: vi.fn(), saveScanReport: vi.fn() }));
vi.mock("@skoob/tianmo", () => ({ getHotboardSource: () => ({ name: "测试榜单" }) }));
const scanCache = vi.hoisted(() => new Map<string, { report: unknown; topics: unknown[] }>());
vi.mock("./tianmo-scan-cache.js", async (original) => ({
  ...await original<typeof import("./tianmo-scan-cache.js")>(),
  readScanCache: async (key: string) => scanCache.get(key) ?? null,
  writeScanCache: async (key: string, report: unknown, topics: unknown[]) => { scanCache.set(key, { report, topics }); },
}));
vi.mock("./auth-context.js", () => ({
  identityOf: async (c: { req: { header: (name: string) => string | undefined } }) => ({ userId: c.req.header("X-Test-User") }),
  requireFeature: async (c: { req: { header: (name: string) => string | undefined }; json: (value: unknown, status: number) => unknown }) => Boolean(c.req.header("X-Test-User")) ? null : c.json({ error: { code: "LOGIN_REQUIRED" } }, 401),
}));
let app: Hono;
beforeEach(() => {
  vi.clearAllMocks();
  app = new Hono();
  registerTianmoScanRoutes(app, { buildLLM: async () => ({ complete: async () => JSON.stringify({ overview: "结论", sections: [], topics: [] }) }) });
});
it("forwards filters before limiting the current user's report history", async () => {
  const response = await app.request("/api/v1/tianmo/scan/reports?platform=qidian&mode=long&status=succeeded&limit=1", { headers: { "X-Test-User": "alice" } });
  expect(response.status).toBe(200);
  expect(listScanReports).toHaveBeenCalledWith("alice", 1, { platform: "qidian", mode: "long", status: "succeeded", summary: true });
});
it("does not list private reports for anonymous users and scopes detail to its owner", async () => {
  expect(await (await app.request("/api/v1/tianmo/scan/reports")).json()).toEqual({ reports: [] });
  expect(listScanReports).not.toHaveBeenCalled();
  vi.mocked(getScanReport).mockResolvedValue(undefined);
  expect((await app.request("/api/v1/tianmo/scan/reports/8", { headers: { "X-Test-User": "bob" } })).status).toBe(404);
  expect(getScanReport).toHaveBeenCalledWith("bob", 8);
});
it("allows signed-in nonmembers to generate and returns persisted timestamp and status", async () => {
  expect((await app.request("/api/v1/tianmo/scan/reports", { method: "POST" })).status).toBe(401);
  expect(latestHotboardSnapshots).not.toHaveBeenCalled();
  vi.mocked(latestHotboardSnapshots).mockResolvedValue([{ boardId: "fanqie-fiction", items: [{ title: "样本" }] }] as never);
  vi.mocked(saveScanReport).mockResolvedValue(8);
  const saved = { id: 8, status: "succeeded", createdAt: "2026-09-10T00:00:00Z", qualityNote: "样本较少", report: { overview: "结论" } };
  vi.mocked(getScanReport).mockResolvedValue(saved as never);
  const response = await app.request("/api/v1/tianmo/scan/reports", { method: "POST", headers: { "X-Test-User": "alice", "Content-Type": "application/json" }, body: JSON.stringify({ platform: "fanqie", boardIds: ["fanqie-fiction"] }) });
  expect(response.status).toBe(200); expect(await response.json()).toEqual(saved);
});

// 用户触发、按用户 Key 计费：同一批样本 + 同一模型第二次生成不再调用模型，但仍为该用户落一份报告。
it("reuses a cached report for the same samples and model without calling the model again", async () => {
  scanCache.clear();
  const complete = vi.fn(async () => JSON.stringify({ overview: "结论", sections: [], topics: [{ title: "选题" }] }));
  const cachedApp = new Hono();
  registerTianmoScanRoutes(cachedApp, { buildLLM: async () => ({ model: "gaotk:deepseek-flash", complete }) });
  vi.mocked(latestHotboardSnapshots).mockResolvedValue([{ boardId: "fanqie-fiction", items: [{ title: "样本" }] }] as never);
  vi.mocked(saveScanReport).mockResolvedValue(9);
  vi.mocked(getScanReport).mockResolvedValue({ id: 9, status: "succeeded" } as never);
  const request = (user: string) => cachedApp.request("/api/v1/tianmo/scan/reports", { method: "POST", headers: { "X-Test-User": user, "Content-Type": "application/json" }, body: JSON.stringify({ platform: "fanqie", boardIds: ["fanqie-fiction"] }) });
  await request("alice");
  const second = await (await request("bob")).json();
  expect(complete).toHaveBeenCalledTimes(1);
  expect(second.cached).toBe(true);
  expect(vi.mocked(saveScanReport).mock.calls.map((call) => (call[0] as { userId: string }).userId)).toEqual(["alice", "bob"]);
  expect((vi.mocked(saveScanReport).mock.calls[1]![0] as { topics: unknown[] }).topics).toEqual([{ title: "选题" }]);
});

// 本书对标（原「市场雷达」）并进扫榜：只对自己的书，按同一份天魔快照分析，历史按书隔离。
it("runs book-fit only for the owner's book and returns that book's history", async () => {
  const run = vi.fn(async (bookId: string) => ({ bookId, marketFit: 0.8 }));
  const history = vi.fn(async (bookId: string) => [{ bookId, marketFit: 0.8 }]);
  const fitApp = new Hono();
  registerTianmoScanRoutes(fitApp, {
    buildLLM: async () => ({ complete: async () => "{}" }),
    bookFit: { ownsBook: async (bookId, userId) => bookId === "mine" && userId === "alice", run, history },
  });
  const post = (user: string | undefined, bookId: string) => fitApp.request("/api/v1/tianmo/scan/book-fit", {
    method: "POST",
    headers: { ...(user ? { "X-Test-User": user } : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ bookId }),
  });
  expect((await post(undefined, "mine")).status).toBe(401);
  expect((await post("bob", "mine")).status).toBe(403);
  expect(run).not.toHaveBeenCalled();
  const ok = await post("alice", "mine");
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ bookId: "mine", marketFit: 0.8 });
  expect((await fitApp.request("/api/v1/tianmo/scan/book-fit/mine/history", { headers: { "X-Test-User": "bob" } })).status).toBe(403);
  const own = await fitApp.request("/api/v1/tianmo/scan/book-fit/mine/history", { headers: { "X-Test-User": "alice" } });
  expect(await own.json()).toEqual({ items: [{ bookId: "mine", marketFit: 0.8 }] });
});

it("reports a book-fit failure as a readable error instead of crashing", async () => {
  const fitApp = new Hono();
  registerTianmoScanRoutes(fitApp, {
    buildLLM: async () => ({ complete: async () => "{}" }),
    bookFit: { ownsBook: async () => true, run: async () => { throw new Error("还没有够新的榜单快照"); }, history: async () => [] },
  });
  const response = await fitApp.request("/api/v1/tianmo/scan/book-fit", {
    method: "POST", headers: { "X-Test-User": "alice", "Content-Type": "application/json" }, body: JSON.stringify({ bookId: "mine" }),
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: { code: "BOOK_FIT_FAILED", message: "还没有够新的榜单快照" } });
});
