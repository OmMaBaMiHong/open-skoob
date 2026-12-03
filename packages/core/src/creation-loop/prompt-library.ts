import { withSelectedChapterSkills } from "./chapter-skill-selection.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { getPlatformConfig, queryStrict, requirePool, getPool, getCachedAssets, getCachedContent } from "../db/index.js";
import { CREATION_TEMPLATE_LABELS, defaultCreationTemplate, type CreationTemplateId } from "./platform-templates.js";
import { loadDeconstructionSkill, type DeconstructionStep } from "../tianwang/deconstruction-skills.js";

export const PROMPT_STEPS = {
  writing: { ...CREATION_TEMPLATE_LABELS },
  deconstruction: { opening: "开卷定调", "opening-chapter": "开卷单章", "opening-merge": "开卷汇总", "chapter-card": "章节卡", emotion: "情绪曲线", cycle: "循环收口", volume: "卷纲收口", worldview: "世界观总纲", "realm-ladder": "境界天梯", alias: "别名归并", relations: "实体关系", "reverse-outline": "逆向大纲", foreshadow: "伏笔梳理", "golden-three": "黄金三章分析", "vocabulary-cleanup": "设定清洗", "weight-review": "权重修正" },
  style: { style: "写作风格" },
};

/*
 * 步骤默认模板的能力描述：逐条对照各 Skill md 的「职责/目标」段写实——
 * 这一步实际产出什么，就写什么；列表副标题直接展示给用户。
 * 旧库存量模板的描述若是历史上的两句占位文案，读取视图按此映射刷新（管理员改过的不动）。
 */
