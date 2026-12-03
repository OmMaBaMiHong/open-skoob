/**
 * 拆书进度视图 —— 前端读的那一份。
 *
 * 形态是**七位师傅**，不是步骤列表：一本书当前归哪位师傅、他那一关的门禁过没过、
 * 已经往图谱里放进了什么。事实源两处，都是回读来的：
 *
 *   Postgres  `book_catalog`  —— 当前阶段、阶段内进度、失败在哪一关
 *   Neo4j     图谱本身        —— 每位师傅到底产出了什么（章纲多少、实体多少、边多少）
 *
 * 刻意不从"步骤自述"里取任何数字。一位师傅说自己抽了 18 个角色，和图谱里
 * 真有 18 个 Entity，是两回事——这正是之前 353 步全绿却空库的成因。
 * 所以这一页显示的每个数字，都是刚从库里数出来的。
 */
import { BookRealmLaddersSchema } from "@skoob/core";
import { RELATION_CATEGORY_ZH } from "@skoob/core";
import {
  DECONSTRUCTION_MASTERS, DECONSTRUCTION_GATES, runMasterGates,
  type DeconstructionStage, type DeconstructionMasterId, type DeconstructionFacts, type DeconstructionExecution,
} from "@skoob/core";
import { deconstructionCompletedSql, readDeconstructionState, query, queryStrict } from "@skoob/core/db";
import { collectDeconstructionFacts, type AuditGraphPort } from "./deconstruction-audit.js";
import { findPublishedSkillId } from "./deconstruction-record.js";
import { currentIdentity } from "./auth-context.js";
import { DECONSTRUCTION_OWNER_SQL } from "./deconstruction-access.js";
import { entityProfileFields, isRawContextDump } from "./deconstruction-profile-fields.js";
import { assetDisplayLabels, DECONSTRUCTION_GENRE_ZH } from "./deconstruction-labels.js";

/** 师傅在这本书上的状态。 */
export type MasterProgressState = "done" | "active" | "pending" | "failed";

export interface MasterGateView {
  readonly id: string;
  readonly title: string;
  readonly severity: "hard" | "soft";
  readonly ok: boolean;
  readonly expected: string;
  readonly actual: string;
}

/** 一条真实产出。前端直接显示它，不是显示"多少个"。 */
export interface ProducedItem {
  readonly name: string;
  readonly detail?: string;
  /** 角色/势力/地点… 用于分色。 */
  readonly kind?: string;
}

/** 一组产出（「角色」「关系」「逆向大纲」…）。 */
export interface ProducedGroup {
  readonly group: string;
  /** 这一组一共多少条（items 只是前若干条样本）。 */
  readonly total: number;
  readonly items: ReadonlyArray<ProducedItem>;
}

export interface MasterProgressView {
  readonly id: DeconstructionMasterId;
  readonly name: string;
  /** 面向用户的一句话职责（不是工程契约里那句）。 */
  readonly duty: string;
  /** 这一关结束后用户手上多了什么。 */
  readonly delivers: ReadonlyArray<string>;
  readonly position: number;
  readonly stages: ReadonlyArray<DeconstructionStage>;
  readonly state: MasterProgressState;
  /** 这位师傅**实际往图谱里放进了什么**，回读得来。 */
  readonly produced: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  /** 他名下的门禁与判定结果。未跑到的关只列标题，不给判定。 */
  readonly gates: ReadonlyArray<MasterGateView>;
  /**
   * **真实产出内容** —— 不是"抽出 18 个角色"，是「朱慈、林黛玉、薛宝钗…」。
   *
   * 用户问的是"拆出我的主角了吗"，计数回答不了这个问题。每组只取前若干条，
   * 总数在 `total` 里——1440 章的章纲全塞给前端没人看得完。
   */
  readonly samples: ReadonlyArray<ProducedGroup>;
}

export interface DeconstructionView {
  readonly execution?: DeconstructionExecution;
  readonly categories?: ReadonlyArray<AssetCategory>;
  readonly originRemoved?: boolean;
  readonly activityMessage?: string;
  readonly worldviewState?: string;
  readonly expertsState?: string;
  readonly expertsError?: string;
  readonly slug: string;
  readonly title: string;
  readonly stage: DeconstructionStage;
  readonly status: "pending" | "running" | "ready" | "failed";
  readonly stageDone: number;
  readonly stageTotal: number;
  readonly failedStage: string | null;
  readonly failedReason: string | null;
  readonly currentMaster: DeconstructionMasterId | null;
  /** 被用户叫停了。stage 仍停在当前那一关，续跑从这里接着来。 */
  readonly paused: boolean;
  readonly masters: ReadonlyArray<MasterProgressView>;
  readonly agentCount: number;
  /** 这本书拆到现在烧了多少（reportUsage 累计，009 迁移起的列）。 */
  readonly usageTokens: number;
  readonly usageCostUsd: number;
  /** 全书章数与本次已拆范围（011 迁移；null = 历史范围未知，不能据此认定完成）。 */
  readonly bookChapters: number | null;
  readonly scopeChapters: number | null;
  /**
   * 登记为拆不出章纲的章（属主可见；非属主裁成空）。
   *   retryable  模型侧失败，页面「补拆」能再来一次；
   *   permanent  原文无实质内容（防盗章/请假条），不发模型。
   * 只列带标记的章：范围外的章本来就没章纲（部分拆解），不能当漏章；悬空章
   * （批次不满额、既无章纲也无标记）由补拆对账按真实范围发现并补标记后才出现。
   * 老数据只有 card_unavailable 没有 kind，按 retryable 算。
   */
  readonly unavailableChapters?: ReadonlyArray<UnavailableChapterView>;
}

export interface UnavailableChapterView {
  readonly number: number;
  readonly kind: "retryable" | "permanent";
  readonly reason: string;
}

export interface DeconstructionSummaryView {
  readonly slug: string;
  readonly title: string;
  readonly stage: DeconstructionStage;
  readonly status: DeconstructionView["status"];
  readonly stageDone: number;
  readonly stageTotal: number;
  readonly currentMaster: DeconstructionMasterId | null;
  readonly currentMasterName: string | null;
  readonly failedReason: string | null;
  readonly percent: number;
  /**
   * 用户叫停了。stage 不因暂停而改变——所以列表只看 stage 会把
   * 「已暂停」显示成「拆书中」，有人就会以为它还在跑而替它点续跑。
   * 暂停必须是一等可见状态。
   */
  readonly paused: boolean;
  /**
   * 距上次推进的毫秒数（stage_at 到现在）。进程被杀的拆书永远停在
   * 「拆书中」——超过 STALE_STAGE_MS 没动的，前端如实显示「已中断」，
   * 不再伪装成正在跑。
   */
  readonly idleMs: number | null;
  /** 全书章数与本次已拆范围（部分拆解时进度按章节算，不按师傅位次）。 */
  readonly bookChapters: number | null;
  readonly scopeChapters: number | null;
}

export function statusOf(stage: DeconstructionStage): DeconstructionView["status"] {
  if (stage === "ready") return "ready";
  if (stage === "failed") return "failed";
  if (stage === "pending") return "pending";
  return "running";
}

/** 七师里谁在管这个阶段。 */
export function masterOfStage(stage: DeconstructionStage): DeconstructionMasterId | null {
  return DECONSTRUCTION_MASTERS.find((m) => m.stages.includes(stage))?.id ?? null;
}

interface CatalogRow {
  slug: string; title: string; stage: DeconstructionStage; full_completed: boolean;
  stage_done: number | null; stage_total: number | null;
  failed_stage: string | null; failed_reason: string | null;
  updated_at: string | null;
  paused: boolean | null; idle_ms: number | string | null;
  book_chapters: number | null; scope_chapters: number | null;
}

/**
 * 总进度百分比 —— 按**师傅**算，不按阶段算。
 *
 * 阶段有 10 个但师傅只有 7 位（设定师占两个阶段），按阶段算会让
 * 「实体抽完」和「档案生成完」看起来是两段等长的路，而实际上前者几分钟、
 * 后者可能要跑一小时。按师傅算至少和用户看到的轨道是一致的。
 */
export function percentOf(stage: DeconstructionStage): number {
  if (stage === "ready") return 100;
  if (stage === "failed" || stage === "pending") return 0;
  const master = masterOfStage(stage);
  if (!master) return 0;
  const idx = DECONSTRUCTION_MASTERS.findIndex((m) => m.id === master);
  return Math.round((idx / DECONSTRUCTION_MASTERS.length) * 100);
}

/** 当前用户在拆/拆过的书；公开模板走独立目录，不暴露别人的任务。 */
export async function listDeconstructionStates(includeDeleted = false): Promise<ReadonlyArray<DeconstructionSummaryView>> {
  const userId = currentIdentity().userId;
  if (!userId) return [];
  const rows = await queryStrict<CatalogRow>(
    `SELECT slug, title, stage, stage_done, stage_total, failed_stage, failed_reason, updated_at,
            ${deconstructionCompletedSql("bc")} AS full_completed,
            (paused_at IS NOT NULL) AS paused,
            book_chapters, scope_chapters,
            CASE WHEN stage_at IS NULL THEN NULL
                 ELSE EXTRACT(EPOCH FROM (now() - stage_at)) * 1000 END AS idle_ms
       FROM book_catalog bc
      WHERE stage <> 'pending' AND (${DECONSTRUCTION_OWNER_SQL})
        AND ($2::boolean OR NOT EXISTS(SELECT 1 FROM deconstruction_record_lifecycle l
          WHERE l.slug=bc.slug AND (l.deleted_at IS NOT NULL OR l.purge_state IS NOT NULL)))
      ORDER BY updated_at DESC NULLS LAST`,
    [userId, includeDeleted],
  );
  return rows.map((row) => {
    const stage = row.full_completed ? "ready" : row.stage === "ready" ? "auditing" : row.stage;
    const master = masterOfStage(row.stage === "failed" && row.failed_stage
      ? row.failed_stage as DeconstructionStage
      : stage);
    const scope = row.scope_chapters ?? null;
    const book = row.book_chapters ?? null;
    /*
     * 部分拆解的进度按章节算：师傅位次（7/8 ≈ 88%）对一本只拆了
     * 10/1440 章的书是彻头彻尾的误导。章节齐全但资产未收口最多 99%。
     */
    const partial = !row.full_completed && scope !== null && book !== null;
    return {
      slug: row.slug,
      title: row.title,
      stage,
      status: statusOf(stage),
      stageDone: row.stage_done ?? 0,
      stageTotal: row.stage_total ?? 0,
      currentMaster: master,
      currentMasterName: master
        ? DECONSTRUCTION_MASTERS.find((m) => m.id === master)?.name ?? null
        : null,
      failedReason: row.failed_reason,
      percent: partial && book > 0 ? Math.min(99, Math.max(0, Math.round((scope / book) * 100))) : percentOf(stage),
      paused: !row.full_completed && (row.paused === true || row.stage === "ready"),
      idleMs: row.idle_ms === null || row.idle_ms === undefined ? null : Number(row.idle_ms),
      bookChapters: book,
      scopeChapters: scope,
    };
  });
}

