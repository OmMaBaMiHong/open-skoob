/**
 * Graph building service backed by Neo4j.
 * Translated from backend/app/services/graph_builder.py
 */


import { Neo4jService } from '../storage/neo4j.js';
import { NerExtractorService, type EntityResult, type RelationResult } from './ner-extractor.js';
import { TextProcessorService } from './text-processor.js';
import { matchAgentTemplateId, type AgentTemplateId } from './agent-templates.js';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'node:crypto';
import { normalizeAgentKind, normalizeSimulationMaterial, type SimulationMaterial } from '@skoob/engine-contracts';
import type { BookTemplateData } from "@skoob/core";
import { AGENT_TYPE_IDS, classifyRelationTerm, RELATED_TO } from "@skoob/core";
// 受控词表：本体的实体/关系类型由它定义，模型只能选不能编。
import { NOVEL_ENTITY_TYPES, clampPlotWeight, governRelationObservations, currentVocabulary, relationTypeNames, RELATION_TYPE_NAME_RE } from "@skoob/core";

export type StructuredCreationRelation = Pick<BookTemplateData["relations"][number], "from" | "to" | "type"> &
  Partial<Pick<BookTemplateData["relations"][number], "evidence" | "chapters" | "rawKind" | "sense" | "assertion" | "eventId" | "validFromChapter" | "validToChapter">>;

/** 智能体分类 → 中文本体类型名(图谱 Entity 节点的 type 字段)。 */
const TEMPLATE_TO_ENTITY_TYPE: Readonly<Record<AgentTemplateId, string>> = {
  person: "人类",
  creature: "鬼物",
  deity: "神祇",
  faction: "势力",
  profession: "职业",
  artifact: "物品",
  ability: "能力",
  concept: "概念",
  location: "地点",
};

/** 实体类型规范化:type 为空/Entity 时按名字关键词归类(启发式)。 */
function normalizeEntityType(name: string, type: string): string {
  const t = type.trim();
  if (t && t !== "Entity" && t !== "实体") return t;
  return TEMPLATE_TO_ENTITY_TYPE[matchAgentTemplateId(name, t)] ?? "概念";
}

/** Old n.type may hold either an entity category or a narrative role. */
function graphAgentKind(kind: unknown, legacyType: unknown): string | undefined {
  const explicit = typeof kind === "string" ? kind.trim() : "";
  if (explicit) return normalizeAgentKind(explicit);
  const legacy = typeof legacyType === "string" ? legacyType.trim() : "";
  if ((AGENT_TYPE_IDS as readonly string[]).includes(legacy)) return undefined;
  return normalizeAgentKind(legacy) || undefined;
}

/**
 * 描述性事件短语模式(实体名过滤):名称以动作/事件标记开头——「首次撞鬼」
 * 「觉醒舔狗术」是事件/动作描述不是命名实体。NER 提示词已明确拒绝,
 * 此正则兜底拦漏网(防 LLM 未遵守时建出「首次撞鬼→鬼物」的错误实体)。
 */
const DESCRIPTIVE_ENTITY_PATTERN = /^(首次|第一次|开始|觉醒|发现|遭遇|撞见|遇到|进入|离开|逃出|出现|发生|消灭|击杀|获得|继承|觉醒)/u;

/** Neo4j Integer（{low,high} 或 toNumber）→ number。 */
function graphInt(v: unknown): number {
  if (typeof v === "number") return v;
  if (v && typeof v === "object") {
    if ("toNumber" in v && typeof (v as { toNumber: unknown }).toNumber === "function") {
      return (v as { toNumber(): number }).toNumber();
    }
    if ("low" in v) return Number((v as { low: unknown }).low);
  }
  return Number(v) || 0;
}

export interface GraphInfo {
  graphId: string;
  nodeCount: number;
  edgeCount: number;
  entityTypes: string[];
}

export interface Ontology {
  entity_types: Array<{ name: string; description?: string; attributes?: string[] }>;
  relation_types: Array<{ name: string; description?: string; source_targets?: Array<{ source: string; target: string }> }>;
}

export interface SettingRecord {
  domain: string;
  name: string;
  content: string;
  form: string;
  source: string;
  genre?: string;
  filePath?: string;
  /** 中文别名(存储英文 code 时带中文标签,展示/RAG 检索用)。 */
  zhLabel?: string;
}

export interface AgentTemplateRecord {
  id: string;
  domain: string;
  name: string;
  zhName: string;
  form: string;
  keywords: string[];
  content: string;
  source: string;
}

/** Skill 节点记录(平台化技能库统一存储)。 */
export interface GraphSkillRecord {
  id: string;
  name: string;
  description: string;
  whenToUse: string;
  triggers: string[];
  sessionKinds: string[];
  promptPacks: string[];
  toolHints: string[];
  body: string;
  source: string;
  updatedAt?: string;
}

/**
 * 查询统一设定(Setting 节点)——与 GraphBuilderService.loadSettings 同一实现,
 * 供 profile-generator 等消费方直接查询(查询接入点锚定统一底层,不复制 Cypher)。
 */
export async function querySettings(
  neo4j: Neo4jService,
  input: { domain?: string; name?: string },
): Promise<ReadonlyArray<SettingRecord>> {
  try {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (input.domain) {
      where.push("s.domain = $domain");
      params.domain = input.domain;
    }
    if (input.name) {
      where.push("s.name CONTAINS $name");
      params.name = input.name;
    }
    const rows = await neo4j.executeRead<Record<string, unknown>>(
      `MATCH (s:Setting) ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       OPTIONAL MATCH (s)-[:BELONGS_TO]->(g:Genre)
       RETURN s, g.name AS genre`,
      params,
    );
    return rows.map((row) => {
      const node = (row.s as Record<string, unknown> | undefined) ?? null;
      const props = (node?.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown } | undefined)?.properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node ?? {});
      return {
        domain: String(props.domain ?? ""),
        name: String(props.name ?? ""),
        content: String(props.content ?? ""),
        form: String(props.form ?? "category"),
        source: String(props.source ?? "manual"),
        genre: row.genre ? String(row.genre) : undefined,
        filePath: props.file_path ? String(props.file_path) : undefined,
        zhLabel: props.zh_label ? String(props.zh_label) : undefined,
      };
    });
  } catch {
    return [];
  }
}

/** 查询分类模板(AgentTemplate 节点)——同 loadAgentTemplate 的底层实现。 */
export async function queryAgentTemplates(
  neo4j: Neo4jService,
  input: { id?: string; keyword?: string; entityName?: string; summary?: boolean; ids?: readonly string[] },
): Promise<ReadonlyArray<AgentTemplateRecord>> {
  try {
    const where: string[] = [];
    const params: Record<string, unknown> = {};
    if (input.ids) {
      if (!input.ids.length) return [];
      where.push("t.id IN $ids");
      params.ids = input.ids;
    }
    if (input.id) {
      where.push("t.id = $id");
      params.id = input.id;
    }
    if (input.keyword) {
      where.push("(t.zh_name CONTAINS $keyword OR any(k IN t.keywords WHERE k CONTAINS $keyword))");
      params.keyword = input.keyword;
    }
    // 实体名匹配:实体名包含模板任一关键词(与代码 ZH_KEYWORDS 同语义)。
    if (input.entityName) {
      where.push("any(k IN t.keywords WHERE $entityName CONTAINS k)");
      params.entityName = input.entityName;
    }
    const rows = await neo4j.executeRead<Record<string, unknown>>(
      `MATCH (t:AgentTemplate) ${where.length ? `WHERE ${where.join(" AND ")}` : ""} RETURN ${input.summary ? "t{.id,.domain,.name,.zh_name,.form,.keywords,.source} AS t" : "t"}`,
      params,
    );
    return rows.map((row) => {
      const node = (row.t as Record<string, unknown> | undefined) ?? null;
      const props = (node?.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown } | undefined)?.properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node ?? {});
      return {
        id: String(props.id ?? ""),
        domain: String(props.domain ?? "concept"),
        name: String(props.name ?? ""),
        zhName: String(props.zh_name ?? ""),
        form: String(props.form ?? "category"),
        keywords: Array.isArray(props.keywords) ? props.keywords.map(String) : [],
        content: String(props.content ?? ""),
        source: String(props.source ?? "manual"),
      };
    });
  } catch {
    return [];
  }
}

/** 图谱里的智能体画像（写入见 writeAgentProfileToGraph）。 */
export interface GraphAgentProfile {
  readonly uid?: string;
  /** Legacy graph identity; never treated as a roster UID. */
  readonly entityUid?: string;
  readonly nodeId?: string;
  /** Entity category, separate from the narrative agentType and the graph ontology type. */
  readonly kind?: string;
  readonly profileExtra?: Readonly<Record<string, unknown>>;
  readonly fieldStates?: Readonly<Record<string, unknown>>;
  readonly sourceAssetRefs?: ReadonlyArray<unknown>;
  readonly sourceRevision?: string;
  readonly name: string;
  /** 归属图谱 id（= 书 id）。智能体是跨书沉淀的资产，用它区分来源。 */
  readonly graphId: string;
  /** 层级：major/minor。**不是**智能体类型——类型看 agentType。 */
  readonly tier: string;
  /** 智能体类型（AGENT_TYPE_DEFS 的 typeId）：主角/反派/势力/盟友/配角/媒体/特殊能力/舆情/背景。 */
  readonly agentType: string;
  /** 剧情权重 10-100。 */
  readonly plotWeight: number;
  /** 流派标签（气运之子、宿敌、门派掌门…）。 */
  readonly flowTags: ReadonlyArray<string>;
  readonly persona: string;
  readonly bio: string;
  readonly appearance: string;
  readonly goal: string;
  readonly conflict: string;
  readonly abilities: string;
  readonly relationships: string;
  readonly growth: string;
  readonly behavior: string;
}

export interface GraphAgentIdentity {
  readonly uid?: string;
  readonly entityUid?: string;
  readonly nodeId: string;
  readonly graphId: string;
  readonly name: string;
  readonly kind?: string;
}

export interface GraphAgentRelation {
  readonly uid: string;
  readonly source: string;
  readonly direction: "out" | "in";
  readonly relation: string;
  readonly target: string;
  readonly targetUid?: string;
  readonly targetEntityUid?: string;
}

export interface GraphAgentEvent {
  readonly uid?: string;
  readonly name: string;
  readonly eventId?: string;
  readonly round: number;
  readonly action: string;
  readonly content: string;
  readonly material: SimulationMaterial;
}


/**
 * 图谱写入失败的统一出口 —— 从此没有一处静默。
 *
 * 这个文件曾经有 25 处 `catch {}`：写失败不抛、不打日志、什么都不留。
 * 代价实测过——`upsertBook` 五步里有三步（世界观设定、卷、39 条设定）
 * 全走静默 catch，于是一本书可以"成功"落库成**只有一个 Graph 节点**，
 * 而工作流一路绿到 `succeeded`，没有任何人知道。
 *
 * 现在分两类，但**两类都会把服务端的真实报错打出来**：
 *   - {@link failGraphWrite}  书模板落地路径（设定/卷/章/大纲/关系/实体）：抛。
 *     这些是拆书的产出本身，写不进去就是拆书失败，不能继续。
 *   - {@link warnGraphWrite}  外围写入（热度、活动记录、别名链接、删除清理）：
 *     记日志后降级。它们失败不影响作品数据的完整性，但必须留下痕迹。
 */
function graphErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 落地路径的写失败：抛，带上是哪一步、真实原因。 */
function failGraphWrite(operation: string, error: unknown): never {
  throw new Error(`[graph] ${operation} 写入失败：${graphErrorMessage(error)}`);
}

/** 外围写入的失败：降级，但把真实原因打出来（不再静默）。 */
const AGENT_MEMORY_MAX = 50;

function parseMemoryPoints(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [raw.trim()];
  } catch {
    return [raw.trim()];
  }
}

function warnGraphWrite(operation: string, error: unknown): void {
  console.warn(`[graph] ${operation} 跳过：${graphErrorMessage(error)}`);
}

export class GraphBuilderService {

  constructor(
    private readonly neo4jService: Neo4jService,
    private readonly nerExtractor: NerExtractorService,
    private readonly textProcessor: TextProcessorService,
  ) {}

  /** Resolve the current book root without a global OR or silently creating a second root. */
  private async graphRootId(graphId: string): Promise<string | undefined> {
    for (const key of ["graph_id", "id"] as const) {
      const rows = await this.neo4jService.executeRead<{ rootId: string }>(
        `MATCH (g:Graph {${key}: $graphId}) RETURN elementId(g) AS rootId`,
        { graphId },
      );
      if (rows[0]?.rootId) return rows[0].rootId;
    }
    return undefined;
  }

  /** UID first; only unresolved legacy nodes use a book-local name candidate. */
  private async agentNode(graphId: string, input: { uid?: string; entityUid?: string; name?: string }): Promise<Record<string, unknown> | undefined> {
    const projection = `RETURN elementId(n) AS nodeId, n.name AS name, n.agent_uid AS uid,
      n.entity_uid AS entityUid, coalesce(n.profile_extra,n.profileExtra,'{}') AS extra,
      coalesce(n.field_states,n.fieldStates,'{}') AS states,
      coalesce(n.source_asset_refs,n.sourceAssetRefs,'[]') AS refs`;
    for (const [key, value] of [["agent_uid", input.uid], ["entity_uid", input.entityUid]] as const) {
      if (!value) continue;
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE n.${key} = $uid ${projection}`,
        { graphId, uid: value },
      );
      if (rows.length > 1) throw new Error("本书图谱身份有多个候选，请核对该实体");
      if (rows[0]) return rows[0];
    }
    if (!input.name) return undefined;
    const named = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (n:Entity {graph_id: $graphId, name: $name}) ${projection}`,
      { graphId, name: input.name },
    );
    // A different confirmed UID may legitimately have the same name. Never claim it.
    const candidates = input.uid ? named.filter(row => !row.uid || row.uid === input.uid) : named;
    if (candidates.length > 1) throw new Error("本书图谱同名身份不唯一，请核对该实体");
    return candidates[0];
  }

  /**
   * Create a new graph.
   */
  async createGraph(name: string, options?: { readonly graphId?: string; readonly bookId?: string }): Promise<string> {
    // 统一以 Book ID 为主:graph_id = bookId(一个 id 贯穿——查书=查图谱)。
    const graphId = options?.graphId ?? options?.bookId ?? uuidv4();
    await this.neo4jService.executeWrite(
      `CREATE (g:Graph {id: $graphId, graph_id: $graphId, name: $name, description: $description, created_at: datetime(), book_id: $bookId})`,
      { graphId, name, description: 'MiroShark Social Simulation Graph', bookId: options?.bookId ?? null },
    );
    return graphId;
  }

  /**
   * 图谱首节点(Book/灵感根节点)——用户意图卡确认时建立,推演产物挂它下面。
   * 固定 label `Book`(避免 Cypher 注入),attributes 存书名/题材/方向。
   */
  async createRootNode(
    graphId: string,
    node: { name: string; attributes?: Record<string, unknown> },
  ): Promise<void> {
    await this.neo4jService.executeWrite(
      `MATCH (g:Graph {id: $graphId})
       CREATE (r:Book { name: $name, book_id: $graphId, attributes: $attributes, created_at: datetime() })
       CREATE (g)-[:HAS_ENTITY]->(r)`,
      { graphId, name: node.name, attributes: JSON.stringify(node.attributes ?? {}) },
    );
  }