export const STEP_CAPABILITY: Readonly<Record<string, string>> = {
  // 写作链（对应 creation-loop/skills/*.md）
  worldview: "建立支撑长篇升级与冲突的世界规则：力量体系、核心矛盾与可扩展设定，是书名简介和全书大纲的事实底座。",
  title_synopsis: "书名与简介成对生成，同一个点击承诺：书名让读者点开，简介用爆点结构让读者读下去。",
  outline: "承接世界观与书名简介生成全书总纲：故事主轴、成长阶梯、各卷（大循环）内容与收束方向，后续章节的唯一结构依据。",
  character: "建立长期驱动冲突与选择的角色档案：目标、阻碍、代价与关系变化，让角色成为因果发动机而非静态标签。",
  chapter_plan: "把总纲的当前卷落成可执行循环：拆小循环、逐章目录与摘要、状态锚点，正文按它顺序消费。",
  chapter_write: "按已确认章纲与推演事实写正文：每句推进或立人、节奏拉开、章末下钩，产成可发布章节。",
  chapter_outline: "为当前循环批次逐章写章纲：章名、情节要素、场景节拍与钩子，写实到能直接指导正文取舍。",
  "synopsis-style": "书名简介共用的爆点写法：题材机制标签+异常开场+身份底牌落差，350-650 字推荐文案结构。",
  // 拆书链（对应 tianwang/skills/拆书-*.md）
  "deconstruction:opening": "只读前几章判定这本书是什么书：题材、基调、力量体系种子与开篇打法。",
  "deconstruction:opening-chapter": "逐章报告开篇定调线索：这一章给出的题材、节奏与钩子证据。",
  "deconstruction:opening-merge": "把各章的单章观察合并成全书正式开卷定调。",
  "deconstruction:chapter-card": "一章一卡批量拆解：摘要、事件、章末钩子、出场人物、情绪与爽点级别。",
  "deconstruction:emotion": "以全书统一基准给每章打情绪强度与爽点两个分，画出情绪曲线。",
  "deconstruction:cycle": "还原一个情节循环：目标、核心冲突、起止状态、高潮与结算。",
  "deconstruction:volume": "把同属一张大地图的若干循环还原成这一卷的完整故事弧。",
  "deconstruction:worldview": "从开篇定调、全部循环结构与角色档案提炼完整世界观总纲。",
  "deconstruction:realm-ladder": "从力量体系种子与全书结构提炼境界天梯：等级、突破条件与战力尺度。",
  "deconstruction:alias": "按出场证据判定疑似同指的名字是否同一实体，归并别名。",
  "deconstruction:relations": "从实体清单与逐章摘要提取人物关系与关键事件。",
  "deconstruction:reverse-outline": "逆向恢复故事引擎、主角契约、力量阶梯、主线与结局状态。",
  "deconstruction:foreshadow": "把逐章埋设/回收记录归并成完整伏笔线：埋在哪、抖开没有。",
  "deconstruction:golden-three": "如实记录前三章开篇是怎么写的：结构、钩子与可复用写法。",
  "deconstruction:vocabulary-cleanup": "把抽取过程的野词归并进受控设定表，统一全书说法。",
  "deconstruction:weight-review": "修正角色剧情权重：按影响力判定，不只数出场次数。",
};
/** 历史两句占位描述：读取时按 STEP_CAPABILITY 刷新（识别旧值，不碰管理员改过的）。 */
const LEGACY_STEP_DESCRIPTIONS = new Set(["沿用已有步骤规范，可复制后编辑为其他模板。", "依据原文证据分析，保留结构化输出契约。"]);
const Id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const Business = z.enum(["writing", "deconstruction"]);
export type PromptBusiness = z.infer<typeof Business>;
export const PromptTemplateSchema = z.object({
  id: Id, business: z.enum(["writing", "deconstruction", "style"]), step: Id,
  name: z.string().trim().min(1).max(100), description: z.string().max(500),
  content: z.string().min(1).max(100000).refine(value => Boolean(value.trim()), "提示词内容必填"), tags: z.array(z.string().trim().min(1).max(60)).max(30),
  enabled: z.boolean(), isDefault: z.boolean(),
  /** 后台改过内容（与代码最新版不同）。未改过的默认/策略模板读取时一律跟随代码，不存副本。 */
  customized: z.boolean().optional(),
}).strict();
export const PromptRouteSchema = z.object({
  id: Id, name: z.string().trim().min(1).max(100), business: Business, step: Id,
  genres: z.array(z.string().trim().min(1).max(100)).max(30), priority: z.number().int().min(0).max(10000),
  templateId: Id, styleId: Id.optional(), agentId: Id.optional(), enabled: z.boolean(),
}).strict();
export const PromptAgentSchema = z.object({
  id: Id, business: Business, step: Id, name: z.string().trim().min(1).max(100), description: z.string().max(500),
  systemPrompt: z.string().trim().min(1).max(12000), templateId: Id.optional(), styleId: Id.optional(), enabled: z.boolean(),
}).strict();
export type PromptTemplate = z.infer<typeof PromptTemplateSchema>;
export type PromptRoute = z.infer<typeof PromptRouteSchema>;
export type PromptAgent = z.infer<typeof PromptAgentSchema>;
export type PromptLibrary = { templates: PromptTemplate[]; routes: PromptRoute[]; agents: PromptAgent[] };
export type PromptRef = { kind: "prompt-template" | "prompt-template-once"; id: string };
export type PromptContext = { bookId?: string; genre?: string; refs?: ReadonlyArray<{ kind: string; id: string }> };
const scope = new AsyncLocalStorage<PromptContext>();
export function withPromptContext<T>(context: PromptContext, run: () => T): T { return scope.run(context, run); }
export const PROMPT_LIBRARY_KEY = "prompt.library.v1";
const slotOf = (template: Pick<PromptTemplate, "business" | "step">) => `${template.business}:${template.step}`;
const PROMPT_LIBRARY_CACHE_TTL_MS = 15_000;
let promptLibraryCache: { value: PromptLibrary | null; at: number } | null = null;
const codeDefaultCache = new Map<string, string | null>();
export function invalidatePromptLibraryCache(): void {
  promptLibraryCache = null;
}

export async function readPromptLibrary(): Promise<PromptLibrary | null> {
  if (!getPool()) return null;
  if (promptLibraryCache && Date.now() - promptLibraryCache.at < PROMPT_LIBRARY_CACHE_TTL_MS) {
    return promptLibraryCache.value;
  }
  const raw = await getPlatformConfig(PROMPT_LIBRARY_KEY);
  const value = raw ? withCodeDefaults(JSON.parse(raw) as PromptLibrary) : null;
  promptLibraryCache = { value, at: Date.now() };
  return value;
}

