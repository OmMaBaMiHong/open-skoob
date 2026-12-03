import { parseModelJson } from "../utils/model-json.js";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { creationThinkingProgress, type AgentContext } from "../agents/base.js";
import { chatCompletion } from "../llm/provider.js";
import { withLlmCallScope } from "../llm/call-log.js";
import { completeStructured } from "../llm/structured-output.js";
import { workflowUsageFromLLMUsage } from "../llm/usage-cost.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { retrieveMemorySelection } from "../utils/memory-retrieval.js";
import { getChapterOutlineDirectorySpec, getStepSkillProtocol, renderSkill } from "./skill-assembly.js";
import { promptContextFromInput } from "./prompt-library.js";
import { createOutlineCheckpoints } from "./outline-checkpoints.js";
import { chapterDigest } from "./chapter-checkpoints.js";
import { getSimulationHooks } from "./simulation-hooks-registry.js";
import { SimulationDisabledError } from "./simulation-hooks.js";
import { digestSimulation, parseTranscript } from "./simulation-digest.js";
import { readBookRealmLadders } from "../realm/store.js";
import { renderRealmLadders } from "../realm/ladder.js";
import { sourceReferenceBase, sourceReferenceOrSkip } from "./source-reference.js";
import { BookTemplateRelationSchema } from "../tianwang/template.js";
import { readFoundationRoles } from "./foundation-adapter.js";
import { renderAgentCardContract } from "../agents/prompt-skills.js";

/** 推演参考超过这个字数就提炼（与统一出口直出阈值同量级，留余量给已是精华的文本）。 */
const LEGACY_SIMULATION_DIGEST_CHARS = 20_000;
import type { CyclePlanOutput, CyclePlanPort } from "./cycle-plan-adapter.js";

type Request = Parameters<CyclePlanPort["generateCyclePlan"]>[0];
const text = z.string().trim().min(1);
const volumeSchema = z.object({ id: text, title: text, goal: text, chapterRange: text }).passthrough();
const span = (range: string) => range.match(/\d+/g)?.map(Number) ?? [];

const directoryChapter = z.object({
  chapter_num: z.coerce.number().int(), title: text, summary: text,
  core_event: z.string().trim().default(""), ending_hook: z.string().trim().default(""),
  breakthrough: z.string().trim().default(""),
  // 章纲要素由「章节章纲 Skill」定义：skill 列出的其余要素（目标情绪/主角
  // 选择/新信息等）原样保留进 active_chapter 供正文消费，不在代码里穷举。
}).passthrough();
function chapterEntry(chapter: z.input<typeof directoryChapter> & { chapter_num: number; title: string; summary: string }, nextTitle?: string): CyclePlanOutput["chapters"][number] {
  return { role_in_cycle: "", target_emotion: "", purpose: "", state_delta: "", core_event: "", ending_hook: "",
    next_chapter_bridge: nextTitle ? `下一章《${nextTitle}》` : "", ...chapter, id: `chapter-${chapter.chapter_num}` };
}
const directorySchema = () => z.object({
  chapters: z.array(directoryChapter),
  agents: z.array(z.object({ name: text, roleInCycle: z.string().optional(), isNew: z.boolean().optional() }).passthrough()).default([]),
  roles: z.array(z.unknown()).optional(),
  entities: z.array(z.object({ name: text, type: z.string().optional(), description: z.string().optional() })).optional(),
  relations: z.array(BookTemplateRelationSchema).optional(),
}).refine(value => new Set(value.chapters.map(ch => ch.chapter_num)).size === value.chapters.length,
  "目录章号不能重复。");

/** 保留档案全文；只移除全文中已有同名标签和相同值的重复字段，不裁剪设定。 */
function archiveContext(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const labels: Record<string, string[]> = {
    persona: ["人设（三层标签）", "定义与特征"], appearance: ["外貌", "外貌与形态"], bio: ["简介"],
    goal: ["目标", "目标与用途"], conflict: ["冲突线", "限制与冲突"], abilities: ["能力与资源"],
    relationships: ["关系"], growth: ["成长弧线", "成长与演变"],
  };
  return Object.fromEntries(Object.entries(value).map(([key, items]) => [key,
    (key === "roles" || key === "agents") && Array.isArray(items) ? items.map(item => {
      if (!item || typeof item !== "object" || typeof item.content !== "string") return item;
      return Object.fromEntries(Object.entries(item).filter(([field, text]) =>
        typeof text !== "string" || !labels[field]?.some(label => (item.content.includes(`- ${label}：${text}\n`) || item.content.endsWith(`- ${label}：${text}`))),
      ));
    }) : items,
  ]));
}

/** 角色档案总量不超过这个字数时不分层：小名册全文给规划师，分层只为大名册止损。 */
const PLANNING_ARCHIVE_FULL_CHARS = 15_000;

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 从档案全文取某个标签行的值（archiveContext 会去掉与全文重复的独立字段）。 */
function archiveLine(content: unknown, labels: ReadonlyArray<string>): string {
  const lines = typeof content === "string" ? content.split("\n") : [];
  for (const label of labels) {
    const line = lines.find(item => item.trim().startsWith(`- ${label}：`));
    if (line) return line.trim().slice(label.length + 3);
  }
  return "";
}

