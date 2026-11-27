import { z } from "zod";
import { createOutlineCheckpoints } from "./outline-checkpoints.js";
import { outlineGenerationKey } from "./outline-generation-key.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { readFoundationRoles } from "./foundation-adapter.js";
import { BookTemplateRelationSchema } from "../tianwang/template.js";
import { renderAgentCardContract } from "../agents/prompt-skills.js";
import type { CreationFoundationRequest, FoundationGeneration, OutlineFoundationOutput, WorldviewFoundationOutput, TitleSynopsisFoundationOutput, CharacterFoundationOutput, FoundationRole } from "./foundation-adapter.js";

const text = z.string().trim().min(1);
const entitySchema = z.object({ name: text, type: text.optional(), description: text });
const summarySchema = z.object({
  storyOverview: text,
  bigCycles: z.array(z.object({
    title: text, goal: text, nextEntry: z.string().optional(), chapterRange: z.string().optional(),
    volume: z.object({ name: text, region: z.string().optional(), factions: z.string().optional(), constraints: z.string().optional() }).optional(),
    smallCycles: z.array(z.object({ title: text.optional(), goal: text, setting: z.string().optional() })).optional(),
  })).min(1),
  pendingHooks: z.union([z.string(), z.array(text)]).default([]),
  entities: z.array(entitySchema).default([]),
  roles: z.array(z.unknown()).optional(),
  relations: z.array(BookTemplateRelationSchema).optional(),
});

export interface SummaryOutlineOptions {
  request: CreationFoundationRequest;
  model: string;
  commonText?: string;
  skillMarkdown?: string;
  characterSkillMarkdown?: string;
  loadContext?: () => Promise<{ commonText: string; skillMarkdown: string; characterSkillMarkdown: string }>;
  worldview: WorldviewFoundationOutput;
  titleSynopsis: TitleSynopsisFoundationOutput;
  generate: <T>(key: string, label: string, prompt: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>) => Promise<FoundationGeneration<T>>;
  characters: (entity: z.infer<typeof entitySchema>, outline: OutlineFoundationOutput, frozenSkill: string, frozenContext: string) => Promise<FoundationGeneration<CharacterFoundationOutput>>;
  onProgress?: (done: number, total: number) => void;
  onStageText?: (event: { phase: "start" | "complete"; stage: string; label: string; text?: string; structured?: boolean }) => unknown;
}

