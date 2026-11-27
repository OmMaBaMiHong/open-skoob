import { unwrapAgentProfile, RELATION_CATEGORY_ZH } from "@skoob/core";
import type { AuditGraphPort } from "./deconstruction-audit.js";
import { buildDossierLayout, dossierCategory, type DossierCategory } from "./entity-dossier-layout.js";
import { writingLabelMetadata } from "./deconstruction-labels.js";
import type { CurrentCharacterProfileReader } from "./agent-profile-read.js";
import type { AgentMediaLibrary } from "@skoob/core";
import { isRawContextDump } from "./deconstruction-profile-fields.js";

/**
 * 实体档案（势力 / 地点 / 器物 / 规则 / 人物）—— 结构化、不重复。
 *
 * 结构（组织架构、空间层级、持有者、师承与上下级）直接由**固定关系类别**算出：
 * 「成员」固定是 成员 → 组织，「从属」是 下级 → 上级，「位于」是 实体 → 地点，
 * 「持有」是 持有者 → 物品。以前的版本从关系依据的文字里猜方向，塔罗会的成员
 * 会被显示成它的「上级」；同一个人还会在上级、成员、关系三个区块各出现一次。
 *
 * 规则：结构里出现过的对象不再进关系表；关系表一个对象一个类别一行，原词合并；
 * 没有内容的栏目不出现。只读，不调模型。
 */

type RecordValue = Record<string, unknown>;
interface Entity extends RecordValue { id: string; name: string; type: string }

export interface DossierNode { id: string; name: string; kind: string; summary?: string; role?: string }
export interface DossierTier { label: string; nodes: DossierNode[] }
export interface DossierStructure { title: string; above: DossierTier[]; below: DossierTier[] }
export interface DossierRelationRow {
  id: string; name: string; kind: string; category: string; direction: "outgoing" | "incoming" | "mutual";
  labels: string[]; polarity: string; evidence: string[]; events: string[];
}
export interface EntityDossier {
  id: string; name: string; kind: string; category: DossierCategory; aliases: string[];
  agentUid?: string;
  mediaRef?: { agentUid: string; href: string };
  profile?: Readonly<Record<string, unknown>>;
  media?: AgentMediaLibrary | null;
  summary: string;
  /** 没有简介时，从关系依据里挑的几条原文事实（「以扮演法消化魔药」），给读者一个抓手。 */
  highlights: string[];
  /** 剧情权重（图谱 plot_weight，0~100；旧数据可能缺）。 */
  plotWeight: number;
  sections: Array<{ title: string; fields: Array<{ label: string; value: string }> }>;
  structure: DossierStructure | null;
  relations: DossierRelationRow[];
  chapters: Array<{ chapter: number; title: string; text: string; linked: boolean }>;
  chaptersTruncated: boolean; relationsTruncated: boolean;
}

const texts = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v.trim()) : [];
const str = (value: unknown) => typeof value === "string" ? value.trim() : "";
const num = (value: unknown): number => value && typeof (value as {toNumber?: unknown}).toNumber === "function" ? (value as {toNumber():number}).toNumber() : Number(value ?? 0);
const kindOf = (node: Entity) => str(node.type_label) || writingLabelMetadata("entity-kind", node.type).labelZh || node.type;
const summaryOf = (node: Entity) => [str(node.summary), str(node.bio), str(node.persona)].find(text => text && !isRawContextDump(text)) ?? "";
const projection = (v: string) => `${v} {.*, id:coalesce(${v}.entity_uid,${v}.entity_id,elementId(${v}))}`;

const LEADER_WORDS = ["宗主", "掌门", "掌教", "门主", "谷主", "阁主", "楼主", "殿主", "堂主", "帮主", "教主", "盟主", "族长", "家主",
  "首领", "领袖", "会长", "团长", "首脑", "创立", "创始", "召集", "统领", "带领", "领导"];
const RANK_WORDS = ["少主", "圣子", "圣女", "太上长老", "大长老", "长老", "护法", "客卿", "供奉", "执事", "核心弟子", "真传弟子",
  "内门弟子", "外门弟子", "弟子", "队长", "干部", "骨干"];

/** 成员在组织里的身份：从边上的原词里认首领/职位，认不出就是「成员」。 */
export function roleOf(labels: string[]): string {
  const text = labels.join(" ");
  if (LEADER_WORDS.some(w => text.includes(w))) return "首领";
  return RANK_WORDS.find(w => text.includes(w)) ?? "成员";
}