/**
 * 每位师傅**实际产出了什么** —— 从回读的事实里挑出这一关该有的数字。
 *
 * 这是这一页最有价值的部分：用户问的是"拆出我的主角了吗"，
 * 不是"第 37 步的状态是什么"。
 */
function producedBy(id: DeconstructionMasterId, f: DeconstructionFacts): ReadonlyArray<{ label: string; value: string }> {
  switch (id) {
    case "archivist":
      return [
        { label: "母本已入对象存储", value: f.manifestPresent ? "是" : "否" },
        { label: "入库章数", value: `${f.storedChapters} 章` },
      ];
    case "cartographer":
      return [
        { label: "索引章数", value: `${f.indexChapters} 章` },
        { label: "识别到卷", value: f.volumesDeclared ? `${f.indexVolumes} 卷` : "未识别到卷结构" },
      ];
    case "ontologist":
      return [
        { label: "图谱节点", value: `${f.graphNodes} 个` },
        { label: "实体类型（受控词表）", value: `${f.entityTypes} 种` },
        { label: "关系类型（受控词表）", value: `${f.relationTypes} 种` },
        { label: "卷骨架", value: `${f.volumeNodes} 卷` },
        { label: "章骨架", value: `${f.chapterNodes} 章` },
      ];
    case "chronicler":
      return [
        { label: "已出章纲", value: `${f.chapterNodesWithSummary} / ${f.chapterNodes} 章` },
      ];
    case "weaver":
      return [
        { label: "叙事单元", value: `${f.cycleNodes} 个` },
        { label: "覆盖章数", value: `${f.chaptersCoveredByCycle} / ${f.chapterNodes} 章` },
        { label: "逆向大纲", value: `${f.outlineKinds} / 5 类` },
      ];
    case "loremaster":
      return [
        { label: "智能体（角色/势力等）", value: `${f.entityNodes} 个` },
        { label: "关系边", value: `${f.entityRelationEdges} 条` },
        { label: "主角关系网", value: `${f.protagonistOutDegree} 条出边` },
        { label: "已存档案", value: `${f.completeProfiles} / ${f.expectedProfiles} 份` },
      ];
    case "auditor":
      return [
        { label: "模板已登记", value: f.assetRegistered ? "是" : "否" },
        { label: "母本已关联", value: f.assetHasBlobKey ? "是" : "否" },
        { label: "Skill 索引目录", value: f.skillLocated === undefined ? "—" : f.skillLocated ? "已登记" : "未登记" },
      ];
    default:
      return [];
  }
}


/** 每组样本取多少条——够看出"拆的是这本书"，又不至于把 1440 章全推给前端。 */
const SAMPLE_LIMIT = 12;

function n(value: unknown): number {
  if (typeof value === "number") return value;
  if (value && typeof (value as { toNumber?: () => number }).toNumber === "function") {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value ?? 0);
}

/** 实体类型的中文名，前端分色分组用。 */
const TYPE_ZH: Readonly<Record<string, string>> = {
  Character: "角色", Organization: "势力", Location: "地图",
  Artifact: "器物", Rule: "规则", Resource: "资源", Event: "事件",
};

/**
 * 从图谱里捞出每位师傅的**真实产出内容**。
 *
 * 这是这一页存在的理由：计数能证明"东西进去了"，但用户想看的是
 * 「拆出来的主角是不是朱慈」。所以每一关都取真实样本，
 * 而不是只给一个数字。
 *
 * 每组限 SAMPLE_LIMIT 条，总数单独给——既看得见内容，又不会把 1440 章
 * 章纲全序列化一遍。
 */
export async function collectSamples(
  graph: AuditGraphPort, graphId: string, id: DeconstructionMasterId,
): Promise<ReadonlyArray<ProducedGroup>> {
  const q = <T,>(cypher: string) => graph.executeRead<T>(cypher, { graphId, limit: SAMPLE_LIMIT });

  switch (id) {
    case "ontologist": {
      const [types, rels, volumes] = await Promise.all([
        q<{ name: string; zh: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_TYPE]->(t:EntityType)
           RETURN t.name AS name, coalesce(t.zh,'') AS zh ORDER BY t.name`),
        q<{ name: string; description: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_RELTYPE]->(t:RelationType)
           RETURN t.name AS name, coalesce(t.description,'') AS description ORDER BY t.name`),
        q<{ name: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_VOLUME]->(v:Volume)
           RETURN v.name AS name ORDER BY coalesce(v.position, 0)`),
      ]);
      return [
        { group: "实体类型（受控词表）", total: types.length,
          items: types.map((t) => ({ name: t.zh || t.name, detail: t.name })) },
        { group: "关系类型（受控词表）", total: rels.length,
          items: rels.map((t) => ({ name: t.name, detail: t.description })) },
        ...(volumes.length ? [{ group: "卷骨架", total: volumes.length,
          items: volumes.map((v) => ({ name: v.name })) }] : []),
      ];
    }

    case "chronicler": {
      const [rows, totalRow] = await Promise.all([
        q<{ number: unknown; title: string; summary: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
           WHERE c.summary IS NOT NULL AND c.summary <> ''
           RETURN c.number AS number, coalesce(c.title,'') AS title, c.summary AS summary
           ORDER BY c.number LIMIT toInteger($limit)`),
        graph.executeRead<{ t: unknown }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
           WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c) AS t`, { graphId }),
      ]);
      return [{
        group: "章纲", total: n(totalRow[0]?.t),
        items: rows.map((r) => ({
          name: `第 ${n(r.number)} 章${r.title ? ` · ${r.title}` : ""}`,
          detail: r.summary,
        })),
      }];
    }

    case "weaver": {
      const [cycles, outlines] = await Promise.all([
        q<{ title: string; summary: string; covers: unknown }>(
          // position 必须一起 RETURN：Cypher 在聚合（count）之后就访问不到 c 了，
          // 写成 ORDER BY c.position 会直接语法错误。
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_CYCLE]->(c:Cycle) WHERE coalesce(c.current,true)
           OPTIONAL MATCH (c)-[:COVERS]->(ch:Chapter)
           RETURN c.title AS title, coalesce(c.summary,'') AS summary,
                  coalesce(c.position, 0) AS position, count(ch) AS covers
           ORDER BY position LIMIT toInteger($limit)`),
        q<{ kind: string; title: string; summary: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_OUTLINE]->(o:Outline) WHERE coalesce(o.current,true)
           RETURN o.kind AS kind, o.title AS title, coalesce(o.summary,'') AS summary
           ORDER BY o.kind LIMIT toInteger($limit)`),
      ]);
      const KIND_ZH: Readonly<Record<string, string>> = {
        "story-engine": "故事引擎", "protagonist-contract": "主角契约",
        "power-ladder": "力量阶梯", "major-thread": "主线", "ending-state": "结局态",
      };
      return [
        { group: "叙事单元", total: cycles.length,
          items: cycles.map((c) => ({
            name: c.title, kind: `${n(c.covers)} 章`, detail: c.summary,
          })) },
        { group: "逆向大纲", total: outlines.length,
          items: outlines.map((o) => ({
            name: o.title, kind: KIND_ZH[o.kind] ?? o.kind, detail: o.summary,
          })) },
      ];
    }

    case "loremaster": {
      const [entities, relations, totalRow] = await Promise.all([
        q<{ name: string; type: string; summary: string; profiled: boolean }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
           RETURN e.name AS name, coalesce(e.type,'') AS type, coalesce(e.summary,'') AS summary,
                  (e.persona IS NOT NULL AND e.persona <> '') AS profiled
           ORDER BY coalesce(e.plot_weight, 0) DESC, e.name LIMIT toInteger($limit)`),
        q<{ a: string; rel: string; rawKind?: string; b: string }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(b:Entity {graph_id: $graphId})
           RETURN a.name AS a, type(r) AS rel, coalesce(r.kind,'') AS rawKind, b.name AS b LIMIT toInteger($limit)`),
        graph.executeRead<{ t: unknown }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity) RETURN count(e) AS t`,
          { graphId }),
      ]);
      const REL_ZH = RELATION_CATEGORY_ZH;
      return [
        { group: "智能体", total: n(totalRow[0]?.t),
          items: entities.map((e) => ({
            name: e.name,
            kind: TYPE_ZH[e.type] ?? e.type,
            detail: (e.profiled ? "" : "（档案未生成）") + e.summary,
          })) },
        { group: "关系网", total: relations.length,
          items: relations.map((r) => ({
            name: `${r.a} → ${r.b}`, kind: r.rawKind || REL_ZH[r.rel] || r.rel,
          })) },
      ];
    }

    default:
      return [];
  }
}

export interface ReadDeconstructionInput {
  readonly includeAssets?: boolean;
  readonly assetChapterCount?: number;
  readonly slug: string;
  readonly graph: AuditGraphPort;
  readonly root: string;
  readonly sourceRevision: string;
  readonly indexChapters: number;
  readonly indexVolumes: number;
  readonly volumesDeclared: boolean;
}

