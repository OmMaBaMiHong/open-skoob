/**
 * 用户/账号对接路由（当前环境 ↔ 对应的 sub2api）。
 *
 * 架构原则：账号与订阅由当前环境的 sub2api 管理；开发环境切换连同存储一起隔离。
 * Skoob 通过部署配置选择账号服务；浏览器凭据按 origin 保存。
 * 身份随请求头来去,后端不落任何登录态文件;会员状态以 app_user 表为镜像。
 */
import { Hono } from "hono";
import { registerSelfHostedLink } from "./self-hosted-link.js";
import { getRuntimeContext } from "./runtime-context.js";
import { cloudOrigin } from "./local-cloud-proxy.js";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type { ProjectConfig } from "@skoob/core";
import type { Context } from "hono";
import { syncUserFromSub2api, readUser, evaluateMembership, SkillLoader, requirePool } from "@skoob/core/db";
import { identityOf, isMemberRequest, membershipForRequest, membershipSnapshotFirst, clearLoginSession, establishLoginSession, isAdminRequest, isPlatformAdmin } from "./auth-context.js";
import { mergePreference } from "@skoob/core/db";
import { queryStrict } from "@skoob/core/db";
import { loadFreePlan, parseFreePlan, saveFreePlan, FREE_ENTITLEMENTS, FREE_ROUTES } from "./free-plan.js";
import { loadMemberBenefits, saveMemberBenefits } from "./member-benefits.js";

/** 本进程的启动标识：进 /account/status 响应，前端据此在服务器重启/部署后清本地永久缓存。 */
const SERVER_BOOT_ID = randomUUID();
import { ENTITLEMENTS, PLAN_CODES, listMembershipGroups, syncMembershipPlans, loadMembership, NO_MEMBERSHIP, type Entitlement, type MembershipAccess } from "./membership.js";
import { loadEntitlementRegistry, loadEntitlementRegistryStore, saveEntitlementRegistryStore, parseRegistryStore, BUILTIN_ENTITLEMENTS } from "./entitlement-registry.js";
import { FEATURE_CATALOG, featureAccessAllowed, loadFeatureMapping, saveFeatureMapping, parseFeatureMapping } from "./feature-registry.js";
import { safeOAuthReturn, frontendOrigins, issueOAuthHandoff, consumeHandoff, oauthCallbackUrl, oauthCookieName } from "./oauth-handoff.js";
import { syncGatewayKeys } from "./gateway-sync.js";
import { ensureUserAvatar } from "./user-agent.js";
import { publicSub2apiUrl, resolveSub2apiUrl } from "./sub2api-url.js";
export { resolveSub2apiUrl } from "./sub2api-url.js";

/**
 * 本地凭证文件 —— **只放凭证，不放账号信息**。
 *
 * 原来它把整个 sub2api 用户对象都写进去了：邮箱、角色、余额、并发、
 * 会员状态……那是把用户资料存进了一个 JSON 文件。后果：
 *   - 换台机器什么都没有（账号信息跟着文件走，不跟着人走）；
 *   - 谁都能改（排查会员问题时我自己就手改过一次，把非会员改成了会员）；
 *   - 多用户无从谈起——一台机器一份文件，第二个人往哪放；
 *   - 余额这种一直在变的东西，抄一份就是过期数据。
 *
 * 现在的分工是正常的前后端形态：
 *   凭证（token）  留在这里 —— 它是「这台机器现在以谁的身份说话」，
 *                  多台机器各自登录、各自持有，本来就该是本地的
 *   账号信息       全部在 app_user 表；前端要看就调接口，接口读库
 *
 * userId 留着，是因为凭证得知道自己属于谁——那是凭证的一部分，不是资料。
 */
export interface ClientAuth {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAt: number;
  /** 这份凭证属于谁（sub2api 用户 id）。资料去 app_user 查。 */
  readonly userId: string;
  /** 官网地址快照(凭证对应的官网)。 */
  readonly sub2apiUrl: string;
}

/** 读本地会员状态缓存(登录 + 有效订阅即会员)。 */
/**
 * 会员判定 —— **读库，不读文件**。
 *
 * 凭证只在浏览器侧（localStorage）留存,后端每次从请求头认人。
 * 那是本机的登录态，多台机器各自登录、各自持有，本来就该留在文件里。
 *
 * 而「这个人是不是会员、什么套餐、什么时候到期」是**业务事实**，属于用户
 * 体系，必须在库里 —— 原来它跟着凭证一起躺在 JSON 里，后果是：
 *   - 换台机器就没有了（会员身份跟着文件走，而不是跟着人走）；
 *   - 谁都能改那个文件（本次排查时我自己就手改过一次，把非会员改成了会员）；
 *   - 多用户根本无从谈起——一台机器一份文件，第二个人往哪放。
 *
 * 库里那份带 member_synced_at：太旧就标 stale，由调用方决定要不要去
 * sub2api 刷新；**判定本身仍走库**，否则每次门禁都变成一次网络调用。
 */
