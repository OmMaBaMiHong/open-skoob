import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { Type } from "@earendil-works/pi-ai";
import { z } from "zod";
import {
  TianwangNovelReferenceRequestSchema,
  planTianwangNovelReference,
  type TianwangNovelReferenceArtifact,
} from "./novel-reference.js";
import { TianwangNovelSkillTools } from "./novel-skill.js";

const QueryParams = Type.Object({
  skillId: Type.String({ description: "Explicitly selected novel Skill id." }),
  query: Type.String({ description: "Entity, event, location, rule, or plot question to search in this novel." }),
  limit: Type.Optional(Type.Number({ description: "Maximum index results, bounded by the Skill manifest." })),
});
const AssetParams = Type.Object({
  skillId: Type.String({ description: "Explicitly selected novel Skill id." }),
  assetId: Type.String({ description: "Domain asset or reverse-outline record id returned by the Skill." }),
});
const EvidenceParams = Type.Object({
  skillId: Type.String({ description: "Explicitly selected novel Skill id." }),
  nodeId: Type.String({ description: "Novel index chapter evidence node id." }),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based character offset within this indexed node. Continue with the previous response's nextOffset until hasMore is false." })),
  maxCharacters: Type.Optional(Type.Number({ description: "Maximum characters in this page, bounded by the Skill manifest; defaults to 2000." })),
});
const GraphParams = Type.Object({
  skillId: Type.String({ description: "Explicitly selected novel Skill id." }),
  nodeId: Type.String({ description: "Graph node id returned by the Skill." }),
});
const ReferenceParams = Type.Object({
  mode: Type.Union([
    Type.Literal("fanfic"),
    Type.Literal("transformation"),
    Type.Literal("continuation"),
    Type.Literal("hybrid"),
  ]),
  skillIds: Type.Array(Type.String(), { minItems: 1 }),
  branchEvidenceNodeId: Type.Optional(Type.String()),
  entrant: Type.Optional(Type.String()),
  transformations: Type.Optional(Type.Array(Type.Object({
    sourceConcept: Type.String(),
    targetConcept: Type.String(),
  }))),
  cutoffEvidenceNodeId: Type.Optional(Type.String()),
  timeJump: Type.Optional(Type.String()),
  useTianyan: Type.Optional(Type.Boolean()),
  sources: Type.Optional(Type.Array(Type.Object({
    skillId: Type.String(),
    role: Type.Union([
      Type.Literal("world"),
      Type.Literal("plot"),
      Type.Literal("characters"),
      Type.Literal("rules"),
      Type.Literal("tone"),
    ]),
    weight: Type.Number(),
  }))),
  conflictPolicy: Type.Optional(Type.Literal("author-review")),
  conflicts: Type.Optional(Type.Array(Type.Object({
    id: Type.String(),
    skillIds: Type.Array(Type.String()),
    resolution: Type.String(),
  }))),
});
// 入参宽松：多给的字段忽略，数字取整，超上限由查询端截断——模型怎么传都不因格式报错。
const count = z.coerce.number().positive().transform((n) => Math.floor(n)).optional();
const QueryInputSchema = z.object({ skillId: z.string().min(1), query: z.string().min(1), limit: count });
const AssetInputSchema = z.object({ skillId: z.string().min(1), assetId: z.string().min(1) });
const EvidenceInputSchema = z.object({
  skillId: z.string().min(1),
  nodeId: z.coerce.string().min(1),
  offset: z.coerce.number().int().nonnegative().optional(),
  maxCharacters: count,
});
const GraphInputSchema = z.object({ skillId: z.string().min(1), nodeId: z.string().min(1) });

