import { resolveCurrentUserLLM } from "./user-llm.js";
import { listPublicBookTemplates } from "./public-uploaded-templates.js";
import { templateCloudOrigin } from "./cloud-templates.js";
import { assetAccessGate, graphAccessGate, bookGraphScope } from "./resource-access.js";
import { isAdminRequest } from "./auth-context.js";
/**
 * 天王模板线上图谱库 API（阶段 1）。
 *
 * 需求（docs/requirements/tianwang-template-sync.md）：
 * - 浏览（公开）：列表 / 详情 / 图谱查看，所有用户可用（引流卖点）；
 * - 使用（会员）：解锁后按需下发图谱子集，注入本地创作管线（写书/二创/拆书）；
 * - 上传（得积分）：用户把本地资产上传到线上库，获得积分（阶段 1 为骨架，阶段 3 接打包器）。
 *
 * 同一套代码：本地部署=查本地图谱（可能为空，正常）；线上部署（skoob.ai-ni.com）=查线上图谱。
 * 客户端前端通过 SKOOB_TIANWANG_ORIGIN 指向线上库；本路由在任意部署下都可直接服务。
 */
import { Hono } from "hono";
import { sourceRagCollections } from "@skoob/core";
import { TIANWANG_CATALOG } from "../data/tianwang-catalog.js";
import { registerAsset, listAssets, recordUsage, creatorUsageStats, isAssetRegistryEnabled } from "@skoob/core/db";
import { submitContribution, snapshotVersion, query as dbQuery } from "@skoob/core/db";
import { listReuseGrantsByUser } from "@skoob/core/db";
import type { TianyanEngine } from "@skoob/tianyan";
import { createKbService, type KbService } from "./kb-service.js";
import type { Context } from "hono";
import { identityOf } from "./auth-context.js";
import { platformSampleGate } from "./asset-gate.js";
import { createTemplateResourceRoutes } from "./template-resource-routes.js";

export type TemplateAssetType = "book" | "genre" | "agent" | "setting";

export interface TemplateAssetSummary {
  readonly id: string;
  readonly type: TemplateAssetType;
  readonly name: string;
  readonly author?: string;
  readonly year?: string;
  readonly tags: ReadonlyArray<string>;
  readonly summary: string;
  /** 数据来源：内置 catalog 兜底（浏览用）或图谱真实资产。 */
  readonly source: "builtin" | "graph";
  /** 是否具备可下发的图谱资产（使用接口返回的数据）。 */
  readonly canUse: boolean;
  /**
   * 资产归属：线上库列表即「官网给出的列表」（origin=platform）。
   * 本地是否已有由前端用本地信号判重（已装技能 / 本地流派文件 / source≠platform），
   * 本地已有的官网条目不再显示下载（规范见 TianwangPage 顶部注释）。
   */
  /**
   * 资产来自哪：`platform` = 官网库（别的用户上传的，本机可能还没有）；
   * `local` = 本机图谱已有。前端据此决定显示「使用」还是「下载后使用」。
   */
  readonly origin: "platform" | "local";
  readonly priceYuan?: number;
  readonly visibility?: string;
  readonly ownerId?: string | null;
  readonly unlocked?: boolean;
}

/**
 * 官网库地址；本机**就是**官网时返回 null。
 *
 * 两道防自环护栏，缺一不可：
 *   1. `SKOOB_ROLE=platform` —— 线上部署显式声明「我就是官网」，不向上游转发；
 *   2. 转发请求带 `X-Skoob-Relay: 1`，收到这个头的一方绝不再转发。
 * 只靠 1 的话，线上机器忘了配环境变量就会请求自己，套娃到超时。
 */
function platformOrigin(): string | null {
  return templateCloudOrigin();
}

/**
 * 拉官网库的公开资产。
 *
 * 这是「A 用户上传 → B 用户看得见」的那一跳。超时给得短（4s）：官网不可达时
 * 用户应该立刻看到自己本地的资产，而不是对着转圈等。
 */