/**
 * 会员判定 —— **按请求**，读库。
 *
 * 原来它读一个全局凭证文件拿 userId 再查库，于是整个后端只有一个
 * 「当前登录用户」。现在身份由请求头带来（Authorization + X-Skoob-User），
 * 这里只负责「这个人是不是会员」。
 *
 * 判定读 app_user 的镜像，不打 sub2api —— 一次创作流程能过十几道门禁，
 * 每道都发一次网络请求是不可接受的。镜像由登录与 /account/membership 刷新。
 */
export async function isMemberOf(c: Context): Promise<boolean> {
  return isMemberRequest(c);
}

/** 会员详情（套餐、到期时间）——展示与奖励逻辑要用。同样读库。 */
export async function membershipOf(c: Context): Promise<{
  readonly isMember: boolean;
  readonly plan: string | null;
  readonly expiresAt: string | null;
}> {
  return membershipForRequest(c);
}

export interface UserRouteOptions {
  readonly projectRoot: string;
  readonly loadProjectConfig: () => Promise<ProjectConfig>;
}

/** 中转站用户入库（含个人智能体、首次默认技能订阅）。登录回调与本地模式首次认人共用。 */
export async function syncAuthUser(
  user: Record<string, unknown> | null,
  membership?: { isMember: boolean; plan: string | null; expiresAt: string | null },
  authSource?: string,
): Promise<void> {
  if (!user?.id) return;
  const uid = String(user.id);
  const firstLogin = !(await readUser(uid));
  await syncUserFromSub2api(
    {
      id: String(user.id),
      ...(typeof user.email === "string" ? { email: user.email } : {}),
      ...(typeof user.username === "string" ? { username: user.username } : {}),
      ...(typeof user.role === "string" ? { role: user.role } : {}),
      ...(typeof user.avatar === "string" ? { avatarUrl: user.avatar } : {}),
      ...(authSource ? { authSource } : {}),
    },
    // 只在这次真的带了会员信息时传——否则会把「没查」写成「不是会员」。
    membership,
  );

  // 个人智能体登录即有：它代表用户参与创作、跨书成长，越早出生沉淀越多。
  await ensureUserAvatar(uid).catch((error: unknown) => console.warn(`[user] ${uid} 个人智能体初始化失败：${error instanceof Error ? error.message : String(error)}`));
  // 空目录也可能是用户全部卸载，只给真正的新用户默认装载。
  if (firstLogin) {
    const added = await new SkillLoader(requirePool()).installDefaults(uid).catch(() => 0);
    if (added > 0) console.log(`[user] ${uid} 首次登录，默认订阅 ${added} 个内置技能`);
  }
}