/**
 * 一本书的完整拆书视图。
 *
 * 会真去 Neo4j 数一遍——比列表页贵，但这一页要回答的是「东西到底进去了没有」，
 * 便宜的答案（读步骤自述）恰恰是不可信的那个。
 */
/**
 * 平台内置已拆样本的合成视图。
 *
 * 无限恐怖这类样本：拆书产物（skill 资产 + 图谱）在库，但没有工作流记录
 * （book_catalog 的 ready 硬约束要求母本 blob 俱全，老样本正文已丢失）。
 * readDeconstructionDetail 会返回 null，详情页就整个 404——这里按
 * 「八师全部完工」合成一份视图，让图谱 / 资产 / 问答照常渲染。
 * 只在没有真实工作流记录时才用，真拆任务永远走真实状态。
 */
export function synthesizePlatformDeconstructionView(slug: string, title: string): DeconstructionView {
  const masters = DECONSTRUCTION_MASTERS.map((m, position) => ({
    id: m.id,
    name: m.name,
    duty: m.display.duty,
    delivers: m.display.delivers,
    position,
    stages: m.stages,
    state: "done" as const,
    produced: [],
    gates: [],
    samples: [],
  }));
  // stage 直接给 "ready"——验收师的 stages 末位是 "failed"，取末位会让页面显示成「拆书失败」。
  const stageTotal = DECONSTRUCTION_MASTERS.reduce((n, m) => n + m.stages.length, 0);
  return {
    slug,
    title,
    stage: "ready",
    status: "ready",
    stageDone: stageTotal,
    stageTotal,
    failedStage: null,
    failedReason: null,
    currentMaster: null,
    paused: false,
    masters,
    agentCount: 0,
    usageTokens: 0,
    usageCostUsd: 0,
    bookChapters: null,
    scopeChapters: null,
  };
}

