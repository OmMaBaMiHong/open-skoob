import { parseModelJson } from "@skoob/core";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { AgentContext } from "@skoob/core";
import { chatCompletion } from "@skoob/core";
import { BUILTIN_CAPABILITY_SKILLS } from "@skoob/core";
import { resolveTianmoDirectionSkills, TianmoDirectionSkillSchema, type TianmoDirectionSkill } from "./direction-skills.js";
import type { RawTrendItem } from "@skoob/core";
import {
  SeedActorSchema,
  createTianmoEntityAnalysis,
  type SimilarityRisk,
  type SimulationSeed,
} from "@skoob/core";
import type { TrendSignalCluster } from "./signal-cluster.js";

const DetectedEntityMentionDraftSchema = z.object({
  sourceEventId: z.string().min(1),
  excerpt: z.string().min(1),
}).strict();

const DetectedEntityDraftSchema = z.object({
  kind: z.enum(["person", "organization", "location"]),
  name: z.string().min(1),
  mentions: z.array(DetectedEntityMentionDraftSchema).min(1),
}).strict();

const FictionalizationContentSchema = z.object({
  premise: z.string().min(1),
  // 双层产出(工厂直接取用,不再二次调 LLM 生成书名简介):
  titleCandidates: z.array(z.string().min(1)).min(1),
  synopsis: z.string().min(1),
  kind: z.enum(["story", "brief"]),
  incitingIncident: z.string().min(1),
  actors: z.array(SeedActorSchema).min(2),
  factions: z.array(z.string().min(1)).min(1),
  locations: z.array(z.string().min(1)).min(1),
  rules: z.array(z.string().min(1)).min(1),
  triggers: z.array(z.string().min(1)).min(1),
  detectedEntities: z.array(DetectedEntityDraftSchema),
  industryShift: z.string().min(1),
  locationShift: z.string().min(1),
  timeShift: z.string().min(1),
}).strict();
export const FictionalizationDraftSchema = FictionalizationContentSchema.extend({
  usageTokens: z.number().int().nonnegative(),
}).strict();
export type FictionalizationDraft = z.infer<typeof FictionalizationDraftSchema>;

export interface TianmoFictionalizerRequest {
  readonly requestKey: string;
  readonly genre: string;
  readonly constraints: ReadonlyArray<string>;
  readonly directionSkills: ReadonlyArray<TianmoDirectionSkill>;
  readonly sourceMaterials: ReadonlyArray<string>;
  readonly sourceEventIds: ReadonlyArray<string>;
  readonly signal: AbortSignal;
}

export interface TianmoFictionalizerAgent {
  generate(request: TianmoFictionalizerRequest): Promise<FictionalizationDraft>;
}

export type TianmoFictionalizerAgentContext = Omit<AgentContext, "signal">;

export class TianmoFictionalizerLLMAgent implements TianmoFictionalizerAgent {
  private readonly context: TianmoFictionalizerAgentContext;

  constructor(context: TianmoFictionalizerAgentContext) {
    this.context = context;
  }

  async generate(request: TianmoFictionalizerRequest): Promise<FictionalizationDraft> {
    const directionSkills = z.array(TianmoDirectionSkillSchema).min(1).parse(request.directionSkills);
    const response = await chatCompletion(
      this.context.client,
      this.context.model,
      [
        {
          role: "system",
          content: [
            "你是天魔引擎剧情种子蒸馏器。输入是已去除直接引语的现实趋势材料，只抽取可迁移的角色功能、冲突、约束与反转。",
            "必须迁移行业、地点和时间；不得保留现实姓名、机构、地点、指控、直接引语或可识别事实组合。",
            "先高召回提取来源中的现实人物、机构和地点。每项必须引用输入中的 sourceEventId，并抄录包含该实体名的短证据；不确定时保留候选，不能因为剧情已匿名化而返回空数组。",
            "输出至少两个角色功能，并明确势力、规则和触发器。只返回严格 JSON，不增加字段。",
            "directionSkills 是作者可维护的魔改方法。必须选择最适合来源冲突的方法执行，可组合，但不得忽略或复述方法正文。",
            "双层产出:除剧情 premise 外,必须给出 titleCandidates(3 个契合题材方向的书名候选)、synopsis(200 字内简介,可直接当小说简介)、kind(story=适合做剧情内容 / brief=可直接定书名简介)。书名与简介须与输入的 genre 流派方向契合。",
            '{"premise":"...","titleCandidates":["书名1","书名2","书名3"],"synopsis":"...","kind":"story|brief","incitingIncident":"...","actors":[{"id":"...","role":"...","publicGoal":"...","hiddenGoal":"...","resources":[],"constraints":[]}],"factions":["..."],"locations":["..."],"rules":["..."],"triggers":["..."],"detectedEntities":[{"kind":"person|organization|location","name":"...","mentions":[{"sourceEventId":"...","excerpt":"..."}]}],"industryShift":"...","locationShift":"...","timeShift":"..."}',
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            genre: request.genre,
            constraints: request.constraints,
            directionSkills,
            sourceMaterials: request.sourceMaterials.map((content, index) => ({
              sourceEventId: request.sourceEventIds[index],
              content,
            })),
          }),
        },
      ],
      {
        temperature: 0.2,
        onStreamProgress: this.context.onStreamProgress,
        requestId: request.requestKey,
        retry: true,
        signal: request.signal,
      },
    );
    return {
      ...parseStrictJson(response.content),
      usageTokens: response.usage.totalTokens,
    };
  }
}

