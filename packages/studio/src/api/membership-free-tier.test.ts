// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { derivePlanSeed, evaluateSubscriptions, skoobPlansFrom, syncMembershipPlansFrom,
  type MembershipGroup } from "./membership.js";
import type { GatewayPlan, GatewaySubscription } from "./sub2api-keys.js";

const db = vi.hoisted(() => ({ queryStrict: vi.fn() }));
vi.mock("@skoob/core/db", () => ({
  queryStrict: db.queryStrict,
  syncUserFromSub2api: vi.fn(),
}));

const DAY = 24 * 60 * 60_000;

function group(overrides: Partial<MembershipGroup>): MembershipGroup {
  return {
    groupId: 12, name: "焚决会员-月卡", entitlements: ["hot_news.adapt", "world.simulate", "deai.rewrite"],
    enabled: true, isPaid: true, planCode: "month", tagline: null, price: 30, unit: "/月",
    benefits: [], featured: false, ...overrides,
  };
}

function subscription(overrides: Partial<GatewaySubscription>): GatewaySubscription {
  return { id: 1, plan: "焚决会员·月卡", groupId: 12, status: "active", expiresAt: new Date(Date.now() + 10 * DAY).toISOString(), ...overrides };
}

const freeGroup = group({ groupId: 16, name: "Free 免费套餐", entitlements: ["brainstorm.read", "models.use"], isPaid: false, planCode: null, price: 0.1 });

describe("evaluateSubscriptions", () => {
  it("付费订阅照旧判为会员并发权益", () => {
    const access = evaluateSubscriptions([subscription()], [group({})]);
    expect(access.isMember).toBe(true);
    expect(access.entitlements).toContain("world.simulate");
  });

  it("只订了 Free 套餐：发免费权益但不判会员", () => {
    const access = evaluateSubscriptions(
      [subscription({ groupId: 16, plan: "Free 免费套餐" })],
      [group({}), freeGroup],
    );
    expect(access.isMember).toBe(false);
    expect(access.entitlements).toEqual(expect.arrayContaining(["brainstorm.read", "models.use"]));
    expect(access.entitlements).not.toContain("world.simulate");
  });

  it("免费 + 付费并存：会员成立，权益取并集", () => {
    const access = evaluateSubscriptions(
      [subscription(), subscription({ groupId: 16, plan: "Free 免费套餐" })],
      [group({}), freeGroup],
    );
    expect(access.isMember).toBe(true);
    expect(access.entitlements).toEqual(expect.arrayContaining(["brainstorm.read", "world.simulate"]));
  });
});

describe("套餐同步", () => {
  const relayPlans: GatewayPlan[] = [
    { id: 2, name: "焚决会员·月卡", groupId: 12, price: 30, validityDays: 30, productName: "skoob", description: "" },
    { id: 3, name: "焚决会员·季卡", groupId: 13, price: 75, validityDays: 90, productName: "skoob", description: "" },
    { id: 5, name: "Free 免费套餐", groupId: 16, price: 0.1, validityDays: 36500, productName: "skoob", description: "创作核心免费" },
    { id: 6, name: "别家的套餐", groupId: 20, price: 10, validityDays: 30, productName: "", description: "" },
    { id: 7, name: "没绑分组", groupId: null, price: 10, validityDays: 30, productName: "skoob", description: "" },
  ];

  it("只拉 product_name=skoob 且绑定了分组的套餐", () => {
    expect(skoobPlansFrom(relayPlans).map((p) => p.id)).toEqual([2, 3, 5]);
  });

  it("新套餐种子：常规时长映射套餐位，名义价按免费档并领 free 套餐位", () => {
    expect(derivePlanSeed(relayPlans[0]!)).toEqual({ unit: "/月", planCode: "month", isPaid: true });
    expect(derivePlanSeed(relayPlans[1]!)).toEqual({ unit: "/季", planCode: "quarter", isPaid: true });
    expect(derivePlanSeed(relayPlans[2]!)).toEqual({ unit: "永久免费", planCode: "free", isPaid: false });
  });

  beforeEach(() => { db.queryStrict.mockReset(); });

  it("并入分组表：新行落种子，已有行只覆盖价格", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    db.queryStrict.mockImplementation(async (sql: string, values: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return [];
    });
    const result = await syncMembershipPlansFrom(relayPlans);
    expect(result).toEqual({ synced: 3, total: 5, created: ["焚决会员·月卡", "焚决会员·季卡", "Free 免费套餐"] });
    const inserts = calls.filter((c) => c.sql.startsWith("INSERT"));
    expect(inserts.length).toBe(3);
    const freeInsert = inserts.find((c) => c.values.includes("Free 免费套餐"));
    expect(freeInsert?.values).toEqual([16, "Free 免费套餐", [], true, false, "free", "创作核心免费", 0.1, "永久免费", [], false, 5]);
  });

  it("已有分组只覆盖价格，不碰名称与文案", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    db.queryStrict.mockImplementation(async (sql: string, values: unknown[]) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return sql.trim().startsWith("SELECT") ? [{ group_id: "12" }] : [];
    });
    await syncMembershipPlansFrom(relayPlans);
    const updates = calls.filter((c) => c.sql.startsWith("UPDATE membership_group SET price"));
    expect(updates.length).toBe(3);
    expect(updates[0]!.sql).not.toContain("name=");
    expect(updates[0]!.values).toEqual([12, 30, 2]);
  });
});