export async function readDeconstructionDetail(
  input: ReadDeconstructionInput,
): Promise<DeconstructionView | null> {
  const state = await readDeconstructionState(input.slug);
  if (!state) return null;
  const stage = state.hasCompleted ? "ready" : state.stage;
  const effectiveStage = stage === "failed" && state.failedStage
    ? state.failedStage as DeconstructionStage
    : stage;
  const facts = { ...await collectDeconstructionFacts({
    graph: input.graph,
    graphId: input.slug,
    slug: input.slug,
    root: input.root,
    // 专家团计数按已发布 skill 的真实目录读（novel-source-…），slug 只是兜底。
    skillId: (await findPublishedSkillId(input.root, input.slug)) ?? input.slug,
    sourceRevision: input.sourceRevision,
    indexChapters: input.indexChapters,
    indexVolumes: input.indexVolumes,
    volumesDeclared: input.volumesDeclared,
    extractedEntities: 0,
    expectedProfiles: 0,
  }), analysisChapters: effectiveStage === "chaptering" && (state.stageTotal ?? 0) > 0
    ? state.stageTotal!
    : state.scopeChapters ?? input.indexChapters };

  const [activity] = await input.graph.executeRead<{ message?: string; chars?: unknown }>(
    `MATCH (g:Graph {graph_id:$graphId}) RETURN g.activity_message AS message,
      CASE WHEN g.stream_at >= g.activity_at THEN coalesce(g.stream_chars,0) ELSE 0 END AS chars`, { graphId: input.slug });
  const currentMaster = masterOfStage(effectiveStage);

  const currentPosition = currentMaster
    ? DECONSTRUCTION_MASTERS.findIndex((m) => m.id === currentMaster)
    : -1;

  const masters = DECONSTRUCTION_MASTERS.map((master, position) => {
    /*
     * 用**位次**判先后，不用 stage 排名。
     *
     * 验收师的 stages 是 ["auditing","ready","failed"]，取末位算出来是 "failed"，
     * 而 failed 不在 STAGE_ORDER 里、rank 落成 0——于是它排在所有人前面，
     * 一本卡在设定师的书会把验收师显示成「已完成」。位次是 masters.ts 里
     * 声明的流水线顺序，不会有这种歧义。
     */
    let progressState: MasterProgressState;
    if (stage === "failed" && master.id === currentMaster) progressState = "failed";
    else if (stage === "ready") progressState = "done";
    else if (currentPosition >= 0 && position < currentPosition) progressState = "done";
    else if (master.id === currentMaster) progressState = "active";
    else progressState = "pending";

    // 还没轮到的师傅不给门禁判定——那时候数字全是 0，标成"未通过"是误导。
    const reached = progressState !== "pending";
    // 优先核对已保存名册；旧来源无名册计数时按图谱事实展示，提取回执状态独立保留。
    const gates: ReadonlyArray<MasterGateView> = reached
      ? runMasterGates(master.id, { ...facts, extractedEntities: state.agentCount > 0 ? state.agentCount : facts.entityNodes }).map((g) => ({
          id: g.id, title: g.title, severity: g.severity,
          ok: g.ok, expected: g.expected, actual: g.actual,
        }))
      : DECONSTRUCTION_GATES.filter((g) => g.master === master.id).map((g) => ({
          id: g.id, title: g.title, severity: g.severity,
          ok: false, expected: "—", actual: "尚未执行",
        }));

    return {
      id: master.id,
      name: master.name,
      // C 端读的是 display 那套。工程契约（duty/outputs/rules）留给实现与模型，
      // 「先在 Postgres 立模板户口」不该出现在用户面前。
      duty: master.display.duty,
      delivers: master.display.delivers,
      position,
      stages: master.stages,
      state: progressState,
      produced: reached ? producedBy(master.id, facts) : [],
      gates,
      samples: [] as ReadonlyArray<ProducedGroup>,
    };
  });

  /*
   * 真实产出内容单独捞一轮。
   *
   * 只给"已经轮到过"的师傅捞——没跑到的关查出来必然是空，白付几条 Cypher。
   * 并发发出去：七位师傅之间没有依赖，串行等于把一页的加载时间乘以七。
   */
  const [sampled, expertRows, categories, unavailableRows] = await Promise.all([Promise.all(masters.map(async (m) => {
    if (m.state === "pending") return m;
    /*
     * 查内容失败不该让整页 500——但也不能像原先那样静默吞掉。
     *
     * 实测教训：`LIMIT $limit` 传 JS number 过驱动是 float，Neo4j 报
     * 「'12.0' is not a valid value」，而 catch 把它咽了，页面上只是
     * 少了几块内容，后端一声不吭。查了半天才找到。
     */
    const samples = await collectSamples(input.graph, input.slug, m.id).catch((error: unknown) => {
      console.warn(`[拆书视图] ${input.slug} 的「${m.name}」产出查询失败：${(error as Error).message}`);
      return [];
    });
    return { ...m, samples };
  })),

  input.graph.executeRead<{ state?: string; error?: string; worldviewState?: string }>(
    `MATCH (g:Graph {graph_id:$graphId}) RETURN g.experts_state AS state, g.experts_error AS error, g.worldview_state AS worldviewState`,
    { graphId: input.slug },
  ),
  input.includeAssets ? listAssetCategories(input.graph, input.slug, input.assetChapterCount, facts) : undefined,
  // 登记为拆不出的章连同原因一起捞出来：页面要列章号与原因，并据此决定显不显示「补拆」。
  // 只认标记：范围外的章没章纲是部分拆解的常态，不是漏章。
  input.graph.executeRead<{ number: unknown; kind: unknown; reason: unknown }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
     WHERE c.card_unavailable = true AND (c.summary IS NULL OR c.summary = '')
     RETURN c.number AS number, c.card_unavailable_kind AS kind, coalesce(c.card_unavailable_reason,'') AS reason
     ORDER BY c.number`, { graphId: input.slug },
  ).catch((error: unknown): Array<{ number: unknown; kind: unknown; reason: unknown }> => {
    console.warn(`[拆书视图] ${input.slug} 漏章清单查询失败：${(error as Error).message}`);
    return [];
  })]);
  const unavailableChapters = unavailableRows.flatMap<UnavailableChapterView>((row) => {
    const number = n(row.number);
    if (!Number.isFinite(number) || number <= 0) return [];
    return [{ number, kind: row.kind === "permanent" ? "permanent" : "retryable",
      reason: typeof row.reason === "string" ? row.reason : "" }];
  });
  return {
    ...(categories ? { categories } : {}),
    unavailableChapters,
    worldviewState: expertRows[0]?.worldviewState,
    expertsState: expertRows[0]?.state,
    expertsError: expertRows[0]?.error,
    activityMessage: activity?.message ? `${activity.message}${n(activity.chars) > 0 ? ` · 模型已返回 ${n(activity.chars)} 字符` : ""}` : undefined,
    slug: state.slug,
    title: state.title,
    stage,
    status: statusOf(stage),
    stageDone: state.stageDone ?? 0,
    stageTotal: state.stageTotal ?? 0,
    failedStage: state.failedStage ?? null,
    failedReason: state.failedReason ?? null,
    currentMaster,
    paused: state.paused,
    masters: sampled,
    agentCount: state.agentCount,
    usageTokens: state.usageTokens,
    usageCostUsd: state.usageCostUsd,
    bookChapters: state.bookChapters,
    scopeChapters: state.scopeChapters,
  };
}

/* ══════════════════════════ 资产浏览 ══════════════════════════ */

/**
 * 左栏的资产目录 —— 这本书拆出了哪些类别、各多少条。
 *
 * 与 `samples` 的区别：samples 是「每位师傅顺带给几条样本」，这里是
 * 「这本书总共拆出了什么」，按资产类别组织，供用户点进去逐类翻。
 */
export interface AssetCategory {
  readonly kind: string;
  readonly label: string;
  readonly count: number;
  /** 归到哪一组（左栏分组标题）。 */
  readonly group: string;
  /** 一句话说明这是什么——用户不一定知道「叙事单元」是啥。 */
  readonly hint: string;
}

/**
 * 小说要素目录 —— 左栏铺的就是这个。
 *
 * **这里刻意不列七位师傅。** 师傅是我们的流水线机器（入库、测绘、本体…），
 * 属于工程编排，已经在顶部轨道上；用户打开这一页想看的是**小说本身有什么**：
 * 角色、设定、大纲、章纲、钩子、伏笔。把师傅再抄一遍到左栏，既重复又答非所问。
 *
 * 目录是**固定的**，产出为 0 也列出来（显示「待产出」）。理由和写书那边的
 * 「已铸档案」一样：用户要先知道拆完能拿到什么，才谈得上等待；
 * 只列已产出的，页面在开头几分钟是空的，看不出这趟会给什么。
 */
const ELEMENT_CATALOG: ReadonlyArray<{
  kind: string; label: string; group: string; hint: string;
}> = [
  /* 开篇定调排最前：开卷师只读 3 章就出结果，是**最早能看到的东西**。
     故事骨架那几项要等全书读完才有，中间那段时间总得让用户看到点什么。 */
  { kind: "opening", group: "世界观", label: "这是一本什么书",
    hint: "题材、风格、世界底子、金手指；拆完全书后升级为世界观总纲" },
  /* 境界天梯：一级一级往上爬的路线（修为境界、异能等级、聚落规模…），天梯师在全书收口时提炼。
     写书按它排突破节点，二创按模式继承。天梯师上线前拆完的书可以在这里补提炼。 */
  { kind: "realm-ladder", group: "世界观", label: "境界天梯",
    hint: "战斗 / 修炼 / 升级体系：有哪几级、每级能做到什么、怎么突破、代价，主角每卷爬到哪一级" },
  { kind: "writing-knowledge", group: "写法与分类", label: "本书写法库",
    hint: "题材、文风、钩子与设定分类，保留本书具体用法和来源章节" },

  /* 开篇写法排在最前：开卷师只读 3 章就出结果，是**最早能看到的东西**。
     注意它是**记录**不是**评级**：不给分数、不判合格，书里没有的项直接不出现。
     原来那版按网文投稿标准逐条打钩（前 300 字冲突、500 字内主角出场），
     遇到不按这套写的书会显示成「0 分 · 开篇有硬伤」——那是编出来的负面结论。 */
  { kind: "golden-three", group: "开篇写法", label: "开篇写法",
    hint: "前三章具体是怎么写的：读者被什么留住、主角怎么亮相、信息怎么铺开。如实记录，不打分；这本书没有的不列" },

  /* 「大纲」单列一组。它以前叫「创作骨架」挤在故事骨架组里，用户在左栏
     找不到「大纲」——名字不是它实际是什么（逆向大纲：从成书倒推出的五类结论）。 */
  { kind: "outlines", group: "大纲", label: "逆向大纲",
    hint: "从全书提取的结构、写法与新发现" },
  { kind: "volumes", group: "故事骨架", label: "卷纲", hint: "已完成分段的卷级汇总" },
  { kind: "cycles", group: "故事骨架", label: "循环与候选骨架",
    hint: "每个循环一个完整故事：目标、冲突、起止状态、高潮、结算、钩子" },
  { kind: "foreshadows", group: "故事骨架", label: "伏笔",
    hint: "埋在哪、抖开没有——二创接着写时最该继承的" },

  { kind: "entity:Character", group: "人物与设定", label: "角色智能体",
    hint: "保留原书实际呈现的档案，用于后续创作" },
  { kind: "entity:Organization", group: "人物与设定", label: "势力",
    hint: "门派、宗族、国家、组织" },
  { kind: "relations", group: "人物与设定", label: "关系网",
    hint: "谁和谁是什么关系，成边不成属性" },
  { kind: "entity:Location", group: "人物与设定", label: "地图",
    hint: "地理与空间场所——这本书的版图：山峰、宫殿、岛屿" },
  { kind: "entity:Artifact", group: "人物与设定", label: "器物",
    hint: "法宝、兵器、典籍等关键物品" },
  { kind: "entity:Rule", group: "人物与设定", label: "世界规则",
    hint: "世界运行的硬规则与体系" },
  { kind: "entity:Resource", group: "人物与设定", label: "资源",
    hint: "钱粮、兵马、人脉这类可消耗的东西" },

  /* 章节走**目录**，不拆成「章纲/钩子/事件」三个平铺列表。
     按要素分类看着整齐，读起来却是散的：用户想知道的是「第 12 章里发生了什么、
     留了什么钩子」，而不是「全书所有钩子排成一列」。按目录来，一章的东西聚在一起。 */
  { kind: "chapters", group: "章节", label: "章节目录",
    hint: "逐章：摘要、钩子、关键事件、情绪、伏笔" },

  /* 平铺列表和章节目录**都要留**，两个受众不同：
   *   章节目录  给人读——想知道「第 12 章发生了什么、留了什么钩子」
   *   平铺列表  给人浏览全书要素分布；智能体先读书级大纲，再按剧情检索相关要素
   * 二选一都会得罪一边。 */
  { kind: "hooks", group: "全书要素（二创用）", label: "全书钩子",
    hint: "所有章末钩子排成一列，看得出这本书靠什么钩人" },
  { kind: "events", group: "全书要素（二创用）", label: "全书事件流",
    hint: "逐章抽出的关键事件，连起来就是情节主干" },
];

const CURRENT_CYCLES = `MATCH (c {graph_id:$graphId}) WHERE coalesce(c.current,true) AND (c:Cycle OR (c:CyclePlan AND NOT EXISTS { MATCH (done:Cycle {graph_id:$graphId, cycle_id:c.cycle_id}) WHERE coalesce(done.current,true) }))`;

const CURRENT_OUTLINES = `CALL () {
  MATCH (o:Outline {graph_id:$graphId})
  WHERE coalesce(o.current,true)
  RETURN o
  UNION ALL
  WITH NOT EXISTS {
    MATCH (final:Outline {graph_id:$graphId}) WHERE coalesce(final.current,true)
  } AS useDrafts
  WHERE useDrafts
  OPTIONAL MATCH (v:OutlineDraft {graph_id:$graphId, kind:'卷纲草稿'})
  WHERE coalesce(v.current,true)
  WITH useDrafts, collect([v.chapter_start,v.chapter_end]) AS volumeRanges
  MATCH (o:OutlineDraft {graph_id:$graphId})
  WHERE coalesce(o.current,true) AND (o.kind <> '章纲材料' OR NOT any(range IN volumeRanges
    WHERE coalesce(range[0] <= o.chapter_start AND range[1] >= o.chapter_end,false)))
  RETURN o
}`;

export async function listAssetCategories(
  graph: AuditGraphPort, graphId: string, chapterCount?: number,
  facts?: Pick<DeconstructionFacts, "entityRelationEdges" | "genreDecided">,
): Promise<ReadonlyArray<AssetCategory>> {
  const one = async (cypher: string): Promise<number> => {
    const rows = await graph.executeRead<{ n: unknown }>(cypher, { graphId });
    return n(rows[0]?.n);
  };
  const [entityTypes, chapters, cycles, outlines, edges, foreshadows, goldenThree, hooks, events, volumes, openingDone, realmLadderTiers, writingKnowledge] = await Promise.all([
    graph.executeRead<{ type: string; n: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
       RETURN coalesce(e.type,'Other') AS type, count(e) AS n`, { graphId }),
    chapterCount ?? one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c) AS n`),
    one(`${CURRENT_CYCLES} RETURN count(c) AS n`),
    one(`${CURRENT_OUTLINES} RETURN count(o) AS n`),
    facts ? Promise.resolve(facts.entityRelationEdges) : one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(:Entity {graph_id: $graphId})
         RETURN count(r) AS n`),
    one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_FORESHADOW]->(f:Foreshadow) RETURN count(f) AS n`),
    one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree) RETURN count(t) AS n`),
    one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.hooks IS NOT NULL RETURN sum(size(c.hooks)) AS n`),
    one(`MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.events IS NOT NULL RETURN sum(size(c.events)) AS n`),
    one(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ARC]->(v:Arc) WHERE coalesce(v.current,true) RETURN count(v) AS n`),
    facts ? Number(facts.genreDecided) : one(`MATCH (g:Graph {graph_id: $graphId}) WHERE g.genre IS NOT NULL AND g.genre <> ''
         RETURN count(g) AS n`),
    one(`MATCH (g:Graph {graph_id: $graphId}) WHERE coalesce(g.realm_ladder,'') <> '' RETURN 1 AS n`),
    // 写法库是汇总页，计汇总表，不计原始观察。
    one(`MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
      WHERE o.source_revision = g.writing_source_revision
        AND o.dimension IN ['hook','rhythm','climax','setting-type','signature-line']
      WITH count(DISTINCT o.dimension) AS dims
      RETURN CASE WHEN dims > 0 THEN dims + 1 ELSE 0 END AS n`),
  ]);

  const byType = new Map(entityTypes.map(row => [row.type, n(row.n)]));
  const counts: Readonly<Record<string, number>> = {
    "realm-ladder": realmLadderTiers,
    opening: openingDone, outlines, cycles, volumes, foreshadows,
    relations: edges, chapters, hooks, events,
    "golden-three": goldenThree,
    "writing-knowledge": writingKnowledge + (edges > 0 ? 1 : 0),
  };

  const catalog = [...ELEMENT_CATALOG];
  const known = new Set(catalog.map(entry => entry.kind));
  for (const [type, count] of byType) {
    if (count > 0 && !known.has(`entity:${type}`)) catalog.push({ kind: `entity:${type}`, group: "人物与设定", label: type, hint: "从本书提取的设定类型" });
  }
  return catalog.map((entry) => ({
    ...entry,
    count: entry.kind.startsWith("entity:")
      ? byType.get(entry.kind.slice("entity:".length)) ?? 0
      : counts[entry.kind] ?? 0,
  }));
}

