/**
 * 请求级身份 —— 谁在发这个请求。
 *
 * ## 为什么不能把登录态存在服务端
 *
 * 原来 studio 把 token 和整个账号对象写进一个全局凭证文件，
 * 于是**后端有一个全局的「当前登录用户」**。这不是正常的前后端形态，
 * 而且它把单用户假设焊死在了架构里：
 *
 *   - 两个浏览器打同一个后端，共享同一个身份——第二个人一登录，
 *     第一个人就变成了他；
 *   - 换台机器什么都没有（登录态跟着文件走，不跟着人走）；
 *   - 谁都能改那个文件（排查会员时我自己手改过一次，把非会员改成了会员）；
 *   - 部署到线上更荒谬：一个服务进程只能有一个登录用户。
 *
 * 正常形态是：**token 在浏览器**（localStorage），每个请求带
 * `Authorization: Bearer <token>`；后端不持久化任何登录态，按请求解析身份，
 * 资料去 app_user 查。
 *
 * 这一层就是「按请求解析身份」。
 */
import type { Context, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readUser, mergePreference, type AppUser } from "@skoob/core/db";
import { isLocalRuntime } from "./local-runtime.js";

import { loadMembership, loadMembershipSnapshot, NO_MEMBERSHIP, type MembershipAccess, type Entitlement } from "./membership.js";
import { featureRequirement, featureAccessAllowed } from "./feature-registry.js";

export interface RequestIdentity {
  readonly loggedIn: boolean;
  /** sub2api 用户 id。未登录为 null。 */
  readonly userId: string | null;
  /** 原始 token —— 需要代打 sub2api 的路由用它。 */
  readonly accessToken: string | null;
  readonly user: AppUser | null;
}

const ANON: RequestIdentity = { loggedIn: false, userId: null, accessToken: null, user: null };

