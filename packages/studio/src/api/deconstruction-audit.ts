/**
 * 验收师 —— 回读三处事实源，跑门禁，决定这本书能不能转「已拆完成」。
 *
 * 为什么必须回读：那次 1440 章的拆书里，每一步都"成功"了——步骤返回值合 schema、
 * 工作流 353 步全部 confirmed、`workflow.succeeded`。但产出是空的：
 * 图谱里没有 Graph 节点、没有实体、没有边，skill 里 agents 是 0。
 *
 * **没有任何一处在问「东西真的进去了吗」。**
 *
 * 所以这里一条都不采信步骤自述：数字全部来自
 *   - 对象存储（母本 manifest）
 *   - Neo4j（图谱里真正数出来的节点与边）
 *   - Postgres（模板登记）
 *   - 磁盘上发布出来的 skill
 * 然后交给 `auditDeconstruction` 的 18 道确定性断言。
 */
import {
  auditDeconstruction, describeFailure, UnifiedBookSkillSchema, novelSourceRefOf,
  type AuditReport, type DeconstructionFacts,
} from "@skoob/core";
import { hasSource, readSourceManifest, query, queryStrict, readCapabilityFile, readNovelLocator } from "@skoob/core/db";

/** 图谱只读端口（studio 注入 engine.neo4j）。 */
export interface AuditGraphPort {
  executeRead<T>(cypher: string, params?: Record<string, unknown>): Promise<T[]>;
}

interface CountRow { n: { toNumber(): number } | number }
const toNumber = (row: CountRow | undefined): number => {
  const value = row?.n;
  if (typeof value === "number") return value;
  return value?.toNumber?.() ?? 0;
};

/**
 * 这个异常是「图谱连不上」还是「这条查询本身有问题」。
 *
 * 两者的正确处理完全相反，而以前都被当成后者按 0 计，于是 Neo4j 一重启，
 * 验收就把 24 条判据全数成 0，报出一串「内容不达标」——真实原因
 * （连接断了）只在 warn 日志里，结论里一个字都没有。
 */
function isGraphUnreachable(error: unknown): boolean {
  const e = error as { code?: string; name?: string; message?: string };
  const code = e?.code ?? "";
  if (code.includes("ServiceUnavailable") || code.includes("SessionExpired")) return true;
  const name = e?.name ?? "";
  if (name === "Neo4jError" && !code) return false;
  const message = e?.message ?? "";
  return /Connection was closed|Failed to connect|ECONNREFUSED|ECONNRESET|connection acquisition|Pool is closed|not available/i
    .test(message);
}

/** 本次回读里攒下的「连不上」错误；非空就说明这批数字全都不可信。 */
type ReadFailures = string[];

/**
 * 数一个 Cypher 的 count。
 *
 * **查询本身出错**时返回 0 而不是抛：0 会让对应门禁不通过，这正是我们要的
 * 结果——图谱读不到就等于没落地，不该因为读侧异常就跳过验收。
 *
 * **连不上**时另算：记进 `failures`，由调用方整批判定。连不上的时候
 * 「数出来是 0」不代表「图谱里没有」，只代表「这次没数着」，
 * 拿它去判内容不达标是在拿基础设施故障冒充内容问题。
 */
async function count(
  graph: AuditGraphPort, cypher: string, params: Record<string, unknown>,
  failures?: ReadFailures,
): Promise<number> {
  try {
    return toNumber((await graph.executeRead<CountRow>(cypher, params))[0]);
  } catch (error) {
    const message = (error as Error).message;
    if (failures && isGraphUnreachable(error)) {
      failures.push(message);
      console.warn(`[audit] 图谱连不上，这一条无法回读：${message}`);
      return 0;
    }
    console.warn(`[audit] 图谱回读失败（按 0 计）：${message}`);
    return 0;
  }
}

/**
 * 对象存储上的母本章数。
 *
 * 读 manifest，**不数本地目录**：本地是缓存，可能是上一次跑剩下的；
 * 溯源链的事实源在对象存储，分母也必须从那里取。
 */
async function storedChapterCount(slug: string, revision: string): Promise<number> {
  const manifest = await readSourceManifest(slug, revision);
  return manifest?.chapters.length ?? 0;
}

