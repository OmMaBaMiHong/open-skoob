import { resolveServicePreset } from "@skoob/core";
import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { relayModelError } from "./relay-model-error.js";
import { createHash } from "node:crypto";
import { FREE_ENTITLEMENTS, FREE_ROUTES, freeRouteEntitlement, loadFreePlan, type FreePlan } from "./free-plan.js";
import { loadMemberBenefits } from "./member-benefits.js";
import { listMembershipGroups, plansForDisplay } from "./membership.js";
import { publicSub2apiUrl } from "./sub2api-url.js";

class AccessError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) { super(message); }
}
async function relayAccessError(response: Response): Promise<AccessError> {
  const { code, message } = relayModelError(response.status, await response.text().catch(() => ""));
  return new AccessError(response.status as ContentfulStatusCode, code, message);
}
/** Key validation never calls a model, creates a Key, or creates a platform login. */
export async function verifyOfficialModelKey(key: string): Promise<void> {
  async function read(path: string) {
    let response: Response;
    try { response = await fetch(resolveServicePreset("gaotk")!.baseUrl + path, { headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(10000) }); }
    catch { throw new AccessError(502, "FREE_VERIFY_UNAVAILABLE", "官方 Key 验证服务暂不可用，请稍后重试。"); }
    if (!response.ok) throw await relayAccessError(response);
    return response.json().catch(() => { throw new AccessError(502, "FREE_VERIFY_UNAVAILABLE", "官方 Key 验证响应无效。"); });
  }
  const billing = await read("/sub2api/billing") as { object?: string; schema_version?: number; billing_scope?: string } | null;
  if (!billing || billing.object !== "sub2api.key_billing" || billing.schema_version !== 1 || billing.billing_scope !== "token") throw new AccessError(401, "FREE_KEY_INVALID", "请使用官方中转站 API Key。");
  // Billing introspection permits expired Keys; models performs the execution-availability checks.
  const models = await read("/models") as { data?: unknown } | null;
  if (!Array.isArray(models?.data)) throw new AccessError(502, "FREE_VERIFY_UNAVAILABLE", "官方模型目录验证失败。");
}