/**
 * 卷规划用的角色档案（2026-09-24）：本卷相关的条目保留完整档案（去掉外貌行——规划用不上），
 * 其余条目压成一行卡片。以前 30 个条目全量档案占卷规划输入近一半（《诡异收藏家》约 2.8 万字），
 * 而本卷大纲只提到其中十几个。
 * 相关 = 名字出现在本卷大纲（含下一卷入口）里，或主角/反派，或剧情权重 ≥ 90。
 * 完整档案仍在角色步骤与正文步骤使用，这里只影响卷规划的输入。
 */
export function planningArchives(character: Readonly<Record<string, unknown>>, volumeText: string): Readonly<Record<string, unknown>> {
  const archives = archiveContext(character);
  const roles = Array.isArray(archives.roles) ? archives.roles as ReadonlyArray<Record<string, unknown>> : [];
  if (roles.length === 0 || JSON.stringify(roles).length <= PLANNING_ARCHIVE_FULL_CHARS) return archives;
  const relevant = (role: Record<string, unknown>) => {
    const name = typeof role.name === "string" ? role.name.trim() : "";
    const type = String(role.type ?? "");
    return (name && volumeText.includes(name)) || type === "protagonist" || type === "antagonist" || Number(role.plot_weight ?? 0) >= 90;
  };
  const withoutAppearance = (role: Record<string, unknown>) => typeof role.content === "string"
    ? { ...role, content: role.content.replace(/^- 外貌(?:与形态)?：.*(?:\n|$)/gmu, "") }
    : role;
  const full = roles.filter(relevant).map(withoutAppearance);
  const cards = roles.filter(role => !relevant(role)).map(role => ({
    name: role.name, type: role.type, tier: role.tier,
    概要: clip(role.persona ?? role.bio ?? archiveLine(role.content, ["定义与特征", "人设（三层标签）", "简介"]), 60),
    目标: clip(role.goal ?? archiveLine(role.content, ["目标与用途", "目标"]), 50),
    关系: clip(role.relationships ?? archiveLine(role.content, ["关系"]), 60),
  }));
  return { ...archives, roles: full, otherRoles: { 说明: "本卷大纲未直接涉及，只给一行卡片；需要时可引入，完整档案以角色步骤为准。", roles: cards } };
}

/** 世界观：档案齐全时去掉世界观里的人物清单（与角色档案重复）。 */
function planningWorldview(worldview: Readonly<Record<string, unknown>>, character: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const hasArchives = Array.isArray(character.roles) && character.roles.length > 0;
  if (!hasArchives || !("roles" in worldview)) return archiveContext(worldview);
  const { roles: _duplicate, ...rest } = worldview;
  return archiveContext(rest);
}

/** 卷规划的共享上下文（每个小循环调用都复用，稳定在前以命中前缀缓存）。 */
export function buildVolumePlanBase(input: {
  readonly request: Pick<Request, "worldview" | "titleSynopsis" | "outline" | "character" | "reviewFeedback" | "tianyanContext">;
  readonly volume: Readonly<Record<string, unknown>>;
  readonly frozen: { readonly state: string; readonly recent: string; readonly source?: string };
  readonly simulation: string;
}): string {
  const { request, volume, frozen, simulation } = input;
  const worldview = planningWorldview(request.worldview, request.character);
  const archives = planningArchives(request.character, JSON.stringify(volume));
  return `已确认世界观：${JSON.stringify(worldview)}\n书名简介：${JSON.stringify(request.titleSynopsis)}\n全书方向：${String(request.outline.storyOverview ?? "")}\n当前大循环（只展开这一卷）：${JSON.stringify(volume)}\n已有档案：${JSON.stringify(archives)}\n实际已发生状态：${frozen.state}\n近期正文摘要：${frozen.recent}\n推演参考：${simulation || request.tianyanContext}${frozen.source ? `\n${frozen.source}` : ""}\n作者反馈：${request.reviewFeedback ?? ""}`;
}

type VolumePlan = NonNullable<CyclePlanOutput["volumePlan"]>;
type Volume = z.infer<typeof volumeSchema>;

const chapterCount = (plan: VolumePlan) => plan.cycles.reduce((n, cycle) => n + cycle.chapters.length, 0);

function volumeSourceKey(request: Request, volumeId: string): string {
  return createHash("sha256").update(JSON.stringify({ version: 1, outline: request.outline, worldview: request.worldview, title: request.titleSynopsis, volumeId })).digest("hex");
}

/**
 * 章节目录：
 * - 按作品选择展开当前小循环或全书，按卷和小循环分批调模型；
 *   已生成部分写进章节索引，正文后面逐章再补；
 * - 每章目录：标题、因果摘要、核心事件、章尾钩子；当前章场景仍在正文步骤生成；
 * - 之后每个小循环的 chapter_plan 步骤直接复用已生成的目录，不再调模型；
 * - 卷前推演只为当前卷跑一次（仿真是成本大头），后面各卷按总纲 + 前面的目录规划；
 * - 作者对目录的修改意见只重做当前这一批，其余批次保留；
 * - 已有局部目录只补其余批次，保留已有批次。
 */