export interface CollectFactsInput {
  readonly root: string;
  readonly slug: string;
  readonly graphId: string;
  readonly sourceRevision: string;
  readonly skillId: string;
  readonly graph: AuditGraphPort;
  /** 索引里应有的章数与卷数（测绘师的产出，用作分母）。 */
  readonly indexChapters: number;
  readonly indexVolumes: number;
  readonly volumesDeclared: boolean;
  /** 拆书抽出的实体数（角色+势力+地点+器物+规则+资源），用作分母。 */
  readonly extractedEntities: number;
  /** 应生成档案的数量（角色+势力）。 */
  readonly expectedProfiles: number;
}

/** 回读三处事实源，拼出门禁的判据。 */
async function collectDeconstructionFactsOnce(
  input: CollectFactsInput,
): Promise<DeconstructionFacts> {
  const { graph, graphId, slug } = input;
  const scope = { graphId };
  /* 这一批回读里的「连不上」错误；非空就整批作废，见下面的判定。 */
  const failures: ReadFailures = [];
  const countWith = (cypher: string, params: Record<string, unknown>) =>
    count(graph, cypher, params, failures);

  const [
    manifestPresent, storedChapters,
    graphNodes, genreCount, styleCount, entityTypes, relationTypes,
    chapterNodes, chapterNodesWithSummary, chaptersUnanalyzable, chaptersWithCast, chaptersWithHook, volumeNodes,
    cycleNodes, chaptersCoveredByCycle, outlineKinds, foreshadowNodes,
    entityNodes, entityRelationEdges, protagonistOutDegree,
    completeProfiles, protagonistComplete,
    skillLocated, assetRow, indexedAssets, mergedAliases,
  ] = await Promise.all([
    hasSource(slug, input.sourceRevision),
    storedChapterCount(slug, input.sourceRevision),
    countWith(`MATCH (g:Graph {graph_id: $graphId}) RETURN count(g) AS n`, scope),
    // 开卷师的两条判据：题材判了没、风格四项齐不齐。
    countWith(`MATCH (g:Graph {graph_id: $graphId})
                  WHERE g.genre IS NOT NULL AND g.genre <> '' RETURN count(g) AS n`, scope),
    countWith(`MATCH (g:Graph {graph_id: $graphId})
                  WHERE g.style IS NOT NULL AND g.style <> '' AND g.style <> '{}'
                  RETURN count(g) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_TYPE]->(t:EntityType) RETURN count(t) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_RELTYPE]->(t:RelationType) RETURN count(t) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter) RETURN count(c) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
                  WHERE c.summary IS NOT NULL AND c.summary <> ''
                    AND (c.card_complete = true OR (c.card_complete IS NULL
                      AND c.hooks IS NOT NULL AND size(c.hooks) > 0 AND (c)-[:FEATURES]->(:Entity)))
                  RETURN count(c) AS n`, scope),
    /* 只有经原文判定的永久容缺参与覆盖；调用失败及未分类旧标记仍是待补章节。
       该计数也进入 completion.skippedChapters，不能把传输失败签成完成回执。 */
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
                  WHERE c.card_unavailable = true
                    AND c.card_unavailable_kind = 'permanent'
                    AND (c.summary IS NULL OR c.summary = '') RETURN count(c) AS n`, scope),
    // 逐章要素的覆盖率：摘要好生成，出场实体与钩子常被模型整批忽略。
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
                  WHERE (c)-[:FEATURES]->(:Entity) RETURN count(DISTINCT c) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
                  WHERE c.hooks IS NOT NULL AND size(c.hooks) > 0
                  RETURN count(c) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_VOLUME]->(v:Volume) RETURN count(v) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true) RETURN count(c) AS n`, scope),
    countWith(`MATCH (cy:Cycle {graph_id: $graphId})-[:COVERS]->(c:Chapter) WHERE coalesce(cy.current,true) RETURN count(DISTINCT c) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_OUTLINE]->(o:Outline)
                  WHERE coalesce(o.current,true) RETURN count(DISTINCT o.kind) AS n`, scope),
    // 伏笔线:0 条要么这本书真没伏笔,要么梳理那一步被截断了——软门禁负责说出来。
    countWith(`MATCH (x:Foreshadow {graph_id: $graphId}) RETURN count(x) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity) RETURN count(e) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(b:Entity {graph_id: $graphId})
                  RETURN count(r) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)
                  WITH a ORDER BY coalesce(a.plot_weight, 0) DESC,
                                  coalesce(a.appearance_count, 0) DESC,
                                  coalesce(a.first_chapter, 999999) ASC,
                                  a.name ASC
                  LIMIT 3
                  OPTIONAL MATCH (a)-[r]->(:Entity {graph_id: $graphId})
                  WITH a, count(r) AS deg
                  RETURN max(deg) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
                  WHERE e.profiled_at IS NOT NULL
                  RETURN count(e) AS n`, scope),
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
                  WITH e ORDER BY coalesce(e.plot_weight, 0) DESC,
                                  coalesce(e.appearance_count, 0) DESC,
                                  coalesce(e.first_chapter, 999999) ASC,
                                  e.name ASC
                  LIMIT 1
                  WHERE e.persona IS NOT NULL AND e.persona <> ''
                    AND e.goal IS NOT NULL AND e.goal <> ''
                    AND e.conflict IS NOT NULL AND e.conflict <> ''
                  RETURN count(e) AS n`, scope),
    skillLocatedAt(input.skillId, slug),
    query<{ graph_id: string | null; blob_key: string | null }>(
      `SELECT graph_id, blob_key FROM asset WHERE type = 'book' AND slug = $1 LIMIT 1`, [slug],
    ),
    // 检索索引里属于这本书的条目数。四个集合都算——图谱有 ≠ 找得到。
    countWith(`MATCH (c:TianwangChunk)
       WHERE c.bookId STARTS WITH $prefix AND coalesce(c.embeddingPending, false) = false
       RETURN count(c) AS n`,
      { prefix: `book:${graphId}:` },
    ).catch(() => 0),
    // 被归并掉的实体数——门禁对账要减掉它，否则「净化」一生效就判失败。
    countWith(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(merged:Entity)
       RETURN sum(CASE WHEN merged.aliases IS NULL THEN 0 ELSE size(merged.aliases) END) AS n`,
      scope,
    ).catch(() => 0),
  ]);

  const markers = await graph.executeRead<{openingStored:boolean;outlineStored:boolean;extractionStored:boolean;worldviewState?:string;expertsState?:string}>(
    `MATCH (g:Graph {graph_id:$graphId}) RETURN g.opening_at IS NOT NULL AS openingStored,
      g.outlining_at IS NOT NULL AS outlineStored, g.extracted_at IS NOT NULL AS extractionStored,
      g.worldview_state AS worldviewState, g.experts_state AS expertsState`,scope)
    .catch((error: unknown) => {
      if (isGraphUnreachable(error)) failures.push((error as Error).message);
      return [];
    });

  /*
   * 图谱连不上就**不出验收结论**。
   *
   * 这里的每个数字都来自图谱。连接断了的时候它们全是 0，而 0 会让二十几道
   * 门禁一起判不通过，结论读起来是「这本书内容不达标」——真实原因
   * （Neo4j 重启了）只躺在 warn 日志里。实测代价：一次容器重启，
   * 拆到一半的书被报成「期望 364 章被循环覆盖，实际 8 个循环覆盖 235 章」，
   * 看上去像模型没干活，其实是数据库不在。
   *
   * 抛出去由调用方按「基础设施故障」处理：可以重试，而不是让人去查内容。
   * 注意这**不是**放宽验收——查询本身出错仍然按 0 计、仍然判不通过，
   * 变的只是「连不上」这一种。
   */
  if (failures.length > 0) {
    const unique = [...new Set(failures)];
    throw new Error(
      `图谱连不上，本次验收作废（${failures.length} 条判据没能回读）：${unique.slice(0, 2).join("；")}`
      + (unique.length > 2 ? ` 等 ${unique.length} 种` : ""),
    );
  }

  return {
    /*
     * `partial` 也算「处理结束」。
     *
     * partial 的含义是：这一关跑完了、已生成的都落了库，只是内容没凑齐
     * （某几份档案模型没写出来、世界观总纲这次没成）。那是内容问题，
     * 不是落库问题——而这道门禁卡的是落库。
     * `pending` 仍然不算：它代表同步/写库真的失败了，重试有意义。
     */
    assetProcessingComplete: markers.length > 0 && [markers[0]?.worldviewState, markers[0]?.expertsState]
      .every(state => state == null || ["ready", "partial", "skipped", "not_applicable"].includes(state)),
    openingStored:markers[0]?.openingStored ?? false,
    outlineStored:markers[0]?.outlineStored ?? false,
    extractionStored:markers[0]?.extractionStored ?? false,
    slug,
    manifestPresent,
    storedChapters,
    indexChapters: input.indexChapters,
    indexVolumes: input.indexVolumes,
    volumesDeclared: input.volumesDeclared,
    graphNodes,
    genreDecided: genreCount > 0,
    styleProfiled: styleCount > 0,
    entityTypes,
    relationTypes,
    chapterNodes,
    chapterNodesWithSummary,
    chaptersUnanalyzable,
    chaptersWithCast,
    chaptersWithHook,
    volumeNodes,
    cycleNodes,
    chaptersCoveredByCycle,
    outlineKinds,
    foreshadowNodes,
    extractedEntities: input.extractedEntities,
    entityNodes,
    entityRelationEdges,
    protagonistOutDegree,
    expectedProfiles: entityNodes,
    completeProfiles,
    registeredProfiles: await queryStrict<{ n: number }>(
      `SELECT count(*)::int AS n FROM agent WHERE origin=$1 AND status='active'
       `, [`book:${graphId}`])
      .then(rows => rows[0]?.n ?? 0).catch(() => 0),
    protagonistProfileComplete: protagonistComplete > 0,
    indexedAssets,
    mergedAliases,
    assetRegistered: assetRow.length > 0,
    assetHasGraphId: Boolean(assetRow[0]?.graph_id),
    assetHasBlobKey: Boolean(assetRow[0]?.blob_key),
    skillLocated,
  };
}

