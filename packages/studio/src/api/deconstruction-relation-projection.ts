import {
  classifyRelationTerm, governRelationObservations,
  RELATED_TO, RELATION_EVENT, RELATION_GOVERNANCE_VERSION, isRelationCategory, normalizeRelationTerm,
  type RelationObservation, type RelationTermClass,
} from "@skoob/core";
import type { ExtractedRelation, GraphWritePort } from "./deconstruction-masters.js";
import { knowledgeRows, withWritingKnowledge } from "./deconstruction-knowledge.js";

/** 词库向量近邻：返回 最近的已知词、它的类别（或 EVENT）、余弦分。 */
export type RelationLexiconSearch = (query: string, limit?: number) =>
  Promise<ReadonlyArray<{ readonly word: string; readonly category: string; readonly score: number }>>;

/**
 * 近邻判定：前三个近邻**同属一类**才采纳，余弦只设一个低门槛。
 *
 * 不用单一高阈值：不同向量模型的余弦刻度不一样（本地 bge-m3 的真近邻在 0.65~0.78，
 * 线上 bge-small 整体偏高），固定 0.85 在本地一条都过不了，换模型又会放过一堆。
 * 真正区分对错的是「意见一致」：「谈判」五个近邻都是事件、「同行」都是同伴类；
 * 「图谋」的近邻是 同谋/共谋/参谋，各归各类——这种就落「其他关联」，不硬判。
 */
export const LEXICON_NEIGHBOR_MIN_SCORE = 0.6;
const LEXICON_NEIGHBOR_AGREE = 3;

/** 词库查不到的原词 → 向量近邻投票。认不出返回 undefined。 */
export async function classifyByNeighbors(search: RelationLexiconSearch, label: string): Promise<RelationTermClass | undefined> {
  const hits = await search(label, 5);
  const top = hits.slice(0, LEXICON_NEIGHBOR_AGREE);
  if (top.length < LEXICON_NEIGHBOR_AGREE || top[0]!.score < LEXICON_NEIGHBOR_MIN_SCORE) return undefined;
  const category = top[0]!.category;
  if (top.some(hit => hit.category !== category)) return undefined;
  if (category === RELATION_EVENT) return { nature: "event", via: `neighbor:${top[0]!.word}` };
  return isRelationCategory(category) ? { nature: "relation", code: category, via: `neighbor:${top[0]!.word}` } : undefined;
}

const ORG_TYPES = new Set(["Organization","Faction","Group","Team"]);
const PLACE_TYPES = new Set(["Location","Place"]);
const THING_TYPES = new Set(["Artifact","Item","Resource","Rule","Concept","Ability"]);
const AGENT_TYPES = new Set(["Character","Person"]);

/** 有向类别的端点类型约束：类型明确对不上、反过来才对得上时，方向是写反了。 */
export function shouldSwap(code: string, sourceType: string, targetType: string): boolean {
  const isOrg = (t: string) => ORG_TYPES.has(t), isPlace = (t: string) => PLACE_TYPES.has(t);
  const isThing = (t: string) => THING_TYPES.has(t), isAgent = (t: string) => AGENT_TYPES.has(t);
  switch (code) {
    // 成员 → 组织：组织在前、人在后就是反的
    case "MEMBER_OF": return isOrg(sourceType) && isAgent(targetType);
    // 实体 → 地点：地点在前、非地点在后就是反的
    case "LOCATED_IN": return isPlace(sourceType) && !isPlace(targetType) && !!targetType;
    // 持有者 → 物：物在前、人或组织在后就是反的
    case "OWNS": return isThing(sourceType) && (isAgent(targetType) || isOrg(targetType));
    default: return false;
  }
}

/** v3 起的边都由已保存的原始观察派生：重建时不再从边反推，否则会按原词重分出重复边。 */
const OBSERVATION_BACKED = /^relation-governance-v([3-9]|\d{2,})$/u;

/** 单个写事务的行数：线上图库单事务内存上限约 358MB，大书必须分批。 */
const WRITE_BATCH = 500;


/**
 * 从原始观察重建本书的实体关系边。
 *
 * 类别是封闭的（relation-categories）：模型抽取时已选好；没选或选错的，
 * 按 词库精确 → 向量近邻 → 「其他关联」 逐级兜底。没有第二次模型调用，
 * 没有「待核实」这种会卡住设定师的中间态——原始观察全部先落库，边是它的派生物。
 */
