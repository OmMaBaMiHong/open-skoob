import { queryStrict, syncUserFromSub2api, readPreference, mergePreference } from "@skoob/core/db";
import { z } from "zod";
import { cloudOrigin } from "./local-cloud-proxy.js";
import { listActiveSubscriptions, listSubscriptionPlans, type GatewayPlan, type GatewaySubscription } from "./sub2api-keys.js";
import { FREE_ENTITLEMENTS } from "./free-plan.js";

export const ENTITLEMENTS = {
  "hot_news.adapt": "热点新闻改编",
  "world.simulate": "世界模拟引擎",
  "deai.rewrite": "天工 AI 检测与改写",
  ...FREE_ENTITLEMENTS,
} as const;
export type Entitlement = keyof typeof ENTITLEMENTS;

/** 套餐位：分组在定价页上认领的卡片；free = 免费卡（定价页参与对比展示）。 */
export const PLAN_CODES = ["free", "month", "quarter", "year"] as const;
export type PlanCode = (typeof PLAN_CODES)[number];

export interface MembershipGroup {
  groupId: number;
  planId?: number | null;
  name: string;
  entitlements: Entitlement[];
  enabled: boolean;
  /** 付费档标记：false = 免费套餐（如 Free 订阅），其权益不计入 isMember。 */
  isPaid: boolean;
  // —— 以下为定价页展示字段（Admin 可编辑），不参与权益判断 ——
  planCode: PlanCode | null;
  tagline: string | null;
  price: number | null;
  unit: string | null;
  benefits: string[];
  featured: boolean;
}
export interface MembershipAccess {
  loggedIn: boolean;
  isMember: boolean;
  plan: string | null;
  expiresAt: string | null;
  entitlements: Entitlement[];
  stale: boolean;
}
export const NO_MEMBERSHIP: MembershipAccess = {
  loggedIn: false, isMember: false, plan: null, expiresAt: null, entitlements: [], stale: false,
};
export const MEMBERSHIP_TTL_MS = 5 * 60_000;

export async function listMembershipGroups(): Promise<MembershipGroup[]> {
  const rows = await queryStrict<{
    group_id: string; plan_id: string | null; name: string; entitlements: Entitlement[]; enabled: boolean; is_paid: boolean;
    plan_code: string | null; tagline: string | null; price: number | null; unit: string | null;
    benefits: string[]; featured: boolean;
  }>(
    `SELECT group_id, plan_id, name, entitlements, enabled, is_paid, plan_code, tagline, price, unit, benefits, featured
     FROM membership_group ORDER BY group_id`, [],
  );
  return rows.map((r) => ({
    groupId: Number(r.group_id), planId: r.plan_id == null ? null : Number(r.plan_id), name: r.name, entitlements: r.entitlements, enabled: r.enabled,
    isPaid: r.is_paid,
    planCode: (PLAN_CODES as readonly string[]).includes(r.plan_code ?? "") ? r.plan_code as PlanCode : null,
    // price 列是 numeric，pg 驱动返回字符串——归一成 number，前端类型校验才认。
    tagline: r.tagline, price: r.price === null ? null : Number(r.price), unit: r.unit, benefits: r.benefits ?? [], featured: r.featured,
  }));
}

/** 购买目录：付费套餐按套餐位（月/季/年）全部下发，Tab 由前端按位组织；Free 分组仍保留其游客权益识别用途。 */
export function plansForDisplay(groups: readonly MembershipGroup[]): Array<
  Pick<MembershipGroup, "groupId" | "planId" | "planCode" | "name" | "tagline" | "price" | "unit" | "benefits" | "featured">
> {
  const order = new Map(PLAN_CODES.map((code, i) => [code, i]));
  return groups
    .filter((g) => g.enabled && g.planCode !== null && g.planCode !== "free")
    .sort((a, b) => order.get(a.planCode!)! - order.get(b.planCode!)! || (a.price ?? 0) - (b.price ?? 0) || a.groupId - b.groupId)
    .map(({ groupId, planId, planCode, name, tagline, price, unit, benefits, featured }) =>
      ({ groupId, planId, planCode, name, tagline, price, unit, benefits, featured }));
}

