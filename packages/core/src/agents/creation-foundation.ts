import { tryParseModelJson, unwrapWholeOutputFence } from "../utils/model-json.js";
import { stripThinkBeforeJson } from "../llm/think-tag-stripper.js";
import { AgentCardSchema, agentProfileExtra } from "./agent-sync.js";
import { randomUUID } from "node:crypto";
import { getBookPersistence } from "../state/book-persistence.js";
import { runSummaryOutline } from "../creation-loop/summary-outline.js";
import { chapterDigest } from "../creation-loop/chapter-checkpoints.js";
import { TITLE_CANDIDATE_COUNT } from "../creation-loop/model.js";
import { promptContextFromInput } from "../creation-loop/prompt-library.js";
import { pickSharedSynopsisTemplate } from "../creation-loop/platform-templates.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import { z } from "zod";
import { completeStructured } from "../llm/structured-output.js";
import { creationThinkingProgress, type AgentContext } from "./base.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { readGenreProfile } from "./rules-reader.js";
import { getModeSkill, getStepSkillProtocol, renderSkill } from "../creation-loop/skill-assembly.js";
import { renderAgentCardContract } from "./prompt-skills.js";
import type {
  CharacterFoundationOutput,
  CreationFoundationPort,
  CreationFoundationRequest,
  FoundationGeneration,
  OutlineFoundationOutput,
  TitleSynopsisFoundationOutput,
  WorldviewFoundationOutput,
} from "../creation-loop/foundation-adapter.js";
import { chatCompletion, EmptyLLMResponseError, isRetryableLLMError, type LLMResponse } from "../llm/provider.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { abortableDelay } from "../utils/abortable-delay.js";
import { workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import { PlatformSchema } from "../models/book.js";
import type { SkillRegistry } from "../skills/types.js";
import { BookTemplateRelationSchema } from "../tianwang/template.js";

// 首次请求之外的重试次数；每次等待2、4、8秒。只重试临时错误，明确错误和认不出的错误直接抛给用户。
const FOUNDATION_TRANSIENT_RETRY_COUNT = 3;
const FOUNDATION_EMPTY_RETRY_COUNT = 2;

const FoundationInputSchema = z.object({
  bookId: z.string().min(1),
  platform: PlatformSchema,
  language: z.enum(["zh", "en"]),
  inspiration: z.string().min(1),
  genreId: z.string().min(1),
  style: z.string().min(1),
  templateIds: z.array(z.string().min(1)),
  targetChapters: z.number().int().positive(),
  chapterWordCount: z.number().int().min(1_000),
});

const WorldviewContentSchema = z.string().trim().min(1).refine(
  (value) => !/^[.。…\s]+$/.test(value),
  "Write actual story content, not example placeholders (...).",
);

/** 世界观智能体卡补产的产出契约:只要 roles,至少一张。 */
const WorldviewRolesOutputSchema = z.object({ roles: z.array(z.unknown()).min(1) });

/** 能用的智能体卡:非空对象才算一张卡(空对象/字符串占位不算)。 */
function usableAgentRoles(value: unknown): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((role): role is Record<string, unknown> =>
    typeof role === "object" && role !== null && !Array.isArray(role) && Object.keys(role).length > 0);
}

const WorldviewFoundationOutputSchema = z.object({
  storyFrame: WorldviewContentSchema,
  // LLM 可能把规则输出为数组或字符串;统一归一化。
  bookRules: z.union([
    WorldviewContentSchema,
    z.array(WorldviewContentSchema).min(1),
  ]),
  // 本体初始要素(意图卡后生成完整世界观,作为仿真 seed_document 与本体底座):
  // 世界设定/力量体系/势力/核心冲突/主角/反派/盟友/地点/物品概念——后续大纲/正文持续回填增强。
  worldSettings: z.string().optional(),
  powerSystem: z.string().optional(),
  // 境界天梯（结构化）：一级一级往上爬的路线；宽松收，解析与流派兜底在 realm/ 里做。
  realmLadder: z.unknown().optional(),
  factions: z.array(z.union([z.string().min(1), z.object({ name: z.string().min(1), description: z.string().optional(), prototype: z.string().optional() })])).optional(),
  coreConflict: z.string().optional(),
  protagonist: z.string().optional(),
  antagonist: z.string().optional(),
  allies: z.array(z.union([z.string().min(1), z.object({ name: z.string().min(1), description: z.string().optional(), prototype: z.string().optional() })])).optional(),
  locations: z.array(z.union([z.string().min(1), z.object({ name: z.string().min(1), description: z.string().optional(), prototype: z.string().optional() })])).optional(),
  artifacts: z.array(z.union([z.string().min(1), z.object({ name: z.string().min(1), description: z.string().optional(), prototype: z.string().optional() })])).optional(),
  // 同一次调用产出的智能体卡（本世界观确定的核心智能体，契约见智能体卡 Skill）。
  roles: z.array(z.unknown()).optional(),
  entities: z.array(z.object({ name: z.string().min(1), type: z.string().optional(), description: z.string().optional() })).optional(),
  relations: z.array(BookTemplateRelationSchema).optional(),
});

/** 把 bookRules 数组/字符串归一化为单字符串(每规则一行)。 */
function normalizeBookRules(value: string | ReadonlyArray<string>): string {
  return Array.isArray(value) ? value.join("\n") : String(value);
}

// 容错:LLM(尤其 flash 档)偶尔漏掉 candidates/selectedTitle,只回 title+synopsis。
// 下游 readTitleSynopsis 已对缺字段做回退(candidates→单元素推荐、selectedTitle→title),
// 这里 schema 同步放宽,避免在 readTitleSynopsis 兜底之前就因严格校验把整步判失败。
const TitleSynopsisFoundationOutputSchema = z.object({
  candidates: z.array(z.object({
    title: z.string().min(1),
    reason: z.string().min(1),
    corePromise: z.string().min(1),
  })).optional(),
  selectedTitle: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  synopsis: z.string().min(1),
  roles: z.array(z.unknown()).optional(),
  entities: z.array(z.object({ name: z.string().min(1), type: z.string().optional(), description: z.string().optional() })).optional(),
  relations: z.array(BookTemplateRelationSchema).optional(),
}).refine((value) => Boolean(value.title || value.selectedTitle), {
  message: "title or selectedTitle is required",
});

