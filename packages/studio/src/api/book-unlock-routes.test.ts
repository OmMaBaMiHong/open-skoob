import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const state = vi.hoisted(() => ({
  trade: null as null | { id: string; asset_id: string; buyer_user_id: string; price: string; status: string },
  granted: false,
  grantFails: false,
  refundOk: true,
  debitGate: null as Promise<void> | null,
  assetReady: true,
  price: 2,
  gateway: true,
  assetRows: [] as Array<{ id: string; slug: string; graph_id: string; title: string; creator_user_id: string; visibility: string; review_status: string }>,
}));

vi.mock("@skoob/core/db", () => ({
  queryStrict: vi.fn(async (sql: string) => sql.includes("FROM asset") && state.assetReady
    ? state.assetRows
    : []),
  getUnlockConfig: vi.fn(async () => ({ enabled: true, tiers: [{ minWords: 300000, priceYuan: 2 }], minGraphEntities: 50 })),
  updateUnlockConfig: vi.fn(),
  reserveUnlockTrade: vi.fn(async () => {
    state.trade ??= { id: "trade-1", asset_id: "12", buyer_user_id: "buyer", price: "2", status: "reserved" };
    return { ...state.trade };
  }),
  claimUnlockDebit: vi.fn(async () => {
    if (state.trade?.status !== "reserved") return false;
    state.trade.status = "debit_pending";
    return true;
  }),
  markUnlockDebited: vi.fn(async () => { state.trade!.status = "grant_pending"; }),
  claimUnlockGrant: vi.fn(async () => false),
  markUnlockPaid: vi.fn(async () => { state.trade!.status = "paid"; }),
  markUnlockDebitFailed: vi.fn(async () => { state.trade!.status = "failed"; }),
  claimUnlockRefund: vi.fn(async () => {
    if (state.trade?.status !== "grant_pending" && state.trade?.status !== "refund_failed") return false;
    state.trade.status = "refund_pending";
    return true;
  }),
  finishUnlockRefund: vi.fn(async (_id: string, ok: boolean) => { state.trade!.status = ok ? "refunded" : "refund_failed"; }),
  grantReuse: vi.fn(async () => {
    if (state.grantFails) throw new Error("grant write failed");
    state.granted = true;
    return true;
  }),
  hasReuseGrant: vi.fn(async () => state.granted),
  createNotification: vi.fn(async () => undefined),
  listNotifications: vi.fn(async () => []),
  unreadNotificationCount: vi.fn(async () => 0),
  markNotificationsRead: vi.fn(async () => undefined),
}));
vi.mock("./auth-context.js", () => ({
  identityOf: vi.fn(async () => ({ userId: "buyer", loggedIn: true })),
  platformAdminOnly: async (_c: unknown, next: () => Promise<void>) => next(),
}));
vi.mock("./book-unlock-policy.js", () => ({
  unlockInfoFor: vi.fn(async () => !state.assetReady || state.assetRows[0]?.graph_id !== "graph-a" ? null : ({ assetId: "12", visibility: state.assetRows[0]!.visibility, slug: "book-a", graphId: "graph-a", title: "甲书", author: null,
    ownerId: "seller", words: 300000, entities: 50, eligible: true, reason: "ok", priceYuan: state.price, tierLabel: "30万字档" })),
}));
vi.mock("./sub2api-balance.js", () => ({
  gatewayBalanceConfigured: () => state.gateway,
  debitBuyer: vi.fn(async () => {
    if (state.debitGate) await state.debitGate;
    return { ok: true, insufficient: false, message: "ok", dryRun: false };
  }),
  creditSeller: vi.fn(async () => ({ ok: state.refundOk, insufficient: false, message: "refund", dryRun: false })),
}));

import { grantReuse, reserveUnlockTrade } from "@skoob/core/db";
import { debitBuyer, creditSeller } from "./sub2api-balance.js";
import { registerBookUnlockRoutes } from "./book-unlock-routes.js";

function app(): Hono {
  const app = new Hono();
  registerBookUnlockRoutes(app);
  return app;
}
function buy(app: Hono) {
  return app.request("/api/v1/book-unlock", { method: "POST", body: JSON.stringify({ graphId: "graph-a", expectedPriceYuan: 2 }) });
}

beforeEach(() => {
  state.price = 2;
  state.gateway = true;
  state.trade = null;
  state.granted = false;
  state.grantFails = false;
  state.refundOk = true;
  state.debitGate = null;
  state.assetReady = true;
  state.assetRows = [{ id: "12", slug: "book-a", graph_id: "graph-a", title: "甲书", creator_user_id: "seller", visibility: "public", review_status: "pending" }];
  vi.clearAllMocks();
});

describe("book unlock settlement", () => {
  it("private assets cannot be purchased even with an old grant", async () => {
    state.assetRows[0]!.visibility = "private";
    state.granted = true;
    expect((await buy(app())).status).toBe(404);
    expect(reserveUnlockTrade).not.toHaveBeenCalled();
    expect(debitBuyer).not.toHaveBeenCalled();
  });
  it("never charges a book with no authorization asset", async () => {
    state.assetReady = false;
    expect((await buy(app())).status).toBe(404);
    expect(debitBuyer).not.toHaveBeenCalled();
  });

  it("does not borrow a public asset with the same slug from another graph", async () => {
    state.assetRows = [{ id: "13", slug: "book-a", graph_id: "graph-public", title: "公图", creator_user_id: "seller",
      visibility: "public", review_status: "approved" }];
    expect((await buy(app())).status).toBe(404);
    expect(debitBuyer).not.toHaveBeenCalled();
  });

  it("one buyer's concurrent requests and retry make one real debit call", async () => {
    let release!: () => void;
    state.debitGate = new Promise<void>((resolve) => { release = resolve; });
    const api = app();
    const first = buy(api);
    await vi.waitFor(() => expect(debitBuyer).toHaveBeenCalledTimes(1));
    expect((await buy(api)).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect((await buy(api)).status).toBe(200);
    expect(debitBuyer).toHaveBeenCalledTimes(1);
    expect(state.trade?.status).toBe("paid");
  });

  it.each([true, false])("grant failure records the real refund result (refund ok=%s)", async (refundOk) => {
    state.grantFails = true;
    state.refundOk = refundOk;
    const response = await buy(app());
    expect(response.status).toBe(502);
    expect(debitBuyer).toHaveBeenCalledTimes(1);
    expect(creditSeller).toHaveBeenCalledTimes(1);
    expect(state.trade?.status).toBe(refundOk ? "refunded" : "refund_failed");
  });
  it("free public use needs neither a grant nor a gateway or payment order", async () => {
    state.price = 0; state.gateway = false;
    const api = app();
    expect((await buy(api)).status).toBe(200);
    expect((await buy(api)).status).toBe(200);
    expect(grantReuse).not.toHaveBeenCalled();
    expect(reserveUnlockTrade).not.toHaveBeenCalled();
    expect(debitBuyer).not.toHaveBeenCalled();
  });
  it("changed platform price requires a new confirmation before money moves", async () => {
    state.price = 3;
    const response = await buy(app());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "PRICE_CHANGED", unlock: { priceYuan: 3 } } });
    expect(reserveUnlockTrade).not.toHaveBeenCalled();
    expect(debitBuyer).not.toHaveBeenCalled();
  });

});