export function createUserRoutes(options: UserRouteOptions): Hono {
  const app = new Hono();
  registerSelfHostedLink(app);

  /*
   * 后端**不再持久化登录态**。
   *
   * 原来这里把 token 与整个账号对象写进一个全局文件，于是一个
   * 服务进程只有一个「当前登录用户」：两个浏览器打同一个后端就共享同一个
   * 身份，第二个人一登录第一个人就变成了他；部署到线上更荒谬。
   *
   * 现在 token 由浏览器保管（localStorage），逐请求带
   * Authorization + X-Skoob-User；这里只做代理与入库。
   */

  /** 请求带来的身份（token + userId）。后端不持久化任何登录态。 */
  const authOf = async (c: Context): Promise<{ token: string; userId: string } | null> => {
    const id = await identityOf(c);
    return id.loggedIn && id.accessToken && id.userId
      ? { token: id.accessToken, userId: id.userId }
      : null;
  };


  /**
   * 退出登录。
   *
   * 后端没有登录态可清——token 在浏览器，前端自己 clearAuth()。
   * 这里只把进程内的身份缓存作废。
   */
  const clearAuth = async (): Promise<void> => {
    getRuntimeContext(options.projectRoot).invalidate("all");
  };

  const sub2apiUrl = (): Promise<string> => resolveSub2apiUrl(options.loadProjectConfig);

  /** 转发官网请求(Bearer token 可选)。 */
  const forward = async (
    c: import("hono").Context,
    path: string,
    body: Record<string, unknown>,
    token?: string,
  ): Promise<Response> => {
    const base = await sub2apiUrl();
    const res = await fetch(`${base}/api/v1${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
  };

  const featureFlagsFor = async (access: MembershipAccess) => {
    let entitlements = access.entitlements;
    if (!access.loggedIn) {
      const freeGroup = (await listMembershipGroups()).find((g) => g.enabled && g.planCode === "free");
      entitlements = freeGroup?.entitlements ?? [];
    }
    const registry = await loadEntitlementRegistry();
    const validCodes = new Set([...registry.map((d) => d.code), ...FEATURE_CATALOG.map((f) => f.key)]);
    const mapping = await loadFeatureMapping(validCodes);
    const features = FEATURE_CATALOG.map((feature) => {
      const need = feature.public ? null : mapping[feature.key] ?? null;
      const allowed = featureAccessAllowed(need, { ...access, entitlements });
      return { key: feature.key, name: feature.name, entitlement: need, allowed };
    });
    const freeTier = FEATURE_CATALOG.filter((f) => mapping[f.key] === null || mapping[f.key] === "login").map((f) => f.name);
    return { isMember: access.isMember, entitlements, features, freeTier, stale: access.stale };
  };

  /** 登录态：由**这个请求**带来的身份决定，后端不持久化。 */
  app.get("/api/v1/account/status", async (c) => {
    c.header("Cache-Control", "no-store");
    const auth = await authOf(c);
    const valid = auth !== null;
    if (!valid && c.req.header("authorization")) {
      return c.json({ error: { code: "LOGIN_REQUIRED", message: "登录凭据已失效，请重新登录。" } }, 401);
    }
    /*
     * 账号信息**读库**。凭证文件只知道「这台机器以谁的身份说话」，
     * 至于这个人叫什么、是不是会员，去 app_user 查——那才是正常的
     * 前后端形态：资料在库里，前端调接口拿。
     */
    const user = auth ? await readUser(auth.userId).catch(() => null) : null;
    /*
     * 会员权益**一次带全**：前端首屏只发这一个请求。快照先行（治理 2026-10-06）：
     * 本地毫秒级快照直接返回，过期后台刷新——不再让首屏卡在外网订阅同步上。
     * （原实现同步拉官网，中转站/官网抖动时此接口 5s+，拖累首屏。）
     */
    const membership = valid
      ? await membershipSnapshotFirst(c).catch(() => ({ ...NO_MEMBERSHIP, loggedIn: true, stale: true }))
      : NO_MEMBERSHIP;
    return c.json({
      loggedIn: Boolean(valid),
      user: user
        ? {
            id: user.id, email: user.email, username: user.username, role: user.role,
            platformAdmin: isPlatformAdmin(user),
            displayName: user.displayName, avatarUrl: user.avatarUrl, bio: user.bio,
            isMember: evaluateMembership(user).isMember,
            memberPlan: user.memberPlan, memberExpiresAt: user.memberExpiresAt,
          }
        : null,
      sub2apiUrl: publicSub2apiUrl(await sub2apiUrl()),
      /*
       * 云端（官网）源地址（P0 密钥封堵，2026-10-12）：桌面授权登录的 start 目标必须
       * 直连云端——三枚 OAuth cookie 要落云端域，经本机代理会被 DROP set-cookie 打断。
       * 前端向本机问一句就能拿到，不必硬编码。本地实例由 prepareLocalRuntime 兜底
       * https://skoob.cc；云端实例未配置时回默认值（即自己，无害）。账号端点本就
       * 放行匿名——登录墙场景正是前端需要它的时刻。
       */
      cloudOrigin: cloudOrigin(),
      // 服务器启动标识：前端缓存组件比对它，重启/部署后全清本地永久缓存重新拉取。
      serverBootId: SERVER_BOOT_ID,
      membership: { ...membership, featureAccess: Object.fromEntries((await featureFlagsFor(membership)).features.map(f => [f.key, f.allowed])) },
    });
  });

  /** 发送邮箱验证码(注册用) */
  app.post("/api/v1/account/send-code", async (c) => {
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>;
    return forward(c, "/auth/send-verify-code", body);
  });

  /** 注册(官网存储用户) */
  app.post("/api/v1/account/register", async (c) => {
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>;
    return forward(c, "/auth/register", body);
  });

  /** 登录:官网验证 → 本地存凭证 */
  app.post("/api/v1/account/login", async (c) => {
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as Record<string, unknown>;
    const base = await sub2apiUrl();
    const res = await fetch(`${base}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as {
      code?: number;
      message?: string;
      data?: {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        user?: Record<string, unknown>;
      } | null;
    };
    if (res.status !== 200 || json.code !== 0 || !json.data?.access_token) {
      return new Response(JSON.stringify(json), { status: res.status, headers: { "Content-Type": "application/json" } });
    }
    // 账号信息进库，凭证进文件——两件事分开做。
    await syncAuthUser(json.data.user ?? null, undefined, "password").catch((error) => {
      console.warn(`[account] 用户入库失败（登录不受影响）：${error instanceof Error ? error.message : String(error)}`);
    });
    /*
     * token **交给前端**，后端不留。前端存 localStorage，之后每个请求带
     * Authorization + X-Skoob-User —— 正常的前后端形态。
     */
    return c.json({
      code: 0, message: "success",
      data: {
        user: json.data.user,
        access_token: json.data.access_token,
        refresh_token: json.data.refresh_token,
        expires_in: json.data.expires_in ?? 86400,
      },
    });
  });

  /**
   * 本端作为 OAuth client 的授权回调地址（官网 authorize 回跳到这里）。
   *
   * **跟着发起请求的 host 走**，不写死主机名。state 存在 cookie 里，而
   * `localhost` 和 `127.0.0.1` 在 cookie 层面是两个不同的源：从 localhost
   * 发起 start、却把 redirect_uri 写成 127.0.0.1，回调时那个 cookie 根本
   * 不会被带上来，稳定复现 state_mismatch。让两端同源，这类问题就不存在了。
   *
   * 部署时用 SKOOB_PUBLIC_BASE_URL 显式指定（反代后请求里的 host 未必是外网地址）。
   */
  const oauthRedirectUri = (c: Context): string => {
    return oauthCallbackUrl(c.req.url);
  };

  /** API Key 验证(客户端轻量认证):粘贴 Key → 返回用户+会员+余额。 */
  app.post("/api/v1/account/verify-key", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { apiKey?: string } | null;
    const apiKey = body?.apiKey?.trim();
    if (!apiKey) return c.json({ error: "INVALID_KEY", message: "请提供 API Key。" }, 400);
    const base = await sub2apiUrl();
    try {
      // 用 API Key 调 sub2api 的用户信息接口(有效的 Key 会返回关联用户)
      const res = await fetch(`${base}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) return c.json({ error: "INVALID_KEY", message: "API Key 无效或已过期。" }, 401);
      const json = (await res.json()) as { data?: { id?: number; email?: string; username?: string; balance?: number; group?: { name?: string } } };
      const user = json.data;
      if (!user) return c.json({ error: "INVALID_KEY", message: "API Key 未关联用户。" }, 401);
      // Token 计费分组不授予功能会员；功能权益必须通过有效订阅同步。
      await syncAuthUser(
        { id: user.id, email: user.email, username: user.username },
        undefined,
        "api-key",
      ).catch((error) => {
        console.warn(`[account] 用户入库失败（登录不受影响）：${error instanceof Error ? error.message : String(error)}`);
      });
      // token（这里就是 API Key）交给前端保管，后端不留。
      return c.json({
        ok: true,
        user: { id: user.id, email: user.email, username: user.username, balance: user.balance },
        membership: { isMember: false, plan: null },
      });
    } catch (error) {
      return c.json({ error: "VERIFY_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /** 发起授权登录:生成 state → 存 cookie → 302 官网 authorize。 */
  /*
 * 桌面客户端（DMG）授权流程：授权在**系统浏览器**完成，壳内轮询领取交接码。
 * challenge（64 位十六进制，壳生成）同时是 start 的浏览器绑定与桌面领取凭据；
 * 与 cookie 同寿命 10 分钟，用完即焚。只存进程内——客户端本机后端不跨进程。
 */
const desktopOAuthPending = new Map<string, number>();
const desktopOAuthHandoffs = new Map<string, { code?: string; error?: string; at: number }>();
const DESKTOP_OAUTH_TTL_MS = 10 * 60_000;
function sweepDesktopOAuth(): void {
  const now = Date.now();
  for (const [key, at] of desktopOAuthPending) if (now - at > DESKTOP_OAUTH_TTL_MS) desktopOAuthPending.delete(key);
  for (const [key, entry] of desktopOAuthHandoffs) if (now - entry.at > DESKTOP_OAUTH_TTL_MS) desktopOAuthHandoffs.delete(key);
}

app.get("/api/v1/account/oauth/start", async (c) => {
    const state = randomUUID();
    const returnTo = safeOAuthReturn(c.req.query("returnTo") ?? "", c.req.url);
    if (!returnTo) return c.json({ error: "INVALID_RETURN_TO", message: "授权回跳地址不在允许的前端来源中。" }, 400);
    const browser = c.req.query("challenge") ?? "";
    if (!/^[a-f0-9]{64}$/u.test(browser)) return c.json({ error: "INVALID_CHALLENGE" }, 400);
    // 桌面客户端流程：壳开系统浏览器授权，壳凭 challenge 轮询领取交接码（不依赖浏览器 cookie）。
    if (c.req.query("desktop") === "1") { sweepDesktopOAuth(); desktopOAuthPending.set(browser, Date.now()); }
    setCookie(c, oauthCookieName("skoob_oauth_browser"), browser, { path: "/api/v1/account/oauth", httpOnly: true, maxAge: 600, sameSite: "Lax", secure: new URL(c.req.url).protocol === "https:" });
    const base = publicSub2apiUrl(await sub2apiUrl());
    const cfg = await options.loadProjectConfig();
    const clientId = process.env.SKOOB_OAUTH_CLIENT_ID || (process.env.SKOOB_DEV_DATA_SOURCES === "1" ? undefined : cfg.account?.oauthClientId) || "skoob";
    const secure = new URL(c.req.url).protocol === "https:";
    setCookie(c, oauthCookieName("skoob_oauth_state"), state, { path: "/", httpOnly: true, maxAge: 600, sameSite: "Lax", secure });
    setCookie(c, oauthCookieName("skoob_oauth_return"), returnTo, { path: "/", httpOnly: true, maxAge: 600, sameSite: "Lax", secure });
    /*
     * `/oauth/authorize` 是中转站 SPA 里的**授权确认页**（sub2api ≥ 0.2.1 的
     * OAuthConsentView 路由）。它读登录态、POST /api/v1/oauth/authorize 拿
     * redirectUrl 跳回来；未登录时引导去登录页再原路返回。
     *
     * 这张页面早先是 nginx alias 出去的一张静态 HTML，换服务器就得重铺；
     * 已收进 sub2api 项目随版本发布，nginx 那段也删掉了。
     *
     * 后端裸端点 `/api/v1/oauth/authorize` 也能出 code，但它靠"未登录 →
     * 跳登录页 → 登录后 navigateAfterLogin 回来"这条路；**已登录**用户会被
     * SPA 的路由守卫直接送去 dashboard 并丢掉 redirect 参数，于是原地打转。
     * 所以默认走承接页；没部署那张页面的环境用 SKOOB_OAUTH_AUTHORIZE_PATH
     * 覆盖成 /api/v1/oauth/authorize。
     */
    const authorizePath = process.env.SKOOB_OAUTH_AUTHORIZE_PATH || "/oauth/authorize";
    /*
     * scope=requested capability——受限 OAuth 令牌只带这三个能力，不带面板全权：
     *   profile    身份信息（/auth/me 裁剪视图：id/email/username/头像/role）
     *   membership 会员态与在售套餐只读（/subscriptions、/payment/plans）
     *   keys       他名下的 API Key 管理（登录对账、领 key、吊销）
     * 中转站后台的 oauth_client 需登记同样的 allowed_scopes；对端未升级（不认
     * scope 参数）时会忽略它并照旧发全量令牌——新旧后端都能走通这条登录链。
     */
    const scope = process.env.SKOOB_OAUTH_SCOPE || "profile membership keys";
    const url = base + authorizePath + "?client_id=" + encodeURIComponent(clientId)
      + "&redirect_uri=" + encodeURIComponent(oauthRedirectUri(c))
      + "&state=" + encodeURIComponent(state)
      + "&scope=" + encodeURIComponent(scope);
    return c.redirect(url);
  });

  /** 授权回调:校验 state → 换 token → 存本地凭证 → 302 回前端。 */
  app.get("/api/v1/account/oauth/callback", async (c) => {
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const error = c.req.query("error") ?? "";
    const returnTo = safeOAuthReturn(getCookie(c, oauthCookieName("skoob_oauth_return")) ?? "", c.req.url);
    if (!returnTo) return c.json({ error: "INVALID_RETURN_TO" }, 400);
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const expectedState = getCookie(c, oauthCookieName("skoob_oauth_state")) || "";
    deleteCookie(c, oauthCookieName("skoob_oauth_state"), { path: "/" });
    deleteCookie(c, oauthCookieName("skoob_oauth_return"), { path: "/" });

    // 先清掉 returnTo 里残留的旧 oauth 结果参数再追加,避免
    // "?oauth=success?oauth=success" 这类重复拼接(hash 路由下会插在 # 前)。
    const redirectWith = (to: string, query: string): string => {
      const clean = to || "/";
      const hashIndex = clean.indexOf("#");
      const base = hashIndex >= 0 ? clean.slice(0, hashIndex) : clean;
      const hash = hashIndex >= 0 ? clean.slice(hashIndex) : "";
      const [path, search = ""] = base.split("?");
      const params = new URLSearchParams(search);
      for (const key of ["oauth", "reason", "handoff", "token", "uid"]) params.delete(key);
      return `${path}?${[params.toString(), query].filter(Boolean).join("&")}${hash}`;
    };
    const fail = (reason: string): Response => {
      const browser = getCookie(c, oauthCookieName("skoob_oauth_browser")) || "";
      if (desktopOAuthPending.delete(browser)) desktopOAuthHandoffs.set(browser, { error: reason, at: Date.now() });
      return c.redirect(redirectWith(returnTo, "oauth=error&reason=" + reason));
    };
    if (error) return fail(error);
    if (!expectedState) return fail("state_expired");
    if (!code || !state || state !== expectedState) return fail("state_mismatch");

    const base = await sub2apiUrl();
    const cfg = await options.loadProjectConfig();
    const clientId = process.env.SKOOB_OAUTH_CLIENT_ID || (process.env.SKOOB_DEV_DATA_SOURCES === "1" ? undefined : cfg.account?.oauthClientId) || "skoob";
    // 密钥归数据库（platform_config，迁移 041）：做平台不能把运营凭据散落在
    // 环境变量里——换机器要重铺、改值要重启。env 仅作本地开发兜底。
    const { getPlatformConfig } = await import("@skoob/core/db");
    const clientSecret = (process.env.SKOOB_DEV_DATA_SOURCES === "1" ? process.env.SKOOB_OAUTH_CLIENT_SECRET : undefined)
      || (await getPlatformConfig("oauth_client_secret").catch(() => null))
      || process.env.SKOOB_OAUTH_CLIENT_SECRET
      || (process.env.SKOOB_DEV_DATA_SOURCES === "1" ? undefined : cfg.account?.oauthClientSecret)
      || "";
    let res: Response;
    try {
      res = await fetch(base + "/api/v1/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      console.warn("[account] OAuth 令牌交换网络不可达或超时。");
      return fail("upstream_unavailable");
    }
    const json = (await res.json().catch(() => ({}))) as {
      code?: number;
      message?: string;
      data?: { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; user?: Record<string, unknown> } | null;
    };
    if (res.status !== 200 || json.code !== 0 || !json.data?.access_token) {
      return fail("token_failed");
    }
    /*
     * 受限模式下官网只回裁剪后的用户（avatar 在 `avatar_url` 键）；旧版全量
     * 对象用 `avatar`。归一成 syncAuthUser 认的形状，两种后端都吃得下。
     */
    const rawUser = (json.data.user ?? {}) as Record<string, unknown>;
    const oauthUser: Record<string, unknown> = { ...rawUser };
    if (typeof rawUser.avatar_url === "string" && typeof rawUser.avatar !== "string") {
      oauthUser.avatar = rawUser.avatar_url;
    }
    await syncAuthUser(oauthUser, undefined, "oauth").catch((error) => {
      console.warn(`[account] 用户入库失败（登录不受影响）：${error instanceof Error ? error.message : String(error)}`);
    });
    const browser = getCookie(c, oauthCookieName("skoob_oauth_browser"));
    const userId = String(oauthUser.id ?? "");
    if (!browser || !userId) return fail("state_mismatch");
    // 登录即对账：中转站是钥匙的唯一源头。拉他名下 Key 整体覆盖本地镜像，
    // 他删过钥匙的残影在这一步清掉。失败不挡登录——镜像保持上次状态，下次登录再对。
    try {
      await Promise.race([
        Promise.all([
          syncGatewayKeys({ userId, accessToken: json.data.access_token, sub2apiUrl: base }),
          // Fresh authorization must not reuse a membership snapshot from the previous provider.
          loadMembership(userId, json.data.access_token, base, true),
        ]),
        new Promise((_, reject) => setTimeout(() => reject(new Error("gateway sync timeout")), 8000)),
      ]);
    } catch (syncError) {
      console.warn(`[account] 中转站 Key 对账失败（登录不受影响）：${syncError instanceof Error ? syncError.message : String(syncError)}`);
    }
    // refresh token 随交接码一起交给前端：受限令牌 1h 过期，没有它用户每小时要重登。
    const handoffCode = await issueOAuthHandoff({
      token: json.data.access_token,
      userId,
      ...(json.data.refresh_token ? { refreshToken: json.data.refresh_token } : {}),
      ...(typeof json.data.expires_in === "number" ? { expiresIn: json.data.expires_in } : {}),
    }, browser);
    if (desktopOAuthPending.has(browser)) {
      desktopOAuthPending.delete(browser);
      desktopOAuthHandoffs.set(browser, { code: handoffCode, at: Date.now() });
      return c.html('<!doctype html><meta charset="utf-8"><title>授权完成</title><body style="display:flex;min-height:100vh;align-items:center;justify-content:center;font:15px/1.6 -apple-system,PingFangSC,sans-serif;color:#252523;background:#FAF9F7"><div style="text-align:center"><div style="font-size:40px">🔥</div><h1 style="font-size:20px;margin:12px 0 6px">授权成功</h1><p style="margin:14px 0 0"><a href="skoob://auth/done" style="display:inline-block;padding:12px 44px;border-radius:999px;background:#E8590C;color:#fff;text-decoration:none;font-weight:600;font-size:15px">回到焚诀客户端</a></p><p style="color:#8a8178;font-size:12px;margin:10px 0 0">没有反应？客户端已自动登录，切回窗口即可。新用户在登录页可直接注册。</p></div></body>');
    }
    return c.redirect(redirectWith(returnTo, new URLSearchParams({ oauth: "success", handoff: handoffCode }).toString()));
  });

  /** 桌面客户端轮询领取交接码：challenge 即凭据，领走即焚（壳内随后走 /oauth/exchange 正常换令牌）。 */
  app.get("/api/v1/account/oauth/desktop-poll", async (c) => {
    c.header("Cache-Control", "no-store");
    const challenge = c.req.query("challenge") ?? "";
    if (!/^[a-f0-9]{64}$/u.test(challenge)) return c.json({ error: "INVALID_CHALLENGE" }, 400);
    sweepDesktopOAuth();
    const handoff = desktopOAuthHandoffs.get(challenge);
    if (!handoff) return c.json({ waiting: true }, 200);
    desktopOAuthHandoffs.delete(challenge);
    return c.json(handoff.error ? { error: handoff.error } : { code: handoff.code });
  });

  app.post("/api/v1/account/oauth/exchange", async (c) => {
    c.header("Cache-Control", "no-store");
    const origin = c.req.header("Origin");
    if (!origin || !frontendOrigins(c.req.url).includes(origin)) return c.json({ error: "INVALID_ORIGIN" }, 403);
    const body = await c.req.json<{ code?: string; verifier?: string }>().catch(() => ({} as { code?: string; verifier?: string }));
    const browser = typeof body.verifier === "string" ? body.verifier : "";
    const payload = await consumeHandoff(typeof body.code === "string" ? body.code : "", browser);
    if (!payload) return c.json({ error: "HANDOFF_EXPIRED", message: "授权交接已过期，请重新登录。" }, 401);
    await establishLoginSession(payload.token, payload.userId);
    deleteCookie(c, oauthCookieName("skoob_oauth_browser"), { path: "/api/v1/account/oauth" });
    return c.json(payload);
  });

  app.get("/api/v1/account/membership/groups", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const [registry, featureMapping] = await Promise.all([
      loadEntitlementRegistry(),
      loadFeatureMapping(new Set((await loadEntitlementRegistry()).map((d) => d.code))),
    ]);
    const entitlementLabels = Object.fromEntries([
      ...registry.map((d) => [d.code, d.label] as [string, string]),
      ...FEATURE_CATALOG.map((f) => [f.key, f.name] as [string, string]),
    ]);
    return c.json({
      groups: await listMembershipGroups(),
      entitlements: { ...ENTITLEMENTS, ...entitlementLabels },
      registry,
      featureCatalog: FEATURE_CATALOG,
      featureMapping,
      freePlan: await loadFreePlan(), freeEntitlements: FREE_ENTITLEMENTS, freeRoutes: FREE_ROUTES,
      memberBenefits: await loadMemberBenefits(),
    });
  });

  // 权益注册表：自定义权益增删改 + 内置项显示名覆盖。被套餐引用中的自定义项不可删。
  app.put("/api/v1/account/membership/entitlement-registry", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json<{ custom?: unknown; labelOverrides?: unknown }>().catch(() => null);
    const store = parseRegistryStore({ custom: body?.custom ?? {}, labelOverrides: body?.labelOverrides ?? {} });
    const builtinCodes = new Set(BUILTIN_ENTITLEMENTS.map((d) => d.code));
    const codes = Object.keys(store.custom);
    if (codes.some((code) => builtinCodes.has(code))) {
      return c.json({ error: "ENTITLEMENT_CODE_RESERVED", message: "自定义权益 code 不能与内置权益重名。" }, 400);
    }
    const current = await loadEntitlementRegistryStore();
    const removed = Object.keys(current.custom).filter((code) => !store.custom[code]);
    if (removed.length) {
      const placeholders = removed.map((_, i) => `$${i + 1}`).join(",");
      const used = await queryStrict<{ group_id: string }>(
        `SELECT group_id FROM membership_group WHERE entitlements && ARRAY[${placeholders}]::text[] LIMIT 1`,
        removed,
      );
      if (used.length) {
        return c.json({ error: "ENTITLEMENT_IN_USE", message: `权益 ${removed.join("、")} 仍被订阅分组使用，请先在分组里摘除。` }, 409);
      }
    }
    await saveEntitlementRegistryStore(store);
    return c.json({ ok: true, registry: await loadEntitlementRegistry() });
  });

  // C端功能映射：功能点 → 权益表达式（null=免费，member:any=任意付费会员）。
  app.put("/api/v1/account/membership/feature-mapping", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json<{ features?: unknown }>().catch(() => null);
    const validCodes = new Set((await loadEntitlementRegistry()).map((d) => d.code));
    const mapping = parseFeatureMapping(body?.features ?? {}, validCodes);
    await saveFeatureMapping(mapping);
    return c.json({ ok: true, featureMapping: mapping });
  });

  // C端功能开关：按当前请求者算出每个功能可用与否（匿名按免费口径）。
  app.get("/api/v1/account/membership/features", async (c) => {
    c.header("Cache-Control", "no-store");
    const access = await membershipForRequest(c);
    return c.json(await featureFlagsFor(access));
  });
  app.put("/api/v1/account/membership/member-benefits", async c => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json<{ memberBenefits?: unknown }>().catch(() => ({}) as { memberBenefits?: unknown });
    const saved = await saveMemberBenefits(body.memberBenefits);
    return c.json({ ok: true, memberBenefits: saved });
  });
  app.put("/api/v1/account/membership/free-plan", async c => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    let plan;
    try { plan = parseFreePlan(await c.req.json()); }
    catch { return c.json({ error: "INVALID_FREE_PLAN", message: "Free 套餐只能配置已登记的只读权益。" }, 400); }
    await saveFreePlan(plan);
    return c.json({ ok: true, plan });
  });

  app.post("/api/v1/account/membership/sync-plans", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const identity = await identityOf(c);
    if (!identity.accessToken) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    // 用当前管理员自己的凭证去拉：能登后台就一定拉得到，不需要管理员代发请求。
    const result = await syncMembershipPlans(identity.accessToken, await sub2apiUrl());
    return c.json({ ok: true, ...result });
  });

  app.put("/api/v1/account/membership/groups/:id", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const groupId = Number(c.req.param("id"));
    const body = await c.req.json<{
      name?: string; entitlements?: Entitlement[]; enabled?: boolean; isPaid?: boolean;
      planCode?: string | null; planId?: number | null; tagline?: string | null; price?: number | null;
      unit?: string | null; benefits?: string[]; featured?: boolean;
    }>();
    // 展示字段全部可选，但类型不对照就整单拒绝——宁可保存失败也不写脏数据。
    const registryCodes = new Set((await loadEntitlementRegistry()).map((d) => d.code));
    const displayOk = (body.planCode === undefined || body.planCode === null || (PLAN_CODES as readonly string[]).includes(body.planCode))
      && (body.planId === undefined || body.planId === null || (Number.isSafeInteger(body.planId) && body.planId > 0))
      && (body.tagline === undefined || body.tagline === null || (typeof body.tagline === "string" && body.tagline.trim().length <= 60))
      && (body.price === undefined || body.price === null || (Number.isFinite(body.price) && (body.price as number) >= 0 && (body.price as number) <= 1_000_000))
      && (body.unit === undefined || body.unit === null || (typeof body.unit === "string" && body.unit.trim().length <= 16))
      && (body.isPaid === undefined || typeof body.isPaid === "boolean")
      && (body.benefits === undefined || (Array.isArray(body.benefits) && body.benefits.length <= 12
        && body.benefits.every((line) => typeof line === "string" && line.trim().length > 0 && line.trim().length <= 120)));
    if (!Number.isSafeInteger(groupId) || groupId <= 0 || !displayOk
      || typeof body.name !== "string" || !body.name.trim()
      || !Array.isArray(body.entitlements) || body.entitlements.some((e) => !Object.hasOwn(ENTITLEMENTS, e) && !registryCodes.has(e))
      || typeof body.enabled !== "boolean") return c.json({ error: "INVALID_MEMBERSHIP_GROUP" }, 400);
    await queryStrict(
      `INSERT INTO membership_group(group_id,name,entitlements,enabled,is_paid,plan_code,tagline,price,unit,benefits,featured,plan_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT(group_id) DO UPDATE SET name=EXCLUDED.name,entitlements=EXCLUDED.entitlements,enabled=EXCLUDED.enabled,
         is_paid=EXCLUDED.is_paid,plan_code=EXCLUDED.plan_code,tagline=EXCLUDED.tagline,price=EXCLUDED.price,unit=EXCLUDED.unit,
         benefits=EXCLUDED.benefits,featured=EXCLUDED.featured,
         plan_id=CASE WHEN $13 THEN EXCLUDED.plan_id ELSE membership_group.plan_id END,updated_at=now()`,
      [groupId, body.name.trim(), [...new Set(body.entitlements)], body.enabled, body.isPaid ?? true,
        body.planCode ?? null, body.tagline?.trim() || null, body.price ?? null, body.unit?.trim() || null,
        (body.benefits ?? []).map((line) => line.trim()), body.featured ?? false, body.planId ?? null, body.planId !== undefined],
    );
    return c.json({ ok: true });
  });

  /**
   * 静默续期：前端拿 refresh token 换新令牌对。
   * 官网 /auth/refresh 是公开端点，凭证就是 refresh token 本身；轮转后旧 token
   * 立即失效，所以失败时前端必须清登录态重新授权。这里只做透明转发。
   */
  app.post("/api/v1/account/refresh", async (c) => {
    const body = await c.req.json<{ refresh_token?: string }>().catch(() => null);
    const refreshToken = body?.refresh_token?.trim();
    if (!refreshToken) return c.json({ code: 400, message: "refresh_token is required" }, 400);
    const base = await sub2apiUrl();
    const res = await fetch(`${base}/api/v1/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const text = await res.text();
    return new Response(text, { status: res.status, headers: { "Content-Type": "application/json" } });
  });

  /** 登出:清本地凭证(官网 session 由官网处理)+清登录会话缓存（治理 2026-10-06） */
  app.post("/api/v1/account/logout", async (c) => {
    const token = /^Bearer\s+(.+)$/iu.exec(c.req.header("authorization") ?? "")?.[1];
    if (token) clearLoginSession(token);
    // 客户端云端同步的上行凭据一并清除（本地模式；云端表空操作）。
    try {
      const { userId } = await identityOf(c);
      if (userId) await mergePreference(userId, "client_sync", { uploadToken: "" });
    } catch { /* 退出登录以本地清理为准 */ }
    let revoked = true;
    if (token) {
      try {
        const res = await fetch(`${await sub2apiUrl()}/api/v1/auth/logout`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
        });
        revoked = res.ok;
      } catch { revoked = false; }
    }
    await clearAuth();
    if (!revoked) return c.json({ error: "LOGOUT_REVOKE_UNAVAILABLE", message: "本地已退出，但中转站暂时无法撤销此会话。" }, 503);
    return c.json({ code: 0, message: "success" });
  });

  /** 当前用户信息(官网 auth/me,带凭证) */
  app.get("/api/v1/account/me", async (c) => {
    const auth = await authOf(c);
    if (!auth) {
      return c.json({ code: 401, message: "not logged in" }, 401);
    }
    const base = await sub2apiUrl();
    const res = await fetch(`${base}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${auth.token}` },
    });
    const json = (await res.json()) as Record<string, unknown>;
    if (res.status === 200 && (json as { code?: number }).code === 0) {
      // 资料刷新只更新库，凭证一个字节不动。
      await syncAuthUser((json as { data?: Record<string, unknown> }).data ?? null).catch(() => undefined);
    }
    return new Response(JSON.stringify(json), { status: res.status, headers: { "Content-Type": "application/json" } });
  });

  /** 会员状态:查官网订阅(有效订阅 = 会员)→ 缓存到本地凭证 */
  app.get("/api/v1/account/membership", async (c) => {
    c.header("Cache-Control", "no-store");
    const access = await membershipForRequest(c, c.req.query("refresh") === "1");
    return c.json({ ...access, features: access.entitlements, featureAccess: Object.fromEntries((await featureFlagsFor(access)).features.map(f => [f.key, f.allowed])) });
  });


  return app;
}