// ── 智能体卡模板(生成即校验)─────────────────────────────────────────
// 一份档案同时喂仿真与写正文。契约的唯一真源是 agents/skills/智能体卡-*-Skill.md,
// 各产卡提示词注入它;这里只做落库校验:AgentCardSchema 仅要求 name,
// 其余字段允许为空,残缺卡照收——「写不出来就留空」,而不是整张卡不输出。
export const AGENT_TYPE_IDS = [
  "protagonist", "antagonist", "faction_leader", "ally_mentor",
  "supporting", "media", "specialist", "public", "background",
] as const;

type ParsedAgentCard = z.infer<typeof AgentCardSchema>;

/** 外层宽松(只要求有 roles 数组或单个 role),逐卡用 AgentCardSchema 严格校验:
 * 仅拒收无身份或结构损坏的卡,不因一张坏卡重试整批(否则 LLM 回退成极简单卡或幻觉卡)。 */
const CharacterFoundationOutputSchema = z.union([
  z.object({ roles: z.array(z.unknown()).min(1) }),
  z.record(z.string(), z.unknown()),
]);

/** 归一 + 逐卡校验:丢弃的只有无 name 或结构损坏的卡,字段缺失照收(空串补齐)。 */
function parseCharacterCards(raw: unknown): ParsedAgentCard[] {
  const arr = Array.isArray((raw as { roles?: unknown } | null)?.roles)
    ? (raw as { roles: unknown[] }).roles
    : raw && typeof raw === "object" && "name" in (raw as object)
      ? [raw]
      : [];
  const cards: ParsedAgentCard[] = [];
  for (const r of arr) {
    const parsed = AgentCardSchema.safeParse(r);
    if (parsed.success) cards.push(parsed.data);
  }
  return cards;
}

/** 分类 id → 中文标签(核心侧最小映射,前端/表格用 tianyan 的 agentTypeLabel 权威源)。 */
const AGENT_TYPE_ZH: Readonly<Record<string, string>> = {
  protagonist: "主角型", antagonist: "反派·对立型", faction_leader: "势力代表型",
  ally_mentor: "盟友·导师型", supporting: "配角型", media: "媒体型",
  specialist: "特殊能力型", public: "舆情主体型", background: "背景器物型",
};

/** 渲染完整档案 Markdown(roles/*.md 与写作消费)——从结构化字段生成,保证字段齐全。 */
function renderAgentCard(card: ParsedAgentCard, entityType?: string): CharacterFoundationOutput["roles"][number] {
  const tags = (card.flow_tags ?? []).join("、");
  const lines = [
    `# ${card.name}`,
    "",
    `- 分类：${AGENT_TYPE_ZH[card.type] ?? card.type}`,
    `- 档位：${entityType ? (card.tier === "major" ? "详细" : "简明") : (card.tier === "major" ? "主要" : "次要")}`,
    ...(entityType ? [`- 设定类型：${entityType}`] : []),
    `- ${entityType ? "定义与特征" : "人设（三层标签）"}：${card.persona}`,
    `- ${entityType ? "外貌与形态" : "外貌"}：${card.appearance}`,
    `- 简介：${card.bio}`,
    `- ${entityType ? "目标与用途" : "目标"}：${card.goal}`,
    `- ${entityType ? "限制与冲突" : "冲突线"}：${card.conflict}`,
    `- 能力与资源：${card.abilities}`,
    `- 关系：${card.relationships}`,
    ...(card.growth ? [`- ${entityType ? "成长与演变" : "成长弧线"}：${card.growth}`] : []),
    `- 剧情参与：${card.plot_weight}`,
    ...(tags ? [`- 标签：${tags}`] : []),
    ...Object.entries(agentProfileExtra(card)).map(([key, value]) => `- ${key}：${typeof value === "string" ? value : JSON.stringify(value)}`),
  ];
  return {
    ...card,
    tier: card.tier,
    name: card.name,
    content: lines.join("\n"),
    type: card.type,
    persona: card.persona,
    appearance: card.appearance,
    bio: card.bio,
    goal: card.goal,
    conflict: card.conflict,
    abilities: card.abilities,
    relationships: card.relationships,
    ...(card.growth ? { growth: card.growth } : {}),
    plot_weight: card.plot_weight,
    ...(card.flow_tags && card.flow_tags.length > 0 ? { flow_tags: card.flow_tags } : {}),
  };
}

export interface CreationFoundationAgentContext extends Omit<AgentContext, "signal"> {
  readonly skills: SkillRegistry;
  readonly referenceContext?: () => Promise<string>;
  /** 大纲分卷进度回调(done/total 循环数),供前端显示分卷生成进度。 */
  readonly onOutlineProgress?: (done: number, total: number) => void;
}

export class CreationFoundationAgent implements CreationFoundationPort {
  private readonly context: CreationFoundationAgentContext;

  constructor(context: CreationFoundationAgentContext) {
    this.context = context;
  }

