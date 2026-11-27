import { z } from "zod";
import { UnifiedBookSkillSchema } from "@skoob/core";

// Only derived template fields cross the deployment boundary. In particular Chapter.text,
// embeddings, source paths, workflow state and owner/auth fields are never exported.
export const CONTRIBUTION_FIELDS = {
  Graph: "title genre genre_id sub_genre synopsis style era power_system worldview_seed story_frame book_rules world_settings core_conflict opening_done protagonist_debut gold_finger first_hook protagonist antagonist realm_ladder writing_source_revision",
  Entity: "name type tier agent_type summary persona appearance bio goal conflict abilities relationships growth plot_weight flow_tags profile_extra",
  Chapter: "number title summary events hooks rhythm hook_type foreshadow_planted foreshadow_paid purpose state_changes next_bridge emotion_intensity climax_level place goal core_conflict start_state settlement payoff end_state",
  Volume: "number volume_num title summary chapter_start chapter_end",
  Arc: "arc_id title chapter_range goal core_conflict turning_point position current",
  Cycle: "cycle_id title summary goal core_conflict start_state end_state escalations midpoint_reversal climax settlement next_hook chapter_start chapter_end position current pressure reversal payoff",
  Outline: "outline_id kind title summary chapter_start chapter_end current payload_json",
  WritingObservation: "chapter dimension label label_zh evidence position source_revision",
  Foreshadow: "foreshadow_id name title summary description setup payoff status planted_chapter resolved_chapter chapter_start chapter_end evidence",
  /* score / passed 已废除：拆书不给作品打分，那两个字段的默认值还会把
     「模型没评估」显示成「开篇有硬伤」。observation_count 只是条数，不是评级。 */
  GoldenThree: "title summary report observation_count gold_finger_actual",
  EntityType: "name description attributes zh_label",
  RelationType: "name description source_type target_type zh_label",
} as const;
export const CONTRIBUTION_RELATIONS = ["HAS_ENTITY", "HAS_CHAPTER", "HAS_VOLUME", "HAS_ARC", "HAS_CYCLE", "HAS_OUTLINE", "HAS_FORESHADOW", "HAS_GOLDEN_THREE", "HAS_TYPE", "HAS_RELTYPE", "HAS_WRITING_OBSERVATION", "COVERS", "NEXT", "ALLIED_WITH", "HOSTILE_TO", "MENTORS", "KIN_OF", "SUBORDINATE_TO", "LOVES", "EXPLOITS", "TRADES_WITH", "CAUSES", "LOCATED_IN", "OWNS", "GOVERNED_BY"] as const;
export const ContributionSkillSchema = UnifiedBookSkillSchema.pick({
  id: true, kind: true, version: true, graphId: true, sourceBookId: true, license: true, genre: true,
  sourceRevision: true, indexRevision: true, capabilities: true, queryScope: true,
}).extend({ queryScope: UnifiedBookSkillSchema.shape.queryScope.strip() }).strip();
const scalar = z.union([z.string().max(300_000), z.number().finite(), z.boolean()]);
const properties = z.record(z.union([scalar, z.array(scalar).max(10_000)]));
const label = z.enum(Object.keys(CONTRIBUTION_FIELDS) as [keyof typeof CONTRIBUTION_FIELDS, ...Array<keyof typeof CONTRIBUTION_FIELDS>]);
export const ContributionBundleSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]), sourceId: z.string().min(1).max(200),
  reference: z.object({
    skill: ContributionSkillSchema,
    chapters: z.array(z.number().int().positive()).min(1).max(30_000),
  }).strict().optional(),
  book: z.object({ title: z.string().trim().min(1).max(300), author: z.string().max(300).default(""), summary: z.string().max(10000).default(""), tags: z.array(z.string().max(100)).max(50).default([]) }).strict(),
  nodes: z.array(z.object({ key: z.string().min(1).max(200), label, properties }).strict()).min(3).max(30_000),
  edges: z.array(z.object({ from: z.string().min(1).max(200), to: z.string().min(1).max(200), type: z.enum(CONTRIBUTION_RELATIONS), properties }).strict()).max(100_000),
}).strict().superRefine((bundle, ctx) => {
  const ids = new Set<string>();
  const numeric = new Set("chapter number volume_num chapter_start chapter_end position plot_weight score planted_chapter resolved_chapter emotion_intensity observation_count".split(" "));
  const boolean = new Set(["current", "opening_done", "passed"]);
  const lists = new Set(["flow_tags", "events", "hooks", "attributes", "foreshadow_planted", "foreshadow_paid", "state_changes"]);
  const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  for (const node of bundle.nodes) {
    if (ids.has(node.key)) fail("模板包含重复节点");
    ids.add(node.key);
    const allowed = new Set(CONTRIBUTION_FIELDS[node.label].split(" "));
    if (Object.keys(node.properties).some(key => !allowed.has(key))) fail("模板包包含非成果字段，请使用新版导出功能");
    for (const [key, value] of Object.entries(node.properties)) {
      if (numeric.has(key) ? typeof value !== "number" : boolean.has(key) ? typeof value !== "boolean"
        : lists.has(key) ? !Array.isArray(value) || value.some(item => typeof item !== "string") : typeof value !== "string") fail(`成果字段 ${key} 的类型不正确`);
    }
    if (node.label === "Entity" && (typeof node.properties.name !== "string" || !node.properties.name.trim())) fail("实体缺少名称");
    if (node.label === "Chapter" && (!Number.isSafeInteger(node.properties.number) || Number(node.properties.number) < 1)) fail("章节编号必须为正整数");
  }
  const roots = bundle.nodes.filter(n => n.label === "Graph");
  if (roots.length !== 1) fail("模板必须包含且只包含一个图谱根节点");
  if (bundle.schemaVersion === 2 && !bundle.reference) fail("可二创模板包缺少已发布的母本 Skill");
  if (bundle.reference) {
    const { skill, chapters } = bundle.reference;
    const expectedId = `novel-source-${skill.graphId.replace(/[._]+/gu, "-")}-${skill.sourceRevision.slice(0, 12)}`;
    if (skill.id !== expectedId) fail("母本 Skill 编号与图谱或来源版本不一致");
    const attached = new Set(bundle.edges.filter(edge => edge.from === roots[0]?.key && edge.type === "HAS_CHAPTER").map(edge => edge.to));
    const attachedChapters = bundle.nodes.filter(node => node.label === "Chapter" && attached.has(node.key));
    const chapterNumbers = new Set(attachedChapters.map(node => node.properties.number));
    if (new Set(chapters).size !== chapters.length || attachedChapters.length !== chapters.length
      || chapters.some(number => !chapterNumbers.has(number))) fail("母本索引和图谱登记的章节不一致");
  }
  if (!bundle.nodes.some(n => n.label === "Entity" && typeof n.properties.persona === "string" && n.properties.persona.trim())) fail("缺少角色档案，不能作为完整模板上传");
  if (!bundle.nodes.some(n => n.label === "Chapter" && typeof n.properties.summary === "string" && n.properties.summary.trim())) fail("缺少章节提要，不能作为完整模板上传");
  for (const edge of bundle.edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) fail("模板关系引用不存在的节点");
    if (Object.keys(edge.properties).some(k => !["summary", "description", "evidence", "chapters", "weight"].includes(k))) fail("关系包含非成果字段");
  }
  const adjacent = new Map<string, string[]>();
  for (const edge of bundle.edges) { const next = adjacent.get(edge.from) || []; next.push(edge.to); adjacent.set(edge.from, next); }
  const reachable = new Set(roots.map(n => n.key));
  const pending = [...reachable];
  for (let i = 0; i < pending.length; i++) for (const next of adjacent.get(pending[i]) || []) if (!reachable.has(next)) { reachable.add(next); pending.push(next); }
  if (reachable.size !== ids.size) fail("模板包含未连接的节点");
});
export type ContributionBundle = z.infer<typeof ContributionBundleSchema>;
function outlineWithoutSource(payload: unknown): string | undefined {
  if (typeof payload !== "string" || !payload.trim()) return undefined;
  const parsed: unknown = JSON.parse(payload);
  return JSON.stringify(parsed, (key, value) => /^(?:sourcePath|original|rawText|originalText|sourceText|excerpt|quote|goldenLines|openingLine)$/iu.test(key) ? undefined : value);
}

export function contributionProperties(fields: readonly string[], raw: Record<string, unknown>) {
  const value = (v: unknown): unknown => Array.isArray(v) ? v.map(value)
    : v && typeof v === "object" && "toNumber" in v && typeof v.toNumber === "function" ? v.toNumber() : v;
  return Object.fromEntries(fields.filter(key => raw[key] !== null && raw[key] !== undefined).map(key => [key, value(raw[key])]));
}
export function contributionFields(label: keyof typeof CONTRIBUTION_FIELDS, raw: Record<string, unknown>) {
  const projected = label === "Outline" ? { ...raw, payload_json: outlineWithoutSource(raw.payload_json) } : raw;
  return contributionProperties(CONTRIBUTION_FIELDS[label].split(" "), projected);
}