  /**
   * 本体结构化进图谱:entity_types/relation_types 作为独立类型节点(不 JSON 字符串)。
   * EntityType: 实体类型定义(名称/描述/属性清单)——Entity 节点的 type 归属它。
   * RelationType: 关系类型定义(名称/描述)——边的关系归属它。
   */
  async setOntology(graphId: string, ontology: Ontology): Promise<void> {
    // 1. Graph 节点保留本体摘要。Neo4j 原生属性只支持标量/列表,不支持 Map——
    // 序列化为 JSON 字符串存储(getOntology 兼容字符串解析读回)。
    await this.neo4jService.executeWrite(
      `MATCH (g:Graph {id: $graphId}) SET g.ontology = $ontologyJson`,
      { graphId, ontologyJson: JSON.stringify(ontology) },
    );
    // 2. entity_types → EntityType 节点(图谱内可检索/引用)。
    for (const entityType of ontology.entity_types ?? []) {
      const name = typeof entityType === "string" ? entityType : entityType.name;
      const desc = typeof entityType === "string" ? "" : entityType.description ?? "";
      const attrs = typeof entityType === "string" ? [] : entityType.attributes ?? [];
      if (!name) continue;
      await this.neo4jService.executeWrite(
        `MERGE (t:EntityType {graph_id: $graphId, name: $name})
         SET t.description = $desc, t.attributes = $attrs
         WITH t
         MATCH (g:Graph {id: $graphId})
         MERGE (g)-[:HAS_TYPE]->(t)`,
        { graphId, name, desc, attrs },
      );
    }
    // 3. relation_types → RelationType 节点(图谱内可检索/引用)。
    for (const relationType of ontology.relation_types ?? []) {
      const name = typeof relationType === "string" ? relationType : relationType.name;
      const desc = typeof relationType === "string" ? "" : relationType.description ?? "";
      if (!name) continue;
      await this.neo4jService.executeWrite(
        `MERGE (t:RelationType {graph_id: $graphId, name: $name})
         SET t.description = $desc
         WITH t
         MATCH (g:Graph {id: $graphId})
         MERGE (g)-[:HAS_RELTYPE]->(t)`,
        { graphId, name, desc },
      );
    }
  }