  private normalizeWorldEntities(value: unknown): ReadonlyArray<{ name: string; description?: string; prototype?: string }> | undefined {
    if (!Array.isArray(value)) return undefined;
    const out = value
      .map((e): { name: string; description?: string; prototype?: string } | null => {
        if (typeof e === "string" && e.trim()) return { name: e.trim() };
        if (e && typeof e === "object") {
          const r = e as { name?: unknown; description?: unknown; prototype?: unknown };
          const name = typeof r.name === "string" ? r.name.trim() : "";
          if (!name) return null;
          const prototype = typeof r.prototype === "string" && r.prototype.trim() ? r.prototype.trim() : undefined;
          return { name, ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}), ...(prototype ? { prototype } : {}) };
        }
        return null;
      })
      .filter((e): e is { name: string; description?: string } => e !== null);
    return out.length > 0 ? out : undefined;
  }

  async generateWorldview(
    request: CreationFoundationRequest,
  ): Promise<FoundationGeneration<WorldviewFoundationOutput>> {
    const common = await this.buildCommonContext(request);
    // 世界观-Skill(硬约束):指导覆盖力量/势力/规则/主角等维度。
    // 输出仍为紧凑 JSON(storyFrame/bookRules),详细展开由天衍推演承接。
    const skillMarkdown = renderSkill(await getStepSkillProtocol("worldview", undefined, promptContextFromInput(request.input)));
    const agentCardContract = renderAgentCardContract(common.input.language);
    // 挂母本的魔改/融合书：改写自母本原型的卡标 prototype（原型名；融合写「书名/原型名」）。
    // 落卡管线认这个字段，自动把卡挂到母本主身下面成为分身——父子关联在诞生那一刻建立，
    // 不预生成映射、不建中央表，对应关系跟着实体走。
    const remixIds = (common.input.templateIds ?? []).filter((id): id is string => typeof id === "string");
    const remixModeMarkdown = remixIds.map(id => getModeSkill(id)).find(Boolean) ?? "";
    const prototypeAsk = remixIds.some(id => id.startsWith("novel-source-")) && /remold-policy|mixed-policy/u.test(remixModeMarkdown)
      ? (common.input.language === "en"
        ? `\n\nFor agent cards rewritten from a mother-book prototype, set the card's "prototype" field to the prototype name (fusion books: "book name/prototype name") — factions, items and concepts rewritten from the source follow the same rule, so every rewritten card links back to its origin.`
        : `\n\n**改写自母本原型的智能体卡，卡上写 prototype 字段**：值为原型名（融合书写「书名/原型名」）——势力/物品/概念等改写自母本的卡同样标注，让每张改写卡都关联到母本源头。`)
      : "";
    const instruction = common.input.language === "en"
      ? `Design only the story world and its inviolable rules. Do not generate a title or outline; include the agent profiles established by this world.

Follow the worldview Skill for coverage (power system, factions, rules, protagonist seed, core conflict). Return JSON: ${JSON.stringify({ storyFrame: "...", bookRules: "..." })}. storyFrame is a complete world summary; bookRules lists 3-8 inviolable rules. The author's explicit length requirements take priority over the default scope.

Additionally output the "roles" array: one complete agent card each for the protagonist, the main antagonist, the key faction representatives and the key concepts this worldview determines. Follow the agent-card contract below.${prototypeAsk}

${agentCardContract}

Skill:\n${skillMarkdown}`
      : `只设计世界框架与不可违背的规则。不要生成书名或大纲；同时保留本世界观确定的智能体档案。\n\n按「世界观设定-Skill」覆盖维度(力量体系、势力、规则、主角种子、核心冲突)。返回 JSON：${JSON.stringify({ storyFrame: "...", bookRules: "...", worldSettings: "...", powerSystem: "...", factions: ["..."], coreConflict: "...", protagonist: "...", antagonist: "...", allies: [{"name":"...","description":"一句话定位"}], locations: [{"name":"...","description":"..."}], artifacts: [{"name":"...","description":"..."}] })}。storyFrame 是精炼但完整的世界总览；bookRules 列 3-8 条不可违背规则。**protagonist/antagonist 只给主角/反派的名字(如「王平」「贞子」);factions/allies/locations/artifacts 用对象数组,每项 {name:纯名字, description:一句话定位(如 {name:"异调局", description:"官方超凡管理组织"})}——name 不要带冒号/逗号,description 给定位**。详细设定(世界设定/力量体系/核心冲突)写进 worldSettings/powerSystem/coreConflict 三个字符串字段。\n\n**同时输出 realmLadder（境界天梯）**：本书「变强」的完整路线，不只修仙——都市异能等级、田园聚落规模、商战财富段位、娱乐圈咖位、宫斗位分都是天梯。格式 ${JSON.stringify({ ladders: [{ name: "修为境界", form: "cultivation|martial|ability|level|estate|wealth|rank|fame|civilization|other", role: "main", rules: "越级规则·体系克制·天花板", tiers: [{ name: "筑基", subTiers: ["初期", "中期", "后期", "大圆满"], canDo: "这一级能做到什么", breakthrough: "突破条件", cost: "代价与风险", stage: "这一级的剧情舞台" }], path: [{ volume: 1, from: "炼气", to: "筑基" }] }] })}。主线一条（role=main），可加副线（功法/法宝/宗门等级，role=side）；级数按题材 5–12 级；path 给出主角前几卷的起止境界。题材确实没有升级线时返回 {"ladders":[]}。\n\n**同时输出 roles 数组**：本世界观确定的核心智能体完整卡——主角、主要反派、核心势力代表、关键概念各一张。按下方智能体卡契约执行。${prototypeAsk}\n\n${agentCardContract}\n\nSkill：\n${skillMarkdown}`;
    const structuredInstruction = common.input.language === "en"
      ? "Return entities:[{name,type,description}] and relations:[{from,to,type,evidence,chapters}] in this same response. Include only supported facts; return relations:[] explicitly when there are no relationships. Missing cards remain pending for an author-requested action; do not schedule another generation."
      : "同一次JSON同时输出entities:[{name,type,description}]与relations:[{from,to,type,evidence,chapters}]；只写有依据的事实，没有关系显式返回relations:[]。缺失档案保留待作者主动补齐，不安排额外生成。";
    const result = await this.complete(
      "worldview",
      request,
      this.stageSystemPrompt("worldview", common.input.language),
      `${common.text}\n\n${instruction}\n\n${structuredInstruction}`,
      common.input.language,
      WorldviewFoundationOutputSchema,
    );
    // bookRules 可能是数组或字符串,统一归一化为字符串。
    // 结构化实体(主角/反派/盟友/势力/地点/物品)——世界观初始要素,统一智能体落卡
    // (upsertAgents)的底座。之前只回 storyFrame/bookRules 把实体字段丢了,
    // 导致世界观步骤产不出智能体种子。
    const world = {
      storyFrame: result.output.storyFrame,
      bookRules: normalizeBookRules(result.output.bookRules),
      ...(typeof result.output.worldSettings === "string" && result.output.worldSettings.trim() ? { worldSettings: result.output.worldSettings } : {}),
      ...(typeof result.output.powerSystem === "string" && result.output.powerSystem.trim() ? { powerSystem: result.output.powerSystem } : {}),
      ...(result.output.realmLadder !== undefined ? { realmLadder: result.output.realmLadder } : {}),
      ...(typeof result.output.coreConflict === "string" && result.output.coreConflict.trim() ? { coreConflict: result.output.coreConflict } : {}),
      ...(typeof result.output.protagonist === "string" && result.output.protagonist.trim() ? { protagonist: result.output.protagonist } : {}),
      ...(typeof result.output.antagonist === "string" && result.output.antagonist.trim() ? { antagonist: result.output.antagonist } : {}),
      ...(this.normalizeWorldEntities(result.output.allies) ? { allies: this.normalizeWorldEntities(result.output.allies) } : {}),
      ...(this.normalizeWorldEntities(result.output.factions) ? { factions: this.normalizeWorldEntities(result.output.factions) } : {}),
      ...(this.normalizeWorldEntities(result.output.locations) ? { locations: this.normalizeWorldEntities(result.output.locations) } : {}),
      ...(this.normalizeWorldEntities(result.output.artifacts) ? { artifacts: this.normalizeWorldEntities(result.output.artifacts) } : {}),
      ...(result.output.entities !== undefined ? { entities: result.output.entities } : {}),
      ...(result.output.relations !== undefined ? { relations: result.output.relations } : {}),
    };
    // Cards accompany this response. Missing cards do not authorize another paid call.
    const roles = usableAgentRoles(result.output.roles);
    const pendingEntities = [
      ...(world.entities ?? []), ...(world.factions ?? []), ...(world.allies ?? []), ...(world.locations ?? []), ...(world.artifacts ?? []),
      ...(world.protagonist ? [{ name: world.protagonist }] : []), ...(world.antagonist ? [{ name: world.antagonist }] : []),
    ].filter(entity => !roles.some(role => role.name === entity.name));
    return { output: { roles, ...world, ...(pendingEntities.length ? { pendingEntities } : {}) }, usage: result.usage };
  }

  /**
   * 世界观智能体卡补产:用已成稿的世界做输入,只要 roles。
   *
   * 与世界观同一次产出相比,这里的卡不跟世界描述抢预算,也不会因为世界那半段
   * 写长了就写不完。走 complete() 意味着它同样有格式修复与截断逃生。
   */
  private async generateWorldviewRoles(
    request: CreationFoundationRequest,
    language: "zh" | "en",
    world: Readonly<Record<string, unknown>>,
  ): Promise<FoundationGeneration<{ readonly roles: ReadonlyArray<unknown> }>> {
    const worldText = JSON.stringify(world, null, 2);
    const instruction = language === "en"
      ? `Confirmed worldview (do not rewrite it):\n${worldText}\n\nReturn ONLY the "roles" array: one complete agent card each for the protagonist, the main antagonist, the key faction representatives and the key concepts this worldview establishes. Never invent facts the worldview does not support.\n\n${renderAgentCardContract("en")}`
      : `已确认世界观(不要重写它):\n${worldText}\n\n**只返回 roles 数组**:本世界观确定的核心智能体完整卡——主角、主要反派、核心势力代表、关键概念各一张。不编造世界观里没有的事实。\n\n${renderAgentCardContract("zh")}`;
    return this.complete(
      "worldview-roles",
      { ...request, requestId: `${request.requestId ?? request.input.bookId}:worldview-roles` },
      this.stageSystemPrompt("character", language),
      instruction,
      language,
      WorldviewRolesOutputSchema,
      "补齐世界观智能体卡",
      // 补产是救场调用:传输抖动不该让它直接判死,退避重试后再说。
      true,
    );
  }

  async generateTitleSynopsis(
    request: CreationFoundationRequest & { readonly worldview: WorldviewFoundationOutput },
  ): Promise<FoundationGeneration<TitleSynopsisFoundationOutput>> {
    const common = await this.buildCommonContext(request);
    // 意图卡已确认书名 + 简介初稿(融合:书名/简介在建书意图卡一次确认)。
    const intent = request.input.intentCard as { title?: unknown; instruction?: unknown } | undefined;
    const confirmedTitle = typeof intent?.title === "string" && intent.title.trim() ? intent.title.trim() : "";
    const confirmedInstruction = typeof intent?.instruction === "string" ? intent.instruction.trim() : "";
    // 书名与简介-Skill(简介完善模式):以意图卡书名/简介初稿为底座,基于完整世界观完善简介。
    const skillMarkdown = `${renderSkill(await getStepSkillProtocol("title_synopsis", undefined, promptContextFromInput(request.input)))}\n\n${await pickSharedSynopsisTemplate(promptContextFromInput(request.input), typeof request.input.bookId === "string" ? request.input.bookId : undefined)}`;
    const instruction = common.input.language === "en"
      ? [
          `Confirmed worldview:\n${JSON.stringify(request.worldview, null, 2)}`,
          `Intent card confirmed title: ${confirmedTitle || "(none)"}`,
          `Intent card synopsis draft: ${confirmedInstruction || "(none)"}`,
          `Follow the title-and-synopsis Skill exactly: return ${JSON.stringify({
            candidates: [{ title: "...", reason: "...", corePromise: "..." }],
            selectedTitle: "...",
            synopsis: "...",
          })}. When the intent card already confirmed a title that fits the worldview, use it as selectedTitle and emit no candidates; otherwise return exactly ${TITLE_CANDIDATE_COUNT} distinct candidates. REFINE the synopsis against the full worldview instead of regenerating from scratch. Use the shared style template below: write a short causal opening teaser with a concrete trigger, payoff and escalation, not an arrow-separated list of selling points. Preserve the confirmed world and return the requested JSON fields.`,
          `Skill:\n${skillMarkdown}`,
        ].join("\n\n")
      : [
          `已确认世界观：\n${JSON.stringify(request.worldview, null, 2)}`,
          `意图卡已确认书名：${confirmedTitle || "(无)"}`,
          `意图卡简介初稿：${confirmedInstruction || "(无)"}`,
          `严格按「书名与简介-Skill」执行：返回 ${JSON.stringify({
            candidates: [{ title: "书名", reason: "理由", corePromise: "核心承诺" }],
            selectedTitle: "推荐书名",
            synopsis: "简介",
          })}，意图卡已确认书名且契合世界观时,selectedTitle 直接采用它、不另出候选;未带确认书名时,candidates 给恰好 ${TITLE_CANDIDATE_COUNT} 个互不重复的候选。简介按下方共用风格模板组织，用具体事件串起困境、触发、收益与升级悬念，不写箭头式爽点清单。保留已确认设定；作者明确要求重新起名时按反馈给出新候选。`,
          `Skill：\n${skillMarkdown}`,
        ].join("\n\n");
    return this.complete(
      "title_synopsis",
      request,
      this.stageSystemPrompt("title_synopsis", common.input.language),
      `${common.text}\n\n${instruction}\n\n${common.input.language === "en"
        ? "Reuse existing world profiles. Any new named entities, their supported roles and relations:[{from,to,type,evidence,chapters}] belong in this same JSON; include entities:[{name,type,description}], and explicitly return relations:[] when none change. Do not generate separate archives."
        : "已有世界观档案直接复用；本次新增具名实体的roles档案、entities:[{name,type,description}]与relations:[{from,to,type,evidence,chapters}]随本次JSON一起返回，没有关系变化显式返回relations:[]，不另调模型补档案。"}`,
      common.input.language,
      TitleSynopsisFoundationOutputSchema,
    ) as unknown as FoundationGeneration<TitleSynopsisFoundationOutput>;
  }

  async generateOutline(
    request: CreationFoundationRequest & {
      readonly worldview: WorldviewFoundationOutput;
      readonly titleSynopsis: TitleSynopsisFoundationOutput;
    },
  ): Promise<FoundationGeneration<OutlineFoundationOutput>> {
    const input = FoundationInputSchema.parse(request.input);
    return runSummaryOutline({
      request, model: this.context.model,
      loadContext: async () => {
        const common = await this.buildCommonContext(request);
        const promptContext = promptContextFromInput(request.input);
        return {
          commonText: common.text,
          skillMarkdown: renderSkill(await getStepSkillProtocol("outline", undefined, promptContext)),
          characterSkillMarkdown: renderSkill(await getStepSkillProtocol("character", undefined, promptContext)),
        };
      },
      worldview: request.worldview, titleSynopsis: request.titleSynopsis,
      generate: (key, label, prompt, schema) => this.complete(
        key, { ...request, requestId: `${request.requestId ?? request.input.bookId}:${key}` },
        this.stageSystemPrompt("outline", input.language), prompt, input.language,
        schema, label, true,
      ),
      characters: (entity, outline, frozenSkill, frozenContext) => this.generateCharacters({
        ...request, outline, characterNames: [entity.name], characterSkillMarkdown: frozenSkill, characterContext: frozenContext, archiveEntity: entity,
        requestId: `${request.requestId ?? request.input.bookId}:character:${entity.name}`,
      }),
      ...(this.context.onOutlineProgress ? { onProgress: this.context.onOutlineProgress } : {}),
      ...(this.context.onStageText ? { onStageText: this.context.onStageText } : {}),
    });
  }

  async generateCharacters(
    request: CreationFoundationRequest & {
      readonly worldview: WorldviewFoundationOutput;
      readonly titleSynopsis: TitleSynopsisFoundationOutput;
      readonly outline: OutlineFoundationOutput;
      readonly characterNames?: ReadonlyArray<string>;
      readonly characterSkillMarkdown?: string;
      readonly characterContext?: string;
      readonly archiveEntity?: { readonly name: string; readonly type?: string; readonly description?: string };
    },
  ): Promise<FoundationGeneration<CharacterFoundationOutput>> {
    const common = request.characterContext
      ? { input: FoundationInputSchema.parse(request.input), text: request.characterContext }
      : await this.buildCommonContext(request);
    // 总纲补档使用当前基础卡契约。冻结的创作上下文保留，旧角色 Skill 的
    // 全书轨迹/证据章节不进入此阶段，已有 build 无需重做世界观或总纲。
    const skillMarkdown = request.archiveEntity
      ? (common.input.language === "en"
        ? "Create a basic archive for the current outline. Use only the JSON fields specified below. Describe identity, observable choices, ability limits, relationships and an approximate growth direction. Expand events gradually in the current volume and chapter stages; do not create future chapter trajectories or evidence tables."
        : "当前只建立总纲基础档案，严格使用下方 JSON 字段。人物写清身份、可观察的选择方式、能力限制、关系及大致成长方向；非人物写清定义、机制、用途、限制与关联。按步骤逐步扩充，具体事件在当前卷与章节阶段展开，不预写未来章节轨迹或证据表。")
      : request.characterSkillMarkdown ?? renderSkill(await getStepSkillProtocol("character", undefined, promptContextFromInput(request.input)));
    if (request.archiveEntity && request.characterNames?.length === 1 && !request.reviewFeedback?.trim()) {
      const existing = parseCharacterCards({ roles: request.worldview.roles ?? [] }).find(card => card.name === request.archiveEntity!.name && card.name === request.characterNames![0]);
      if (existing) return { output: { roles: [renderAgentCard(existing, request.archiveEntity.type)] }, usage: { tokens: 0, costUsd: 0 } };
    }
    const instructions = common.input.language === "en"
      ? [
        `Confirmed worldview:
${JSON.stringify(request.worldview)}`,
        `Confirmed title and synopsis:
${JSON.stringify(request.titleSynopsis)}`,
        `Confirmed volume outline and unresolved hooks:
${JSON.stringify(characterOutlineView(request.outline))}`,
        "Generate the major and minor agent cards required by the confirmed outline.",
        renderAgentCardContract("en"),
        `Skill:
${skillMarkdown}`,
      ]
      : [
        `已确认世界观：
${JSON.stringify(request.worldview)}`,
        `已确认书名与简介：
${JSON.stringify(request.titleSynopsis)}`,
        `已确认卷纲与伏笔：
${JSON.stringify(characterOutlineView(request.outline))}`,
        "只生成支撑已确认大纲的主要和次要智能体。",
        renderAgentCardContract("zh"),
        `Skill：
${skillMarkdown}`,
      ];
    const result = await this.complete(
      "character",
      request,
      this.stageSystemPrompt("character", common.input.language),
      [
        request.characterContext ?? common.text,
        ...instructions,
        ...(request.characterNames ? [`本次只生成以下完整档案，名字逐字一致，不增删、不生成其他设定的档案：${JSON.stringify(request.characterNames)}。此前档案仅作关系依据。`] : []),
        ...(request.archiveEntity ? [
          `当前设定：${JSON.stringify(request.archiveEntity)}。所有设定都必须有档案，人物、地点、势力、道具、规则、能力等无一例外。类型只决定字段含义，重要程度只决定详略，不能删除或跳过次要设定。`,
          "本条是设定档案：按上述契约里「非人物设定沿用同一套字段」与 tier 档位执行。",
        ] : []),
      ].join("\n\n"),
      common.input.language,
      CharacterFoundationOutputSchema.superRefine((value, ctx) => {
        if (!request.characterNames) return;
        // 定点补档必须保留字段错误，否则坏卡被过滤后会误报漏名，修正请求也无从修起。
        const wrapped = Array.isArray(value.roles);
        const cards: unknown[] = wrapped ? value.roles as unknown[] : [value];
        for (const [index, card] of cards.entries()) {
          const parsed = AgentCardSchema.safeParse(card);
          if (!parsed.success) {
            for (const issue of parsed.error.issues) {
              ctx.addIssue({ ...issue, path: [...(wrapped ? ["roles", index] : []), ...issue.path] });
            }
          }
        }
        const names = cards.map(card => card && typeof card === "object" && "name" in card ? card.name : undefined);
        if (request.characterNames.some(name => !names.includes(name))) ctx.addIssue({ code: "custom", message: `必须包含指定档案：${request.characterNames.join("、")}，不能改名或漏角色。` });
      }),
      undefined,
      Boolean(request.characterNames),
    );
    // 归一:模型可能把单个 role 放顶层而非 roles 数组。
    const raw = result.output as { roles?: readonly ParsedAgentCard[] } | ParsedAgentCard;
    const cards = parseCharacterCards(raw);
    if (cards.length === 0) throw new Error("Creation Foundation character cards produced no complete card.");
    const roles = cards.map((card) => renderAgentCard(card, request.archiveEntity?.name === card.name ? request.archiveEntity.type ?? "设定" : undefined));
    return { output: { roles }, usage: result.usage };
  }

  /**
   * 按需派生子智能体(成员/从业者/型号/阶段)——novel_pipeline_derive 工具调用。
   * 走统一完整模板(14 字段),严格 schema 校验,残缺卡不生成。
   */
  async deriveCharacterCards(input: {
    readonly bookId: string;
    readonly entityName: string;
    readonly entityType: string;
    readonly count: number;
    readonly genreId: string;
    readonly language: "zh" | "en";
    readonly signal?: AbortSignal;
    readonly requestId?: string;
  }): Promise<FoundationGeneration<CharacterFoundationOutput>> {
    const systemPrompt = this.stageSystemPrompt("character", input.language);
    const userPrompt = input.language === "en"
      ? `Derive ${input.count} sub-agents of the entity "${input.entityName}" (${input.entityType}) — members, practitioners, models or stages.\n\n${renderAgentCardContract("en")}`
      : `为「${input.entityName}」(${input.entityType})派生 ${input.count} 个子智能体(成员/从业者/型号/阶段等)。\n\n${renderAgentCardContract("zh")}`;
    const response = await chatCompletion(
      this.context.client,
      this.context.model,
      stageMessages(systemPrompt, userPrompt),
      {
        temperature: 0.8,

        signal: input.signal,
        requestId: input.requestId,
        responseFormat: { type: "json_object" },
      },
    );
    const parsed = parseStageOutput("character-derive", response.content, CharacterFoundationOutputSchema);
    const raw = parsed as { roles?: readonly ParsedAgentCard[] } | ParsedAgentCard;
    const cards = parseCharacterCards(raw);
    const roles = cards.map((card) => renderAgentCard(card));
    return { output: { roles }, usage: usageFromResponse(response) };
  }


  private async buildCommonContext(request: CreationFoundationRequest) {
    request.signal.throwIfAborted();
    const input = FoundationInputSchema.parse(request.input);
    const tianyanContext = typeof request.input.tianyan_context === "string"
      ? request.input.tianyan_context.trim()
      : "";
    const genre = await readGenreProfile(this.context.projectRoot, input.genreId);
    request.signal.throwIfAborted();
    // 母本事实随 novel-source 模板 Skill 进来（按 Skill 的链接到图谱现查，见 studio creation-template-skills）。
    const templateGuidance = [await this.renderTemplateGuidance(input.templateIds, input.language), await this.context.referenceContext?.()].filter(Boolean).join("\n\n");
    // 意图卡里和作者一起定下的母本参考方案（分支点 / 入场者 / 魔改映射 / 截止点 / 混改权重）。
    const referencePlan = await readReferencePlanBlock(typeof request.input.bookId === "string" ? request.input.bookId : "", input.language);
    const text = input.language === "en"
      ? [
        `Creation inspiration: ${input.inspiration}`,
        `Platform: ${input.platform}`,
        `Output language: ${input.language}`,
        `Genre: ${input.genreId} / ${genre.profile.name}`,
        `Target length: ${input.targetChapters} chapters, approximately ${input.chapterWordCount} words per chapter`,
        `Style: ${input.style}`,
        `Genre constraints:\n${genre.body.trim()}`,
        templateGuidance,
        ...(referencePlan ? [referencePlan] : []),
        ...(tianyanContext ? [tianyanContext] : []),
      ].join("\n\n")
      : [
        `创作灵感：${input.inspiration}`,
        `平台：${input.platform}`,
        `语言：${input.language}`,
        `题材：${input.genreId} / ${genre.profile.name}`,
        `目标篇幅：${input.targetChapters} 章，每章约 ${input.chapterWordCount} 字`,
        `文风：${input.style}`,
        `题材约束：\n${genre.body.trim()}`,
        templateGuidance,
        ...(referencePlan ? [referencePlan] : []),
        ...(tianyanContext ? [tianyanContext] : []),
      ].join("\n\n");
    return { input, text };
  }

  private async renderTemplateGuidance(
    templateIds: ReadonlyArray<string>,
    language: "zh" | "en",
  ): Promise<string> {
    if (templateIds.length === 0) {
      return language === "en" ? "No Template Skill specified." : "未指定 Template Skill。";
    }
    const blocks: string[] = [];
    for (const id of templateIds) {
      // A-E 二创模式(sequel-policy 等)走 skill-assembly 的 mode skill。
      const modeMarkdown = getModeSkill(id);
      if (modeMarkdown) {
        blocks.push(`### 二创模式 Skill（${id}）\n${modeMarkdown.trim()}`);
        continue;
      }
      // 其余(天王 novel-source skill 等)走 registry。
      const skill = await this.context.skills.loadSkill(id);
      if (!skill) throw new Error(`Creation Foundation Template Skill not found: ${id}`);
      blocks.push([
        `### ${id.startsWith("template-resource:") ? "创作模板资料" : "Template Skill"}: ${skill.name} (${skill.id})`,
        skill.description,
        skill.body.trim(),
      ].filter(Boolean).join("\n"));
    }
    return blocks.join("\n\n");
  }

  private stageSystemPrompt(
    stage: "worldview" | "title_synopsis" | "outline" | "character",
    language: "zh" | "en",
  ): string {
    const contracts = {
      worldview: "{\"storyFrame\":\"...\",\"bookRules\":\"...\"}",
      title_synopsis: "{\"title\":\"...\",\"synopsis\":\"...\"}",
      // outline 分批生成主线、卷与循环、伏笔、黄金开篇和详纲,
      // 具体结构由各阶段 user 指令指定,这里不锁死。
      outline: "遵循 user 指令中指定的 JSON 结构(骨架或卷详纲)",
      character: "user 指令里注入的「智能体卡」契约（字段、tier、type、权重、完整性口径以该契约为准）",
    } as const;
    if (language === "en") {
      return [
        "You are Skoob's long-form fiction foundation architect. This request covers one independently reviewable Foundation stage.",
        "Follow all confirmed upstream content exactly. Do not rewrite or silently replace upstream decisions.",
        "Write every string value in English.",
        STAGE_TAIL_MARKER,
        `Current stage: ${stage}`,
        `Return one JSON object only, without code fences or explanation. Required fields: ${contracts[stage]}. Include additional fields requested by the stage instructions. Replace every example placeholder with actual story content.`,
      ].join("\n");
    }
    return [
      "你是 Skoob 长篇小说基础架构师。当前请求只负责一个可独立审核的 Foundation 阶段。",
      "严格遵守已确认上游内容，不重写或暗中替换上游决定。",
      "所有字符串值使用简体中文。",
      STAGE_TAIL_MARKER,
      `当前阶段：${stage}`,
      `只返回一个 JSON 对象，不要代码围栏或解释。必须包含字段：${contracts[stage]}；同时包含本阶段指令要求的其他字段。示例中的占位符必须替换为实际故事内容。`,
    ].join("\n");
  }

  private async complete<Output>(
    stage: string,
    request: CreationFoundationRequest,
    systemPrompt: string,
    userPrompt: string,
    language: "zh" | "en",
    schema: z.ZodType<Output, z.ZodTypeDef, unknown>,
    labelOverride?: string,
    recoverTransport = false,
  ): Promise<FoundationGeneration<Output>> {
    const completeUserPrompt = request.reviewFeedback?.trim()
      ? `${userPrompt}\n\n${language === "en" ? "Author revision feedback" : "作者修改意见"}:\n${request.reviewFeedback.trim()}\n\n${language === "en"
        ? "Apply the feedback and return the COMPLETE stage output with every required field, not just a patch or a description of changes."
        : "请落实修改意见，并返回包含全部必填字段的完整本步产出，不要只返回修改片段或修改说明。"}`
      : userPrompt;
    const label = labelOverride ?? ({worldview:"构建世界观",title_synopsis:"打磨书名与简介",outline:"规划卷与循环索引",character:"完善角色档案"} as Record<string,string>)[stage] ?? stage;
    const dependencyKey = chapterDigest([request.input.creationGenerationRevision, stage, systemPrompt, completeUserPrompt]);
    const draft = await this.context.readGenerationDraft?.(stage, dependencyKey);
    // 分批结构化生成可独立重试：预览先清空，不把前次半截JSON拼到新响应。
    // 当前批次自行管理重试，关闭provider层重复重试，已保存批次不受影响。
    let activeCallId: string | undefined;
    let continuationPrefix = "";
    const call = async (...args: Parameters<typeof chatCompletion>): Promise<LLMResponse> => {
      for (let attempt = 0; ; attempt++) {
        request.signal.throwIfAborted();
        activeCallId = randomUUID();
        await this.context.onStageText?.({ phase: "start", stage, label, structured: true, callId: activeCallId, dependencyKey });
        if (continuationPrefix) await this.context.onStageText?.({ phase: "delta", stage, text: continuationPrefix, structured: true, callId: activeCallId, dependencyKey });
        let response: LLMResponse;
        const callId = activeCallId;
        try {
          response = await withLlmCallScope({ node: `creation.${stage}`, stage: `creation.${stage}` }, () => chatCompletion(args[0], args[1], args[2], {
            ...args[3],
            onStreamProgress: creationThinkingProgress(this.context, callId),
          }));
        }
        catch (error) {
          // 空正文(思考吃光输出 / JSON 模式偶发空 content)没有向用户吐过任何文字,
          // 不论本阶段是否开启传输恢复都重试,而不是让整步直接失败。
          const empty = error instanceof EmptyLLMResponseError;
          const retries = empty && !recoverTransport ? FOUNDATION_EMPTY_RETRY_COUNT : FOUNDATION_TRANSIENT_RETRY_COUNT;
          if (!(recoverTransport || empty) || request.signal.aborted || attempt >= retries || !isRetryableLLMError(error)) throw error;
          const delayMs = 1000 * 2 ** (attempt + 1);
          await this.context.onStageText?.({ phase: "start", stage, label: `${label} · ${empty ? "模型返回空内容" : "请求暂时失败"}，${delayMs / 1000}秒后重试 ${attempt + 1}/${retries}`, structured: true, callId: activeCallId, dependencyKey });
          await abortableDelay(delayMs, request.signal);
          continue;
        }
        // 每次返回单独留存，修正响应不能覆盖首次失败；只写书内私有文件，不记录凭据。
        if (typeof request.input.bookId === "string" && request.input.bookId) {
          await getBookPersistence().putFile(request.input.bookId, `.runtime/creation-responses/${Date.now()}-${randomUUID()}.json`, JSON.stringify({
            stage, requestId: request.requestId, model: args[1], messages: args[2], maxTokens: args[3]?.maxTokens, response,
          }));
        }
        return response;
      }
    };
    // 结构化解析与截断续传共用 llm/structured-output。
    let mergedUsage: ReturnType<typeof usageFromResponse> | undefined;
    const result = await completeStructured({
      stage,
      model: this.context.model,
      systemPrompt: `${systemPrompt}\n${language === "en"
        ? "Format repair only preserves existing content and corrects structure, field names or determinable types. Do not add profiles, relations, chapters or length."
        : "格式修复仅整理已有内容、字段名与可确定类型；保留所有已返回正文，不补写档案、关系、章节或篇幅。"}`,
      userPrompt: [completeUserPrompt, typeof request.input.executionGuidance === "string"
        ? `执行助手的纠错建议（仅修复当前缺项，保留作者要求及成功产物）：\n${request.input.executionGuidance}` : ""].filter(Boolean).join("\n\n"),
      parse: (content) => parseStageOutput(stage, content, schema),
      signal: request.signal,
      resumeContent: draft?.structured ? draft.text : undefined,
      onProgress: (message) => this.context.onStageText?.({ phase: "start", stage, label: message, structured: true, callId: activeCallId, dependencyKey }),
      call: async (messages, options) => {
        continuationPrefix = options.responseFormat ? "" : [...messages].reverse().find(message => message.role === "assistant")?.content ?? "";
        const response = await call(
          this.context.client,
          this.context.model,
          messages as never,
          {
            temperature: 0.8,
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
            onTextDelta: text => this.context.onStageText?.({ phase: "delta", stage, text, structured: true, callId: activeCallId, dependencyKey }),
            signal: request.signal,
            requestId: request.requestId,
            retry: recoverTransport ? false : request.retryProviderRequest ?? false,
            responseFormat: options.responseFormat,
          },
        );
        mergedUsage = mergedUsage
          ? mergeWorkflowUsage(mergedUsage, usageFromResponse(response))
          : usageFromResponse(response);
        return { content: response.content, finishReason: response.finishReason, usage: response.usage as { completionTokens?: number; reasoningTokens?: number } | undefined };
      },
    });
    await this.context.onStageText?.({phase:"complete",stage,label,structured:true,text: result.content,callId:activeCallId,dependencyKey});
    return { output: result.output as Output, usage: mergedUsage ?? { tokens: 0, costUsd: 0 } };
  }
}

