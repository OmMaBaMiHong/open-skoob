import { canUseEntitlement } from "./template-resource-context.js";
import { ApiError } from "./errors.js";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Context } from "hono";
import { queryStrict, hasReuseGrant, GeneralAgentError, canWriteBook, canSpectateBook, readUser } from "@skoob/core/db";
import { identityOf, currentIdentity, bearerToken, requireEntitlement } from "./auth-context.js";
import { ENTITLEMENTS, type Entitlement } from "./membership.js";
import { readNovelSourceSelections } from "./novel-source-service.js";
import { unlockInfoFor, unlockDenial } from "./book-unlock-policy.js";
import { cloudResourceId, type CloudTemplates } from "./cloud-templates.js";
import { CLOUD_MOTHER_LOCAL_PREFIX, readInstalledCloudMother } from "./template-contribution-reference.js";

let cloudAgentReader: Pick<CloudTemplates, "accountResource"> | undefined;

export function bindCloudAgentReader(reader: Pick<CloudTemplates, "accountResource">) {
  cloudAgentReader = reader;
}

interface AssetAccess {
  id: string;
  slug: string;
  creator_user_id: string | null;
  visibility: string;
  review_status: string;
  required_entitlement: string | null;
  /** 拆书产物才有 'deconstructed'；旧查询点不取这列时视为 undefined（不参与复用闸门）。 */
  origin?: string | null;
  /** 解锁卡与档位定位用（graph_id 优先于 slug 定位目录书）。 */
  graph_id?: string | null;
  unlock_price_yuan?: string;
}
const denied = (c: Context): Response => c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "资源不存在或无权访问。" } }, 404);
export function canViewAsset(asset: Pick<AssetAccess, "creator_user_id" | "visibility" | "review_status">, userId: string | null): boolean {
  return Boolean(userId && asset.creator_user_id === userId)
    || asset.visibility === "public";
}

/*
 * 门禁身份解析：带了 token 但校验失败 = 会话过期，必须回 401 让前端切登录墙。
 * 静默当匿名会把「登录过期」谎报成「资源不存在或无权访问」，前端自动续期链也
 * 因此永远收不到 401——2026-10-01 知识图谱 404 假故障的根因。
 * 真匿名（没带 token）走原路：公开资源照常可看。
 */
async function gateIdentity(c: Context): Promise<{ userId: string | null } | Response> {
  const identity = await identityOf(c);
  if (!identity.loggedIn && bearerToken(c)) {
    return c.json({ error: { code: "LOGIN_REQUIRED", message: "登录凭据已失效，请重新登录。" } }, 401);
  }
  return { userId: identity.userId };
}

export async function assetAccessGate(c: Context, type: string, id: string, use = false, metadata = false): Promise<Response | null> {
  const identity = await gateIdentity(c);
  if (identity instanceof Response) return identity;
  const { userId } = identity;
  const numeric = /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
  const matches = await queryStrict<AssetAccess>(
    `SELECT id::text, slug, creator_user_id, visibility, review_status, required_entitlement, origin, graph_id, unlock_price_yuan::text
     FROM asset WHERE type=$1 AND ${
       numeric
         ? type === "skill" ? "id=$2" : "(id=$2 OR slug=$3 OR graph_id=$3)"
         : "(slug=$2 OR graph_id=$2)"
     }`,
    numeric && type !== "skill" ? [type, id, id] : [type, id],
  );
  if (type === "skill" && matches.some(asset => asset.slug.startsWith("novel-source-"))) {
    if (matches.length !== 1) return denied(c);
    const [source] = await readNovelSourceSelections([matches[0]!.slug]);
    return source ? graphAccessGate(c, source.graphId, use) : denied(c);
  }
  if (use && type !== "book" && !userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
  const exact = matches.filter(asset => asset.id === id || asset.graph_id === id);
  const legacy = matches.filter(asset => asset.graph_id == null && asset.slug === id);
  const rows = type === "book" ? (exact.length ? exact : legacy.length === 1 ? legacy : []) : matches;
  if (type === "book") {
    if (rows.length !== 1) return denied(c);
    const state = await bookAccessState(rows[0]!, userId, metadata);
    return state === "allowed" ? null : state === "denied" || !state ? denied(c) : unlockDenial(c, state);
  }
  const asset = rows.find(a => a.creator_user_id === userId && userId)
    ?? rows.find(a => canViewAsset(a, userId) && a.review_status === "approved");
  if (!asset) return denied(c);
  if (use && asset.required_entitlement && asset.creator_user_id !== userId) {
    if (!Object.hasOwn(ENTITLEMENTS, asset.required_entitlement)) return denied(c);
    return requireEntitlement(c, asset.required_entitlement as Entitlement);
  }
  return null;
}

/** Background reference reads use the same visibility and entitlement gates as the picker. */
export async function assertAssetAccessForUser(type: "agent" | "genre", id: string, userId: string): Promise<void> {
  const numeric = /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
  const matches = await queryStrict<AssetAccess>(
    `SELECT id::text, slug, creator_user_id, visibility, review_status, required_entitlement FROM asset WHERE type=$1 AND ${numeric ? "id=$2" : "slug=$2"}`,
    [type, id]);
  const asset = matches.find(asset => asset.creator_user_id === userId)
    ?? matches.find(asset => canViewAsset(asset, userId) && asset.review_status === "approved");
  if (!userId || !asset) throw new GeneralAgentError("RESOURCE_NOT_FOUND", "模板或流派不存在或无权访问。", 404);
  if (asset.creator_user_id !== userId && asset.required_entitlement
    && (!Object.hasOwn(ENTITLEMENTS, asset.required_entitlement) || !await canUseEntitlement(userId, asset.required_entitlement))) {
    throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "当前账号没有使用该模板或流派的权益。", 403);
  }
}