/**
 * 发布出来的 skill 能不能按链接找到这本书：skill → 书记录上的索引目录，
 * 目录里记的 skill 与图谱都得是这一份（读**已落库的产物**，不问内存里的变量）。
 */
async function skillLocatedAt(skillId: string, slug: string): Promise<boolean> {
  try {
    const raw = await readCapabilityFile(skillId, "novel-skill.json");
    if (!raw) return false;
    const skill = UnifiedBookSkillSchema.parse(JSON.parse(raw));
    const ref = novelSourceRefOf(skill);
    const locator = await readNovelLocator(ref.kind, ref.id);
    return Boolean(locator && locator.skill === skillId && locator.graphId === slug && locator.indexRevision === skill.indexRevision);
  } catch {
    return false;
  }
}

export interface AuditOutcome {
  readonly report: AuditReport;
  /** 不通过时的人类可读原因（写进 failed_reason，前端直接显示）。 */
  readonly reason: string;
}

/** 采集 + 判定。通过与否都返回完整报告，供落库与前端渲染。 */
export async function auditDeconstructionRun(
  input: CollectFactsInput,
): Promise<AuditOutcome> {
  const facts = await collectDeconstructionFacts(input);
  const report = auditDeconstruction(facts);
  if (!report.passed) {
    console.warn(
      `[audit]《${input.slug}》验收未通过：`
      + report.hardFailures.map((f) => `${f.title}(期望 ${f.expected}/实际 ${f.actual})`).join("；"),
    );
  }
  return { report, reason: describeFailure(report) };
}