/** 只剥完整输出的外层围栏，JSON 字符串中的代码片段保持原样。 */
function stripJsonFences(raw: string): string {
  const text = stripThinkBeforeJson(raw).trim();
  return unwrapWholeOutputFence(text) ?? text;
}

function parseStageOutput<Output>(stage: string, raw: string, schema: z.ZodType<Output, z.ZodTypeDef, unknown>): Output {
  const unFenced = stripJsonFences(raw);
  // 尝试整段解析;失败再逐级提取(LLM 可能回显 skill 文本带 {} 干扰 indexOf)。
  const parsed: unknown = tryParseJson(unFenced);
  // 只接受完整根对象。外层截断时不能从任意内层 { 回捞一个子对象。
  // 带说明的输出由一次完整格式修正处理，不把片段冒充有效产物。
  if (parsed === undefined) {
    throw new Error(`Creation Foundation ${stage} output is not valid JSON: ${unFenced.slice(0, 500)}`);
  }
  // 容错:LLM 偶尔把产出包在 {stage: {...}} 里(如 {"worldview": {...}}),
  // 剥掉外层包装再校验,避免 schema 因 unrecognized_keys 失败。
  const unwrapped = (() => {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (Object.keys(record).length === 1 && typeof record[stage] === "object" && record[stage] !== null && !Array.isArray(record[stage])) {
        return record[stage];
      }
    }
    return parsed;
  })();
  const result = schema.safeParse(unwrapped);
  if (!result.success) {
    const issues = result.error.issues;
    const summary = issues.slice(0, 5).map(issue => `${issue.path.join(".") || stage}: ${issue.message}`).join("；");
    throw new Error(`Creation Foundation ${stage} output failed schema validation: 共 ${issues.length} 项。${summary}${issues.length > 5 ? "；其余同类问题请一并检查。" : ""}`, { cause: result.error });
  }
  return result.data;
}

