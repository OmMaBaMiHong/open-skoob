/**
 * 中转站（sub2api / GaoTK）的 API Key 接口。
 *
 * ── 先说清楚「要不要单独开 key」──
 *
 * 不要。授权登录拿到的 access token 已经够了：
 *   会员/套餐   GET /api/v1/subscriptions/active
 *   他的 key    GET /api/v1/keys   ← **返回明文**（前端那个 maskApiKey 只是显示时遮）
 * 所以正常路径是「拉他已有的 key 让他选一把」，代开只是他一把都没有时的兜底。
 * 会员判定更是完全不需要 key——那是我们自己的系统，token 就能问。
 *
 * ── 契约（对着 sub2api 源码抄的，不是猜的）──
 *
 * routes/user.go 的 authenticated.Group("/keys")：
 *   GET    /api/v1/keys        分页列表（page / page_size / status …）
 *   POST   /api/v1/keys        建；body 见 CreateAPIKeyRequest
 *   DELETE /api/v1/keys/:id    删
 * 响应统一是 `{ code: 0, message: "success", data: … }`（pkg/response/response.go）。
 *
 * **POST 必须带 `Idempotency-Key` 头**：handler 走 executeUserIdempotentJSON，
 * 里面 RequireKey=true，没带就直接 ErrIdempotencyKeyRequired。这一条不看源码
 * 是发现不了的——报错长得像鉴权失败。
 *
 * ── 全程用用户自己的 token ──
 *
 * 不用平台管理员 token 代建：那把钥匙一旦泄露就是全站级事故，而且中转站那边
 * 的审计日志会显示「管理员开的」，出了事分不清是谁。用他自己的 token，权限
 * 边界天然就对——他能开的，我们才能替他开。
 */
import { randomUUID } from "node:crypto";

const KEYS_PATH = "/api/v1/keys";
const ACTIVE_SUBSCRIPTIONS_PATH = "/api/v1/subscriptions/active";
const PLANS_PATH = "/api/v1/payment/plans";

/** 中转站的一把 key。`apiKey` 是明文——上游就是这么返回的。 */
export interface GatewayKey {
  readonly id: string;
  readonly name: string;
  readonly apiKey: string;
  readonly status: string;
  readonly groupId: number | null;
  readonly groupName?: string | null;
  readonly quota: number;
  readonly quotaUsed: number;
  readonly expiresAt: string | null;
  readonly lastUsedAt: string | null;
}

/** 中转站的一条生效中的订阅 = 一张会员卡。 */
export interface GatewaySubscription {
  readonly id: number | null;
  readonly plan: string | null;
  readonly groupId: number | null;
  readonly status: string;
  readonly startsAt?: string;
  readonly expiresAt: string | null;
}

interface RawKey {
  id?: number | string; name?: string; key?: string; status?: string;
  group?: { name?: string } | null;
  group_id?: number | null; quota?: number; quota_used?: number;
  expires_at?: string | null; last_used_at?: string | null;
}

function baseOf(sub2apiUrl: string): string {
  return sub2apiUrl.replace(/\/+$/u, "");
}

/** 拆 `{code, message, data}` 信封；code 非 0 或 HTTP 非 2xx 都当失败。 */
async function unwrap(res: Response, what: string): Promise<unknown> {
  const text = await res.text();
  type Envelope = { code?: number; message?: string; data?: unknown };
  let payload: Envelope | null = null;
  try { payload = JSON.parse(text) as Envelope; } catch { /* 非 JSON，下面按原文报错 */ }

  if (!res.ok || (payload?.code !== undefined && payload.code !== 0)) {
    throw new Error(`${what}失败（${res.status}）：${payload?.message ?? text.slice(0, 200)}`);
  }
  return payload?.data ?? null;
}

function toGatewayKey(raw: RawKey): GatewayKey | null {
  const apiKey = typeof raw.key === "string" ? raw.key.trim() : "";
  if (!apiKey) return null;
  return {
    id: raw.id === undefined || raw.id === null ? "" : String(raw.id),
    name: raw.name ?? "",
    apiKey,
    status: raw.status ?? "active",
    groupId: raw.group_id ?? null,
    groupName: typeof raw.group?.name === "string" ? raw.group.name : null,
    quota: raw.quota ?? 0,
    quotaUsed: raw.quota_used ?? 0,
    expiresAt: raw.expires_at ?? null,
    lastUsedAt: raw.last_used_at ?? null,
  };
}

export interface GatewayAuth {
  readonly sub2apiUrl: string;
  /** 用户自己的 access token。 */
  readonly accessToken: string;
}

/** 中转站的一个在售订阅套餐（/payment/plans，普通登录凭证即可读）。 */
export interface GatewayPlan {
  readonly id: number;
  readonly name: string;
  readonly groupId: number | null;
  readonly price: number;
  readonly validityDays: number;
  readonly productName: string;
  readonly description: string;
}

interface RawPlan {
  id?: number; name?: string; group_id?: number | null; price?: number;
  validity_days?: number; product_name?: string; description?: string;
}

/**
 * 拉取中转站在售套餐清单。
 *
 * 套餐是对外的订阅产品（分组只是内部账号池），sku 归属靠套餐上的
 * `product_name` 标记区分——skoob 只认标记为 `skoob` 的套餐。
 */