export interface DossierEdge { other: Entity; type: string; outgoing: boolean; labels: string[]; polarity: string; evidence: string[]; events: string[] }

function edgeFacts(r: RecordValue): { evidence: string[]; events: string[] } {
  let facts: Array<{ summary?: string; nature?: string; rawKind?: string }> = [];
  try { const parsed = JSON.parse(str(r.facts_json) || "[]"); if (Array.isArray(parsed)) facts = parsed; } catch { /* legacy edge */ }
  const events = [...new Set(facts.filter(f => f.nature === "event" && str(f.summary)).map(f => `${f.rawKind ? `${f.rawKind}：` : ""}${str(f.summary)}`))];
  const eventTexts = new Set(facts.filter(f => f.nature === "event").map(f => str(f.summary)));
  const evidence = [...new Set([...facts.filter(f => f.nature !== "event").map(f => str(f.summary)), str(r.summary), ...texts(r.evidence_summaries)]
    .flatMap(text => text.split("\n")).map(text => text.trim()).filter(text => text && !eventTexts.has(text)))];
  return { evidence, events };
}

/** 从固定类别边算结构：上面是谁、下面是谁。返回被结构占用的边，关系表里不再重复。 */
export function buildStructure(category: DossierCategory, edges: DossierEdge[]): { structure: DossierStructure | null; used: Set<DossierEdge> } {
  const used = new Set<DossierEdge>();
  const tiers = new Map<string, { side: "above" | "below"; nodes: DossierNode[] }>();
  const put = (edge: DossierEdge, side: "above" | "below", label: string, role?: string) => {
    used.add(edge);
    const tier = tiers.get(label) ?? { side, nodes: [] };
    if (!tier.nodes.some(n => n.id === edge.other.id)) {
      tier.nodes.push({ id: edge.other.id, name: edge.other.name, kind: kindOf(edge.other), summary: summaryOf(edge.other).slice(0, 80), ...(role ? { role } : {}) });
    }
    tiers.set(label, tier);
  };
  const isOrg = (e: Entity) => dossierCategory(e.type) === "organization";
  const isPlace = (e: Entity) => dossierCategory(e.type) === "location";
  const titles: Record<string, string> = { organization: "组织架构", character: "师承与上下级", location: "空间层级", artifact: "持有", resource: "持有" };
  for (const edge of edges) {
    const { type, outgoing, other } = edge;
    if (category === "organization") {
      if (type === "MEMBER_OF" && outgoing && isOrg(other)) put(edge, "above", "上级组织");
      else if (type === "MEMBER_OF" && !outgoing && isOrg(other)) put(edge, "below", "下属组织");
      else if (type === "MEMBER_OF" && !outgoing) { const role = roleOf(edge.labels); put(edge, "below", role, role); }
      else if (type === "LOCATED_IN" && outgoing) put(edge, "above", "驻地");
      // 人「执掌/掌管」这个组织：他是掌权者，算进架构顶端
      else if (type === "OWNS" && !outgoing && !isOrg(other)) put(edge, "below", "首领", "首领");
    } else if (category === "character") {
      if (type === "MEMBER_OF" && outgoing) put(edge, "above", "所属势力", roleOf(edge.labels));
      else if (type === "SUBORDINATE_TO" && outgoing) put(edge, "above", "上级");
      else if (type === "MENTORS" && !outgoing) put(edge, "above", "师父");
      else if (type === "SUBORDINATE_TO" && !outgoing) put(edge, "below", "下属");
      else if (type === "MENTORS" && outgoing) put(edge, "below", "徒弟");
    } else if (category === "location") {
      if (type === "LOCATED_IN" && outgoing && isPlace(other)) put(edge, "above", "所属区域");
      else if (type === "LOCATED_IN" && !outgoing && isPlace(other)) put(edge, "below", "内部地点");
      else if (type === "LOCATED_IN" && !outgoing && isOrg(other)) put(edge, "below", "驻扎势力");
      else if (type === "LOCATED_IN" && !outgoing) put(edge, "below", "在此活动的人物");
      else if (type === "OWNS" && !outgoing) put(edge, "above", isOrg(other) ? "控制势力" : "掌控者");
    } else if (category === "artifact" || category === "resource") {
      if (type === "OWNS" && !outgoing) put(edge, "above", "持有者");
    }
  }
  // 同时出现在上层和下层（师父又是徒弟、上级组织又是下属组织）：方向自相矛盾，不进架构图，
  // 退回关系表以「↔」呈现，依据都还在。
  const sideOf = new Map<string, Set<string>>();
  for (const [, tier] of tiers) for (const node of tier.nodes) sideOf.set(node.id, new Set([...(sideOf.get(node.id) ?? []), tier.side]));
  const conflicted = new Set([...sideOf].filter(([, sides]) => sides.size > 1).map(([id]) => id));
  // 首领优先：进了首领的人不再在其他职位/成员里重复出现。
  const leaders = new Set(tiers.get("首领")?.nodes.map(n => n.id) ?? []);
  for (const [label, tier] of [...tiers]) {
    tier.nodes = tier.nodes.filter(n => !conflicted.has(n.id) && (label === "首领" || !leaders.has(n.id) || tier.side === "above"));
    if (!tier.nodes.length) tiers.delete(label);
  }
  for (const edge of [...used]) if (conflicted.has(edge.other.id)) used.delete(edge);
  if (!tiers.size) return { structure: null, used };
  const order = ["上级组织", "驻地", "所属势力", "所属区域", "控制势力", "掌控者", "上级", "师父", "持有者", "首领", ...RANK_WORDS, "成员", "下属组织", "下属", "徒弟", "内部地点", "驻扎势力", "在此活动的人物"];
  const sorted = [...tiers].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  return {
    structure: {
      title: titles[category] ?? "结构",
      above: sorted.filter(([, t]) => t.side === "above").map(([label, t]) => ({ label, nodes: t.nodes })),
      below: sorted.filter(([, t]) => t.side === "below").map(([label, t]) => ({ label, nodes: t.nodes })),
    },
    used,
  };
}

