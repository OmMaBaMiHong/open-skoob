import { z } from "zod";
import { PlayModeSchema, type PlayMode } from "./session.js";
import { StoryNodeSchema } from "../interactive-film/graph-schema.js";
import {
  SHORT_FICTION_EN_MAX_WORDS_PER_CHAPTER,
  SHORT_FICTION_EN_MIN_WORDS_PER_CHAPTER,
  SHORT_FICTION_MAX_CHARS_PER_CHAPTER,
  SHORT_FICTION_MIN_CHARS_PER_CHAPTER,
} from "../agents/short-fiction.js";

export const ActionSourceSchema = z.enum(["free-text", "button", "slash", "quick-action"]);
export type ActionSource = z.infer<typeof ActionSourceSchema>;

export const SkillIdSchema = z.string()
  .trim()
  .min(1)
  .regex(/^[a-z][a-z0-9-]*$/i, "Skill id must use letters, numbers, and hyphens.");

export const RequestedIntentSchema = z.enum([
  "create_book",
  "write_next",
  "write_cycle",
  "short_run",
  "play_start",
  "play_step",
  "generate_cover",
  "edit_artifact",
  "interactive_film_create",
  "translation_create",
  "draft_structure",
  "connect_choice",
  "remove_node",
  "loop_review",
  "loop_advance",
]);
export type RequestedIntent = z.infer<typeof RequestedIntentSchema>;

export const CreateBookActionPayloadSchema = z.object({
  title: z.string().min(1).optional(),
  genre: z.string().min(1).optional(),
  platform: z.enum(["tomato", "qidian", "feilu", "other"]).optional(),
  language: z.enum(["zh", "en"]).optional(),
  targetChapters: z.number().int().min(1).optional(),
  chapterWordCount: z.number().int().min(1).optional(),
  /** 天王模板/二创模式 skill id(如 novel-source-xxx / sequel-policy)。 */
  templateIds: z.array(z.string().min(1)).optional(),
  referenceBookIds: z.array(z.string().min(1)).optional(),
  /** 继承范围三档：full 全盘继承 / style-only 只借写法 / none 不借。缺省按模式推导（source-style-guide）。 */
  inheritScope: z.enum(["full", "style-only", "none"]).optional(),
  /** 创建策略(LLM 按输入丰富度自主选):fast=快速直出 / simulate=七步仿真编排。 */
  strategy: z.enum(["fast", "simulate"]).optional(),
  /** 3 个候选书名(确认卡直接是意图卡——用户三选一即确认建书)。 */
  titleCandidates: z.array(z.string().min(1)).optional(),
  /** 简介初稿(确认卡展示——世界观尚未生成,先给方向性简介)。 */
  synopsis: z.string().optional(),
}).strict().superRefine((book, ctx) => {
  const ids = book.templateIds ?? [];
  if (ids.includes("fresh-policy") && ids.some(id => id.startsWith("novel-source-") || id.startsWith("cloud:"))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["templateIds"], message: "已选择母本，不能使用原创弱参考；请选择同人、续作、魔改或融合。" });
  }
});

// charsPerChapter 的单位随语言变化：zh 是每章汉字数（900-1200），en 是每章英文单词数（600-800）。
// 这两个区间与 short-fiction-runner 的执行层校验共用同一组常量，保证确认卡和执行层不再各说各话。
export function shortRunCharsPerChapterRange(language: "zh" | "en"): {
  readonly min: number;
  readonly max: number;
} {
  return language === "en"
    ? { min: SHORT_FICTION_EN_MIN_WORDS_PER_CHAPTER, max: SHORT_FICTION_EN_MAX_WORDS_PER_CHAPTER }
    : { min: SHORT_FICTION_MIN_CHARS_PER_CHAPTER, max: SHORT_FICTION_MAX_CHARS_PER_CHAPTER };
}