/**
 * 扫描根 JSON 对象的收尾位置。
 *
 * 返回收尾 `}` 的下标;`"unterminated"` = 扫到结尾都没收尾(被截断);
 * `"malformed"` = 不以 `{` 开头或括号配对错误(写坏了,不是截断)。
 * 字符串内的 `}`/`]`/转义引号不参与配对。
 */
function scanRootObjectEnd(source: string): number | "unterminated" | "malformed" {
  if (!source.startsWith("{")) return "malformed";
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") {
      if (stack.pop() !== (char === "}" ? "{" : "[")) return "malformed";
      if (stack.length === 0) return i;
    }
  }
  return "unterminated";
}

/** 产出自身的截断判据:根对象一直没有收尾。用于网关不上报 usage/finish_reason 时。 */
function isTruncatedJson(raw: string): boolean {
  return scanRootObjectEnd(stripJsonFences(raw)) === "unterminated";
}

function tryParseJson(text: string): unknown {
  // 以根对象开头时走统一解析（裸换行、尾逗号、全角引号等窄修复）；仍只接受完整根对象。
  if (text.trim().startsWith("{")) {
    const unified = tryParseModelJson(text);
    if (unified !== undefined && typeof unified === "object" && unified !== null && !Array.isArray(unified)) return unified;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // 部分模型在完整对象后多写 ]}。只接受完整根对象后的多余闭合符，
    // 不补缺失字段/括号、不截断字符串，解析后仍执行完整业务 schema 校验。
    const source = text.trim();
    const end = scanRootObjectEnd(source);
    if (typeof end !== "number") return undefined;
    if (!/^[\s\]}]+$/.test(source.slice(end + 1))) return undefined;
    try { return JSON.parse(source.slice(0, end + 1)) as unknown; }
    catch { return undefined; }
  }
}