/** 结构没收下的边：一个对象 × 一个类别 一行，原词、依据、事件合并。 */
export function relationTable(edges: DossierEdge[], used: Set<DossierEdge>): DossierRelationRow[] {
  const table = new Map<string, DossierRelationRow>();
  for (const edge of edges) {
    if (used.has(edge)) continue;
    const categoryZh = RELATION_CATEGORY_ZH[edge.type] ?? writingLabelMetadata("relationship", edge.type).labelZh ?? edge.type;
    const key = `${edge.other.id}\0${edge.type}`;
    const row = table.get(key);
    const here = edge.outgoing ? "outgoing" : "incoming";
    table.set(key, {
      id: edge.other.id, name: edge.other.name, kind: kindOf(edge.other), category: categoryZh,
      direction: row && row.direction !== here ? "mutual" : here,
      labels: [...new Set([...(row?.labels ?? []), ...edge.labels])],
      polarity: row?.polarity || edge.polarity,
      evidence: [...new Set([...(row?.evidence ?? []), ...edge.evidence])],
      events: [...new Set([...(row?.events ?? []), ...edge.events])],
    });
  }
  return [...table.values()].sort((a, b) =>
    a.category.localeCompare(b.category, "zh") || (b.evidence.length + b.events.length) - (a.evidence.length + a.events.length));
}