export class TianmoFictionalizer {
  private readonly agent: TianmoFictionalizerAgent;

  constructor(agent: TianmoFictionalizerAgent) {
    this.agent = agent;
  }

  async fictionalize(input: {
    readonly cluster: TrendSignalCluster;
    readonly requestKey: string;
    readonly items: ReadonlyArray<RawTrendItem>;
    readonly genre: string;
    readonly constraints: ReadonlyArray<string>;
    readonly protectedTerms: ReadonlyArray<string>;
    readonly directionSkills?: ReadonlyArray<TianmoDirectionSkill>;
    readonly signal: AbortSignal;
  }): Promise<SimulationSeed> {
    const selected = input.items.filter((item) => input.cluster.itemIds.includes(item.id));
    if (selected.length !== input.cluster.itemIds.length) throw new Error(`Cluster ${input.cluster.id} is missing source items.`);
    let quotesRemoved = 0;
    const sourceMaterials = selected.map((item) => stripQuotes(`${item.title}\n${item.summary}`, () => { quotesRemoved += 1; }));
    const directionSkills = input.directionSkills === undefined
      ? resolveTianmoDirectionSkills(BUILTIN_CAPABILITY_SKILLS)
      : z.array(TianmoDirectionSkillSchema).min(1).parse(input.directionSkills);
    const draft = FictionalizationDraftSchema.parse(await this.agent.generate({
      requestKey: input.requestKey,
      genre: input.genre,
      constraints: input.constraints,
      directionSkills,
      sourceMaterials,
      sourceEventIds: selected.map((item) => item.id),
      signal: input.signal,
    }));
    const entityAnalysis = createTianmoEntityAnalysis(input.cluster.id,
      draft.detectedEntities.flatMap((entity) => {
        // 证据宽容:LLM 高召回可能编造 sourceEventId/证据——不匹配的提及跳过,
        // 实体无有效证据则整实体跳过,不因单个实体校验失败报废整批灵感。
        const evidence = entity.mentions.flatMap((mention) => {
          const sourceIndex = selected.findIndex((item) => item.id === mention.sourceEventId);
          const source = selected[sourceIndex];
          const material = sourceMaterials[sourceIndex];
          if (!source || !material || !containsNormalized(material, mention.excerpt) || !containsNormalized(mention.excerpt, entity.name)) {
            return [];
          }
          return [{ sourceEventId: source.id, sourceUrl: source.sourceUrl, excerpt: mention.excerpt }];
        });
        return evidence.length > 0
          ? [{ kind: entity.kind, name: entity.name, evidence }]
          : [];
      }),
    );
    const narrativeOutput = {
      premise: draft.premise,
      titleCandidates: draft.titleCandidates,
      synopsis: draft.synopsis,
      incitingIncident: draft.incitingIncident,
      actors: draft.actors,
      factions: draft.factions,
      locations: draft.locations,
      rules: draft.rules,
      triggers: draft.triggers,
      industryShift: draft.industryShift,
      locationShift: draft.locationShift,
      timeShift: draft.timeShift,
    };
    const outputText = JSON.stringify(narrativeOutput);
    const protectedTerms = uniqueTerms([...input.protectedTerms, ...entityAnalysis.detectedEntities.map((entity) => entity.name)]);
    const retained = protectedTerms.filter((term) => outputText.includes(term));
    if (retained.length > 0) throw new Error(`Fictionalized seed retained protected terms: ${retained.join(", ")}.`);
    const similarityScore = textSimilarity(sourceMaterials.join("\n"), outputText);
    const similarityRisk: SimilarityRisk = similarityScore >= 0.25 ? "high" : similarityScore >= 0.1 ? "medium" : "low";
    const id = `seed:${createHash("sha256").update(`${input.cluster.id}\n${outputText}`).digest("hex").slice(0, 24)}`;
    return {
      id,
      sourceClusterId: input.cluster.id,
      trendSnapshotIds: [input.cluster.trendSnapshotId],
      status: "draft",
      genre: input.genre,
      premise: draft.premise,
      titleCandidates: draft.titleCandidates,
      synopsis: draft.synopsis,
      kind: draft.kind,
      incitingIncident: draft.incitingIncident,
      actors: draft.actors,
      factions: draft.factions,
      locations: draft.locations,
      rules: draft.rules,
      triggers: draft.triggers,
      sourceEventIds: selected.map((item) => item.id),
      entityAnalysis,
      transformationReport: {
        quotesRemoved,
        protectedTermHashes: protectedTerms.map((term) => createHash("sha256").update(term).digest("hex")),
        industryShift: draft.industryShift,
        locationShift: draft.locationShift,
        timeShift: draft.timeShift,
        similarityScore,
        similarityRisk,
      },
      usageTokens: draft.usageTokens,
    };
  }
}

