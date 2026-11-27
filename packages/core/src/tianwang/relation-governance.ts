import { relationCategory, normalizePolarity, RELATED_TO, type RelationPolarity } from "./relation-categories.js";
import { classifyRelationTerm, type RelationTermClass } from "./relation-lexicon.js";
import { uniqueRelationFacts, type RelationFact } from "./relation-facts.js";

export const RELATION_GOVERNANCE_VERSION = "relation-governance-v4";
export interface RelationObservation {
  readonly source: string; readonly target: string; readonly kind: string; readonly summary?: string;
  /** 原词（「道侣」「师尊」）；老数据没有，用 kind 兜底。 */
  readonly label?: string;
  /** 抽取时模型声明的性质：持续关系 / 一次性事件。 */
  readonly nature?: "relation" | "event";
  readonly polarity?: string;
  readonly evidenceSummaries?: readonly string[];
  readonly rawKinds?: readonly string[];
  readonly evidenceRanges?: readonly {readonly start:number;readonly end:number}[];
  readonly sense?: string;
  readonly assertion?: "affirmed" | "negated" | "uncertain";
  readonly eventId?: string;
  readonly validFromChapter?: number;
  readonly validToChapter?: number;
  readonly facts?: readonly RelationFact[];
}
export interface GovernedRelation {
  facts: RelationFact[];
  readonly source: string; readonly target: string; readonly kind: string;
  readonly rawKinds: string[]; readonly evidenceSummaries: string[]; summary: string;
  readonly evidenceRanges: Array<{start:number;end:number}>;
  firstEvidenceChapter: number | null; lastEvidenceChapter: number | null;
  polarity: RelationPolarity;
}

/** 类别编码（或其中文名）→ 编码；词库命中也算。认不出返回 undefined。 */
export function canonicalRelationType(raw: string): string | undefined {
  const cls = classifyRelationTerm({ kind: raw, label: raw });
  return cls?.nature === "relation" ? cls.code : undefined;
}

const rawOf = (o: RelationObservation) => o.label?.trim() || o.rawKinds?.[0] || o.kind;

/**
 * 观察 → 规范关系边。
 *
 * - 关系按（源, 类别, 目标）合并，对称类别端点排序；原词、依据、区间全部保留。
 * - 事件不成类型：挂到同一对实体的关系边上作事实；这一对没有任何关系时，
 *   落一条「其他关联」边承载这些事实——互动照样进人物关系网。
 * - `classify` 可由调用方提供（向量近邻判过的结果）；缺省只用确定性词库。
 *   仍认不出的进 pending，由调用方决定落「其他关联」还是再查。
 */
export function governRelationObservations<T extends RelationObservation>(
  observations: readonly T[],
  classify: (observation: T) => RelationTermClass | undefined = (o) => classifyRelationTerm(o),
): { relations: GovernedRelation[]; pending: T[]; unasserted: T[]; events: number } {
  const grouped = new Map<string, GovernedRelation & { polarityVotes: Map<RelationPolarity, number> }>();
  const pending: T[] = [];
  const unasserted: T[] = [];
  const events: T[] = [];
  const factsOf = (o: RelationObservation, nature: "relation" | "event"): RelationFact[] =>
    o.facts?.length ? o.facts.map(f => ({ ...f, nature: f.nature ?? nature }))
      : (o.evidenceSummaries ?? [o.summary ?? ""]).map(summary => ({ summary, nature,
        rawKind: rawOf(o), assertion: o.assertion, sense: o.sense,
        eventId: o.eventId, validFromChapter: o.validFromChapter, validToChapter: o.validToChapter,
        evidenceRanges: o.evidenceRanges ?? [] }));
  const edge = (source: string, kind: string, target: string) => {
    const symmetric = relationCategory(kind)?.symmetric === true;
    const [a, b] = symmetric ? [source, target].sort() : [source, target];
    const key = JSON.stringify([a, kind, b]);
    let relation = grouped.get(key);
    if (!relation) {
      relation = { source: a!, target: b!, kind, rawKinds: [], evidenceSummaries: [], summary: "", evidenceRanges: [],
        firstEvidenceChapter: null, lastEvidenceChapter: null, facts: [],
        polarity: relationCategory(kind)?.polarity ?? "neutral", polarityVotes: new Map() };
      grouped.set(key, relation);
    }
    return relation;
  };
  const absorb = (relation: GovernedRelation, o: RelationObservation, nature: "relation" | "event") => {
    if (nature === "relation") for (const raw of o.rawKinds?.length ? o.rawKinds : [rawOf(o)]) if (raw && !relation.rawKinds.includes(raw)) relation.rawKinds.push(raw);
    relation.facts = uniqueRelationFacts([...relation.facts, ...factsOf(o, nature)]);
    for (const text of o.evidenceSummaries ?? [o.summary ?? ""]) {
      if (text && !relation.evidenceSummaries.includes(text)) relation.evidenceSummaries.push(text);
    }
    for (const range of o.evidenceRanges ?? []) {
      if (!Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 1 || range.end < range.start) continue;
      if (!relation.evidenceRanges.some(r => r.start === range.start && r.end === range.end)) relation.evidenceRanges.push({ ...range });
    }
  };

  for (const observation of observations) {
    if (observation.assertion && observation.assertion !== "affirmed") { unasserted.push(observation); continue; }
    const cls = classify(observation);
    if (!cls) { pending.push(observation); continue; }
    if (cls.nature === "event") { events.push(observation); continue; }
    const relation = edge(observation.source, cls.code, observation.target);
    absorb(relation, observation, "relation");
    if (observation.polarity) {
      const p = normalizePolarity(observation.polarity, relation.polarity);
      relation.polarityVotes.set(p, (relation.polarityVotes.get(p) ?? 0) + 1);
    }
  }

  // 事件挂到这一对实体已有的关系上（优先具体类别，其次其他关联）；没有就落其他关联。
  for (const event of events) {
    const pair = [event.source, event.target].sort().join("\u0000");
    const candidates = [...grouped.values()].filter(r => [r.source, r.target].sort().join("\u0000") === pair);
    const host = candidates.find(r => r.kind !== RELATED_TO) ?? candidates[0] ?? edge(event.source, RELATED_TO, event.target);
    absorb(host, event, "event");
  }

  const relations: GovernedRelation[] = [];
  for (const { polarityVotes, ...relation } of grouped.values()) {
    const top = [...polarityVotes].sort((a, b) => b[1] - a[1])[0];
    if (top) relation.polarity = top[0];
    // A window establishes a bounded occurrence, not continuous activity in every chapter.
    const explicitIntervals = relation.facts.filter(fact =>
      Number.isInteger(fact.validFromChapter) && fact.validFromChapter! > 0
      && (fact.validToChapter === undefined || (Number.isInteger(fact.validToChapter) && fact.validToChapter >= fact.validFromChapter!)));
    const firstBounds = [...relation.evidenceRanges.map(r => r.end), ...explicitIntervals.map(f => f.validFromChapter!)];
    const lastBounds = [...relation.evidenceRanges.map(r => r.start), ...explicitIntervals.map(f => f.validToChapter ?? f.validFromChapter!)];
    relation.firstEvidenceChapter = firstBounds.length ? Math.min(...firstBounds) : null;
    relation.lastEvidenceChapter = lastBounds.length ? Math.max(...lastBounds) : null;
    relation.summary = [...relation.evidenceSummaries].sort().join("\n");
    relations.push(relation);
  }
  return { relations, pending, unasserted, events: events.length };
}