export function shortRunCharsPerChapterError(value: number, language: "zh" | "en"): string {
  const { min, max } = shortRunCharsPerChapterRange(language);
  return language === "en"
    ? `charsPerChapter=${value} 超出英文短篇的合法范围（每章 ${min}-${max} 个英文单词）。`
      + `charsPerChapter=${value} is outside the valid range for English shorts (${min}-${max} words per chapter).`
    : `charsPerChapter=${value} 超出中文短篇的合法范围（每章 ${min}-${max} 个汉字）。`
      + `charsPerChapter=${value} is outside the valid range for Chinese shorts (${min}-${max} characters per chapter).`;
}

// language 与 charsPerChapter 同时存在时按语言分段校验，让非法组合（如 en+1100）
// 在确认卡阶段就被拒绝，而不是任务开跑后才在 runner 里抛错；language 缺省时维持
// 600-1200 并集（此时最终语言由会话默认决定，envelope 层无法预知）。
export const ShortRunActionPayloadSchema = z.object({
  direction: z.string().min(1).optional(),
  reference: z.string().min(1).optional(),
  storyId: z.string().min(1).optional(),
  language: z.enum(["zh", "en"]).optional(),
  chapters: z.number().int().min(12).max(18).optional(),
  charsPerChapter: z.number().int().min(600).max(1200).optional(),
  cover: z.boolean().optional(),
}).strict().superRefine((payload, ctx) => {
  if (payload.language === undefined || payload.charsPerChapter === undefined) return;
  const { min, max } = shortRunCharsPerChapterRange(payload.language);
  if (payload.charsPerChapter >= min && payload.charsPerChapter <= max) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["charsPerChapter"],
    message: shortRunCharsPerChapterError(payload.charsPerChapter, payload.language),
  });
});

export const PlayStartActionPayloadSchema = z.object({
  title: z.string().min(1).optional(),
  premise: z.string().min(1).optional(),
  worldContract: z.string().min(1).optional(),
  visualContract: z.string().min(1).optional(),
  mode: PlayModeSchema.optional(),
  initialScene: z.string().min(1).optional(),
  suggestedActions: z.array(z.string().min(1)).min(1).max(4).optional(),
}).strict();

export const GenerateCoverActionPayloadSchema = z.object({
  title: z.string().min(1).optional(),
  intro: z.string().min(1).optional(),
  sellingPoints: z.string().min(1).optional(),
  coverPrompt: z.string().min(1).optional(),
  outputDir: z.string().min(1).optional(),
}).strict();

export const InteractiveFilmCreateActionPayloadSchema = z.object({
  title: z.string().min(1).optional(),
  sourceKind: z.string().min(1).optional(),
  sourceText: z.string().min(1).optional(),
  sourcePath: z.string().min(1).optional(),
  requirements: z.string().min(1).optional(),
  targetAudience: z.string().min(1).optional(),
  episodeCount: z.number().int().min(1).optional(),
  episodeDuration: z.string().min(1).optional(),
  budget: z.string().min(1).optional(),
  referenceMode: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  outDir: z.string().min(1).optional(),
}).strict();

export const TranslationCreateActionPayloadSchema = z.object({
  filePath: z.string().min(1).optional(),
  sourceLanguage: z.string().min(1).optional(),
  targetLanguage: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  segmentMaxChars: z.number().int().min(1).optional(),
}).strict();

export const ActionPayloadSchema = z.object({
  // Workbench choices guide a proposal before the author confirms an action.
  intentDraftMode: z.enum(["sequel", "remold", "mixed", "fresh", "fanfic"]).optional(),
  intentInheritScope: z.enum(["full", "style-only", "none"]).optional(),
  intentOption: z.string().optional(),
  createBook: CreateBookActionPayloadSchema.optional(),
  shortRun: ShortRunActionPayloadSchema.optional(),
  playStart: PlayStartActionPayloadSchema.optional(),
  generateCover: GenerateCoverActionPayloadSchema.optional(),
  interactiveFilmCreate: InteractiveFilmCreateActionPayloadSchema.optional(),
  translationCreate: TranslationCreateActionPayloadSchema.optional(),
  writeCycle: z.object({
    /** 本轮章数(1-15;缺省 10 对齐循环卷)。 */
    chapters: z.number().int().min(1).max(15).optional(),
  }).optional(),
  draftStructure: z.object({
    projectId: z.string().min(1).optional(),
    instruction: z.string().default(""),
  }).optional(),
  connectChoice: z.object({
    projectId: z.string().min(1).optional(),
    node: StoryNodeSchema,
  }).optional(),
  loop: z.object({
    loopId: z.string().min(1).optional(),
    stepId: z.string().min(1).optional(),
    decision: z.enum(["confirm", "reject", "retry"]).optional(),
    feedback: z.string().optional(),
    autoReview: z.boolean().optional(),
  }).optional(),
  removeNode: z.object({
    projectId: z.string().min(1).optional(),
    nodeId: z.string().min(1),
  }).optional(),
}).strict();