const STRATEGY_MARKER = "\n\n补充结构策略：";

/** 代码内置的步骤规范（写书步骤 / 拆书步骤）；没有代码版本的返回 null。 */
export function codeDefaultContent(business: string, step: string): string | null {
  const cacheKey = `${business}:${step}`;
  if (codeDefaultCache.has(cacheKey)) return codeDefaultCache.get(cacheKey)!;
  let content: string | null = null;
  try {
    if (business === "writing" && Object.hasOwn(PROMPT_STEPS.writing, step)) content = defaultCreationTemplate(step as CreationTemplateId);
    else if (business === "deconstruction" && Object.hasOwn(PROMPT_STEPS.deconstruction, step)) content = loadDeconstructionSkill(step as DeconstructionStep);
  } catch { /* 没有代码版本 */ }
  codeDefaultCache.set(cacheKey, content);
  return content;
}

/**
 * 模板在「跟随代码」时应有的内容；后台改过（customized）或不是代码派生的模板返回 null。
 * - 默认模板 `<业务>-<步骤>`：就是代码里的步骤规范；
 * - 策略变体 `<业务>-<步骤>-<后缀>`：代码规范 + 补充结构策略。
 * 以前库是首次使用时的一次性拷贝，之后代码的改进从未到线上（2026-09-24 线上 8 个步骤模板 7 个是旧版）。
 */
export function codeContentForTemplate(template: Pick<PromptTemplate, "id" | "business" | "step" | "content" | "customized">): string | null {
  if (template.customized) return null;
  const base = codeDefaultContent(template.business, template.step);
  if (base === null) return null;
  const prefix = `${template.business}-${template.step}`;
  if (template.id === prefix) return base;
  const at = template.content.indexOf(STRATEGY_MARKER);
  if (template.id.startsWith(`${prefix}-`) && at >= 0) return base + template.content.slice(at);
  return null;
}

/** 已下线的步骤（如并入黄金三章的「黄金一章」）：模板、路由、智能体一并剔除。 */
function pruneRetiredSteps(library: PromptLibrary): PromptLibrary {
  const live = (business: string, step: string) => business === "style" || Object.hasOwn((PROMPT_STEPS as Record<string, Record<string, string>>)[business] ?? {}, step);
  return {
    templates: library.templates.filter(t => live(t.business, t.step)),
    routes: library.routes.filter(r => live(r.business, r.step)),
    agents: library.agents.filter(a => live(a.business, a.step)),
  };
}

/**
 * 任何写入口（后台、天魔编辑器……）改过代码派生模板后都在这里定性：
 * 与代码最新版不同 → 记为后台已修改，此后以后台为准；改回与代码一致 → 恢复跟随代码。
 */
function markCustomized(library: PromptLibrary): void {
  for (const template of library.templates) {
    const code = codeContentForTemplate({ ...template, customized: false });
    if (code === null) continue;
    if (code === template.content) delete template.customized;
    else template.customized = true;
  }
}

/** 读取视图：剔除下线步骤，未改过的代码派生模板换成代码最新内容；
 * 默认模板的占位描述按 STEP_CAPABILITY 刷新为该步骤的真实能力说明。 */
export function withCodeDefaults(library: PromptLibrary): PromptLibrary {
  const pruned = pruneRetiredSteps(library);
  return { ...pruned, templates: pruned.templates.map(t => {
    const code = codeContentForTemplate(t);
    let next = code !== null && code !== t.content ? { ...t, content: code } : t;
    const capability = (t.business === "writing" || t.business === "deconstruction") && t.isDefault && LEGACY_STEP_DESCRIPTIONS.has(t.description)
      ? STEP_CAPABILITY[`${t.business}:${t.step}`] ?? STEP_CAPABILITY[t.step]
      : undefined;
    if (capability && next.description !== capability) next = { ...next, description: capability };
    return next;
  }) };
}

