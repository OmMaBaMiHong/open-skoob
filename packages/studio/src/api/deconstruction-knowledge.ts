import { createHash } from "node:crypto";
import type { ChapterCard, OpeningProfile } from "./deconstruction-masters.js";
import { writingLabelMetadata } from "./deconstruction-labels.js";

/** 定义只做分类检索；证据、具体含义和使用场景始终归来源书所有。 */
export interface WritingObservation {
  readonly dimension: string;
  readonly label: string;
  /** Shared semantic concept; the observed wording is retained separately. */
  readonly conceptLabel?: string;
  readonly slot: string;
  readonly chapter?: number;
  readonly evidence: string;
  readonly stage?: string;
  readonly assetKind?: string;
  readonly assetId?: string;
  readonly payload?: unknown;
  readonly evidenceRefs?: readonly unknown[];
  readonly analysisUnitId?: string;
  readonly fieldStates?: Record<string, string>;
  readonly originKind?: string;
  readonly displayLabels?: unknown;

}

const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Stable serialization makes retries independent of object key ordering. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([,v]) => v !== undefined)
    .sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

export function knowledgeRows(graphId: string, sourceRevision: string, values: readonly WritingObservation[]) {
  const rows = values.flatMap(value => {
    const label = value.label?.trim();
    if (!label || ["无", "未提取", "未判定"].includes(label)) return [];
    const conceptLabel = value.conceptLabel?.trim() || label;
    const normalizedLabel = conceptLabel.normalize("NFKC").replace(/\s+/g, " ").toLowerCase();
    const conceptId = hash([value.dimension, normalizedLabel]);
    const stage = value.stage ?? (value.slot.startsWith("chapter:") ? "chaptering" : value.slot.startsWith("opening") ? "opening" : "extracting");
    const payloadJson = canonical(value.payload ?? { evidence: value.evidence });
    const evidenceRefsJson = canonical(value.evidenceRefs ?? []);
    // Different observations at the same source position must not overwrite each other.
    const id = hash([graphId, sourceRevision, stage, value.slot, value.assetKind === "relationship" ? value.dimension : conceptId, payloadJson, value.evidence, evidenceRefsJson]);
    const displayLabels = value.displayLabels ?? (value.payload && typeof value.payload === "object"
      ? (value.payload as Record<string, unknown>).displayLabels : undefined);
    return [{ ...value, label, conceptLabel, ...writingLabelMetadata(value.dimension, label, displayLabels), chapter: value.chapter ?? null, conceptId, id, normalizedLabel,
      stage, payloadJson, evidenceRefsJson, assetKind: value.assetKind ?? value.dimension,
      assetId: value.assetId ?? "", analysisUnitId: value.analysisUnitId ?? "",
      fieldStatesJson: canonical(value.fieldStates ?? {}), originKind: value.originKind ?? "extracted" }];
  });
  return [...new Map(rows.map(row => [row.id, row])).values()];
}

/** 与原资产同一笔事务提交，避免章卡已完成但知识登记缺失、重试又跳过章卡。 */
export function withWritingKnowledge(assetWrite: string): string {
  return `CALL { ${assetWrite} RETURN count(*) AS assetWrites }
    WITH assetWrites WHERE assetWrites > 0
    MATCH (g:Graph {graph_id:$graphId})
    SET g.writing_source_revision = $sourceRevision
    WITH g
    UNWIND $knowledgeRows AS item
    MERGE (concept:WritingConcept {id: item.conceptId})
      ON CREATE SET concept.dimension = item.dimension, concept.label = item.conceptLabel, concept.created_at = datetime()
    SET concept.normalized_label = item.normalizedLabel,
        concept.label_code = coalesce(item.labelCode, concept.label_code, item.label),
        concept.label_zh = coalesce(item.labelZh, concept.label_zh), concept.label_en = coalesce(item.labelEn, concept.label_en),
        concept.dimension_zh = item.dimensionZh, concept.dimension_en = item.dimensionEn
    MERGE (observation:WritingObservation {id: item.id})
    SET observation.graph_id = $graphId, observation.source_revision = $sourceRevision,
        observation.label = item.label, observation.dimension = item.dimension,
        observation.slot = item.slot, observation.chapter = item.chapter,
        observation.evidence = item.evidence, observation.status = 'extracted',
        observation.stage = item.stage, observation.asset_kind = item.assetKind,
        observation.asset_id = item.assetId, observation.raw_label = item.label,
        observation.label_code = coalesce(item.labelCode, observation.label_code, concept.label_code, item.label),
        observation.label_zh = coalesce(item.labelZh, observation.label_zh, concept.label_zh),
        observation.label_en = coalesce(item.labelEn, observation.label_en, concept.label_en),
        observation.dimension_zh = item.dimensionZh, observation.dimension_en = item.dimensionEn,
        observation.payload_json = item.payloadJson, observation.evidence_refs_json = item.evidenceRefsJson,
        observation.field_states_json = item.fieldStatesJson, observation.origin_kind = item.originKind,
        observation.analysis_unit_id = item.analysisUnitId,
        observation.created_at = coalesce(observation.created_at, datetime())
    MERGE (g)-[:HAS_WRITING_OBSERVATION]->(observation)
    WITH g,observation,concept,item
    OPTIONAL MATCH (observation)-[oldClass:CLASSIFIED_AS]->(oldConcept)
      WHERE item.assetKind='relationship' AND oldConcept.id<>concept.id
    DELETE oldClass
    WITH DISTINCT g,observation,concept,item
    MERGE (observation)-[:CLASSIFIED_AS]->(concept)
    FOREACH (unitId IN CASE WHEN item.analysisUnitId = '' THEN [] ELSE [item.analysisUnitId] END |
      MERGE (unit:AnalysisUnit {id: unitId}) MERGE (observation)-[:PRODUCED_BY]->(unit))`;
}