/** 一条资产的完整内容（点开左栏某一类之后，中间铺的就是这个）。 */
export interface AssetItem {
  readonly chapterNumber?: number;
  readonly id: string;
  readonly entityId?: string;
  readonly name: string;
  readonly kind?: string;
  readonly labelCode?: string;
  readonly dimension?: string;
  readonly displayName?: { readonly zh: string; readonly en: string };
  readonly displayKind?: { readonly zh: string; readonly en: string };
  readonly summary?: string;
  /** 智能体档案的 14 字段等，键值直接铺。 */
  readonly fields?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  /** 汇总类内容用表格呈现（写法分布、逐章开篇手法），前端直接铺开，不用再点展开。 */
  readonly table?: { readonly columns: ReadonlyArray<string>; readonly rows: ReadonlyArray<ReadonlyArray<string>> };
}

function outlinePayloadFields(value: unknown): Array<{ label: string; value: string }> {
  let payload: unknown = value;
  if (payload === null || payload === undefined || payload === "") return [];
  if (typeof payload === "string") {
    try { payload = JSON.parse(payload) as unknown; }
    catch { throw new Error("逆向大纲 payload_json 格式损坏，无法完整读取。"); }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("逆向大纲 payload_json 不是对象，无法完整读取。");
  }
  const omitted = new Set([
    "id", "outlineid", "kind", "type", "title", "summary", "evidencenodeids", "evidencerefs",
    "sourcepath", "startoffset", "endoffset", "contentsha256", "goldenlines", "openingline",
  ]);
  return Object.entries(payload as Record<string, unknown>).flatMap(([key, entry]) => {
    if (omitted.has(key.toLowerCase()) || /(?:rawtext|originaltext|sourcetext|excerpt|quote)$/iu.test(key)
      || entry === null || entry === undefined) return [];
    const serialized = typeof entry === "string" ? entry : JSON.stringify(entry);
    return serialized ? [{ label: key, value: serialized }] : [];
  });
}

/** 关系类别中文名：固定表（relation-categories）为准。 */
const REL_ZH: Readonly<Record<string, string>> = RELATION_CATEGORY_ZH;
const OUTLINE_ZH: Readonly<Record<string, string>> = {
  "story-engine": "故事引擎", "protagonist-contract": "主角契约",
  "power-ladder": "力量阶梯", "major-thread": "主线", "ending-state": "结局态",
};

/** 旧版开篇报告的分析投影；写作调用方可排除原句钩子。 */
export function legacyOpeningObservations(report: Record<string, unknown>, options: { readonly includeSourceQuotes?: boolean } = {}): Array<Record<string, unknown>> {
  const asRecord = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const text = (v: unknown): string => {
    if (typeof v !== "string") return "";
    const trimmed = v.trim();
    // 模型偶尔回布尔字面量——它对读报告的人没有任何信息量，等同于没答。
    return trimmed === "true" || trimmed === "false" ? "" : trimmed;
  };
  const c1 = asRecord(report.chapter1), c2 = asRecord(report.chapter2), c3 = asRecord(report.chapter3);
  const out: Array<Record<string, unknown>> = [];
  const push = (dimension: string, finding: string, chapter: number, extra: Record<string, unknown> = {}): void => {
    if (finding) out.push({ dimension, finding, chapter, ...extra });
  };
  const position = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const hook = options.includeSourceQuotes === false ? "" : text(c1.hookText);
  if (hook) push("首个钩子", hook, 1, { position: position(c1.hookPosition) });
  push("主角第一印象", text(c1.protagonistImpression), 1, { position: position(c1.protagonistAppearAt) });
  push("人设反差", text(c1.personaContrast), 1);
  push("代入感设计", text(c1.immersionDesign), 1);
  const INFO_ZH: Readonly<Record<string, string>> = {
    light: "轻，留白充分", moderate: "适中", overload: "偏密，开篇铺设定较多",
  };
  const info = text(c1.infoLoad);
  push("信息密度", INFO_ZH[info] ?? info, 1);
  push("金手指亮相", text(c1.goldFingerShown), 1);
  const endHook1 = text(c1.endHook);
  if (endHook1) push("章末钩子", `${text(c1.endHookType) ? `【${text(c1.endHookType)}】` : ""}${endHook1}`, 1);
  /* conflictWithin300 / hookPosition 的布尔与 -1 不转：它们是默认值，不是观察。 */

  push("人设怎么立的", text(c2.personaEstablished), 2);
  push("目标与动力", text(c2.goalStated), 2);
  push("新障碍", text(c2.newObstacle), 2);
  push("章末钩子", text(c2.endHook), 2);

  push("金手指/主线切入", text(c3.goldFingerOrMainline), 3);
  push("主角优势展现", text(c3.advantageShown), 3);
  push("牵动主线的悬念", text(c3.mainlineHook), 3);
  return out;
}

function chapterAssetName(number: number, title = ""): string {
  if (!title) return `第 ${number} 章`;
  return /^\s*(?:第.+[章回]|chapter\s+\d+)/iu.test(title) ? title : `第 ${number} 章 · ${title}`;
}

