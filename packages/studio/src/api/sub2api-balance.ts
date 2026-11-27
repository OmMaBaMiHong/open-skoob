/**
 * 中转站余额结算客户端——拆解复用分账的扣款/加款都从这里走。
 *
 * ── 契约（对着 sub2api 源码抄的，不是猜的）──
 *
 * backend/internal/handler/admin/user_handler.go：
 *   POST /api/v1/admin/users/:id/balance
 *     body { balance: >0, operation: "set"|"add"|"subtract", notes, adjustment_type }
 *   - admin 层要求 Idempotency-Key；重试必须复用同一 key 与 payload。
 *   - 扣款走原子接口，不会覆盖并发的正常计费；扣到负数会被拒绝——这就是
 *     「余额不足不许复用」的闸门，skoob 侧不用也不该先查一遍余额再扣。
 *   - adjustment_type 是流水分类；`decon_reuse` 是这次在中转站新加的枚举。
 *     中转站还没部署新枚举时接口会 400，这里自动回退 admin_balance 并记住。
 *
 * ── 安全规范（与 tianwang-library 兑换码同款，2026-08-22 定）──
 *
 * - admin 凭证只从环境变量读（SKOOB_SUB2API_ADMIN_API_KEY，或 EMAIL / PASSWORD），
 *   origin 走中转站地址 SKOOB_SUB2API_URL（与登录校验同一个；默认 https://gaotk.com）。
 *   2026-10-06 前误读 SKOOB_TIANWANG_ORIGIN（那是官网模板库地址）；
 * - 不配置 = 分账不可用，购买接口明确报错——绝不静默兜底或假成功；
 * - SKOOB_DECON_DRYRUN=1：只记日志不动真钱（整链路演练用），返回带 dryRun 标记。
 */

import { createHash } from "node:crypto";

const LOGIN_PATH = "/api/v1/auth/login";
const BALANCE_PATH = (userId: string) => `/api/v1/admin/users/${encodeURIComponent(userId)}/balance`;

export type BalanceOperation = "add" | "subtract";

export interface BalanceAdjustResult {
  readonly ok: boolean;
  /** true = 余额不足（sub2api 拒绝透支）；false = 其他失败。 */
  readonly insufficient: boolean;
  readonly message: string;
  readonly dryRun: boolean;
}

interface CachedToken {
  readonly token: string;
  readonly expiresAt: number;
}

let tokenCache: CachedToken | null = null;
/** 中转站部署了 decon_reuse 枚举后置 true，之后不再走 admin_balance 回退。 */
let adjustmentTypeSupported: boolean | null = null;

export function resetGatewayBalanceCacheForTests(): void {
  tokenCache = null;
  adjustmentTypeSupported = null;
}

function gatewayOrigin(): string {
  const raw = process.env.SKOOB_SUB2API_URL?.trim() || "https://gaotk.com";
  return raw.replace(/\/$/, "");
}

function adminCredentials(): { email: string; password: string } | null {
  const email = process.env.SKOOB_SUB2API_ADMIN_EMAIL?.trim();
  const password = process.env.SKOOB_SUB2API_ADMIN_PASSWORD?.trim();
  return email && password ? { email, password } : null;
}

function adminApiKey(): string | undefined {
  return process.env.SKOOB_SUB2API_ADMIN_API_KEY?.trim() || undefined;
}

function adminAuthorization(token: string): Record<string, string> {
  return adminApiKey() ? { "x-api-key": token } : { Authorization: `Bearer ${token}` };
}

export function gatewayBalanceConfigured(): boolean {
  if (process.env.SKOOB_DECON_DRYRUN === "1") return true;
  return Boolean(adminApiKey()) || adminCredentials() !== null;
}

