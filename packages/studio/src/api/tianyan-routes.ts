import { assessPersonaEvolution, SOUL_AUTOMATIC_BOT_WEIGHT, type SoulPromotion, type SoulSubject } from "@skoob/engine-contracts";
import { readCurrentCharacterProfile, readCurrentCharacterProfileForGraph } from "./agent-profile-read.js";
import { readKnowledgeGraphBookIndex } from "./knowledge-graph-book-index.js";
import { recommendNovelReferences } from "./general-agent/novel-reference-recommendations.js";
import { listNovelExpertPortraits } from "./general-agent/novel-expert-portraits.js";
import { queryStrict } from "@skoob/core/db";
import { graphAccessGate, agentAccessGate } from "./resource-access.js";
/**
 * 天衍 API hono 路由(Phase 5 Task 2,骨架能力版)。
 *
 * 从 skoob-tianyan NestJS controller 平移核心端点(simulation/graph),
 * 基于已融合的 tianyan-engine 骨架(三推演 + director + 产物读取)。
 * 完整仿真 run(wonderwall 引擎)第二批接入;report/运营类裁剪不迁。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Hono, type Context } from "hono";
import {
  NOVEL_EVENT_TYPES,
  type EventType,
} from "@skoob/tianyan";
import type { TianyanEngine } from "@skoob/tianyan";
import { buildPlotPaths, renderPlotPathWarning, type PathEventNode } from "@skoob/tianyan";
import { STORY_DIRECTIONS } from "@skoob/tianyan";
import { AGENT_TYPE_DEFS, AGENT_TYPE_EMOJI } from "@skoob/tianyan";
// 本体来自 core 的受控词表（库里可维护），天衍这边只做派生——曾经两份并列、
// 同名不同义，NER 抽出的 10 类关系有 7 类写图谱时被静默丢掉。
import { novelEntityTypes, novelRelationTypes } from "@skoob/tianyan";
import { TIANYAN_ROUNDS } from "@skoob/tianyan";
// 智能体名册的真相源（Phase 1.4：从图谱切到 PG，见下面路由的说明）。
import { listAgents, countAgents, listBookCast, getAgent, readPreference, mergePreference, coverUrl, bookOwnerId, listAgentBranches, listFirstAgentImageKeys } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { platformSampleGate } from "./asset-gate.js";
// 档案补全走全局 AgentSync 单例（server 启动时注册，见 agent-sync-registry）。
import { getAgentSync, agentJourney, readAgentMemoryDigest, readCharacterRealm } from "@skoob/core";

export interface TianyanRouteOptions {
  readonly engine: TianyanEngine;
  /** 天衍产物归档目录(<runsRoot>/<simulationId>/trajectory.json)。 */
  readonly runsRoot: string;
}

export interface TianyanLazyRouteOptions {
  /** 惰性装配引擎(studio 懒加载 LLM/Neo4j;避免启动即连)。 */
  readonly getEngine: () => Promise<TianyanEngine>;
  readonly runsRoot: string;
  /**
   * 只读图谱直连（可选）：跳过引擎工厂的模型配置解析。
   * 纯展示类端点（知识图谱概览）用它——本地模型配置缺失时图谱照样能看。
   */
  readonly getNeo4j?: () => Promise<TianyanEngine["neo4j"]>;
  /**
   * 兜底引擎（可选）：引擎工厂要先解析模型网关，本地模型服务配置被删时直接抛，
   * 图数据接口跟着全空。纯读端点（图谱数据/节点档案）失败时换它再试——
   * standalone 引擎不解析模型网关，图谱读数不依赖模型配置。
   */
  readonly getFallbackEngine?: () => Promise<TianyanEngine>;
}

/** 规范化图谱数据:剥离可选字段,过滤无 id 节点 / 无端点边。
 * graphBuilder 已把 Neo4j record 规范化为扁平 {id, label, kind} /
 * {id, source, target, type};这里只做前端透传所需的兜底与过滤,
 * 不要二次提取(会丢 label)。建图完成广播(tianyan:graph)与
 * GET graph/data 共用,保证两路数据形态一致。 */
export function normalizeGraphData(graph: { nodes?: unknown; edges?: unknown }): {
  readonly nodes: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly kind: string;
    readonly type?: string;
    readonly attributes?: string;
    readonly summary?: string;
    /** 剧情权重（拆书侧 plot_weight）。 */
    readonly weight?: number;
    readonly agentUid?: string;
    readonly mediaRef?: { readonly agentUid: string; readonly href: string };
  }>;
  readonly edges: ReadonlyArray<{
    readonly id: string;
    readonly source: string;
    readonly target: string;
    readonly type: string;
  }>;
} {
  const nodes = Array.isArray(graph.nodes)
    ? graph.nodes.map((n) => ({
        id: String((n as { id?: unknown }).id ?? ""),
        label: String((n as { label?: unknown }).label ?? "未命名"),
        kind: String((n as { kind?: unknown }).kind ?? "ENTITY"),
        // 实体档案查询键（entity_uid/entity_id/elementId 兜底）——图谱节点
        // 点击打开 EntityDossierModal 靠它。
        ...((n as { entityId?: unknown }).entityId ? { entityId: String((n as { entityId?: unknown }).entityId) } : {}),
        ...(() => {
          const uid = (n as { agentUid?: unknown; agent_uid?: unknown }).agentUid ?? (n as { agent_uid?: unknown }).agent_uid;
          return typeof uid === "string" && uid ? { agentUid: uid, mediaRef: { agentUid: uid, href: `/api/v1/agents/${encodeURIComponent(uid)}/media` } } : {};
        })(),
        ...((n as { type?: unknown }).type ? { type: String((n as { type?: unknown }).type) } : {}),
        ...((n as { attributes?: unknown }).attributes ? { attributes: String((n as { attributes?: unknown }).attributes) } : {}),
        ...((n as { summary?: unknown }).summary ? { summary: String((n as { summary?: unknown }).summary) } : {}),
        /* 剧情权重透传——前端按它定节点大小与深浅，丢掉就退回均点。 */
        ...(typeof (n as { weight?: unknown }).weight === "number"
          ? { weight: (n as { weight: number }).weight } : {}),
      })).filter((n) => n.id)
    : [];
  const edges = Array.isArray(graph.edges)
    ? graph.edges.map((e, i) => {
        const edge = e as Record<string, unknown>;
        return {
          id: String(edge.id ?? `e-${i}`),
          source: String(edge.source ?? ""),
          target: String(edge.target ?? ""),
          type: String(edge.type ?? "RELATED"),
        };
      })
      .filter((e) => e.source && e.target)
    : [];
  return { nodes, edges };
}