export async function generateVolumeCyclePlan(context: AgentContext, request: Request) {
  const fullCatalog = request.catalogMode === "full";
  const simulate = request.input.strategy === "simulate";
  const volumes = z.array(volumeSchema).min(1).parse(request.outline.bigCycles);
  const current = volumes.find(v => { const [start, end] = span(v.chapterRange); return request.activeChapterNum >= start && request.activeChapterNum <= end; });
  if (!current) throw new Error(`总纲没有第${request.activeChapterNum}章所属的卷，请核对卷篇幅预算。`);
  const feedback = request.reviewFeedback?.trim() ?? "";
  const generation = typeof request.input.creationGenerationRevision === "string" ? request.input.creationGenerationRevision : undefined;

  // 已有目录：每卷取展开最全的一份（新版在 catalog 里，旧版只有当前卷的 volumePlan）。已确认的修订也是权威目录。
  const priorByVolume = new Map<string, VolumePlan>();
  const sourceKeys = new Map(volumes.map(volume => [volume.id, volumeSourceKey(request, volume.id)]));
  const complete = (volume: Volume) => {
    const plan = priorByVolume.get(volume.id);
    const [start, end] = span(volume.chapterRange);
    return Boolean(plan && chapterCount(plan) === end - start + 1);
  };
  for await (const plan of request.previousPlans ?? []) {
    for (const volumePlan of [...(plan.catalog ?? []), ...(plan.volumePlan ? [plan.volumePlan] : [])]) {
      if (!sourceKeys.has(volumePlan.volumeId) || volumePlan.sourceKey !== sourceKeys.get(volumePlan.volumeId)) continue;
      const have = priorByVolume.get(volumePlan.volumeId);
      if (!have || chapterCount(volumePlan) > chapterCount(have)) priorByVolume.set(volumePlan.volumeId, volumePlan);
    }
    // Equal-size plans already retain the first confirmed candidate. Once every chapter in every
    // volume is accounted for in order, another saved catalog cannot add a missing chapter.
    if (volumes.every(volume => {
      if (!complete(volume)) return false;
      let [next] = span(volume.chapterRange);
      return priorByVolume.get(volume.id)!.cycles.every(cycle => cycle.chapters.every(chapter => chapter.chapter_num === next++));
    })) break;
  }
  const coveringOf = (plan: VolumePlan | undefined) => plan?.cycles.find(c => {
    const [start, end] = span(c.chapter_range);
    return request.activeChapterNum >= start && request.activeChapterNum <= end;
  });
  const rework = Boolean(generation && priorByVolume.get(current.id)?.generationRevision !== generation);
  if (!request.cycleToComplete && !feedback && !rework && (!fullCatalog || volumes.every(complete))) {
    const plan = priorByVolume.get(current.id)!;
    const covering = coveringOf(plan);
    if (covering) {
      // A saved catalog can repair missing index entries together. Newly generated batches still publish immediately.
      if (request.onChapterPlan) {
        const chapters = Array.from(priorByVolume.values()).flatMap(volume => volume.cycles.flatMap(cycle => cycle.chapters));
        await request.onChapterPlan({ chapters });
      }
      return { output: { ...covering, ...(plan.pendingChapters?.length ? { pendingEffects: true } : {}), volumePlan: plan, catalog: volumes.flatMap(v => { const prior = priorByVolume.get(v.id); return prior ? [prior] : []; }) }, usage: { tokens: 0, costUsd: 0 } };
    }
  }

  // 章纲要素标准来自「章节章纲 Skill」（用户可订阅覆盖，缺节回落内置）——
  // 每章要哪些要素、写到什么标准不再写死在本文件。
  const outlineSpec = await getChapterOutlineDirectorySpec();
  const persistence = getBookPersistence();
  const bookId = String(request.input.bookId);
  const generationKey = request.cycleToComplete
    ? chapterDigest([request.cycleToComplete.plan.cycle, request.cycleToComplete.plan.chapters, request.cycleToComplete.plan.active_chapter])
    : generation;
  const catalogKey = createHash("sha256").update(JSON.stringify([volumes.map(v => sourceKeys.get(v.id)), request.activeChapterNum, feedback, ...(generationKey ? [generationKey] : [])])).digest("hex");
  const checkpoints = await createOutlineCheckpoints({ bookId, buildKey: `book-catalog-v1-${catalogKey}`, signal: request.signal, model: context.model,
    metadata: async () => {
      const [skill, rawState, rawRecent] = await Promise.all([
        getStepSkillProtocol("chapter_plan", undefined, promptContextFromInput(request.input)).then(renderSkill),
        persistence.readFile(bookId, "story/current_state.md").then(v => v ?? ""),
        persistence.readFile(bookId, "story/chapter_summaries.md").then(v => (v ?? "").slice(-6000)),
      ]);
      // Enrich volume/cycle planning with unified memory retrieval (open hooks, volume arcs & derived memories).
      let recent = rawRecent;
      try {
        const bookDir = join(context.projectRoot, "books", bookId);
        const selection = await retrieveMemorySelection({
          bookDir,
          chapterNumber: request.activeChapterNum,
          goal: `${current.title} ${current.goal}`.trim(),
          outlineNode: current.id,
        });
        const sections: string[] = [];
        if (selection.summaries.length > 0) {
          sections.push("### 相关前文摘要\n" + selection.summaries.slice(-12).map(s =>
            `- 第${s.chapter}章《${s.title}》：${s.events}${s.stateChanges ? `｜变化：${s.stateChanges}` : ""}`).join("\n"));
        } else if (rawRecent.trim()) {
          sections.push(rawRecent);
        }
        const historicalVolumes = selection.volumeSummaries.filter(item => item.scope === "historical");
        if (historicalVolumes.length > 0) {
          sections.push("### 既往卷主线摘要\n" + historicalVolumes.slice(-3).map(v => `- ${v.heading}：${v.content.slice(0, 400)}`).join("\n"));
        }
        if (selection.hooks.length > 0) {
          sections.push("### 待回收伏笔\n" + selection.hooks.slice(0, 12).map(h =>
            `- [${h.hookId}](${h.status}/${h.type}) 预期回收：${h.expectedPayoff}；说明：${h.notes}`).join("\n"));
        }
        if (selection.derived && selection.derived.length > 0) {
          sections.push("### 书内推演定论与角色沉淀\n" + selection.derived.slice(0, 6).map(d =>
            `- [${d.logicalKey}] ${d.brief.replace(/\s+/gu, " ").slice(0, 260)}`).join("\n"));
        }
        if (sections.length > 0) recent = sections.join("\n\n").slice(0, 8000);
      } catch {
        // Fallback to raw recent summaries when memory DB/store is unavailable.
      }
      return { skill, state: rawState, recent };
    },
  });
  const frozen = checkpoints.metadata;
  // 境界天梯：目录按它排每卷的境界区间与突破节点章（没有天梯的题材为空）。

  // 卷前推演：只为当前卷、且当前卷确实要（重新）生成目录时才跑；已有的复用。
  const currentPrior = priorByVolume.get(current.id);
  const runSimulation = async () => currentPrior?.simulation !== undefined ? currentPrior.simulation : (await checkpoints.stage("simulation", { volume: current }, value => z.string().parse(value), async () => {
    const hook = getSimulationHooks(bookId)?.preVolumeSimulation;
    if (!hook) throw new Error(`当前卷规划缺少 preVolumeSimulation：${bookId}`);
    try {
      return { output: await hook({ bookId, simDir: String(request.input.tianyanSimDir ?? ""), genre: String(request.input.genreId ?? ""), skeletonText: JSON.stringify(current), signal: request.signal }), usage: { tokens: 0, costUsd: 0 } };
    } catch (error) {
      if (error instanceof SimulationDisabledError) return { output: "", usage: { tokens: 0, costUsd: 0 } };
      throw error;
    }
  })).output;
  // 旧版卷前仿真检查点存的是全量对话流（线上一卷 14.6 万字，撑爆规划师上下文）。
  // 超过阈值且尚未提炼的，经统一出口提炼成推演精华，并单独落检查点——重试不必重跑仿真。
  const digestLegacySimulation = async (text: string): Promise<string> => {
    if (text.length <= LEGACY_SIMULATION_DIGEST_CHARS || text.includes("推演精华")) return text;
    const utterances = parseTranscript(text);
    if (utterances.length === 0) return text;
    return (await checkpoints.stage("simulation-digest", { text: createHash("sha256").update(text).digest("hex") }, value => z.string().parse(value), async () => {
      let usage = { tokens: 0, costUsd: 0 } as ReturnType<typeof workflowUsageFromLLMUsage>;
      const digest = await digestSimulation(utterances, {
        stage: "chapter_plan",
        title: "卷纲前推演(推演精华)",
        signal: request.signal,
        llm: {
          chatJson: async (messages, options) => {
            const response = await chatCompletion(context.client, context.model, messages, {
              responseFormat: { type: "json_object" }, temperature: options?.temperature ?? 0.2,
              signal: options?.signal ?? request.signal, retry: request.retryProviderRequest ?? false,
            });
            usage = mergeWorkflowUsage(usage, workflowUsageFromLLMUsage(response.usage));
            return parseModelJson<Record<string, unknown>>(response.content);
          },
        },
      });
      return { output: digest.markdown, usage };
    })).output;
  };
  let simulationMemo: Promise<string> | undefined;
  const currentSimulation = () => (simulationMemo ??= runSimulation().then(digestLegacySimulation));

  let failedUsage = { tokens: 0, costUsd: 0 } as ReturnType<typeof workflowUsageFromLLMUsage>;
  const run = async <T>(key: string, label: string, base: string, dependency: unknown, schema: z.ZodType<T, z.ZodTypeDef, unknown>, instruction: string,
    recoveredDraft?: Awaited<ReturnType<NonNullable<AgentContext["readGenerationDraft"]>>>) => {
    const dependencyKey = chapterDigest([generationKey, key, dependency, base, instruction]);
    const result = await checkpoints.stage(key, dependency, value => schema.parse(value), async () => {
      const draft = recoveredDraft ?? await context.readGenerationDraft?.(`volume-plan-${key}`, dependencyKey);
      let usage = { tokens: 0, costUsd: 0 } as ReturnType<typeof workflowUsageFromLLMUsage>;
      try {
        const result = await completeStructured({
          stage: `volume-plan-${key}`, model: context.model,
          systemPrompt: `你负责一卷的小循环及章节目录摘要。下列模板仅作剧情规划参考，其中提前生成正文、active_chapter场景的要求不适用。\n${frozen.skill}\n格式修复仅整理已有内容、字段名与可确定类型，不补写档案、关系、缺失章节或篇幅。本请求只按user指定结构返回JSON。具体章纲与场景留给正文步骤；不要输出正文。字符串语言：${request.input.language === "en" ? "English" : "简体中文"}。`,
          userPrompt: `${base}\n${instruction}${typeof request.input.executionGuidance === "string" ? `\n执行助手的纠错建议（仅修复当前缺项，保留作者要求及成功产物）：${request.input.executionGuidance}` : ""}`,
          parse: value => schema.parse(parseModelJson(value)), signal: request.signal,
          resumeContent: draft?.structured ? draft.text : undefined,
          call: async (messages, options) => {
            await context.onStageText?.({ phase: "start", stage: `volume-plan-${key}`, label, structured: true, dependencyKey });
            const prefix = options.responseFormat ? "" : [...messages].reverse().find(message => message.role === "assistant")?.content;
            if (prefix) await context.onStageText?.({ phase: "delta", stage: `volume-plan-${key}`, text: prefix, structured: true, dependencyKey });
            const response = await withLlmCallScope({ node: "creation.volume_cycle_plan", stage: `volume-plan-${key}` }, () => chatCompletion(context.client, context.model, messages, {
              responseFormat: options.responseFormat, temperature: usage.tokens ? 0.3 : 0.6,
              signal: request.signal, requestId: `${request.requestId ?? bookId}:${key}`, retry: request.retryProviderRequest ?? false,
              onStreamProgress: creationThinkingProgress(context, randomUUID()),
              onTextDelta: value => context.onStageText?.({ phase: "delta", stage: `volume-plan-${key}`, text: value, structured: true, dependencyKey }),
            }));
            usage = mergeWorkflowUsage(usage, workflowUsageFromLLMUsage(response.usage));
            return { content: response.content, finishReason: response.finishReason };
          },
        });
        return { output: result.output as T, usage };
      } catch (error) {
        failedUsage = mergeWorkflowUsage(failedUsage, usage);
        throw error;
      }
    });
    await context.onStageText?.({ phase: "complete", stage: `volume-plan-${key}`, label: `${label} · 已保存`, text: JSON.stringify(result.output), structured: true, dependencyKey });
    return result.output;
  };

  // Complete the same approved cycle. Each successful batch has its own checkpoint,
  // so partial provider output can survive a pause or retry without buying it again.
  if (request.cycleToComplete) {
    const { plan: saved, missingChapter } = request.cycleToComplete;
    const [start, end] = span(saved.chapter_range);
    if (!start || !end || missingChapter < start || missingChapter > end) {
      throw new Error(`第${missingChapter}章超出当前规划范围「${saved.chapter_range}」。`);
    }
    const { catalog, volumePlan, ...cycle } = saved;
    const chapters = new Map(cycle.chapters.map(ch => [ch.chapter_num, ch]));
    if (cycle.active_chapter?.summary && !chapters.has(cycle.active_chapter.chapter_num)) {
      chapters.set(cycle.active_chapter.chapter_num, chapterEntry({ ...cycle.active_chapter, summary: cycle.active_chapter.summary }));
    }
    const range = Array.from({ length: end - start + 1 }, (_, index) => start + index);
    const base = buildVolumePlanBase({ request, volume: current, frozen, simulation: volumePlan?.simulation ?? "" })
      + (cycle.active_chapter ? `\n已确认的详细章纲：${JSON.stringify(cycle.active_chapter)}` : "");
    let missing = range.filter(number => !chapters.has(number));
    while (missing.length) {
      const requested = new Set(missing);
      const existing = [...chapters.values()].sort((a, b) => a.chapter_num - b.chapter_num);
      const batch = await run(`${cycle.cycle.id}:missing:${missing.join("-")}`, `${cycle.cycle.title} · 补齐本循环章纲`,
        base, { cycle: cycle.cycle, active: cycle.active_chapter, existing, missing }, z.object({ chapters: z.array(directoryChapter) })
          .refine(value => value.chapters.some(row => requested.has(row.chapter_num)), `请返回待补章号 ${missing.join("、")} 对应的章纲。`),
        `小循环规划：${JSON.stringify(cycle.cycle)}。已有章纲：${JSON.stringify(existing)}。只生成第 ${missing.join("、")} 章的章纲，承接已有情节。返回 {chapters:[...]}。\n${outlineSpec}`);
      const added: CyclePlanOutput["chapters"][number][] = [];
      for (const row of batch.chapters) {
        if (!requested.delete(row.chapter_num)) continue;
        const chapter = chapterEntry(row);
        chapters.set(row.chapter_num, chapter);
        added.push(chapter);
      }
      await request.onChapterPlan?.({ chapters: added });
      missing = missing.filter(number => !chapters.has(number));
    }
    const { pendingChapters: previouslyMissing, pendingEffects, ...original } = cycle;
    const otherPending = cycle.unassignedChapters?.length || cycle.pendingEntities?.length ||
      cycle.agentSync?.ok === false || cycle.graphSync?.ok === false;
    const completed = { ...original, chapters: [...chapters.values()].sort((a, b) => a.chapter_num - b.chapter_num),
      ...(pendingEffects && (otherPending || !previouslyMissing?.length) ? { pendingEffects: true } : {}) };
    function updateVolume(volume: VolumePlan): VolumePlan {
      if (!volume.cycles.some(candidate => candidate.cycle.id === cycle.cycle.id)) return volume;
      const { pendingChapters: pending, ...fields } = volume;
      const remaining = pending?.filter(number => !chapters.has(number));
      return { ...fields, cycles: volume.cycles.map(candidate => candidate.cycle.id === cycle.cycle.id ? completed : candidate),
        ...(remaining?.length ? { pendingChapters: remaining } : {}) };
    }
    const updatedVolume = volumePlan ? updateVolume(volumePlan) : undefined;
    return { output: { ...completed, ...(updatedVolume ? { volumePlan: updatedVolume } : {}),
      ...(updatedVolume?.pendingChapters?.length ? { pendingEffects: true } : {}),
      ...(catalog ? { catalog: catalog.map(updateVolume) } : {}) }, usage: checkpoints.totalUsage() };
  }

  const realmLadder = renderRealmLadders(await readBookRealmLadders(bookId), 1500);

  /** 前面各卷压成轮次级概要（标题 + 目标 + 末章钩子），给后面的卷承接，不把几百章全文塞进去。 */
  const condensed = (plans: readonly VolumePlan[]) => plans.flatMap(plan => plan.cycles.map(cycle => {
    const last = cycle.chapters[cycle.chapters.length - 1];
    return `${cycle.chapter_range}「${cycle.cycle.title}」${cycle.cycle.cycle_goal}${last?.ending_hook ? `（末章钩子：${last.ending_hook}）` : ""}`;
  }));

  const planVolume = async (volume: Volume, prior: VolumePlan | undefined, earlierVolumes: readonly VolumePlan[]): Promise<VolumePlan> => {
    const [start, end] = span(volume.chapterRange);
    const isCurrent = volume.id === current.id;
    // 母本素材：按母本 Skill 的链接现查（同进度的循环 + 与本卷目标相关的章节卡）。
    // 不冻进检查点——一次没取到，重试时还能再取；取不到也照常规划，只提示原因。
    const source = await sourceReferenceOrSkip({
      ...sourceReferenceBase(request.input),
      stage: "volume", query: `${String(volume.title)}：${String(volume.goal)}`, chapterStart: start, chapterEnd: end, signal: request.signal,
    }, (message) => context.onExecutionProgress?.({ stage: "source", status: "error", message }));
    const simulation = isCurrent && simulate ? await currentSimulation() : "";
    const base = [buildVolumePlanBase({ request, volume, frozen: { ...frozen, source }, simulation }), realmLadder].filter(Boolean).join("\n");
    const structureSchema = z.object({ smallCycles: z.array(z.object({ title: text, goal: text, chapterCount: z.coerce.number().int().positive() })).min(1) });
    // 旧版卷计划（v1）没存 structure，但已含整卷所有轮次：从中还原，避免重定结构把已写批次的章号边界挪动。
    const priorStructure = prior?.structure ?? (prior && chapterCount(prior) === end - start + 1
      ? prior.cycles.map(cycle => ({ title: cycle.cycle.title, goal: cycle.cycle.cycle_goal, chapterCount: cycle.chapters.length }))
      : undefined);
    const recoveredStructure = priorStructure ? undefined : await checkpoints.readCompleted(`${volume.id}:structure`, { volume, frozen }, value => structureSchema.parse(value));
    let structure = priorStructure ? { smallCycles: [...priorStructure] } : recoveredStructure?.output;
    let initialDirectory: z.infer<ReturnType<typeof directorySchema>> | undefined;
    if (!structure && isCurrent) {
      const combinedSchema = z.intersection(structureSchema, directorySchema());
      const key = `${volume.id}:initial`;
      const dependency = { volume, frozen };
      const instruction = `承接本卷${start}–${end}章的总纲概念，给出本卷小循环结构smallCycles:[{title,goal,chapterCount}]，章数合计${end - start + 1}。同一次响应仅展开第${request.activeChapterNum}章所属小循环的chapters，从该循环起点连续编排，不生成其他循环或全书目录；chapters 各项按下方章纲要素标准逐项写。已有档案复用，新增档案roles、entities:[{name,type,description}]和relations:[{from,to,type,evidence,chapters}]随本次JSON返回；没有关系显式给[]。\n${renderAgentCardContract(request.input.language === "en" ? "en" : "zh")}\n\n## 章纲要素标准\n${outlineSpec}`;
      let initial = (await checkpoints.readCompleted(key, dependency, value => combinedSchema.parse(value)))?.output;
      if (!initial) {
        const draft = await context.readGenerationDraft?.(`volume-plan-${key}`, chapterDigest([generationKey, key, dependency, base, instruction]));
        if (draft?.structured && draft.text?.trim()) {
          initial = await run(key, `${volume.title} · 当前循环目录`, base, dependency, combinedSchema, instruction, draft);
        }
      }
      if (initial) {
        structure = { smallCycles: initial.smallCycles };
        initialDirectory = initial;
      }
    }
    if (!structure) structure = await run(`${volume.id}:structure`, `${volume.title} · 小循环规划`, base, { volume, frozen }, structureSchema,
        `承接总纲已有的小循环概念及基础设定，拆分本卷${start}–${end}章。只返回{smallCycles:[{title:轮名,goal:本轮事件概要,chapterCount:本轮章数}]}。一轮预期15章左右，仅作参考；实际章数可多可少，没有小循环章数上限，卷尾余量可缩短，目标合计${end - start + 1}章。这里只确定轮次与章节数量，目录摘要下一批再逐轮生成。${realmLadder ? "有境界天梯时，在每轮 goal 里写清主角本轮从哪一级到哪一级（可以不升级，但不能倒退或跳级）。" : ""}`
        + (earlierVolumes.length ? `前面各卷已规划：${JSON.stringify(condensed(earlierVolumes))}。` : ""));
    const cycles: CyclePlanOutput[] = [];
    const smallCycles = structure.smallCycles.map(cycle => ({ ...cycle }));
    let next = start;
    for (let i = 0; next <= end; i++) {
      if (!fullCatalog && next > request.activeChapterNum) {
        cycles.push(...(prior?.cycles.filter(cycle => span(cycle.chapter_range)[0]! >= next) ?? []));
        break;
      }
      if (i === smallCycles.length) {
        // Continue past a short saved structure only when the requested catalog needs its tail.
        const remaining = await run(`${volume.id}:structure:${next}`, `${volume.title} · 补充循环`, base,
          { volume, frozen, priorStructure: smallCycles, start: next }, structureSchema,
          `本卷结构已规划第${start}–${next - 1}章，保留已有循环及章节边界。只补第${next}–${end}章的缺失结构，共${end - next + 1}章。承接实际已发生状态、近期正文和既有循环，并完成本卷目标。通常每个小循环15章左右，仅作参考。返回{smallCycles:[{title,goal,chapterCount}]}。已有循环：${JSON.stringify(smallCycles)}。`);
        smallCycles.push(...remaining.smallCycles.map(cycle => ({ ...cycle })));
      }
      const c = smallCycles[i]!;
      const id = `${volume.id}-S${i + 1}`;
      const cycleStart = next;
      const cycleEnd = Math.min(next + c.chapterCount - 1, end);
      c.chapterCount = cycleEnd - cycleStart + 1;
      next = cycleEnd + 1;
      const range = `${cycleStart}-${cycleEnd}`;
      const redo = isCurrent && (feedback || rework) && request.activeChapterNum >= cycleStart && request.activeChapterNum <= cycleEnd;
      const kept = prior?.cycles.find(cycle => cycle.chapter_range === range);
      if (kept && !redo) { cycles.push(kept); await request.onChapterPlan?.(kept); continue; }
      if (!fullCatalog && request.activeChapterNum > cycleEnd) continue;

      // 章尾钩子是提示词里的要求、不是硬门槛：个别章没给也不拦整批（正文步骤细化章纲时还会补钩子）。
      const earlier = cycles.map(cycle => ({ 轮次: cycle.cycle.title, 章节: cycle.chapters.map(ch => `${ch.chapter_num}《${ch.title}》${ch.summary}`) }));
      const dependency = { structure, index: i, earlier: cycles.map(cycle => cycle.chapters), feedback: redo ? feedback : "" };
      const instruction =
        `本批只展开小循环${id}「${c.title}」：${c.goal}，第${cycleStart}–${cycleEnd}章。`
        + (earlierVolumes.length ? `前面各卷概要：${JSON.stringify(condensed(earlierVolumes))}。` : "")
        + (earlier.length ? `本卷前面已规划的批次（承接它们，不要重复）：${JSON.stringify(earlier)}。` : "")
        + `返回{chapters:[按下方章纲要素标准逐项写，chapter_num/title/summary/core_event/ending_hook 为必填底座，标准中的其余要素一并给出],agents:[{name:相关设定名,roleInCycle:本轮作用,isNew:是否新增}]}。`
        + (realmLadder ? `有境界天梯时：本章若有角色突破境界，在 breakthrough 写「角色→境界」，否则留空；突破按天梯与题材节奏安排，不要每章突破，不能跳级。` : "")
        + `已有完整档案直接复用；新增具名实体在同一个JSON的roles中给出有依据的档案，entities登记名称/类型/基础描述，relations:[{from,to,type,evidence,chapters}]登记有依据的关系，没有关系显式返回[]。不另调模型补卡。\n${renderAgentCardContract(request.input.language === "en" ? "en" : "zh")}\n`
        + `保留已定第${cycleStart}–${cycleEnd}章的小循环范围，不因本次少章或多章改动其他循环的边界；缺项保留待补，不自动追加内容。章与章因果连贯；章纲只写规划，不写场景或正文。\n\n## 章纲要素标准\n${outlineSpec}`;
      type Directory = z.infer<ReturnType<typeof directorySchema>>;
      const directory: Directory = { chapters: [], agents: [] };
      const accept = async (batch: Directory) => {
        directory.chapters.push(...batch.chapters);
        directory.chapters.sort((a, b) => a.chapter_num - b.chapter_num);
        directory.agents.push(...batch.agents.filter(a => !directory.agents.some(kept => kept.name === a.name)));
        await request.onChapterPlan?.(batch);
      };
      const isInitialCycle = request.activeChapterNum >= cycleStart && request.activeChapterNum <= cycleEnd;
      const first = (isInitialCycle ? initialDirectory : undefined)
        ?? await run(id, `${volume.title} · ${c.title}目录摘要`, base, dependency, directorySchema(), instruction);
      // The agreed structure owns the range. A short or wrong-cycle response
      // cannot move its boundary; keep paid out-of-range entries visibly aside.
      const unassignedChapters = first.chapters.filter(chapter => chapter.chapter_num < cycleStart || chapter.chapter_num > cycleEnd);
      await accept({ ...first, chapters: first.chapters.filter(chapter => chapter.chapter_num >= cycleStart && chapter.chapter_num <= cycleEnd) });
      const pendingChapters = Array.from({ length: c.chapterCount }, (_, index) => cycleStart + index)
        .filter(number => !directory.chapters.some(chapter => chapter.chapter_num === number));
      const knownRoles = readFoundationRoles(request.character.roles);
      const roles = [...knownRoles, ...readFoundationRoles(first.roles).filter(role => !knownRoles.some(card => card.name === role.name))];
      const pendingEntities = (first.entities ?? first.agents).filter(entity => !roles.some(role => role.name === entity.name));
      const chapters = directory.chapters.map((ch, j) => chapterEntry(ch, directory.chapters[j + 1]?.title));
      const activeNumber = request.activeChapterNum >= cycleStart && request.activeChapterNum <= cycleEnd ? request.activeChapterNum : cycleStart;
      const activeChapter = chapters.find(chapter => chapter.chapter_num === activeNumber);
      cycles.push({
        cycle: { id, index: i + 1, title: c.title, target_word_count: c.chapterCount * Number(request.input.chapterWordCount), chapter_range: `${cycleStart}-${cycleEnd}`, cycle_goal: c.goal, core_conflict: "", start_state: "", end_state: "", escalations: "", midpoint_reversal: "", climax: "", settlement: "", next_hook: chapters[chapters.length - 1]?.ending_hook ?? "", big_cycle: { id: volume.id, title: volume.title, stage_goal: volume.goal, position: i + 1, remaining_goal: "" }, ...(volume.volume ? { volume: volume.volume as CyclePlanOutput["cycle"]["volume"] } : {}) },
        chapter_range: `${cycleStart}-${cycleEnd}`, chapters, agents: directory.agents,
        ...(roles.length ? { roles } : {}), ...(first.entities !== undefined ? { entities: first.entities } : {}),
        ...(first.relations !== undefined ? { relations: first.relations } : {}),
        ...(pendingEntities.length ? { pendingEntities } : {}), ...(pendingChapters.length ? { pendingChapters } : {}),
        ...(unassignedChapters.length ? { unassignedChapters } : {}),
        ...(pendingChapters.length || unassignedChapters.length ? { pendingEffects: true } : {}),
        ...(activeChapter ? { active_chapter: { chapter_num: activeNumber, title: activeChapter.title, summary: activeChapter.summary, pov: "", opening_hook: "", five_part_arc: "", scenes: [], protagonist_reaction: "", bystander_feedback: "", reversal: "", payoff: "", gain_review: "", foreshadow: [], ending_hook: activeChapter.ending_hook } as CyclePlanOutput["active_chapter"] } : {}),
      });
    }
    const plannedThrough = start + smallCycles.reduce((count, cycle) => count + cycle.chapterCount, 0) - 1;
    const pendingChapters = [...new Set([
      ...cycles.flatMap(cycle => cycle.pendingChapters ?? []),
      ...(fullCatalog ? Array.from({ length: Math.max(0, end - plannedThrough) }, (_, index) => plannedThrough + index + 1) : []),
    ])].sort((a, b) => a - b);
    return {
      sourceKey: sourceKeys.get(volume.id)!, volumeId: volume.id, cycles, structure: smallCycles,
      ...(pendingChapters.length ? { pendingChapters } : {}),
      ...(generation ? { generationRevision: generation } : {}),
      ...(isCurrent && simulate ? { simulation } : prior?.simulation !== undefined ? { simulation: prior.simulation } : {}),
    };
  };

  // 两种范围共用分批与检查点，当前循环模式也保留已确认的其他卷目录。
  const catalog: VolumePlan[] = [];
  for (const volume of volumes) {
    const prior = priorByVolume.get(volume.id);
    if (!fullCatalog && volume.id !== current.id) {
      if (prior) catalog.push(prior);
      continue;
    }
    const keep = complete(volume) && !(volume.id === current.id && (feedback || rework));
    catalog.push(keep ? prior! : await planVolume(volume, prior, catalog));
  }
  const volumePlan = catalog.find(plan => plan.volumeId === current.id)!;
  const covering = coveringOf(volumePlan);
  if (!covering) throw new Error(`第${request.activeChapterNum}章不在本卷目录里。`);
  return { output: { ...covering, ...(volumePlan.pendingChapters?.length ? { pendingEffects: true } : {}), volumePlan, catalog }, usage: mergeWorkflowUsage(checkpoints.totalUsage(), failedUsage) };
}