async function login(): Promise<string> {
  const creds = adminCredentials();
  if (!creds) throw new Error("中转站 admin 凭证未配置（SKOOB_SUB2API_ADMIN_EMAIL/PASSWORD），无法结算。");
  const response = await fetch(`${gatewayOrigin()}${LOGIN_PATH}`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: creds.email, password: creds.password }),
  });
  if (!response.ok) throw new Error(`中转站 admin 登录失败：HTTP ${response.status}`);
  const json = await response.json() as { code?: number; data?: { access_token?: string } };
  const token = json.data?.access_token;
  if (!token) throw new Error("中转站 admin 登录响应里没有 access_token。");
  // token 有效期一般远长于 10 分钟；过期由 401 重登兜底。
  tokenCache = { token, expiresAt: Date.now() + 10 * 60 * 1000 };
  return token;
}

async function adminToken(force = false): Promise<string> {
  const key = adminApiKey();
  if (key) return key;
  if (!force && tokenCache && tokenCache.expiresAt > Date.now()) return tokenCache.token;
  return login();
}

async function rewardGatewayRequest(path: string, init: RequestInit = {}, origin = gatewayOrigin()): Promise<Response> {
  const call = async (force = false) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...init.headers, ...adminAuthorization(await adminToken(force)) } });
  const response = await call();
  return response.status === 401 && !adminApiKey() ? call(true) : response;
}

/** Freeze the same conversion used by a ¥5 balance recharge, rather than confusing yuan with API balance units. */
export async function quotePredefinedReward(yuan = 5): Promise<{ origin: string; amount: number }> {
  if (!(yuan > 0) || !Number.isFinite(yuan)) throw new Error("奖励金额无效。");
  if (process.env.SKOOB_DECON_DRYRUN === "1") throw new Error("演练模式不发真实奖励。");
  const response = await rewardGatewayRequest(adminApiKey() ? "/api/v1/admin/payment/config" : "/api/v1/payment/checkout-info");
  const json = await response.json() as { code?: number; data?: { balance_recharge_multiplier?: number } };
  const multiplier = Number(json.data?.balance_recharge_multiplier);
  if (!response.ok || json.code !== 0 || !Number.isFinite(multiplier) || multiplier <= 0) throw new Error("中转站充值倍率读取失败，奖励保留待到账。");
  const amount = Math.round(yuan * multiplier * 100) / 100;
  if (amount <= 0) throw new Error("中转站充值倍率无效，奖励保留待到账。");
  return { origin: gatewayOrigin(), amount };
}

/** The fixed code is the durable money receipt; retries after HTTP idempotency expiry cannot credit twice. */
export async function payPredefinedReward(input: { userId: string; amount: number; code: string; origin: string; notes?: string }): Promise<void> {
  if (process.env.SKOOB_DECON_DRYRUN === "1") throw new Error("演练模式不发真实奖励。");
  if (input.origin !== gatewayOrigin() || !/^[1-9]\d*$/u.test(input.userId) || !Number.isSafeInteger(Number(input.userId)) || !(input.amount > 0)) throw new Error("奖励入账凭证配置不一致，需平台处理。");
  const response = await rewardGatewayRequest("/api/v1/admin/redeem-codes/create-and-redeem", {
    method: "POST", headers: { "Idempotency-Key": input.code }, body: JSON.stringify({ code: input.code,
      type: "template_upload", value: input.amount, user_id: Number(input.userId), notes: input.notes ?? "Skoob 预制书首完公开奖励 ¥5" }),
  }, input.origin);
  const json = await response.json() as { code?: number; data?: { redeem_code?: { status?: string; used_by?: number; value?: number; type?: string } } };
  const receipt = json.data?.redeem_code;
  if (!response.ok || json.code !== 0 || receipt?.status !== "used" || receipt.used_by !== Number(input.userId)
      || receipt.value !== input.amount || receipt.type !== "template_upload") throw new Error("中转站奖励入账未确认，可重试到账。");
}

interface GatewayError {
  code?: number;
  message?: string;
}