export async function governBookRelations(input: {
  graph: GraphWritePort; graphId: string; sourceRevision: string;
  relations: readonly ExtractedRelation[]; extractionComplete?: boolean;
  shouldStop?: () => Promise<boolean>;
  lexiconSearch?: RelationLexiconSearch;
}): Promise<{ relations: number; events: number; fallback: number; unresolvedEndpoints: number }> {
  const { graph, graphId, sourceRevision } = input;
  const previous = (await graph.executeRead<RelationObservation & { properties: Record<string, unknown> }>(
    // 从已索引的 Graph 节点出发：Entity 只有 (graph_id,name) 复合索引，单按 graph_id 查会扫全库实体。
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(a:Entity)-[r]->(b:Entity)
     WHERE r.graph_id=$graphId AND b.graph_id=$graphId
     RETURN a.name AS source,b.name AS target,elementId(a) AS sourceNodeId,elementId(b) AS targetNodeId,
        a.entity_uid AS sourceUid,b.entity_uid AS targetUid,coalesce(r.kind,type(r)) AS kind,
       coalesce(r.summary,'') AS summary,r.raw_kinds AS rawKinds,
       r.evidence_summaries AS evidenceSummaries,properties(r) AS properties`, {graphId},
  )).filter(row => typeof row.source === "string" && typeof row.target === "string" && typeof row.kind === "string");
  // 新格式的边（v3）由原始观察重建，不再从边反推——边上的原词按词重分会和模型的逐条判定打架。
  const legacy: RelationObservation[] = previous.filter(row =>
    !OBSERVATION_BACKED.test(String(row.properties?.governance_version ?? ""))
    && (!row.properties?.source_revision || row.properties.source_revision === sourceRevision)).flatMap(row =>
    (row.rawKinds?.length ? row.rawKinds : [row.kind]).map(kind => ({
      source:row.source,target:row.target,kind,label:kind,summary:row.summary,
      ...(row.evidenceSummaries?.length ? {evidenceSummaries:row.evidenceSummaries} : {}),
      evidenceRanges:parseRanges(row.properties?.evidence_ranges_json),
      facts:[...(parseFacts(row.properties?.facts_json)??[]),...parseFactRecords(row.properties?.fact_records)],
    })));
  const saved=await graph.executeRead<{payload:string}>(
    // 同理：WritingObservation 的复合索引不含 asset_kind，按属性查会扫全库观察（每本书的章卡都在里面）。
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_WRITING_OBSERVATION]->(o:WritingObservation)
     WHERE o.source_revision=$sourceRevision AND o.asset_kind='relationship'
     RETURN o.payload_json AS payload ORDER BY o.id`,{graphId,sourceRevision});
  const recovered=saved.flatMap(row=>{
    try {const value=JSON.parse(row.payload);return typeof value.source==="string" && typeof value.target==="string" && typeof value.kind==="string" ? [value as RelationObservation] : [];}
    catch {return [];}
  });
  const units=await graph.executeRead<{payload:string;start:unknown;end:unknown}>(
    `MATCH (u:AnalysisUnit {graph_id:$graphId,source_revision:$sourceRevision,stage:'relations'})
     WHERE u.status IN ['received','stored'] AND u.chapter_start IS NOT NULL AND u.chapter_end IS NOT NULL
     RETURN u.payload_json AS payload,u.chapter_start AS start,u.chapter_end AS end`,{graphId,sourceRevision});
  const windowObservations:RelationObservation[]=units.flatMap(unit=>{
    const start=Number(unit.start),end=Number(unit.end);
    if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start) return [];
    try {
      const data=JSON.parse(unit.payload);
      return Array.isArray(data.relations) ? data.relations.filter((row:RelationObservation)=>
        typeof row.source==='string' && typeof row.target==='string')
        .map((row:RelationObservation)=>({...row,kind:typeof row.kind==="string"?row.kind:"",evidenceRanges:[{start,end}]})) : [];
    } catch {return [];}
  });
  const observationKey = (row: RelationObservation) => JSON.stringify([row.source,row.target,row.kind,row.label??"",row.nature??""]);
  const recoveredKeys = new Set(recovered.map(observationKey));
  const observations = [...recovered, ...legacy.filter(row=>!recoveredKeys.has(observationKey(row))), ...windowObservations, ...input.relations];

  /* ── 逐条定类：模型所选类别 → 词库精确 → 向量近邻 → 其他关联 ── */
  const classified = new Map<RelationObservation, RelationTermClass>();
  const neighborCache = new Map<string, RelationTermClass | undefined>();
  let fallback = 0;
  for (const row of observations) {
    let cls = classifyRelationTerm(row);
    const label = (row.label || row.kind || "").trim();
    if (!cls && label && input.lexiconSearch) {
      const key = normalizeRelationTerm(label);
      if (!neighborCache.has(key)) {
        neighborCache.set(key, await classifyByNeighbors(input.lexiconSearch, label).catch((error: unknown) => {
          console.warn(`[拆书·关系] 词库近邻查询失败，按「其他关联」处理：${error instanceof Error ? error.message : String(error)}`);
          return undefined;
        }));
      }
      cls = neighborCache.get(key);
    }
    if (!cls) { cls = { nature: "relation", code: RELATED_TO, via: "fallback" }; fallback += 1; }
    classified.set(row, cls);
  }

  // Save all raw observations (with their resolved category) before rebuilding edges.
  // 分批写：一本大书几千上万条观察，单个事务会撞上图库的单事务内存上限（线上 358MB）。
  const allKnowledgeRows = knowledgeRows(graphId,sourceRevision,observations.map(raw => {
      const cls = classified.get(raw)!;
      return {
        dimension:"relationship",label:raw.label || raw.kind || "事件",
        conceptLabel: cls.nature === "event" ? "事件" : cls.code,
        slot:`relation:${raw.source}:${raw.target}`,stage:"extracting",assetKind:"relationship",payload:raw,
        evidence:`${raw.source} → ${raw.target}：${raw.summary ?? ""}`,
      };
    }));
  for (let offset = 0; offset < Math.max(allKnowledgeRows.length, 1); offset += WRITE_BATCH) {
    await graph.executeWrite(withWritingKnowledge(
      `MATCH (g:Graph {graph_id:$graphId}) SET g.relations_updated_at=datetime()`), {
      graphId, sourceRevision, knowledgeRows: allKnowledgeRows.slice(offset, offset + WRITE_BATCH),
    });
  }
  if (await input.shouldStop?.()) return { relations: 0, events: 0, fallback, unresolvedEndpoints: 0 };
  if (input.extractionComplete) await graph.executeWrite(
    `MATCH (g:Graph {graph_id:$graphId}) SET g.relation_observations_revision=$sourceRevision,
     g.relation_observations_scope=coalesce(g.deconstruction_resume_key,''),g.relation_observations_saved_at=datetime()`,{graphId,sourceRevision});

  /* ── 端点解析：两端都唯一对上实体的才成边 ── */
  const entities = await graph.executeRead<{name:string;nodeId:string;type?:string;aliases?:string[]}>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity)
     RETURN e.name AS name, elementId(e) AS nodeId, e.type AS type, e.aliases AS aliases`,{graphId});
  const byName = new Map<string,string[]>();
  for (const entity of entities) {
    if (!entity.name || !entity.nodeId) continue;
    for (const name of new Set([entity.name,...(entity.aliases ?? [])]))
      byName.set(name,[...(byName.get(name) ?? []),entity.nodeId]);
  }
  const resolvable = (row:RelationObservation) => row.source!==row.target
    && byName.get(row.source)?.length===1 && byName.get(row.target)?.length===1;
  const unresolved=observations.filter(row=>!resolvable(row));
  if (unresolved.length) console.warn(`[拆书·关系] 两端解析不到实体或身份有歧义：${unresolved.length} 条保留观察，不生成正式边`);
  const canonicalNames=new Map(entities.map(row=>[row.nodeId,row.name]));
  const typeOfName=new Map(entities.map(row=>[row.name,row.type ?? ""]));
  const candidates=observations.filter(resolvable).map(row=>{
    let source=canonicalNames.get(byName.get(row.source)![0]!)!, target=canonicalNames.get(byName.get(row.target)![0]!)!;
    const cls=classified.get(row)!;
    // 有向类别按两端类型纠正方向：老抽取常把「宗门 → 门人」「法宝 → 持有者」写反。
    if(cls.nature==="relation" && shouldSwap(cls.code, typeOfName.get(source) ?? "", typeOfName.get(target) ?? "")) [source,target]=[target,source];
    const mapped={...row,source,target};
    classified.set(mapped, cls);
    return mapped;
  });
  const governed=governRelationObservations(candidates, row=>classified.get(row));
  const groups=new Map<string, typeof governed.relations>();
  for (const relation of governed.relations) {
    if (relation.source===relation.target) continue;
    const rows=groups.get(relation.kind) ?? [];
    rows.push(relation);groups.set(relation.kind,rows);
  }
  /*
   * 换边分批做，不再一个事务包到底。
   *
   * 原来是「备份全部旧边 JSON → 删光 → 按类型全部重写」一个事务，上万条边的书
   * 在线上撞穿单事务内存上限，图库随后卡死（2026-09-24）。关系边是原始观察的
   * 派生物，观察已在上面落库：中途失败就再跑一遍，结果一样。
   */
  const oldEdges = `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(a:Entity)-[old]->(b:Entity)
       WHERE old.graph_id=$graphId AND b.graph_id=$graphId`;
  let remaining = Number.POSITIVE_INFINITY;
  for (;;) {
    // 写口返回的是驱动的 Result 对象而不是行；剩余条数用读口数，删用写口分批。
    const [left] = await graph.executeRead<{ n: unknown }>(`${oldEdges} RETURN count(old) AS n`, { graphId });
    const n = Number((left?.n as { toNumber?: () => number })?.toNumber?.() ?? left?.n ?? 0);
    if (!n) break;
    // 删不动还剩一堆 = 查询与删除不匹配，继续循环就是无限打图库——如实抛错。
    if (n >= remaining) throw new Error(`关系清边未收敛：剩余 ${n} 条旧边删不下去，已中止以免死循环`);
    remaining = n;
    await graph.executeWrite(`${oldEdges} WITH old LIMIT ${WRITE_BATCH * 4} DELETE old`, { graphId });
  }
  for (const [type, rows] of groups) {
    if (!isRelationCategory(type)) throw new Error(`关系类别不在固定表内：${type}`);
    for (let offset = 0; offset < rows.length; offset += WRITE_BATCH) {
      await graph.executeWrite(`UNWIND $rows AS row
        MATCH (a:Entity {graph_id:$graphId}) WHERE elementId(a)=row.sourceNodeId
        MATCH (b:Entity {graph_id:$graphId}) WHERE elementId(b)=row.targetNodeId
        MERGE (a)-[r:\`${type}\` {graph_id:$graphId}]->(b)
        SET r.kind=row.kind,r.summary=row.summary,r.raw_kinds=row.rawKinds,r.polarity=row.polarity,
          r.evidence_summaries=row.evidenceSummaries,r.evidence_ranges_json=row.evidenceRangesJson,r.facts_json=row.factsJson,
          r.evidence_first_chapter=row.firstEvidenceChapter,r.evidence_last_chapter=row.lastEvidenceChapter,
          r.source_revision=$sourceRevision,r.governance_version=$version`,
        { graphId, sourceRevision, version: RELATION_GOVERNANCE_VERSION,
          rows: rows.slice(offset, offset + WRITE_BATCH).map(row => ({ ...row,
            sourceNodeId: byName.get(row.source)![0], targetNodeId: byName.get(row.target)![0],
            evidenceRangesJson: JSON.stringify(row.evidenceRanges), factsJson: JSON.stringify(row.facts) })) });
    }
  }
  await graph.executeWrite(`MATCH (g:Graph {graph_id:$graphId})
    SET g.relations_governance_version=$version,g.relations_source_revision=$sourceRevision,
      g.relations_pending=$pending,g.relations_governed_at=datetime()`,
    { graphId, sourceRevision, version: RELATION_GOVERNANCE_VERSION, pending: unresolved.length });
  console.log(`[拆书·关系] ${graphId}：${governed.relations.length} 条关系边，${governed.events} 条事件挂在边上，${fallback} 条原词归入「其他关联」`);
  return { relations: governed.relations.length, events: governed.events, fallback, unresolvedEndpoints: unresolved.length };
}

function parseRanges(value:unknown): Array<{start:number;end:number}> {
  if(typeof value!=="string") return [];
  try {const parsed=JSON.parse(value);return Array.isArray(parsed)?parsed:[];} catch {return [];}
}

function parseFacts(value:unknown): RelationObservation["facts"] {
  if(typeof value!=="string") return undefined;
  try {const parsed=JSON.parse(value);return Array.isArray(parsed)?parsed:undefined;} catch {return undefined;}
}

function parseFactRecords(value:unknown): NonNullable<RelationObservation["facts"]> {
  if(!Array.isArray(value)) return [];
  return value.flatMap(item=>{try {const fact=JSON.parse(String(item));return fact && typeof fact==='object'?[fact]:[];}catch{return [];}});
}