export function createTianyanRoutes(options: TianyanRouteOptions): Hono;
export function createTianyanRoutes(options: TianyanLazyRouteOptions): Hono;
export function createTianyanRoutes(
  options: TianyanRouteOptions | TianyanLazyRouteOptions,
): Hono {
  const app = new Hono();
  const { runsRoot } = options;
  const lazyEngine = "engine" in options
    ? (): Promise<TianyanEngine> => Promise.resolve(options.engine)
    : options.getEngine;
  let enginePromise: Promise<TianyanEngine> | null = null;
  const engineOf = (): Promise<TianyanEngine> => {
    enginePromise ??= lazyEngine();
    return enginePromise;
  };
  /**
   * 纯读端点的引擎获取：引擎工厂因模型配置缺失抛错时，换注入的兜底引擎
   * （standalone，不解析模型网关）再试。模型配置正常时走原路，零行为变化。
   */
  const engineForRead = async (): Promise<TianyanEngine> => {
    try {
      return await engineOf();
    } catch (error) {
      if ("getFallbackEngine" in options && options.getFallbackEngine) {
        return options.getFallbackEngine();
      }
      throw error;
    }
  };

  // ── 图谱数据(小说 ontology;完整 neo4j 图谱第二批接入)──────────
  /**
   * 智能体名册（跨书）。
   *
   * **Phase 1.4：真相源已从图谱切到 PG。** 原来这条读 Neo4j 的 Entity 画像，
   * 但实测图谱是 `agent_cards.json` 的**子集**且会滞后（「记忆猎手」JSON 里
   * 15 张、图谱里 0 张），前端因此会少显示角色。现在读 `agent` 表 —— 画像的
   * 唯一真相源；关系仍在图谱，那是另一条路由的事。
   *
   * 路径与响应形状不变（`?graphId=` 仍是按书过滤，字段名仍是前端 GraphAgent），
   * 所以前端不用改。
   */
  // 作品专家团首屏：只聚合人数与来源元数据，不读取成员画像或图谱。
  app.get("/api/v1/tianyan/teams", async (c) => {
    const started = performance.now();
    c.header("Cache-Control", "no-store");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    const rows = await queryStrict<{
      book_id: string; title: string; agent_count: number; total_chapters: number | null; analyzed_chapters: number | null;
      tags: string[] | null;
    }>(`WITH teams AS (
      SELECT regexp_replace(a.origin, '^book:', '') AS book_id, count(*)::int AS agent_count
      FROM agent a
      WHERE a.origin LIKE 'book:%' AND a.status='active' AND
        (a.owner_user_id=$1 OR a.origin IN (SELECT 'book:' || slug FROM book WHERE owner_user_id=$1)
         OR a.origin IN (SELECT 'book:' || book_id FROM book_member WHERE user_id=$1))
      GROUP BY a.origin
    ),
    tag_freq AS (
      SELECT regexp_replace(a.origin, '^book:', '') AS book_id, tag, count(*) AS n
      FROM agent a CROSS JOIN unnest(a.flow_tags) AS tag
      WHERE a.origin LIKE 'book:%' AND a.status='active' AND a.flow_tags <> '{}'
      GROUP BY regexp_replace(a.origin, '^book:', ''), tag
    ),
    top_tags AS (
      SELECT book_id, array_agg(tag ORDER BY rn) AS tags FROM (
        SELECT book_id, tag, row_number() OVER (PARTITION BY book_id ORDER BY n DESC, tag) AS rn
        FROM tag_freq
      ) ranked WHERE rn <= 5 GROUP BY book_id
    )
    SELECT t.book_id, COALESCE(s.title,b.title,t.book_id) AS title, t.agent_count,
      s.chapter_count AS total_chapters,
      CASE WHEN c.stage='ready' THEN s.chapter_count
           WHEN c.stage='profiling' AND c.paused_at IS NOT NULL THEN c.scope_chapters
           ELSE NULL END AS analyzed_chapters,
      COALESCE(NULLIF(c.tags, '{}'), tt.tags, '{}') AS tags
    FROM teams t LEFT JOIN book b ON b.slug=t.book_id
    LEFT JOIN tianwang_source s ON s.source_id=t.book_id
    LEFT JOIN book_catalog c ON c.slug=t.book_id
    LEFT JOIN top_tags tt ON tt.book_id=t.book_id
    ORDER BY t.agent_count DESC, t.book_id`, [userId]);
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({ teams: rows.map(row => ({
      bookId: row.book_id, title: row.title, agentCount: row.agent_count,
      // 书本身是什么（拆书流派标签：无限流/规则怪谈/治愈日常…）——专家团列表的核心副标题。
      ...(row.tags?.length ? { tags: row.tags } : {}),
      ...(row.total_chapters === null ? {} : { sourceScope: { analyzedChapters: row.analyzed_chapters, totalChapters: row.total_chapters } }),
    })) });
  });

  // 兼容旧完整名册；新入口明确区分列表、团队成员和单角色档案。
  const readAgents = async (c: Context) => {
    const started = performance.now();
    const explicit = c.req.path !== "/api/v1/tianyan/agents";
    const single = explicit && Boolean(c.req.param("uid"));
    const graphId = explicit ? c.req.param("bookId") : c.req.query("graphId")?.trim();
    if (explicit) c.header("Cache-Control", "no-store");
    const access = graphId ? await graphAccessGate(c, graphId) : null;
    if (access) return access;
    const { userId } = await identityOf(c);
    if (explicit && !graphId && !single && !userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    const paged = explicit && !single;
    const limitRaw = Number(c.req.query("limit"));
    const offset = paged ? Number(c.req.query("offset") ?? 0) : 0;
    if (paged && (!Number.isSafeInteger(offset) || offset < 0
      || (c.req.query("limit") !== undefined && (!Number.isSafeInteger(limitRaw) || limitRaw < 1)))) {
      return c.json({ error: { code: "INVALID_PAGINATION", message: "分页参数无效。" } }, 400);
    }
    const maximum = paged ? 100 : 500;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, maximum) : maximum;
    const q = paged ? c.req.query("q")?.trim() : undefined;
    const kind = paged ? c.req.query("kind")?.trim() || undefined : undefined;
    const directory = c.req.path === "/api/v1/tianyan/agent-cards";
    const candidates = directory && c.req.query("scope") === "bot-candidates";
    const uids = directory ? c.req.queries("uid") : undefined;
    /*
     * card=1：名册卡只出卡片上要显示的字段。目标/冲突/能力这些画像长文是
     * 「点开详情」才该拉的数据——500 张卡全量带，好几 MB 就为渲染几行字。
     * 点开时前端拿 uid 再来取一次全量（uid= 参数）。
     */
    const card = explicit ? c.req.path.endsWith("/members") || c.req.path.endsWith("/agent-cards") : c.req.query("card") === "1";
    const uidParam = single ? c.req.param("uid") : explicit ? null : c.req.query("uid")?.trim() || null;
    if (uidParam) { const gate = await agentAccessGate(c, uidParam); if (gate) return gate; }
    try {
      // graphId 在写书侧就是 bookId：先按「这本书的在场角色」查，
      // 查不到再按 origin 兜一次（导入前建的书可能还没有 agent_book 绑定）。
      let total: number | undefined;
      const currentProfile = uidParam ? await readCurrentCharacterProfile(uidParam, undefined, userId ?? "") : null;
      const records = uidParam
        ? (currentProfile ? [currentProfile.current] : [])
        : graphId
        ? await (async () => {
          if (paged) {
            const bound = await queryStrict(`SELECT 1 FROM agent_book ab JOIN agent a ON a.id=ab.agent_id
              WHERE ab.book_id=$1 AND a.status<>'archived' LIMIT 1`, [graphId]);
            return bound.length ? listBookCast(graphId, undefined, card, { limit, offset, q, kind })
              : listAgents({ origin: `book:${graphId}`, limit, offset, card, q, kind, status: "active" });
          }
          const bound = await listBookCast(graphId, undefined, card);
          return bound.length > 0 ? bound : listAgents({ origin: `book:${graphId}`, limit, card });
        })()
        : userId ? await (async () => {
          // 自己发起的 + 参与共创的书（共同拥有）。
          const books = candidates ? [] : await queryStrict<{ id: string }>("SELECT slug AS id FROM book WHERE owner_user_id=$1 OR slug IN (SELECT book_id FROM book_member WHERE user_id=$1)", [userId]);
          // 一条查询拿全：本人名下的 + 挂在本人书上的（并集）。原来逐本书发一次，N 本书 N+1 趟。
          const filter = candidates
            ? { ownerUserId: userId, bookOriginOnly: true, excludeArchived: true, q, kind, uids, limit, offset }
            : { ownedOrOrigins: { ownerUserId: userId, origins: books.map((b) => `book:${b.id}`) }, uids, limit, offset, card,
              ...(paged ? { q, kind, ...(uids ? { excludeArchived: true } : { status: "active" as const }) } : {}) };
          const [members, count] = await Promise.all([listAgents(filter), paged ? countAgents(filter) : undefined]);
          total = count;
          return members;
        })() : [];

      /*
       * 带上 uid 与画像地址。
       *
       * uid 是画像接口定位角色的键（agent.uid，内容寻址）——前端拿名字自己
       * 拼一个出来就是把派生规则复制了一份，改一处忘一处。
       * 画像地址一次给全：一屏几十个角色，逐个再打一次接口就是几十个请求。
       */
      const sourceRows = await queryStrict<{ source_id: string; title: string; chapter_count: number; scope_chapters: number | null }>(
        `SELECT s.source_id,s.title,s.chapter_count,
         CASE WHEN c.stage='ready' THEN s.chapter_count
              WHEN c.stage='profiling' AND c.paused_at IS NOT NULL THEN c.scope_chapters
              ELSE NULL END AS scope_chapters FROM tianwang_source s
         LEFT JOIN book_catalog c ON c.slug=s.source_id WHERE s.source_id=ANY($1::text[])`,
        [[...new Set(records.slice(0, limit).map(a => a.graphId ?? a.origin.replace(/^book:/, "")))]]);
      const sources = new Map(sourceRows.map(row => [row.source_id, row]));
      const missingTitles = [...new Set(records.map(a => a.origin.startsWith("book:") ? a.origin.slice(5) : "")
        .filter(slug => slug && !sources.has(slug)))];
      const [bookRows, soulRows, galleryCovers] = await Promise.all([
        missingTitles.length ? queryStrict<{ slug: string; title: string }>(
          "SELECT slug,title FROM book_catalog WHERE slug=ANY($1::text[])", [missingTitles]) : [],
        candidates && records.length ? queryStrict<{ subject_uid: string; evolution_stage: SoulSubject["stage"]; promotion: SoulPromotion | null }>(
          "SELECT subject_uid,evolution_stage,configuration->'promotion' AS promotion FROM soul_subject WHERE owner_id=$1 AND subject_namespace='agent' AND subject_uid=ANY($2::text[])",
          [userId, records.map(a => a.uid)]) : [],
        directory && !candidates && kind === "character"
          ? listFirstAgentImageKeys(records.filter(agent => !agent.coverKey).map(agent => agent.uid))
          : new Map<string, string>(),
      ]);
      const bookTitles = new Map(bookRows.map(row => [row.slug, row.title]));
      const soulStates = new Map(soulRows.map(row => [row.subject_uid, row]));
      // 成长概要（列表与专家团成员用）：历经几场推演、当前境界。名册卡不带 profile_extra，单独批量取两个值。
      const growthRows = await queryStrict<{ uid: string; runs: string | null; realm: string | null; ladder: string | null }>(
        `SELECT uid, profile_extra->'memoryDigest'->'stats'->>'runs' AS runs,
                profile_extra->'realm'->>'current' AS realm, profile_extra->'realm'->>'ladder' AS ladder
           FROM agent WHERE uid = ANY($1::text[])
            AND (profile_extra ? 'memoryDigest' OR profile_extra ? 'realm')`,
        [records.slice(0, limit).map((a) => a.uid)]).catch(() => []);
      const growth = new Map(growthRows.map((row) => [row.uid, row]));
      const agents = await Promise.all(records.slice(0, limit).map(async (a) => ({
        uid: a.uid,
        ...(uidParam && currentProfile ? { profile: currentProfile.profile, media: currentProfile.media, mediaRef: currentProfile.mediaRef } : {}),
        portraitUrl: await coverUrl(a.coverKey || galleryCovers.get(a.uid) || ""),
        name: a.name,
        kind: a.kind,
        graphId: graphId ?? a.origin.replace(/^book:/, ""),
        ...(() => {
          const source = sources.get(graphId ?? a.graphId ?? a.origin.replace(/^book:/, ""));
          return source ? { bookTitle: source.title, sourceScope: {
            analyzedChapters: source.scope_chapters, totalChapters: source.chapter_count,
          } } : { bookTitle: bookTitles.get(a.origin.slice(5)) };
        })(),
        ...(candidates ? (() => {
          const state = soulStates.get(a.uid);
          const isBuiltinExpert = a.kind === "advisor" && a.origin.startsWith("builtin:") && a.origin.endsWith("-experts");
          const auto = a.kind === "character" && a.plotWeight >= SOUL_AUTOMATIC_BOT_WEIGHT;
          const fallback = isBuiltinExpert ? "builtin_expert" : state?.evolution_stage === 4 ? "previous" : auto ? "plot_weight" : "evidence";
          const stage = state ? state.evolution_stage : isBuiltinExpert ? 4 : assessPersonaEvolution({
            ...a.profileExtra, name: a.name, persona: a.persona, behavior: a.behavior, abilities: a.abilities,
          }, { assessment: a.profileExtra?.capabilityAssessment }).stage;
          return { soulCandidate: { stage, promotion: { ...(state?.promotion ?? { source: fallback }),
            ...(a.kind === "character" ? { plotWeight: a.plotWeight } : {}) } } };
        })() : {}),
        tier: a.tier,
        agentType: a.agentType,
        plotWeight: a.plotWeight,
        ...(() => {
          const row = growth.get(a.uid);
          const runs = Number(row?.runs ?? 0);
          return {
            ...(runs > 0 ? { growthRuns: runs } : {}),
            ...(row?.realm ? { currentRealm: row.ladder ? `${row.ladder}·${row.realm}` : row.realm } : {}),
          };
        })(),
        flowTags: a.flowTags,
        persona: card ? (a.persona ?? "").slice(0, 200) : a.persona,
        bio: a.bio,
        ...(card ? {} : {
          appearance: a.appearance,
          goal: a.goal,
          conflict: a.conflict,
          abilities: a.abilities,
          relationships: a.relationships,
          growth: a.growth,
          behavior: a.behavior,
        }),
        // 单张详情：成长轨迹（历次推演、手段、吃过的亏、画像改写记录）——作者看得见智能体在长。
        ...(single && a.ownerUserId === userId ? (() => { const journey = agentJourney(readAgentMemoryDigest(a.profileExtra)); return journey ? { journey } : {}; })() : {}),
        // 当前境界（境界天梯）与突破记录。
        ...(single ? (() => { const realm = readCharacterRealm(a.profileExtra); return realm ? { realm } : {}; })() : {}),
        // 分身关系：二创书里的卡记录它分身自哪张母本卡；母本卡列出它在各本二创书里的分身。
        ...(single ? await agentLineage(c, a) : {}),
      })));
      c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
      if (single) return agents[0] ? c.json({ agent: agents[0] }) : c.json({ error: { code: "RESOURCE_NOT_FOUND", message: "资源不存在或无权访问。" } }, 404);
      return c.json({ agents, ...(total === undefined ? {} : { total }) });
    } catch (error) {
      console.error(`[tianyan] list agents failed: ${error instanceof Error ? error.message : String(error)}`);
      if (explicit) return c.json({ error: { code: "DIRECTORY_UNAVAILABLE", message: "名册暂不可用，请稍后重试。" } }, 503);
      return c.json({ agents: [] });
    }
  };
  app.get("/api/v1/tianyan/agents", readAgents);
  app.get("/api/v1/tianyan/agent-cards", readAgents);
  app.get("/api/v1/tianyan/novel-expert-portraits", async c => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    c.header("Cache-Control", "private, no-store");
    return c.json({ agents: await listNovelExpertPortraits(userId) });
  });
  app.get("/api/v1/tianyan/teams/:bookId/members", readAgents);
  app.get("/api/v1/tianyan/teams/:bookId/profiles", readAgents);
  app.get("/api/v1/tianyan/agents/:uid", readAgents);

  app.get("/api/v1/tianyan/graph/data/:graphId", async (c) => {
    const graphId = c.req.param("graphId");
    const gated = await platformSampleGate(c, graphId);
    if (gated) return gated;
    // 从 Neo4j 读图谱(流水线建图后即含实体+边);异常回退空图谱。
    try {
      const engine = await engineForRead();
      const graph = await engine.graphBuilder.getGraphData(await contributionGraphId(graphId));
      const graphNodes = Array.isArray((graph as { nodes?: unknown }).nodes) ? (graph as { nodes: unknown[] }).nodes : [];
      const graphEdges = Array.isArray((graph as { edges?: unknown }).edges) ? (graph as { edges: unknown[] }).edges : [];
      console.log(`[tianyan] graph data ${graphId}: ${graphNodes.length} nodes, ${graphEdges.length} edges`);
      return c.json(normalizeGraphData(graph));
    } catch (error) {
      console.error(`[tianyan] graph data ${graphId} failed: ${error instanceof Error ? error.message : String(error)}`);
      // 坏了要看得见：服务故障返回 503，绝不吞成空图谱——
      // 空图谱（200+空数组）只属于"真的没拆出实体"的书。
      return c.json({ error: { code: "GRAPH_UNAVAILABLE", message: "图谱数据服务暂不可用，请稍后重试。" } }, 503);
    }
  });

  /*
   * 全库知识图谱概览（只读；首页「知识图谱」页的数据源）。
   *
   * 骨架层一次给全：作者-书-流派-设定。书内实体/章节是另一层（4 万+ 点），
   * 点书下钻走 /tianyan/graph/data/:graphId，这里不背全库细粒度数据。
   * 全库规模实测（2026-09）：41,472 节点里骨架只占约 800——概览层因此可以
   * 一次全量返回，不用分页。图谱连不上回退空数据，前端空态，不报错。
   */
  // Fusion's visible picker reads the same directory as the Agent tool, without a model call.
  app.get("/api/v1/knowledge-graph/novel-references", async (c) => {
    c.header("Cache-Control", "no-store");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后使用。" } }, 401);
    try {
      return c.json(await recommendNovelReferences(userId, async () => "getNeo4j" in options && options.getNeo4j
        ? options.getNeo4j() : (await engineForRead()).neo4j));
    } catch {
      return c.json({ error: { code: "GRAPH_UNAVAILABLE", message: "参考书目暂时无法读取，可重新加载；仍可继续当前母本创作。" } }, 503);
    }
  });

  app.get("/api/v1/knowledge-graph/overview", async (c) => {
    try {
      const neo4j: TianyanEngine["neo4j"] = "getNeo4j" in options && options.getNeo4j
        ? await options.getNeo4j()
        : (await engineOf()).neo4j;
      /*
       * 书目节点只放「真实拆过、有内容实体图」的书（老板 2026-09-27 拍板）：
       * 211 本天王预制书是书目主数据（book_catalog status='preset'），给 C 端
       * 模板库二创用，不再进知识图谱概览——概览里点谁下钻谁都有内容。
       * 书名以 PG book_catalog 为准（graph_id/slug 双向补齐），封面继续走 asset。
       */
      const { contentGraphs, catalogByGraph, slugByGraph, bookSlugs, readableGraphs, publicGraphs, assetByGraph } =
        await readKnowledgeGraphBookIndex(neo4j, (await identityOf(c)).userId);
      // 知识图谱只展示可读取的书；售前目录仍由模板库提供。
      const graphCountBySlug = new Map<string, number>();
      for (const slug of slugByGraph.values()) graphCountBySlug.set(slug, (graphCountBySlug.get(slug) ?? 0) + 1);
      // SourceBook 旧元数据仅按 slug 存；多图共用 slug 时无法证明内容归属，留书目入口而不复制内容边。
      const readableSlugs = [...new Set([...readableGraphs].map(id => slugByGraph.get(id)!))]
        .filter(slug => graphCountBySlug.get(slug) === 1);
      const [authorRows, genreRows, settingRows] = await Promise.all([
        neo4j.executeRead<{ source: string; target: string; label: string; summary?: unknown }>(
          "MATCH (a:Author)-[:WRITES]->(sb:SourceBook) WHERE sb.slug IN $bookSlugs RETURN a.name AS source, sb.slug AS target, coalesce(a.name,'') AS label, a.summary AS summary",
          { bookSlugs: readableSlugs }),
        neo4j.executeRead<{ source: string; target: string; label: string }>(
          "MATCH (sb:SourceBook)-[:HAS_GENRE]->(g:Genre) WHERE sb.slug IN $bookSlugs RETURN sb.slug AS source, g.name AS target, coalesce(g.zh_name, g.name) AS label",
          { bookSlugs: readableSlugs }),
        neo4j.executeRead<{ source: string; target: string; label: string }>(
          "MATCH (sb:SourceBook)-[:USES_SETTING]->(s:Setting) WHERE sb.slug IN $bookSlugs RETURN sb.slug AS source, toString(elementId(s)) AS target, coalesce(s.name,'设定') AS label",
          { bookSlugs: readableSlugs }),
      ]);
      const authors = [...new Map(authorRows.map(row => [row.source, { id: row.source, label: row.label, summary: row.summary }])).values()];
      const genres = [...new Map(genreRows.map(row => [row.target, { id: row.target, label: row.label }])).values()];
      const settings = [...new Map(settingRows.map(row => [row.target, { id: row.target, label: row.label }])).values()];
      const writes = authorRows;
      const bookGenres = genreRows;
      const uses = settingRows;
      const booksMeta = contentGraphs.filter(g => readableGraphs.has(g.id)).map(g => ({
        id: g.id, label: catalogByGraph.get(g.id)?.title || g.label || g.id,
        slug: slugByGraph.get(g.id) ?? g.id,
      }));
      // 字数双轨（解锁定档与书目卡徽章共用）：严选书读 catalog 原书字数；
      // 用户书实时汇总已写章节。一次 ANY 查询，概览规模（几十本）无压力。
      const userWordRows = bookSlugs.length
        ? await queryStrict<{ book_id: string; words: string }>(
            "SELECT book_id, COALESCE(sum(word_count), 0)::text AS words FROM book_chapter WHERE book_id = ANY($1::text[]) GROUP BY book_id",
            [bookSlugs])
        : [];
      const wordsByGraph = new Map<string, number>();
      for (const row of userWordRows) {
        const n = Number(row.words);
        if (n > 0) wordsByGraph.set(row.book_id, n);
      }
      for (const [graphId, slug] of slugByGraph) {
        const catalogWords = catalogByGraph.get(graphId)?.total_words;
        if (catalogWords != null && !wordsByGraph.has(graphId) && catalogByGraph.get(graphId)?.graph_id === graphId) wordsByGraph.set(graphId, Number(catalogWords));
      }
      // graph_id 是资源与授权身份；同名的公开/私密图都必须保留入口。
      const titleCounts = new Map<string, number>();
      for (const b of booksMeta) titleCounts.set(b.label, (titleCounts.get(b.label) ?? 0) + 1);
      const versionCounts = new Map<string, number>();
      const versionIndexes = new Map<string, number>();
      const versionLabel = (b: typeof booksMeta[number]) => `${b.label} · ${publicGraphs.has(b.id) ? "公开版" : "私密版"}`;
      for (const b of booksMeta) versionCounts.set(versionLabel(b), (versionCounts.get(versionLabel(b)) ?? 0) + 1);
      const books = booksMeta.map((b) => {
        const version = versionLabel(b);
        const index = (versionIndexes.get(version) ?? 0) + 1;
        versionIndexes.set(version, index);
        return {
          id: b.id, label: titleCounts.get(b.label)! > 1 ? `${version}${versionCounts.get(version)! > 1 ? ` ${index}` : ""}` : b.label,
          kind: "Book", summary: "",
          words: wordsByGraph.get(b.id) ?? null,
          coverUrl: assetByGraph.get(b.id)?.find(a => a.cover_url)?.cover_url ?? null,
        };
      });
      // 设定只在已连到书上时才进概览，且按被引用次数封顶 500：千书规模下
      // 设定会线性膨胀（每本书几十条），概览层必须守住量级。
      const usageBySetting = new Map<string, number>();
      for (const e of uses) usageBySetting.set(e.target, (usageBySetting.get(e.target) ?? 0) + 1);
      const topSettingIds = new Set([...usageBySetting.entries()]
        .sort((a, b) => b[1] - a[1]).slice(0, 500).map(([id]) => id));
      const nodes = [
        ...authors.map(a => ({ id: a.id, label: a.label, kind: "Author", summary: String(a.summary ?? "") })),
        ...books,
        ...genres.map(g => ({ id: g.id, label: g.label, kind: "Genre", summary: "" })),
        ...settings.filter(s => topSettingIds.has(s.id)).map(s => ({ id: s.id, label: s.label, kind: "Setting", summary: "" })),
      ].filter(n => n.id);
      const nodeIds = new Set(nodes.map(n => n.id));
      const seen = new Set<string>();
      const graphIdsBySlug = new Map<string, string[]>();
      for (const id of readableGraphs) {
        const slug = slugByGraph.get(id)!;
        graphIdsBySlug.set(slug, [...(graphIdsBySlug.get(slug) ?? []), id]);
      }
      const edges = [
        ...writes.flatMap(e => (graphIdsBySlug.get(e.target) ?? []).map(id => ({ ...e, target: id }))),
        ...[...bookGenres, ...uses].flatMap(e => (graphIdsBySlug.get(e.source) ?? []).map(id => ({ ...e, source: id }))),
      ]
        .map((e, i) => ({ id: `kg-${i}`, source: e.source, target: e.target, type: "RELATED" }))
        .filter(e => nodeIds.has(e.source) && nodeIds.has(e.target)
          && !seen.has(`${e.source}|${e.target}`) && seen.add(`${e.source}|${e.target}`));
      console.log(`[tianyan] knowledge overview: ${nodes.length} nodes, ${edges.length} edges`);
      return c.json({ nodes, edges, stats: {
        authors: authors.length, books: books.length, genres: genres.length,
        settings: nodes.filter(n => n.kind === "Setting").length,
      } });
    } catch (error) {
      console.error(`[tianyan] knowledge overview failed: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: { code: "KNOWLEDGE_OVERVIEW_UNAVAILABLE", message: "知识图谱服务暂不可用，请稍后重试。" } }, 503);
    }
  });

  /*
   * 节点详情（点击图谱节点）：完整档案 + 关联关系 + 活动时间线。
   * 与写书侧 /books/:id/node-card/:nodeUuid 同一份图谱读法（getNodeByName +
   * relations + events），但按 graphId 直查——拆书的书没有 bookConfig，
   * node-card 那条路对它永远是空。
   */
  app.get("/api/v1/tianyan/graph/node/:graphId/:name", async (c) => {
    const reference = c.req.param("graphId");
    const gated = await platformSampleGate(c, reference);
    if (gated) return gated;
    const graphId = await contributionGraphId(reference);
    const name = c.req.param("name");
    /* Neo4j Integer（{low,high} 对象）→ JS number；普通 number 原样。 */
    const num = (v: unknown): number | null => {
      if (typeof v === "number") return v;
      if (v && typeof v === "object" && "low" in v) {
        return Number((v as { low: number }).low);
      }
      return null;
    };
    try {
      const engine = await engineForRead();
      const graphProps = await engine.graphBuilder.getNodeByName(graphId, name);
      if (!graphProps) return c.json({ card: null, relations: [], events: [], chapters: [] });
      const uid = typeof graphProps.agent_uid === "string" ? graphProps.agent_uid : "";
      const current = uid ? await readCurrentCharacterProfileForGraph(uid, graphProps) : null;
      const props = current ? { ...current.profile, type: graphProps.type,
        summary: String(current.current.profileExtra?.summary || current.current.bio || current.current.persona || graphProps.summary || "") } : graphProps;
      const payload: Record<string, unknown> = {};
      if (typeof props.attributes === "string") {
        try { payload.attributes = JSON.parse(props.attributes); } catch { payload.attributes = props.attributes; }
      }
      // 数值字段先转成 number（Neo4j Integer 直出 JSON 是 {low,high} 没法看）
      for (const key of ["appearance_count", "first_chapter", "plot_weight"]) {
        const n = num(props[key]);
        if (n !== null && n !== 0) payload[key] = n;
      }
      for (const key of ["persona", "bio", "appearance", "goal", "conflict", "abilities", "relationships", "growth", "behavior", "tier", "type", "summary", "profile", "memory", "growth_timeline", "major_events"]) {
        if (props[key] !== undefined && props[key] !== null && props[key] !== "") {
          payload[key] = typeof props[key] === "string" ? props[key] : JSON.stringify(props[key]);
        }
      }
      // JSON 字符串字段解析成对象，前端结构化展示（对齐 node-card 路由）。
      for (const key of ["persona", "memory", "growth_timeline", "major_events"]) {
        if (typeof payload[key] === "string") {
          try { payload[key] = JSON.parse(payload[key] as string); } catch { /* 非 JSON 保留原文 */ }
        }
      }
      const nodeName = String(graphProps.name ?? name);
      const relations = await engine.graphBuilder.getNodeRelations(graphId, nodeName);
      const events = await engine.graphBuilder.getNodeEvents(graphId, nodeName);
      const chapters = await engine.graphBuilder.getNodeChapters(graphId, nodeName);
      return c.json({
        card: {
          name: String(props.name ?? nodeName),
          ...(uid ? { agentUid: uid } : {}),
          cardType: String(props.type ?? "ENTITY"),
          summary: String(current ? props.summary : props.profile ?? props.summary ?? ""),
          payload: JSON.stringify(payload),
        },
        ...(current ? { agentUid: current.agentUid, profile: current.profile, media: current.media, mediaRef: current.mediaRef } : {}),
        relations,
        events,
        chapters,
      });
    } catch (error) {
      console.error(`[tianyan] graph node ${graphId}/${name} failed: ${error instanceof Error ? error.message : String(error)}`);
      return c.json({ error: { code: "GRAPH_NODE_UNAVAILABLE", message: "节点档案服务暂不可用，请稍后重试。" } }, 503);
    }
  });

  /*
   * 实体档案「AI 补全」——档案薄节点的兜底按钮。
   *
   * 原拆书管线不变：材料稀薄的实体本来就刻意留空（留空是诚实）。这个按钮是
   * 用户显式想看时的单点补全：装配图谱里已有的材料（出场章摘要 + 关系 + 现有
   * 字段）走智能体档案的进化通道 evolveCard——已有字段保住、缺的字段长出来，
   * 生成一次写回图谱，之后永久保存、不再调模型。用户手动发起，不设权重门槛
   * （权重门槛只管拆书时的批量自动生成）。
   */
  app.post("/api/v1/tianyan/graph/:graphId/entity-profile-regen", async (c) => {
    const reference = c.req.param("graphId");
    const gated = await platformSampleGate(c, reference);
    if (gated) return gated;
    const graphId = await contributionGraphId(reference);
    const body = await c.req.json().catch(() => ({})) as { name?: string };
    const entityName = String(body.name ?? "").trim();
    if (!entityName) return c.json({ error: { code: "INVALID_INPUT", message: "缺少实体名。" } }, 400);
    const sync = getAgentSync();
    if (!sync) return c.json({ error: { code: "SERVICE_UNAVAILABLE", message: "档案服务尚未就绪，请稍后重试。" } }, 503);
    try {
      const engine = await engineForRead();
      const matches = await engine.neo4j.executeRead<{ props: Record<string, unknown> }>(
        "MATCH (e:Entity {graph_id:$graphId,name:$name}) RETURN properties(e) AS props LIMIT 2", { graphId, name: entityName });
      if (matches.length > 1) return c.json({ error: { code: "IDENTITY_CONFLICT", message: "存在同名档案，请先核对智能体身份。" } }, 409);
      const props = matches[0]?.props;
      if (!props) return c.json({ error: { code: "NOT_FOUND", message: `图谱里没有「${entityName}」。` } }, 404);
      const toNum = (v: unknown): number | null => {
        if (typeof v === "number") return v;
        if (v && typeof v === "object" && "low" in v) return Number((v as { low: number }).low);
        return null;
      };
      // 材料装配：出场章摘要（有简介的前 10 章，各截 300 字）+ 关系列表。
      // Chapter 按 graph_id 直连（既有口径，rescorePlotWeights 同款）——
      // 老书的 Chapter 不一定挂在 Graph-HAS_CHAPTER 下。
      const chapterRows = await engine.neo4j.executeRead<{ number: unknown; summary: string }>(
        `MATCH (c:Chapter {graph_id: $graphId})-[:FEATURES]->(e:Entity {graph_id: $graphId, name: $name})
         WHERE c.summary IS NOT NULL AND c.summary <> ''
         WITH c ORDER BY c.number LIMIT 10
         RETURN c.number AS number, c.summary AS summary`,
        { graphId, name: entityName },
      );
      const relations = await engine.graphBuilder.getNodeRelations(graphId, entityName);
      const contextParts: string[] = [];
      for (const row of chapterRows) {
        const no = toNum(row.number);
        contextParts.push(`第${no ?? "?"}章：${String(row.summary ?? "").slice(0, 300)}`);
      }
      if (relations.length > 0) {
        contextParts.push(`关联关系：${relations.slice(0, 20).map(r => `${r.direction === "out" ? "→" : "←"}${r.relation} ${r.target}`).join("；")}`);
      }
      const context = contextParts.join("\n");
      const card = await sync.evolveCard(graphId, {
        name: entityName,
        type: String(props.type ?? ""),
        plot_weight: toNum(props.plot_weight) ?? undefined,
        persona: typeof props.persona === "string" ? props.persona : "",
        bio: typeof props.bio === "string" ? props.bio : "",
        summary: typeof props.summary === "string" ? props.summary : "",
      }, context);
      if (!card) {
        return c.json({ regenerated: false, message: "没有生成出更完整的档案：现有材料可能不足，或档案已覆盖全部已知信息。" });
      }
      // 统计权重以图谱现值为准（模型不能给自己提权），只回填画像字段。
      await engine.graphBuilder.writeAgentProfileToGraph(graphId, {
        ...(typeof props.agent_uid === "string" ? { uid: props.agent_uid } : {}),
        name: entityName,
        tier: card.tier, agentType: card.type,
        persona: card.persona, bio: card.bio, appearance: card.appearance,
        goal: card.goal, conflict: card.conflict, abilities: card.abilities,
        relationships: card.relationships, growth: card.growth,
        plotWeight: toNum(props.plot_weight) ?? undefined,
        flowTags: card.flow_tags,
        replaceKnownFields: true,
        profileExtra: { profileSource: "manual-regen", regeneratedAt: new Date().toISOString() },
      });
      return c.json({ regenerated: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("LOGIN_REQUIRED")) {
        return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先登录后再补全档案。" } }, 401);
      }
      console.error(`[tianyan] entity profile regen ${graphId}/${entityName} failed: ${message}`);
      return c.json({ error: { code: "PROFILE_REGEN_FAILED", message: `补全失败：${message}` } }, 502);
    }
  });

  /*
   * 天衍预配置（剧情方向 / 命运风格）：建书前保存，推演时读。
   *
   * **按人存**（user_preference 的 'tianyan' 域）。从前是
   * .skoob/tianyan-preset.json 全局一份：李四改一下剧情方向，张三正在跑的
   * 书就跟着换了走向。
   */
  app.get("/api/v1/tianyan/preset", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ preset: null });
    const preset = await readPreference<Record<string, unknown>>(userId, "tianyan");
    // 没配过时回 null 而不是 {}：前端据此判断「用不用默认值」。
    return c.json({ preset: Object.keys(preset).length > 0 ? preset : null });
  });

  app.put("/api/v1/tianyan/preset", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    try {
      const body = await c.req.json<Record<string, unknown>>();
      await mergePreference(userId, "tianyan", body);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });

  // ── 天衍配置中心:内置模板(presets) ──────────────────────────────
  // 供天眼引擎页「配置中心」展示:剧情方向/智能体类型/金融风格/本体类型/仿真参数。
  // 智能体类型/本体类型锚定统一底层(图谱 Setting——agent-type:*/entity-type:*/relation-type:*),
  // 图谱未就绪时 fallback 内置常量;emoji 是纯 UI 展示资源(唯一真相源在 agent-type-classifier)。
  app.get("/api/v1/tianyan/presets", async (c) => {
    let agentTypes = AGENT_TYPE_DEFS.map((d) => ({
      id: d.typeId,
      label: d.zhLabel,
      emoji: AGENT_TYPE_EMOJI[d.typeId] ?? "•",
      description: `${d.behaviorHint}(权重 ${d.plotWeight})`,
    }));
    try {
      const engine = await engineOf();
      const rows = await engine.graphBuilder.loadSettings({ domain: "concept" });
      const fromGraph = rows
        .filter((s) => s.name.startsWith("agent-type:"))
        .map((s) => {
          const id = s.name.slice("agent-type:".length);
          let parsed: { zhLabel?: string; plotWeight?: number; behaviorHint?: string } = {};
          try { parsed = JSON.parse(s.content) as typeof parsed; } catch { /* 内容非 JSON 用默认 */ }
          return {
            id,
            label: parsed.zhLabel ?? id,
            emoji: AGENT_TYPE_EMOJI[id] ?? "•",
            description: `${parsed.behaviorHint ?? ""}(权重 ${parsed.plotWeight ?? "?"})`.trim(),
          };
        });
      if (fromGraph.length > 0) {
        // 按内置定义顺序重排(图谱返回无序;未在图谱的类型追加末尾)。
        const order = AGENT_TYPE_DEFS.map((d) => d.typeId);
        agentTypes = fromGraph.sort((a, b) => {
          const ia = order.indexOf(a.id);
          const ib = order.indexOf(b.id);
          return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
        });
      }
    } catch {
      // 图谱未就绪:用内置定义。
    }
    return c.json({
      storyDirections: STORY_DIRECTIONS.map((d) => ({ id: d.id, description: d.description, outlineHint: d.outlineHint, suggestedMode: d.suggestedMode, guidance: d.guidance })),
      agentTypes,
      fortuneStyles: [
        { id: "market_maker", label: "做市商", emoji: "⚖️", description: "双边挂单提供流动性,赚价差(恒定市商·AMM)" },
        { id: "speculator", label: "投机者", emoji: "📈", description: "杠杆买入看好的气运方向,气运虹吸发起者" },
        { id: "predator", label: "掠食者", emoji: "🦈", description: "金融虹吸弱者资金/气运,强取豪夺" },
        { id: "investor", label: "投资客", emoji: "💰", description: "花钱积攒器用,现金转化为影响力(商道经商)" },
      ],
      entityTypes: novelEntityTypes(),
      relationTypes: novelRelationTypes(),
      simulationDefaults: {
        rounds: TIANYAN_ROUNDS.baseSimulationRounds,
        platforms: ["twitter"],
      },
    });
  });


  return app;
}

function mkdir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

/** 校验 director 事件类型(未知类型回退 undefined,语义:普通事件)。 */
function normalizeEventType(value: string): EventType | undefined {
  return NOVEL_EVENT_TYPES.includes(value as EventType) ? (value as EventType) : undefined;
}

function loadOutlineEvents(runsRoot: string, id: string): PathEventNode[] {
  const simDir = join(runsRoot, id);
  const historyPath = join(simDir, "director_events_history.json");
  const sourcePath = existsSync(historyPath) ? historyPath : join(simDir, "director_events.json");
  if (!existsSync(sourcePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(sourcePath, "utf-8")) as Array<{
      id?: string;
      event_text?: string;
      event_type?: string;
    }>;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((entry) => entry && typeof entry.event_text === "string" && entry.event_text.trim())
      .map((entry, index) => ({
        id: entry.id || `outline-event-${index + 1}`,
        kind: entry.event_type || "injected_event",
        summary: entry.event_text as string,
        parentWorldEventIds: [],
      }));
  } catch {
    return [];
  }
}
import { contributionGraphId } from "./template-contributions.js";

/** 智能体详情的分身关系（同一张母本卡可以被很多本书二创，各自一条分支）。 */
async function agentLineage(c: Context, agent: { readonly uid: string; readonly profileExtra?: Readonly<Record<string, unknown>> }): Promise<{ lineage?: AgentLineage }> {
  const branch = agent.profileExtra?.branch as AgentLineage["branchOf"] | undefined;
  const candidates = await listAgentBranches(agent.uid).catch(() => []);
  const readable = new Set<string>();
  for (const bookId of new Set(candidates.filter(child => child.origin.startsWith("book:")).map(child => child.origin.slice(5)))) {
    if (!await graphAccessGate(c, bookId)) readable.add(bookId);
  }
  const branches = candidates.filter(child => child.origin.startsWith("book:") && readable.has(child.origin.slice(5)));
  if (!branch && branches.length === 0) return {};
  return {
    lineage: {
      ...(branch?.fromUid ? { branchOf: branch } : {}),
      branches: branches.map((child) => {
        const info = child.profileExtra?.branch as { mode?: string } | undefined;
        return { uid: child.uid, name: child.name, bookId: child.origin.replace(/^book:/u, ""), mode: info?.mode ?? "" };
      }),
    },
  };
}

interface AgentLineage {
  readonly branchOf?: { readonly fromUid: string; readonly fromName: string; readonly fromBook: string; readonly fromTitle: string; readonly mode: string; readonly at: string };
  readonly branches: ReadonlyArray<{ readonly uid: string; readonly name: string; readonly bookId: string; readonly mode: string }>;
}
