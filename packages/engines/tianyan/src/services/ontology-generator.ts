/**
 * 小说本体生成器 — 从灵感/世界观描述生成 NovelOntology + 世界规则。
 *
 * 对齐 miroshark `ontology/generate`(API 1):LLM 从"素材 + requirement"
 * 生成 entity_types / relation_types / analysis_summary。
 * 天衍扩展:额外生成 world_rules(世界观设定-Skill「必含信息」语义:
 * 不可违背的世界规则、禁忌、漏洞与后果)。
 *
 * 本体 = 建图 schema(NER 引导)+ 七步每步 skill 的提示词底座(需求 §2 A+B)。
 * LLM 输出为空/畸形时回退默认 10 类实体 + 10 类关系。
 */
import type { LlmGateway } from "./llm/gateway.js";
import {
  defaultOntology,
  novelEntityTypes,
  novelRelationTypes,
  type NovelEntityTypeDef,
  type NovelOntology,
  type NovelRelationTypeDef,
} from "../wonderwall/novel/ontology.js";

export interface WorldRuleDef {
  rule: string;
  implication: string;
}

/** LLM 生成的本体(在 NovelOntology 基础上加 world_rules + 分析摘要)。 */
export interface GeneratedOntology {
  entity_types: NovelEntityTypeDef[];
  relation_types: NovelRelationTypeDef[];
  world_rules: WorldRuleDef[];
  analysis_summary: string;
}

export interface OntologyGenerateInput {
  /** 用户指令(仿真需求描述)。 */
  requirement: string;
  /** 素材文本(灵感/世界观描述)。 */
  text: string;
}

export interface OntologyGenerator {
  generate(input: OntologyGenerateInput): Promise<GeneratedOntology>;
  /** 把 GeneratedOntology 归一化为 NovelOntology(供 graphBuilder.setOntology / NER)。 */
  toNovelOntology(generated: GeneratedOntology): NovelOntology;
}

const SYSTEM_PROMPT = `你是一个小说世界观本体设计专家。给定一段小说灵感/素材,设计该小说的本体(ontology):

- entity_types:实体类型数组,每项 { name, description, attributes[] }。必须涵盖素材里的核心实体类型(角色/势力/地点/事件/物品/能力/规则等)。description 用中文一句话。attributes 是该类实体的关键属性。
- relation_types:关系类型数组(8-15 个核心关系即可,不要过度拆分、不要生成一堆 HAS_XXX 泛化关系),每项 { name, description }。name 用大写英文蛇形(如 BELONGS_TO、OPPOSES、ALLIED_WITH、CONTRACTS_WITH、CONTROLS、USES、LOCATED_IN)——这是图谱边的类型代码,必须 ASCII;description 用一句中文说明这个关系的含义(谁对谁、什么关系)。
- world_rules:世界规则数组,每项 { rule, implication }。rule 是不可违背的世界规则/禁忌,implication 是违反或存在的后果。这是世界观设定的核心。
- analysis_summary:一段中文分析摘要(世界基调、核心冲突、力量体系概述)。

约束:
1. 所有实体/关系类型必须能从素材文本中明确推出,不得臆造素材之外的核心设定。
2. entity_types 是"类型"不是"实例"(如"灵根修士"是类型,"主角"是实例)。
3. 返回严格 JSON,无 markdown,无注释。`;

function buildUserPrompt(input: OntologyGenerateInput): string {
  return `仿真需求:${input.requirement}

素材文本:
${input.text.slice(0, 4000)}

请生成本体 JSON:{"entity_types":[...],"relation_types":[...],"world_rules":[...],"analysis_summary":"..."}`;
}

/** 容错解析 LLM JSON 输出(截取首对花括号)。 */
function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const match = trimmed.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readEntityTypes(raw: unknown): NovelEntityTypeDef[] {
  if (!Array.isArray(raw)) return [];
  const out: NovelEntityTypeDef[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const obj = e as Record<string, unknown>;
    const name = String(obj.name ?? "").trim();
    if (!name) continue;
    out.push({
      name,
      description: String(obj.description ?? "").trim(),
      attributes: Array.isArray(obj.attributes)
        ? obj.attributes.map((a) => String(a)).filter(Boolean)
        : [],
    });
  }
  return out;
}

function readRelationTypes(raw: unknown): NovelRelationTypeDef[] {
  if (!Array.isArray(raw)) return [];
  const out: NovelRelationTypeDef[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const obj = e as Record<string, unknown>;
    const name = String(obj.name ?? "").trim();
    // 关系类型 name 直接成为 Neo4j 边类型(graph-builder addText 里做
    // replace(/[^a-zA-Z0-9_]/g, "_") 消毒)——非 ASCII(中文/空格)会塌成下划线,
    // 必须拦掉,只保留合法标识符(BELONGS_TO)。
    if (!name || !/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) continue;
    out.push({ name, description: String(obj.description ?? "").trim() });
  }
  return out;
}

function readWorldRules(raw: unknown): WorldRuleDef[] {
  if (!Array.isArray(raw)) return [];
  const out: WorldRuleDef[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || Array.isArray(e)) continue;
    const obj = e as Record<string, unknown>;
    const rule = String(obj.rule ?? obj.name ?? "").trim();
    if (!rule) continue;
    out.push({ rule, implication: String(obj.implication ?? obj.description ?? "").trim() });
  }
  return out;
}

export function createOntologyGenerator(llm: LlmGateway): OntologyGenerator {
  return {
    async generate(input: OntologyGenerateInput): Promise<GeneratedOntology> {
      try {
        const raw = await llm.chatJson(
          [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: buildUserPrompt(input) },
          ],
          { temperature: 0.4 },
        );
        const entityTypes = readEntityTypes(raw.entity_types);
        const relationTypes = readRelationTypes(raw.relation_types);
        const worldRules = readWorldRules(raw.world_rules);
        const analysisSummary = String(raw.analysis_summary ?? "").trim();

        // 回退:LLM 没给出任何实体类型时用默认 10 类
        return {
          entity_types: entityTypes.length > 0 ? entityTypes : novelEntityTypes(),
          relation_types: relationTypes.length > 0 ? relationTypes : novelRelationTypes(),
          world_rules: worldRules,
          analysis_summary: analysisSummary,
        };
      } catch {
        return {
          entity_types: novelEntityTypes(),
          relation_types: novelRelationTypes(),
          world_rules: [],
          analysis_summary: "",
        };
      }
    },
    toNovelOntology(generated: GeneratedOntology): NovelOntology {
      if (generated.entity_types.length === 0 && generated.relation_types.length === 0) {
        return {
          entity_types: defaultOntology().entity_types,
          relation_types: defaultOntology().relation_types,
        };
      }
      return {
        entity_types: generated.entity_types.map((t) => ({ ...t })),
        relation_types: generated.relation_types.map((t) => ({ ...t })),
      };
    },
  };
}