  /**
   * Get ontology for a graph.
   */
  async getOntology(graphId: string): Promise<Ontology | null> {
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId}) RETURN g.ontology AS ontology`,
      { graphId },
    );
    if (rows.length === 0 || !rows[0].ontology) return null;
    try {
      const raw = rows[0].ontology;
      if (typeof raw === "string") return JSON.parse(raw) as Ontology;
      return raw as Ontology;
    } catch {
      return null;
    }
  }

  /**
   * Add text chunk to graph — runs NER/RE extraction and creates nodes/edges.
   */
  /**
   * 仿真 agent 活动写图谱(对齐 MiroFish ZEP 图谱记忆——动态世界):
   * 1. 事件节点(时间线——round/agent/action/content)
   * 2. 互动关系 MERGE(agent ↔ 互动对象——INTERACTED_WITH——幂等/权重累加)
   * 3. 实体状态更新(立场/属性——updated_round)
   */
  async recordAgentActivity(input: {
    graphId: string;
    agentUid?: string;
    agentName: string;
    actionType: string;
    content?: string;
    /** 互动对象(回复/提及/对立等)——建关系边。 */
    targets?: ReadonlyArray<string>;
    targetUids?: ReadonlyArray<string>;
    round: number;
    entityState?: Record<string, unknown>;
    material?: SimulationMaterial;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<void> {
    const { graphId, agentName, actionType, content, round, entityState } = input;
    if (!graphId || !agentName) return;
    const active = async () => { input.signal?.throwIfAborted(); await input.assertActive?.(); input.signal?.throwIfAborted(); };
    await active();
    const uid = input.agentUid ?? input.material?.character.uid;
    const actor = await this.agentNode(graphId, { uid, name: agentName });
    await active();
    const rootId = await this.graphRootId(graphId);
    await active();
    if (!actor?.nodeId || !rootId) throw new Error("本书仿真实体或图谱根节点尚未保存，活动投影待补齐");
    const agentUid = actor.uid ? String(actor.uid) : undefined;
    const actorMatch = (alias: string) => agentUid
      ? `MATCH (${alias}:Entity {graph_id: $graphId, agent_uid: $agentUid})`
      : `MATCH (${alias}:Entity {graph_id: $graphId}) WHERE elementId(${alias}) = $agentNodeId`;
    const targets = new Map<string, Record<string, unknown>>();
    for (const targetUid of new Set(input.targetUids ?? [])) {
      await active();
      const target = await this.agentNode(graphId, { uid: targetUid });
      if (!target?.nodeId) throw new Error("本书互动对象尚未保存，关系投影待补齐");
      if (target.nodeId !== actor.nodeId) targets.set(String(target.nodeId), target);
    }
    for (const name of new Set(input.targets ?? [])) {
      if (!name || name === agentName) continue;
      await active();
      const target = await this.agentNode(graphId, { name });
      if (!target?.nodeId) throw new Error("本书互动对象尚未保存，关系投影待补齐");
      if (target.nodeId !== actor.nodeId) targets.set(String(target.nodeId), target);
    }
    // The existing entity identity owns the event, relationships and state together.
    await active();
    await this.neo4jService.executeWrite(
        `MATCH (g:Graph) WHERE elementId(g) = $rootId
         ${actorMatch("agent")}
         CREATE (e:SimEvent {id: randomUUID(), graph_id: $graphId, round: $round, agent: $agentName, action: $actionType, content: $content,
           material_json: $material, run_id: $runId, agent_uid: $agentUid, chapter: $chapter,
           story_time: $storyTime, location: $location, purpose: $purpose, created_at: datetime()})
         CREATE (g)-[:HAS_EVENT]->(e)
         CREATE (agent)-[:PERFORMED]->(e)`,
        { graphId, rootId, agentNodeId: actor.nodeId, round, agentName, actionType, content: String(content ?? ''),
          material: JSON.stringify(normalizeSimulationMaterial(input.material, {
            dialogue: content, character: { ...input.material?.character, name: agentName, ...(agentUid ? { uid: agentUid } : {}) },
            source: { ...input.material?.source, graphId, round, actionType },
          })), runId: input.material?.source.runId ?? null, agentUid: agentUid ?? null,
          chapter: input.material?.source.chapter ?? null, storyTime: input.material?.scene.time ?? null,
          location: input.material?.scene.location ?? null, purpose: input.material?.purpose ?? null },
      );
    // 2. 互动关系 MERGE(agent ↔ 对象——幂等/权重累加)。
    for (const target of targets.values()) {
      await active();
        await this.neo4jService.executeWrite(
          `${actorMatch("a")}
           ${target.uid ? "MATCH (b:Entity {graph_id: $graphId, agent_uid: $targetUid})" : "MATCH (b:Entity {graph_id: $graphId}) WHERE elementId(b) = $targetNodeId"}
           MERGE (a)-[r:INTERACTED_WITH {graph_id: $graphId}]->(b)
           ON CREATE SET r.round = $round, r.count = 1, r.actions = [$actionType]
           ON MATCH SET r.round = $round, r.count = r.count + 1, r.actions = r.actions + [$actionType]`,
          { graphId, agentUid: agentUid ?? null, agentNodeId: actor.nodeId, targetUid: target.uid ?? null, targetNodeId: target.nodeId, round, actionType },
        );
    }
    // 3. 实体状态更新(立场/属性)——写独立字段 state,不覆盖档案 attributes
    // (attributes 是 NER/智能体的档案属性;仿真状态是时间线快照,存 e.state)。
    if (entityState && Object.keys(entityState).length > 0) {
      await active();
        await this.neo4jService.executeWrite(
          `${actorMatch("e")}
           SET e.state = $state, e.updated_round = $round`,
          { graphId, agentUid: agentUid ?? null, agentNodeId: actor.nodeId, state: JSON.stringify(entityState), round },
        );
    }
  }

  /** Project same-response observations after profiles exist; processed counts inputs, not new edges. */
  async projectStructuredRelations(graphId: string, input: {
    entities?: ReadonlyArray<{ name: string; type?: string }>;
    relations: ReadonlyArray<StructuredCreationRelation>;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<{ processed: number; pending: StructuredCreationRelation[] }> {
    const active = async () => { input.signal?.throwIfAborted(); await input.assertActive?.(); input.signal?.throwIfAborted(); };
    await active();
    if (!input.relations.length) return { processed: 0, pending: [] };
    const names = [...new Set(input.relations.flatMap(relation => [relation.from, relation.to]))];
    const rows = await this.neo4jService.executeRead<{ name: string; matches: number }>(
      `MATCH (n:Entity {graph_id: $graphId}) WHERE n.name IN $names
       RETURN n.name AS name, count(n) AS matches`, { graphId, names });
    await active();
    const resolved = new Set(rows.filter(row => Number(row.matches) === 1).map(row => row.name));
    const ready = input.relations.filter(relation => resolved.has(relation.from) && resolved.has(relation.to));
    const pending = input.relations.filter(relation => !resolved.has(relation.from) || !resolved.has(relation.to));
    const types = new Map((input.entities ?? []).filter(entity => entity.type).map(entity => [entity.name, entity.type!]));
    await this.upsertEntityRelations(graphId, ready.map(relation => ({ ...relation,
      evidence: relation.evidence ?? "", chapters: [...(relation.chapters ?? [])] })), types, active);
    return { processed: ready.length, pending };
  }

  async addText(graphId: string, text: string): Promise<string> {
    const episodeId = uuidv4();

    const extraction = await this.extractFromText(graphId, text);

    // Create nodes and edges in Neo4j
    for (const entity of extraction.entities) {
      // 描述性事件短语过滤(启发式兜底——NER 提示词已拒绝,漏网时再拦一道):
      // 名称以动作/事件标记开头(首次撞鬼/觉醒舔狗术/进入秘境)是事件描述,
      // 不是命名实体——跳过,避免「首次撞鬼→鬼物」这类错误实体。
      if (DESCRIPTIVE_ENTITY_PATTERN.test(entity.name)) continue;
      const nodeId = uuidv4();
      const labels = ['Entity', entity.type];
      const personaJson = entity.persona && Object.keys(entity.persona).length > 0
        ? JSON.stringify(entity.persona)
        : null;
      await this.neo4jService.executeWrite(
        `MERGE (n:Entity {graph_id: $graphId, name: $name})
         // 同名角色只在本书内归一，书内事实不跨作品复用。
         SET n.uuid = coalesce(n.uuid, $nodeId),
             n.graph_id = coalesce(n.graph_id, $graphId),
             // 类型保护:已有具体类型(人类/势力——智能体权威)不被 NER 泛化
             // 类型(Entity/缺失)覆盖;节点无类型或为泛化 Entity 时才写入。
             n.type = CASE WHEN n.type IS NULL OR n.type = 'Entity' THEN $type ELSE n.type END,
             // attributes 只在节点无值时写入(NER 属性是抽取视角,不是档案权威)。
             n.attributes = coalesce(n.attributes, $attributes),
             n.summary = coalesce(n.summary, $summary),
             n.persona = coalesce(n.persona, $persona),
             n.profile = coalesce(n.profile, $profile),
             n.episode_id = coalesce(n.episode_id, $episodeId)
         WITH n
         MATCH (g:Graph {id: $graphId})
         MERGE (g)-[:HAS_ENTITY]->(n)
         // 实体归属本体类型(结构化——查询按类型直接跳)
         FOREACH (t IN CASE WHEN $type IS NOT NULL THEN [1] ELSE [] END |
           MERGE (et:EntityType {graph_id: $graphId, name: $type})
           MERGE (n)-[:BELONGS_TO]->(et)
         )`,
        {
          nodeId,
          graphId,
          name: entity.name,
          // 实体类型规范化:NER 输出的 type 常为 Entity/空——按名字关键词
          // 启发式归类(职业/物品/能力/概念/势力/地点),分类匹配与模板分发
          // 才有依据(否则「殖装机甲」type=Entity,永远落不到物品分类)。
          type: normalizeEntityType(entity.name, entity.type),
          attributes: JSON.stringify(entity.attributes),
          // 档案摘要:profile(LLM 生成)优先;缺失时不降级抽原文上下文——
          // extractEntityContext 找的是全文首个名字位置,可能命中别的实体段落
          // (如世界观/别人档案里提到该名字),导致节点展示错误内容。
          // 空摘要由后续智能体档案写入(角色设计步骤产出 → 图谱)补全。
          summary: entity.profile?.trim() ?? "",
          persona: personaJson,
          profile: entity.profile?.trim() ?? null,
          episodeId,
        },
      );
    }

    await this.upsertEntityRelations(graphId, extraction.relations.map(relation=>({
      from:relation.source,to:relation.target,type:relation.type,evidence:relation.fact,chapters:[],
    })),new Map(extraction.entities.map(entity=>[entity.name,entity.type])));

    return episodeId;
  }

  /**
   * 分块 NER 抽取(单一事实源):长文本按 ~2000 字 + 100 字重叠分块,逐块抽取合并去重。
   * addText(建图) 与 extractChunkEntities(NER 入库建「块 → 实体」边) 共用,保证同一套 NER。
   */
  private async extractFromText(graphId: string, text: string): Promise<{ entities: EntityResult[]; relations: RelationResult[] }> {
    const ontology = await this.getOntology(graphId);
    const chunks = this.textProcessor.splitText(text, 2000, 100);
    const mergedEntities = new Map<string, EntityResult>();
    const mergedRelations: RelationResult[] = [];
    for (const chunk of chunks) {
      const extraction = await this.nerExtractor.extract(chunk, ontology || {});
      for (const entity of extraction.entities) {
        const key = String(entity.name ?? "").toLowerCase();
        if (!key) continue;
        if (!mergedEntities.has(key)) mergedEntities.set(key, entity);
      }
      mergedRelations.push(...extraction.relations);
    }
    return { entities: [...mergedEntities.values()], relations: mergedRelations };
  }

  /**
   * 块级实体抽取(NER 入库 1.1):返回清理后的实体名+规范化类型,不写节点。
   * 调用方把结果喂给 TianwangChunkStore.linkChunkGraph,建「块 → Entity」BELONGS_TO 边,
   * 实现「命中块即关联实体」的彻底入库。
   */
  async extractChunkEntities(graphId: string, text: string): Promise<ReadonlyArray<{ name: string; type: string }>> {
    const extraction = await this.extractFromText(graphId, text);
    return extraction.entities
      .filter((entity) => !DESCRIPTIVE_ENTITY_PATTERN.test(entity.name))
      .map((entity) => ({ name: entity.name, type: normalizeEntityType(entity.name, entity.type) }));
  }

  /**
   * Add text chunks in parallel with progress tracking.
   */
  async addTextBatches(
    graphId: string,
    chunks: string[],
    maxWorkers: number = 6,
    progressCallback?: (message: string, progress: number) => void,
  ): Promise<string[]> {
    const episodeUuids: string[] = [];
    const totalChunks = chunks.length;
    let completed = 0;

    

    // Process chunks sequentially with concurrency control
    const concurrency = maxWorkers;
    for (let i = 0; i < chunks.length; i += concurrency) {
      const batch = chunks.slice(i, i + concurrency);
      const promises = batch.map(async (chunk, batchIdx) => {
        const chunkIdx = i + batchIdx + 1;
        const chunkPreview = chunk.substring(0, 80).replace(/\n/g, ' ');
        

        const t0 = Date.now();
        try {
          const episodeId = await this.addText(graphId, chunk);
          const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
          
          return episodeId;
        } catch (e) {
          
          throw e;
        }
      });

      const results = await Promise.all(promises);
      episodeUuids.push(...results);
      completed += batch.length;

      if (progressCallback) {
        progressCallback(`Chunk ${completed}/${totalChunks} done`, completed / totalChunks);
      }
    }

    
    return episodeUuids;
  }

  /**
   * Get complete graph data.
   */
  /** 查图谱节点(uuid 匹配 Entity)——前端节点详情直接查图谱(不再走 tianmo.db node_cards)。 */
  async getNodeByUuid(graphId: string, uuid: string): Promise<Record<string, unknown> | null> {
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (n:Entity {graph_id: $graphId, uuid: $uuid}) RETURN n`,
      { graphId, uuid },
    );
    const first = rows[0] as { n?: unknown } | undefined;
    const node = (first?.n as Record<string, unknown> | undefined) ?? null;
    if (!node) return null;
    const props = (node.properties as Record<string, unknown> | undefined)
      ?? (typeof (node as { properties?: unknown }).properties === "function"
        ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
        : node);
    return props as Record<string, unknown>;
  }

  /** 节点的关联关系(Entity ↔ Entity 边——谁连到谁/什么关系)。 */
  async getNodeRelations(graphId: string, nodeName: string): Promise<ReadonlyArray<{ direction: "out" | "in"; relation: string; target: string }>> {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (a:Entity {graph_id: $graphId, name: $nodeName})-[r]-(b:Entity {graph_id: $graphId})
         WHERE elementId(a) <> elementId(b)
         RETURN type(r) AS rel, b.name AS target, startNode(r) = a AS outgoing`,
        { graphId, nodeName },
      );
      return rows.map((row) => {
        return {
          direction: row.outgoing ? ("out" as const) : ("in" as const),
          relation: String(row.rel ?? ""),
          target: String(row.target ?? ""),
        };
      });
  }

  /** Simulation reads only its participants; endpoints stay stable UIDs even when names coincide. */
  async getAgentRelations(input: { graphId: string; agentUids: readonly string[] }): Promise<ReadonlyArray<GraphAgentRelation>> {
    if (!input.agentUids.length) return [];
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `UNWIND $agentUids AS uid
       MATCH (a:Entity {graph_id: $graphId, agent_uid: uid})-[r]-(b:Entity {graph_id: $graphId})
       WHERE elementId(a) <> elementId(b)
       RETURN a.agent_uid AS uid, a.name AS source, type(r) AS rel, b.name AS target,
         b.agent_uid AS targetUid, b.entity_uid AS targetEntityUid,
         CASE WHEN startNode(r) = a THEN 'out' ELSE 'in' END AS direction`,
      { graphId: input.graphId, agentUids: [...new Set(input.agentUids)] },
    );
    return rows.map(row => ({
      uid: String(row.uid), source: String(row.source ?? ""),
      direction: row.direction === "out" ? "out" : "in",
      relation: String(row.rel ?? ""), target: String(row.target ?? ""),
      ...(row.targetUid ? { targetUid: String(row.targetUid) } : {}),
      ...(row.targetEntityUid ? { targetEntityUid: String(row.targetEntityUid) } : {}),
    }));
  }

  private mapAgentEvent(row: Record<string, unknown>, defaultName = ""): GraphAgentEvent {
    const name = String(row.name ?? defaultName);
    const uid = row.agentUid ?? row.uid;
    return {
      ...(uid ? { uid: String(uid) } : {}), name,
      ...(row.eventId ? { eventId: String(row.eventId) } : {}),
      round: graphInt(row.round), action: String(row.action ?? ""), content: String(row.content ?? ""),
      material: normalizeSimulationMaterial(row.material, {
        dialogue: String(row.content ?? ''), character: { name, ...(uid ? { uid: String(uid) } : {}) },
        scene: { ...(row.storyTime ? { time: String(row.storyTime) } : {}), ...(row.location ? { location: String(row.location) } : {}) },
        ...(row.purpose ? { purpose: String(row.purpose) } : {}),
        source: { graphId: String(row.graphId ?? ""), round: graphInt(row.round), actionType: String(row.action ?? ''),
          ...(row.runId ? { runId: String(row.runId) } : {}), ...(row.chapter !== null && row.chapter !== undefined ? { chapter: graphInt(row.chapter) } : {}) },
      }),
    };
  }

  async getAgentEvents(input: { graphId: string; agentUids: readonly string[]; runId?: string; round?: number; throughRound?: number; limit?: number }): Promise<ReadonlyArray<GraphAgentEvent>> {
    if (!input.agentUids.length) return [];
    const predicates = [input.runId !== undefined ? "e.run_id = $runId" : "", input.round !== undefined ? "e.round = $round" : "", input.throughRound !== undefined ? "e.round <= $throughRound" : ""].filter(Boolean);
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `UNWIND $agentUids AS uid
       MATCH (agent:Entity {graph_id: $graphId, agent_uid: uid})-[:PERFORMED]->(e:SimEvent {graph_id: $graphId})
       ${predicates.length ? `WHERE ${predicates.join(" AND ")}` : ""}
       RETURN agent.agent_uid AS uid, agent.name AS name, e.id AS eventId,
         e.round AS round, e.action AS action, e.content AS content, e.material_json AS material,
         e.run_id AS runId, e.agent_uid AS agentUid, e.chapter AS chapter, e.story_time AS storyTime,
         e.location AS location, e.purpose AS purpose
       ORDER BY e.round DESC${input.limit === undefined ? "" : " LIMIT toInteger($limit)"}`,
      { graphId: input.graphId, agentUids: [...new Set(input.agentUids)],
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.round !== undefined ? { round: input.round } : {}),
        ...(input.throughRound !== undefined ? { throughRound: input.throughRound } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}) },
    );
    return rows.map(row => this.mapAgentEvent({ ...row, graphId: input.graphId }));
  }

  /** 节点的活动(SimEvent——agent PERFORMED 的事件时间线)。 */
  async getNodeEvents(graphId: string, nodeName: string, limit = 20): Promise<ReadonlyArray<{ round: number; action: string; content: string; material: SimulationMaterial }>> {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (agent:Entity {graph_id: $graphId, name: $nodeName})-[:PERFORMED]->(e:SimEvent {graph_id: $graphId})
         RETURN e.round AS round, e.action AS action, e.content AS content, e.material_json AS material,
                e.run_id AS runId, e.agent_uid AS agentUid, e.chapter AS chapter, e.story_time AS storyTime,
                e.location AS location, e.purpose AS purpose
         ORDER BY e.round DESC LIMIT toInteger($limit)`,
        { graphId, nodeName, limit },
      );
      return rows.map(row => this.mapAgentEvent({ ...row, graphId }, nodeName));
  }

  /** 实体出场的章节列表（FEATURES 边 → Chapter.number/title，按章序）。 */
  async getNodeChapters(graphId: string, nodeName: string, limit = 30): Promise<ReadonlyArray<{ number: number; title: string; summary: string }>> {
    try {
      // FEATURES 边的方向历史上两种写法都有（Chapter→Entity / Entity→Chapter），不锁方向；
      // LIMIT 直接拼（neo4j 驱动对 $param 要求 Integer 类型，JS number 会静默报错被 catch 吃掉）
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (a:Entity {graph_id: $graphId, name: $nodeName})-[:FEATURES]-(c:Chapter)
         RETURN c.number AS num, c.title AS title, c.summary AS summary ORDER BY num ASC LIMIT ${Math.max(1, Math.min(limit, 200))}`,
        { graphId, nodeName },
      );
      return rows.map((row) => ({
        number: graphInt(row.num),
        title: String(row.title ?? ""),
        summary: String(row.summary ?? ""),
      }));
    } catch {
      return [];
    }
  }

  /** 母本完整快照：分开分页读取，避免类型×实体×邻接的笛卡尔放大。 */
  async loadBookTemplate(bookId: string): Promise<{
    entityTypes: ReadonlyArray<{ name: string; description?: string; attributes?: ReadonlyArray<string> }>;
    entities: ReadonlyArray<{ name: string; type?: string; attributes?: string; persona?: string; profile?: string; summary?: string }>;
    relations: ReadonlyArray<{ source: string; target: string; relation: string }>;
  }> {
    const entityTypes = new Map<string, { name: string; description?: string; attributes?: ReadonlyArray<string> }>();
    const entities = new Map<string, { name: string; type?: string; attributes?: string; persona?: string; profile?: string; summary?: string }>();
    const relations = new Map<string, { source: string; target: string; relation: string }>();
    // LIMIT 仅是传输批量，不是知识条数上限；每页消费后继续，直至读完。
    const readPages = async (cypher: string, consume: (row: Record<string, unknown>) => void): Promise<void> => {
      let after = "";
      while (true) {
        const rows = await this.neo4jService.executeRead<Record<string, unknown>>(cypher, { bookId, after });
        for (const row of rows) consume(row);
        if (rows.length < 128) break;
        const next = String(rows.at(-1)?._cursor ?? "");
        if (!next || next <= after) throw new Error("母本图谱分页游标未前进");
        after = next;
      }
    };
    await readPages(
      `MATCH (g:Graph {graph_id: $bookId})-[:HAS_TYPE]->(t:EntityType)
       WHERE elementId(t) > $after
       WITH DISTINCT t ORDER BY elementId(t) LIMIT 128
       RETURN elementId(t) AS _cursor, t.name AS name, t.description AS description, t.attributes AS attributes
       ORDER BY _cursor`,
      row => {
        if (!row.name) return;
        entityTypes.set(String(row.name), { name: String(row.name),
          description: row.description ? String(row.description) : undefined,
          attributes: Array.isArray(row.attributes) ? row.attributes.map(String) : undefined });
      },
    );
    await readPages(
      `MATCH (g:Graph {graph_id: $bookId})-[:HAS_ENTITY]->(n:Entity)
       WHERE elementId(n) > $after
       WITH DISTINCT n ORDER BY elementId(n) LIMIT 128
       RETURN elementId(n) AS _cursor, n.name AS name, n.type AS type, n.attributes AS attributes,
              n.persona AS persona, n.profile AS profile, n.summary AS summary
       ORDER BY _cursor`,
      row => {
        if (!row.name) return;
        entities.set(String(row.name), { name: String(row.name), type: row.type ? String(row.type) : undefined,
          attributes: row.attributes ? String(row.attributes) : undefined,
          persona: row.persona ? String(row.persona) : undefined,
          profile: row.profile ? String(row.profile) : undefined,
          summary: row.summary ? String(row.summary) : undefined });
      },
    );
    await readPages(
      `MATCH (g:Graph {graph_id: $bookId})-[:HAS_ENTITY]->(n:Entity)-[r]->(m:Entity)
       WHERE elementId(r) > $after AND EXISTS { MATCH (g)-[:HAS_ENTITY]->(m) }
       WITH DISTINCT r, n, m ORDER BY elementId(r) LIMIT 128
       RETURN elementId(r) AS _cursor, n.name AS source, m.name AS target, type(r) AS relation
       ORDER BY _cursor`,
      row => {
        if (!row.source || !row.target || row.source === row.target) return;
        const relation = { source: String(row.source), target: String(row.target), relation: String(row.relation) };
        relations.set(JSON.stringify(relation), relation);
      },
    );
    return { entityTypes: [...entityTypes.values()], entities: [...entities.values()], relations: [...relations.values()] };
  }

  /** 书名/简介落图谱:Graph.synopsis 属性(查书能查简介——智能问答)。 */
  async setBookSynopsis(bookId: string, title: string, synopsis: string): Promise<void> {
    if (!bookId) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         SET g.title = $title, g.synopsis = $synopsis`,
        { bookId, title, synopsis },
      );
    } catch (error) {
      warnGraphWrite("书简介", error);
    }
  }

  /**
   * 章节落图谱：Chapter 节点只存**引用**（章号、标题、真相源路径、内容指纹、字数），不存正文全文。
   * 正文唯一真相源在书稿存储（PG + 对象存储）；要全文按 object_path 去取，检索走 RAG 正文块。
   * 以前这里存全文，并在流程推进时用步骤快照覆盖——修订过的章节在图谱里永远是旧版本（2026-09-24）。
   */
  async setChapter(bookId: string, input: { number: number; title: string; objectPath?: string; contentSha256?: string; wordCount?: number }): Promise<void> {
    if (!bookId) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         MERGE (c:Chapter {graph_id: $bookId, number: $number})
         SET c.title = $title, c.object_path = $objectPath, c.content_sha256 = $contentSha256,
             c.word_count = $wordCount, c.updated_at = datetime()
         REMOVE c.content
         WITH c, g
         MERGE (g)-[:HAS_CHAPTER]->(c)`,
        {
          bookId, number: input.number, title: input.title,
          objectPath: input.objectPath ?? null, contentSha256: input.contentSha256 ?? null, wordCount: input.wordCount ?? null,
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] setChapter FAILED: ${message}`);
    }
  }

  /** Clear the source reference for an existing chapter while preserving its graph node and semantic data. */
  async clearChapterSource(graphId: string, number: number): Promise<void> {
    if (!graphId) return;
    await this.neo4jService.executeWrite(
      `MATCH (c:Chapter {graph_id: $graphId, number: $number})
       SET c.object_path = null, c.content_sha256 = null, c.word_count = 0, c.updated_at = datetime()
       REMOVE c.content`,
      { graphId, number },
    );
  }

  /** 书的图谱节点关联流派:Graph.genre_id + (g)-[:HAS_GENRE]->(genre)——查书能查到流派。 */
  async linkGenre(bookId: string, genreName: string): Promise<void> {
    if (!bookId || !genreName) return;
    // 书配置的 genre 是中文流派名(都市诡异·灵异复苏),Genre 节点 name 是英文 id——
    // 先按中文匹配逻辑解析成规范 id(loadGenre 已实现),解析不到则跳过。
    const resolved = (await this.loadGenre(genreName))?.name;
    if (!resolved) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         MERGE (genre:Genre {name: $genreName})
         SET g.genre_id = $genreName
         MERGE (g)-[:HAS_GENRE]->(genre)`,
        { bookId, genreName: resolved },
      );
    } catch (error) {
      warnGraphWrite("书—流派关联", error);
    }
  }

  /** 书 → 所用设定关联(USES_SETTING 边——「通过书查设定」的知识库查询面)。 */
  async markBookSetting(bookId: string, settingName: string): Promise<void> {
    if (!bookId || !settingName) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         MATCH (s:Setting {name: $settingName})
         MERGE (g)-[:USES_SETTING]->(s)`,
        { bookId, settingName },
      );
    } catch (error) {
      warnGraphWrite("书—设定关联", error);
    }
  }

  /** 书 → 流派全部设定关联(该流派 BELONGS_TO 的 Setting 一次挂齐——流派设定即书所用设定)。 */
  async linkBookGenreSettings(bookId: string, genreName: string): Promise<void> {
    if (!bookId || !genreName) return;
    // 同 linkGenre:中文流派名先解析为规范 id。
    const resolved = (await this.loadGenre(genreName))?.name;
    if (!resolved) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         MATCH (s:Setting)-[:BELONGS_TO]->(genre:Genre {name: $genreName})
         MERGE (g)-[:USES_SETTING]->(s)`,
        { bookId, genreName: resolved },
      );
    } catch (error) {
      warnGraphWrite("书—流派设定关联", error);
    }
  }

  /** 书 → 拆书母本模板关联(USES_TEMPLATE 边——二创/续写书引用母本)。 */
  async markBookTemplate(bookId: string, skillId: string): Promise<void> {
    if (!bookId || !skillId) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId})
         MERGE (t:NovelTemplate {id: $skillId})
         MERGE (g)-[:USES_TEMPLATE]->(t)`,
        { bookId, skillId },
      );
    } catch (error) {
      warnGraphWrite("书—模板关联", error);
    }
  }

  /** 查书的流派(图谱——Graph.genre_id → Genre 内容)。 */
  async loadBookGenre(bookId: string): Promise<{ name: string; content?: string; filePath?: string } | null> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph {graph_id: $bookId})-[:HAS_GENRE]->(genre:Genre)
         RETURN genre
         ORDER BY CASE WHEN genre.file_path IS NOT NULL THEN 0 ELSE 1 END
         LIMIT 1`,
        { bookId },
      );
      const first = rows[0] as { genre?: unknown } | undefined;
      const node = (first?.genre as Record<string, unknown> | undefined) ?? null;
      if (!node) return null;
      const props = (node.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown }).properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node);
      return {
        name: String(props.name ?? ""),
        content: props.content ? String(props.content) : undefined,
        filePath: props.file_path ? String(props.file_path) : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * 作者库入库:Author + SourceBook + WRITES 边(天王模板作者/作品目录——
   * 拆书模板经 sourceBookId 关联到 SourceBook,「作者→书→拆书模板」链路成图)。
   */
  async registerAuthorBook(input: {
    name: string;
    slug: string;
    category: string;
    label: string;
    shortBio: string;
    books: ReadonlyArray<{
      title: string;
      slug: string;
      year: string;
      category: string;
      tags: ReadonlyArray<string>;
      shortDesc: string;
    }>;
  }): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MERGE (a:Author {slug: $authorSlug})
         SET a.name = $name, a.category = $category, a.label = $label,
             a.short_bio = $shortBio
         WITH a
         UNWIND $books AS b
         MERGE (book:SourceBook {slug: b.slug})
         SET book.title = b.title, book.year = b.year, book.category = b.category,
             book.tags = b.tags, book.short_desc = b.shortDesc
         MERGE (a)-[:WRITES]->(book)`,
        {
          authorSlug: input.slug,
          name: input.name,
          category: input.category,
          label: input.label,
          shortBio: input.shortBio,
          books: input.books.map((b) => ({
            title: b.title,
            slug: b.slug,
            year: b.year,
            category: b.category,
            tags: [...b.tags],
            shortDesc: b.shortDesc,
          })),
        },
      );
    } catch (error) {
      warnGraphWrite("作者—书关联", error);
    }
  }

  /** 拆书模板 → 母本关联:NovelTemplate 节点挂 DECONSTRUCTED_FROM → SourceBook。 */
  async linkNovelTemplate(input: { skillId: string; sourceBookSlug: string }): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MERGE (t:NovelTemplate {id: $skillId})
         WITH t
         OPTIONAL MATCH (book:SourceBook {slug: $slug})
         FOREACH (_ IN CASE WHEN book IS NOT NULL THEN [1] ELSE [] END |
           MERGE (t)-[:DECONSTRUCTED_FROM]->(book))`,
        { skillId: input.skillId, slug: input.sourceBookSlug },
      );
    } catch (error) {
      warnGraphWrite("小说模板关联", error);
    }
  }

  /** 流派库入图谱:Genre 节点(内容 + file_path 引用源 md——智能问答知识库)。 */
  async setGenre(input: { name: string; content: string; filePath: string; zhName?: string }): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MERGE (g:Genre {name: $name})
         SET g.content = $content, g.file_path = $filePath, g.updated_at = datetime(),
             g.zh_name = coalesce($zhName, g.zh_name)`,
        { name: input.name, content: input.content.replace(/\\n/g, "\n"), filePath: input.filePath, zhName: input.zhName ?? null },
      );
    } catch (error) {
      warnGraphWrite("流派", error);
    }
  }

  /**
   * 官方资产平台化(模板沉淀,register-platform-library 调用):
   * 内置设定(builtin/genre)与分类模板(builtin)升级为 source="platform",
   * 成为「官网资产」——前端按官网/本地规范展示(浏览公开/使用会员)。
   * 守卫:manual/user/deconstruction 等用户数据绝不触碰;幂等可重复执行。
   */
  async upgradeOfficialAssetsToPlatform(): Promise<{ settings: number; templates: number }> {
    const run = async (cypher: string): Promise<number> => {
      const result = await this.neo4jService.executeWrite(cypher);
      const value = result.records[0]?.get("count") as unknown as number | { toNumber(): number } | undefined;
      return typeof value === "number" ? value : (value?.toNumber?.() ?? 0);
    };
    const settings = await run(
      `MATCH (n:Setting) WHERE n.source IN ['builtin', 'genre'] SET n.source = 'platform' RETURN count(n) AS count`,
    );
    const templates = await run(
      `MATCH (n:AgentTemplate) WHERE n.source = 'builtin' SET n.source = 'platform' RETURN count(n) AS count`,
    );
    return { settings, templates };
  }

  /** 删除流派节点(题材页删除自定义流派时同步——文件真相源,图谱仅索引)。 */
  async removeGenre(name: string): Promise<void> {    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Genre {name: $name}) DETACH DELETE g`,
        { name },
      );
    } catch (error) {
      warnGraphWrite("流派删除", error);
    }
  }

  /** 查流派(图谱 Genre 节点——先图谱;详情读 file_path 源文件)。 */
  async loadGenre(name: string): Promise<{ name: string; content: string; filePath?: string } | null> {
    try {
      // 中文流派名匹配(45 个流派全量 JS 匹配最可靠):精确 id → 精确中文名 →
      // 互相包含 → 关键词交集(都市诡异·灵异复苏 → 都市/诡异/灵异 → 诡异流/都市灵异)。
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Genre) RETURN g`,
        {},
      );
      const genres = rows
        .map((row) => {
          const node = (row.g as Record<string, unknown> | undefined) ?? null;
          const props = (node?.properties as Record<string, unknown> | undefined)
            ?? (typeof (node as { properties?: unknown } | undefined)?.properties === "function"
              ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
              : node ?? {});
          return {
            id: String(props.name ?? ""),
            zhName: String(props.zh_name ?? ""),
            content: String(props.content ?? ""),
            filePath: props.file_path ? String(props.file_path) : undefined,
          };
        })
        .filter((g) => g.id);
      if (genres.length === 0) return null;
      const target = name.trim();
      // 1. 精确 id / 精确中文名——官方流派节点(有 file_path=流派库导入)优先;
      //    历史脏节点(中文名无 file_path,旧 bug 产物)只作最后兜底。
      const exact = genres.filter((g) => g.id === target || g.zhName === target);
      let hit = exact.find((g) => g.filePath);
      if (!hit) {
        // 2. 关键词交集:2 字滑动切分(都市诡异·灵异复苏 → 都市/诡异/灵异/复苏…),
        //    只考虑有 zh_name 的官方流派(脏节点无 zh_name 被排除)。
        const kws = new Set<string>();
        for (const part of target.split(/[·/\s]+/)) {
          if (part.length >= 2) kws.add(part);
          for (let i = 0; i + 2 <= part.length; i++) kws.add(part.slice(i, i + 2));
        }
        let best: typeof genres[number] | undefined;
        let bestScore = 0;
        for (const g of genres) {
          if (!g.zhName) continue;
          const score = [...kws].filter((k) => g.zhName.includes(k) || g.id.includes(k)).length;
          if (score > bestScore) {
            bestScore = score;
            best = g;
          }
        }
        hit = bestScore > 0 ? best : undefined;
      }
      if (!hit) hit = exact[0]; // 仅脏节点精确命中:兜底采用(比返回 null 好)。
      if (!hit) return null;
      return { name: hit.id, content: hit.content, filePath: hit.filePath };
    } catch {
      return null;
    }
  }

  /** 全量流派库列表(官方流派——有 zh_name 的节点;供能力库/斜杠菜单展示)。 */
  async listGenres(): Promise<ReadonlyArray<{ id: string; zhName: string; filePath?: string }>> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Genre) WHERE g.zh_name IS NOT NULL
         RETURN g.name AS id, g.zh_name AS zhName, g.file_path AS filePath
         ORDER BY g.name`,
        {},
      );
      return rows
        .map((row) => ({
          id: String(row.id ?? ""),
          zhName: String(row.zhName ?? ""),
          filePath: row.filePath ? String(row.filePath) : undefined,
        }))
        .filter((g) => g.id && g.zhName);
    } catch {
      return [];
    }
  }

  /** 严格按 id 读流派内容(能力库下载用——不做模糊匹配)。 */
  async loadGenreById(id: string): Promise<{ id: string; zhName: string; content: string } | null> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Genre {name: $id}) RETURN g LIMIT 1`,
        { id },
      );
      const first = rows[0] as { g?: unknown } | undefined;
      const node = (first?.g as Record<string, unknown> | undefined) ?? null;
      if (!node) return null;
      const props = (node.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown }).properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node);
      return {
        id: String(props.name ?? id),
        zhName: String(props.zh_name ?? ""),
        content: String(props.content ?? ""),
      };
    } catch {
      return null;
    }
  }

  /**
   * 流派集群统计：每个官方流派名下有几本书、多少个设定智能体。
   *
   * 「流派专家团」不是前端包装——它由 HAS_GENRE 边真实聚合：
   * 写书侧 createBook/upsertBook 建边，拆书侧拆完转 ready 时建边
   * （deconstruction-run.ts linkDeconstructedBookGenre），这里只是把边数出来。
   */
  async listGenreClusterStats(): Promise<ReadonlyArray<{ id: string; zhName: string; bookCount: number; agentCount: number }>> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Genre) WHERE g.zh_name IS NOT NULL
         OPTIONAL MATCH (b:Graph)-[:HAS_GENRE]->(g)
         OPTIONAL MATCH (b)-[:HAS_ENTITY]->(e:Entity)
         WHERE e.persona IS NOT NULL AND e.persona <> ''
         RETURN g.name AS id, g.zh_name AS zhName,
                count(DISTINCT b) AS bookCount,
                count(DISTINCT e) AS agentCount`,
        {},
      );
      return rows
        .map((row) => ({
          id: String(row.id ?? ""),
          zhName: String(row.zhName ?? ""),
          bookCount: graphInt(row.bookCount),
          agentCount: graphInt(row.agentCount),
        }))
        .filter((g) => g.id && g.zhName);
    } catch {
      return [];
    }
  }

  /**
   * 一个流派的完整集群：名下书目（各带智能体数）+ 跨书精选智能体（按剧情权重排序）。
   *
   * 三层关系的查询出口：流派 →（HAS_GENRE）→ 书 →（HAS_ENTITY）→ 智能体。
   * 图谱不可用时返回 null，由调用方决定回落（不在这里吞成空数组——
   * 「这个流派还没有书」和「图谱挂了」是两回事）。
   */
  async loadGenreCluster(id: string, card = false): Promise<{
    books: ReadonlyArray<{ id: string; title: string; agentCount: number }>;
    agents: ReadonlyArray<GraphAgentProfile>;
  } | null> {
    try {
      const bookRows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (b:Graph)-[:HAS_GENRE]->(g:Genre {name: $id})
         OPTIONAL MATCH (b)-[:HAS_ENTITY]->(e:Entity)
         WHERE e.persona IS NOT NULL AND e.persona <> ''
         RETURN b.graph_id AS id, coalesce(b.title, b.name, b.graph_id) AS title,
                count(DISTINCT e) AS agentCount
         ORDER BY agentCount DESC`,
        { id },
      );
      const agentRows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (b:Graph)-[:HAS_GENRE]->(g:Genre {name: $id})
         MATCH (b)-[:HAS_ENTITY]->(n:Entity)
         WHERE n.persona IS NOT NULL AND n.persona <> ''
         RETURN ${card ? "n{.agent_uid,.name,.graph_id,.tier,.agentType,.plot_weight,.flow_tags,persona:substring(coalesce(n.persona,''),0,200),bio:substring(coalesce(n.bio,''),0,200)} AS n" : "n"} ORDER BY n.plot_weight DESC LIMIT 24`,
        { id },
      );
      return {
        books: bookRows.map((row) => ({
          id: String(row.id ?? ""),
          title: String(row.title ?? row.id ?? ""),
          agentCount: graphInt(row.agentCount),
        })).filter((b) => b.id),
        agents: agentRows.map((row) => this.mapAgentRow(row))
          .filter((a): a is GraphAgentProfile => a !== null),
      };
    } catch {
      return null;
    }
  }

  /** Skill 节点统一存储(平台化技能库——本地技能/拆书技能/平台技能单一事实源)。 */
  async upsertSkill(input: {
    id: string;
    name: string;
    description: string;
    whenToUse: string;
    triggers: ReadonlyArray<string>;
    sessionKinds: ReadonlyArray<string>;
    promptPacks: ReadonlyArray<string>;
    toolHints: ReadonlyArray<string>;
    body: string;
    source: string;
  }): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MERGE (s:Skill {id: $id})
         SET s.name = $name, s.description = $description, s.when_to_use = $whenToUse,
             s.triggers = $triggers, s.session_kinds = $sessionKinds,
             s.prompt_packs = $promptPacks, s.tool_hints = $toolHints,
             s.body = $body, s.source = $source, s.updated_at = datetime()`,
        {
          id: input.id,
          name: input.name,
          description: input.description,
          whenToUse: input.whenToUse,
          triggers: [...input.triggers],
          sessionKinds: [...input.sessionKinds],
          promptPacks: [...input.promptPacks],
          toolHints: [...input.toolHints],
          body: input.body,
          source: input.source,
        },
      );
    } catch (error) {
      console.warn(`[graph] upsertSkill(${input.id}) skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 列卡片只取展示字段；内容在 loadSkill 时读取。 */
  async listSkillCards(): Promise<ReadonlyArray<Pick<GraphSkillRecord, "id" | "name" | "description" | "whenToUse" | "source" | "updatedAt">>> {
    try {
      const rows = await this.neo4jService.executeRead<Pick<GraphSkillRecord, "id" | "name" | "description" | "whenToUse" | "source" | "updatedAt">>(
        `MATCH (s:Skill) RETURN s.id AS id, s.name AS name, coalesce(s.description,'') AS description,
           coalesce(s.when_to_use,'') AS whenToUse, coalesce(s.source,'platform') AS source, s.updated_at AS updatedAt
         ORDER BY s.name`, {});
      return rows.map((row) => ({
        id: String(row.id ?? ""), name: String(row.name ?? ""),
        description: String(row.description ?? ""), whenToUse: String(row.whenToUse ?? ""),
        source: String(row.source ?? "platform"), updatedAt: row.updatedAt ? String(row.updatedAt) : undefined,
      }));
    } catch { return []; }
  }

  /** 全量 Skill 节点列表(执行/整包导出)。 */
  async listSkills(): Promise<ReadonlyArray<GraphSkillRecord>> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (s:Skill) RETURN s ORDER BY s.name`,
        {},
      );
      return rows.map((row) => {
        const node = (row.s as Record<string, unknown> | undefined) ?? null;
        const props = (node?.properties as Record<string, unknown> | undefined)
          ?? (typeof (node as { properties?: unknown } | undefined)?.properties === "function"
            ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
            : node ?? {});
        return {
          id: String(props.id ?? ""),
          name: String(props.name ?? ""),
          description: String(props.description ?? ""),
          whenToUse: String(props.when_to_use ?? ""),
          triggers: Array.isArray(props.triggers) ? props.triggers.map(String) : [],
          sessionKinds: Array.isArray(props.session_kinds) ? props.session_kinds.map(String) : [],
          promptPacks: Array.isArray(props.prompt_packs) ? props.prompt_packs.map(String) : [],
          toolHints: Array.isArray(props.tool_hints) ? props.tool_hints.map(String) : [],
          body: String(props.body ?? ""),
          source: String(props.source ?? "platform"),
          updatedAt: props.updated_at ? String(props.updated_at) : undefined,
        };
      });
    } catch {
      return [];
    }
  }

  /** 按 id 读单个 Skill 节点。 */
  async loadSkill(id: string): Promise<GraphSkillRecord | null> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (s:Skill {id: $id}) RETURN s LIMIT 1`,
        { id },
      );
      const first = rows[0] as { s?: unknown } | undefined;
      const node = (first?.s as Record<string, unknown> | undefined) ?? null;
      if (!node) return null;
      const props = (node.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown }).properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node);
      return {
        id: String(props.id ?? id),
        name: String(props.name ?? ""),
        description: String(props.description ?? ""),
        whenToUse: String(props.when_to_use ?? ""),
        triggers: Array.isArray(props.triggers) ? props.triggers.map(String) : [],
        sessionKinds: Array.isArray(props.session_kinds) ? props.session_kinds.map(String) : [],
        promptPacks: Array.isArray(props.prompt_packs) ? props.prompt_packs.map(String) : [],
        toolHints: Array.isArray(props.tool_hints) ? props.tool_hints.map(String) : [],
        body: String(props.body ?? ""),
        source: String(props.source ?? "platform"),
        updatedAt: props.updated_at ? String(props.updated_at) : undefined,
      };
    } catch {
      return null;
    }
  }

  /** 删除 Skill 节点(本地技能删除时同步)。 */
  async removeSkill(id: string): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MATCH (s:Skill {id: $id}) DETACH DELETE s`,
        { id },
      );
    } catch (error) {
      warnGraphWrite("技能删除", error);
    }
  }

  /**
   * 注册一条统一设定(Setting 节点——方案 A+B 的单一事实源)。
   * 所有设定(流派设定/拆书资产/派生出的新分类)都经此入口入库:
   * domain 用统一设定域(system/race/force/skill/profession/artifact/faction/location/event/concept),
   * form=entity|category|rule;category 是派生源(种族/职业系列),entity 可直接成为智能体。
   * 流派内的设定额外挂 genre 关联(拆书补全流派时原地更新)。
   */
  async registerSetting(input: {
    domain: string;
    name: string;
    content: string;
    form: "entity" | "category" | "rule";
    source: "genre" | "deconstruction" | "derived" | "manual" | "builtin" | "platform";
    genre?: string;
    /** 中文别名(存储英文 code 时带中文标签,展示/RAG 检索用)。 */
    zhLabel?: string;
    /** 大文本设定(提示词/文档)的单一事实源文件——图谱存引用,查询时读文件。 */
    filePath?: string;
  }): Promise<void> {
    // 内容质量门槛:设定必须是实质描述(净长度 ≥ 20 字符);schema/自指元数据/
    // 单字枚举/标签式单行不入库。不达标直接跳过并告警,保证设定库全是有内容的标准条目。
    const content = input.content.replace(/\\n/g, "\n").trim();
    if (content.length < 20) {
      console.warn(`[settings] rejected thin setting: ${input.domain}/${input.name} (content=${content.length} chars)`);
      return;
    }
    try {
      await this.neo4jService.executeWrite(
        `MERGE (s:Setting {domain: $domain, name: $name})
         SET s.content = $content, s.form = $form, s.source = $source,
             s.zh_label = coalesce($zhLabel, s.zh_label),
             s.file_path = coalesce($filePath, s.file_path),
             s.updated_at = datetime()
         WITH s
         OPTIONAL MATCH (g:Genre {name: $genre})
         FOREACH (_ IN CASE WHEN g IS NOT NULL AND $genre IS NOT NULL THEN [1] ELSE [] END |
           MERGE (s)-[:BELONGS_TO]->(g))`,
        {
          domain: input.domain,
          name: input.name,
          content,
          form: input.form,
          source: input.source,
          genre: input.genre ?? null,
          zhLabel: input.zhLabel ?? null,
          filePath: input.filePath ?? null,
        },
      );
    } catch (error) {
      failGraphWrite("设定节点", error);
    }
  }

  /** 查统一设定(按 domain 过滤可空;name 精确/包含匹配)。 */
  async loadSettings(input: { domain?: string; name?: string }): Promise<ReadonlyArray<{
    domain: string;
    name: string;
    content: string;
    form: string;
    source: string;
    genre?: string;
  }>> {
    return querySettings(this.neo4jService, input);
  }

  /** 注册分类模板(AgentTemplate 节点——智能体分类模板进图谱,查询/派生锚定统一底层)。 */
  async registerAgentTemplate(input: {
    id: string;
    domain: string;
    name: string;
    zhName: string;
    form: "entity" | "category" | "rule";
    keywords: string[];
    content: string;
    source: "builtin" | "deconstruction" | "manual" | "platform";
    /** 派生规则(内置模板注册携带;图谱展示与手动模板不依赖)。 */
    derive?: "none" | "derive";
    deriveCount?: number;
    deriveNaming?: string;
  }): Promise<void> {
    try {
      // manual(用户手动新增/编辑)模板是用户数据:内置注册启动重跑时原样保留,
      // 不被内置内容覆盖(ON MATCH 时所有字段按 source 守卫)。
      await this.neo4jService.executeWrite(
        `MERGE (t:AgentTemplate {id: $id})
         ON CREATE SET t.domain = $domain, t.name = $name, t.zh_name = $zhName, t.form = $form,
             t.keywords = $keywords, t.content = $content, t.source = $source,
             t.derive = $derive, t.derive_count = $deriveCount, t.derive_naming = $deriveNaming,
             t.updated_at = datetime()
         ON MATCH SET
             t.domain = CASE WHEN t.source = 'manual' THEN t.domain ELSE $domain END,
             t.name = CASE WHEN t.source = 'manual' THEN t.name ELSE $name END,
             t.zh_name = CASE WHEN t.source = 'manual' THEN t.zh_name ELSE $zhName END,
             t.form = CASE WHEN t.source = 'manual' THEN t.form ELSE $form END,
             t.keywords = CASE WHEN t.source = 'manual' THEN t.keywords ELSE $keywords END,
             t.content = CASE WHEN t.source = 'manual' THEN t.content ELSE $content END,
             t.derive = CASE WHEN t.source = 'manual' THEN t.derive ELSE $derive END,
             t.derive_count = CASE WHEN t.source = 'manual' THEN t.derive_count ELSE $deriveCount END,
             t.derive_naming = CASE WHEN t.source = 'manual' THEN t.derive_naming ELSE $deriveNaming END,
             t.source = CASE WHEN t.source = 'manual' THEN 'manual' ELSE $source END,
             t.updated_at = datetime()`,
        {
          id: input.id,
          domain: input.domain,
          name: input.name,
          zhName: input.zhName,
          form: input.form,
          keywords: input.keywords,
          content: input.content,
          source: input.source,
          derive: input.derive ?? null,
          deriveCount: input.deriveCount ?? null,
          deriveNaming: input.deriveNaming ?? null,
        },
      );
    } catch (error) {
      failGraphWrite("智能体分类模板", error);
    }
  }

  /** 手动新增/编辑分类模板(source=manual——用户数据,内置注册不覆盖)。 */
  async upsertAgentTemplate(input: {
    id: string;
    domain: string;
    name: string;
    zhName: string;
    form: "entity" | "category" | "rule";
    keywords: string[];
    content: string;
  }): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MERGE (t:AgentTemplate {id: $id})
         SET t.domain = $domain, t.name = $name, t.zh_name = $zhName, t.form = $form,
             t.keywords = $keywords, t.content = $content, t.source = 'manual',
             t.updated_at = datetime()`,
        {
          id: input.id,
          domain: input.domain,
          name: input.name,
          zhName: input.zhName,
          form: input.form,
          keywords: input.keywords,
          content: input.content,
        },
      );
    } catch (error) {
      failGraphWrite("智能体模板", error);
    }
  }

  /** 删除手动模板(内置/拆书模板不可删——仅用户数据)。 */
  async removeAgentTemplate(id: string): Promise<boolean> {
    try {
      const result = await this.neo4jService.executeWrite(
        `MATCH (t:AgentTemplate {id: $id}) WHERE t.source = 'manual' DETACH DELETE t RETURN count(t) AS removed`,
        { id },
      );
      const removed = result.records[0]?.get("removed");
      return Number(removed) > 0;
    } catch {
      return false;
    }
  }

  /** 查分类模板(精确 id;可空 keyword 匹配中文名/关键词)。 */
  async loadAgentTemplate(input: { id?: string; keyword?: string }): Promise<ReadonlyArray<{
    id: string;
    domain: string;
    name: string;
    zhName: string;
    form: string;
    keywords: string[];
    content: string;
    source: string;
  }>> {
    return queryAgentTemplates(this.neo4jService, input);
  }

  /** 全局智能体资产列表(跨书——生成的画像卡片是固定资产,天王引擎「智能体资产」查看)。 */
  async listAgentAssets(limit = 500): Promise<ReadonlyArray<{
    name: string;
    type: string;
    tier: string;
    persona: string;
    bio: string;
    graphId: string;
  }>> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n:Entity) WHERE n.name IS NOT NULL
         RETURN n.name AS name, n.type AS type, n.tier AS tier,
                n.persona AS persona, n.bio AS bio, n.graph_id AS graphId
         ORDER BY n.name LIMIT $limit`,
        { limit },
      );
      return rows.map((row) => ({
        name: String(row.name ?? ""),
        type: String(row.type ?? "概念"),
        tier: String(row.tier ?? ""),
        persona: String(row.persona ?? ""),
        bio: String(row.bio ?? ""),
        graphId: row.graphId ? String(row.graphId) : "",
      }));
    } catch {
      return [];
    }
  }

  /**
   * 章计划节点细粒度挂载(章级知识库):每章的钩子/情绪目标挂到自己的 Chapter 节点。
   * 边界:只挂章级元数据(标题/章尾钩子/开章钩子/情绪目标),不挂正文全文;
   * Chapter 节点属书图(graph_id),删书时随书图清理;ending_hook 为空的章不建节点。
   */
  async upsertChapterPlanNodes(graphId: string, chapters: ReadonlyArray<{
    chapterNum: number;
    title: string;
    endingHook: string;
    openingHook?: string;
    targetEmotion?: string;
  }>): Promise<void> {
    const rows = chapters.filter((ch) => Number.isInteger(ch.chapterNum) && ch.endingHook.trim());
    if (rows.length === 0) return;
    try {
      await this.neo4jService.executeWrite(
        `UNWIND $chapters AS ch
         MATCH (g:Graph {graph_id: $graphId})
         MERGE (c:Chapter {graph_id: $graphId, chapter_num: ch.chapterNum})
         SET c.title = coalesce(ch.title, c.title),
             c.ending_hook = coalesce(ch.endingHook, c.ending_hook),
             c.opening_hook = coalesce(ch.openingHook, c.opening_hook),
             c.target_emotion = coalesce(ch.targetEmotion, c.target_emotion),
             c.updated_at = datetime()
         MERGE (g)-[:HAS_CHAPTER]->(c)`,
        {
          graphId,
          chapters: rows.map((ch) => ({
            chapterNum: ch.chapterNum,
            title: ch.title,
            endingHook: ch.endingHook.trim(),
            openingHook: ch.openingHook ?? null,
            targetEmotion: ch.targetEmotion ?? null,
          })),
        },
      );
    } catch (error) {
      failGraphWrite("章节节点", error);
    }
  }

  /**
   * 卷图大纲入图(写书产物=正向大纲):outline 确认后把每卷挂 Volume 节点,
   * 随写书进程即时完善模板资产(书 → HAS_VOLUME → 卷)。删书随书图清理。
   */
  async upsertVolumeNodes(graphId: string, volumes: ReadonlyArray<{
    volumeNum: number;
    title: string;
    summary: string;
  }>): Promise<void> {
    const rows = volumes.filter((v) => Number.isInteger(v.volumeNum) && (v.title.trim() || v.summary.trim()));
    if (rows.length === 0) return;
    try {
      await this.neo4jService.executeWrite(
        `UNWIND $volumes AS v
         MATCH (g:Graph {graph_id: $graphId})
         MERGE (vol:Volume {graph_id: $graphId, volume_num: v.volumeNum})
         SET vol.title = coalesce(v.title, vol.title),
             vol.summary = coalesce(v.summary, vol.summary),
             vol.updated_at = datetime()
         MERGE (g)-[:HAS_VOLUME]->(vol)`,
        {
          graphId,
          volumes: rows.map((v) => ({
            volumeNum: v.volumeNum,
            title: v.title.trim() || `第${v.volumeNum}卷`,
            summary: v.summary.trim() || v.title.trim(),
          })),
        },
      );
    } catch (error) {
      failGraphWrite("卷节点", error);
    }
  }

  /**
   * 统一模板落库(写书=拆书=同一套图谱):把 BookTemplateData 落到
   * Graph(元数据+技法风格+卷循环) / Setting(世界观+设定) / Volume(卷) / Entity(智能体 14 字段)。
   * 正文 Chapter 与 RAG chunk 由入库步骤(ingestChunks/setChapter)处理,这里不重复。
   */
  async upsertBook(bookData: BookTemplateData): Promise<void> {
    const {
      graphId, title, author, license, genre, synopsis, style, worldview,
      volumes, cycles, agents, settings, chapterCards, outlines, relations,
    } = bookData;
    const source = bookData.origin === "deconstructed" ? "deconstruction" : "manual";

    // 1. Graph 元数据 + 技法风格 + 卷循环(风格前置定死/拆书提取,统一存 Graph)。
    await this.neo4jService.executeWrite(
      `MERGE (g:Graph {graph_id: $graphId})
       SET g.id = coalesce(g.id, $graphId),
           g.title = $title,
           g.synopsis = $synopsis,
           g.genre_id = $genre,
           g.author = $author,
           g.license = $license,
           g.style = $styleJson,
           g.cycles = $cyclesJson,
           // 书 Skill 的创作上下文读 g.genre / g.story_frame（拆书由拆书大师写得更全，这里只补空缺，不覆盖）。
           g.genre = coalesce(nullif(g.genre, ''), $genre),
           g.story_frame = coalesce(nullif(g.story_frame, ''), $storyFrame),
           g.updated_at = datetime()
       WITH g
       MERGE (genre:Genre {name: $genre})
       MERGE (g)-[:HAS_GENRE]->(genre)`,
      {
        graphId,
        title,
        synopsis,
        genre,
        author,
        license,
        styleJson: JSON.stringify(style),
        cyclesJson: JSON.stringify(cycles),
        storyFrame: worldview.setting ?? "",
      },
    );

    // 2. 世界观 → Setting(worldview 域)。
    const worldviewContent = [
      worldview.era ? `时代:${worldview.era}` : "",
      worldview.setting,
      worldview.socialOrder ? `社会秩序:${worldview.socialOrder}` : "",
      worldview.powerSystem ? `力量体系:${worldview.powerSystem}` : "",
      worldview.coreConflict ? `核心冲突:${worldview.coreConflict}` : "",
      ...worldview.hardRules.map((rule) => `规则:${rule}`),
    ].filter(Boolean).join("\n");
    if (worldviewContent.trim().length >= 20) {
      await this.registerSetting({
        domain: "worldview",
        name: title,
        content: worldviewContent,
        form: "rule",
        source,
        genre,
      });
    }

    // 3. 卷 → Volume 节点(逆向大纲 = 写书大纲)。
    await this.upsertVolumeNodes(graphId, volumes.map((v) => ({ volumeNum: v.number, title: v.title, summary: v.summary })));

    // 4. 设定 → Setting 节点(非智能体的世界观设定/势力设定/规则等)。
    for (const setting of settings) {
      await this.registerSetting({
        domain: setting.domain,
        name: setting.name,
        content: setting.content,
        form: "category",
        source,
        genre,
      });
    }

    /**
     * 5. 智能体 → Entity 节点(14 字段完整 + 类型)。
     *
     * **按 (graph_id, name) 合并**，不是全局按 name。
     * 全局合并的后果：两本书都有「李云」就是同一个节点，后拆的把先拆的档案
     * 洗掉，而 graph_id 还指着第一本；关系边也会连错书。
     */
    if (agents.length > 0) {
      await this.neo4jService.executeWrite(
        `UNWIND $agents AS a
         MATCH (g:Graph {graph_id: $graphId})
         MERGE (n:Entity {graph_id: $graphId, name: a.name})
         SET n.type = CASE WHEN n.type IS NULL OR n.type = 'Entity' THEN a.type ELSE n.type END,
             n.uuid = coalesce(n.uuid, a.uuid),
             n.tier = a.tier,
             n.persona = a.persona,
             n.appearance = a.appearance,
             n.bio = a.bio,
             n.goal = a.goal,
             n.conflict = a.conflict,
             n.abilities = a.abilities,
             n.relationships = a.relationships,
             n.growth = a.growth,
             n.plot_weight = a.plot_weight,
             n.flow_tags = a.flow_tags
         MERGE (g)-[:HAS_ENTITY]->(n)`,
        {
          graphId,
          agents: agents.map((a) => ({
            name: a.name,
            type: normalizeEntityType(a.name, a.type),
            uuid: uuidv4(),
            tier: a.tier,
            persona: a.persona,
            appearance: a.appearance,
            bio: a.bio,
            goal: a.goal,
            conflict: a.conflict,
            abilities: a.abilities,
            relationships: a.relationships,
            growth: a.growth ?? "",
            plot_weight: a.plot_weight,
            flow_tags: a.flow_tags ?? [],
          })),
        },
      );
    }

    // 6. 本体 → EntityType / RelationType（受控词表，拆书路径以前根本不建）。
    await this.installNovelOntology(graphId);

    // 7. 章纲 → Chapter 节点（1440 张章卡是最大一笔开销，以前只躺在磁盘 JSON）。
    await this.upsertChapterCardNodes(graphId, chapterCards);

    // 8. 逆向大纲 → Outline 节点（抽出来之后以前被整个丢弃）。
    await this.upsertOutlineNodes(graphId, outlines);

    // 9. 关系 → 真正的边（以前被当成"设定"塞进 settings，图谱里一条边都没有）。
    await this.upsertEntityRelations(graphId, relations,new Map(agents.map(agent=>[agent.name,agent.type])));

    // 10. 大纲循环 → Cycle 节点 + COVERS 边（以前只是 Graph 上的一段 JSON 字符串，
    //     查不了「第 800 章属于哪个循环」）。
    await this.upsertCycleNodes(graphId, cycles);
  }

  /**
   * 大纲循环落 Cycle 节点，并把它覆盖的章连起来。
   *
   * `g.cycles` 那段 JSON 字符串留着（旧读取方还在用），但真正可查询的是节点：
   * 「这一章属于哪个循环」「这个循环覆盖了哪些章」都要能一跳查到。
   */
  private async upsertCycleNodes(
    graphId: string,
    cycles: BookTemplateData["cycles"],
  ): Promise<void> {
    if (cycles.length === 0) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         UNWIND $cycles AS c
         MERGE (n:Cycle {graph_id: $graphId, id: c.id})
         SET n.title = c.title, n.goal = c.goal, n.pressure = c.pressure,
             n.reversal = c.reversal, n.climax = c.climax, n.payoff = c.payoff,
             n.chapter_start = c.chapterStart, n.chapter_end = c.chapterEnd,
             n.updated_at = datetime()
         MERGE (g)-[:HAS_CYCLE]->(n)`,
        { graphId, cycles: cycles.map((c) => ({ ...c })) },
      );
      // COVERS：按章号区间连。章节点不存在的循环连不上——那是章纲没落库，
      // 由 chapter-cards-complete 那道门禁去报，这里不重复造节点。
      await this.neo4jService.executeWrite(
        `UNWIND $cycles AS c
         MATCH (n:Cycle {graph_id: $graphId, id: c.id})
         MATCH (ch:Chapter {graph_id: $graphId})
         WHERE ch.number >= c.chapterStart AND ch.number <= c.chapterEnd
         MERGE (n)-[:COVERS]->(ch)`,
        { graphId, cycles: cycles.map((c) => ({ id: c.id, chapterStart: c.chapterStart, chapterEnd: c.chapterEnd })) },
      );
    } catch (error) {
      failGraphWrite("大纲循环节点", error);
    }
  }

  /**
   * 预置小说领域本体。
   *
   * 拆书路径此前**根本不调用** `setOntology`（只有写书路径调），
   * 于是拆出来的书没有 EntityType / RelationType：实体没有类型归属，
   * 关系无从规范，模型爱写什么写什么。
   */
  private async installNovelOntology(graphId: string): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         UNWIND $entityTypes AS t
         MERGE (n:EntityType {graph_id: $graphId, name: t.name})
         SET n.description = t.description, n.zh_label = t.zh
         MERGE (g)-[:HAS_TYPE]->(n)`,
        { graphId, entityTypes: NOVEL_ENTITY_TYPES.map((t) => ({ ...t })) },
      );
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         UNWIND $relationTypes AS t
         MERGE (n:RelationType {graph_id: $graphId, name: t.name})
         SET n.description = t.description, n.zh_label = t.zh
         MERGE (g)-[:HAS_RELTYPE]->(n)`,
        // 投影当前词表，不是出厂种子：运营新增的类型也要进图谱本体。
        { graphId, relationTypes: currentVocabulary().relations.map((t) => ({ name: t.name, description: t.description })) },
      );
    } catch (error) {
      failGraphWrite("领域本体", error);
    }
  }

  /**
   * 章纲落 Chapter 节点。
   *
   * 键统一为 `(graph_id, number)` —— 此前还有一套 `chapter_num`，
   * 而读取方只认 `number`，写进去的另一套等于看不见。
   */
  private async upsertChapterCardNodes(
    graphId: string,
    cards: BookTemplateData["chapterCards"],
  ): Promise<void> {
    if (cards.length === 0) return;
    try {
      // 分批写：1440 章一次 UNWIND 会把单条查询撑得很大。
      const BATCH = 200;
      for (let start = 0; start < cards.length; start += BATCH) {
        await this.neo4jService.executeWrite(
          `MATCH (g:Graph {graph_id: $graphId})
           UNWIND $cards AS c
           MERGE (n:Chapter {graph_id: $graphId, number: c.number})
           SET n.title = c.title,
               n.summary = c.summary,
               n.events = c.events,
               n.hooks = c.hooks,
               n.rhythm = c.rhythm,
               n.updated_at = datetime()
           MERGE (g)-[:HAS_CHAPTER]->(n)`,
          { graphId, cards: cards.slice(start, start + BATCH).map((c) => ({ ...c })) },
        );
      }
    } catch (error) {
      failGraphWrite("章纲节点", error);
    }
  }

  /** 逆向大纲落 Outline 节点（故事引擎/主角契约/力量阶梯/主线/结局态）。 */
  private async upsertOutlineNodes(
    graphId: string,
    outlines: BookTemplateData["outlines"],
  ): Promise<void> {
    if (outlines.length === 0) return;
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $graphId})
         UNWIND $outlines AS o
         MERGE (n:Outline {graph_id: $graphId, id: o.id})
         SET n.kind = o.kind, n.title = o.title, n.summary = o.summary,
             n.updated_at = datetime()
         MERGE (g)-[:HAS_OUTLINE]->(n)`,
        { graphId, outlines: outlines.map((o) => ({ ...o })) },
      );
    } catch (error) {
      failGraphWrite("逆向大纲节点", error);
    }
  }

  /**
   * 关系 → 实体之间的**边**。
   *
   * 关系类型来自受控词表，所以可以安全地拼进 Cypher 的关系类型位置
   * （Neo4j 不支持把关系类型作为参数）——先按白名单过一遍，
   * 词表外的一律不写，杜绝注入与"查不了的类型"两个问题。
   *
   * 两端用 MATCH 而不是 MERGE：实体必须是这本书已经抽出来的，
   * 凭空造一个只有名字的孤儿节点没有意义。
   */
  private async upsertEntityRelations(
    graphId: string,
    relations: BookTemplateData["relations"],
    entityTypes: ReadonlyMap<string,string> = new Map(),
    assertActive?: () => Promise<void>,
  ): Promise<void> {
    if (relations.length === 0) return;
    const observations=relations.map(relation=>({source:relation.from,target:relation.to,
      kind:String((relation as {rawKind?:string}).rawKind || relation.type),summary:relation.evidence,
      evidenceRanges:relation.chapters.map(chapter=>({start:chapter,end:chapter})),
      sourceType:entityTypes.get(relation.from),targetType:entityTypes.get(relation.to),
      sense:relation.sense,assertion:relation.assertion,eventId:relation.eventId,
      validFromChapter:relation.validFromChapter,validToChapter:relation.validToChapter}));
    try {
      await assertActive?.();
      // Imported unknown terms remain source observations, never formal graph edges.
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id:$graphId}) UNWIND $rows AS row
         MERGE (o:WritingObservation {id:row.id}) SET o.graph_id=$graphId,
           o.asset_kind='relationship',o.dimension='relationship',o.stage='importing',
           o.source_revision=coalesce(g.writing_source_revision,'imported'),
           o.raw_label=row.kind,o.label=row.kind,o.payload_json=row.payload,o.status='extracted'
         MERGE (g)-[:HAS_WRITING_OBSERVATION]->(o)`,
        {graphId,rows:observations.map(row=>({kind:row.kind,payload:JSON.stringify(row),
          id:createHash("sha256").update(JSON.stringify([graphId,"import-relation",row])).digest("hex")}))});
      // 固定类别 + 词库；认不出的落「其他关联」，原词留在 raw_kinds。
      const governed=governRelationObservations(observations,
        row=>classifyRelationTerm(row) ?? {nature:"relation",code:RELATED_TO,via:"fallback"});
      const byType=new Map<string,typeof governed.relations>();
      for(const relation of governed.relations) {
        if(relation.source!==relation.target) byType.set(relation.kind,[...(byType.get(relation.kind)??[]),relation]);
      }
      for (const [type,rows] of byType) {
        await assertActive?.();
        await this.neo4jService.executeWrite(
          `UNWIND $rows AS r
           MATCH (a:Entity {graph_id: $graphId, name: r.from})
           WITH r,collect(a) AS sources WHERE size(sources)=1
           MATCH (b:Entity {graph_id: $graphId, name: r.to})
           WITH r,head(sources) AS a,collect(b) AS targets WHERE size(targets)=1
           WITH r,a,head(targets) AS b
           MERGE (a)-[e:${type}]->(b)
           SET e.graph_id=$graphId,e.evidence=r.evidence,e.kind=$kind,e.polarity=r.polarity,
             e.chapters=reduce(acc=coalesce(e.chapters,[]),v IN r.chapters | CASE WHEN v IN acc THEN acc ELSE acc+[v] END),
             e.raw_kinds=reduce(acc=coalesce(e.raw_kinds,[]),v IN r.rawKinds | CASE WHEN v IN acc THEN acc ELSE acc+[v] END),
             e.evidence_summaries=reduce(acc=coalesce(e.evidence_summaries,[]),v IN r.evidenceSummaries | CASE WHEN v IN acc THEN acc ELSE acc+[v] END),
             e.fact_records=reduce(acc=coalesce(e.fact_records,[]),v IN r.factRecords | CASE WHEN v IN acc THEN acc ELSE acc+[v] END),
             e.updated_at=datetime()`,
          {graphId,kind:type,rows:rows.map(row=>({from:row.source,to:row.target,polarity:row.polarity,
            chapters:row.evidenceRanges.map(range=>range.start),evidence:row.summary,
            rawKinds:row.rawKinds,evidenceSummaries:row.evidenceSummaries,factRecords:row.facts.map(fact=>JSON.stringify(fact))}))});
        await assertActive?.();
      }
    } catch(error) { failGraphWrite("实体关系边",error); }
  }

  /**
   * 删书图谱清理(政策:只删书自己的节点与关联,保留生成的全局资产)。
   * 删:Graph 节点(其上的 USES_SETTING/USES_TEMPLATE/HAS_ENTITY 等边随 DETACH 一起删)、
   *     Book 节点、SimEvent(该书运行事件)。
   * 保留:Entity(智能体画像=资产)、EntityType/RelationType(本体)、
   *     Genre/Setting/AgentTemplate/Skill/SourceBook/Author(全局资产)。
   */
  async removeBookGraph(bookId: string): Promise<void> {
    try {
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph {graph_id: $bookId}) DETACH DELETE g
         WITH 1 AS _unused
         MATCH (e:SimEvent) WHERE e.graph_id = $bookId DETACH DELETE e
         WITH 1 AS _unused2
         MATCH (b:Book) WHERE b.book_id = $bookId OR b.id = $bookId OR b.name = $bookId DETACH DELETE b
         WITH 1 AS _unused3
         MATCH (v:Volume) WHERE v.graph_id = $bookId DETACH DELETE v
         WITH 1 AS _unused4
         MATCH (ch:Chapter) WHERE ch.graph_id = $bookId DETACH DELETE ch`,
        { bookId },
      );
    } catch (error) {
      warnGraphWrite("书图谱清理", error);
    }
  }

  /** 读全部智能体记忆(Entity.memory——共享记忆池恢复——下一轮仿真注入)。 */
  async listAgentMemories(graphId: string, limit = 400): Promise<ReadonlyArray<string>> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE n.memory IS NOT NULL
         RETURN n.name AS name, n.memory AS memory LIMIT $limit`,
        { graphId, limit },
      );
      const out: string[] = [];
      for (const row of rows) {
        const name = String(row.name ?? "");
        const memory = String(row.memory ?? "");
        let points: unknown;
        try { points = JSON.parse(memory); } catch { points = null; }
        if (Array.isArray(points)) {
          for (const p of points) {
            if (typeof p === "string" && p.trim()) out.push(`[${name}] ${p.trim()}`);
          }
        } else if (memory.trim()) {
          out.push(`[${name}] ${memory.trim()}`);
        }
      }
      return out.slice(-limit);
    } catch {
      return [];
    }
  }

  /**
   * 树状查询：查一个父智能体的全部子节点（BELONGS_TO 边）——派生父子关系查询。
   * 例：查「异调局」→ 所有分局/堂口/成员。graph_id 即书 id，父/子都是 Entity。
   */
  async listChildAgents(graphId: string, parentName: string, limit = 200): Promise<ReadonlyArray<{ name: string }>> {
    if (!graphId || !parentName) return [];
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (p:Entity {graph_id: $graphId, name: $parent})-[:BELONGS_TO]->(c:Entity)
         RETURN c.name AS name ORDER BY c.name LIMIT $limit`,
        { graphId, parent: parentName, limit },
      );
      return (rows ?? [])
        .map((r) => ({ name: String(r?.name ?? "") }))
        .filter((r) => r.name.length > 0);
    } catch {
      return [];
    }
  }

  /** 反查父节点：一个子智能体属于哪个父智能体（BELONGS_TO 入边）。 */
  async listParentAgent(graphId: string, childName: string): Promise<string> {
    if (!graphId || !childName) return "";
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (p:Entity {graph_id: $graphId})-[:BELONGS_TO]->(c:Entity {graph_id: $graphId, name: $child})
         RETURN p.name AS name LIMIT 1`,
        { graphId, child: childName },
      );
      return rows?.[0] ? String(rows[0].name ?? "") : "";
    } catch {
      return "";
    }
  }

  /** per-agent 记忆(核心记忆点——挂智能体节点——对齐 MiroFish:记忆在图谱)。
   * 记忆点 = 冲突/关系变化/重要行动/关键决策(不是流水账)——同内容不重复写,每实体保留最近 50 条。 */
  async appendAgentMemory(graphId: string, input: {
    uid?: string;
    name: string;
    memory: string;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<void> {
    if (!graphId || !input.name || !input.memory?.trim()) return;
    const active = async () => { input.signal?.throwIfAborted(); await input.assertActive?.(); input.signal?.throwIfAborted(); };
    await active();
    const node = await this.agentNode(graphId, input);
    if (!node?.nodeId) throw new Error("本书记忆目标尚未保存，记忆投影待补齐");
    const item = input.memory.trim();
    try {
      await active();
      await this.neo4jService.executeWrite(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId
         WITH n, CASE WHEN n.memory IS NULL THEN [] ELSE apoc.convert.fromJson(n.memory) END AS points
         WHERE NOT $item IN points
         WITH n, points + [$item] AS merged
         SET n.memory = apoc.convert.toJson(CASE WHEN size(merged) > $max THEN merged[(size(merged) - $max)..] ELSE merged END)`,
        { graphId, nodeId: node.nodeId, item, max: AGENT_MEMORY_MAX },
      );
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      // apoc 不可用:读出来在进程里合并再写回(旧实现在这里把整条记忆覆盖成一条)。
      try {
        const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
          `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId RETURN n.memory AS memory`,
          { graphId, nodeId: node.nodeId },
        );
        if (!rows.length) return;
        const points = parseMemoryPoints(rows[0]!.memory);
        if (points.includes(item)) return;
        const merged = [...points, item].slice(-AGENT_MEMORY_MAX);
        await active();
        await this.neo4jService.executeWrite(
          `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId SET n.memory = $memory`,
          { graphId, nodeId: node.nodeId, memory: JSON.stringify(merged) },
        );
      } catch (error) {
        input.signal?.throwIfAborted();
        throw error;
      }
    }
  }

  /** 回填机制(智能体增强——成长性):仿真/正文后追加 growth_timeline 阶段与 major_events。 */
  async enhanceAgentProfile(graphId: string, input: {
    uid?: string;
    name: string;
    phase?: string;
    phaseDesc?: string;
    event?: string;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<void> {
    if (!graphId || !input.name) return;
    const active = async () => { input.signal?.throwIfAborted(); await input.assertActive?.(); input.signal?.throwIfAborted(); };
    await active();
    const node = await this.agentNode(graphId, input);
    if (!node?.nodeId) throw new Error("本书画像目标尚未保存，活动投影待补齐");
    try {
      await active();
      await this.neo4jService.executeWrite(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId
         SET n.growth_timeline = CASE
             WHEN $phase IS NOT NULL THEN
               CASE WHEN n.growth_timeline IS NULL THEN $timeline
                    ELSE apoc.convert.toJson(apoc.convert.fromJson(n.growth_timeline) + apoc.convert.fromJson($timeline))
               END
             ELSE n.growth_timeline END,
             n.major_events = CASE
             WHEN $event IS NOT NULL THEN
               CASE WHEN n.major_events IS NULL THEN $events
                    ELSE apoc.convert.toJson(apoc.convert.fromJson(n.major_events) + apoc.convert.fromJson($events))
               END
             ELSE n.major_events END`,
        {
          graphId,
          nodeId: node.nodeId,
          phase: input.phase ?? null,
          phaseDesc: input.phaseDesc ?? null,
          timeline: JSON.stringify([{ phase: input.phase ?? "", desc: input.phaseDesc ?? "" }]),
          event: input.event ?? null,
          events: JSON.stringify([input.event ?? ""]),
        },
      );
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      // APOC is optional; preserve the existing lists when appending in the fallback.
      try {
        const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
          `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId RETURN n.growth_timeline AS timeline, n.major_events AS events`,
          { graphId, nodeId: node.nodeId },
        );
        const list = (value: unknown): unknown[] => {
          if (Array.isArray(value)) return [...value];
          if (typeof value !== "string" || !value) return [];
          try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return [value]; }
        };
        const updates: Record<string, string> = {};
        if (input.phase) updates.growth_timeline = JSON.stringify([...list(rows[0]?.timeline), { phase: input.phase, desc: input.phaseDesc ?? "" }]);
        if (input.event) updates.major_events = JSON.stringify([...list(rows[0]?.events), input.event]);
        await active();
        await this.neo4jService.executeWrite(
          `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId SET n += $updates`,
          { graphId, nodeId: node.nodeId, updates },
        );
      } catch (error) {
        input.signal?.throwIfAborted();
        throw error;
      }
    }
  }

  /** 按节点名查图谱 Entity(前端节点详情兜底——节点名 = 卡名)。 */
  async getNodeByName(graphId: string, name: string): Promise<Record<string, unknown> | null> {
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (n:Entity {graph_id: $graphId, name: $name}) RETURN n LIMIT 1`,
      { graphId, name },
    );
    const first = rows[0] as { n?: unknown } | undefined;
    const node = (first?.n as Record<string, unknown> | undefined) ?? null;
    if (!node) return null;
    return (node.properties as Record<string, unknown> | undefined)
      ?? (typeof (node as { properties?: unknown }).properties === "function"
        ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
        : node);
  }

  /**
   * RAG 命中块 → 图谱节点回查（graph-rag 的 graphLookup 用）。
   * chapterNumber → Chapter 节点（title/summary）；nodeUuid → Entity 节点（name/type/persona）。
   */
  async lookupGraphRagNode(
    graphId: string,
    input: { readonly chapterNumber?: number; readonly nodeUuid?: string },
  ): Promise<{ chapter?: { title?: string; summary?: string } | null; entity?: { name?: string; type?: string; persona?: string } | null } | null> {
    if (!graphId) return null;
    let chapter: { title?: string; summary?: string } | null = null;
    let entity: { name?: string; type?: string; persona?: string } | null = null;
    if (typeof input.chapterNumber === "number" && input.chapterNumber > 0) {
      try {
        const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
          `MATCH (c:Chapter {graph_id: $graphId, number: $number}) RETURN c.title AS title, c.summary AS summary LIMIT 1`,
          { graphId, number: input.chapterNumber },
        );
        if (rows[0]) {
          chapter = {
            title: rows[0].title ? String(rows[0].title) : undefined,
            summary: rows[0].summary ? String(rows[0].summary) : undefined,
          };
        }
      } catch { /* 章节查询失败跳过 */ }
    }
    if (input.nodeUuid) {
      try {
        const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
          `MATCH (e:Entity {graph_id: $graphId, uuid: $uuid}) RETURN e.name AS name, e.type AS type, e.persona AS persona LIMIT 1`,
          { graphId, uuid: input.nodeUuid },
        );
        if (rows[0]) {
          entity = {
            name: rows[0].name ? String(rows[0].name) : undefined,
            type: rows[0].type ? String(rows[0].type) : undefined,
            persona: rows[0].persona ? String(rows[0].persona) : undefined,
          };
        }
      } catch { /* 实体查询失败跳过 */ }
    }
    return chapter || entity ? { ...(chapter ? { chapter } : {}), ...(entity ? { entity } : {}) } : null;
  }

  /** 智能体画像写入图谱节点(MERGE Entity SET persona/bio/behavior——agent 卡对齐图谱)。 */
  async writeAgentProfileToGraph(graphId: string, input: {
    /** 服务端已确认的名册 UID；只定位当前来源图谱中的同一节点。 */
    uid?: string;
    /** Explicitly verified legacy graph identity, in its own namespace. */
    entityUid?: string;
    name: string;
    /** PG roster entity category; never inferred from a narrative role such as supporting. */
    kind?: string;
    profileExtra?: Readonly<Record<string, unknown>>;
    fieldStates?: Readonly<Record<string, unknown>>;
    sourceAssetRefs?: ReadonlyArray<unknown>;
    sourceRevision?: string;
    /** Explicit evolution updates already-merged profiles; default remains fill-missing. */
    replaceKnownFields?: boolean;
    persona?: string;
    bio?: string;
    behavior?: string;
    /** 层级：major/minor。别塞智能体类型——那是 agentType。 */
    tier?: string;
    /** 智能体类型：protagonist/antagonist/…（AGENT_TYPE_IDS）。 */
    agentType?: string;
    /** 剧情权重 10-100。图谱是档案的权威存储，权重也要落进来。 */
    plotWeight?: number;
    /** 流派标签（气运之子、宿敌…）——前端分类筛选要用。 */
    flowTags?: ReadonlyArray<string>;
    appearance?: string;
    goal?: string;
    conflict?: string;
    abilities?: string;
    relationships?: string;
    growth?: string;
    signal?: AbortSignal;
    assertActive?: () => void | Promise<void>;
  }): Promise<void> {
    if (!graphId || !input.name) return;
    try {
      const active = async () => { input.signal?.throwIfAborted(); await input.assertActive?.(); input.signal?.throwIfAborted(); };
      await active();
      const uid = input.uid?.trim() || null;
      const previous = await this.agentNode(graphId, { uid: uid ?? undefined, entityUid: input.entityUid, name: input.name });
      await active();
      if (uid && previous?.uid && previous.uid !== uid) throw new Error("本书图谱节点已绑定其他 UID，请核对该实体");
      if (previous && !previous.nodeId) throw new Error("图谱档案缺少节点标识，停止画像同步");
      const rootId = await this.graphRootId(graphId);
      if (!rootId) throw new Error("本书图谱根节点不存在，档案投影待补齐");
      const identity = previous
        ? `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) = $nodeId
           ${uid ? "AND coalesce(n.agent_uid, '') IN ['', $uid]" : ""}`
        : uid ? `MERGE (n:Entity {graph_id: $graphId, agent_uid: $uid})`
        : `MERGE (n:Entity {graph_id: $graphId, name: $name})`;
      let profileExtra = input.profileExtra;
      let fieldStates = input.fieldStates;
      let sourceAssetRefs = input.sourceAssetRefs;
      if (profileExtra || fieldStates || sourceAssetRefs) {
        const json = (value: unknown): unknown => { try { return typeof value === "string" ? JSON.parse(value) : value; } catch { return undefined; } };
        const extra = json(previous?.extra); const states = json(previous?.states); const refs = json(previous?.refs);
        if (profileExtra) profileExtra = { ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}), ...profileExtra };
        if (fieldStates) fieldStates = { ...(states && typeof states === "object" && !Array.isArray(states) ? states : {}), ...fieldStates };
        if (sourceAssetRefs) sourceAssetRefs = [...new Map([...(Array.isArray(refs) ? refs : []), ...sourceAssetRefs].map(ref => [JSON.stringify(ref), ref])).values()];
      }
      // 「补缺不覆盖」——但**空字符串必须当作缺失**。
      //
      // 历史 bug（2026-08-28 修）：本方法有 5 个调用点，其中天衍流水线那条
      // （建书时最先跑）只带 persona/bio/tier，其余字段经 `?? ""` 被写成空串；
      // 之后 agent-sync 的完整 14 字段卡再来写时，`coalesce(n.goal, $goal)`
      // 认为 `""` 是有效值（coalesce 只跳过 NULL），于是把真实画像**静默丢弃**。
      // 结果：图谱里 49 个智能体的 goal/conflict/abilities/appearance 全是空串，
      // 且永远修不好——召唤智能体时没有任何有效信息可注入。
      //
      // 两处修复：
      //   1. 缺失字段传 null 而不是 ""，不再污染节点；
      //   2. 用 CASE 显式判空串，让后来的真实画像能补进去。
      const keep = (field: string): string =>
        `n.${field} = CASE
           WHEN $replaceKnownFields AND $${field}Provided THEN $${field}
           WHEN n.${field} IS NOT NULL AND n.${field} <> '' THEN n.${field}
           WHEN $${field} IS NOT NULL AND $${field} <> '' THEN $${field}
           ELSE n.${field} END`;
      const profileFields = [
        "persona", "bio", "behavior", "appearance",
        "goal", "conflict", "abilities", "relationships", "growth",
      ];
      /**
       * tier 单独处理：它被污染过，「补缺不覆盖」会把脏值当有效值保住。
       *
       * 两个写图谱的调用点曾写成 `tier: card.agent_type`，图谱里 49 个节点的
       * tier 装的是 faction_leader/background 这类**类型**值而不是 major/minor
       * 层级。keep() 见到非空就保留 → 污染永远洗不掉。这里显式判定：现有 tier
       * 不是 major/minor 时视同缺失，让新值覆盖，顺带把类型值迁到 agentType。
       */
      const keepTier = `n.tier = CASE
           WHEN NOT $tierProvided THEN n.tier
           WHEN $replaceKnownFields AND $tierProvided THEN $tier
           WHEN n.tier IN ['major','minor'] THEN n.tier
           WHEN $tier IS NOT NULL AND $tier <> '' THEN $tier
           ELSE n.tier END`;
      await active();
      const saved = await this.neo4jService.executeWrite(
        `MATCH (g:Graph) WHERE elementId(g) = $rootId
         ${identity}
         WITH g, n, n.tier AS previousTier
         SET n.graph_id = coalesce(n.graph_id, $graphId),
             n.agent_uid = coalesce($uid, n.agent_uid), n.name = $name,
             n.kind = CASE
               WHEN NOT $kindProvided THEN n.kind
               WHEN $replaceKnownFields THEN $kind
               WHEN n.kind IS NOT NULL AND n.kind <> '' THEN n.kind
               ELSE $kind END,
             ${profileFields.map(keep).join(",\n             ")},
             ${keepTier},
             // 被污染的 tier（装的是类型值）迁到 agentType，别丢掉这份分类信息。
             n.agentType = CASE
               WHEN NOT $agentTypeProvided THEN n.agentType
               WHEN $replaceKnownFields AND $agentTypeProvided THEN $agentType
               WHEN n.agentType IS NOT NULL AND n.agentType <> '' THEN n.agentType
               WHEN NOT previousTier IN ['major','minor'] AND previousTier IS NOT NULL AND previousTier <> '' THEN previousTier
               WHEN $agentType IS NOT NULL AND $agentType <> '' THEN $agentType
               ELSE n.agentType END,
             // 数值字段不适用空串判定：0 不是合法权重，缺失即 null。
             n.plot_weight = CASE
               WHEN NOT $plotWeightProvided THEN n.plot_weight
               WHEN $replaceKnownFields AND $plotWeightProvided THEN $plotWeight
               WHEN n.plot_weight IS NOT NULL THEN n.plot_weight
               ELSE $plotWeight END,
             n.profile_extra = coalesce($profileExtra, n.profile_extra, n.profileExtra),
             n.field_states = coalesce($fieldStates, n.field_states, n.fieldStates),
             n.source_asset_refs = coalesce($sourceAssetRefs, n.source_asset_refs, n.sourceAssetRefs),
             n.source_revision = coalesce($sourceRevision, n.source_revision, n.sourceRevision),
             n.profileRecorded = true,
             n.flow_tags = CASE
               WHEN NOT $flowTagsProvided THEN n.flow_tags
               WHEN $replaceKnownFields AND $flowTagsProvided THEN $flowTags
               WHEN n.flow_tags IS NOT NULL AND size(n.flow_tags) > 0 THEN n.flow_tags
               ELSE $flowTags END
         MERGE (g)-[:HAS_ENTITY]->(n)
         RETURN n.agent_uid AS uid`,
        {
          graphId,
          rootId,
          uid,
          nodeId: previous?.nodeId ?? null,
          name: input.name,
          replaceKnownFields: input.replaceKnownFields ?? false,
          profileExtra: profileExtra ? JSON.stringify(profileExtra) : null,
          fieldStates: fieldStates ? JSON.stringify(fieldStates) : null,
          sourceAssetRefs: sourceAssetRefs ? JSON.stringify(sourceAssetRefs) : null,
          sourceRevision: input.sourceRevision ?? null,
          // Absent fields stay untouched; explicit empty values can clear a field on evolution.
          ...Object.fromEntries([...profileFields, "kind", "tier", "agentType", "plotWeight", "flowTags"].map(field => [`${field}Provided`, input[field as keyof typeof input] !== undefined])),
          kind: input.kind !== undefined ? normalizeAgentKind(input.kind) : null,
          persona: input.persona ?? null,
          bio: input.bio ?? null,
          behavior: input.behavior ?? null,
          tier: input.tier ?? null,
          agentType: input.agentType ?? null,
          plotWeight: typeof input.plotWeight === "number" ? input.plotWeight : null,
          flowTags: input.flowTags !== undefined ? [...input.flowTags] : null,
          appearance: input.appearance ?? null,
          goal: input.goal ?? null,
          conflict: input.conflict ?? null,
          abilities: input.abilities ?? null,
          relationships: input.relationships ?? null,
          growth: input.growth ?? null,
        },
      );
      if (uid && saved.records[0]?.get("uid") !== uid) throw new Error("图谱 UID 未保存，停止画像同步");
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      failGraphWrite("智能体画像", error);
    }
  }

  /**
   * 派生子智能体的父子关系边（父 → 子，BELONGS_TO）。
   * 先按本书稳定身份解析两端；旧名字只用于本书内兼容候选。
   * 支持「查一个父节点 → 看到它所有子节点」的树状查询。
   */
  async writeBelongsToEdge(graphId: string, parentName: string, childName: string, identities?: { parentUid?: string; childUid?: string; signal?: AbortSignal; assertActive?: () => void | Promise<void> }): Promise<void> {
    if (!graphId || !parentName || !childName) return;
    try {
      identities?.signal?.throwIfAborted();
      const parent = await this.agentNode(graphId, { uid: identities?.parentUid, name: parentName });
      const child = await this.agentNode(graphId, { uid: identities?.childUid, name: childName });
      const rootId = await this.graphRootId(graphId);
      if (!rootId || !parent?.nodeId || !child?.nodeId) throw new Error("本书派生关系的节点尚未保存，关系投影待补齐");
      await identities?.assertActive?.();
      identities?.signal?.throwIfAborted();
      await this.neo4jService.executeWrite(
        `MATCH (g:Graph) WHERE elementId(g) = $rootId
         MATCH (p:Entity {graph_id: $graphId}) WHERE elementId(p) = $parentId
         MATCH (c:Entity {graph_id: $graphId}) WHERE elementId(c) = $childId
         MERGE (p)-[r:BELONGS_TO {graph_id: $graphId}]->(c)
         SET r.name = 'BELONGS_TO'
         MERGE (g)-[:HAS_ENTITY]->(p)
         MERGE (g)-[:HAS_ENTITY]->(c)`,
        { graphId, rootId, parentId: parent.nodeId, childId: child.nodeId },
      );
    } catch (error) {
      identities?.signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") throw error;
      failGraphWrite("派生关系边", error);
    }
  }

  /**
   * 智能体档案写图谱(角色设计步骤产出 → 节点档案)。
   * 智能体 = 人类/势力实体的完整档案模板(三层标签/外貌/功能定位/能力/代价/
   * 关键物品/背景/成长/关系/弧线…),NER 抽取只有 name/type,档案靠这里补全。
   */
  async writeRoleProfileToGraph(graphId: string, input: {
    name: string;
    profile: string;
    tier?: string;
  }): Promise<void> {
    if (!graphId || !input.name) return;
    try {
      await this.neo4jService.executeWrite(
        `MERGE (n:Entity {graph_id: $graphId, name: $name})
         SET n.graph_id = coalesce(n.graph_id, $graphId)
         // 智能体 = 权威档案:角色步骤确认/重跑时直接 SET(新生成的档案替代旧的)。
         // 其他路径(NER/正文增强)已用 coalesce,不会覆盖这里的档案。
         SET n.profile = $profile,
             n.tier = $tier,
             n.type = $type
         WITH n
         MATCH (g:Graph {graph_id: $graphId})
         MERGE (g)-[:HAS_ENTITY]->(n)
         // 角色归属本体类型(人类/势力——按卡归属)
         MERGE (et:EntityType {graph_id: $graphId, name: $type})
         MERGE (n)-[:BELONGS_TO]->(et)`,
        {
          graphId,
          name: input.name,
          profile: input.profile,
          tier: input.tier ?? "",
          type: input.tier === "major" || input.tier === "minor" ? "人类" : "势力",
        },
      );
    } catch (error) {
      failGraphWrite("角色画像", error);
    }
  }

  /**
   * 列出图谱里所有带画像的智能体（跨书）。
   *
   * 智能体是永久资产：每本书创作过程中生成的智能体都 MERGE 进 Entity 并写画像
   * （见 writeAgentProfileToGraph）。这里按「有 persona」筛出真正的智能体，
   * 过滤掉纯 NER 抽出来的普通实体。
   *
   * ⚠️ 不要用 getGraphData 代替：它经 normalizeGraphData 只保留 id/label/kind，
   * 画像字段（goal/conflict/abilities/relationships/growth）会全部丢掉。
   */
  /** Entity 节点行 → 智能体档案。listAgentProfiles 与 loadGenreCluster 共用同一个映射。 */
  private mapAgentRow(row: Record<string, unknown>): GraphAgentProfile | null {
    const node = (row as { n?: unknown }).n as Record<string, unknown> | undefined;
    const p = ((node?.properties as Record<string, unknown> | undefined) ?? node ?? {}) as Record<string, unknown>;
    const name = typeof p.name === "string" ? p.name : "";
    if (!name) return null;
    const pick = (k: string): string => (typeof p[k] === "string" ? (p[k] as string) : "");
    const parse = (key: string): unknown => {
      try { return JSON.parse(pick(key)); } catch { return undefined; }
    };
    const extra = parse("profile_extra") ?? parse("profile_extra_json") ?? parse("profileExtra");
    const states = parse("field_states") ?? parse("fieldStates");
    const refs = parse("source_asset_refs") ?? parse("sourceAssetRefs");
    return {
      ...(extra && typeof extra === "object" && !Array.isArray(extra) ? extra : {}),
      profileExtra: extra && typeof extra === "object" && !Array.isArray(extra) ? extra as Record<string, unknown> : {},
      fieldStates: states && typeof states === "object" && !Array.isArray(states) ? states as Record<string, unknown> : {},
      sourceAssetRefs: Array.isArray(refs) ? refs : [],
      sourceRevision: pick("source_revision") || pick("sourceRevision"),
      uid: pick("agent_uid") || undefined,
      entityUid: pick("entity_uid") || undefined,
      nodeId: row.nodeId ? String(row.nodeId) : undefined,
      kind: graphAgentKind(p.kind, p.type),
      name,
      graphId: pick("graph_id"),
      tier: pick("tier"),
      // tier 曾被写成类型值（历史 bug）。类型优先读 agentType，回落到被污染的 tier，
      // 前端因此不必再对 tier 做 includes 猜类型。
      agentType: pick("agentType") || (pick("tier") && !["major", "minor"].includes(pick("tier")) ? pick("tier") : ""),
      plotWeight: graphInt(p.plot_weight),
      flowTags: Array.isArray(p.flow_tags) ? (p.flow_tags as unknown[]).map(String) : [],
      persona: pick("persona"),
      bio: pick("bio"),
      appearance: pick("appearance"),
      goal: pick("goal"),
      conflict: pick("conflict"),
      abilities: pick("abilities"),
      relationships: pick("relationships"),
      growth: pick("growth"),
      behavior: pick("behavior"),
    };
  }

  async listAgentProfiles(input?: { graphId?: string; limit?: number }): Promise<ReadonlyArray<GraphAgentProfile>> {
    const limit = input?.limit === undefined ? (input?.graphId ? "" : " LIMIT 500") : ` LIMIT ${Math.max(1, Math.floor(input.limit))}`;
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `${input?.graphId ? "MATCH (n:Entity {graph_id: $graphId})" : "MATCH (n:Entity)"}
       RETURN n, elementId(n) AS nodeId ORDER BY n.name${limit}`,
      input?.graphId ? { graphId: input.graphId } : {},
    );
    const out: GraphAgentProfile[] = [];
    for (const row of rows) {
      const agent = this.mapAgentRow(row);
      if (agent) out.push(agent);
    }
    return out;
  }

  /** Complete book-local identity directory, including sparse and unlinked legacy entities. */
  async listAgentIdentities(input: { graphId: string }): Promise<ReadonlyArray<GraphAgentIdentity>> {
    const identities: GraphAgentIdentity[] = [];
    let after = "";
    while (true) {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE elementId(n) > $after
         RETURN elementId(n) AS nodeId, n.agent_uid AS uid, n.entity_uid AS entityUid,
           n.graph_id AS graphId, n.name AS name, n.kind AS kind, n.type AS legacyKind
         ORDER BY nodeId LIMIT 128`,
        { graphId: input.graphId, after },
      );
      for (const row of rows) identities.push({
        nodeId: String(row.nodeId), graphId: input.graphId, name: String(row.name ?? ""),
        ...(row.uid ? { uid: String(row.uid) } : {}),
        ...(row.entityUid ? { entityUid: String(row.entityUid) } : {}),
        ...(graphAgentKind(row.kind, row.legacyKind) ? { kind: graphAgentKind(row.kind, row.legacyKind) } : {}),
      });
      if (rows.length < 128) break;
      after = String(rows.at(-1)!.nodeId);
    }
    return identities;
  }

  /** Exact targets only. An empty selection never falls back to reading the entire book. */
  async readAgentProfiles(input: { graphId: string; agentUids?: readonly string[]; entityUids?: readonly string[]; names?: readonly string[] }): Promise<ReadonlyArray<GraphAgentProfile>> {
    const profiles = new Map<string, GraphAgentProfile>();
    for (const [key, values] of [["agent_uid", input.agentUids], ["entity_uid", input.entityUids], ["name", input.names]] as const) {
      if (!values?.length) continue;
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n:Entity {graph_id: $graphId}) WHERE n.${key} IN $values
         RETURN n, elementId(n) AS nodeId`,
        { graphId: input.graphId, values: [...new Set(values)] },
      );
      for (const row of rows) {
        const profile = this.mapAgentRow(row);
        if (profile) profiles.set(String(row.nodeId ?? profile.uid ?? profile.entityUid ?? profile.name), profile);
      }
    }
    return [...profiles.values()];
  }

  async getGraphData(graphId: string): Promise<Record<string, unknown>> {
    /*
     * Graph 根节点的 id 属性有两套写法：天衍写书侧建图用 `id`，
     * 天王拆书侧建图用 `graph_id`（deconstruction-masters.ts）。
     * 这里两个都认——不然拆出来的书在「单书图谱」里永远是 0 个节点
     * （旧前端书库下钻同病）。
     */
    const rootId = await this.graphRootId(graphId);
    const nodes = rootId ? await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph)-[:HAS_ENTITY]->(n)
       WHERE elementId(g) = $rootId
       RETURN n, elementId(n) AS elementId`,
      { rootId },
    ) : [];
        const edges = rootId ? await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph)-[:HAS_ENTITY]->(n)-[r]->(m)
       WHERE elementId(g) = $rootId
       RETURN n, r, m`,
      { rootId },
    ) : [];
    // Book 根节点:图谱中心(forceCenter 会把根节点放中间,实体环绕)。
    // 根节点不入 HAS_ENTITY(它持有实体),但前端图谱必须有它——
    // 否则图谱没有本体节点,force 布局也没有中心锚点。
    let rootNode: Record<string, unknown> | null = null;
    try {
      const rootRows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph) WHERE elementId(g) = $rootId RETURN g`,
        { rootId: rootId ?? null },
      );
      const first = rootRows[0] as { g?: unknown } | undefined;
      const root = (first?.g as Record<string, unknown> | undefined) ?? null;
      if (root) {
        const props = (root.properties as Record<string, unknown> | undefined) ?? root;
        rootNode = {
          id: String(graphId),
          label: String(props.title ?? props.name ?? "小说"),
          kind: "Book",
          type: "Book",
          attributes: JSON.stringify({}),
          summary: String(props.synopsis ?? props.genre_id ?? "").slice(0, 200),
        };
      }
    } catch (error) {
      warnGraphWrite("图谱读取", error);
    }
    // 规范节点输出:剥 Neo4j record,提取 id/label/kind(前端 d3 依赖)。
    const entityNodes = nodes.map((n) => {
      const node = (n.n as Record<string, unknown> | undefined) ?? {};
      // Neo4j Node 的 properties 可能是属性或方法(驱动版本差异),统一取值。
      const nodeProps = (node.properties as Record<string, unknown> | undefined)
        ?? (typeof (node as { properties?: unknown }).properties === "function"
          ? ((node as unknown as { properties: () => Record<string, unknown> }).properties())
          : node);
      const labels = Array.isArray(node.labels)
        ? node.labels
        : typeof (node as { labels?: unknown }).labels === "function"
          ? ((node as unknown as { labels: () => string[] }).labels())
          : [];
      return {
        // 拆书侧的 Entity 没有 uuid/id 属性，按 name + graph_id 做键——
        // 兜底到 name，不然整条节点在 normalize 时被过滤成空图谱。
        id: String(nodeProps.uuid ?? nodeProps.id ?? nodeProps.name ?? (node as { uuid?: unknown }).uuid ?? (node as { id?: unknown }).id ?? ""),
        // entityId = 实体档案接口的查询键（coalesce(entity_uid, entity_id, elementId)），
        // 图谱节点点击 → EntityDossierModal 靠它查完整档案。
        entityId: String(nodeProps.entity_uid ?? nodeProps.entity_id ?? (n as { elementId?: unknown }).elementId ?? ""),
        ...(typeof nodeProps.agent_uid === "string" && nodeProps.agent_uid ? { agentUid: nodeProps.agent_uid } : {}),
        label: String(nodeProps.name ?? nodeProps.title ?? (node as { name?: unknown }).name ?? "未命名"),
        kind: String(labels[0] ?? nodeProps.kind ?? nodeProps.type ?? "ENTITY"),
        // 节点详情卡片(点击展示,对齐 miroshark):属性/摘要/类型透传。
        // summary 优先 profile(智能体档案——完整档案),历史脏数据 summary
        // (原文上下文片段/世界观)不覆盖 profile。
        type: String(nodeProps.type ?? ""),
        attributes: typeof nodeProps.attributes === "string" ? nodeProps.attributes : JSON.stringify(nodeProps.attributes ?? {}),
        summary: String(nodeProps.profile ?? nodeProps.summary ?? ""),
        // 出场次数不是 0–100 的剧情权重；缺失分数等待公共组件重算。
        weight: clampPlotWeight(graphInt(nodeProps.plot_weight)) ?? 0,
      };
    });
    // 实体间边(原逻辑:实体到实体的关系)。
    const entityEdges = edges.map((e) => {
      const src = (e.n as Record<string, unknown>) ?? {};
      const tgt = (e.m as Record<string, unknown>) ?? {};
      const srcProps = (src.properties as Record<string, unknown> | undefined)
        ?? (typeof (src as { properties?: unknown }).properties === "function"
          ? ((src as unknown as { properties: () => Record<string, unknown> }).properties())
          : src);
      const tgtProps = (tgt.properties as Record<string, unknown> | undefined)
        ?? (typeof (tgt as { properties?: unknown }).properties === "function"
          ? ((tgt as unknown as { properties: () => Record<string, unknown> }).properties())
          : tgt);
      const rel = (e.r as Record<string, unknown>) ?? {};
      const relProps = (rel.properties as Record<string, unknown> | undefined)
        ?? (typeof (rel as { properties?: unknown }).properties === "function"
          ? ((rel as unknown as { properties: () => Record<string, unknown> }).properties())
          : rel);
      return {
        source: String(srcProps.uuid ?? srcProps.id ?? srcProps.name ?? src.uuid ?? ""),
        target: String(tgtProps.uuid ?? tgtProps.id ?? tgtProps.name ?? tgt.uuid ?? ""),
        type: String(relProps.fact ?? rel.fact ?? rel.type ?? "RELATED"),
      };
    });
    // Book 根节点 → 所有实体(HAS_ENTITY 边):主节点与实体的关联必须可见——
    // 否则图谱中心根节点孤立,实体像散沙(数据里 HAS_ENTITY 边存在,
    // 但原 edges 查询只返回实体间关系,根节点边被漏掉)。
    const rootEdges = rootNode && entityNodes.length > 0
      ? entityNodes.map((n) => ({
          source: String(graphId),
          target: String(n.id),
          type: "HAS_ENTITY",
        }))
      : [];
    return {
      graph_id: graphId,
      // Book 根节点在首位:图谱中心(forceCenter 把根节点放中间,实体环绕)。
      nodes: [...(rootNode ? [rootNode] : []), ...entityNodes],
      edges: [...rootEdges, ...entityEdges],
    };
  }

  /**
   * Delete a graph and all its nodes/edges.
   */
  async deleteGraph(graphId: string): Promise<void> {
    await this.neo4jService.executeWrite(
      `MATCH (g:Graph {id: $graphId}) OPTIONAL MATCH (g)-[:HAS_ENTITY]->(n) DETACH DELETE n, g`,
      { graphId },
    );
    // 兜底：清理带 graph_id 的残留节点/边（graph-storage 语义），
    // 防止 tianyan 管道与 Neo4jStorage 双轨下 scoped 删除遗漏。
    await this.neo4jService.executeWrite(
      'MATCH (n {graph_id: $graphId}) DETACH DELETE n',
      { graphId },
    );
    // DETACH：Graph 节点上还挂着 HAS_CHAPTER / HAS_ASSET / HAS_GENRE 等边，
    // 裸 DELETE 会抛 "still has relationships" 并让整个拆书 workflow 失败
    // （实测拆《苟在初圣魔门当人材》时索引重建阶段整条挂掉）。
    await this.neo4jService.executeWrite(
      'MATCH (g:Graph {graph_id: $graphId}) DETACH DELETE g',
      { graphId },
    );

  }

  /**
   * Get graph info (node count, edge count, entity types).
   */
  async getGraphInfo(graphId: string): Promise<GraphInfo> {
    const nodeRows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId})-[:HAS_ENTITY]->(n) RETURN count(n) AS count`,
      { graphId },
    );
    const edgeRows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId})-[:HAS_ENTITY]->(n)-[r]->(m) RETURN count(r) AS count`,
      { graphId },
    );
    const typeRows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId})-[:HAS_ENTITY]->(n) WHERE n.type IS NOT NULL RETURN DISTINCT n.type AS type`,
      { graphId },
    );

    return {
      graphId,
      nodeCount: (nodeRows[0]?.count as number) || 0,
      edgeCount: (edgeRows[0]?.count as number) || 0,
      entityTypes: typeRows.map((r) => r.type as string),
    };
  }
}

/**
 * 节点摘要提取:实体名在文本中首次出现位置的前后 radius 字上下文。
 * 没有实体级描述时,这比整段文档前 500 字准确得多——文档级内容
 * (如「大纲骨架总览」)不会被错挂到单个实体上。
 */
function extractEntityContext(text: string, name: string, radius: number): string {
  const index = text.indexOf(name);
  if (index < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + name.length + radius);
  const snippet = text.slice(start, end);
  return snippet.length <= radius * 2 + name.length ? snippet : `${snippet}…`;
}