function extensions(value: object, known: readonly string[], scope: { slot: string; stage: string; chapter?: number; assetId?: string }): WritingObservation[] {
  return Object.entries(value).filter(([key, v]) => key !== "displayLabels" && !known.includes(key) && v !== undefined && v !== null && v !== "")
    .map(([key, payload]) => ({ ...scope, slot: `${scope.slot}:field:${key}`, dimension: "asset-field", label: key,
      payload, evidence: typeof payload === "string" ? payload : JSON.stringify(payload) }));
}

export function withDisplayLabels(source: object, observations: WritingObservation[]): WritingObservation[] {
  const displayLabels = (source as Record<string, unknown>).displayLabels;
  return displayLabels === undefined ? observations : observations.map(row => ({ ...row, displayLabels }));
}

export function openingKnowledge(profile: OpeningProfile): WritingObservation[] {
  const values: WritingObservation[] = [
    { dimension: "genre", label: profile.genreLabel || profile.genre, slot: "opening-genre", evidence: profile.worldviewSeed ?? "" },
    { dimension: "subgenre", label: profile.subGenre ?? "", slot: "opening-subgenre", evidence: profile.worldviewSeed ?? "" },
  ];
  for (const [dimension, label] of Object.entries(profile.style ?? {})) {
    values.push({ dimension: `style:${dimension}`, label: typeof label === "string" ? label : dimension, payload: label, slot: `opening-style:${dimension}`, evidence: "开篇章节风格分析" });
  }
  if (profile.firstHook?.text) values.push({ dimension: "hook", label: profile.firstHook.type,
    slot: "opening-hook", chapter: profile.firstHook.chapter, evidence: profile.firstHook.text });
  values.push({ dimension: "asset-kind", label: "开篇观察", slot: "opening:full", stage: "opening", payload: profile, evidence: profile.worldviewSeed ?? "" });
  values.push(...extensions(profile, ["genre","genreLabel","subGenre","style","firstHook","worldviewSeed"], {slot:"opening",stage:"opening"}));
  return withDisplayLabels(profile, values);
}

export function chapterKnowledge(card: ChapterCard): WritingObservation[] {
  const slot = `chapter:${card.chapterNumber}`;
  return withDisplayLabels(card, [
    { dimension: "asset-kind", label: "章节观察", slot: `${slot}:full`, stage: "chaptering", chapter: card.chapterNumber, payload: card, evidence: card.summary },
    { dimension: "climax", label: card.climaxLevel ?? "", slot: `${slot}:climax`, chapter: card.chapterNumber, evidence: card.summary },
    { dimension: "hook", label: card.hookType, slot: `${slot}:hook`, chapter: card.chapterNumber, evidence: card.hooks.join("\n") || card.summary },
    { dimension: "rhythm", label: card.rhythmPosition, slot: `${slot}:rhythm`, chapter: card.chapterNumber, evidence: card.summary },
    ...(card.signatureLines ?? []).map((line, i) => {
      const [text, role] = splitSignatureLine(line);
      return { dimension: "signature-line", label: role || "关键句", slot: `${slot}:line:${i}`, chapter: card.chapterNumber, evidence: text, payload: line };
    }),
    ...(card.appearances ?? []).map(who => ({ dimension: "setting-type", label: who.typeLabel || who.type,
      slot: `${slot}:entity:${who.name}`, chapter: card.chapterNumber, evidence: `${who.name}\n${card.summary}`, payload: who })),
    ...extensions(card, ["chapterNumber","chapterNodeId","title","summary","events","stateChanges","purpose","nextChapterBridge","hooks","readerRewards","signatureLines","rhythmPosition","appearances","emotion","hookType","climaxLevel","place","timeJump","foreshadow","evidenceRefs","evidenceNodeIds"], {slot,stage:"chaptering",chapter:card.chapterNumber}),
  ]);
}


/** 「原句｜作用」拆成两段；没有作用标签时整条算原句。 */
export function splitSignatureLine(line: string): [string, string] {
  const at = Math.max(line.lastIndexOf("｜"), line.lastIndexOf("|"));
  return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1).trim()] : [line.trim(), ""];
}

export function outlineKnowledge(conclusions: readonly Record<string, unknown>[]): WritingObservation[] {
  return conclusions.map((item, i) => ({ dimension: "outline-kind", label: String(item.kind ?? item.type ?? "逆向观察"),
    slot: `outline:${item.id ?? i}`, stage: "outlining", assetKind: "outline", assetId: String(item.id ?? ""),
    evidence: String(item.summary ?? ""), payload: item }));
}

export function profileKnowledge(profile: Record<string, unknown>, entityId?: string): WritingObservation[] {
  const slot = `entity:${entityId ?? profile.entityId ?? profile.name}`;
  const scope = { slot, stage: "profiling", assetId: entityId ?? String(profile.entityId ?? "") };
  return withDisplayLabels(profile, [{ ...scope, dimension: "entity-kind", label: String(profile.type ?? "未分类实体"), payload: profile,
    evidence: String(profile.bio ?? profile.persona ?? profile.summary ?? "") },
    ...extensions(profile, ["entityId","name","tier","type","persona","appearance","bio","goal","conflict","abilities","relationships","growth","plotWeight","plot_weight","flowTags","flow_tags"], scope)]);
}
