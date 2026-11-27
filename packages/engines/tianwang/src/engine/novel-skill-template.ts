/**
 * 天王引擎 Novel Skill 通用生成模板
 *
 * 此模块定义了从天wang引擎拆解结果生成小说 Skill 的规范模板。
 * 每个小说经拆解（source → index → chapters → narrative → assets → skill）后，
 * 按此模板生成可复用的 Skill，供 Chat 中的 QA 问答和创作引用使用。
 */

/** Skill 主体规则文本（body 字段） */
export const NOVEL_SKILL_BODY = [
  "仅在用户明确选择当前小说 Skill 时，使用小说查询工具按需读取索引、资产、证据与图谱。每次调用必须显式指定当前 Skill ID，并保留返回的章节或资产引用。",
  "",
  "## 引用规则",
  "- 回答问题时必须引用原文证据，标注章节号与原文片段（不超过 4000 字符）。",
  "- 检索优先使用树搜索（tree search），从粗粒度摘要逐步深入至细粒度节点。",
  "- 使用 contentSha256 校验证据原文未被篡改或过期。",
  "- 若索引摘要足以回答问题，无需读取原文证据。",
  "- 若查询超出索引覆盖范围，明确告知用户当前索引不完整。",
].join("\n");

/** Skill 标准描述 */
export const NOVEL_SKILL_DESCRIPTION = "可查询的小说索引、拆解资产与证据图谱。";

/** Skill 使用场景说明 */
export const NOVEL_SKILL_WHEN_TO_USE = "查询母本内容、拆解资产，或建立同人、魔改、续写、混改参考。";

/** Skill 标准工具提示 */
export const NOVEL_SKILL_TOOL_HINTS = [
  "query_novel_index",
  "read_novel_asset",
  "read_novel_evidence",
  "explore_novel_graph",
] as const;

/** Skill 标准能力列表 */
export const NOVEL_SKILL_CAPABILITIES = [
  "query-index",
  "read-asset",
  "read-evidence",
  "explore-graph",
  "fanfic",
  "transformation",
  "continuation",
  "hybrid",
] as const;

/** Skill 上下文需求配置 */
export const NOVEL_SKILL_CONTEXT_NEED = (bookId: string) => ({
  id: "tianwang-novel-retrieval",
  purpose: "按需查询小说，不把整本原文或全部资产注入提示词。",
  sources: [bookId],
  tier: "compressible" as const,
  appliesTo: ["chat", "book"] as const,
  retrieval: "semantic" as const,
});

/** 默认查询范围 */
export const DEFAULT_QUERY_SCOPE = {
  maxEvidenceCharactersPerCall: 4_000,
  maxResultsPerCall: 8,
} as const;

/** Skill ID 生成规则 */
export function buildNovelSkillId(bookId: string, sourceRevision: string): string {
  return `novel-source-${bookId.replace(/[._]+/gu, "-")}-${sourceRevision.slice(0, 12)}`;
}

/** Skill 名称生成规则 */
export function buildNovelSkillName(title: string): string {
  return `${title} Skill`;
}

/** License 工具提示 */
export function buildLicenseToolHint(license: string): string {
  return `tianwang-license:${license}`;
}