function usageFromResponse(response: LLMResponse) {
  return workflowUsageFromLLMUsage(response.usage);
}

/**
 * 基础阶段 system 的分隔标记：标记之前是四个阶段通用的部分，之后是本阶段专属
 * （阶段名 + 输出契约）。组装消息时专属部分挪到用户消息末尾，system 与紧随其后的
 * 公共上下文（common.text）在世界观/书名/大纲/角色之间保持字节一致，可命中前缀缓存。
 */
const STAGE_TAIL_MARKER = "\u0000STAGE\u0000";

export function stageMessages(systemPrompt: string, userPrompt: string): Array<{ role: "system" | "user"; content: string }> {
  const at = systemPrompt.indexOf(STAGE_TAIL_MARKER);
  if (at === -1) return [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }];
  const head = systemPrompt.slice(0, at).replace(/\n$/, "");
  const tail = systemPrompt.slice(at + STAGE_TAIL_MARKER.length).replace(/^\n/, "");
  return [{ role: "system", content: head }, { role: "user", content: `${userPrompt}\n\n${tail}` }];
}

/**
 * 角色档案用的大纲视图：总纲的 volumeMap 是 storyOverview + bigCycles 的文字渲染
 * （见 summary-outline.ts），二者同时发送等于同一份内容发两遍；bigCycles 另含章节范围，
 * 信息更全，因此只去掉 volumeMap 与内部构建键 buildKey。没有 bigCycles 的旧大纲原样发送。
 */