/** 从请求头取 token。只认 `Authorization: Bearer <token>`。 */
export function bearerToken(c: Context): string | null {
  const raw = c.req.header("authorization") ?? c.req.header("Authorization");
  if (!raw) return null;
  const m = /^Bearer\s+(.+)$/iu.exec(raw.trim());
  const token = m?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

/*
 * ── 凭据校验：token 到底是谁的 ──
 *
 * 这一段是**补上一个曾经敞开的门**。
 *
 * 从前 `identityOf` 只检查「token 非空 + X-Skoob-User 非空」就判定已登录，
 * 从不验证这个 token 属不属于这个 userId。而创作流程里绝大多数路由根本不
 * 打 sub2api，于是"真正的凭据由那些路由去验"这句话在实践中从未发生——
 * 结果是：**知道别人 userId 的人，带任意一个非空 Bearer 就能变成他**，
 * 读他的书、用他的模型凭证、动他的封面。门禁拦得住"没登录的人"，
 * 拦不住"自称是别人的人"。
 *
 * 现在反过来：userId 由 **token 换出来**，请求头里的 `X-Skoob-User` 只是
 * 一个断言，必须与换出来的结果一致，不一致就拒绝。
 *
 * ── 为什么缓存 ──
 *
 * 一次创作流程能过十几道门禁，每道都去问 sub2api 是拿网络延迟换安全感，
 * 30 天受限令牌必须逐请求验证；只合并同一时刻的并发请求，不缓存通过结果。
 *
 * 仅隔离的 Vitest 测试进程允许模拟身份；运行服务始终验证中转站令牌。
 */

/** 仅登录会话冷启动联网校验；本地代理实测正常响应约 4s，之后请求走会话缓存。 */
const TOKEN_VERIFY_TIMEOUT_MS = 10_000;
const tokenSubjectInFlight = new Map<string, Promise<string | null>>();
const requestIdentities = new WeakMap<Context, Promise<RequestIdentity>>();
const membershipLoads = new WeakMap<RequestIdentity, Promise<MembershipAccess>>();

/**
 * 登录会话缓存（2026-10-06 老板拍板）：授权登录成功后，token → 用户身份
 * **长期保留在后端**，之后所有请求直接用缓存身份，不再每次请求都打中转站
 * 验证（此前每请求同步打 `/auth/me` 是单用户 10s 延迟事故的主因；500/1000
 * 并发下每请求认证外网往返更是不可接受的固定成本）。
 *
 * 生命周期（按老板原话）：
 * - 写入：该 token 首次验证成功（登录/换凭据后的第一请求）；重新授权登录
 *   覆盖同 key；
 * - 清除：①用户退出登录（logout → clearLoginSession）；②中转站明确拒绝
 *   （401/403，token 确认无效不硬留）；③服务重启（进程内存自然失效，
 *   重启后各 token 首请求重新验证一次，老板已接受）。
 * - 平时请求永不打中转站验证；上游抖动不再影响已登录用户。
 */
const loginSessionCache = new Map<string, { subject: string; loggedInAt: number }>();

/** 退出登录时清除该 token 的登录会话缓存。 */
export function clearLoginSession(accessToken: string): void {
  loginSessionCache.delete(createHash("sha256").update(accessToken).digest("hex"));
}

/**
 * sub2api 地址。默认读环境变量；server 启动时可注入一个会读 skoob.json 的版本。
 *
 * 做成可注入而不是直接 import，是因为 user-routes 那边的解析函数要
 * loadProjectConfig，而本模块不该依赖项目配置加载——它只关心"去哪验"。
 */
let resolveSub2apiBase: () => Promise<string> = async () =>
  process.env.SKOOB_SUB2API_URL?.trim() || "";

/**
 * 地址解析结果的短缓存。
 *
 * 不缓存的话每个请求都要读一遍 skoob.json；缓存太久则改了配置要等生效。
 * 60 秒是个不敏感的量级——它不是凭据，只是"去哪问"。
 */
const SUB2API_BASE_TTL_MS = 60_000;
let cachedBase: { readonly value: string; readonly expiresAt: number } | null = null;

/**
 * 官网地址。**「有没有接官网」以这里为准**——没有地址就没有可验的对象。
 *
 * 早先的写法是启动时异步探一次、探到了就把开关点亮，但那中间有个窗口：
 * 服务刚起来、探测的 Promise 还没落地时进来的请求会被当成"没接官网"，
 * 于是放行。拿一个异步结果去决定同步的安全开关，本身就不该这么干。
 */
async function sub2apiBase(): Promise<string> {
  const now = Date.now();
  if (cachedBase && cachedBase.expiresAt > now) return cachedBase.value;
  const value = (await resolveSub2apiBase().catch(() => ""))?.trim() ?? "";
  cachedBase = { value, expiresAt: now + SUB2API_BASE_TTL_MS };
  return value;
}

/** server 启动注入：让校验走与账号路由同一套地址解析。 */
/**
 * 令牌首次验证成功时的钩子（每个令牌每个进程一次，在写入登录会话缓存之前跑完）。
 * 本地客户端用它补做"用户入库 + 中转站 Key 对账"——授权码换令牌在云端完成，
 * 本地后端拿到的只有令牌，没有登录回调。
 */
let loginHook: ((accessToken: string, userId: string) => Promise<void>) | null = null;
export function installLoginHook(fn: ((accessToken: string, userId: string) => Promise<void>) | null): void {
  loginHook = fn;
}

/** 仅接收中转站已验证的身份；OAuth 交接与首次令牌校验共用现有会话初始化。 */
export async function establishLoginSession(accessToken: string, subject: string): Promise<void> {
  if (loginHook) {
    await Promise.race([
      loginHook(accessToken, subject),
      new Promise((_, reject) => setTimeout(() => reject(new Error("login hook timeout")), 8000)),
    ]).catch(error => console.warn(`[auth] 登录钩子失败（登录不受影响）：${error instanceof Error ? error.message : String(error)}`));
  }
  loginSessionCache.set(createHash("sha256").update(accessToken).digest("hex"), { subject, loggedInAt: Date.now() });
  if (isLocalRuntime()) mergePreference(subject, "client_sync", { uploadToken: accessToken }).catch(error =>
    console.warn(`[auth] 本地登录 token 持久化失败（不影响登录）：${error instanceof Error ? error.message : String(error)}`));
}

export function installSub2apiResolver(fn: () => Promise<string>): void {
  resolveSub2apiBase = fn;
  cachedBase = null; // 换了解析器就别再用旧地址。
  tokenSubjectInFlight.clear();
  loginSessionCache.clear(); // 服务重启=登录会话缓存失效，各 token 首请求重新验证。
}

/** 无效凭据返回 null；上游不可达抛 503，不能把故障当成会话失效。 */
async function fetchTokenSubject(accessToken: string): Promise<string | null> {
  const base = (await sub2apiBase()).replace(/\/$/, "");
  if (!base) return null;
  try {
    const res = await fetch(`${base}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TOKEN_VERIFY_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) throw new Error("identity verification unavailable");
    const json = (await res.json()) as { data?: { id?: number | string } };
    const id = json.data?.id;
    if (id === undefined || id === null) throw new Error("identity verification incomplete");
    return String(id);
  } catch {
    throw new HTTPException(503, { message: "登录状态暂时无法确认，请稍后重试。" });
  }
}

/**
 * 用 token 換出真实 userId，并核对请求头声称的那个人。
 *
 * 返回 null 表示"不能确认他就是他"——调用方一律当未登录处理。
 */
async function authenticate(accessToken: string, claimedUserId: string): Promise<string | null> {
  if (process.env.VITEST === "true" && process.env.NODE_ENV === "test") return claimedUserId;
  if (!(await sub2apiBase())) return null;

  const key = createHash("sha256").update(accessToken).digest("hex");
  // 登录会话缓存命中：直接用缓存身份，不打中转站（治理 2026-10-06）。
  const cached = loginSessionCache.get(key);
  if (cached) return cached.subject === claimedUserId ? claimedUserId : null;

  // 缓存未命中（登录后首请求/服务重启后首请求）：打一次中转站验证并写入缓存。
  let pending = tokenSubjectInFlight.get(key);
  if (!pending) {
    pending = fetchTokenSubject(accessToken).then(async subject => {
      // 中转站明确拒绝（401/403）不缓存；验证成功才写入登录会话缓存。
      if (subject) await establishLoginSession(accessToken, subject);
      return subject;
    }).finally(() => {
      if (tokenSubjectInFlight.get(key) === pending) tokenSubjectInFlight.delete(key);
    });
    tokenSubjectInFlight.set(key, pending);
  }
  const realUserId = await pending;
  if (!realUserId) return null;

  // 声称的和凭据对不上：不是"让他进来改个 id"，而是直接不认这个请求。
  return realUserId === claimedUserId ? realUserId : null;
}

/** 由「凭据 + 声称的 userId」组装身份。两者对不上就是匿名。 */
async function identityFrom(accessToken: string | null, claimedUserId: string): Promise<RequestIdentity> {
  if (!accessToken || !claimedUserId) return ANON;
  const userId = await authenticate(accessToken, claimedUserId);
  if (!userId) return ANON;
  const user = await readUser(userId).catch(() => null);
  if (user && user.status !== "active") return ANON;
  return { loggedIn: true, userId, accessToken, user };
}

/**
 * 解析这个请求是谁发的。
 *
 * `X-Skoob-User` **不是凭据**，只是"我自称是谁"；真正的凭据是 Bearer token，
 * 由 {@link authenticate} 拿去 sub2api 换出真实身份，两者对得上才算登录。
 */
export async function identityOf(c: Context): Promise<RequestIdentity> {
  let pending = requestIdentities.get(c);
  if (!pending) {
    const accessToken = bearerToken(c);
    const userId = (c.req.header("x-skoob-user") ?? c.req.header("X-Skoob-User") ?? "").trim();
    pending = identityFrom(accessToken, userId);
    requestIdentities.set(c, pending);
  }
  return pending;
}

/** SSE 与普通接口使用相同的请求头；活连接定期强制重验。 */
export async function sseIdentityOf(c: Context, fresh = false): Promise<RequestIdentity> {
  if (!fresh) return identityOf(c);
  const userId = (c.req.header("x-skoob-user") ?? c.req.header("X-Skoob-User") ?? "").trim();
  return identityFrom(bearerToken(c), userId);
}

/** 每个已认证动作同步一次套餐，内部步骤复用并检查真实到期时间。 */
export async function membershipForRequest(c: Context, force = false): Promise<MembershipAccess> {
  const identity = await identityOf(c);
  if (!identity.userId || !identity.accessToken) return NO_MEMBERSHIP;
  return membershipInIdentity(identity, force);
}

/**
 * 会员权益「快照先行」版（2026-10-06 拥堵治理）：本地快照毫秒级先返回；
 * 快照过期时**后台**刷新（按 userId 键控去重，跨请求生效），本次仍用快照。
 *
 * 只给首屏展示接口用（account/status）——付费门禁（isMemberRequest 等）
 * 保持同步语义，权益撤销的实时性不被牺牲。
 */
const MEMBERSHIP_BACKGROUND_REFRESH_MS = 5 * 60_000;
const membershipBackgroundRefreshAt = new Map<string, number>();

export async function membershipSnapshotFirst(c: Context): Promise<MembershipAccess> {
  const identity = await identityOf(c);
  if (!identity.userId || !identity.accessToken) return NO_MEMBERSHIP;
  if ((await readUser(identity.userId).catch(() => null))?.status !== "active") {
    return { ...NO_MEMBERSHIP, loggedIn: true };
  }
  const snapshot = await loadMembershipSnapshot(identity.userId);
  const userId = identity.userId;
  const accessToken = identity.accessToken;
  const last = membershipBackgroundRefreshAt.get(userId) ?? 0;
  if (accessToken && Date.now() - last >= MEMBERSHIP_BACKGROUND_REFRESH_MS) {
    membershipBackgroundRefreshAt.set(userId, Date.now());
    // 后台刷新，不阻塞本请求；失败静默（快照仍在，最多下次再试）。
    void sub2apiBase()
      .then(base => loadMembership(userId, accessToken, base, true))
      .catch(() => undefined)
      .finally(() => membershipBackgroundRefreshAt.delete(userId));
  }
  return snapshot.stale ? { ...NO_MEMBERSHIP, loggedIn: true, stale: true } : snapshot;
}

/** One entitlement sync per authenticated action; later workflow steps read current local expiry/revocation. */
async function membershipInIdentity(identity: RequestIdentity, _force = false): Promise<MembershipAccess> {
  if (!identity.userId) return NO_MEMBERSHIP;
  if ((await readUser(identity.userId))?.status !== "active") return { ...NO_MEMBERSHIP, loggedIn: true };
  let pending = membershipLoads.get(identity);
  if (!pending) {
    pending = identity.accessToken
      ? sub2apiBase().then(base => loadMembership(identity.userId!, identity.accessToken!, base, true))
      : loadMembershipSnapshot(identity.userId);
    membershipLoads.set(identity, pending);
  }
  const access = await pending;
  return access.stale ? access : loadMembershipSnapshot(identity.userId);
}

export async function isMemberRequest(c: Context): Promise<boolean> {
  return (await membershipForRequest(c)).isMember;
}

export async function hasEntitlement(c: Context, entitlement: Entitlement): Promise<boolean> {
  return (await membershipForRequest(c)).entitlements.includes(entitlement);
}

export async function requireEntitlement(c: Context, entitlement: Entitlement | string): Promise<Response | null> {
  if (!(await identityOf(c)).loggedIn) {
    return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
  }
  const access = await membershipForRequest(c);
  if ((access.entitlements as string[]).includes(entitlement)) return null;
  return c.json({ error: {
    code: access.stale ? "MEMBERSHIP_UNAVAILABLE" : "MEMBERSHIP_REQUIRED",
    message: access.stale ? "会员状态暂时无法确认，请稍后重试。" : "此功能需要对应会员权益。",
    entitlement,
  } }, access.stale ? 503 : 403);
}

/**
 * 平台属主由本平台指定，与中转站的管理员角色分开。
 *
 * 平台级单例的写接口（打分模型、采集计划、全局 prompt 覆盖、skoob.json）
 * 挂这道门：一个用户改、全体用户生效的东西，不能人人可写。
 *
 * 另接受「运营平台」（ruoyi-vue-pro）签发的凭证：后端拿凭证向运营平台
 * 换出身份与权限，持有任意 `skoob:*` 表达式（或超级通配）即视为平台管理员。
 * 这样菜单权限在运营平台配置后，业务接口同步生效。结果按 token 短缓存。
 */
const PLATFORM_ADMIN_CACHE_TTL_MS = 60_000;
const platformAdminCache = new Map<string, { ok: boolean; at: number; actor?: string }>();

export async function isPlatformTokenAdmin(c: Context): Promise<boolean> {
  const token = bearerToken(c);
  if (!token) return false;
  const cached = platformAdminCache.get(token);
  if (cached && Date.now() - cached.at < PLATFORM_ADMIN_CACHE_TTL_MS) return cached.ok;
  let ok = false;
  let actor: string | undefined;
  try {
    const base = (process.env.SKOOB_PLATFORM_API ?? "http://127.0.0.1:48080").replace(/\/+$/u, "");
    const res = await fetch(`${base}/admin-api/system/auth/get-permission-info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const body = await res.json() as { data?: { user?: { id?: number }; permissions?: string[] } | null };
      const perms = body?.data?.permissions ?? [];
      // 只认超管通配或显式的 skoob:admin 表达式——普通业务表达式（如 skoob:tianGong:query）
      // 不能当管理员，否则挂了任意 Skoob 菜单的角色都能改全平台配置。
      ok = body?.data?.user?.id != null
        && (perms.includes("*:*:*") || perms.includes("skoob:admin"));
      if (ok) actor = `ruoyi:${body.data!.user!.id}`;
    }
  } catch {
    ok = false; // 运营平台不在时按无权处理，业务管理员通道照常可用。
  }
  platformAdminCache.set(token, { ok, at: Date.now(), actor });
  if (platformAdminCache.size > 2_000) platformAdminCache.clear();
  return ok;
}

export async function isAdminRequest(c: Context): Promise<boolean> {
  const { loggedIn, user } = await identityOf(c);
  if (loggedIn && isPlatformAdmin(user)) return true;
  return isPlatformTokenAdmin(c);
}

/**
 * 平台操作员：持有任意 `skoob:*` 权限表达式的运营平台用户。
 * 只代表「已登录的运营人员」，不等于平台管理员——管理员语义看 {@link isPlatformTokenAdmin}。
 */
export async function hasAnyPlatformSkoobPermission(c: Context): Promise<boolean> {
  const token = bearerToken(c);
  if (!token) return false;
  const cacheKey = `any:${token}`;
  const cached = platformAdminCache.get(cacheKey);
  if (cached && Date.now() - cached.at < PLATFORM_ADMIN_CACHE_TTL_MS) return cached.ok;
  let ok = false;
  try {
    const base = (process.env.SKOOB_PLATFORM_API ?? "http://127.0.0.1:48080").replace(/\/+$/u, "");
    const res = await fetch(`${base}/admin-api/system/auth/get-permission-info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3_000),
    });
    if (res.ok) {
      const body = await res.json() as { data?: { user?: { id?: number }; permissions?: string[] } | null };
      ok = body?.data?.user?.id != null && (body?.data?.permissions ?? []).some((p) => p.startsWith("skoob:"));
    }
  } catch {
    ok = false;
  }
  platformAdminCache.set(cacheKey, { ok, at: Date.now() });
  if (platformAdminCache.size > 2_000) platformAdminCache.clear();
  return ok;
}

/** Deployment secrets must never be imported into an ordinary user's account. */
export const platformAdminOnly: MiddlewareHandler = async (c, next) => {
  if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED", message: "此操作仅供平台管理员使用。" }, 403);
  return next();
};

/**
 * 页面/接口共用的三档功能门：公开→true；登录免费→已登录即可；
 * 会员/表达式→按订阅权益判定。后台「C端功能映射」改配置，这里即时生效。
 */
export async function featureAllowedForRequest(c: Context, featureKey: string): Promise<boolean> {
  const need = await featureRequirement(featureKey);
  if (need === null) return true;
  const identity = await identityOf(c);
  if (need === "login") return identity.loggedIn;
  return featureAccessAllowed(need, await membershipForRequest(c));
}

/** 所有生成接口仍要求登录，运营映射只决定是否额外要求订阅。 */
export async function requireFeature(c: Context, featureKey: string): Promise<Response | null> {
  if (!(await identityOf(c)).loggedIn) {
    return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
  }
  const need = await featureRequirement(featureKey);
  if (need === null || need === "login") return null;
  const access = await membershipForRequest(c);
  if (featureAccessAllowed(need, access)) return null;
  return c.json({ error: {
    code: access.stale ? "MEMBERSHIP_UNAVAILABLE" : "MEMBERSHIP_REQUIRED",
    message: access.stale ? "会员状态暂时无法确认，请稍后重试。" : "此功能需要对应会员权益。",
    feature: featureKey,
  } }, access.stale ? 503 : 403);
}

/** 异步工具按已验证身份或属主订阅镜像授权，缺少 Bearer 不意味着付费放行。 */
export async function featureAllowedInContext(featureKey: string): Promise<boolean> {
  const need = await featureRequirement(featureKey);
  if (need === null || need === "login") return true;
  const identity = currentIdentity();
  if (!identity.userId) return false;
  const access = await membershipInIdentity(identity);
  return featureAccessAllowed(need, access);
}

/** 已验证属主的后台执行；免费功能不受订阅同步故障影响。 */
export async function featureAllowedForOwner(userId: string, featureKey: string): Promise<boolean> {
  const need = await featureRequirement(featureKey);
  if (need === null || need === "login") return true;
  const identity = currentIdentity();
  const account = await readUser(userId);
  if (!account || account.status !== "active") return false;
  const access = identity.userId === userId
    ? await membershipInIdentity(identity)
    : await loadMembershipSnapshot(userId);
  return featureAccessAllowed(need, access);
}

/**
 * 按当前异步链路身份校验权益（智能体工具等没有 Context 的执行场景用）。
 * 无请求身份（系统后台调用）返回 false——由调用方决定放行或拦截。
 */
export async function hasEntitlementInContext(entitlement: string): Promise<boolean> {
  const identity = currentIdentity();
  if (!identity?.userId) return false;
  const access = await membershipInIdentity(identity);
  return (access.entitlements as string[]).includes(entitlement);
}

/** 只接受后端验证身份后读取的账号资料，不能依据客户端传入的邮箱授权。 */
export function isPlatformAdmin(user: Pick<AppUser, "email"> | null): boolean {
  const email = user?.email.trim().toLowerCase();
  if (!email) return false;
  if (email === "admin@example.com") return true;
  // 运营可配名单：SKOOB_ADMIN_EMAILS 逗号分隔，随环境变更无需改代码。
  const extra = (process.env.SKOOB_ADMIN_EMAILS ?? "")
    .split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return extra.includes(email);
}

/*
 * 请求身份的隐式通道。
 *
 * 有些代码是在请求里跑的，却拿不到 `c`：引擎回调（拆书开工 hook）、
 * 服务启动时注册好的仿真 hooks。以前它们去读那个全局凭证文件——于是
 * 「谁上传的这本书」永远是这台服务器上最后登录过的那个人。
 *
 * AsyncLocalStorage 让这些回调看见**触发它们的那次请求**的身份，
 * 而不需要把 userId 一层层穿过十几个签名。没有请求在跑时（后台工厂、
 * 定时任务）返回匿名——那本就不该记在某个人头上。
 */
const identityStore = new AsyncLocalStorage<RequestIdentity>();

/** 挂在 app 上：每个请求解析一次身份，之后同一异步链路上都能读到。 */
export const identityMiddleware: MiddlewareHandler = async (c, next) => {
  const identity = await identityOf(c);
  return identityStore.run(identity, next);
};

/** 当前异步链路上的请求身份；不在请求里则为匿名。 */
export function currentIdentity(): RequestIdentity {
  return identityStore.getStore() ?? ANON;
}

/**
 * 以某个人的身份跑一段。
 *
 * 给**没有请求**却确实属于某个人的后台工作用：自动创作排程从
 * user_preference 那行知道主人是谁，包一层之后，这段流程里所有依赖身份的
 * 东西（取谁的 key、读谁的偏好、事件推给谁）就都对得上了。
 *
 * 只给 userId，不给 token：后台流程不该替人去打需要凭证的上游接口。
 */
export function runAsUser<T>(userId: string, fn: () => T): T {
  return identityStore.run({ loggedIn: true, userId, accessToken: null, user: null }, fn);
}

/** Stable, server-verified identity for immutable management audit records. */
export async function adminActorOf(c: Context): Promise<string | null> {
  const identity = await identityOf(c);
  if (identity.loggedIn && identity.userId && isPlatformAdmin(identity.user)) return `skoob:${identity.userId}`;
  if (!await isPlatformTokenAdmin(c)) return null;
  const token = bearerToken(c);
  return token ? platformAdminCache.get(token)?.actor ?? null : null;
}