/** A stable-ID, book-scoped, read-only dossier; deliberately has no model/generation dependency. */
export async function readEntityDossier(graph: AuditGraphPort, graphId: string, entityId: string, readProfile?: CurrentCharacterProfileReader): Promise<EntityDossier | null> {
  const roots = await graph.executeRead<{ root: Entity; id: string; nodeId: string }>(
    `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity {graph_id:$graphId})
     WHERE coalesce(e.entity_uid,e.entity_id,elementId(e))=$entityId
     RETURN properties(e) AS root,coalesce(e.entity_uid,e.entity_id,elementId(e)) AS id,elementId(e) AS nodeId LIMIT 2`, { graphId, entityId });
  if (roots.length !== 1) return null;
  const graphRoot: Entity = { ...roots[0]!.root, id: roots[0]!.id };
  const current = readProfile && str(graphRoot.agent_uid) ? await readProfile(str(graphRoot.agent_uid), graphRoot) : null;
  const root: Entity = current ? { ...current.profile, id: graphRoot.id, type: graphRoot.type,
    name: str(current.profile.name) || graphRoot.name,
    summary: str((current.current.profileExtra ?? {}).summary) || current.current.bio || current.current.persona || graphRoot.summary,
  } as Entity : graphRoot;
  const params = { graphId, nodeId: roots[0]!.nodeId, names: [...new Set([graphRoot.name, root.name, ...texts(root.aliases)])] };
  const [rows, chapters] = await Promise.all([
    graph.executeRead<{ other: Entity; relation: RecordValue; type: string; outgoing: boolean }>(
      `MATCH (root:Entity) WHERE elementId(root)=$nodeId
       MATCH (root)-[r]-(other:Entity {graph_id:$graphId})
       RETURN ${projection("other")} AS other, properties(r) AS relation, type(r) AS type, startNode(r)=root AS outgoing
       LIMIT 601`, params),
    graph.executeRead<{ chapter: unknown; title: string; summary: string; linked: boolean }>(`CALL {
      MATCH (e:Entity) WHERE elementId(e)=$nodeId
      MATCH (c:Chapter {graph_id:$graphId})-[:FEATURES]->(e)
      RETURN c,true AS linked
      UNION ALL
      MATCH (:Graph {graph_id:$graphId})-[:HAS_CHAPTER]->(c:Chapter)
      WHERE any(name IN $names WHERE size(name)>=2 AND c.summary CONTAINS name)
      RETURN c,false AS linked
    }
    WITH c,max(CASE WHEN linked THEN 1 ELSE 0 END) AS hasLink
    RETURN c.number AS chapter,coalesce(c.title,'') AS title,coalesce(c.summary,'') AS summary,hasLink=1 AS linked
    ORDER BY chapter LIMIT 201`, params),
  ]);

  const category = dossierCategory(root.type);
  const edges: DossierEdge[] = rows.slice(0, 600).filter(row => row.other?.id && row.other.id !== root.id).map(row => {
    const { evidence, events } = edgeFacts(row.relation);
    return { other: row.other, type: row.type, outgoing: row.outgoing, evidence, events,
      labels: [...new Set([...texts(row.relation.raw_kinds), str(row.relation.kind)].filter(l => l && l !== row.type))],
      polarity: str(row.relation.polarity) };
  });
  const { structure, used } = buildStructure(category, edges);

  let extra: RecordValue = {};
  try { extra = unwrapAgentProfile(root.profileExtra && typeof root.profileExtra === "object" ? root.profileExtra : JSON.parse(str(root.profile_extra) || "{}"), root.name) ?? {}; } catch { /* old empty profile */ }
  const summary = summaryOf(root) || (isRawContextDump(str(extra.summary)) ? "" : str(extra.summary));
  const layout = buildDossierLayout({ ...root, extra: JSON.stringify({ ...extra, summary: str(root.summary) || str(extra.summary) }),
    plotWeight: num(root.plot_weight), flowTags: root.flow_tags });
  // 档案字段：只留有内容的栏目；和顶部简介重复的不再列。
  const sections = [...layout.sections, ...(layout.legacyFields.length ? [{ key: "legacy", title: "旧版档案补充", fields: layout.legacyFields, emptyText: "" }] : [])]
    .map(section => ({ title: section.title, fields: section.fields.filter(f => f.value && f.value !== summary) }))
    .filter(section => section.fields.length);

  const relations = relationTable(edges, used);
  const highlights = summary ? [] : [...new Set([...relations].sort((a, b) => b.evidence.length - a.evidence.length)
    .flatMap(row => row.evidence.slice(0, 1).map(text => `${row.name}：${text.replace(new RegExp(`^${row.name}[，,：:]?`), "")}`)))]
    .filter(text => text.length <= 120).slice(0, 3);
  return {
    id: root.id, name: root.name, kind: kindOf(root), category, aliases: texts(root.aliases),
    ...(str(root.agent_uid) ? { agentUid: str(root.agent_uid), mediaRef: { agentUid: str(root.agent_uid), href: `/api/v1/agents/${encodeURIComponent(str(root.agent_uid))}/media` } } : {}),
    ...(current ? { profile: current.profile, media: current.media } : {}),
    summary, highlights,
    plotWeight: num(root.plot_weight),
    sections, structure, relations,
    chapters: chapters.slice(0, 200).filter(c => str(c.summary)).map(c => ({ chapter: num(c.chapter), title: c.title, text: c.summary, linked: c.linked })),
    chaptersTruncated: chapters.length > 200, relationsTruncated: rows.length > 600,
  };
}