export async function listSubscriptionPlans(auth: GatewayAuth): Promise<ReadonlyArray<GatewayPlan>> {
  const res = await fetch(`${baseOf(auth.sub2apiUrl)}${PLANS_PATH}`, {
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${auth.accessToken}` },
  });
  const data = await unwrap(res, "读取订阅套餐");
  const rows: Array<Record<string, unknown>> = Array.isArray(data)
    ? data as Array<Record<string, unknown>>
    : ((data as { items?: Array<Record<string, unknown>> } | null)?.items ?? []);
  return rows.flatMap((row) => {
    const plan = row as RawPlan;
    if (typeof plan.id !== "number" || typeof plan.price !== "number") return [];
    return [{
      id: plan.id,
      name: typeof plan.name === "string" ? plan.name : `套餐 ${plan.id}`,
      groupId: typeof plan.group_id === "number" ? plan.group_id : null,
      price: plan.price,
      validityDays: typeof plan.validity_days === "number" ? plan.validity_days : 0,
      productName: typeof plan.product_name === "string" ? plan.product_name.trim() : "",
      description: typeof plan.description === "string" ? plan.description : "",
    }];
  });
}

/**
 * 他在中转站已有的 key。
 *
 * 列表接口是分页的，这里只取第一页（默认 20 条）——一个人手里几十把 key 的
 * 情况不值得为它做翻页 UI；真有那么多，让他在中转站那边整理。
 */
export async function listGatewayKeys(auth: GatewayAuth): Promise<ReadonlyArray<GatewayKey>> {
  const res = await fetch(`${baseOf(auth.sub2apiUrl)}${KEYS_PATH}?page=1&page_size=50&status=active`, {
    headers: { Authorization: `Bearer ${auth.accessToken}` },
  });
  const data = await unwrap(res, "读取中转站 Key 列表");
  // data 可能是数组，也可能是 {items, total} —— ParsePagination 那套。
  const rows: RawKey[] = Array.isArray(data)
    ? data as RawKey[]
    : ((data as { items?: RawKey[] } | null)?.items ?? []);
  return rows.map(toGatewayKey).filter((k): k is GatewayKey => k !== null);
}

export interface IssueKeyInput extends GatewayAuth {
  readonly name: string;
  /** 套餐分组。不传则用中转站的默认分组。 */
  readonly groupId?: number | null;
  readonly expiresInDays?: number | null;
}

/** 替他建一把 key。只在他一把都没有、或明确要求新建时才走这条。 */
export async function issuePlatformKey(input: IssueKeyInput): Promise<GatewayKey> {
  const res = await fetch(`${baseOf(input.sub2apiUrl)}${KEYS_PATH}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.accessToken}`,
      // 必填：handler 的幂等协调器 RequireKey=true，没带直接被拒。
      "Idempotency-Key": randomUUID(),
    },
    body: JSON.stringify({
      name: input.name,
      ...(input.groupId !== undefined && input.groupId !== null ? { group_id: input.groupId } : {}),
      ...(input.expiresInDays ? { expires_in_days: input.expiresInDays } : {}),
    }),
  });
  const data = await unwrap(res, "中转站开 Key");
  const key = toGatewayKey((data ?? {}) as RawKey);
  if (!key) {
    throw new Error(`中转站返回里没有 key 字段。原文：${JSON.stringify(data).slice(0, 300)}`);
  }
  return key;
}

/** 吊销上游的 key。失败只返回 false，不拦住本地吊销。 */
export async function revokePlatformKey(input: GatewayAuth & { readonly upstreamId: string }): Promise<boolean> {
  try {
    const res = await fetch(`${baseOf(input.sub2apiUrl)}${KEYS_PATH}/${encodeURIComponent(input.upstreamId)}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Idempotency-Key": randomUUID(),
      },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * 生效中的订阅 = 会员卡。
 *
 * 用 `/subscriptions/active` 而不是 `/subscriptions`：后者是分页的全量列表，
 * 生效中的那条可能不在第一页；前者由 ListActiveUserSubscriptions 直接筛过，
 * 而且 group 是 eager-load 的（repo 里 WithGroup()），套餐名拿得到。
 */
export async function listActiveSubscriptions(auth: GatewayAuth): Promise<ReadonlyArray<GatewaySubscription>> {
  const res = await fetch(`${baseOf(auth.sub2apiUrl)}${ACTIVE_SUBSCRIPTIONS_PATH}`, {
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${auth.accessToken}` },
  });
  const data = await unwrap(res, "读取会员订阅");
  const rows: Array<Record<string, unknown>> = Array.isArray(data)
    ? data as Array<Record<string, unknown>>
    : ((data as { items?: Array<Record<string, unknown>> } | null)?.items ?? []);
  return rows.map((row) => ({
    id: typeof row.id === "number" ? row.id : null,
    plan: (row.group as { name?: string } | null)?.name ?? null,
    groupId: typeof row.group_id === "number" ? row.group_id : null,
    status: typeof row.status === "string" ? row.status : "active",
    ...(typeof row.starts_at === "string" && Number.isFinite(Date.parse(row.starts_at)) ? { startsAt: row.starts_at } : {}),
    expiresAt: typeof row.expires_at === "string" ? row.expires_at : null,
  }));
}