/** 翻一整类资产。分页靠 offset —— 1440 章不可能一次全给。 */
export async function readAssetPage(
  graph: AuditGraphPort, graphId: string, kind: string, offset = 0, limit = 50,
  catalog?: readonly { number: number; title: string }[],
  chapterScope: "catalog" | "analyzed" = "catalog",
): Promise<{ readonly items: ReadonlyArray<AssetItem>; readonly total: number }> {
  const params = { graphId, offset, limit };

  if (kind === "realm-ladder") {
    const [row] = await graph.executeRead<{ json: unknown; state: unknown; error: unknown }>(
      `MATCH (g:Graph {graph_id: $graphId})
       RETURN coalesce(g.realm_ladder,'') AS json, coalesce(g.realm_ladder_state,'') AS state, coalesce(g.realm_ladder_error,'') AS error LIMIT 1`,
      { graphId },
    );
    const items = realmLadderItems(String(row?.json ?? ""), String(row?.state ?? ""), String(row?.error ?? ""));
    return { items, total: items.length };
  }

  if (kind === "writing-knowledge") {
    /*
     * 写法库是**汇总**，不是逐条平铺：一本书几万条写法观察（每章的钩子、节奏、出场分类、
     * 内部字段…），原样列出来谁也读不了。按维度聚合成表：出现多少次、首见在哪章、举一例。
     * 内部维度（asset-kind / asset-field：拆书自己的记账）不给读者看。
     */
    const items = await writingKnowledgeSummary(graph, graphId);
    return { items, total: items.length };
  }

  if (kind.startsWith("entity:")) {
    const type = kind.slice("entity:".length);
    const [rows, totalRow] = await Promise.all([
      graph.executeRead<Record<string, unknown>>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity {type: $type})
         RETURN e.name AS name, coalesce(e.summary,'') AS summary,
                coalesce(e.persona,'') AS persona, coalesce(e.goal,'') AS goal,
                coalesce(e.conflict,'') AS conflict, coalesce(e.abilities,'') AS abilities,
                coalesce(e.profile_extra,'{}') AS extra, coalesce(e.type_label,'') AS typeLabel,
                coalesce(e.entity_uid,e.entity_id,elementId(e)) AS entityId,
                e.plot_weight AS plotWeight, e.flow_tags AS flowTags,
                e.appearance AS appearance, e.bio AS bio, e.relationships AS relationships, e.growth AS growth
         ORDER BY coalesce(e.plot_weight,0) DESC, e.name, coalesce(e.entity_uid,e.entity_id,elementId(e))
         SKIP toInteger($offset) LIMIT toInteger($limit)`,
        { ...params, type },
      ),
      graph.executeRead<{ n: unknown }>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity {type: $type})
         RETURN count(e) AS n`, { graphId, type },
      ),
    ]);
    return {
      total: n(totalRow[0]?.n),
      items: rows.map((r) => {
        const filled = entityProfileFields({...r, ...(r.plotWeight == null ? {} : {plotWeight: n(r.plotWeight)})});
        /* 档案没生成也不能只给个名字——如实标出来，点得开、看得到状态。 */
        if (filled.length === 0) {
          filled.push({ label: "档案状态", value: "档案未生成——设定师还没跑到，或生成时模型未返回。" });
        }
        return {
          id: String(r.name), entityId: String(r.entityId ?? ""), name: String(r.name), kind: String(r.typeLabel ?? "") || TYPE_ZH[type] || type,
          summary: isRawContextDump(String(r.summary ?? "")) ? "" : String(r.summary ?? ""),
          fields: filled,
        };
      }),
    };
  }

  if (kind === "relations") {
    /*
     * 关系也要能点开看详情：一条边不只是「A → B · 结盟」，
     * 展开给两端的简介与关系说明——点了没反应是用户点名过的问题。
    */
    const rows = await graph.executeRead<{
      relationId: string; a: string; rel: string; rawKind?: string; b: string; summary: string;
      aSummary: string; bSummary: string; aType: string; bType: string;
    }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(b:Entity {graph_id: $graphId})
       RETURN toString(coalesce(r.rel_id,r.id,elementId(r))) AS relationId,
              a.name AS a, type(r) AS rel, coalesce(r.kind,'') AS rawKind, b.name AS b, coalesce(r.summary,'') AS summary,
              coalesce(a.summary,'') AS aSummary, coalesce(b.summary,'') AS bSummary,
              coalesce(a.type,'') AS aType, coalesce(b.type,'') AS bType
       ORDER BY a.name, type(r), b.name, coalesce(r.rel_id,r.id,elementId(r))
       SKIP toInteger($offset) LIMIT toInteger($limit)`, params,
    );
    const totalRow = await graph.executeRead<{ n: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(:Entity {graph_id: $graphId})
       RETURN count(r) AS n`, { graphId },
    );
    return {
      total: n(totalRow[0]?.n),
      items: rows.map((r) => ({
        id: r.relationId,
        name: `${r.a} → ${r.b}`,
        kind: r.rawKind || REL_ZH[r.rel] || r.rel,
        summary: r.summary,
        fields: [
          { label: `${r.a}${r.aType ? `（${TYPE_ZH[r.aType] ?? r.aType}）` : ""}`, value: r.aSummary },
          { label: `${r.b}${r.bType ? `（${TYPE_ZH[r.bType] ?? r.bType}）` : ""}`, value: r.bSummary },
          { label: "关系说明", value: r.summary },
        ].filter((f) => f.value),
      })),
    };
  }

  if (kind === "outlines") {
    const rows = await graph.executeRead<{ id: string; kind: string; title: string; summary: string; payloadJson: unknown }>(
      `${CURRENT_OUTLINES}
       RETURN coalesce(o.outline_id, elementId(o)) AS id,
              CASE WHEN o:OutlineDraft THEN '草稿 · ' + o.kind ELSE o.kind END AS kind,
              o.title AS title, coalesce(o.summary,'') AS summary, coalesce(o.payload_json,'{}') AS payloadJson
       ORDER BY coalesce(o.chapter_start,0), o.kind, coalesce(o.outline_id,o.id,elementId(o))
       SKIP toInteger($offset) LIMIT toInteger($limit)`, params,
    );
    return {
      total: n((await graph.executeRead<{ n: unknown }>(`${CURRENT_OUTLINES} RETURN count(o) AS n`, params))[0]?.n),
      items: rows.map((r) => ({ id: r.id, name:r.title, kind:OUTLINE_ZH[r.kind] ?? r.kind,
        summary:r.summary, fields: outlinePayloadFields(r.payloadJson) })),
    };
  }

  if (kind === "volumes") {
    const rows = await graph.executeRead<{ id:string; title:string; range:string; goal:string; conflict:string; turning:string }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ARC]->(v:Arc) WHERE coalesce(v.current,true)
       RETURN v.arc_id AS id, v.title AS title, v.chapter_range AS range, v.goal AS goal, v.core_conflict AS conflict, v.turning_point AS turning
       ORDER BY v.position, coalesce(v.arc_id,elementId(v)) SKIP toInteger($offset) LIMIT toInteger($limit)`, params);
    return { total:n((await graph.executeRead<{ n: unknown }>(`MATCH (:Graph {graph_id:$graphId})-[:HAS_ARC]->(v:Arc) WHERE coalesce(v.current,true) RETURN count(v) AS n`, params))[0]?.n), items:rows.map(r => ({ id:r.id, name:r.title, kind:r.range, summary:r.goal,
      fields:[{label:"本卷目标",value:r.goal},{label:"核心冲突",value:r.conflict},{label:"转折",value:r.turning}].filter(f=>f.value) })) };
  }

  if (kind === "cycles") {
    /*
     * 循环页摊开**完整故事结构**，与写书工作台的循环计划同一套字段——
     * 用户在两边看到的「一个循环」必须是同一种东西，交互才通得起来。
     * 只给标题+摘要的版本被用户点名过「太假了，没描述出一个完整的故事」。
     */
    const rows = await graph.executeRead<Record<string, unknown>>(
      `${CURRENT_CYCLES}
       OPTIONAL MATCH (c)-[:COVERS]->(ch:Chapter)
       RETURN c.cycle_id AS id, coalesce(c.title, '候选循环 · 待概括') AS title, coalesce(c.summary,c.reason,'') AS summary,
              c:CyclePlan AS pending,
              coalesce(c.goal,'') AS goal,
              coalesce(c.core_conflict,'') AS coreConflict,
              coalesce(c.start_state,'') AS startState,
              coalesce(c.end_state,'') AS endState,
              coalesce(c.escalations,'') AS escalations,
              coalesce(c.midpoint_reversal,'') AS midpointReversal,
              coalesce(c.climax,'') AS climax,
              coalesce(c.settlement,'') AS settlement,
              coalesce(c.next_hook,'') AS nextHook,
              c.chapter_start AS start, c.chapter_end AS end,
              coalesce(c.position, 0) AS position, coalesce(c.cycle_id,elementId(c)) AS sortId, count(ch) AS covers
       ORDER BY position, sortId SKIP toInteger($offset) LIMIT toInteger($limit)`, params,
    );
    const f = (v: unknown): string => typeof v === "string" ? v : "";
    return {
      total: n((await graph.executeRead<{ n: unknown }>(`${CURRENT_CYCLES} RETURN count(c) AS n`, params))[0]?.n),
      items: rows.map((r, i) => ({
        id: f(r.id) || `cycle-${offset + i}`, name: f(r.title),
        kind: `${n(r.start)}-${n(r.end)}章 · ${r.pending ? "候选边界，尚未生成" : `${n(r.covers)} 章已完成`}`,
        summary: f(r.summary),
        fields: [
          { label: "目标", value: f(r.goal) },
          { label: "核心冲突", value: f(r.coreConflict) },
          { label: "起始状态", value: f(r.startState) },
          { label: "升级过程", value: f(r.escalations) },
          { label: "中点反转", value: f(r.midpointReversal) },
          { label: "高潮", value: f(r.climax) },
          { label: "结算", value: f(r.settlement) },
          { label: "结束状态", value: f(r.endState) },
          { label: "下一段钩子", value: f(r.nextHook) },
        ].filter((x) => x.value),
      })),
    };
  }

/**
 * 旧格式的开篇报告 → 观察列表。
 *
 * 已经拆过的书，图谱里存的还是那张固定表（chapter1 / chapter2 / chapter3 / verdict）。
 * 不能因为换了形状就让它们的报告整个消失，所以在这里转一道。
 *
 * **转的时候把哨兵值全部丢掉**：`hookPosition = -1 或 0`、`conflictWithin300 = false`、
 * `protagonistAppearAt <= 0`、`goldFingerShown = "false"`、`verdict.score = 0`——
 * 这些绝大多数是 zod 的默认值，代表「模型没评估」，不是「书里没有」。
 * 旧前端把它们渲染成「❌ 没有」「0 分 · 开篇有硬伤」，那是替作者编的负面结论；
 * 历史数据同样不该继续这么显示。`passed` / `score` 一概不转——
 * 拆书不给作品打分。
 */

  if (kind === "golden-three") {
    /*
     * 开篇写法 —— 与「这是一本什么书」分开：那个是定性（题材/风格），
     * 这个是「前三章具体怎么写的」，供二创参考。
     *
     * **只渲染真的有的东西。** 这里原来是一张固定表：总评（分数 + passed）、
     * 第一章「生死线」、前 300 字冲突、主角出场是否超过 500 字「硬指标」……
     * 于是一本不按网文套路写的书会显示成「0 分 · 开篇有硬伤」「❌ 没有」——
     * 而那些 false / -1 / 0 全都是 zod 的默认值，是**模型没评估**，
     * 不是书里没有。把「没测」显示成「没有」，等于替作者编了个负面结论。
     */
    const rows = await graph.executeRead<{ report: string; goldFingerActual: string }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_GOLDEN_THREE]->(t:GoldenThree)
       RETURN coalesce(t.report,'') AS report,
              coalesce(t.gold_finger_actual,'') AS goldFingerActual LIMIT 1`,
      { graphId },
    );
    const raw = rows[0]?.report;
    if (!raw) return { items: [], total: 0 };
    let r: Record<string, unknown>;
    try { r = JSON.parse(raw) as Record<string, unknown>; }
    catch { return { items: [], total: 0 }; }

    const t = (v: unknown): string => (typeof v === "string" ? v : "");
    const list = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && Boolean(x.trim())) : [];
    const observations = Array.isArray(r.observations)
      ? (r.observations as Array<Record<string, unknown>>)
      : legacyOpeningObservations(r);

    /*
     * 按「黄金三章」的阅读顺序组织：一句话打法 → 开篇第一句与金句 → 第 1/2/3 章各做了什么 → 照搬注意。
     * 章节卡里只放这一章真的观察到的手法（维度由模型按这本书实际写法给，不套模板），
     * 没有的章节、没有的金句都不出现——记录不是评级。
     */
    const items: AssetItem[] = [];
    const approach = t(r.openingApproach);
    if (approach) items.push({ id: "approach", name: "开篇打法", summary: approach });

    const lines: string[][] = [];
    const openingLine = t(r.openingLine);
    if (openingLine) lines.push([openingLine, "开篇第一句", "1"]);
    for (const line of Array.isArray(r.goldenLines) ? r.goldenLines as Array<Record<string, unknown>> : []) {
      if (t(line.text)) lines.push([t(line.text), t(line.role) || "金句", line.chapter ? String(line.chapter) : ""]);
    }
    for (const row of await graph.executeRead<{ evidence: string; label: string; chapter: unknown }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
       WHERE o.source_revision = g.writing_source_revision AND o.dimension = 'signature-line' AND o.chapter <= 3
       RETURN o.evidence AS evidence, o.label AS label, o.chapter AS chapter ORDER BY o.chapter LIMIT 12`, { graphId })) {
      if (row.evidence && !lines.some(l => l[0] === row.evidence)) lines.push([row.evidence, row.label || "关键句", String(n(row.chapter))]);
    }
    if (lines.length) items.push({ id: "golden-lines", name: "开篇金句", kind: `${lines.length} 句`,
      table: { columns: ["原句", "作用", "章"], rows: lines } });

    const byChapter = new Map<number, string[][]>();
    for (const o of observations) {
      const dimension = t(o.dimension), finding = t(o.finding);
      if (!dimension || !finding) continue;
      const chapter = Number(o.chapter);
      const key = Number.isFinite(chapter) && chapter > 0 ? chapter : 0;
      const position = Number(o.position);
      byChapter.set(key, [...(byChapter.get(key) ?? []), [
        dimension + (Number.isFinite(position) && position > 0 ? `（第 ${position} 字）` : ""), finding, t(o.evidence)]]);
    }
    for (const [chapter, rowsOfChapter] of [...byChapter].sort((a, b) => (a[0] || 99) - (b[0] || 99))) {
      items.push({ id: `chapter-${chapter}`, name: chapter ? `第 ${chapter} 章` : "贯穿前三章",
        kind: `${rowsOfChapter.length} 个手法`,
        table: { columns: ["手法", "怎么写的", "原文依据"], rows: rowsOfChapter } });
    }

    const goldFingerActual = rows[0]?.goldFingerActual ?? "";
    if (goldFingerActual) items.push({ id: "gold-finger-actual", name: "金手指（全书实际）", summary: goldFingerActual });
    const cautions = list(r.cautions);
    const platformFit = t(r.platformFit);
    if (cautions.length || platformFit) items.push({ id: "cautions", name: "照搬注意",
      table: { columns: ["要点"], rows: [...cautions.map(c => [c]), ...(platformFit ? [[`平台适配：${platformFit}`]] : [])] } });
    return { items, total: items.length };
  }

  if (kind === "opening") {
    const rows = await graph.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {graph_id: $graphId})
       RETURN coalesce(g.genre,'') AS genre, coalesce(g.sub_genre,'') AS subGenre,
              coalesce(g.genre_label,'') AS genreLabel,
              coalesce(g.era,'') AS era, coalesce(g.power_system,'') AS powerSystem,
              coalesce(g.protagonist_debut,'') AS debut, coalesce(g.gold_finger,'') AS goldFinger,
              coalesce(g.first_hook,'{}') AS firstHook, coalesce(g.style,'{}') AS style,
              coalesce(g.worldview_seed,'') AS seed,
              coalesce(g.story_frame,'') AS storyFrame,
              coalesce(g.book_rules,'') AS bookRules,
              coalesce(g.world_settings,'') AS worldSettings,
              coalesce(g.core_conflict,'') AS coreConflict,
              coalesce(g.protagonist,'') AS protagonist,
              coalesce(g.antagonist,'') AS antagonist`,
      { graphId },
    );
    const r = rows[0];
    if (!r || !String(r.genre ?? "")) return { items: [], total: 0 };

    const style = safeJson(String(r.style ?? "{}"));
    const hook = safeJson(String(r.firstHook ?? "{}"));
    const items: AssetItem[] = [
      {
        id: "genre", name: "题材",
        kind: String(r.genreLabel ?? "") || DECONSTRUCTION_GENRE_ZH[String(r.genre)] || String(r.genre),
        summary: String(r.subGenre ?? "") || "（无细分）",
        /* 题材也能点开：大类判定与细分依据摆出来（展开不能是空白）。 */
        fields: [
          { label: "大类", value: DECONSTRUCTION_GENRE_ZH[String(r.genre)] ?? String(r.genre) },
          { label: "原始题材", value: String(r.genreLabel ?? "") },
          { label: "细分", value: String(r.subGenre ?? "") || "（无细分）" },
          { label: "故事框架", value: String(r.storyFrame ?? "") },
        ].filter((f) => f.value),
      },
      {
        id: "world", name: "世界底子",
        summary: [r.era, r.powerSystem].filter(Boolean).join(" · ") || "（未交代）",
        fields: [
          { label: "时代背景", value: String(r.era ?? "") },
          { label: "力量体系", value: String(r.powerSystem ?? "") },
          { label: "世界观初稿", value: String(r.seed ?? "") },
        ].filter((f) => f.value),
      },
      {
        id: "opening-craft", name: "开篇手法",
        summary: String(r.debut ?? ""),
        fields: [
          { label: "主角亮相", value: String(r.debut ?? "") },
          { label: "金手指", value: String(r.goldFinger ?? "") },
          ...(hook.type ? [{
            label: "第一个钩子",
            value: `${hook.type}${hook.chapter ? `（第 ${hook.chapter} 章）` : ""}${hook.text ? `：${hook.text}` : ""}`,
          }] : []),
        ].filter((f) => f.value),
      },
      /*
       * 世界观总纲——脉络师收口后才有（storyFrame 为空表示还没到那一关）。
       * 字段对齐写书侧 WorldviewFoundationOutput，用户在写书工作台见过的
       * 世界观长什么样，拆书这里就长什么样。
       */
      ...(String(r.storyFrame ?? "") ? [{
        id: "worldview", name: "世界观总纲（全书收口）",
        summary: String(r.storyFrame ?? ""),
        fields: [
          { label: "故事框架", value: String(r.storyFrame ?? "") },
          { label: "硬规则", value: String(r.bookRules ?? "") },
          { label: "世界设定", value: String(r.worldSettings ?? "") },
          { label: "核心冲突", value: String(r.coreConflict ?? "") },
          { label: "主角", value: String(r.protagonist ?? "") },
          { label: "对立面", value: String(r.antagonist ?? "") },
        ].filter((f) => f.value),
      }] : []),
      {
        id: "style", name: "文风画像",
        summary: [style.perspective, style.proseRhythm].filter(Boolean).join(" · "),
        fields: [
          { label: "人称视角", value: style.perspective ?? "" },
          { label: "叙事距离", value: style.narrativeDistance ?? "" },
          { label: "句子节奏", value: style.proseRhythm ?? "" },
          { label: "对话密度", value: style.dialogueDensity ?? "" },
        ].filter((f) => f.value),
      },
    ];
    return { items, total: items.length };
  }

  if (kind === "foreshadows") {
    const counts = await graph.executeRead<{ n: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_FORESHADOW]->(f:Foreshadow)
       RETURN count(f) AS n`, { graphId },
    );
    const rows = await graph.executeRead<{
      id: string; title: string; setup: string; payoff: string; status: string;
      start: unknown; end: unknown;
    }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_FORESHADOW]->(f:Foreshadow)
       RETURN toString(coalesce(f.foreshadow_id,f.id,elementId(f))) AS id,
              f.title AS title, coalesce(f.setup,'') AS setup,
              coalesce(f.payoff,'') AS payoff, coalesce(f.status,'') AS status,
              f.chapter_start AS start, f.chapter_end AS end
       ORDER BY coalesce(f.chapter_start, 0), coalesce(f.foreshadow_id,f.id,elementId(f))
       SKIP toInteger($offset) LIMIT toInteger($limit)`, params,
    );
    const STATUS_ZH: Readonly<Record<string, string>> = {
      "paid-off": "已抖开", pending: "还没还", dropped: "断了",
    };
    return {
      total: n(counts[0]?.n),
      items: rows.map((r) => ({
        id: r.id,
        name: r.title,
        kind: STATUS_ZH[r.status] ?? r.status,
        /* 还没抖开的伏笔没有终点章，写成「第 3-0 章」是错的。
           `end` 为 0/空时只报起点，并说明它还悬着。 */
        summary: r.start
          ? (n(r.end) > 0
              ? `第 ${n(r.start)}–${n(r.end)} 章`
              : `第 ${n(r.start)} 章埋下，至今未还`)
          : "",
        fields: [
          { label: "怎么埋的", value: r.setup },
          ...(r.payoff ? [{ label: "怎么还的", value: r.payoff }] : []),
        ].filter((f) => f.value),
      })),
    };
  }

  /** 钩子与事件都摊在 Chapter 上，按章展开成条目。 */
  if (kind === "hooks" || kind === "events") {
    const field = kind === "hooks" ? "hooks" : "events";
    const rows = await graph.executeRead<{ number: unknown; title: string; text: string; itemIndex: number; chapterSummary: string }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
       WHERE c.${field} IS NOT NULL AND size(c.${field}) > 0
       UNWIND range(0, size(c.${field}) - 1) AS itemIndex
       RETURN c.number AS number, coalesce(c.title,'') AS title, c.${field}[itemIndex] AS text,
              itemIndex,
              coalesce(c.summary,'') AS chapterSummary
       ORDER BY c.number, itemIndex SKIP toInteger($offset) LIMIT toInteger($limit)`, params,
    );
    const items: AssetItem[] = rows.map((r) => ({
      id: `${field}-${n(r.number)}-${n(r.itemIndex)}`,
      name: r.text,
      kind: `第 ${n(r.number)} 章`,
      /* 点开给出处与上下文：这条钩子/事件是哪章的、那章讲了什么。 */
      fields: [
        { label: "出自", value: `第 ${n(r.number)} 章${r.title ? ` · ${r.title}` : ""}` },
        { label: "本章摘要", value: r.chapterSummary },
      ].filter((f) => f.value),
    }));
    const totalRow = await graph.executeRead<{ n: unknown }>(
      `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
       WHERE c.${field} IS NOT NULL RETURN sum(size(c.${field})) AS n`, { graphId },
    );
    return { items, total: n(totalRow[0]?.n) };
  }

  if (kind === "chapters") {
    /*
     * 一章的东西聚在一起返回，不拆成「全书钩子」「全书事件」几个平铺列表。
     *
     * 按要素分类看着整齐，读起来是散的：用户想知道的是「第 12 章发生了什么、
     * 留了什么钩子、埋了什么伏笔」，而不是把全书 174 个钩子排成一列。
     */
    const fullCatalog = chapterScope === "catalog" ? catalog : undefined;
    const page = fullCatalog?.slice(offset, offset + limit);
    const originalTitles = new Map((page ?? catalog)?.map(chapter => [chapter.number, chapter.title]));
    const chapterParams = page ? { ...params, offset: 0, numbers: page.map(chapter => chapter.number) } : params;
    const [rows, totalRow] = await Promise.all([
      graph.executeRead<{
        number: unknown; title: string; summary: string;
        hooks: string[]; hookType: string; events: string[];
        intensity: unknown; climax: string; place: string;
        planted: string[]; paid: string[]; cast: string[];
        purpose: string; stateChanges: string[]; nextBridge: string;
      }>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.summary IS NOT NULL AND c.summary <> '' ${page ? 'AND c.number IN $numbers' : ''}
         OPTIONAL MATCH (c)-[:FEATURES]->(e:Entity)
         WITH c, collect(DISTINCT e.name) AS cast
         RETURN c.number AS number, coalesce(c.title,'') AS title, c.summary AS summary,
                coalesce(c.hooks, []) AS hooks, coalesce(c.hook_type,'') AS hookType,
                coalesce(c.events, []) AS events,
                coalesce(c.emotion_intensity, 0) AS intensity,
                coalesce(c.climax_level,'none') AS climax, coalesce(c.place,'') AS place,
                coalesce(c.foreshadow_planted, []) AS planted,
                coalesce(c.foreshadow_paid, []) AS paid, cast,
                coalesce(c.purpose,'') AS purpose,
                coalesce(c.state_changes, []) AS stateChanges,
                coalesce(c.next_bridge,'') AS nextBridge
         ORDER BY c.number SKIP toInteger($offset) LIMIT toInteger($limit)`, chapterParams,
      ),
      graph.executeRead<{ n: unknown }>(
        `MATCH (:Graph {graph_id: $graphId})-[:HAS_CHAPTER]->(c:Chapter)
         WHERE c.summary IS NOT NULL AND c.summary <> '' RETURN count(c) AS n`, { graphId },
      ),
    ]);
    const CLIMAX_ZH: Readonly<Record<string, string>> = {
      small: "小爽点", medium: "中爽点", large: "大爽点",
    };
    const analyzed = rows.map((r) => {
        const hooks = (r.hooks ?? []).filter(Boolean);
        const fields = [
          { label: "本章摘要", value: r.summary },
          {
            label: "章末钩子",
            value: hooks.length
              ? `${r.hookType && r.hookType !== "无" ? `【${r.hookType}】` : ""}${hooks.join("；")}`
              : "",
          },
          { label: "关键事件", value: (r.events ?? []).filter(Boolean).join("；") },
          // 对齐写书章节计划的 purpose / state_delta / next_chapter_bridge。
          { label: "本章目的", value: r.purpose || "" },
          { label: "状态变化", value: (r.stateChanges ?? []).filter(Boolean).join("；") },
          { label: "衔接下一章", value: r.nextBridge || "" },
          { label: "出场", value: (r.cast ?? []).filter(Boolean).join("、") },
          { label: "埋下伏笔", value: (r.planted ?? []).filter(Boolean).join("；") },
          { label: "回收伏笔", value: (r.paid ?? []).filter(Boolean).join("；") },
        ].filter((f) => f.value);

        const intensity = n(r.intensity);
        const tags = [
          intensity > 0 ? `情绪 ${intensity}` : "",
          CLIMAX_ZH[r.climax] ?? "",
          r.place || "",
        ].filter(Boolean);

        const chapterNumber = n(r.number);
        return {
          id: `ch-${chapterNumber}`,
          chapterNumber,
          name: chapterAssetName(chapterNumber, originalTitles.get(chapterNumber) || r.title),
          kind: tags.join(" · ") || undefined,
          summary: r.summary,
          fields,
        };
      });
    return { total: fullCatalog?.length ?? n(totalRow[0]?.n), items: page ? page.map(chapter => {
      const item = analyzed.find(row => row.id === `ch-${chapter.number}`);
      return item ? { ...item, kind: ["已拆", item.kind].filter(Boolean).join(" · ") }
        : { id: `ch-${chapter.number}`, name: chapterAssetName(chapter.number, chapter.title), kind: "待拆", summary: "原文已保存，尚未分析。可在右侧让智能体继续拆书。" };
    }) : analyzed };
  }

  return { items: [], total: 0 };
}