/** 多条订阅取适用权益并集；不按名称猜会员，不接受过期/未知分组。 */
export function evaluateSubscriptions(
  subscriptions: readonly GatewaySubscription[], groups: readonly MembershipGroup[], now = Date.now(),
): MembershipAccess {
  const applicable = subscriptions.flatMap((s) => {
    const group = groups.find((g) => g.enabled && g.groupId === s.groupId);
    const expiry = s.expiresAt ? Date.parse(s.expiresAt) : NaN;
    if (!group || s.status !== "active" || !Number.isFinite(expiry) || expiry <= now) return [];
    return [{ group, expiry }];
  });
  const entitlements = [...new Set(applicable.flatMap(({ group }) => group.entitlements))];
  return {
    // 只有付费档订阅才算会员：Free 订阅发权益，但不解锁付费门（模板下载、模型代开…）。
    loggedIn: true, isMember: applicable.some(({ group }) => group.isPaid),
    plan: applicable.length ? [...new Set(applicable.map(({ group }) => group.name))].join(" / ") : null,
    expiresAt: applicable.length ? new Date(Math.max(...applicable.map((s) => s.expiry))).toISOString() : null,
    entitlements, stale: false,
  };
}

const pending = new Map<string, Promise<readonly GatewaySubscription[]>>();
const localPending = new Map<string, Promise<MembershipAccess>>();
const cloudMembershipSchema = z.object({
  loggedIn: z.boolean(), isMember: z.boolean(), plan: z.string().nullable(),
  expiresAt: z.string().datetime({ offset: true }).nullable(),
  entitlements: z.array(z.string()), stale: z.boolean(),
});