/** Public metadata is visible; contents require ownership, zero price or a purchase. */
async function bookAccessState(asset: AssetAccess, userId: string | null, metadata = false): Promise<"allowed" | "denied" | Awaited<ReturnType<typeof unlockInfoFor>>> {
  if (userId && asset.creator_user_id === userId) return "allowed";
  if (asset.visibility !== "public") return "denied";
  if (metadata || Number(asset.unlock_price_yuan ?? 0) === 0) return "allowed";
  if (userId && await hasReuseGrant(userId, Number(asset.id))) return "allowed";
  const info = await unlockInfoFor(asset.id);
  return info?.eligible ? info : "denied";
}

async function graphAccessState(graphId: string, userId: string | null, metadata = false, ownershipOnly = false): Promise<"allowed" | "denied" | Awaited<ReturnType<typeof unlockInfoFor>>> {
  if (graphId.startsWith(CLOUD_MOTHER_LOCAL_PREFIX)) {
    return !ownershipOnly && userId && await readInstalledCloudMother(userId,graphId) ? "allowed" : "denied";
  }
  const screenplay=/^screenplay:([1-9]\d*)$/u.exec(graphId);
  if(screenplay) {
    if(!userId) return "denied";
    const rows=await queryStrict<{id:string}>("SELECT id FROM screenplay_project WHERE id=$1 AND owner_user_id=$2",[screenplay[1],userId]);
    return rows.length ? "allowed" : "denied";
  }
  const [books, catalogs] = await Promise.all([
    queryStrict<{ slug: string; graph_id: string; owner_user_id: string | null }>(
      "SELECT slug,coalesce(nullif(config->>'tianyanGraphId',''),slug) AS graph_id,owner_user_id FROM book WHERE slug=$1 OR config->>'tianyanGraphId'=$1", [graphId]),
    queryStrict<{ slug: string; graph_id: string | null; asset_id: string | null }>(
      `SELECT slug, graph_id, asset_id::text FROM book_catalog
       WHERE slug=$1 OR graph_id=$1 ORDER BY (graph_id=$1) DESC LIMIT 1`, [graphId]),
  ]);
  if (books.length > 1) return "denied";
  const book = books[0];
  const catalog = book ? undefined : catalogs[0];
  const targetGraphId = book?.graph_id ?? catalog?.graph_id ?? graphId;
  const targetSlug = book?.slug ?? catalog?.slug ?? graphId;
  const matches = await queryStrict<AssetAccess>(
    `SELECT id::text, slug, creator_user_id, visibility, review_status, required_entitlement, origin, graph_id, unlock_price_yuan::text
     FROM asset WHERE type='book' AND (graph_id=$1 OR (slug=$2 AND graph_id IS NULL))`,
    [targetGraphId, targetSlug],
  );
  const exact = matches.filter((asset) => asset.graph_id === targetGraphId);
  const legacy = matches.filter((asset) => asset.graph_id == null && asset.slug === targetSlug);
  // 同 slug 的旧资产若不唯一，无法证明这张图属于哪一行，必须拒绝借权。
  const assets = (exact.length ? exact : legacy.length === 1 ? legacy : [])
    .filter((asset) => (!catalog?.asset_id || asset.id === catalog.asset_id)
      && (!book?.owner_user_id || asset.creator_user_id === book.owner_user_id));
  // 发起人和共创成员（含围观者）都能读这本书的图谱。
  if (book && userId && (book.owner_user_id === userId || (!ownershipOnly && await canSpectateBook(book.slug, userId).catch(() => false)))) return "allowed";
  if (ownershipOnly) return userId && assets.length === 1 && assets[0]!.creator_user_id === userId ? "allowed" : "denied";
  return assets.length === 1 ? bookAccessState(assets[0]!, userId, metadata) : "denied";
}