/** 总纲只规划故事方向；章节安排由后续当前卷规划生成。旧v3详纲保存点不混入。 */
export async function runSummaryOutline(options: SummaryOutlineOptions) {
  const { request, worldview, titleSynopsis } = options;
  const bookId = String(request.input.bookId);
  const buildKey = `summary-v1-${outlineGenerationKey({ ...request, worldview, titleSynopsis })}`;
  const checkpoints = await createOutlineCheckpoints({
    bookId, buildKey, signal: request.signal, model: options.model,
    metadata: async () => ({
      ...(options.loadContext ? await options.loadContext() : { commonText: options.commonText ?? "", skillMarkdown: options.skillMarkdown ?? "", characterSkillMarkdown: options.characterSkillMarkdown ?? "" }),
      outlineSimulationContext: String(request.input.outlineSimulationContext ?? ""),
    }),
  });
  const frozen = checkpoints.metadata;
  const previousProgress = await getBookPersistence().readFile(bookId, ".runtime/outline-build.json");
  let previousBuild: unknown;
  try { previousBuild = previousProgress ? JSON.parse(previousProgress).buildKey : undefined; } catch { /* The preview is not a generation receipt. */ }
  if (previousBuild !== buildKey) {
    await getBookPersistence().putFile(bookId, ".runtime/outline-build.json", JSON.stringify({ buildKey, done: 0, total: 0, phase: "planning", text: "" }));
  }
  const prompt = `${frozen.commonText}\n已确认世界观：${JSON.stringify(worldview)}\n已确认书名简介：${JSON.stringify(titleSynopsis)}\n大纲前推演参考：${frozen.outlineSimulationContext}
参考创作模板（采用适合总纲与分卷规划的故事构思建议）：\n${frozen.skillMarkdown}
当前只生成小说总纲：讲清故事概念、世界规则与剧情的关系、故事脉络、发展节奏和大致收束。列出哪些卷（大循环），说明每卷发生什么及如何承接下一卷。作者明确提出的总纲篇幅优先；未指定篇幅时，总纲默认${request.input.language === "en" ? "约20000 words" : "约2万字"}，充分展开全书与各卷的故事因果。这只是输入写作目标，不按返回字数验收或截断；卷数和循环章数按故事需要安排。
每卷可以附小循环概念与基础设定简述；不生成章节名称、逐章摘要、场景、黄金三章正文、结束状态或交接台账。${request.input.targetChapters}章是全书篇幅目标，chapterRange仅为可选的粗略预算。
只返回JSON：{storyOverview:全书故事说明,bigCycles:[{title:卷名,goal:本卷事件概要,nextEntry:可选的后续承接,chapterRange:可选的预计章数范围,volume:{name:舞台,region:可选地域},smallCycles:[{title:可选轮名,goal:几句话的概念,setting:基础设定}]}],pendingHooks:重要悬念字符串数组（可空）,entities:[{name:设定名称,type:人物或地点势力道具能力规则等类型,description:基础描述}]}。
entities登记本次总纲实际出现的所有具名设定，不按重要程度筛掉非人物。已有完整档案直接复用；本次新增的档案在同一个JSON的roles中输出，缺乏依据的字段留空，不另外调用模型逐个补档案。关系在同一个JSON的relations:[{from,to,type,evidence,chapters}]中输出，仅写本次有依据的实体关系，没有关系则显式返回[]。\n${renderAgentCardContract(request.input.language === "en" ? "en" : "zh")}\n文字使用${request.input.language === "en" ? "English" : "简体中文"}。`;
  await options.onStageText?.({ phase: "start", stage: "summary", label: "规划故事脉络与分卷框架", structured: true });
  const summary = (await checkpoints.stage("summary", { worldview, titleSynopsis, frozen }, value => summarySchema.parse(value),
    () => options.generate("summary", "规划故事脉络与分卷框架", prompt, summarySchema))).output;

  // 连贯卷预算沿用；没给章号时仅分配预计预算供后续定位，不伪造剧情或小循环。
  const target = Number(request.input.targetChapters);
  const ranges = summary.bigCycles.map(c => c.chapterRange?.match(/\d+/g)?.map(Number));
  const hasRanges = ranges.every((r, i) => r?.length === 2 && r[0] === (i ? ranges[i - 1]![1] + 1 : 1) && r[1] >= r[0]) && ranges.at(-1)?.[1] === target;
  const bigCycles = summary.bigCycles.map((cycle, i) => ({
    ...cycle, id: `B${i + 1}`,
    chapterRange: hasRanges ? `${ranges[i]![0]}-${ranges[i]![1]}` : `${Math.floor(i * target / summary.bigCycles.length) + 1}-${Math.floor((i + 1) * target / summary.bigCycles.length)}`,
    chapterRangeIsEstimate: true,
    smallCycles: cycle.smallCycles?.map((c, j) => ({ ...c, id: `B${i + 1}-S${j + 1}` })),
  }));
  const volumeMap = [summary.storyOverview, ...bigCycles.map(c => [
    `## ${c.title}`, c.goal, c.volume ? `舞台：${c.volume.name}${c.volume.region ? `，${c.volume.region}` : ""}` : "",
    ...(c.smallCycles ?? []).map(s => `- ${s.title ?? s.id}：${s.goal}${s.setting ? ` 基础设定：${s.setting}` : ""}`),
    c.nextEntry ? `后续承接：${c.nextEntry}` : "",
  ].filter(Boolean).join("\n"))].join("\n\n");
  const roster = new Map(summary.entities.map(e => [e.name, e]));
  const remember = (name: string | undefined, type: string, description?: string) => {
    if (name?.trim() && !roster.has(name.trim())) roster.set(name.trim(), { name: name.trim(), type, description: description?.trim() || `已确认世界观中的${type}` });
  };
  for (const [group, type] of [[worldview.factions, "势力"], [worldview.allies, "人物"], [worldview.locations, "地点"], [worldview.artifacts, "道具"]] as const) {
    for (const e of group ?? []) remember(e.name, type, e.description);
  }
  remember(worldview.protagonist, "主角");
  remember(worldview.antagonist, "反派");
  for (const c of bigCycles) if (c.volume) remember(c.volume.name, "地点", c.volume.region);
  for (const role of (worldview as { roles?: Array<{ name?: string; bio?: string }> }).roles ?? []) remember(role.name, "设定", role.bio);
  for (const entity of titleSynopsis.entities ?? []) remember(entity.name, entity.type ?? "设定", entity.description);
  const hooks = Array.isArray(summary.pendingHooks) ? summary.pendingHooks.join("\n") : summary.pendingHooks;
  const outline = { planningLevel: "summary" as const, storyOverview: summary.storyOverview, volumeMap, pendingHooks: hooks || (request.input.language === "en" ? "No unresolved hooks listed." : "当前未列出待回收伏笔。"), bigCycles, entities: [...roster.values()], buildKey };
  const roles: FoundationRole[] = [...readFoundationRoles(worldview.roles), ...readFoundationRoles(titleSynopsis.roles)
    .filter(card => !readFoundationRoles(worldview.roles).some(existing => existing.name === card.name))];
  const returnedRoles = readFoundationRoles(summary.roles);
  for (const card of returnedRoles) {
    const index = roles.findIndex(existing => existing.name === card.name);
    if (index < 0) roles.push(card);
  }
  // The former per-entity stages may contain paid archives. Read those exact
  // dependencies without generating missing stages or rewriting successful bytes.
  for (const entity of roster.values()) {
    if (roles.some(role => role.name === entity.name)) continue;
    const saved = await checkpoints.readCompleted(`character-${entity.name}`, { entity, outline }, value => {
      return z.object({ roles: z.array(z.object({ name: text, tier: z.enum(["major", "minor"]), content: text }).passthrough()) }).parse(value) as CharacterFoundationOutput;
    });
    for (const card of saved?.output.roles ?? []) if (!roles.some(existing => existing.name === card.name)) roles.push(card);
  }
  const pendingEntities = [...roster.values()].filter(entity => !roles.some(role => role.name === entity.name));
  const saveProgress = (phase: string) => getBookPersistence().putFile(bookId, ".runtime/outline-build.json", JSON.stringify({
    buildKey, done: bigCycles.length, total: bigCycles.length, phase, text: volumeMap,
    charactersDone: roster.size - pendingEntities.length, charactersTotal: roster.size, pendingEntities,
  }));
  options.onProgress?.(bigCycles.length, bigCycles.length);
  await options.onStageText?.({ phase: "complete", stage: "summary", label: pendingEntities.length ? "总纲已保存，缺少的档案保留待补" : "总纲与同次档案已保存", text: volumeMap, structured: false });
  request.signal.throwIfAborted();
  await saveProgress("ready");
  return { output: { ...outline, roles, ...(summary.relations !== undefined ? { relations: summary.relations } : {}), ...(pendingEntities.length ? { pendingEntities } : {}) }, usage: checkpoints.totalUsage() };
}