export type ActionPayload = z.infer<typeof ActionPayloadSchema>;

export function normalizeSkillIdList(value: unknown): string[] {
  if (value === undefined || value === null || value === "") return [];
  const values = Array.isArray(value) ? value : [value];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    const parsed = SkillIdSchema.parse(item).toLowerCase();
    if (seen.has(parsed)) continue;
    seen.add(parsed);
    out.push(parsed);
  }
  return out;
}

export function normalizeActionSource(value: unknown): ActionSource {
  if (value === undefined || value === null || value === "") return "free-text";
  return ActionSourceSchema.parse(value);
}

export function normalizeRequestedIntent(value: unknown): RequestedIntent | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return RequestedIntentSchema.parse(value);
}

export function normalizeActionPayload(value: unknown): ActionPayload | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  let payload = value;
  for (;;) {
    const parsed = ActionPayloadSchema.safeParse(payload);
    if (parsed.success) return parsed.data;
    // 前端可能先于服务端附带新的界面字段，剥离未知键，已知字段仍按契约校验。
    const unknownKeys = parsed.error.issues
      .filter(issue => issue.code === "unrecognized_keys" && issue.path.length === 0)
      .flatMap(issue => (issue as { keys?: string[] }).keys ?? []);
    if (!unknownKeys.length) throw parsed.error;
    const rest = { ...(payload as Record<string, unknown>) };
    for (const key of unknownKeys) delete rest[key];
    payload = rest;
  }
}

export function normalizePlayMode(value: unknown): PlayMode | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return PlayModeSchema.parse(value);
}

const INCOMPLETE_PLAY_SCENE_SUFFIX =
  /(?:叫|是|为|在|向|把|将|和|与|或|但|却|因为|如果|当|等|、|，|：|；|——|“|‘|《|（|\()$/u;

export function isUsablePlayInitialScene(value: string | undefined): boolean {
  const text = value?.trim();
  if (!text) return false;
  if (text.length < 12) return false;
  if (INCOMPLETE_PLAY_SCENE_SUFFIX.test(text)) return false;
  return true;
}

export function isWriteNextInstruction(
  instruction: string,
  options: { readonly allowSlashWrite?: boolean } = {},
): boolean {
  const trimmed = instruction.trim();
  const pattern = options.allowSlashWrite
    ? /^(\/write|continue|继续|继续写|写下一章|write next|下一章|再来一章)$/i
    : /^(continue|继续|继续写|写下一章|write next|下一章|再来一章)$/i;
  return pattern.test(trimmed);
}

export function isExplicitWriteChapterCommand(instruction: string): boolean {
  const trimmed = instruction.trim();
  if (!trimmed) return false;

  const zhWriteChapter =
    /^(?:请|帮我|麻烦|现在|直接|开始|继续|接着|再)?\s*(?:写|续写|创作|生成)(?:出|一下)?\s*(?:第?\s*[一二三四五六七八九十百千万\d]+\s*章|下一章|一章|正文|章节)(?:\s|[，。,.！!？?；;：:]|$)/.test(trimmed);
  if (zhWriteChapter) return true;

  return /^(?:please\s+)?(?:write|continue|draft|generate)\s+(?:the\s+)?(?:next\s+)?chapter(?:\s+\d+|\s+one)?\b/i.test(trimmed);
}