/** 整本作品或自拆资产的属主豁免，复用图谱解析；公开、购买和共创读取权不代表整团所有权。 */
export async function ownsBookGraphForUser(graphId: string, userId: string | null): Promise<boolean> {
  return Boolean(userId) && await graphAccessState(graphId, userId, false, true) === "allowed";
}

export async function graphAccessGate(c: Context, graphId: string, use = false, metadata = false): Promise<Response | null> {
  const identity = await gateIdentity(c);
  if (identity instanceof Response) return identity;
  try {
    const state = await graphAccessState(graphId, identity.userId, metadata);
    if (state === "allowed") return null;
    return state === "denied" || state === null ? denied(c) : unlockDenial(c, state);
  } catch (error) {
    if (error instanceof ApiError) return c.json({ error: { code: error.code, message: error.message } }, error.status as ContentfulStatusCode);
    throw error;
  }
}

/** 聊天/后台工具的内容读取门禁，使用已验证的当前请求身份。 */
export async function assertGraphAccessInContext(graphId: string, use = false): Promise<void> {
  const identity = currentIdentity();
  await assertGraphAccessForUser(graphId, identity.loggedIn ? identity.userId : null, use);
}

/** Same graph/reuse/unlock policy for authenticated background tools. */
export async function assertGraphAccessForUser(graphId: string, userId: string | null, _use = false): Promise<void> {
  const state = await graphAccessState(graphId, userId);
  if (state === "allowed") return;
  const denied = state === "denied" || state === null;
  throw Object.assign(new GeneralAgentError(denied ? "RESOURCE_NOT_FOUND" : "UNLOCK_REQUIRED",
    denied ? "资源不存在或无权访问。" : "请先购买这份公开模板。", denied ? 404 : 403), { status: denied ? 404 : 403 });
}

/** 书名/资产 ID/目录 slug 到真实图谱的一次解析；内容读取仍由原门禁授权。 */
export async function resolveBookGraphReference(reference: string, userId: string | null, preferredGraphIds: readonly string[] = []): Promise<string> {
  const ref = reference.trim().replace(/^《|》$/gu, "");
  if (!ref) throw new ApiError(400, "INVALID_BOOK_REFERENCE", "请输入书名或真实 ID。");
  if (["母本", "原著", "原作", "mother", "source"].includes(ref.toLowerCase())) {
    const ids = [...new Set(preferredGraphIds)];
    if (ids.length === 1) return ids[0]!;
    throw new ApiError(409, "BOOK_REFERENCE_AMBIGUOUS", "请指定母本的真实 ID：" + ids.join("、"));
  }
  const catalogs = await queryStrict<{ slug: string; graph_id: string | null }>(
    "SELECT slug,graph_id FROM book_catalog WHERE slug=$1 OR graph_id=$1", [ref]);
  const exact = await queryStrict<{ slug: string; graph_id: string | null }>(
    "SELECT slug,graph_id FROM asset WHERE type='book' AND (id::text=$1 OR slug=$1 OR graph_id=$1)", [ref]);
  const exactIds = [...new Set([...catalogs, ...exact].map(row => row.graph_id ?? row.slug))];
  if (exactIds.length === 1) return exactIds[0]!;
  const scope = await bookGraphScope(userId);
  const matches = await queryStrict<{ slug: string; graph_id: string | null }>(
    "SELECT slug,graph_id FROM asset WHERE type='book' AND strpos(lower(title),lower($1))>0 AND COALESCE(graph_id,slug)=ANY($2::text[])",
    [ref, scope.readableGraphs]);
  const ids = exactIds.length ? exactIds : [...new Set(matches.map(row => row.graph_id ?? row.slug))];
  const bound = ids.filter(id => preferredGraphIds.includes(id));
  const candidates = bound.length ? bound : ids;
  if (candidates.length > 1) throw new ApiError(409, "BOOK_REFERENCE_AMBIGUOUS", "书名对应多个版本，请指定真实 ID：" + candidates.join("、"));
  return candidates[0] ?? ref;
}

export async function agentAccessGate(c: Context, uid: string): Promise<Response | null> {
  const identity = await gateIdentity(c);
  if (identity instanceof Response) return identity;
  const { userId } = identity;
  const rows = await queryStrict<{ owner_user_id: string | null; origin: string }>("SELECT owner_user_id, origin FROM agent WHERE uid=$1", [uid]);
  const agent = rows[0];
  if (!agent) return denied(c);
  if (agent.origin.startsWith("book:")) return graphAccessGate(c, agent.origin.slice(5), true);
  if (agent.owner_user_id) return userId === agent.owner_user_id ? null : denied(c);
  return assetAccessGate(c, "agent", uid, true);
}