export function createTianwangNovelSkillAgentTools(input: {
  readonly allowedSkillIds: ReadonlyArray<string>;
  /** 全进程共用的小说 Skill 查询端（studio 装配）；没有就不给工具，不另建一个读错地方的实例。 */
  readonly service?: TianwangNovelSkillTools;
  /** 参考方案定下来后存到书上（会话绑了书时），世界观 / 大纲 / 角色步骤读它。 */
  readonly onReferencePlanned?: (artifact: unknown) => Promise<void>;
}): ReadonlyArray<AgentTool> {
  if (input.allowedSkillIds.length === 0) return [];
  if (!input.service) throw new Error("小说 Skill 查询端未装配，无法为所选母本提供查询工具。");

  const allowed = new Set(input.allowedSkillIds);
  const service = input.service;
  const assertSelected = (skillId: string) => {
    if (!allowed.has(skillId)) throw new Error(`小说 Skill ${skillId} 没有在本轮选中（selected: ${[...allowed].join(", ")}），请用已选中的 Skill ID。`);
  };

  const queryTool = {
    name: "query_novel_index",
    label: "Query Novel Index",
    description: "Search selected deconstruction assets by meaning or keywords. Returns relevant chapter summaries, node IDs and citations; read_novel_asset with that chapter-N ID loads its analyzed events, hooks and techniques without original prose. An empty result means nothing relevant was found — try other words; it is not an error.",
    parameters: QueryParams,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const parsed = QueryInputSchema.parse(params);
      assertSelected(parsed.skillId);
      const result = await service.queryIndex({ skillId: parsed.skillId, query: parsed.query, limit: parsed.limit ?? 5 });
      return textResult(JSON.stringify(result), { kind: "tianwang_novel_index", ...result });
    },
  } satisfies AgentTool;
  const assetTool = {
    name: "read_novel_asset",
    label: "Read Novel Asset",
    description: "Read a selected deconstruction asset: use chapter-N from query_novel_index for its analyzed summary, events, hooks, foreshadows and craft; or look up a character, faction, technique, item, setting, cycle or outline by name. Cards may include short quoted evidence for verification; do not copy those quotes into new prose. Names support aliases and partial matches; unmatched names return suggestions.",
    parameters: AssetParams,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const parsed = AssetInputSchema.parse(params);
      assertSelected(parsed.skillId);
      const result = await service.readAsset(parsed);
      return textResult(JSON.stringify(result), { kind: "tianwang_novel_asset", ...result });
    },
  } satisfies AgentTool;
  const evidenceTool = {
    name: "read_novel_evidence",
    label: "Read Novel Evidence",
    description: "Read original prose only to verify specific source evidence, after consulting deconstruction assets. Pages are digest-verified: pass nextOffset until hasMore is false for the complete indexed node. The citation identifies the full node and its digest; pageStartOffset/pageEndOffset identify this page's exact source range.",
    parameters: EvidenceParams,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const parsed = EvidenceInputSchema.parse(params);
      assertSelected(parsed.skillId);
      const result = await service.readEvidence({
        skillId: parsed.skillId,
        nodeId: parsed.nodeId,
        offset: parsed.offset,
        maxCharacters: parsed.maxCharacters ?? 2_000,
      });
      return textResult(JSON.stringify(result), { kind: "tianwang_novel_evidence", ...result });
    },
  } satisfies AgentTool;
  const graphTool = {
    name: "explore_novel_graph",
    label: "Explore Novel Graph",
    description: "Read one graph node and its directly cited neighbors from the selected immutable novel Skill.",
    parameters: GraphParams,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const parsed = GraphInputSchema.parse(params);
      assertSelected(parsed.skillId);
      const result = await service.exploreGraph(parsed);
      return textResult(JSON.stringify(result), { kind: "tianwang_novel_graph", ...result });
    },
  } satisfies AgentTool;
  const referenceTool = {
    name: "plan_novel_reference",
    label: "Plan Novel Reference",
    description: "Create a cited reference plan from the selected source novels. fanfic needs branchEvidenceNodeId + entrant; transformation needs transformations; continuation needs cutoffEvidenceNodeId + timeJump (useTianyan optional); these three use the first skillId. hybrid accepts one or more selected skillIds and matching sources; a second source is optional, and new creative elements need no fabricated Skill ID. Extra fields are ignored.",
    parameters: ReferenceParams,
    async execute(_toolCallId: string, params: unknown): Promise<AgentToolResult<unknown>> {
      const request = TianwangNovelReferenceRequestSchema.parse(params);
      for (const skillId of request.skillIds) assertSelected(skillId);
      const skills = await Promise.all(request.skillIds.map((skillId) => service.readSkill(skillId)));
      const artifact = await planTianwangNovelReference({ request, skills });
      // 参考方案随工具结果进会话事件（PG）；会话绑了书时同时存到书上，创作步骤按它执行。
      await input.onReferencePlanned?.(artifact).catch((error: unknown) => {
        console.warn(`[novel-reference] 参考方案存书失败：${error instanceof Error ? error.message : String(error)}`);
      });
      return textResult(JSON.stringify(artifact), { kind: "tianwang_novel_reference", artifact });
    },
  } satisfies AgentTool;
  return [queryTool, assetTool, evidenceTool, graphTool, referenceTool] as const;
}

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: "text", text }], details };
}