export function registerFreePlanRoutes(app: Hono, options: {
  loadPlan?: () => Promise<FreePlan>;
  verifyKey?: (key: string) => Promise<void>;
} = {}): void {
  const loadPlan = options.loadPlan ?? loadFreePlan;
  const verifyKey = options.verifyKey ?? verifyOfficialModelKey;
  const verified = new Map<string, number>();
  const pending = new Map<string, Promise<void>>();
  async function access(key: string, force: boolean) {
    if (!key || key.length > 10000) throw new AccessError(401, "FREE_KEY_REQUIRED", "请先领取并填写官方 Key，接入 Free 免费套餐。");
    const id = createHash("sha256").update(key).digest("hex");
    if (force || (verified.get(id) ?? 0) <= Date.now()) {
      let check = pending.get(id);
      if (!check) {
        check = verifyKey(key).then(() => {
          verified.set(id, Date.now() + 30000);
          if (verified.size > 1000) verified.delete(verified.keys().next().value!);
        }).catch(error => { verified.delete(id); throw error; }).finally(() => pending.delete(id));
        pending.set(id, check);
      }
      await check;
    }
    // Read config for every request: disabling one right takes effect without waiting for Key cache expiry.
    const plan = await loadPlan();
    if (!plan.enabled) throw new AccessError(403, "FREE_PLAN_DISABLED", "Free 套餐当前未开放，已保留你的本地创作能力。");
    return { id, plan };
  }
  // 匿名可读（/api/v1/account/ 公共前缀）：定价页与官网套餐区都吃这份展示数据。
  // plans 只含启用且认领了套餐位的分组，字段是纯展示文案，不含任何权益判断依据。
  app.get("/api/v1/account/free-plan", async c => c.json({
    plan: await loadPlan(),
    entitlements: FREE_ENTITLEMENTS,
    routes: FREE_ROUTES,
    keyUrl: `${publicSub2apiUrl(process.env.SKOOB_SUB2API_URL?.replace(/\/$/, "") || "https://gaotk.com")}/keys`,
    plans: plansForDisplay(await listMembershipGroups()),
    // 付费墙顶部速览条文案；null = 未配置，前端回落内置默认。
    memberBenefits: await loadMemberBenefits(),
  }));
  app.use("/api/v1/open/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "private, no-store");
  });
  app.all("/api/v1/open/*", async c => {
    try {
      const isAccess = c.req.path === "/api/v1/open/access";
      const path = c.req.path.slice("/api/v1/open/catalog".length);
      const entitlement = c.req.path.startsWith("/api/v1/open/catalog/") ? freeRouteEntitlement(c.req.method, path) : null;
      if (c.req.method !== "GET" || !isAccess && !entitlement) return c.json({ error: { code: "FREE_ROUTE_DENIED", message: "该接口不属于 Free 套餐的只读能力。" } }, 403);
      const authorization = c.req.header("authorization") ?? "";
      const key = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
      const granted = await access(key, c.req.query("refresh") === "1");
      if (isAccess) return c.json({ ready: true, identity: granted.id, plan: granted.plan, entitlements: granted.plan.entitlements, isMember: false });
      if (!granted.plan.entitlements.includes(entitlement!)) return c.json({ error: { code: "FREE_ENTITLEMENT_REQUIRED", message: `Free 套餐未开放「${FREE_ENTITLEMENTS[entitlement!]}」。`, entitlement } }, 403);
      if (path === "/models") {
        // The gateway, not a bundled list, decides what this exact Key can use.
        const response = await fetch(resolveServicePreset("gaotk")!.baseUrl + "/models", { headers: { Authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10000)]) });
        if (!response.ok) throw await relayAccessError(response);
        const body = await response.json() as { data?: Array<{ id?: unknown; name?: unknown }> };
        if (!Array.isArray(body.data)) throw new AccessError(502, "FREE_VERIFY_UNAVAILABLE", "官方模型目录响应无效。");
        return c.json({ data: body.data.filter(m => typeof m.id === "string").map(m => ({ id: m.id, ...(typeof m.name === "string" ? { name: m.name } : {}) })) });
      }
      const target = new URL(c.req.url); target.pathname = "/api/v1" + path;
      // Only anonymous public data. Never forward a model Key as JWT, user id or cookie.
      for (const name of ["access_token", "uid", "userId", "refresh"]) target.searchParams.delete(name);
      const preview = /^\/tianmo\/brainstorm\/cards\/bs-[A-Za-z0-9_-]+\/image$/.test(path) && Boolean(target.searchParams.get("v"));
      const forwarded = new Headers({ "X-Skoob-Refresh": c.req.header("x-skoob-refresh") || "0" });
      if (preview && c.req.header("if-none-match")) forwarded.set("If-None-Match", c.req.header("if-none-match")!);
      const response = await app.request(new Request(target, { headers: forwarded, signal: c.req.raw.signal }));
      const headers = new Headers({ "Cache-Control": "private, no-store" });
      for (const name of ["content-type", "content-disposition"]) { const value = response.headers.get(name); if (value) headers.set(name, value); }
      if (preview && (response.status === 200 || response.status === 304) && response.headers.get("content-type") === "image/webp") {
        headers.set("Cache-Control", response.headers.get("cache-control")?.includes("immutable") ? "private, max-age=31536000, immutable" : "private, no-cache");
        headers.set("Vary", "Authorization");
        const etag = response.headers.get("etag"); if (etag) headers.set("ETag", etag);
      }
      return new Response(response.body, { status: response.status, headers });
    } catch (error) {
      if (error instanceof AccessError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
      return c.json({ error: { code: "FREE_VERIFY_UNAVAILABLE", message: "暂时无法确认 Free 权益，请稍后重试。" } }, 503);
    }
  });
}