async function fetchPlatformAssets(
  type: string,
  isRelayed: boolean,
): Promise<ReadonlyArray<TemplateAssetSummary> | null> {
  if (isRelayed) return null;      // 我是被转发来的，绝不再往上游转
  const origin = platformOrigin();
  if (!origin) return null;        // 本机即官网 / 纯本地模式——不是「连不上」
  try {
    const url = `${origin}/api/v1/tianwang-library/templates${type ? `?type=${encodeURIComponent(type)}` : ""}`;
    const res = await fetch(url, {
      headers: { "X-Skoob-Relay": "1" },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { assets?: ReadonlyArray<TemplateAssetSummary> };
    return Array.isArray(json.assets) ? json.assets : null;
  } catch {
    // 离线 / 官网维护 / 超时 —— 一律降级到本地，不打断用户。
    return null;
  }
}

export interface TianwangLibraryRouteOptions {
  readonly getEngine: () => Promise<TianyanEngine>;
  readonly projectRoot: string;
  /** 可注入的会员校验（默认 refreshMembershipFromSub2api，测试用）。 */
  readonly membershipCheck?: () => Promise<{ readonly isMember: boolean; readonly plan: string | null; readonly expiresAt: string | null }>;
  /** 全库语义检索（RAG）——server 装配的 tianwangRetrieval；缺省时 rag 模式返回空。 */
  readonly retrieval?: {
    searchGlobal(query: string, limit?: number, bookIds?: ReadonlyArray<string>): Promise<ReadonlyArray<{
      readonly id: string;
      readonly score: number;
      readonly title: string;
      readonly text: string;
      readonly summary: string;
      readonly kind: string;
      readonly assetType?: string;
      readonly graphName: string | null;
      readonly graphNodeId: string | null;
      readonly graphNodeLabels: ReadonlyArray<string>;
    }>>;
    /** 按集合（= 按书）检索。知识库问答用它取原文佐证，避免串到别的书。 */
    searchCollection?(
      collectionKey: string,
      query: string,
      limit?: number,
    ): Promise<ReadonlyArray<{
      readonly id: string; readonly score: number;
      readonly title?: string; readonly text?: string;
    }>>;
  };
}

export function createTianwangLibraryRoutes(options: TianwangLibraryRouteOptions): Hono {
  const app = new Hono();
  const { getEngine, projectRoot } = options;
  const engineOf = (): Promise<TianyanEngine> => getEngine();
  const kbServiceOf = async (): Promise<KbService> => createKbService({
    projectRoot,
    getNeo4j: async () => (await engineOf()).neo4j,
    ...(options.retrieval?.searchCollection
      ? { searchCollection: options.retrieval.searchCollection.bind(options.retrieval) }
      : {}),
  });

  const registeredBooks = async (userId: string | null) => dbQuery<{
    id: string; creator_user_id: string | null; visibility: string; unlock_price_yuan: string;
    slug: string; title: string; author: string | null; summary: string; tags: string[];
    deconstruction_status: string | null;
  }>(`SELECT a.id::text,a.creator_user_id,a.visibility,a.unlock_price_yuan::text,a.slug,a.title,a.author,a.summary,a.tags,bc.deconstruction_status
      FROM asset a LEFT JOIN book_catalog bc ON bc.slug=a.slug
      WHERE a.type='book' AND (a.visibility='public'
        OR ($1::text IS NOT NULL AND a.creator_user_id=$1))`, [userId]);

  const novelSkills = async (): Promise<ReadonlyArray<{ id: string; name: string; description: string; source: string }>> => {
    try {
      const engine = await engineOf();
      const skills = await engine.graphBuilder.listSkillCards();
      return skills.map((s) => ({ id: s.id, name: s.name, description: s.description, source: s.source }));
    } catch {
      return [];
    }
  };

  // ── 浏览：列表（公开）─────────────────────────────────────────
  app.get("/api/v1/tianwang-library/templates", async (c) => {
    const type = (c.req.query("type") ?? "") as TemplateAssetType | "";
    const isRelayed = c.req.header("X-Skoob-Relay") === "1";
    const { userId } = await identityOf(c);
    const engine = await engineOf();
    const assets: TemplateAssetSummary[] = [];
    // 先发官网请求，本地扫描期间并行等待——两边都要，不是二选一。
    const platformPromise = userId ? fetchPlatformAssets(type, isRelayed) : Promise.resolve(null);

    const want = (t: TemplateAssetType): boolean => type === "" || type === t;

    if (want("book")) {
      const presets = new Map(TIANWANG_CATALOG.authors.flatMap(author =>
        author.books.map(book => [book.slug, book] as const)));
      const grants = userId ? new Set((await listReuseGrantsByUser(userId, 1000)).map(g => String(g.asset_id))) : new Set<string>();
      for (const row of await listPublicBookTemplates()) {
        const preset = presets.get(row.slug);
        const ready = row.deconstruction_status === "ready";
        assets.push({ id: `book:${row.slug}`, type: "book", name: row.title,
          author: row.author ?? undefined, year: preset?.year,
          tags: [...(row.tags ?? []), ready ? "已拆解" : "待拆书"],
          summary: row.summary || preset?.shortDescription || "", source: ready ? "graph" : "builtin",
          canUse: ready, origin: "local", priceYuan: Number(row.unlock_price_yuan),
          visibility: row.visibility, ownerId: row.creator_user_id,
          unlocked: row.creator_user_id === userId && Boolean(userId) || Number(row.unlock_price_yuan) === 0 || grants.has(row.id) });
      }
    }

    if (want("genre")) {
      try {
        const genres = await engine.graphBuilder.listGenres();
        for (const g of genres) {
          assets.push({
            id: `genre:${g.id}`,
            type: "genre",
            name: g.zhName || g.id,
            tags: [],
            summary: `流派设定 ${g.id}`,
            source: "graph",
            canUse: true,
            origin: "local",
          });
        }
      } catch {
        // 图谱未就绪：流派资产为空（正常，线上库未积累）
      }
    }

    if (want("agent")) {
      try {
        const agents = await engine.graphBuilder.loadAgentTemplate({});
        for (const a of agents) {
          assets.push({
            id: `agent:${a.name}`,
            type: "agent",
            name: a.zhName || a.name,
            tags: [],
            summary: `智能体模板 ${a.zhName || a.name}`,
            source: "graph",
            canUse: true,
            origin: "local",
          });
        }
      } catch {
        // 图谱未就绪：智能体资产为空
      }
    }

    // 官网设定列表：图谱 Settings 中 source=platform 的官方预置条目
    // （其余 source=genre/builtin/manual/deconstruction 属用户/内置本地资产，不入官网列表）。
    if (want("setting")) {
      try {
        const settings = await engine.graphBuilder.loadSettings({});
        for (const s of settings) {
          if (s.source !== "platform") continue;
          assets.push({
            id: `setting:${s.domain}:${s.name}`,
            type: "setting",
            name: s.name,
            tags: [s.domain],
            summary: `平台设定 ${s.name}`,
            source: "graph",
            canUse: true,
            origin: "local",
          });
        }
      } catch {
        // 图谱未就绪：官网设定为空
      }
    }

    /**
     * 合并官网资产。
     *
     * 本地优先：同一个 id 两边都有时保留本地那条——本地的是**已经能直接用**的，
     * 官网那条还得先下载。前端不必再判重（此前是靠前端猜「本地是否已有」）。
     */
    const visible = await dbQuery<{ type: string; slug: string }>(
      "SELECT type, slug FROM asset WHERE (visibility='public' AND (type='book' OR review_status='approved')) OR ($1::text IS NOT NULL AND creator_user_id=$1)", [userId],
    );
    const ids = new Set(visible.map((row) => `${row.type}:${row.slug}`));
    const allowed = assets.filter(asset => asset.type === "book" || ids.has(asset.id));
    const remote = await platformPromise;
    if (remote) {
      const have = new Set(allowed.map((a) => a.id));
      for (const r of remote) {
        if (have.has(r.id)) continue;
        allowed.push({ ...r, id: r.type === "book" ? `book:cloud:${r.id.slice(5)}` : r.id, origin: "platform" });
      }
    }
    /**
     * 三态，别混：
     *   null   本机即官网 / 纯本地模式 —— 「官网」这个概念不适用，前端不提示
     *   true   拿到了官网列表
     *   false  配了官网但连不上 —— 前端提示「当前只显示本地资产」
     * 早先把前两种都算 false，官网自己会显示「连不上」，是错的。
     */
    const platformReachable = (isRelayed || platformOrigin() === null) ? null : remote !== null;
    return c.json({ assets: allowed, platformReachable, ...(!userId && platformOrigin() ? { cloudStatus: "login_required" } : {}) });
  });

  // ── 浏览：详情（公开）─────────────────────────────────────────
  app.get("/api/v1/tianwang-library/templates/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    const [type, ...parts] = id.split(":");
    const access = type === "book" ? await graphAccessGate(c, parts.join(":"), false, true) : await assetAccessGate(c, type, parts.join(":"));
    if (access) return access;
    const engine = await engineOf();

    if (id.startsWith("book:")) {
      const slug = id.slice("book:".length);
      const registered = (await registeredBooks((await identityOf(c)).userId)).find(b => b.slug === slug);
      const builtinBook = TIANWANG_CATALOG.authors.flatMap((a) => a.books.map((b) => ({ ...b, authorName: a.name })))
        .find((b) => b.slug === slug || b.title === slug);
      const catalogBook = registered ? { ...builtinBook, title: registered.title, authorName: registered.author ?? builtinBook?.authorName,
        tags: registered.tags, shortDescription: registered.summary || builtinBook?.shortDescription } : builtinBook;
      const skills = await novelSkills();
      const matched = skills.find((s) => s.id.includes(slug)) ?? skills.find((s) => s.id === slug);
      if (!catalogBook && !matched) return c.json({ error: "Not found" }, 404);
      const [asset] = await dbQuery<{ id: string; creator_user_id: string | null; unlock_price_yuan: string }>(
        "SELECT id::text,creator_user_id,unlock_price_yuan::text FROM asset WHERE type='book' AND (slug=$1 OR graph_id=$1)", [slug]);
      return c.json({
        assetId: asset?.id, priceYuan: Number(asset?.unlock_price_yuan ?? 0), creatorUserId: asset?.creator_user_id,
        id: `book:${slug}`,
        type: "book",
        name: catalogBook?.title ?? matched?.name ?? slug,
        author: catalogBook?.authorName,
        year: catalogBook?.year,
        tags: catalogBook?.tags ?? [],
        summary: catalogBook?.shortDescription ?? matched?.description ?? "",
        graphAsset: matched
          ? { skillId: matched.id, name: matched.name, description: matched.description, canUse: true }
          : null,
      });
    }

    if (id.startsWith("genre:")) {
      const gid = id.slice("genre:".length);
      try {
        const genre = await engine.graphBuilder.loadGenreById(gid);
        if (!genre) return c.json({ error: "Not found" }, 404);
        return c.json({ id: `genre:${gid}`, type: "genre", name: genre.zhName || gid, summary: genre.content.slice(0, 500), graphAsset: { canUse: true } });
      } catch {
        return c.json({ error: "Not found" }, 404);
      }
    }

    if (id.startsWith("agent:")) {
      const name = id.slice("agent:".length);
      try {
        const agents = await engine.graphBuilder.loadAgentTemplate({ keyword: name });
        const agent = agents.find((a) => a.name === name);
        if (!agent) return c.json({ error: "Not found" }, 404);
        return c.json({ id: `agent:${name}`, type: "agent", name: agent.name, summary: agent.content.slice(0, 500), graphAsset: { canUse: true } });
      } catch {
        return c.json({ error: "Not found" }, 404);
      }
    }

    return c.json({ error: "Not found" }, 404);
  });

  // ── 订阅(2026-08-22 模板订阅生态) ─────────────────────────────
  // 初始阶段 price=0,会员即可订阅;后续开启付费分成(创作者50%+平台50%)。
  app.post("/api/v1/tianwang-library/templates/:id/subscribe", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!id) return c.json({ error: "INVALID_ID" }, 400);
    try {
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: "LOGIN_REQUIRED" }, 401);
      const [type, ...parts] = id.split(":");
      const access = type === "book" ? await graphAccessGate(c, parts.join(":"), true) : await assetAccessGate(c, type, parts.join(":"), true);
      if (access) return access;
      const engine = await engineOf();
      // 找到模板节点(任意 Label)
      const node = await engine.neo4j.executeRead<{ elementId: string; labels: string[]; name: string; creator_id: string; price: number }>(
        `MATCH (t) WHERE elementId(t) = $elemId OR
          (t:Genre AND t.name = $name) OR
          (t:AgentTemplate AND t.id = $name) OR
          (t:Setting AND t.name = $name)
         RETURN elementId(t) AS elementId, labels(t) AS labels,
                coalesce(t.name, t.id) AS name,
                t.creator_id AS creator_id, coalesce(t.price, 0) AS price LIMIT 1`,
        { elemId: id, name: id.replace(/^\w+:/, "") },
      );
      if (node.length === 0) return c.json({ error: "NOT_FOUND", message: "模板不存在" }, 404);
      const tpl = node[0];
      // 建订阅边(幂等 MERGE)
      const readerId = `user:${(await identityOf(c)).userId}`;
      await engine.neo4j.executeWrite(
        `MATCH (t) WHERE elementId(t) = $elemId
         MERGE (u:Subscriber {id: $readerId})
         MERGE (u)-[s:SUBSCRIBED]->(t)
         ON CREATE SET s.at = datetime(), s.price = $price
         WITH t
         SET t.subscription_count = coalesce(t.subscription_count, 0) + (CASE WHEN exists((:Subscriber)-[:SUBSCRIBED]->(t)) THEN 0 ELSE 1 END)`,
        { elemId: tpl.elementId, readerId, price: tpl.price },
      );
      return c.json({
        ok: true,
        template: { name: tpl.name, creator: tpl.creator_id ?? "platform", price: tpl.price },
        message: tpl.price === 0 ? "订阅成功（会员免费）" : `订阅成功，支付 ${tpl.price} 余额`,
      });
    } catch (error) {
      return c.json({ error: "SUBSCRIBE_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── 创作者排行榜 ─────────────────────────────────────────────
  /**
   * 我的资产 —— 创作者视角：上传了什么、被用了多少次。
   *
   * 这是「上传能得到什么」的可见化：没有这个页面，用户上传完就石沉大海，
   * 不会有第二次。收益 P2 才结算，先把使用次数亮出来。
   */
  app.get("/api/v1/tianwang-library/my-assets", async (c) => {
    if (!isAssetRegistryEnabled()) {
      // 未配数据库是正常状态（本地开发），前端据此隐藏入口而不是报错。
      return c.json({ enabled: false, assets: [], stats: { assets: 0, usages: 0 } });
    }
    // 「我的」资产只认请求身份——query 里的 userId 是枚举别人私有资产的口子。
    const userId = (await identityOf(c)).userId;
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const [assets, stats] = await Promise.all([
      listAssets({ creatorUserId: userId, limit: 200 }),
      creatorUsageStats(userId),
    ]);
    return c.json({ enabled: true, assets, stats });
  });

  /** 公共资产元信息；书籍公开即可展示，其他模板沿用原审批规则。 */
  app.get("/api/v1/tianwang-library/assets", async (c) => {
    if (!isAssetRegistryEnabled()) return c.json({ enabled: false, assets: [] });
    /*
     * 白名单要跟着 AssetType 走。漏了 'team' 的后果不是报错而是**静默失真**：
     * `?type=team` 被忽略，退化成「列全部」，前端拿到一堆流派当成专家团。
     */
    const type = c.req.query("type")?.trim();
    const KNOWN_TYPES = ["book", "genre", "agent", "setting", "team"] as const;
    const picked = KNOWN_TYPES.find((t) => t === type);
    const assets = await listAssets({
      ...(picked ? { type: picked } : {}),
      limit: Number(c.req.query("limit")) || 50,
    });
    return c.json({ enabled: true, assets: assets.map(asset => {
      if (asset.type !== "book") return asset;
      const { blobKey: _source, ...metadata } = asset;
      return metadata;
    }) });
  });

  /**
   * 提交勘误 —— 唯一性资产的协作通道。
   *
   * 《无限恐怖》已被 A 拆了，B 发现角色档案有错怎么办？不是重传（会分裂图谱），
   * 是提勘误。否则热门书的质量会**锁死在第一个上传者的水平上**，后来者只能干看。
   */
  app.post("/api/v1/tianwang-library/assets/:id/contributions", async (c) => {
    if (!isAssetRegistryEnabled()) {
      return c.json({ error: "REGISTRY_DISABLED", message: "资产库未启用。" }, 503);
    }
    const body = await c.req.json().catch(() => ({})) as {
      kind?: "correction" | "addition" | "translation";
      payload?: unknown;
      // contributor 已从这里移除：身份只认请求头，见下面那段。
    };
    const kind = body.kind ?? "correction";
    if (!["correction", "addition", "translation"].includes(kind)) {
      return c.json({ error: "INVALID_KIND", message: "kind 必须是 correction / addition / translation" }, 400);
    }
    if (!body.payload) {
      return c.json({ error: "EMPTY_PAYLOAD", message: "缺少勘误内容。" }, 400);
    }
    /*
     * 贡献者以**请求身份**为准，不认请求体里写的名字。
     *
     * 原来是 `body.contributor || 身份`——谁都能把勘误记到别人名下。而贡献是
     * 要记分成的（见 submitContribution 的注释），这就不只是署名错了。
     * 请求体里的 contributor 一律忽略。
     */
    const contributor = (await identityOf(c)).userId;
    if (!contributor) {
      return c.json({ error: "LOGIN_REQUIRED", message: "请先登录再提交勘误。" }, 401);
    }
    const id = await submitContribution({
      assetId: c.req.param("id"), contributor,
      kind: kind as "correction" | "addition" | "translation",
      payload: body.payload,
    });
    if (!id) return c.json({ error: "SUBMIT_FAILED", message: "提交失败。" }, 500);
    return c.json({
      ok: true, id,
      message: "已提交，作者或平台审核通过后并入，你会记一份贡献。",
    });
  });

  /** 列出某份资产的勘误（作者/运营审核用）。 */
  app.get("/api/v1/tianwang-library/assets/:id/contributions", async (c) => {
    if (!isAssetRegistryEnabled()) return c.json({ contributions: [] });
    const status = c.req.query("status") ?? "pending";
    const rows = await dbQuery<Record<string, unknown>>(
      `SELECT id, contributor, kind, payload, status, review_note, created_at
         FROM asset_contribution
        WHERE asset_id = $1 AND ($2 = 'all' OR status = $2)
        ORDER BY created_at DESC LIMIT 100`,
      [c.req.param("id"), status],
    );
    return c.json({ contributions: rows });
  });

  /**
   * 审核勘误。
   *
   * 接受时资产版本 +1 —— 引用方记的是 (asset_id, version)，
   * 已经用旧版写过书的人不受影响，可以主动升级。
   */
  app.post("/api/v1/tianwang-library/contributions/:id/review", async (c) => {
    if (!isAssetRegistryEnabled()) {
      return c.json({ error: "REGISTRY_DISABLED", message: "资产库未启用。" }, 503);
    }
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json().catch(() => ({})) as {
      action?: "accept" | "reject"; note?: string;
    };
    if (body.action !== "accept" && body.action !== "reject") {
      return c.json({ error: "INVALID_ACTION", message: "action 必须是 accept 或 reject" }, 400);
    }
    // 审核人只认请求身份：body 里自报 reviewer 等于可以替任何人签字。
    const reviewer = (await identityOf(c)).userId;
    if (!reviewer) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const rows = await dbQuery<{ asset_id: string; payload: unknown; contributor: string }>(
      `UPDATE asset_contribution
          SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING asset_id, payload, contributor`,
      [c.req.param("id"), body.action === "accept" ? "accepted" : "rejected", body.note ?? "", reviewer],
    );
    const row = rows[0];
    if (!row) return c.json({ error: "NOT_PENDING", message: "勘误不存在或已被审核过。" }, 404);

    if (body.action === "accept") {
      // 接受即产生新版本：旧版本保留，已有引用不被破坏。
      const bumped = await dbQuery<{ version: number }>(
        `UPDATE asset SET version = version + 1 WHERE id = $1 RETURNING version`,
        [row.asset_id],
      );
      const version = bumped[0]?.version ?? 1;
      await snapshotVersion({
        assetId: String(row.asset_id), version,
        content: row.payload,
        changelog: `采纳 ${row.contributor} 的勘误`,
        userId: reviewer,
      });
      return c.json({ ok: true, action: "accepted", version });
    }
    return c.json({ ok: true, action: "rejected" });
  });

  /** 记一次使用（引用资产创作时调）。失败不阻塞创作，所以永远返回 ok。 */
  app.post("/api/v1/tianwang-library/assets/:id/use", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { context?: string };
    // 用量记在**请求身份**头上：请求体里的 userId 一律忽略，否则谁都能刷别人的账。
    const { userId } = await identityOf(c);
    await recordUsage({
      assetId: c.req.param("id"),
      ...(userId ? { userId } : {}),
      ...(body.context === "deconstruct_ref" || body.context === "api_call"
        ? { context: body.context } : {}),
    }).catch(() => undefined);
    return c.json({ ok: true });
  });

  app.get("/api/v1/tianwang-library/creators", async (c) => {
    try {
      const engine = await engineOf();
      const rows = await engine.neo4j.executeRead<{
        creator_id: string; creator_name: string; template_count: number;
        total_subscriptions: number; total_revenue: number;
      }>(
        `MATCH (t)
         WHERE t.creator_id IS NOT NULL AND (t:Genre OR t:AgentTemplate OR t:Setting OR t:Skill)
         WITH t.creator_id AS creator_id, t.creator_name AS creator_name,
              count(t) AS template_count,
              sum(coalesce(t.subscription_count, 0)) AS total_subscriptions,
              sum(coalesce(t.price, 0) * coalesce(t.subscription_count, 0)) AS total_revenue
         RETURN creator_id, creator_name, template_count, total_subscriptions, total_revenue
         ORDER BY total_subscriptions DESC, template_count DESC LIMIT 20`,
      );
      return c.json({
        creators: rows.map((r) => ({
          id: r.creator_id,
          name: r.creator_name,
          templateCount: Number(r.template_count),
          subscriptions: Number(r.total_subscriptions),
          revenue: Number(r.total_revenue),
        })),
      });
    } catch {
      return c.json({ creators: [] });
    }
  });

  // ── 本地检查:该模板是否已下载到本地(前端使用前先查) ────────────
  app.get('/api/v1/tianwang-library/templates/:id/local-check', async (c) => {
    const id = c.req.param('id') ?? '';
    try {
      const norm = (v: string): string => v.replace(/[_\-\s]/g, '').toLowerCase();
      // 检查本地图谱/文件中是否有此资产
      if (id.startsWith('genre:')) {
        const gid = id.slice('genre:'.length);
        const engine = await engineOf();
        const genres = await engine.graphBuilder.listGenres();
        const found = genres.some((g) => norm(g.id) === norm(gid) || norm(g.zhName || '') === norm(gid));
        return c.json({ hasLocal: found });
      }
      if (id.startsWith('agent:')) {
        const name = id.slice('agent:'.length);
        const engine = await engineOf();
        const templates = await engine.graphBuilder.loadAgentTemplate({});
        const found = templates.some((t) => norm(t.name) === norm(name) || norm(t.zhName || '') === norm(name));
        return c.json({ hasLocal: found });
      }
      if (id.startsWith('setting:')) {
        const engine = await engineOf();
        const settings = await engine.graphBuilder.loadSettings({});
        const parts = id.slice('setting:'.length).split(':');
        const domain = parts[0] ?? '';
        const name = parts.slice(1).join(':');
        const found = settings.some((s) => s.domain === domain && (norm(s.name) === norm(name)));
        return c.json({ hasLocal: found });
      }
      // book: 检查本地 skill
      if (id.startsWith('book:')) {
        const slug = id.slice('book:'.length);
        const engine = await engineOf();
        const skills = await engine.graphBuilder.listSkills();
        const found = skills.some((s) => norm(s.id).includes(norm(slug)));
        return c.json({ hasLocal: found });
      }
      return c.json({ hasLocal: false });
    } catch {
      return c.json({ hasLocal: false });
    }
  });

  // ── 使用（会员）：按需下发图谱子集 ─────────────────────────────
  app.get("/api/v1/tianwang-library/templates/:id/use", async (c) => {
    const id = c.req.param("id") ?? "";
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录后使用。" }, 401);
    const m = { plan: null };
    const [type, ...parts] = id.split(":");
    const resourceId = parts.join(":");
    const gate = type === "book" ? await graphAccessGate(c, resourceId, true)
      : await assetAccessGate(c, type, resourceId, true);
    if (gate) return gate;

    const engine = await engineOf();
    if (id.startsWith("book:")) {
      const slug = id.slice("book:".length);
      const registered = (await registeredBooks((await identityOf(c)).userId)).find(b => b.slug === slug);
      const builtinBook = TIANWANG_CATALOG.authors.flatMap((a) => a.books.map((b) => ({ ...b, authorName: a.name })))
        .find((b) => b.slug === slug || b.title === slug);
      const catalogBook = registered ? { ...builtinBook, title: registered.title, authorName: registered.author ?? builtinBook?.authorName,
        tags: registered.tags, shortDescription: registered.summary || builtinBook?.shortDescription } : builtinBook;
      const skills = await novelSkills();
      const matched = skills.find((s) => s.id.includes(slug)) ?? skills.find((s) => s.id === slug);
      // 内置书卡存在即可解锁使用（线上库图谱资产未生成时 graphSubset=null，属正常）；
      // 只有 catalog 与图谱都没有才 404。
      if (!catalogBook && !matched) return c.json({ error: "Not found" }, 404);
      const skill = matched ? await engine.graphBuilder.loadSkill(matched.id) : null;
      return c.json({
        asset: { id, type: "book", name: catalogBook?.title ?? skill?.name ?? matched?.name ?? slug },
        graphSubset: skill ? {
          skillId: skill.id,
          name: skill.name,
          description: skill.description,
          body: skill.body,
          sessionKinds: skill.sessionKinds,
          promptPacks: skill.promptPacks,
        } : null,
        member: { plan: m.plan },
      });
    }

    if (id.startsWith("genre:")) {
      const gid = id.slice("genre:".length);
      const genre = await engine.graphBuilder.loadGenreById(gid);
      if (!genre) return c.json({ error: "Not found" }, 404);
      return c.json({
        asset: { id, type: "genre", name: genre.zhName || gid },
        graphSubset: { id: genre.id, zhName: genre.zhName, content: genre.content },
        member: { plan: m.plan },
      });
    }

    if (id.startsWith("agent:")) {
      const name = id.slice("agent:".length);
      const agents = await engine.graphBuilder.loadAgentTemplate({ keyword: name });
      const agent = agents.find((a) => a.name === name);
      if (!agent) return c.json({ error: "Not found" }, 404);
      return c.json({
        asset: { id, type: "agent", name: agent.name },
        graphSubset: agent,
        member: { plan: m.plan },
      });
    }

    // setting:{domain}:{name}——domain 为第一个冒号段，name 可含冒号（流派分节名）。
    if (id.startsWith("setting:")) {
      const rest = id.slice("setting:".length);
      const sep = rest.indexOf(":");
      if (sep <= 0) return c.json({ error: "Not found" }, 404);
      const domain = rest.slice(0, sep);
      const name = rest.slice(sep + 1);
      const settings = await engine.graphBuilder.loadSettings({ domain });
      const setting = settings.find((s) => s.name === name) ?? null;
      if (!setting) return c.json({ error: "Not found" }, 404);
      return c.json({
        asset: { id, type: "setting", name },
        graphSubset: { domain: setting.domain, name: setting.name, content: setting.content, form: setting.form, source: setting.source },
        member: { plan: m.plan },
      });
    }

    return c.json({ error: "Not found" }, 404);
  });

  // ── 拆书资产上传官网库(知识库持续进化) ─────────────────────────
  // 本地拆完的书 → 上传 novel-source 技能(含全部拆书资产)到官网图谱库;
  // 官网 templates 列表随即出现「已拆解」书卡,供其他用户会员下载使用。
  // 官网地址与模板目录同一个来源:templateCloudOrigin()(SKOOB_TIANWANG_ORIGIN,开发默认 https://skoob.cc,
  // 本机就是官网或配置 none/self 时为空);指回本机(如 http://127.0.0.1:4579)即可本地联调。
  app.post("/api/v1/tianwang-library/publish", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { slug?: string; title?: string } | null;
    const slug = body?.slug?.trim() ?? "";
    const title = body?.title?.trim() || slug;
    if (!slug) return c.json({ error: "INVALID_PAYLOAD", message: "缺少 slug。" }, 400);
    try {
      // 前置校验:官网库已有同名模板则拒绝上传(多用户去重——先到先得)。
      const originCheck = templateCloudOrigin();
      if (!originCheck) return c.json({ error: "NO_CLOUD_ORIGIN", message: "未配置官网地址（SKOOB_TIANWANG_ORIGIN），无法上传到官网库。" }, 400);
      try {
        const remoteList = await fetch(`${originCheck}/api/v1/tianwang-library/templates?type=book`).then((r) => r.json()).catch(() => null) as { assets?: Array<{ name: string; id: string }> } | null;
        const norm = (v: string): string => v.replace(/[_\-\s]/g, "").toLowerCase();
        const existing = (remoteList?.assets ?? []).find((a) => norm(a.name).includes(norm(title)) || norm(title).includes(norm(a.name)));
        if (existing) {
          return c.json({ error: "ALREADY_EXISTS", message: `《${title}》已在官网库，无需重复上传。` }, 409);
        }
      } catch { /* 远端查询失败不阻塞(降级为直接上传) */ }
      const engine = await engineOf();
      // 找本地拆书技能:slug 归一化(下划线/连字符/hash 后缀差异)匹配。
      const normalize = (value: string): string => value.replace(/[_\-]/g, "").toLowerCase();
      const skills = await engine.graphBuilder.listSkills();
      const skill = skills.find((item) => item.id.startsWith("novel-source-") && normalize(item.id).includes(normalize(slug)));
      if (!skill) return c.json({ error: "SKILL_NOT_FOUND", message: `本地未找到《${title}》的拆书技能,请先完成拆书。` }, 404);
      const record = await engine.graphBuilder.loadSkill(skill.id);
      if (!record) return c.json({ error: "SKILL_NOT_FOUND", message: `拆书技能内容读取失败:${skill.id}` }, 404);
      const origin = originCheck;
      const res = await fetch(`${origin}/api/v1/tianwang-library/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "book",
          id: record.id,
          name: title,
          content: [record.body, ...((record.promptPacks ?? []).map((pack) => `\n## PromptPack\n${JSON.stringify(pack)}`))].join("\n"),
          tags: ["已拆解", "用户上传"],
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { code?: number; ok?: boolean; points?: number; message?: string; error?: string };
      if (!res.ok || (json.code !== undefined ? json.code !== 0 : json.ok !== true)) {
        return c.json({ error: "PUBLISH_FAILED", message: `官网库上传失败:${json.message ?? res.status}` }, 502);
      }
      // 上传奖励兑换码已下线（2026-09-18）：原实现用**发起上传者的凭证**调 admin 接口
      // 生成兑换码——普通用户没有 admin 权限（静默失败），权限配置一旦放开口子等于
      // 把发码权开放给所有用户。奖励改为人工活动发月卡（老板定）。
      return c.json({ ok: true, remote: origin, message: `《${title}》已上传官网库。` });
    } catch (error) {
      return c.json({ error: "PUBLISH_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── 书籍详情:已拆解书的完整资产 ────────────────────────────────
  app.get("/api/v1/tianwang-library/book-detail/:slug", async (c) => {
    const slug = (c.req.param("slug") ?? "").trim();
    if (!slug) return c.json({ error: "INVALID_SLUG" }, 400);
    const denied = await graphAccessGate(c, slug);
    if (denied) return denied;
    try {
      const engine = await engineOf();
      const norm = (v: string): string => v.replace(/[_\-]/g, "").toLowerCase();
      const skills = await engine.graphBuilder.listSkills();
      const skill = skills.find((item) => item.id.startsWith("novel-source-") && norm(item.id).includes(norm(slug)));
      if (!skill) return c.json({ error: "NOT_FOUND", message: `未找到该书的拆书技能。` }, 404);
      const record = await engine.graphBuilder.loadSkill(skill.id);
      const entities = await engine.neo4j.executeRead<{ name: string; type: string; summary: string }>(
        `MATCH (g:Graph)-[:HAS_ENTITY]->(e:Entity) WHERE toLower(replace(g.id,'_','-')) = toLower(replace($slug,'_','-'))
         RETURN e.name AS name, e.type AS type, coalesce(e.summary, e.bio, '') AS summary ORDER BY e.name LIMIT 60`,
        { slug },
      ).catch(() => [] as never[]);
      const settings = await engine.neo4j.executeRead<{ name: string; domain: string }>(
        `MATCH (s:Setting {source: 'deconstruction'}) WHERE toLower(s.name) CONTAINS toLower($title)
         RETURN s.name AS name, s.domain AS domain LIMIT 30`,
        { title: record?.name ?? slug },
      ).catch(() => [] as never[]);
      const chapters = await engine.neo4j.executeRead<{ count: { toNumber(): number } }>(
        `MATCH (g:Graph)-[:HAS_CHAPTER]->(ch:Chapter) WHERE toLower(replace(g.id,'_','-')) = toLower(replace($slug,'_','-'))
         RETURN count(ch) AS count`,
        { slug },
      ).catch(() => [{ count: { toNumber: () => 0 } }]);
      return c.json({
        skill: { id: skill.id, name: record?.name ?? skill.name, description: skill.description, body: (record?.body ?? "").slice(0, 4000) },
        entities: entities.map((e) => ({ name: e.name, type: e.type, summary: (e.summary ?? "").slice(0, 100) })),
        settings: settings.map((s) => ({ name: s.name, domain: s.domain })),
        chapterCount: chapters[0]?.count?.toNumber?.() ?? 0,
      });
    } catch (error) {
      return c.json({ error: "DETAIL_FAILED", message: error instanceof Error ? error.message : String(error) }, 500 );
    }
  });

  // ── 全库图谱(浏览公开):总览 / 搜索 / 节点详情 ─────────────────────
  // 天王引擎=小说领域知识库,所有资产在图谱;本组端点提供跨库视图与检索。

  const nodeAccess = (n: string): string => `NOT (${n}:TemplateResourceRevision OR ${n}:ScreenplayProject OR ${n}:ScreenplayVersion OR ${n}:SourceWorkRef OR ${n}:AgentRef) AND CASE
    WHEN ${n}:Skill AND ${n}.id STARTS WITH 'novel-source-' THEN any(g IN $readableGraphs WHERE ${n}.id STARTS WITH ('novel-source-' + g + '-') AND size(${n}.id)=size('novel-source-' + g + '-')+12)
    WHEN ${n}:Graph OR ${n}:SourceBook THEN coalesce(${n}.graph_id,${n}.id,${n}.slug) IN $readableGraphs
    WHEN ${n}.graph_id IS NOT NULL THEN ${n}.graph_id IN $readableGraphs
    WHEN ${n}:Entity OR ${n}:Chapter OR ${n}:TianwangChunk OR ${n}.source='deconstruction' THEN false
    ELSE true END`;
  const libraryScope = async (c: Context) => {
    const scope = await bookGraphScope((await identityOf(c)).userId);
    return { ...scope, readableCollections: scope.readableGraphs.flatMap(id => [id, ...Object.values(sourceRagCollections(id))]) };
  };

  const LIBRARY_NODE_QUERIES: ReadonlyArray<{
    readonly label: string;
    readonly cypher: string;
  }> = [
    { label: "Setting", cypher: "MATCH (n:Setting) OPTIONAL MATCH (n)-[:BELONGS_TO]->(g0:Genre) WITH n, coalesce(g0.zh_name, g0.name, n.domain) AS comm RETURN elementId(n) AS id, n.name AS name, coalesce(n.zh_label, n.name) AS display, n.domain AS extra, n.source AS source, comm AS community LIMIT toInteger($limit)" },
    { label: "AgentTemplate", cypher: "MATCH (n:AgentTemplate) OPTIONAL MATCH (n)-[:CATEGORIZED_AS]->(s0:Setting) WITH n, coalesce(s0.name, n.domain) AS comm RETURN elementId(n) AS id, n.id AS name, coalesce(n.zh_name, n.name) AS display, n.domain AS extra, n.source AS source, comm AS community LIMIT toInteger($limit)" },
    { label: "Skill", cypher: "MATCH (n:Skill) OPTIONAL MATCH (n)-[:PUBLISHED_AS]->(b0:SourceBook) WITH n, coalesce(b0.title, n.source) AS comm RETURN elementId(n) AS id, n.id AS name, n.name AS display, n.source AS source, comm AS community LIMIT toInteger($limit)" },
    { label: "Genre", cypher: "MATCH (n:Genre) RETURN elementId(n) AS id, n.name AS name, coalesce(n.zh_name, n.name) AS display, n.source AS source LIMIT toInteger($limit)" },
    { label: "Author", cypher: "MATCH (n:Author) RETURN elementId(n) AS id, n.name AS name, n.name AS display LIMIT toInteger($limit)" },
    { label: "SourceBook", cypher: "MATCH (n:SourceBook) OPTIONAL MATCH (n)-[:HAS_GENRE]->(g0:Genre) WITH n, coalesce(g0.zh_name, g0.name, n.title) AS comm RETURN elementId(n) AS id, n.title AS name, n.title AS display, comm AS community LIMIT toInteger($limit)" },
    { label: "Entity", cypher: "MATCH (n:Entity) RETURN elementId(n) AS id, n.name AS name, n.name AS display, n.type AS extra LIMIT toInteger($limit)" },
  ];

  app.get("/api/v1/tianwang-library/graph/overview", async (c) => {
    try {
      const scope = await libraryScope(c);
      const engine = await engineOf();
      const perLabel = Math.min(Math.max(Number(c.req.query("perLabel") ?? 60) || 60, 1), 200);
      const neo4j = engine.neo4j;
      const labelCounts = await neo4j.executeRead<{ label: string; count: { toNumber(): number } }>(
        `MATCH (n) WHERE ${nodeAccess("n")} UNWIND labels(n) AS label RETURN label, count(*) AS count`, scope,
      );
      const relCounts = await neo4j.executeRead<{ type: string; count: { toNumber(): number } }>(
        `MATCH (n)-[r]->(m) WHERE ${nodeAccess("n")} AND ${nodeAccess("m")} RETURN type(r) AS type, count(*) AS count`, scope,
      );
      const nodes: ReadonlyArray<unknown> = [];
      const nodesMutable = [...nodes];
      for (const query of LIBRARY_NODE_QUERIES) {
        const rows = await neo4j.executeRead<{ id: string; name: string; display: string; extra?: string; source?: string }>(
          query.cypher.replace("RETURN", `WHERE ${nodeAccess("n")} RETURN`), { ...scope, limit: perLabel },
        );
        for (const row of rows) {
          const commRow = row as { community?: string };
          nodesMutable.push({
            id: row.id,
            label: row.display || row.name,
            kind: query.label,
            summary: row.extra ? `${query.label} · ${row.extra}` : query.label,
            ...(commRow.community ? { community: commRow.community } : {}),
          });
        }
      }
      // 书图层:每本书聚合为一个节点(规模=实体数),点击下钻单书图(/tianyan/graph/data/:id)。
      const bookRows = await neo4j.executeRead<{ id: string; title: string | null; graphId: string; entities: { toNumber(): number } }>(
        `MATCH (g:Graph) WHERE coalesce(g.graph_id,g.id) IN $visibleGraphs OPTIONAL MATCH (g)-[:HAS_ENTITY]->(e:Entity) WHERE coalesce(g.graph_id,g.id) IN $readableGraphs
         RETURN elementId(g) AS id, g.title AS title, coalesce(g.graph_id,g.id) AS graphId, count(e) AS entities LIMIT 200`, scope,
      );
      for (const row of bookRows) {
        nodesMutable.push({
          id: row.id,
          label: row.title || row.graphId,
          kind: "BookShelf",
          summary: `书 · ${row.entities.toNumber()} 实体 · 点击下钻`,
        });
      }
      // 社区计算:Genre 自身即社区锚(community=自身名)。
      for (const node of nodesMutable as Array<{ kind?: string; label?: string; community?: string }>) {
        if (node.kind === "Genre" && !node.community) {
          node.community = node.label ?? "";
        }
      }
      // 知识层关联边:设定→流派、作者→书目。
      const edgeRows = await neo4j.executeRead<{ source: string; target: string }>(
        `MATCH (a:Setting)-[:BELONGS_TO]->(g:Genre) WHERE ${nodeAccess("a")} AND ${nodeAccess("g")} RETURN elementId(a) AS source, elementId(g) AS target LIMIT 500`, scope,
      );
      const writeRows = await neo4j.executeRead<{ source: string; target: string }>(
        `MATCH (a:Author)-[:WRITES]->(b:SourceBook) WHERE ${nodeAccess("a")} AND ${nodeAccess("b")} RETURN elementId(a) AS source, elementId(b) AS target LIMIT 500`, scope,
      );
      const edges = [...edgeRows, ...writeRows].map((row, index) => ({
        id: `e${index}`,
        source: row.source,
        target: row.target,
        type: "BELONGS_TO",
      }));
      return c.json({
        labels: labelCounts.map((row) => ({ label: row.label, count: row.count.toNumber() })),
        relationships: relCounts.map((row) => ({ type: row.type, count: row.count.toNumber() })),
        nodes: nodesMutable,
        edges,
      });
    } catch (error) {
      return c.json({ error: "GRAPH_OVERVIEW_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.get("/api/v1/tianwang-library/graph/search", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    const mode = c.req.query("mode") === "rag" ? "rag" : "struct";
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 12) || 12, 1), 50);
    if (!q) return c.json({ mode, results: [] });
    try {
      const scope = await libraryScope(c);
      if (mode === "rag") {
        const retrieval = options.retrieval;
        if (!retrieval) return c.json({ mode, results: [] });
        // P1 检索增强(借鉴 llm_wiki 机制):
        // 1) chunk→节点聚合——命中块按关联图谱节点(实体/章节)分组,
        //    节点分 = 最优 chunk 分 + min(其余 chunk 分之和 × 0.3, 1 − 最优分);
        // 2) 图扩展动态配额——聚合种子沿图谱边一跳扩展,向量覆盖满时图占 15%,
        //    稀疏时升至 30%;邻居分 = Σ 1/(种子排名+1)。
        const hits = await retrieval.searchGlobal(q, limit * 2, scope.readableCollections);
        const groups = new Map<string, { label: string; kind: string; scores: number[]; snippets: string[]; node: boolean }>();
        for (const hit of hits) {
          const key = hit.graphNodeId ?? `chunk:${hit.id}`;
          const group = groups.get(key) ?? {
            label: hit.graphName ?? hit.title,
            kind: hit.graphNodeLabels[0]?.toLowerCase() ?? hit.kind,
            scores: [],
            snippets: [],
            node: Boolean(hit.graphNodeId),
          };
          group.scores.push(hit.score);
          if (group.snippets.length < 2) group.snippets.push((hit.summary || hit.text).slice(0, 140));
          groups.set(key, group);
        }
        type Aggregated = { id: string; label: string; kind: string; snippet: string; score: number; chunks: string[]; node: boolean; expanded?: boolean };
        const aggregated: Aggregated[] = [...groups.entries()]
          .map(([id, group]) => {
            const sorted = [...group.scores].sort((left, right) => right - left);
            const tail = sorted.slice(1).reduce((sum, value) => sum + value, 0);
            const score = sorted[0] + Math.min(tail * 0.3, Math.max(1 - sorted[0], 0));
            return { id, label: group.label, kind: group.kind, snippet: group.snippets[0] ?? "", score, chunks: group.snippets, node: group.node };
          })
          .sort((left, right) => right.score - left.score)
          .slice(0, limit);

        // 图扩展:种子=聚合结果里有关联图谱节点的前 12 个;邻居去重后按配额并入。
        const seeds = aggregated.filter((item) => item.node).slice(0, 12).map((item) => item.id);
        let expanded: Aggregated[] = [];
        if (seeds.length > 0) {
          const engine = await engineOf();
          const rows = await engine.neo4j.executeRead<{ seed: string; id: string; name: string; label: string }>(
            `MATCH (n)-[r]-(m) WHERE elementId(n) IN $seeds AND NOT m:TianwangChunk
             AND ${nodeAccess("n")} AND ${nodeAccess("m")}
             RETURN elementId(n) AS seed, elementId(m) AS id,
                    coalesce(m.name, m.title, m.zh_name, m.zh_label, m.id) AS name,
                    head(labels(m)) AS label LIMIT 200`,
            { ...scope, seeds },
          );
          const existing = new Set(aggregated.map((item) => item.id));
          const seedRank = new Map(seeds.map((id, index) => [id, index]));
          const neighborScores = new Map<string, { name: string; label: string; score: number }>();
          for (const row of rows) {
            if (existing.has(row.id)) continue;
            const rank = seedRank.get(row.seed) ?? seeds.length;
            const entry = neighborScores.get(row.id) ?? { name: row.name, label: row.label, score: 0 };
            entry.score += 1 / (rank + 1);
            neighborScores.set(row.id, entry);
          }
          const quota = Math.max(1, Math.round(limit * (aggregated.length >= limit ? 0.15 : 0.3)));
          expanded = [...neighborScores.entries()]
            .sort((left, right) => right[1].score - left[1].score)
            .slice(0, quota)
            .map(([id, entry]) => ({
              id,
              label: entry.name,
              kind: String(entry.label).toLowerCase(),
              snippet: "图扩展 · 与命中节点相关",
              score: Number(entry.score.toFixed(3)),
              chunks: [],
              node: true,
              expanded: true,
            }));
        }

        return c.json({
          mode,
          results: [...aggregated, ...expanded].slice(0, limit + 8).map((item) => ({
            id: item.id,
            label: item.label,
            kind: item.kind,
            snippet: item.snippet,
            score: Number(item.score.toFixed(3)),
            ...(item.chunks.length > 1 ? { chunks: item.chunks } : {}),
            ...(item.expanded ? { expanded: true } : {}),
          })),
        });
      }
      // 结构匹配:按 Label 的展示属性 CONTAINS(大小写不敏感)。
      const engine = await engineOf();
      const neo4j = engine.neo4j;
      const results: ReadonlyArray<unknown> = [];
      const mutable = [...results];
      for (const query of LIBRARY_NODE_QUERIES) {
        const rows = await neo4j.executeRead<{ id: string; name: string; display: string; extra?: string }>(
          query.cypher.replace("RETURN", `WHERE (${nodeAccess("n")}) AND (toLower(coalesce(n.name,n.id,n.title,'')) CONTAINS toLower($q) OR toLower(coalesce(n.zh_name,n.zh_label,'')) CONTAINS toLower($q) OR toLower(coalesce(n.content,'')) CONTAINS toLower($q)) RETURN`),
          { ...scope, limit, q },
        );
        for (const row of rows) {
          mutable.push({ id: row.id, label: row.display || row.name, kind: query.label, snippet: row.extra ? `${query.label} · ${row.extra}` : query.label });
        }
        if (mutable.length >= limit) break;
      }
      return c.json({ mode, results: mutable.slice(0, limit) });
    } catch (error) {
      return c.json({ error: "GRAPH_SEARCH_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  app.get("/api/v1/tianwang-library/graph/node/:elementId", async (c) => {
    const elementId = c.req.param("elementId") ?? "";
    if (!elementId) return c.json({ error: "Not found" }, 404);
    try {
      const scope = await libraryScope(c);
      const engine = await engineOf();
      const neo4j = engine.neo4j;
      const rows = await neo4j.executeRead<{ labels: ReadonlyArray<string>; props: Record<string, unknown> }>(
        `MATCH (n) WHERE elementId(n) = $id AND ${nodeAccess("n")} RETURN labels(n) AS labels, properties(n) AS props`,
        { ...scope, id: elementId },
      );
      if (rows.length === 0 || rows[0].labels.some(label => ["TemplateResourceRevision","ScreenplayProject","ScreenplayVersion","SourceWorkRef","AgentRef"].includes(label))) return c.json({ error: "Not found" }, 404);
      const neighbors = await neo4j.executeRead<{ type: string; id: string; labels: ReadonlyArray<string>; name: string }>(
        `MATCH (n)-[r]-(m) WHERE elementId(n) = $id AND ${nodeAccess("n")} AND ${nodeAccess("m")}
         RETURN type(r) AS type, elementId(m) AS id, labels(m) AS labels,
                coalesce(m.name, m.title, m.zh_name, m.zh_label, m.id) AS name LIMIT 60`,
        { ...scope, id: elementId },
      );
      return c.json({
        labels: rows[0].labels,
        props: rows[0].props,
        neighbors: neighbors.map((row) => ({ type: row.type, id: row.id, labels: row.labels, name: row.name })),
      });
    } catch (error) {
      return c.json({ error: "GRAPH_NODE_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  // ── 全库问答(graph/ask):双路召回 → Agent LLM 合成结构化答案+编号引用 ──
  // 智能客服模式(Perplexity 式):答案先行,来源面板可验证,点击来源定位画布节点。
  app.get("/api/v1/tianwang-library/graph/ask", async (c) => {
    const q = (c.req.query("q") ?? "").trim();
    if (!q) return c.json({ error: "INVALID_QUERY", message: "缺少查询参数 q。" }, 400);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 8) || 8, 3), 16);
    try {
      const scope = await libraryScope(c);
      // 1) 双路召回:结构匹配 + 语义 RAG(复用现有检索)。
      const structResults: Array<{ id: string; label: string; kind: string; snippet: string }> = [];
      const ragResults: Array<{ id: string; label: string; kind: string; snippet: string; score?: number }> = [];
      {
        const engineAsk = await engineOf();
        const neo4jAsk = engineAsk.neo4j;
        for (const query of LIBRARY_NODE_QUERIES) {
          if (structResults.length >= limit) break;
          const rows = await neo4jAsk.executeRead<{ id: string; name: string; display: string; extra?: string }>(
          query.cypher.replace("RETURN", `WHERE (${nodeAccess("n")}) AND (toLower(coalesce(n.name,n.id,n.title,'')) CONTAINS toLower($q) OR toLower(coalesce(n.zh_name,n.zh_label,'')) CONTAINS toLower($q) OR toLower(coalesce(n.content,'')) CONTAINS toLower($q)) RETURN`),
            { ...scope, limit: Math.ceil(limit / 2), q },
          );
          for (const row of rows) {
            structResults.push({ id: row.id, label: row.display || row.name, kind: query.label, snippet: row.extra ? `${query.label} · ${row.extra}` : query.label });
          }
        }
      }
      if (options.retrieval) {
        try {
          const hits = await options.retrieval.searchGlobal(q, limit, scope.readableCollections);
          for (const hit of hits.slice(0, limit)) {
            ragResults.push({
              id: hit.id,
              label: hit.graphName ?? hit.title,
              kind: hit.kind === "asset" ? (hit.assetType ?? "asset") : "chapter",
              snippet: (hit.summary || hit.text).slice(0, 200),
              ...(typeof hit.score === "number" ? { score: Number(hit.score.toFixed(2)) } : {}),
            });
          }
        } catch {
          // RAG 不可用(无 embedding/图谱未就绪)时纯结构匹配回答。
        }
      }

      // 2) 合成编号引用上下文。
      const sources = [...structResults, ...ragResults].slice(0, limit * 2);
      if (sources.length === 0) {
        return c.json({ answer: "知识库中没有找到与该问题相关的内容。请换个关键词,或先拆解一部相关小说来积累知识。", sources: [] });
      }
      const contextBlocks = sources.map((source, index) =>
        `[${index + 1}] ${source.kind}: ${source.label}\n${source.snippet.slice(0, 300)}`,
      );
      const contextText = contextBlocks.join("\n\n");

      // 3) Agent LLM 合成结构化答案(与聊天同一套 LLM 网关)。
      const { chatCompletion } = await import("@skoob/core");
      // 用户触发：用触发用户自己的模型与 Key（谁触发谁付费）。
      const userLlm = await resolveCurrentUserLLM(projectRoot);
      if (!userLlm) {
        return c.json({ answer: "未配置可用的模型（设置 → 模型配置），当前仅返回检索结果。", sources });
      }
      const answer = await chatCompletion(userLlm.client, userLlm.model, [
        {
          role: "system",
          content: [
            "你是焚诀天王引擎的知识库问答助手。基于下面的知识库检索结果,回答用户问题。",
            "",
            "规则:",
            "- 答案用中文,Markdown 格式,结论先行,分点展开(≤5 点);",
            "- 每个关键论断后加 [编号] 引用标记(如 [1][3]),编号对应检索结果;",
            "- 只引用检索结果里的信息,不要编造;检索结果不足以回答时明确说「知识库中暂无相关内容」;",
            "- 如果问题涉及小说创作(角色/设定/流派),给出可操作的创作建议。",
            "",
            "知识库检索结果:",
            contextText,
          ].join("\n"),
        },
        { role: "user", content: q },
      ], { temperature: 0.3 }).catch((error: unknown) => {
        throw new Error(`LLM 生成失败: ${error instanceof Error ? error.message : String(error)}`);
      });
      const answerText = typeof answer === "string" ? answer : (answer as { content?: string }).content ?? String(answer);

      return c.json({ answer: answerText, sources });
    } catch (error) {
      return c.json({ error: "ASK_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  /**
   * ── 单本书的知识库问答 ──
   *
   * 与上面的 `graph/ask`（全库检索式问答）是两件事，不要混：
   *
   *   graph/ask   全库、语义为主、答"知识库里有什么"
   *   kb/:slug/ask 单本书、**图谱为主**、答"这本书里的这个人/这段情节到底怎么回事"
   *
   * 为什么必须另起一条：`graph/ask` 走相似度召回，而这里要答的问题
   * （「他出现在多少章」「他的发展过程」「伏笔收了没」）相似度**系统性答不了**——
   * 计数、排序、边的存在性都不是语义问题。详见 `@skoob/core` 的 kb-qa 模块头。
   */
  app.get("/api/v1/tianwang-library/kb/:slug/ask", async (c) => {
    const slug = c.req.param("slug");
    const gated = await platformSampleGate(c, slug);
    if (gated) return gated;
    const question = (c.req.query("q") ?? "").trim();
    if (!question) return c.json({ error: "INVALID_QUERY", message: "缺少查询参数 q。" }, 400);
    try {
      // 与聊天里的 ask_knowledge_base 工具共用同一份 kb-service 实现——
      // 页面和聊天必须给出同一个答案。
      const kb = await kbServiceOf();
      const result = await kb.ask({ slug, question });
      return c.json({
        slug, question,
        facet: result.facet, answer: result.answer,
        empty: result.empty, citations: result.citations,
      });
    } catch (error) {
      return c.json({
        error: "KB_ASK_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });

  /**
   * ── 角色档案页 ──
   *
   * 「查主角的发展过程、档案信息」的一次性组装：14 字段档案 + 按章号有序的
   * 出场轨迹 + 关系网 + 参与循环 + 相关伏笔。全部图谱结构化查询，
   * 没有一个字是检索猜的。别名也能落到本体（「太子」→「朱慈」）。
   */
  app.get("/api/v1/tianwang-library/kb/:slug/character/:name", async (c) => {
    const slug = c.req.param("slug");
    const gated = await platformSampleGate(c, slug);
    if (gated) return gated;
    const name = decodeURIComponent(c.req.param("name") ?? "").trim();
    if (!name) return c.json({ error: "INVALID_QUERY", message: "缺少角色名。" }, 400);
    try {
      const kb = await kbServiceOf();
      const view = await kb.characterDossier({ slug, name, ...(c.req.query("agentUid") ? { agentUid: c.req.query("agentUid") } : {}) });
      if (!view) {
        return c.json({
          error: "CHARACTER_NOT_FOUND",
          message: `《${slug}》的图谱里没有找到「${name}」。可能名字不对，或这本书还没拆到设定师那一关。`,
        }, 404);
      }
      return c.json({ slug, character: view });
    } catch (error) {
      return c.json({
        error: "KB_CHARACTER_FAILED",
        message: error instanceof Error ? error.message : String(error),
      }, 500);
    }
  });

  // ── 上传（得积分）：阶段 1 骨架（阶段 3 接 zip+manifest 打包器）──
  app.post("/api/v1/tianwang-library/upload", async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      type?: TemplateAssetType;
      id?: string;
      name?: string;
      content?: string;
      tags?: ReadonlyArray<string>;
      bundle?: unknown;
      draft?: boolean;
    } | null;
    // Non-book uploads share the validated, versioned resource ingestion path.
    // The old scalar payload cannot prove that a template is complete.
    if (body && (body.type === "genre" || body.type === "agent" || body.type === "setting")) {
      if (!body.bundle || typeof body.bundle !== "object"
        || (body.bundle as { type?: unknown }).type !== body.type) {
        return c.json({ error: "TEMPLATE_BUNDLE_REQUIRED", message: "请上传与所选类型一致的完整模板包，可从模板库下载示例后补齐。" }, 422);
      }
      const resources = createTemplateResourceRoutes({ graph: async () => (await engineOf()).neo4j });
      const url = new URL("/api/v1/template-resources", c.req.url);
      const headers = new Headers(c.req.raw.headers);
      headers.delete("content-length");
      headers.set("content-type", "application/json");
      return resources.fetch(new Request(url, {
        method: "POST", headers,
        body: JSON.stringify({ bundle: body.bundle, draft: body.draft ?? false }),
      }));
    }
    // 创作者身份:从登录态取(模板订阅生态 2026-08-22)
    let creatorId = "platform";
    let creatorName = "焚诀官方";
    {
      // 创作者 = 发起这次上传的人。资料查 app_user 表,不再读本机文件——
      // 从前那样,谁上传都会被记成这台服务器上最后登录过的那个账号。
      const { user } = await identityOf(c);
      if (user) {
        creatorId = user.id;
        creatorName = user.displayName || user.username || user.email?.split("@")[0] || "匿名创作者";
      }
    }
    if (!body || !body.type || !body.name) {
      return c.json({ error: "INVALID_PAYLOAD", message: "上传需要 type/name 字段（阶段 1 骨架，阶段 3 接资产包）。" }, 400);
    }
      try {
      const engine = await engineOf();
      if (body.type === "genre") {
        await engine.graphBuilder.setGenre({ name: body.name, content: body.content ?? "", filePath: `genres/${body.name}.md`, zhName: body.name });
      } else if (body.type === "agent") {
        await engine.graphBuilder.registerAgentTemplate({
          id: body.id ?? `agent-template-${body.name}`,
          domain: "concept",
          name: body.name,
          zhName: body.name,
          form: "entity",
          keywords: [...(body.tags ?? [])],
          content: body.content ?? "",
          source: "manual",
        });
      } else if (body.type === "setting") {
        // 设定上传：source=manual（用户资产）；官网预置设定由部署侧以 source=platform 写入。
        await engine.graphBuilder.registerSetting({
          domain: body.id?.trim() || "concept",
          name: body.name,
          content: body.content ?? "",
          form: "category",
          source: "manual",
        });
      } else {
        // book：登记 Skill 索引；完整资产（图谱/智能体/卷/设定）走
        // POST /tianwang-library/publish-template（统一契约 BookTemplateData）。
        /*
         * id 必须由调用方给，**不能拿书名兜底**。
         *
         * 母本模板的真实 id 是 `novel-source-<slug>-<rev12>`（含内容修订号），
         * 书名里推不出 slug，更推不出修订号。`novel-source-${name}` 拼出来的
         * 东西长得像个 id、能一路存下去，直到创作跑到用某个模板那一步才炸
         * ——而那时它已经烧进不可变的 workflow plan，重试永远是同一个错
         * （2026-09-20《我在魔门当人材》，用户点两次重试都失败）。
         * 宁可在上传这一刻拒绝，也不要生产一个注定解析不到的编号。
         */
        const skillId = body.id?.trim();
        if (!skillId) {
          return c.json({ error: "SKILL_ID_REQUIRED",
            message: "上传书模板必须带真实的 skill id（novel-source-<slug>-<rev>），不能用书名代替。" }, 400);
        }
        await engine.graphBuilder.upsertSkill({
          id: skillId,
          name: body.name,
          description: body.content?.slice(0, 200) ?? "用户上传模板",
          whenToUse: "用户上传",
          triggers: [],
          sessionKinds: [],
          promptPacks: [],
          toolHints: [],
          body: body.content ?? "",
          source: "user",
        });
      }
      // 写入创作者元数据(图谱:Template 节点挂 creator 属性)
      try {
        const engineMeta = await engineOf();
        const neo4jMeta = engineMeta.neo4j;
        const label = body.type === "genre" ? "Genre" : body.type === "agent" ? "AgentTemplate" : body.type === "setting" ? "Setting" : "Skill";
        const matchKey = body.type === "genre" ? `name: $name` : `id: $templateId`;
        const templateId = body.id ?? body.name;
        await neo4jMeta.executeWrite(
          `MATCH (t:${label} {${matchKey}})
           SET t.creator_id = $creatorId,
               t.creator_name = $creatorName,
               t.price = 0,
               t.subscription_count = coalesce(t.subscription_count, 0)`,
          { name: body.name, templateId, creatorId, creatorName },
        );
      } catch (metaError) {
        console.warn(`[tianwang-library] creator metadata skipped: ${metaError instanceof Error ? metaError.message : String(metaError)}`);
      }
      /**
       * 登记进资产库（Postgres）。
       *
       * 图谱只存知识本体，"谁上传的 / 公开与否 / 被用了多少次 / 该结算多少"
       * 是业务事实，要事务与聚合，塞图谱属性里查不动（此前 creator 就是塞在
       * Template 节点属性上的，统计不出任何东西）。
       *
       * 登记失败不影响图谱上传结果。普通上传不发活动奖励。
       */
      let assetId: string | null = null;
      try {
        const asset = await registerAsset({
          type: body.type,
          slug: body.id ?? body.name,
          title: body.name,
          creatorUserId: creatorId,
          creatorName,
          // 上传即公开候选，但要过审才会出现在公共列表（版权红线）。
          visibility: "public",
          summary: body.content?.slice(0, 500) ?? "",
          tags: [...(body.tags ?? [])],
        });
        assetId = asset?.id ?? null;
      } catch (dbError) {
        console.warn(`[tianwang-library] asset registry skipped: ${dbError instanceof Error ? dbError.message : String(dbError)}`);
      }

      return c.json({ ok: true, assetId, message: "上传成功。普通上传不参与预制书奖励活动。" });
    } catch (error) {
      return c.json({ error: "UPLOAD_FAILED", message: error instanceof Error ? error.message : String(error) }, 500);
    }
  });

  return app;
}