export function characterOutlineView(outline: unknown): unknown {
  if (!outline || typeof outline !== "object" || Array.isArray(outline)) return outline;
  const record = outline as Record<string, unknown>;
  if (!Array.isArray(record.bigCycles) || record.bigCycles.length === 0) return outline;
  const { volumeMap: _volumeMap, buildKey: _buildKey, ...rest } = record;
  return rest;
}

/** 书上保存的母本参考方案（plan_novel_reference 的结果，见 tianwang/novel-reference）。 */
export const REFERENCE_PLAN_PATH = "story/reference-plan.json";

async function readReferencePlanBlock(bookId: string, language: "zh" | "en"): Promise<string> {
  if (!bookId) return "";
  try {
    const { getBookPersistence } = await import("../state/book-persistence.js");
    const raw = await getBookPersistence().readFile(bookId, REFERENCE_PLAN_PATH);
    if (!raw?.trim()) return "";
    const body = JSON.stringify(JSON.parse(raw), null, 1);
    const heading = language === "en"
      ? "### Confirmed source reference plan (branch point, entrant, transformations, cutoff, hybrid weights) — follow it"
      : "### 已确认的母本参考方案（分支点 / 入场者 / 魔改映射 / 截止点 / 混改权重）——按它执行";
    return `${heading}\n${body.length > 4000 ? `${body.slice(0, 3999)}…` : body}`;
  } catch {
    return "";
  }
}