/** The same roster/graph/asset ownership rule for a durable background run. */
export async function assertAgentAccessForUser(uid: string, userId: string): Promise<void> {
  const [agent] = await queryStrict<{ owner_user_id: string | null; origin: string }>(
    "SELECT owner_user_id, origin FROM agent WHERE uid=$1", [uid]);
  if (agent) {
    if (agent.origin.startsWith("book:")) return assertGraphAccessForUser(agent.origin.slice(5), userId, true);
    if (agent.owner_user_id === userId) return;
    if (agent.owner_user_id) throw new GeneralAgentError("RESOURCE_NOT_FOUND", `角色 ${uid} 归属其他用户，当前账号无权访问。`, 404);
    return assertAssetAccessForUser("agent", uid, userId);
  }
  if (uid.startsWith("cloud:") && cloudAgentReader) {
    const result = await cloudAgentReader.accountResource(userId, `/tianyan/agents/${encodeURIComponent(cloudResourceId(uid))}`);
    if ((result.agent as { uid?: string } | undefined)?.uid === uid) return;
    throw new GeneralAgentError("RESOURCE_NOT_FOUND", `云端角色 ${uid} 不存在或无权访问。`, 404);
  }
  throw new GeneralAgentError("RESOURCE_NOT_FOUND", `角色 ${uid} 在本地角色库中不存在，无法访问或引用。`, 404);
}

export async function visibleTemplateIds(type: string, userId: string | null): Promise<Set<string>> {
  const rows = await queryStrict<{ slug: string }>(
    `SELECT slug FROM asset WHERE type=$1 AND
       ((visibility='public' AND (type='book' OR review_status='approved')) OR ($2::text IS NOT NULL AND creator_user_id=$2))`, [type, userId],
  );
  return new Set(rows.map((r) => r.slug));
}

/** Scope bulk graph reads before Neo4j retrieval, using the same asset price/grant rules. */
export async function bookGraphScope(userId: string | null): Promise<{ visibleGraphs: string[]; readableGraphs: string[] }> {
  const assets = await queryStrict<{ graph_id: string; readable: boolean }>(`SELECT COALESCE(graph_id,slug) AS graph_id,
    (creator_user_id=$1 OR (visibility='public' AND (unlock_price_yuan=0
      OR EXISTS (SELECT 1 FROM decon_reuse_grant g WHERE g.asset_id=asset.id AND g.user_id=$1)))) AS readable
    FROM asset WHERE type='book' AND (visibility='public' OR creator_user_id=$1)`, [userId]);
  const owned = userId ? await queryStrict<{ slug: string }>(
    "SELECT slug FROM book WHERE owner_user_id=$1 OR slug IN (SELECT book_id FROM book_member WHERE user_id=$1)", [userId]) : [];
  const ownGraphs = owned.map(book => book.slug);
  return { visibleGraphs: [...new Set([...assets.map(a => a.graph_id), ...ownGraphs])],
    readableGraphs: [...new Set([...assets.filter(a => a.readable).map(a => a.graph_id), ...ownGraphs])] };
}

/** Agent gallery HTTP and durable tools share the original edit rule, distinct from read/reuse access. */
export async function canEditAgentForUser(uid:string,userId:string,verifiedAdmin?:boolean):Promise<boolean> {
  const admin=verifiedAdmin??(await readUser(userId))?.role==="admin";
  if(admin)return true;
  const [agent]=await queryStrict<{owner_user_id:string|null;origin:string}>("SELECT owner_user_id, origin FROM agent WHERE uid=$1",[uid]);
  if(agent?.owner_user_id)return agent.owner_user_id===userId;
  return agent?.origin.startsWith("book:")?canWriteBook(agent.origin.slice(5),userId).catch(()=>false):false;
}

export async function canEditResource(c: Context, kind: string, id: string): Promise<boolean> {
  const { userId, user } = await identityOf(c);
  if (!userId) return false;
  if (user?.role === "admin") return true;
  if (kind === "book") {
    // 发起人与共创者共同拥有这本书。
    return canWriteBook(id, userId).catch(() => false);
  }
  if (kind === "agent") {
    return canEditAgentForUser(id,userId,false);
  }
  const rows = await queryStrict<{ creator_user_id: string | null }>("SELECT creator_user_id FROM asset WHERE id::text=$1", [id]);
  return rows[0]?.creator_user_id === userId;
}