function safeJson(raw: string): Record<string, string> {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}


const WRITING_DIMENSIONS: ReadonlyArray<{ readonly dimension: string; readonly name: string; readonly unit: string }> = [
  { dimension: "hook", name: "章末钩子", unit: "章" },
  { dimension: "rhythm", name: "节奏位置", unit: "章" },
  { dimension: "climax", name: "爽点量级", unit: "章" },
  { dimension: "setting-type", name: "设定分类", unit: "次出场" },
];
const IGNORED_LABELS = new Set(["", "无", "none", "null", "未知"]);

/** 写法库汇总：文风、各维度分布、关键句、关系模式。全部从本书 Graph 节点出发，不扫全库。 */
export async function writingKnowledgeSummary(graph: AuditGraphPort, graphId: string): Promise<AssetItem[]> {
  const [styleRows, dist, lines, relations] = await Promise.all([
    graph.executeRead<{ style: string }>(`MATCH (g:Graph {graph_id:$graphId}) RETURN coalesce(g.style,'{}') AS style`, { graphId }),
    graph.executeRead<{ d: string; l: string; n: unknown; first: unknown; example: string }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
       WHERE o.source_revision = g.writing_source_revision AND o.dimension IN $dims
       WITH o.dimension AS d, coalesce(o.label_zh, o.label) AS l, o ORDER BY o.chapter
       RETURN d, l, count(o) AS n, min(o.chapter) AS first, head(collect(o.evidence)) AS example`,
      { graphId, dims: WRITING_DIMENSIONS.map(d => d.dimension) }),
    graph.executeRead<{ evidence: string; label: string; chapter: unknown }>(
      `MATCH (g:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
       WHERE o.source_revision = g.writing_source_revision AND o.dimension = 'signature-line'
       RETURN o.evidence AS evidence, o.label AS label, o.chapter AS chapter ORDER BY o.chapter LIMIT 60`, { graphId }),
    graph.executeRead<{ type: string; n: unknown; raws: unknown }>(
      `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(:Entity)-[r]->(:Entity {graph_id:$graphId})
       RETURN type(r) AS type, count(r) AS n, collect(r.raw_kinds)[..40] AS raws ORDER BY n DESC`, { graphId }),
  ]);
  const items: AssetItem[] = [];
  const style = safeJson(String(styleRows[0]?.style ?? "{}")) as Record<string, string>;
  const STYLE_ZH: Record<string, string> = { perspective: "人称视角", narrativeDistance: "叙事距离", proseRhythm: "句子节奏",
    dialoguePattern: "对话方式", dialogueDensity: "对话密度", suspensePattern: "悬念方式" };
  const styleRows2 = Object.entries(style).filter(([, v]) => typeof v === "string" && v.trim()).map(([k, v]) => [STYLE_ZH[k] ?? k, String(v)]);
  if (styleRows2.length) items.push({ id: "style", name: "文风画像", table: { columns: ["项目", "本书写法"], rows: styleRows2 } });

  for (const spec of WRITING_DIMENSIONS) {
    const rows = dist.filter(r => r.d === spec.dimension && !IGNORED_LABELS.has(String(r.l ?? "").trim().toLowerCase()))
      .map(r => ({ label: String(r.l), n: n(r.n), first: n(r.first), example: String(r.example ?? "") }))
      .sort((a, b) => b.n - a.n);
    if (!rows.length) continue;
    const total = rows.reduce((sum, r) => sum + r.n, 0);
    items.push({ id: spec.dimension, name: spec.name, kind: `${total} ${spec.unit}`,
      table: { columns: ["类型", "次数", "占比", "首见", "例子"], rows: rows.slice(0, 12).map(r => [
        r.label, String(r.n), `${Math.round(r.n / total * 100)}%`, r.first ? `第 ${r.first} 章` : "",
        r.example.length > 60 ? `${r.example.slice(0, 60)}…` : r.example]) } });
  }

  if (lines.length) {
    items.push({ id: "signature-lines", name: "关键句", kind: `${lines.length} 句`,
      table: { columns: ["原句", "作用", "章"], rows: lines.map(l => [String(l.evidence ?? ""), String(l.label ?? ""), l.chapter == null ? "" : String(n(l.chapter))]) } });
  }

  const relRows = relations.filter(r => n(r.n) > 0).map(r => {
    const words = new Map<string, number>();
    for (const list of Array.isArray(r.raws) ? r.raws : []) for (const w of Array.isArray(list) ? list : []) {
      if (typeof w === "string" && w.trim()) words.set(w, (words.get(w) ?? 0) + 1);
    }
    const top = [...words].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([w]) => w).join("、");
    return [RELATION_CATEGORY_ZH[r.type] ?? r.type, String(n(r.n)), top];
  });
  if (relRows.length) items.push({ id: "relations", name: "关系模式", kind: `${relRows.reduce((s, r) => s + Number(r[1]), 0)} 条关系`,
    table: { columns: ["关系类别", "条数", "书里的说法"], rows: relRows } });
  return items;
}

/**
 * 境界天梯渲染：每条天梯一项，级表铺开（级 · 小境界 · 能做到 · 突破 · 代价 · 剧情舞台），
 * 规则与主角每卷路线放字段里。没提炼过 / 本书无升级线 / 提炼失败各给一句说明，前端据此给「补提炼」按钮。
 */
function realmLadderItems(json: string, state: string, error: string): AssetItem[] {
  const parsed = (() => {
    try { return json ? BookRealmLaddersSchema.safeParse(JSON.parse(json)) : null; } catch { return null; }
  })();
  if (!parsed?.success) {
    const summary = state === "none" ? "天梯师读完全书，这本书没有明确的升级线。"
      : state === "partial" ? `上次提炼没成功：${error || "原因未记录"}。可以补提炼。`
      : "这本书拆完时还没有天梯师，境界天梯尚未提炼。可以用已拆出的循环补提炼。";
    return [{ id: "realm-ladder:status", name: "境界天梯", kind: `realm-ladder:${state || "missing"}`, summary }];
  }
  return parsed.data.ladders.map((ladder, index) => ({
    id: `realm-ladder:${index}`,
    name: `${ladder.role === "main" ? "主线" : "副线"} · ${ladder.name}`,
    kind: "realm-ladder",
    summary: ladder.tiers.map((tier) => tier.name).join(" → "),
    fields: [
      ...(ladder.rules ? [{ label: "规则", value: ladder.rules }] : []),
      ...ladder.path.map((path) => ({
        label: `第 ${path.volume} 卷`,
        value: `${path.from || "?"} → ${path.to || "?"}${path.breakthroughChapters.length ? `（突破章：${path.breakthroughChapters.join("、")}）` : ""}`,
      })),
    ],
    table: {
      columns: ["级", "小境界", "能做到", "突破条件", "代价", "剧情舞台"],
      rows: ladder.tiers.map((tier) => [tier.name, tier.subTiers.join(" / "), tier.canDo, tier.breakthrough, tier.cost, tier.stage]),
    },
  }));
}
