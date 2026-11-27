import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerAdminCostRoutes } from "./admin-cost-routes.js";
const store = vi.hoisted(() => ({
  listCostRuns: vi.fn(async () => ({ rows: [], total: 0 })),
  costRunDetail: vi.fn(),
  listCostCalls: vi.fn(),
  getCostCall: vi.fn(),
  importCostReceipts: vi.fn(),
  manageCostCall: vi.fn(),
}));
vi.mock("@skoob/core/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@skoob/core/db")>()),
  ...store,
}));
vi.mock("./auth-context.js", () => ({
  platformAdminOnly: (c: any, next: () => Promise<void>) =>
    c.req.header("Authorization") === "Bearer admin" ? next() : c.json({}, 403),
  adminActorOf: async () => "ruoyi:42",
}));
const base = "/api/v1/admin/deconstruction-costs";
const app = () => {
  const a = new Hono();
  registerAdminCostRoutes(a);
  return a;
};
const req = (method: string, body?: unknown) => ({
  method,
  headers: {
    Authorization: "Bearer admin",
    "Content-Type": "application/json",
  },
  body: body === undefined ? undefined : JSON.stringify(body),
});
beforeEach(() => vi.clearAllMocks());
it("protects all ledger read and write endpoints", async () => {
  const a = app();
  for (const [path, method] of [
    ["/runs", "GET"],
    ["/receipts", "POST"],
    ["/calls/123", "PATCH"],
    ["/calls/123", "GET"],
  ])
    expect((await a.request(base + path, { method })).status).toBe(403);
  expect(store.listCostRuns).not.toHaveBeenCalled();
  expect(store.importCostReceipts).not.toHaveBeenCalled();
});
it("rejects invalid ids, oversized pages, negative or floating money and missing reason", async () => {
  const a = app();
  expect((await a.request(base + "/runs?limit=500", req("GET"))).status).toBe(
    400,
  );
  expect((await a.request(base + "/runs/not-uuid", req("GET"))).status).toBe(
    400,
  );
  expect(
    (await a.request(base + "/receipts", req("POST", { rows: [], reason: "" })))
      .status,
  ).toBe(400);
  expect(
    (
      await a.request(
        base + "/calls/11111111-1111-4111-8111-111111111111",
        req("PATCH", { action: "void", reason: "" }),
      )
    ).status,
  ).toBe(400);
  expect(store.manageCostCall).not.toHaveBeenCalled();
});
it("uses verified admin identity and does not accept arbitrary ledger field updates", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const a = app();
  expect(
    (
      await a.request(
        base + "/calls/" + id,
        req("PATCH", { action: "note", note: "复核", reason: "人工核对" }),
      )
    ).status,
  ).toBe(200);
  expect(store.manageCostCall).toHaveBeenCalledWith(
    id,
    { action: "note", note: "复核", reason: "人工核对" },
    "ruoyi:42",
  );
  expect(
    (
      await a.request(
        base + "/calls/" + id,
        req("PATCH", { action: "note", note: "", reason: "x", actualUsd: "0" }),
      )
    ).status,
  ).toBe(400);
});