/*
 * 图库/对象存储瞬断自动重试（老板裁决 2026-10-14）：一次网络抖动不该把整本书判失败。
 * 可重试与否**跟着错误本身走**：对象存储层在 sourceStoreError 里按状态码定死 `retryable`
 * 标志（4xx 除 429＝不可重试，429/5xx/网络抖动＝可重试），这里读到什么就是什么。
 * 没带标志的错误（主要是图驱动的连接异常，经上方聚合成「图谱连不上」）才回落到
 * 瞬断正则。不再按「对象存储」这类字样匹配——那会把 403 也当瞬断重试，
 * 一次 AccessDenied 被吞掉、书继续跑到别的关才失败，真实原因没记在发生的那一关。
 */
const TRANSIENT_INFRA = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|ServiceUnavailable|SessionExpired|TransientError|timeout|timed?\s*out|连不上/iu;

export async function collectDeconstructionFacts(input: CollectFactsInput): Promise<DeconstructionFacts> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await collectDeconstructionFactsOnce(input);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      const retryable = (error as { retryable?: unknown } | null)?.retryable;
      if (attempt >= 3 || retryable === false || (retryable !== true && !TRANSIENT_INFRA.test(message))) throw error;
      console.warn(`[拆书·回读] 图谱/存储瞬断，重试 ${attempt}/2：${message.slice(0, 160)}`);
      await new Promise(resolve => setTimeout(resolve, 400 * attempt));
    }
  }
  throw lastError;
}