/** 会员认定归云端；本机只缓存结果，不能用在售目录否定仍有效的旧套餐。 */
async function loadLocalMembership(userId: string, token: string, force: boolean): Promise<MembershipAccess> {
  if (!force) {
    const mirror = await readPreference<{ membershipSyncedAt?: number }>(userId, "client_sync");
    if (Date.now() - (mirror.membershipSyncedAt ?? 0) < MEMBERSHIP_TTL_MS) return loadMembershipSnapshot(userId);
  }
  let request = localPending.get(userId);
  if (!request) {
    request = (async () => {
      const res = await fetch(`${cloudOrigin()}/api/v1/account/membership?refresh=1`, {
        headers: { Authorization: `Bearer ${token}`, "X-Skoob-User": userId }, signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`云端会员同步失败（${res.status}）`);
      const access = cloudMembershipSchema.parse(await res.json()) as MembershipAccess;
      if (!access.loggedIn || access.stale) throw new Error("云端会员状态尚未确认");
      await syncUserFromSub2api({ id: userId }, access);
      await mergePreference(userId, "client_sync", { membership: access, membershipSyncedAt: Date.now() });
      return access;
    })().finally(() => localPending.delete(userId));
    localPending.set(userId, request);
  }
  return request.catch(() => ({ ...NO_MEMBERSHIP, loggedIn: true, stale: true }));
}

/** Background tasks reuse verified subscriptions; only their actual expiry/status revokes access. */
export async function loadMembershipSnapshot(userId: string): Promise<MembershipAccess> {
  if (process.env.SKOOB_RUNTIME === "local") {
    const mirror = await readPreference<{ membership?: MembershipAccess; membershipSyncedAt?: number }>(userId, "client_sync");
    const access = mirror.membership;
    if (!access) {
      return { ...NO_MEMBERSHIP, loggedIn: true, stale: true };
    }
    if (access.expiresAt && Date.parse(access.expiresAt) <= Date.now()) return { ...NO_MEMBERSHIP, loggedIn: true };
    return access;
  }
  const rows = await queryStrict<{ subscriptions: GatewaySubscription[]; synced_at: Date }>(
    "SELECT subscriptions, synced_at FROM membership_snapshot WHERE user_id=$1", [userId]);
  const mirror = rows[0];
  if (!mirror) {
    return { ...NO_MEMBERSHIP, loggedIn: true, stale: true };
  }
  return evaluateSubscriptions(mirror.subscriptions, await listMembershipGroups());
}
export async function loadMembership(
  userId: string, token: string, base: string, force = false,
): Promise<MembershipAccess> {
  if (process.env.SKOOB_RUNTIME === "local") return loadLocalMembership(userId, token, force);
  const [groups, snapshots] = await Promise.all([
    listMembershipGroups(),
    queryStrict<{ subscriptions: GatewaySubscription[]; synced_at: Date }>(
      "SELECT subscriptions, synced_at FROM membership_snapshot WHERE user_id = $1", [userId],
    ),
  ]);
  const snapshot = snapshots[0];
  let subscriptions: readonly GatewaySubscription[] = snapshot?.subscriptions ?? [];
  if (force || !snapshot || Date.now() - snapshot.synced_at.getTime() >= MEMBERSHIP_TTL_MS) {
    try {
      let request = pending.get(userId);
      if (!request) {
        request = (async () => {
          const active = await listActiveSubscriptions({ sub2apiUrl: base, accessToken: token });
          await queryStrict(
            `INSERT INTO membership_snapshot(user_id, subscriptions, synced_at) VALUES ($1,$2::jsonb,now())
             ON CONFLICT(user_id) DO UPDATE SET subscriptions=EXCLUDED.subscriptions, synced_at=now()`,
            [userId, JSON.stringify(active)],
          );
          return active;
        })().finally(() => pending.delete(userId));
        pending.set(userId, request);
      }
      subscriptions = await request;
    } catch {
      // 保留已有镜像用于恢复；过时快照不能继续授权付费操作。
      return { ...NO_MEMBERSHIP, loggedIn: true, stale: true };
    }
  }
  const access = evaluateSubscriptions(subscriptions, groups);
  await syncUserFromSub2api({ id: userId }, access);
  return access;
}

/* ── 套餐同步：中转站订阅管理是套餐的唯一权威，价格与购买套餐 ID 跟随拉取值 ── */

/** 中转站套餐上的 sku 归属标记：只拉标了这个名字的套餐，非焚诀套餐不进后台。 */
export const SKOOB_PLAN_MARKER = "skoob";

/** 只留焚诀的套餐：标记对得上、且绑定到了具体分组（没绑分组的套餐发不了权益）。 */
export function skoobPlansFrom(plans: readonly GatewayPlan[]): GatewayPlan[] {
  return plans.filter((p) => p.productName.toLowerCase() === SKOOB_PLAN_MARKER && p.groupId !== null && p.groupId > 0);
}

/** 新套餐入表的展示字段种子；已有行不套用——文案归 Admin 管。 */
export function derivePlanSeed(plan: GatewayPlan): { unit: string | null; planCode: PlanCode | null; isPaid: boolean } {
  // 名义价（< 1）按免费档处理（如 Free 套餐的 0.1），认领「免费卡」套餐位参与定价页对比展示。
  const isPaid = plan.price >= 1;
  const planCode = !isPaid ? "free"
    : plan.validityDays === 30 ? "month"
    : plan.validityDays === 90 ? "quarter"
    : plan.validityDays === 365 ? "year" : null;
  const unit = !isPaid ? "永久免费"
    : plan.validityDays === 30 ? "/月"
    : plan.validityDays === 90 ? "/季"
    : plan.validityDays === 365 ? "/年" : null;
  return { unit, planCode, isPaid };
}

export interface MembershipPlanSyncResult {
  synced: number;
  total: number;
  created: string[];
}

/**
 * 把中转站套餐并入 membership_group（按分组 ID 对齐）。
 *
 * 首次拉入：展示字段用中转站的种子；付费套餐带内置会员权益，免费套餐待 Admin 配置。
 * 已有分组：覆盖价格和购买套餐 ID——价格以中转站收银为准；其余一律不动。
 */
export async function syncMembershipPlansFrom(plans: readonly GatewayPlan[]): Promise<MembershipPlanSyncResult> {
  const skoob = skoobPlansFrom(plans);
  const created: string[] = [];
  for (const plan of skoob) {
    const groupId = plan.groupId!;
    const seed = derivePlanSeed(plan);
    const existing = await queryStrict<{ group_id: string }>(
      "SELECT group_id FROM membership_group WHERE group_id = $1", [groupId],
    );
    if (existing.length === 0) {
      await queryStrict(
        `INSERT INTO membership_group(group_id,name,entitlements,enabled,is_paid,plan_code,tagline,price,unit,benefits,featured,plan_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [groupId, plan.name, seed.isPaid ? Object.keys(ENTITLEMENTS) : [], true, seed.isPaid, seed.planCode, plan.description.trim().slice(0, 60) || null, plan.price, seed.unit, [], false, plan.id],
      );
      created.push(plan.name);
    } else {
      await queryStrict(
        "UPDATE membership_group SET price = $2, plan_id = $3, updated_at = now() WHERE group_id = $1",
        [groupId, plan.price, plan.id],
      );
    }
  }
  return { synced: skoob.length, total: plans.length, created };
}

/** 拉取并用当前管理员的凭证把焚诀套餐并进会员分组表。 */
export async function syncMembershipPlans(accessToken: string, sub2apiBase: string): Promise<MembershipPlanSyncResult> {
  const plans = await listSubscriptionPlans({ sub2apiUrl: sub2apiBase, accessToken });
  return syncMembershipPlansFrom(plans);
}