function stripQuotes(value: string, onRemoved: () => void): string {
  return value.replace(/[“”][^“”]*[“”]|["'][^"'\n]+["']/gu, () => {
    onRemoved();
    return "[direct quote removed]";
  });
}

function textSimilarity(source: string, output: string): number {
  const sourceTokens = ngrams(normalize(source), 5);
  const outputTokens = ngrams(normalize(output), 5);
  if (sourceTokens.size === 0 || outputTokens.size === 0) return 0;
  const overlap = [...outputTokens].filter((token) => sourceTokens.has(token)).length;
  return Number((overlap / outputTokens.size).toFixed(6));
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}

function containsNormalized(container: string, value: string): boolean {
  const normalizedValue = normalize(value);
  return normalizedValue.length > 0 && normalize(container).includes(normalizedValue);
}

function uniqueTerms(values: ReadonlyArray<string>): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function ngrams(value: string, size: number): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (let index = 0; index <= value.length - size; index += 1) tokens.add(value.slice(index, index + size));
  return tokens;
}

function parseStrictJson(raw: string): z.infer<typeof FictionalizationContentSchema> {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu)?.[1]?.trim();
  let parsed: unknown;
  try {
    // 统一的模型 JSON 解析（思考块、围栏、前后说明、窄修复）；截断修复保留为兜底。
    parsed = parseModelJson(raw);
  } catch {
    // 容错:LLM 输出可能带前后杂文本/截断/尾逗号——提取 JSON 块并修复截断后重试。
    const repaired = repairJsonOutput(fenced ?? trimmed);
    if (repaired === null) {
      throw new Error("Tianmo fictionalizer output is not valid JSON.");
    }
    parsed = repaired;
  }
  // 宽容归一:LLM 可能输出中文/大小写 kind(人物/Person…),映射到 schema 枚举;
  // 完全未知的 kind 直接丢弃该实体,避免整批灵感因单个实体校验失败而报废。
  normalizeDetectedEntityKinds(parsed);
  const result = FictionalizationContentSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Tianmo fictionalizer output failed schema validation: ${result.error.message}`);
  return result.data;
}

/** 修复 LLM 输出的 JSON:提取 {…} 块、闭合截断括号/引号、去尾逗号。失败返回 null。 */
function repairJsonOutput(raw: string): unknown | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  const end = raw.lastIndexOf("}");
  const candidate = end >= start ? raw.slice(start, end + 1) : raw.slice(start);
  try {
    return JSON.parse(candidate);
  } catch {
    // 截断修复:补闭合括号/引号。
    let result = candidate;
    let inString = false;
    let escaped = false;
    let openBraces = 0;
    let openBrackets = 0;
    for (const ch of result) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === "\"") { inString = !inString; continue; }
      if (inString) continue;
      if (ch === "{") openBraces++;
      if (ch === "}") openBraces = Math.max(0, openBraces - 1);
      if (ch === "[") openBrackets++;
      if (ch === "]") openBrackets = Math.max(0, openBrackets - 1);
    }
    if (inString) result += "\"";
    result += "]".repeat(openBrackets);
    result += "}".repeat(openBraces);
    try {
      return JSON.parse(result);
    } catch {
      return null;
    }
  }
}

/** detectedEntities[].kind 宽容归一(中文/大小写 → person/organization/location)。 */
function normalizeDetectedEntityKinds(parsed: unknown): void {
  if (!parsed || typeof parsed !== "object") return;
  const obj = parsed as Record<string, unknown>;
  const entities = obj.detectedEntities;
  if (!Array.isArray(entities)) return;
  const kindMap: Record<string, string> = {
    person: "person", people: "person", individual: "person",
    "人物": "person", "人": "person", "个人": "person",
    organization: "organization", org: "organization", institution: "organization",
    "组织": "organization", "机构": "organization", "公司": "organization", "单位": "organization",
    location: "location", place: "location", site: "location",
    "地点": "location", "位置": "location", "地方": "location",
  };
  const kept: Array<unknown> = [];
  for (const entity of entities) {
    if (!entity || typeof entity !== "object") continue;
    const ent = entity as Record<string, unknown>;
    const raw = String(ent.kind ?? "").trim().toLowerCase();
    const normalized = kindMap[raw];
    if (!normalized) continue; // 未知 kind:丢弃该实体,不影响整批。
    ent.kind = normalized;
    kept.push(entity);
  }
  obj.detectedEntities = kept;
}