/** First access imports the previous configuration once; subsequent reads preserve admin edits. */
export async function ensurePromptLibrary(): Promise<PromptLibrary> {
  const existing = await readPromptLibrary();
  if (existing) {
    // 早退分支也要过读视图：占位描述要刷新成 STEP_CAPABILITY 的真实能力说明。
    return withCodeDefaults(existing);
  }
  const templates: PromptTemplate[] = [];
  for (const [step, name] of Object.entries(PROMPT_STEPS.writing)) {
    templates.push({ id: `writing-${step}`, business: "writing", step, name: `${name} · 默认`,
      description: STEP_CAPABILITY[step] ?? "沿用已有步骤规范，可复制后编辑为其他模板。",
      content: await getPlatformConfig(`creation.prompt.${step}`) || defaultCreationTemplate(step as CreationTemplateId), tags: [], enabled: true, isDefault: true });
  }
  for (const [step, name] of Object.entries(PROMPT_STEPS.deconstruction)) {
    templates.push({ id: `deconstruction-${step}`, business: "deconstruction", step, name: `${name} · 默认`,
      description: STEP_CAPABILITY[`deconstruction:${step}`] ?? "依据原文证据分析，保留结构化输出契约。",
      content: loadDeconstructionSkill(step as DeconstructionStep), tags: [], enabled: true, isDefault: true });
  }
  for (const asset of await getCachedAssets({ type: "prompt_template", subtype: "brainstorm-synopsis" })) {
    const content = await getCachedContent(asset.id, "template.md");
    if (content && !templates.some(t => t.step === "synopsis-style" && t.content.trim() === content.trim())) templates.push({ id: `synopsis-${asset.id}`, business: "writing", step: "synopsis-style", name: asset.title, description: "从天魔脑洞简介模板池导入，供两处共用。", content, tags: [], enabled: asset.visibility === "public" && asset.reviewStatus === "approved", isDefault: false });
  }
  templates.push(
    { id: "style-natural", business: "style", step: "style", name: "自然具象", description: "用动作、对白与细节叙事。", content: "用具体动作、准确的感官细节和符合人物身份的对白推进情节。少用抽象评判、空泛感叹和重复比喻；保留作者已有的人称、时态和语言。", tags: [], enabled: true, isDefault: true },
    { id: "style-humorous", business: "style", step: "style", name: "轻松吐槽", description: "轻快节奏，幽默来自人物处境。", content: "保持轻快叙述，用人物的预期与现实落差制造幽默。吐槽贴合角色认知，不堆网络梗；冲突和后果仍然真实，严肃场景不要强行搞笑。", tags: ["轻松"], enabled: true, isDefault: false },
    { id: "style-suspense", business: "style", step: "style", name: "冷峻悬疑", description: "克制叙述，利用证据和信息差制造张力。", content: "语气克制，选取具体异常细节逐步增加张力。信息差须有可回看的证据，不靠故意隐藏主角已知事实欺骗读者。不为制造悬疑改写已确认的因果和人物动机。", tags: ["悬疑"], enabled: true, isDefault: false },
  );
  for (const [step, suffix, name, guidance] of [
    ["outline", "progression", "升级闯关型大纲", "以阶段目标、资源限制、对手升级和收益兑现组织各卷。每卷改变主角的处境，不能只重复战力升级；非升级题材不要强加等级系统。"],
    ["outline", "mystery", "悬疑追索型大纲", "以核心谜题、证据链、阶段误判与代价递进组织各卷；每次揭示必须改变人物的选择。反转回扣已有线索，不随意推翻已确认事实。"],
  ]) {
    const base = templates.find(t => t.business === "writing" && t.step === step)!;
    templates.push({ ...base, id: `writing-${step}-${suffix}`, name: name!, description: guidance!, content: `${base.content}\n\n补充结构策略：${guidance}`, isDefault: false });
  }
  const agents: PromptAgent[] = templates.filter(t => t.isDefault && t.business !== "style").map(t => ({ id: `agent-${t.business}-${t.step}`, business: t.business as "writing" | "deconstruction", step: t.step,
    name: `${t.business === "writing" ? "创作" : "拆书"} · ${(PROMPT_STEPS[t.business] as Record<string, string>)[t.step] ?? t.step}`, description: t.description,
    systemPrompt: t.business === "writing" ? "你负责当前创作步骤。尊重作者确认的设定与已有产物，依据当前步骤的输出契约完成任务。" : "你负责当前拆书步骤。仅依据提供的原文与证据分析，区分事实和推测，不编造未读情节。", enabled: true }));
  const library: PromptLibrary = { templates, routes: [], agents };
  await queryStrict("INSERT INTO platform_config(key,value) VALUES($1,$2) ON CONFLICT(key) DO NOTHING", [PROMPT_LIBRARY_KEY, JSON.stringify(library)]);
  invalidatePromptLibraryCache();
  // A concurrent first import may have won with a legacy catalog; use the same incremental path.
  return ensurePromptLibrary();
}