async function postBalance(
  token: string,
  userId: string,
  amount: number,
  operation: BalanceOperation,
  notes: string,
  adjustmentType: string,
  idempotencyKey: string,
): Promise<{ status: number; body: GatewayError }> {
  const response = await fetch(`${gatewayOrigin()}${BALANCE_PATH(userId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...adminAuthorization(token), "Idempotency-Key": idempotencyKey },
    body: JSON.stringify({
      balance: amount,
      operation,
      notes,
      ...(adjustmentType ? { adjustment_type: adjustmentType } : {}),
    }),
  });
  let body: GatewayError = {};
  try {
    body = await response.json() as GatewayError;
  } catch {
    // 非 JSON 响应体：保留状态码就够了。
  }
  return { status: response.status, body };
}

/**
 * 调整一个中转站用户的余额。买家扣款（subtract）与作者加款（add）共用这一个口，
 * notes 带 trade 号供对账；真正的幂等由 Idempotency-Key 保证。
 */
export async function adjustGatewayBalance(input: {
  userId: string;
  amount: number;
  operation: BalanceOperation;
  notes: string;
  idempotencyKey?: string;
}): Promise<BalanceAdjustResult> {
  const { userId, amount, operation, notes } = input;
  const idempotencyKey = input.idempotencyKey ?? `skoob-${createHash("sha256").update(JSON.stringify([userId, amount, operation, notes])).digest("hex")}`;
  if (!(amount > 0)) return { ok: false, insufficient: false, message: "结算金额必须大于 0。", dryRun: false };
  if (process.env.SKOOB_DECON_DRYRUN === "1") {
    console.warn(`[decon-reuse][dryrun] ${operation} ${amount} user=${userId} notes=${notes}`);
    return { ok: true, insufficient: false, message: "dry-run", dryRun: true };
  }
  if (!gatewayBalanceConfigured()) {
    return { ok: false, insufficient: false, message: "中转站结算通道未配置，暂时无法完成复用。", dryRun: false };
  }

  // adjustment_type：优先 decon_reuse；中转站报 400（枚举未部署）就回退 admin_balance 并记住。
  const preferred = adjustmentTypeSupported === false ? "admin_balance" : "decon_reuse";
  let attempt = await postBalance(await adminToken(), userId, amount, operation, notes, preferred, idempotencyKey);
  if (attempt.status === 401 && !adminApiKey()) {
    attempt = await postBalance(await adminToken(true), userId, amount, operation, notes, preferred, idempotencyKey);
  }
  if (attempt.status === 400 && preferred === "decon_reuse"
      && /adjustment_type|decon_reuse|oneof/iu.test(attempt.body.message ?? "")) {
    adjustmentTypeSupported = false;
    attempt = await postBalance(await adminToken(), userId, amount, operation, notes, "admin_balance", idempotencyKey);
  } else if (attempt.status < 400) {
    adjustmentTypeSupported = true;
  }

  if (attempt.status >= 200 && attempt.status < 300 && attempt.body.code === 0) {
    return { ok: true, insufficient: false, message: "ok", dryRun: false };
  }
  const message = attempt.body.message || `中转站结算失败：HTTP ${attempt.status}`;
  const insufficient = attempt.status >= 400
    && /insufficient|余额不足|balance|negative/iu.test(message);
  return { ok: false, insufficient, message, dryRun: false };
}

/** 买家余额能不能承载这次扣款——不预查，直接以 sub2api 的原子扣款结果为准。 */
export async function debitBuyer(userId: string, amount: number, notes: string, idempotencyKey?: string): Promise<BalanceAdjustResult> {
  return adjustGatewayBalance({ userId, amount, operation: "subtract", notes, idempotencyKey });
}

/** 给拆解师加分成款。失败不抛——调用方负责把 trade 标成 credit_failed 进待补名单。 */
export async function creditSeller(userId: string, amount: number, notes: string, idempotencyKey?: string): Promise<BalanceAdjustResult> {
  return adjustGatewayBalance({ userId, amount, operation: "add", notes, idempotencyKey });
}
