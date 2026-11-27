import type { MiddlewareHandler } from "hono";
import { createHash } from "node:crypto";
import { identityOf } from "./auth-context.js";

/** Apply defaults after the route, so CORS does not restore a pre-set no-store over image headers. */
export const apiCacheDefaults: MiddlewareHandler = async (c, next) => {
  await next();
  if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "private, no-store");
  const vary = new Set((c.res.headers.get("Vary") ?? "").split(",").map(value => value.trim()).filter(Boolean));
  for (const name of ["Origin", "Authorization", "X-Skoob-User"]) vary.add(name);
  c.header("Vary", [...vary].join(", "));
};

/**
 * 后端响应缓存 TTL（2026-10-05 老板定案）：
 * - 创作资产类（加号菜单内容、拆书/模板/流派/图谱/技能、专家团目录与成员）→ **永久**
 *   常驻进程内存；失效靠 HTTP mutation 的 revision 全清 + 后台写库点显式 invalidate；
 *   进程重启即空 = 部署后自动重建（与老板"重启重新刷"的语义一致）。
 * - 外部时效类（榜单/脑洞卡流等后台任务产出）→ 短 TTL 轮询。
 */
const PERMANENT_TTL = Number.MAX_SAFE_INTEGER;
/**
 * 缓存与权限分离（2026-10-05 老板定案）：全部白名单项永久；scope:"global"
 * （响应与请求者无关：大师/脑洞卡/榜单/评测摘要/公开资源）
 * 全端共享一份条目；scope:"user"（按请求者过滤：我的团/成员/图谱概览/
 * 技能与模板的 isMine）键带用户。失效=mutation revision 全清+后台写库点显式失效。
 */
function cacheRule(path: string): { ttl: number; scope: "global" | "user" } | null {
  if (path === "/api/v1/knowledge-graph/overview") return { ttl: PERMANENT_TTL, scope: "user" };
  if (path === "/api/v1/tianmo/scan/platforms") return { ttl: PERMANENT_TTL, scope: "global" };
  if (/^\/api\/v1\/tianmo\/(brainstorm\/cards|hotboard\/(boards|aggregate|search))$/.test(path)) return { ttl: PERMANENT_TTL, scope: "global" };
  if (path === "/api/v1/tianmo/model-eval/reports" && new URL(path, "http://x").searchParams.get("summary") === "1") return { ttl: PERMANENT_TTL, scope: "global" };
  // 目录包含属主私有内容、解锁状态；公开部分也必须随已验证身份分键。
  if (/^\/api\/v1\/(tianwang\/catalog(?:\/books)?|genres(?:\/cards)?)$/.test(path)) return { ttl: PERMANENT_TTL, scope: "user" };
  if (/^\/api\/v1\/(tianwang\/masters|agent-prototypes)$/.test(path)) return { ttl: PERMANENT_TTL, scope: "global" };
  if (/^\/api\/v1\/agent-prototypes\/[^/]+$/.test(path)) return { ttl: PERMANENT_TTL, scope: "global" };
  // Single-character profiles carry expiring signed gallery URLs.
  if (/^\/api\/v1\/(skills(?:\/store)?|agent-templates|tianyan\/(agents|teams|agent-cards)|tianyan\/teams\/[^/]+\/(members|profiles))$/.test(path)) return { ttl: PERMANENT_TTL, scope: "user" };
  return null;
}
function ttl(path: string): number {
  return cacheRule(path)?.ttl ?? 0;
}
function changesCatalog(path: string): boolean {
  if (/^\/api\/v1\/tianmo\/(brainstorm|funnel)\/events$/.test(path)) return false;
  if (/^\/api\/v1\/tianmo\/inspiration\//.test(path)) return false;
  if (/^\/api\/v1\/agents\/[^/]+\/media(?:\/|$)/.test(path)) return true;
  return /^\/api\/v1\/(skills|capabilities|books|tianyan|deconstructions|tianwang|tianwang-library|tianmo|genres|agent-templates|agent-prototypes|template-resources|template-bounties|assets|covers|cover-studio|import|admin)(\/|$)/.test(path);
}
interface Entry { body: string; etag: string; until: number; }

/**
 * 后台流程写库后的显式失效（拆书完成、创作循环确认、名册 upsert 等不经过
 * HTTP mutation 的变更点）：下一次 GET 重新查库。进程级，单实例语义。
 */
let cacheBumper: (() => void) | null = null;
export function invalidateCatalogResponseCache(): void {
  cacheBumper?.();
}

/** Per-process, verified-user scoped. Never caches auth, private source text or execution endpoints. */
export function createCatalogResponseCache(): MiddlewareHandler {
  const entries = new Map<string, Entry>();
  let revision = 0;
  cacheBumper = () => { revision++; entries.clear(); };
  return async (c, next) => {
    const url = new URL(c.req.url);
    const liveAgentCards = url.pathname === "/api/v1/tianyan/agent-cards"
      && (url.searchParams.get("scope") === "bot-candidates" || url.searchParams.has("uid") || url.searchParams.get("kind") === "character");
    const duration = c.req.method === "GET" && !liveAgentCards ? ttl(url.pathname) : 0;
    if (!duration) {
      await next();
      if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && c.res.ok && changesCatalog(url.pathname)) {
        revision++; entries.clear();
      }
      return;
    }
    // global 路径全端共享一份条目（响应与请求者无关）；user 路径按登录者分键。
    const key = cacheRule(url.pathname)?.scope === "global"
      ? JSON.stringify(["shared", url.pathname, url.search])
      : JSON.stringify([(await identityOf(c)).userId, url.pathname, url.search]);
    const hit = entries.get(key);
    if (hit && hit.until > Date.now() && c.req.header("x-skoob-refresh") !== "1") {
      c.header("Cache-Control", "private, no-cache");
      c.header("ETag", hit.etag);
      c.header("X-Skoob-Catalog-Cache", "HIT");
      return c.req.header("if-none-match") === hit.etag ? c.body(null, 304) : c.body(hit.body, 200, { "Content-Type": "application/json" });
    }
    entries.delete(key);
    const started = revision;
    await next();
    if (c.res.status !== 200 || !c.res.headers.get("content-type")?.includes("application/json")) return;
    const body = await c.res.clone().text();
    const etag = '"' + createHash("sha256").update(key).update(body).digest("hex") + '"';
    if (started === revision && body.length <= 2_000_000) {
      entries.set(key, { body, etag, until: Date.now() + duration });
      let size = [...entries.values()].reduce((sum, entry) => sum + entry.body.length, 0);
      for (const [oldKey, entry] of entries) {
        if (entries.size <= 64 && size <= 8_000_000) break;
        entries.delete(oldKey); size -= entry.body.length;
      }
    }
    c.header("Cache-Control", "private, no-cache");
    c.header("ETag", etag);
    c.header("X-Skoob-Catalog-Cache", "MISS");
    if (c.req.header("if-none-match") === etag) c.res = c.newResponse(null, 304);
  };
}