/** Serialize catalog edits so two forms cannot overwrite each other's records. */
export async function updatePromptLibrary(edit: (library: PromptLibrary) => void): Promise<PromptLibrary> {
  await ensurePromptLibrary();
  return editStoredPromptLibrary(stored => {
    const library = withCodeDefaults(stored);
    edit(library);
    markCustomized(library);
    return library;
  });
}

async function editStoredPromptLibrary(edit: (library: PromptLibrary) => PromptLibrary): Promise<PromptLibrary> {
  const client = await requirePool().connect();
  try {
    await client.query("BEGIN");
    const result = await client.query<{ value: string }>("SELECT value FROM platform_config WHERE key=$1 FOR UPDATE", [PROMPT_LIBRARY_KEY]);
    const stored = JSON.parse(result.rows[0]!.value) as PromptLibrary;
    const library = edit(stored);
    await client.query("UPDATE platform_config SET value=$2,updated_at=now() WHERE key=$1", [PROMPT_LIBRARY_KEY, JSON.stringify(library)]);
    await client.query("COMMIT");
    invalidatePromptLibraryCache();
    return library;
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}

export function selectedPromptTemplates(library: PromptLibrary, refs: PromptContext["refs"] = []): PromptTemplate[] {
  const slots = new Set<string>();
  return refs.filter(ref => ref.kind === "prompt-template" || ref.kind === "prompt-template-once").map(ref => {
    const template = library.templates.find(t => t.id === ref.id && t.enabled);
    if (!template) throw new Error("所选模板已停用或不存在，请重新选择。");
    const slot = slotOf(template);
    if (slots.has(slot)) throw new Error("同一步骤或写作风格只能选择一个模板。");
    slots.add(slot); return template;
  });
}
export async function resolvePromptReferences(refs: NonNullable<PromptContext["refs"]>): Promise<string> {
  const chosen = selectedPromptTemplates(await withSelectedChapterSkills(await ensurePromptLibrary(), refs.map(ref => ref.id)), refs);
  return chosen.map(t => `### 用户选定${t.business === "style" ? "风格" : "模板"}：${t.name}\n适用范围：${t.business}/${t.step}。仅执行相应任务时使用，不改变其他步骤的输出契约。\n${t.content}`).join("\n\n");
}
type Pin = { templateId: string; styleId?: string; agentId?: string; routeId?: string; source: "manual" | "route" | "default" };
export async function saveBookPromptReferences(bookId: string, refs: NonNullable<PromptContext["refs"]>): Promise<void> {
  const templates = selectedPromptTemplates(await withSelectedChapterSkills(await ensurePromptLibrary(), refs.map(ref => ref.id)), refs);
  for (const template of templates) {
    if (!refs.some(ref => ref.id === template.id && ref.kind === "prompt-template")) continue;
    await queryStrict("INSERT INTO book_prompt_selection(book_id,slot,selection) VALUES($1,$2,$3::jsonb) ON CONFLICT(book_id,slot) DO UPDATE SET selection=EXCLUDED.selection,updated_at=now()", [bookId, slotOf(template), JSON.stringify({ templateId: template.id, source: "manual" })]);
  }
}

/** A temporary choice belongs to the targeted workflow step, including retries. */
export async function saveTaskPromptReferences(bookId: string, taskId: string, refs: NonNullable<PromptContext["refs"]>): Promise<void> {
  selectedPromptTemplates(await withSelectedChapterSkills(await ensurePromptLibrary(), refs.map(ref => ref.id)), refs);
  const once = refs.filter(ref => ref.kind === "prompt-template-once");
  await queryStrict("INSERT INTO book_prompt_task_selection(book_id,task_id,refs) VALUES($1,$2,$3::jsonb) ON CONFLICT(book_id,task_id) DO UPDATE SET refs=EXCLUDED.refs,updated_at=now()", [bookId, taskId, JSON.stringify(once)]);
}

export async function readTaskPromptReferences(bookId: string, taskId: string): Promise<PromptRef[] | undefined> {
  if (!getPool()) return undefined;
  const rows = await queryStrict<{ refs: PromptRef[] }>("SELECT refs FROM book_prompt_task_selection WHERE book_id=$1 AND task_id=$2", [bookId, taskId]);
  return rows[0]?.refs;
}

/** Deterministic rule matching: higher priority, then more specific genre rule, then stable ID. */
export function choosePromptRoute(library: PromptLibrary, business: PromptBusiness, step: string, genre = ""): PromptRoute | undefined {
  const aliases: Record<string, string> = { urban: "都市", xianxia: "仙侠", xuanhuan: "玄幻", wuxia: "武侠", scifi: "科幻", history: "历史", fantasy: "奇幻", romance: "言情", suspense: "悬疑", game: "游戏", infinite: "无限" };
  const normalized = `${genre.trim().toLowerCase()} ${aliases[genre.trim().toLowerCase()] ?? ""}`;
  return library.routes.filter(route => route.enabled && route.business === business && route.step === step
    && (!route.genres.length || route.genres.some(tag => normalized.includes(tag.toLowerCase())))
    && library.templates.some(t => t.id === route.templateId && t.enabled && t.business === business && t.step === step)
    && (!route.styleId || library.templates.some(t => t.id === route.styleId && t.enabled && t.business === "style"))
    && (!route.agentId || library.agents.some(a => a.id === route.agentId && a.enabled)))
    .sort((a, b) => b.priority - a.priority || Number(Boolean(b.genres.length)) - Number(Boolean(a.genres.length)) || a.id.localeCompare(b.id))[0];
}

export async function resolveStepPrompt(business: PromptBusiness, step: string, context: PromptContext = {}): Promise<{ content: string; supplement: string; templateId: string; source: string } | null> {
  let library = await readPromptLibrary();
  if (!library) return null; // Previous callers/tests remain valid before the catalog is initialized.
  const inherited = scope.getStore();
  const ctx = { ...inherited, ...context };
  // Persistent choices are saved at the authorized request boundary. Old task envelopes must not overwrite a newer book preference.
  const slot = `${business}:${step}`;
  const pins = ctx.bookId ? await queryStrict<{ slot: string; selection: Pin }>("SELECT slot,selection FROM book_prompt_selection WHERE book_id=$1 AND slot=ANY($2::text[])", [ctx.bookId, [slot, "style:style"]]) : [];
  const pinned = pins.find(p => p.slot === slot)?.selection;
  const activeRefs = ctx.bookId ? ctx.refs?.filter(ref => ref.kind === "prompt-template-once") : ctx.refs;
  library = await withSelectedChapterSkills(library, (activeRefs ?? []).map(ref => ref.id));
  const selected = selectedPromptTemplates(library, activeRefs);
  const manual = selected.find(t => t.business === business && t.step === step);
  if (!manual && pinned) library = await withSelectedChapterSkills(library, [pinned.templateId]);
  const available = (id?: string) => library.templates.find(t => t.id === id && t.enabled);
  const validPinned = pinned && available(pinned.templateId)?.business === business && available(pinned.templateId)?.step === step ? pinned : undefined;
  const route = choosePromptRoute(library, business, step, ctx.genre);
  let agent = library.agents.find(a => a.enabled && a.business === business && a.step === step && a.id === (validPinned?.agentId ?? route?.agentId))
    ?? library.agents.find(a => a.enabled && a.business === business && a.step === step);
  let template = manual ?? available(validPinned?.templateId) ?? available(route?.templateId) ?? available(agent?.templateId)
    ?? library.templates.find(t => t.enabled && t.isDefault && t.business === business && t.step === step);
  if (!template) return null;
  let effectivePin = validPinned;
  let source = manual ? "manual" : validPinned?.source ?? (route ? "route" : "default");
  // Record the winning rule once per book/step. Explicit once-only choices never modify saved defaults.
  if (ctx.bookId && !manual) {
    const pin: Pin = validPinned ?? { templateId: template.id, ...(route?.styleId ?? agent?.styleId ? { styleId: route?.styleId ?? agent?.styleId } : {}),
      ...(agent ? { agentId: agent.id } : {}), ...(route ? { routeId: route.id } : {}), source: source as Pin["source"] };
    const rows = await queryStrict<{ selection: Pin }>("INSERT INTO book_prompt_selection(book_id,slot,selection) VALUES($1,$2,$3::jsonb) ON CONFLICT(book_id,slot) DO UPDATE SET selection=CASE WHEN book_prompt_selection.selection->>'templateId'=$4 THEN EXCLUDED.selection ELSE book_prompt_selection.selection END RETURNING selection", [ctx.bookId, slot, JSON.stringify(pin), validPinned ? "" : pinned?.templateId ?? ""]);
    const winner = rows[0]?.selection;
    if (winner && available(winner.templateId)) { effectivePin = winner; template = available(winner.templateId)!; source = winner.source; agent = library.agents.find(a => a.id === winner.agentId && a.enabled) ?? agent; }
  }
  const explicitStyle = selected.find(t => t.business === "style");
  const savedStyle = pins.find(p => p.slot === "style:style")?.selection;
  const bookStyle = available(savedStyle?.templateId);
  const linkedStyle = available(effectivePin?.styleId ?? (effectivePin ? undefined : route?.styleId) ?? agent?.styleId);
  // A matched style rule can replace an automatic fallback; it cannot replace an author's choice.
  let style = explicitStyle ?? (bookStyle && savedStyle?.source !== "default" ? bookStyle : linkedStyle ?? bookStyle);
  if (!style && business === "writing") style = library.templates.find(t => t.business === "style" && t.isDefault && t.enabled);
  if (style && ctx.bookId && business === "writing" && !explicitStyle && (!bookStyle || (savedStyle?.source === "default" && linkedStyle))) {
    const rows = await queryStrict<{ selection: Pin }>("INSERT INTO book_prompt_selection(book_id,slot,selection) VALUES($1,'style:style',$2::jsonb) ON CONFLICT(book_id,slot) DO UPDATE SET selection=CASE WHEN book_prompt_selection.selection->>'source'='default' THEN EXCLUDED.selection ELSE book_prompt_selection.selection END RETURNING selection", [ctx.bookId, JSON.stringify({ templateId: style.id, source: linkedStyle ? "route" : "default" })]);
    style = available(rows[0]?.selection.templateId) ?? style;
  }
  return { content: template.content, templateId: template.id, source,
    supplement: [agent ? `执行智能体「${agent.name}」职责：\n${agent.systemPrompt}` : "", style ? `写作表达风格「${style.name}」（覆盖正文写法中与本风格明确冲突的表达要求，其余要求保留；不得改变已确认事实与保存契约）：\n${style.content}` : ""].filter(Boolean).join("\n\n") };
}

export function promptContextFromInput(input: Readonly<Record<string, unknown>>): PromptContext {
  const stored = Array.isArray(input.promptRefs) ? (input.promptRefs as NonNullable<PromptContext["refs"]>).filter(ref => ref.kind === "prompt-template-once") : [];
  const active = scope.getStore()?.refs;
  const refs = active?.length ? active : stored;
  return { ...(typeof input.bookId === "string" ? { bookId: input.bookId } : {}),
    ...(typeof input.genreId === "string" || typeof input.genre === "string" ? { genre: String(input.genreId ?? input.genre) } : {}),
    ...(refs.length ? { refs } : {}) };
}
