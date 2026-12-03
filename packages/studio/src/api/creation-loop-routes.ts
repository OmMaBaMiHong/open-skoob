import type { CreationLoopStepRunner, CreationGraphProjectionInput } from "@skoob/core";
import { readLegacyContinuation } from "./legacy-book-continuation.js";
import { humanizeLoopError } from "./loop-error-text.js";
import { buildCreationLoopPlan, getBookPersistence, bookFs, WorkflowBusyError, renderAgentMemoryDigest, digestFromCard, readBookRealmLadders } from "@skoob/core";
import { pgBookLockBackend } from "@skoob/core/db";
import { backgroundQueue } from "./background-queue.js";
import { ApiError } from "./errors.js";
/**
 * Creation Loop HTTP 端点(studio server)。
 *
 * 装配 WorkflowHarness + 七步 executors(foundation-adapter 四步 +
 * chapter-adapter 两步),暴露 start/advance/review/status。
 * 事件经 SSE `broadcast` 推送(creation-loop:started/advanced/reviewed/completed)。
 *
 * 依赖注入(foundation/cycleAgent)便于测试注入 fake;
 * 生产装配见 server.ts(真实 CreationFoundationAgent + PipelineRunner)。
 * `createCreationLoopRuntime` 额外暴露 service,供 server.ts 的
 * create_book 融合分支直接启动七步(不经 HTTP 自调用)。
 */
import { TianwangNovelIndexStore, TianwangNovelIndexSchema } from "@skoob/tianwang";
import {
  buildBookLocator,
  finalizeBookTemplate,
  TianwangSkillPublisher,
  defaultBookStyle,
  AgentCardSchema,
  normalizeAgentRecord,
  type AgentCard,
  type BookStyle,
  type BookTemplateData,
  type BookTemplateGraphPort,
} from "@skoob/core";
import { Hono } from "hono";
import { requirePool, listBookCast, readPreference, mergePreference, readBook, readBookCreationThinking, saveBook, canSpectateBook, canWriteBook, saveNovelLocator, type WorkbenchPreference } from "@skoob/core/db";
import { currentIdentity } from "./auth-context.js";
import { assertPromptWorkflowOwner } from "./general-agent/prompt-references.js";
import { readCreationPreview } from "./creation-preview.js";
import { executionModel } from "./execution-model.js";

/**
 * 这本书的「全自动运行」开关（工作台里那个）。
 *
 * 按人存：同一本书两个人协作时，是否要停下确认是各自的习惯。
 */
export async function readAutoRun(userId: string | null, bookId: string): Promise<boolean> {
  if (!userId) return true;
  const pref = await readPreference<WorkbenchPreference>(userId, "workbench")
    .catch((): WorkbenchPreference => ({}));
  // 默认生成即自动确认通过（支持随时暂停或重新生成）；只有用户显式切到「逐步确认」(false) 才停。
  return pref.autoRun?.[bookId] !== false;
}

export async function writeAutoRun(userId: string, bookId: string, on: boolean): Promise<boolean> {
  const pref = await readPreference<WorkbenchPreference>(userId, "workbench")
    .catch((): WorkbenchPreference => ({}));
  await mergePreference<WorkbenchPreference>(userId, "workbench", {
    autoRun: { ...(pref.autoRun ?? {}), [bookId]: on },
  });
  return on;
}
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
// 书稿读写统一走 core 的 fs 门面（books/<id>/… 进真相源），不再直接读写本机盘。
import { mkdir, writeFile, readdir, readFile, isFoundationStepType, readFoundationTruth, writeFoundationTruth, overlayFoundationTruth } from "@skoob/core";
import { join } from "node:path";
import { backupManuscript } from "./manuscript-backup.js";
import { backupSkill } from "./skill-archive.js";
import {
  AdvanceIterationLimitError,
  ArtifactStore,
  createCreationLoopExecutors,
  createCyclePlanHandler,
  createChapterWriteHandler,
  createFoundationHandlers,
  createIntentHandler,
  CreationLoopService,
  defaultAdvanceGuard,
  projectWorkflow,
  PgWorkflowEventStore,
  requestThinkingOverride,
  withRequestThinkingOverride,
  WorkflowHarness,
  type ChapterWritePort,
  type CreationFoundationPort,
  type CyclePlanPort,
  type WorkflowReview,
  type WorkflowSnapshot,
} from "@skoob/core";

/** 会员/七步新体系:卷与循环 + 正文 LLM 端口(生产 = CreationCycleAgent)。 */
export interface CreationCyclePort extends CyclePlanPort, ChapterWritePort {}

export interface CreationLoopRouteOptions {
  readonly projectRoot: string;
  /** 四步 foundation 生成器(生产 = CreationFoundationAgent,测试 = fake)。 */
  readonly foundation: CreationFoundationPort;
  readonly runStep?: CreationLoopStepRunner;
  /** 卷与循环 + 正文（生产 = CreationCycleAgent）。写章节只有这一个实现。 */
  readonly cycleAgent: CreationCyclePort;
  /** SSE 广播(server.ts 的 broadcast)。 */
  readonly broadcast: (event: string, payload: unknown) => void;
  /** 确认落盘依赖(SSE review + resume 端点共用——story 文件写入 + 图谱副作用)。 */
  readonly storyDeps?: StoryWriteDeps;
  /** 使用现有任务配置写队列，保存本次明确的思考开关后再推进。 */
  readonly persistRequestThinking?: (bookId: string, thinking: boolean) => Promise<void>;
  /** 恢复推进前的钩子(server 注册仿真 hooks——内存注册表,服务重启后丢失)。 */
  readonly onResume?: (bookId: string, loopId: string) => void | Promise<void>;
  /** 换模型重试先保存用户全局默认，再从失败步骤恢复。 */
  readonly onAdopt?: (bookId: string, loop: { loopId: string; strategy: "fast" | "simulate"; status: "paused" | "awaiting_review"; instruction: string; service?: string; model?: string }) => Promise<void>;
  readonly onPinModel?: (bookId: string, service: string, model: string) => Promise<void>;
  readonly resolveExecutionModel?: () => Promise<{ service: string; model: string } | null>;
  /**
   * 工作流不在事件库里时重建它(server.ts 的 ensureLoopWorkflow)。
   *
   * 为什么 GET 也要能重建:workflow 活在 Postgres 事件日志里,但服务重启、
   * 或者流水线在建 workflow 之前挂掉,都会让它对不上 book.json。这时候
   * book.json 说「等你确认」,GET 却返回 null,前端拿不到任何可点的步骤——
   * 书就此搁浅,而且没有任何出口:确认路径能重建,可用户根本走不到确认路径。
   * 实测三本书全卡在这里。
   */
  readonly recoverWorkflow?: (bookId: string, loopId: string, view?: "interaction" | "workbench") => Promise<WorkflowSnapshot>;
  /**
   * 某一步被确认后回调（人点确认与全自动的**唯一**交汇点，见 CreationLoopService）。
   * server.ts 用它在世界观确认后跑延后的天衍流水线。
   */
  readonly onStepConfirmed?: (input: {
    loopId: string; stepId: string; stepType: string; bookId: string;
    output: Readonly<Record<string, unknown>> | null;
  }) => void;
  /**
   * 主产物携带的结构化关系直接投影，不再重新抽取全文。
   */
  readonly foundationEnhanceGraph?: (input: CreationGraphProjectionInput) => Promise<void>;
}

export interface CreationLoopRuntime {
  readonly pauseForTransfer: (loopId: string) => Promise<void>;
  readonly app: Hono;
  /** 供 server.ts 的 create_book 融合分支直接启动七步。 */
  readonly service: CreationLoopService;
  readonly controls: CreationLoopControls;
}

export interface CreationLoopControls {
  persistRequestThinking(bookId: string): Promise<void>;
  pause(bookId: string, loopId: string): Promise<WorkflowSnapshot>;
  resume(bookId: string, loopId: string, autoReview?: boolean, pendingEffectsStepId?: string): Promise<WorkflowSnapshot>;
  restartFailedChapter(bookId: string, loopId: string, stepId: string, version: number): Promise<WorkflowSnapshot>;
}

/** HTTP, chat and workbench actions use these original lifecycle side effects. */
export function createCreationLoopControls(service: CreationLoopService, options: Pick<CreationLoopRouteOptions,
  "projectRoot" | "broadcast" | "storyDeps" | "onResume" | "persistRequestThinking" | "recoverWorkflow">): CreationLoopControls {
  const persistRequestThinking = async (bookId: string): Promise<void> => {
    const thinking = requestThinkingOverride();
    if (typeof thinking === "boolean") await options.persistRequestThinking?.(bookId, thinking);
  };
  const prepareResume = async (bookId: string, loopId: string) => {
    // The previous attempt can still be releasing its provider and flushing its preview.
    await inFlightAdvances.get(loopId);
    await persistRequestThinking(bookId);
    await options.recoverWorkflow?.(bookId, loopId, "interaction");
    try { await options.onResume?.(bookId, loopId); }
    catch (error) { console.warn(`[creation-loop] resume hooks skipped: ${error instanceof Error ? error.message : String(error)}`); }
  };
  return {
    persistRequestThinking,
    async pause(bookId, loopId) {
      // Persist pause first so cooperative cancellation cannot become workflow.cancelled.
      const snapshot = await service.pause(loopId, { view: "workbench" });
      advanceAborts.get(loopId)?.abort();
      advanceAborts.delete(loopId);
      options.broadcast("creation-loop:advanced", { bookId, loopId, status: "paused", currentStepId: snapshot.currentStepId, snapshot });
      return snapshot;
    },
    async resume(bookId, loopId, autoReview, pendingEffectsStepId) {
      await prepareResume(bookId, loopId);
      const snapshot = await service.resume(loopId, { source: "user", resultView: { view: "workbench" }, ...(pendingEffectsStepId ? { pendingEffectsStepId } : {}) });
      advanceInBackground(bookId, loopId, service, options.broadcast, options.projectRoot, snapshot, autoReview, options.storyDeps);
      return snapshot;
    },
    async restartFailedChapter(bookId, loopId, stepId, version) {
      await prepareResume(bookId, loopId);
      const snapshot = await service.rejectStep(loopId, stepId, "", { restartFailedAtVersion: version, resultView: { view: "workbench" } });
      if (snapshot.status === "running" && snapshot.currentStepId === stepId) {
        options.broadcast("creation-loop:advanced", {
          bookId, loopId, status: snapshot.status, currentStepId: snapshot.currentStepId, snapshot,
        });
        advanceInBackground(bookId, loopId, service, options.broadcast, options.projectRoot, snapshot, undefined, options.storyDeps);
      }
      return snapshot;
    },
  };
}


/** 装配七步 harness,返回 { app, service }。 */
/**
 * 书写完 → 自动成 Skill 需要图谱写入口。server 启动时注册一次，
 * 任何推进路径（续写、聊天里确认、工厂）写完最后一章都能发布，不依赖调用方传 storyDeps。
 */
let templateEngineResolver: ((bookId: string) => ReturnType<StoryWriteDeps["getTianyanEngine"]>) | undefined;
export function registerBookTemplateEngine(resolver: (bookId: string) => ReturnType<StoryWriteDeps["getTianyanEngine"]>): void {
  templateEngineResolver = resolver;
}

/** 确认落盘时的图谱副作用依赖(state/getTianyanEngine 在 server.ts 作用域,注入避免本文件引用未定义名)。 */
export interface StoryWriteDeps {
  readonly loadBookConfig: (bookId: string) => Promise<unknown>;
  readonly getTianyanEngine: () => Promise<{
    readonly graphBuilder: {
      readonly setBookSynopsis: (graphId: string, title: string, synopsis: string) => Promise<unknown>;
      readonly writeRoleProfileToGraph: (graphId: string, input: { readonly name: string; readonly profile: string; readonly tier?: string }) => Promise<unknown>;
      readonly upsertBook: (bookData: BookTemplateData) => Promise<void>;
    };
    /** 直接写图谱（书 Skill 的境界天梯落 Graph 节点用）。 */
    readonly neo4j?: { readonly executeWrite: (query: string, params: Record<string, unknown>) => Promise<unknown> };
  }>;
  /** 统一智能体落卡(分类+门槛+去重+写图谱)——步骤确认时把结构化实体合二为一。 */
  readonly upsertAgents?: (bookId: string, agents: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly role?: string; readonly description?: string; readonly persona?: string; readonly tier?: string; readonly content?: string }>, source: string) => Promise<void>;
  /** 章节目录预生成(卷纲确认后)——把规划的每章(标题/摘要/钩子)预写进章节索引。 */
  readonly seedChapterPlan?: (bookId: string, chapters: ReadonlyArray<{ readonly number: number; readonly title: string; readonly summary: string; readonly hook: string }>) => Promise<void>;
}

const projectionKey = (step: WorkflowSnapshot["steps"][number]) => `${step.version}:${step.attempt}`;
const projectionReceipt = "story/.projected-steps.json";

/** On restart compare receipts and truth paths without loading historical outputs.
 * Read each missing foundation individually, in Plan order. */
export async function recoverStoryProjections(projectRoot: string, bookId: string, loopId: string, service: CreationLoopService, deps: StoryWriteDeps): Promise<void> {
  const book = getBookPersistence();
  const raw = await book.readFile(bookId, projectionReceipt);
  const receipts: Record<string, string> = raw ? JSON.parse(raw) : {};
  const missing = await service.unprojectedMaterialIds(loopId, receipts);
  if (!missing.length) return;
  const legacy = raw === null && (
    (await book.readFile(bookId, "story/outline/story_frame.md")) !== null ||
    (await book.readFile(bookId, "story/synopsis.md")) !== null
  );
  if (legacy) {
    // Persist the old book's baseline before individual repairs so a restart between them preserves author edits.
    const directory = await service.status(loopId, { view: "state" });
    const legacyIds = new Set(missing);
    for (const step of directory.steps) {
      if (legacyIds.has(step.id) && step.status === "confirmed") receipts[step.id] = `legacy:${projectionKey(step)}`;
    }
    await book.putFile(bookId, projectionReceipt, JSON.stringify(receipts));
  }
  for (const id of missing) {
    const step = await service.stepSnapshot(loopId, id);
    if (step?.status === "confirmed" && step.output) {
      await writeConfirmedOutputsToStory(projectRoot, bookId, { steps: [step] }, deps, false);
    }
  }
}

/**
 * 渐进落盘:步骤确认后把该步产出写入 books/<id>/story/,
 * 让「作品概览」立即可见已确认的世界观/书名简介/大纲/角色。
 * 文件名与 materializeCreationFoundation(writeFoundationFiles)完全一致,
 * 后续完整 materialize(staging+rename)会以同内容覆盖,无冲突。
 * 产出结构异常时跳过该步(不阻塞确认流程)。
 */
export async function writeConfirmedOutputsToStory(
  projectRoot: string,
  bookId: string,
  snapshot: Pick<WorkflowSnapshot, "steps">,
  deps?: StoryWriteDeps,
  legacyBaseline?: boolean,
): Promise<void> {
  // Chapter text is already persisted by the writer before confirmation; anchor has no story files.
  const confirmed = snapshot.steps.filter(step => step.status === "confirmed" && step.output
    && step.type !== "chapter_write" && step.type !== "anchor");
  if (!confirmed.length) return;
  const { mkdir, writeFile, readFile } = bookFs;
  const storyDir = join(projectRoot, "books", bookId, "story");
  const outlineDir = join(storyDir, "outline");
  const writes: Array<() => Promise<void>> = [];
  // 收集 worldview/character 产出,循环后补写兼容 shim(作品概览的
  // SummarySection 读 story_bible.md,CharacterSection 读 character_matrix.md)。
  let storyFrameForShim = "";
  const rolesForShim: Array<{ tier: string; name: string }> = [];
  // 统一智能体:确认步骤的结构化实体(世界观的主角/反派/盟友/势力、角色的 roles)
  // 合二为一,统一走 upsertAgents(分类 + 门槛 + 去重)。
  const agentSeeds: Array<{ name: string; type?: string; role?: string; description?: string; persona?: string; tier?: string; content?: string; appearance?: string; bio?: string; goal?: string; conflict?: string; abilities?: string; relationships?: string; growth?: string; plot_weight?: number; flow_tags?: ReadonlyArray<string> }> = [];
  /*
   * 每个步骤只在**首次确认**（或重新生成后再次确认）时投影进真相源一次（2026-09-24）。
   * 以前每次推进都把所有已确认步骤从快照重写一遍：作者之后的修订、编辑、改名，
   * 下一次推进就被旧快照覆盖回去。投影记录存在真相源 story/.projected-steps.json。
   */
  const projectedPath = join(storyDir, ".projected-steps.json");
  const markerRaw = await getBookPersistence().readFile(bookId, projectionReceipt);
  const projected: Record<string, string> = markerRaw ? (JSON.parse(markerRaw) as Record<string, string>) : {};
  if (legacyBaseline === false && confirmed.every(step => projected[step.id] === projectionKey(step))) return;
  // A crash after writing one file of the first live step must not classify this as a pre-receipt book.
  if (legacyBaseline === false && markerRaw === null) await writeFile(projectedPath, "{}", "utf-8");
  // 改造前投影过的书才有这些文件；新书的 story 目录是空的，照常投影。
  const legacyProjected = legacyBaseline ?? (markerRaw === null && (
    await readFile(join(outlineDir, "story_frame.md"), "utf-8").then(() => true, () => false)
    || await readFile(join(storyDir, "synopsis.md"), "utf-8").then(() => true, () => false)
  ));
  if (legacyProjected) {
    // 改造前的书：旧逻辑每次推进都投影过全部已确认步骤，story 文件早已就位，之后作者可能又改过。
    // 首次只建投影记录、不重写文件——否则会用旧快照把作者的编辑（如改名）覆盖回去。
    for (const step of confirmed) {
      if (step.status === "confirmed" && step.output && !step.output.restoredFromFiles && step.type !== "chapter_write") projected[step.id ?? step.type] = projectionKey(step);
    }
  }
  const newlyProjected: string[] = legacyProjected ? Object.keys(projected) : [];
  for (const step of confirmed) {
    if (step.status !== "confirmed" || !step.output) continue;
    if (step.output.restoredFromFiles) {
      if (projected[step.id] !== projectionKey(step)) {
        projected[step.id] = projectionKey(step);
        newlyProjected.push(step.id);
      }
      continue;
    }
    // 基础设定的结构化结果存进真相源（生成与工作台都以它为准）：新确认的覆盖，改造前的书补齐。
    const stepKey = step.id ?? step.type;
    if (projected[stepKey] === `legacy:${projectionKey(step)}`) {
      projected[stepKey] = projectionKey(step);
      newlyProjected.push(stepKey);
    }
    const isNewProjection = projected[stepKey] !== projectionKey(step);
    if (isFoundationStepType(step.type) && (isNewProjection || !(await readFoundationTruth(bookId, stepKey, step.type === "chapter_plan" ? "cycle" : "full")))) {
      const output = step.output;
      writes.push(() => writeFoundationTruth(bookId, stepKey, output));
    }
    if (!isNewProjection) continue;
    projected[stepKey] = projectionKey(step);
    newlyProjected.push(stepKey);
    const output = step.output as Readonly<Record<string, unknown>>;
    const readString = (value: unknown, fallback = ""): string =>
      typeof value === "string" && value.trim() ? value : fallback;
    if (step.type === "worldview") {
      const storyFrame = readString(output.storyFrame);
      const bookRules = readString(output.bookRules);
      storyFrameForShim = storyFrame;
      if (storyFrame) writes.push(() => writeFile(join(outlineDir, "story_frame.md"), storyFrame, "utf-8"));
      if (bookRules) writes.push(() => writeFile(join(storyDir, "book_rules.md"), bookRules.trimEnd() + "\n", "utf-8"));
      // 世界观本体初始要素 → 统一智能体(不再正则硬编码)。
      const protagonist = readString(output.protagonist);
      const antagonist = readString(output.antagonist);
      const readEntities = (v: unknown): ReadonlyArray<{ name: string; description?: string }> => {
        if (!Array.isArray(v)) return [];
        return v
          .map((e): { name: string; description?: string } | null => {
            if (typeof e === "string" && e.trim()) return { name: e.trim() };
            if (e && typeof e === "object") {
              const r = e as { name?: unknown; description?: unknown };
              const name = typeof r.name === "string" ? r.name.trim() : "";
              if (!name) return null;
              return { name, ...(typeof r.description === "string" && r.description.trim() ? { description: r.description.trim() } : {}) };
            }
            return null;
          })
          .filter((e): e is { name: string; description?: string } => e !== null);
      };
      const allies = readEntities(output.allies);
      const factions = readEntities(output.factions);
      const locations = readEntities(output.locations);
      const artifacts = readEntities(output.artifacts);
      // 结构化实体名清洗:protagonist/antagonist 可能是「名字，男，20岁…」长串——
      // 只取「：」/「，」前的纯名字;factions/allies/locations/artifacts 已是 {name, description} 对象。
      const cleanName = (value: string): string => value.split(/[：:，,]/)[0]?.trim() ?? "";
      if (protagonist) agentSeeds.push({ name: cleanName(protagonist), type: "Character", role: "protagonist", persona: "主角" });
      if (antagonist) agentSeeds.push({ name: cleanName(antagonist), type: "Character", role: "antagonist", persona: "反派" });
      for (const a of allies) agentSeeds.push({ name: cleanName(a.name), type: "Character", ...(a.description ? { description: a.description } : {}) });
      for (const f of factions) agentSeeds.push({ name: cleanName(f.name), type: "Organization", ...(f.description ? { description: f.description } : {}) });
      for (const l of locations) agentSeeds.push({ name: cleanName(l.name), type: "Location", ...(l.description ? { description: l.description } : {}) });
      for (const a of artifacts) agentSeeds.push({ name: cleanName(a.name), type: "Item", ...(a.description ? { description: a.description } : {}) });
    } else if (step.type === "title_synopsis") {
      const title = readString(output.title);
      const synopsis = readString(output.synopsis);
      if (title || synopsis) {
        writes.push(() => writeFile(
          join(storyDir, "synopsis.md"),
          title ? `# ${title}${synopsis ? "\n\n" + synopsis : "\n"}` : synopsis,
          "utf-8",
        ));
        // 书名/简介落图谱(Graph.synopsis——查书能查简介)。
        void (async () => {
          try {
            if (!deps) return;
            const cfg = (await deps.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
            if (cfg?.tianyanGraphId) {
              const engine = await deps.getTianyanEngine();
              await engine.graphBuilder.setBookSynopsis(cfg.tianyanGraphId, title || bookId, synopsis || "");
            }
          } catch {
          }
        })();
      }
    } else if (step.type === "outline") {
      const volumeMap = readString(output.volumeMap);
      const pendingHooks = readString(output.pendingHooks);
      if (volumeMap) writes.push(() => writeFile(join(outlineDir, "volume_map.md"), volumeMap, "utf-8"));
      const {volumeMap: _prose, roles: _roles, ...outlineIndex} = output;
      writes.push(() => writeFile(join(outlineDir, "outline_index.json"), JSON.stringify(outlineIndex, null, 2), "utf-8"));
      // 伏笔池落盘为表格格式:前端 parsePendingHooks 只认 markdown 表
      // (hook_id/类型/备注…),纯文本列表会被解析成 0 条 → 显示空白。
      if (pendingHooks) {
        writes.push(() => writeFile(join(storyDir, "pending_hooks.md"), toPendingHooksTable(pendingHooks), "utf-8"));
      }
      // 大纲涉及的实体(人物/势力/组织)→ 统一智能体(同一次骨架调用带出)。
      for (const e of (Array.isArray(output.entities) ? output.entities : [])) {
        if (!e || typeof e !== "object") continue;
        const rec = e as Readonly<Record<string, unknown>>;
        const name = typeof rec.name === "string" ? rec.name.trim() : "";
        if (!name) continue;
        agentSeeds.push({ name, type: typeof rec.type === "string" && rec.type.trim() ? rec.type : undefined, description: typeof rec.description === "string" ? rec.description : undefined });
      }
      // 完整智能体(智能体档案)——大纲确认后紧接着生成(名字/类型/人设/三层标签/外貌/能力/背景/成长/关系)。
      for (const role of (Array.isArray(output.roles) ? output.roles : [])) {
        if (!role || typeof role !== "object") continue;
        const record = role as Readonly<Record<string, unknown>>;
        const name = typeof record.name === "string" ? record.name.trim() : "";
        const content = typeof record.content === "string" ? record.content : "";
        if (!name || !content) continue;
        const tier = record.tier === "major" ? "major" : "minor";
        rolesForShim.push({ tier, name });
        const roleStr = (k: string): string | undefined => typeof record[k] === "string" && record[k].trim() ? (record[k] as string).trim() : undefined;
        const roleStrArr = (k: string): ReadonlyArray<string> | undefined => Array.isArray(record[k]) ? (record[k] as unknown[]).filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
        // 角色(roles)即智能体,合二为一:结构化字段(分类/人设/简介/目标/冲突线/背景/能力/关系/成长)直接落卡。
        agentSeeds.push({
          ...record,
          name, type: roleStr("type") ?? "", role: roleStr("type"), tier,
          persona: roleStr("persona") ?? "",
          bio: roleStr("bio") ?? "",
          description: content,
          content,
          ...(roleStr("appearance") ? { appearance: roleStr("appearance") } : {}),
          ...(roleStr("goal") ? { goal: roleStr("goal") } : {}),
          ...(roleStr("conflict") ? { conflict: roleStr("conflict") } : {}),
          ...(roleStr("abilities") ? { abilities: roleStr("abilities") } : {}),
          ...(roleStr("relationships") ? { relationships: roleStr("relationships") } : {}),
          ...(roleStr("growth") ? { growth: roleStr("growth") } : {}),
          ...(typeof record.plot_weight === "number" ? { plot_weight: record.plot_weight } : {}),
          ...(roleStrArr("flow_tags") ? { flow_tags: roleStrArr("flow_tags") } : {}),
        });
        const tierDir = record.tier === "major" ? "主要角色" : "次要角色";
        const safeName = name.replace(/[/\\:*?"<>|]/g, "_");
        writes.push(() => writeFile(join(storyDir, "roles", tierDir, `${safeName}.md`), content, "utf-8"));
      }
    } else if (step.type === "chapter_plan") {
      // 卷与循环:卷目标/核心冲突 + 逐章章纲 → story/outline/cycle_plan.md。
      const rendered = renderCyclePlanOutput(output);
      if (rendered) writes.push(() => writeFile(join(outlineDir, "cycle_plan.md"), rendered, "utf-8"));
      // 已生成目录入索引：仿真模式提前展开全书，引导模式逐小循环补入；正文沿用目录。
      type PlannedVolume = { cycles?: Array<{ chapters?: unknown[] }> };
      const catalog = Array.isArray(output.catalog) ? output.catalog as PlannedVolume[] : [];
      const volumePlan = output.volumePlan as PlannedVolume | undefined;
      const volumesToSeed = catalog.length > 0 ? catalog : volumePlan ? [volumePlan] : [];
      const fromPlans = volumesToSeed.flatMap(plan => (plan.cycles ?? []).flatMap(cycle => Array.isArray(cycle.chapters) ? cycle.chapters : []));
      const directory = fromPlans.length > 0 ? fromPlans : Array.isArray(output.chapters) ? output.chapters : [];
      const planned = directory
        .map((ch): { number: number; title: string; summary: string; hook: string } | null => {
          const rec = ch as Readonly<Record<string, unknown>>;
          const num = typeof rec.chapter_num === "number" ? rec.chapter_num : 0;
          if (!num) return null;
          return {
            number: num,
            title: typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : `第${num}章`,
            summary: typeof rec.summary === "string" ? rec.summary.trim() : "",
            hook: typeof rec.ending_hook === "string" ? rec.ending_hook.trim() : "",
          };
        })
        .filter((c): c is { number: number; title: string; summary: string; hook: string } => c !== null);
      if (planned.length > 0 && deps?.seedChapterPlan) {
        await deps.seedChapterPlan(bookId, planned);
      }
    }
  }
  // 统一智能体落卡:确认步骤产出的结构化实体(世界观/角色)合并进 agent_cards。
  if (agentSeeds.length > 0 && deps?.upsertAgents) {
    await deps.upsertAgents(bookId, agentSeeds, "creation-steps");
  }
  // 兼容 shim:权威文件在 outline/ + roles/,这里写指针文件供旧读取方使用。
  if (storyFrameForShim) {
    writes.push(() => writeFile(
      join(storyDir, "story_bible.md"),
      `# 故事圣经（兼容指针——已废弃）\n\n> 本文件仅为外部读取保留。权威来源已迁移至：\n> - outline/story_frame.md（主题 / 基调 / 核心冲突 / 世界铁律 / 终局）\n> - outline/volume_map.md（章级别的分卷地图）\n> - roles/ 文件夹（一人一卡角色档案）\n\n## story_frame 摘录\n\n${storyFrameForShim.slice(0, 2000)}\n`,
      "utf-8",
    ));
  }
  if (rolesForShim.length > 0) {
    const majorLines = rolesForShim.filter((role) => role.tier === "major")
      .map((role) => `- roles/主要角色/${role.name}.md`);
    const minorLines = rolesForShim.filter((role) => role.tier === "minor")
      .map((role) => `- roles/次要角色/${role.name}.md`);
    writes.push(() => writeFile(
      join(storyDir, "character_matrix.md"),
      `# 角色矩阵（兼容指针——已废弃）\n\n> 本文件仅为外部读取保留。权威来源已迁移至 roles/ 文件夹（一人一卡）。\n\n## 主要角色\n\n${majorLines.join("\n") || "（无）"}\n\n## 次要角色\n\n${minorLines.join("\n") || "（无）"}\n`,
      "utf-8",
    ));
  }
  // Never reset consolidated state on review/resume. These are initialization-only files.
  const seedIfMissing = async (path: string, content: string) => {
    try { await readFile(path, "utf-8"); }
    catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
      await writeFile(path, content, "utf-8");
    }
  };
  writes.push(() => seedIfMissing(join(storyDir, "current_state.md"), "# 当前状态\n\n> 等待首章结算。\n"));
  writes.push(() => seedIfMissing(join(storyDir, "emotional_arcs.md"), "# 情感弧线\n\n| 角色 | 章节 | 情绪状态 | 触发事件 | 强度(1-10) | 弧线方向 |\n|------|------|----------|----------|------------|----------|\n"));
  // 章节正文、角色档案进图谱与 RAG：不再在这里从步骤快照灌。真相源（chapters/*.md、roles/*.md）
  // 一写入，book-content-sync 就从真相源同步——修订、编辑、改名之后同样生效。

  if (writes.length === 0) return;
  try {
    await mkdir(outlineDir, { recursive: true });
    await mkdir(join(storyDir, "roles", "主要角色"), { recursive: true });
    await mkdir(join(storyDir, "roles", "次要角色"), { recursive: true });
    const results = await Promise.allSettled(writes.map(write => write()));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    if (newlyProjected.length > 0) await writeFile(projectedPath, JSON.stringify(projected, null, 2), "utf-8");
    console.log(`[creation-loop] story outputs written for ${bookId} (${writes.length} files)`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`书稿产出保存失败：${message}`, { cause: error });
  }
}

/**
 * 卷与循环产出 → markdown(cycle_plan.md):卷目标/核心冲突 + 逐章章纲。
 * 结构容错:字段缺失时跳过,整份无内容返回空串(不落盘)。
 */
function renderCyclePlanOutput(output: Readonly<Record<string, unknown>>): string {
  const volumePlan = output.volumePlan as { cycles?: ReadonlyArray<Record<string, unknown>> } | undefined;
  if (volumePlan?.cycles?.length) return volumePlan.cycles.map(plan => renderCyclePlanOutput(plan)).join("\n\n");
  const readString = (value: unknown): string =>
    typeof value === "string" && value.trim() ? (value as string).trim() : "";
  const cycle = (output.cycle ?? {}) as Readonly<Record<string, unknown>>;
  const cycleTitle = readString(cycle.title);
  const cycleRange = readString(cycle.chapter_range);
  const cycleGoal = readString(cycle.cycle_goal);
  const coreConflict = readString(cycle.core_conflict);
  const targetWordCount = cycle.target_word_count;
  const lines: string[] = [];
  const header = ["# 卷与循环", cycleTitle ? `：${cycleTitle}` : "", cycleRange ? `（${cycleRange}）` : ""].join("");
  lines.push(header);
  if (typeof targetWordCount === "number") lines.push(`- 目标字数：${targetWordCount}`);
  if (cycleGoal) lines.push("", "## 卷目标", cycleGoal);
  if (coreConflict) lines.push("", "## 核心冲突", coreConflict);
  const chapters = Array.isArray(output.chapters) ? output.chapters as ReadonlyArray<Record<string, unknown>> : [];
  if (chapters.length > 0) {
    lines.push("", "## 章纲");
    for (const chapter of chapters) {
      const num = typeof chapter.chapter_num === "number" ? chapter.chapter_num : 0;
      const title = readString(chapter.title);
      const roleInCycle = readString(chapter.role_in_cycle);
      const summary = readString(chapter.summary);
      if (!title && !summary) continue;
      lines.push("", `### 第${num}章 ${title ?? ""}`, roleInCycle ? `- 定位：${roleInCycle}` : "");
      if (summary) lines.push(summary);
    }
  }
  return lines.join("\n").trim();
}

/*
 * book.json 里哪些 creationLoop.status 意味着「workflow 本该存在」。
 *
 * pending 尚未确认，不自动启动。starting 已确认，由恢复入口的跨进程锁
 * 区分仍在初始化和进程退出；其余已启动状态沿用既有恢复入口。
 */
const LOOP_STATUS_IMPLIES_WORKFLOW: ReadonlySet<string> = new Set([
  "starting", "running", "awaiting_review", "error", "paused", "stopped",
]);

/** 读 book.json 里持久化的 creationLoop.status；读不到返回 null。 */
async function readPersistedLoopStatus(projectRoot: string, bookId: string): Promise<string | null> {
  try {
    const row = await readBook(bookId).catch(() => null);
    const status = (row?.config as { creationLoop?: { status?: unknown } } | undefined)?.creationLoop?.status;
    return typeof status === "string" ? status : null;
  } catch {
    return null;
  }
}

export function createCreationLoopRuntime(options: CreationLoopRouteOptions): CreationLoopRuntime {
  // 与拆书共用同一套 Postgres 事件表 —— 原来两条链路各有一个本地 events.db，
  // 同一个「工作流」概念却存在两处，排查时要翻两个库。
  const eventStore = new PgWorkflowEventStore({ pool: requirePool() });
  /*
   * 产物进对象存储，键由 workflowId/stepId 拼出来，不再有「根目录」这回事。
   * 原来创作七步写 `.skoob/workflows/artifacts/`、拆书写 `.skoob/workflow-artifacts/`
   * ——同一个 ArtifactStore 两个根，同一个概念两处落地。
   */
  const artifactStore = new ArtifactStore();
  const handlers = {
    intent: createIntentHandler(),
    ...createFoundationHandlers(options.foundation, {
      ...(options.foundationEnhanceGraph
        ? { enhanceGraph: options.foundationEnhanceGraph }
        : {}),
    }),
    // 两种创作模式共用 CycleAgent：fast 保留六师、跳过仿真；simulate 增加仿真。
    ...createCyclePlanHandler(options.cycleAgent, {
      ...(options.foundationEnhanceGraph ? { enhanceGraph: options.foundationEnhanceGraph } : {}),
    }),
    ...createChapterWriteHandler(options.cycleAgent, {
      ...(options.foundationEnhanceGraph ? { enhanceGraph: options.foundationEnhanceGraph } : {}),
    }),
  };
  const executors = createCreationLoopExecutors(
    eventStore,
    handlers,
    options.runStep,
    readBookCreationThinking,
  );
  const harness = new WorkflowHarness({
    eventStore,
    artifactStore,
    executors,
    readExecutionModel: () => {
      const ownerId = currentIdentity().userId;
      const selected = executionModel(ownerId);
      return ownerId && selected ? { ownerId, ...selected } : undefined;
    },
  });
  const service = new CreationLoopService(harness, options.onStepConfirmed);
  const controls = createCreationLoopControls(service, options);
  const app = buildCreationLoopApp(
    service, options.broadcast, eventStore, options.projectRoot,
    options.storyDeps, options.onResume, options.recoverWorkflow, options.onPinModel, options.onAdopt, options.resolveExecutionModel, controls,
  );
  return { app, service, controls, pauseForTransfer: async (loopId: string) => {
    const current = await service.status(loopId, { view: "interaction" });
    if (current.status === "running" || current.status === "queued") await service.pause(loopId);
    advanceAborts.get(loopId)?.abort();
  } };
}

export interface AdoptOptions {
  /** 指定新的 loopId 重建流程（支线拉出 / 并入时用）；不传按书确定性生成，已有流程直接返回。 */
  readonly loopId?: string;
  /** 已有流程也重建：取消旧流程，换成 loopId 指定的新流程（支线并入后让正史从新的最后一章继续）。 */
  readonly replaceExisting?: boolean;
  /** 保留原书运行配置（策略 / 母本 / 图谱），见 readLegacyContinuation。 */
  readonly preserveRuntime?: boolean;
  readonly service?: string;
  readonly model?: string;
}

/**
 * 作品接续：把一本书已有的设定与章节零 token 搬进创作流程，停在下一章之前。
 * 老书接续（路由）、支线拉出、支线并入共用这一个。拿不到书锁返回 `{ busy: true }`。
 */
export async function adoptBook(
  service: CreationLoopService,
  broadcast: (event: string, payload: unknown) => void,
  onAdopt: NonNullable<CreationLoopRouteOptions["onAdopt"]>,
  bookId: string,
  options: AdoptOptions = {},
): Promise<{ loopId: string; snapshot: WorkflowSnapshot } | { busy: true }> {
  const lease = await pgBookLockBackend.acquire(bookId);
  if (!lease) return { busy: true };
  try {
    const fresh = await readBook(bookId);
    const loop = (fresh?.config as { creationLoop?: { loopId?: string; strategy?: string } })?.creationLoop;
    if (loop?.loopId && !options.replaceExisting) return { snapshot: await service.status(loop.loopId), loopId: loop.loopId };
    if (loop?.loopId && options.replaceExisting) {
      // 旧流程就此结束（事件保留可查）；新流程从并入后的最后一章继续。
      await service.cancel(loop.loopId).catch(() => undefined);
    }
    const loopId = options.loopId ?? `adopt-${createHash("sha256").update(bookId).digest("hex").slice(0, 24)}`;
    const input = await readLegacyContinuation(bookId, loopId, getBookPersistence(), { preserveRuntime: options.preserveRuntime === true });
    let snapshot: WorkflowSnapshot;
    try { snapshot = await service.status(loopId); }
    catch (error) {
      if (!(error instanceof Error) || !/Workflow .* not found/.test(error.message)) throw error;
      snapshot = await service.start(input);
    }
    await service.bindExecutionHost(loopId);
    if (snapshot.status === "failed") snapshot = await service.resume(loopId);
    // Only imported steps are runnable here. Never enter a missing step's LLM handler.
    const importedIds = new Set(buildCreationLoopPlan(input).steps.filter(step => step.input.restoredStep).map(step => step.id));
    let pendingImported = snapshot.steps.filter(s => s.status === "pending" && importedIds.has(s.id)).length;
    for (let n = 0; n < importedIds.size && pendingImported > 0; n++) {
      if (snapshot.status === "awaiting_review" || snapshot.status === "paused") break;
      snapshot = await service.runNext(loopId, { progressOnly: true });
      if (snapshot.status === "failed") throw new Error("已有档案导入失败，请重试。");
      pendingImported -= 1;
    }
    if (snapshot.status !== "awaiting_review") snapshot = await service.pause(loopId, { view: "workbench" });
    else snapshot = await service.status(loopId, { view: "workbench" });
    await onAdopt(bookId, { loopId, strategy: input.strategy === "simulate" ? "simulate" : "fast", status: snapshot.status === "awaiting_review" ? "awaiting_review" : "paused", instruction: input.inspiration,
      ...(options.service && options.model ? { service: options.service, model: options.model } : {}) });
    broadcast("creation-loop:advanced", { bookId, loopId, status: snapshot.status, snapshot });
    return { loopId, snapshot };
  } finally { await lease.release(); }
}

/** 稳定安全的 loopId(workflow id 限 ASCII;bookId 可含中文)。 */
export function creationLoopId(bookId: string): string {
  const safe = createHash("sha256").update(bookId).digest("hex").slice(0, 12);
  return `creation-${safe}-${Date.now()}`;
}

function buildCreationLoopApp(
  service: CreationLoopService,
  broadcast: (event: string, payload: unknown) => void,
  eventStore: PgWorkflowEventStore,
  projectRoot: string,
  storyDeps?: StoryWriteDeps,
  onResume?: (bookId: string, loopId: string) => void | Promise<void>,
  recoverWorkflow?: (bookId: string, loopId: string, view?: "interaction" | "workbench") => Promise<WorkflowSnapshot>,
  onPinModel?: (bookId: string, service: string, model: string) => Promise<void>,
  onAdopt?: CreationLoopRouteOptions["onAdopt"],
  resolveExecutionModel?: CreationLoopRouteOptions["resolveExecutionModel"],
  sharedControls?: CreationLoopControls,
): Hono {
  const app = new Hono();
  const controls = sharedControls ?? createCreationLoopControls(service, { projectRoot, broadcast, storyDeps, onResume });
  /** 能写这本书：发起人或共创者（共同拥有，见 book_member）。 */
  const ownsBook = async (bookId: string): Promise<boolean> =>
    canWriteBook(bookId, currentIdentity().userId).catch(() => false);

  // 注意:没有 /creation-loop/start 路由。启动七步循环的唯一入口是
  // server.ts 的 create_book 确认分支(service.start 内建调用)——它负责
  // 建书骨架、持久化 starting/推演中、落 transcript、迁移会话。
  // 再挂一个 HTTP start 会造出第二套入口与第二套持久化行为。

  app.get("/api/v1/books/:id/creation-preview", async c => {
    const bookId = c.req.param("id");
    if (!await ownsBook(bookId)) return c.json({error:"无权查看作品"},403);
    const stepId = c.req.query("stepId");
    if (stepId && !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(stepId)) return c.json({error:"无效创作步骤"},400);
    const preview = readCreationPreview(bookId,stepId,c.req.query("callId"),c.req.query("requestId"));
    if (stepId && c.req.query("textOnly") === "1") return c.json({preview: await preview});
    const [text, outline, activity] = await Promise.all([
      preview,
      getBookPersistence().readFile(bookId,".runtime/outline-build.json"),
      stepId ? getBookPersistence().readFile(bookId,`.runtime/creation-activity/${stepId}.json`) : Promise.resolve(null),
    ]);
    return c.json({preview:text,outline:outline ? JSON.parse(outline) : null,activity:activity ? JSON.parse(activity) : null});
  });

  // Adoption only: existing assets enter the same harness, without creating a second book.
  app.post("/api/v1/books/:id/creation-loop/adopt", async c => {
    const bookId = c.req.param("id");
    const record = await readBook(bookId);
    if (!record) return c.json({ error: "作品不存在" }, 404);
    if (!await ownsBook(bookId)) return c.json({ error: "无权接续此作品" }, 403);
    if (!onAdopt) return c.json({ error: "当前服务未接入作品接续" }, 503);
    const body = await c.req.json<{ service?: string; model?: string }>().catch(() => ({} as { service?: string; model?: string }));
    const result = await adoptBook(service, broadcast, onAdopt, bookId, {
      ...(typeof body.service === "string" && typeof body.model === "string" ? { service: body.service, model: body.model } : {}),
    });
    if ("busy" in result) return c.json({ error: "这本书正在写作或接续，请稍后重试。" }, 409);
    return c.json(result);
  });

  // 暂停:abort 正在跑的后台推进 + loop 落闸门态 paused(前端锁定,编排停)。
  app.post("/api/v1/books/:id/creation-loop/pause", async (c) => {
    const bookId = c.req.param("id");
    const body = (await c.req.json<{ loopId?: unknown }>().catch(() => ({}))) as { loopId?: unknown };
    const loopId = readLoopId(body.loopId);
    const snapshot = await controls.pause(bookId, loopId);
    return c.json({ snapshot });
  });

  /**
   * 工作台的「全自动运行」开关。
   *
   * 从首页搬过来的：那是**跑起来之后**才想改的事——审了两步觉得没问题，
   * 想让它一路跑完。放在首页等于要求用户在还没看过任何产出时就做这个决定。
   */
  app.get("/api/v1/books/:id/creation-loop/auto-run", async (c) => {
    const { userId } = currentIdentity();
    return c.json({ autoRun: await readAutoRun(userId, c.req.param("id")) });
  });

  app.put("/api/v1/books/:id/creation-loop/auto-run", async (c) => {
    const { userId } = currentIdentity();
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const bookId = c.req.param("id");
    type AutoRunBody = { autoRun?: unknown };
    const body = (await c.req.json<AutoRunBody>().catch(() => ({}))) as AutoRunBody;
    const on = body.autoRun === true;
    await writeAutoRun(userId, bookId, on);
    /*
     * 只记选择，不触发执行（用户裁决 2026-10-20）：自动/逐步是选项——打开开关
     * 不立刻放行当前闸门，由用户自己点「通过，继续」；之后的闸门才按开关自动过。
     */
    return c.json({ autoRun: on });
  });

  // 恢复:loop.resume + 重新自动推进。可选 service+model:换模型重试——
  // 校验临时选择后恢复，用户默认不变。
  app.post("/api/v1/books/:id/creation-loop/resume", async (c) => {
    const bookId = c.req.param("id");
    const body = (await c.req.json<{ loopId?: unknown; autoReview?: unknown; service?: unknown; model?: unknown }>().catch(() => ({}))) as { loopId?: unknown; autoReview?: unknown; service?: unknown; model?: unknown };
    const loopId = readLoopId(body.loopId);
    const autoReview = typeof body.autoReview === "boolean" ? body.autoReview : undefined;
    const pinService = typeof body.service === "string" ? body.service.trim() : "";
    const pinModel = typeof body.model === "string" ? body.model.trim() : "";
    if (pinService && pinModel) {
      try {
        await onPinModel?.(bookId, pinService, pinModel);
        console.log(`[creation-loop] resume selected execution model: ${bookId} → ${pinService}:${pinModel}`);
      } catch (error) {
        // 所选模型校验失败时停止恢复，直接报告原错误。
        return c.json({ error: `换模型失败:${error instanceof Error ? error.message : String(error)}` }, 500);
      }
    }
    const snapshot = await controls.resume(bookId, loopId, autoReview);
    return c.json({ snapshot });
  });

  /**
   * 重新生成任意一步(含已确认的历史步骤——「第 1 章重写」就走这条)。
   *
   * 驳回与重新生成是同一件事（service.rejectStep）：待确认、已确认、已打回、失败、作废的步骤都能带意见重做。
   * 设定步骤（意图卡/世界观/书名简介/大纲）重做会作废它后面的产出；重写第 1 章不作废第 2 章。
   * rejectStep 后 workflow 落 paused,交给 advanceInBackground(autoReview=false)重跑该步,停在确认门。
   *
   * 之前这个能力只以 Agent 工具(regenerate)的形式存在,只能在聊天里用自然语言
   * 触发;工作台没有入口,用户写到第 2 章就再也回不去第 1 章了。
   */
  app.post("/api/v1/books/:id/creation-loop/regenerate", async (c) => {
    const bookId = c.req.param("id");
    const body = (await c.req.json<{ loopId?: unknown; stepId?: unknown; feedback?: unknown; service?: unknown; model?: unknown }>()
      .catch(() => ({}))) as { loopId?: unknown; stepId?: unknown; feedback?: unknown; service?: unknown; model?: unknown };
    const loopId = readLoopId(body.loopId);
    const stepId = typeof body.stepId === "string" ? body.stepId.trim() : "";
    if (!stepId) return c.json({ error: "stepId is required" }, 400);
    const feedback = typeof body.feedback === "string" ? body.feedback.trim() : "";
    await assertPromptWorkflowOwner({ ownerId: currentIdentity().userId, bookId, loopId });
    const pinService = typeof body.service === "string" ? body.service.trim() : "";
    const pinModel = typeof body.model === "string" ? body.model.trim() : "";
    if (pinService && pinModel) {
      try {
        await onPinModel?.(bookId, pinService, pinModel);
      } catch (error) {
        return c.json({ error: `换模型失败:${error instanceof Error ? error.message : String(error)}` }, 400);
      }
    }
    await controls.persistRequestThinking(bookId);
    await recoverWorkflow?.(bookId, loopId, "interaction");
    // 与 resume 同理:仿真 hooks 是内存注册表,服务重启后丢失,不补注册则
    // 步骤仿真必达检查会抛「no hooks registered」,重跑必然失败。
    try {
      await onResume?.(bookId, loopId);
    } catch (error) {
      console.warn(`[creation-loop] regenerate hooks skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
    const ownerId = currentIdentity().userId;
    const priorStatus = await service.status(loopId, { view: "interaction" }).then((s) => s.status).catch(() => null);
    let snapshot: WorkflowSnapshot;
    try {
      snapshot = await service.rejectStep(loopId, stepId, feedback, { resultView: { view: "workbench" } });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
    broadcast("creation-loop:advanced", {
      bookId, loopId, status: snapshot.status, currentStepId: snapshot.currentStepId, snapshot,
    });
    // 重新生成的步骤默认自动确认生效（不再停在待审阅要求点「通过」）；若原任务处于暂停态则确认本步后保持暂停。
    advanceInBackground(
      bookId,
      loopId,
      service,
      broadcast,
      projectRoot,
      snapshot,
      async () => {
        const latest = await service.status(loopId, { view: "interaction" }).catch(() => null);
        if (latest?.currentStepId === stepId) return true;
        return readAutoRun(ownerId, bookId);
      },
      storyDeps,
      priorStatus === "paused" ? stepId : undefined,
    );
    return c.json({ snapshot });
  });

  app.get("/api/v1/books/:id/creation-loop-state", async (c) => {
    const bookId = c.req.param("id");
    const record = await readBook(bookId);
    if (!record) return c.json({ error: "作品不存在" }, 404);
    const config = record.config as {
      creationLoop?: { loopId?: string; status?: string; strategy?: string; pipelineState?: string; service?: string; model?: string };
      tianyanSimDir?: string; tianyanGraphId?: string;
    };
    const loop = config.creationLoop;
    let snapshot = null;
    if (loop?.loopId) {
      // 旁观者可读取已存在的快照，但不能让 GET 启动缺失 workflow 的重建副作用。
      const owner = await ownsBook(bookId);
      if (!owner) {
        try { snapshot = await service.status(loop.loopId, { view: "workbench" }); }
        catch { /* 缺失或不可读的 workflow 对旁观者保持为空。 */ }
        return c.json({
          title: record.title,
          loopId: loop.loopId, snapshot,
          strategy: loop.strategy ?? null, pipelineState: loop.pipelineState ?? null,
          hasSimulation: Boolean(config.tianyanSimDir || config.tianyanGraphId),
          executionModel: null,
        });
      }
      try { snapshot = await service.status(loop.loopId, { view: "workbench" }); }
      catch (error) {
        if (!(error instanceof Error) || !/Workflow.*not found/.test(error.message)) throw error;
        if (recoverWorkflow && LOOP_STATUS_IMPLIES_WORKFLOW.has(loop.status ?? "")) {
          try { snapshot = await recoverWorkflow(bookId, loop.loopId); }
          catch (recoveryError) {
            if (!(recoveryError instanceof ApiError) || recoveryError.code !== "CREATION_INITIALIZING") throw recoveryError;
          }
        }
      }
    }
    return c.json({
      title: record.title,
      loopId: loop?.loopId ?? null, snapshot: await withFoundationTruth(bookId, snapshot, record.title),
      strategy: loop?.strategy ?? null, pipelineState: loop?.pipelineState ?? null,
      hasSimulation: Boolean(config.tianyanSimDir || config.tianyanGraphId),
      executionModel: await resolveExecutionModel?.() ?? null,
    });
  });

  app.get("/api/v1/books/:id/creation-loop/:loopId", async (c) => {
    const bookId = c.req.param("id");
    const loopId = c.req.param("loopId");
    const record = await readBook(bookId);
    const boundLoopId = (record?.config.creationLoop as { loopId?: string } | undefined)?.loopId;
    if (!record || boundLoopId !== loopId) return c.json({ snapshot: null });
    const userId = currentIdentity().userId;
    const isOwner = await ownsBook(bookId);
    const canRead = isOwner || await canSpectateBook(bookId, userId);
    if (!canRead) return c.json({ snapshot: null });
    // 合法围观者只能读既有状态；workflow 缺失时不能触发恢复写。
    if (!isOwner) {
      try { return c.json({ snapshot: await service.status(loopId, { view: "workbench" }) }); }
      catch { return c.json({ snapshot: null }); }
    }
    try {
      // 必须 await：状态读取是异步的（事件日志在 Postgres）。少了它，
      // c.json 会把 Promise 序列化成 `{}`，前端拿到一个空 snapshot，
      // 而 try/catch 也拦不住随后的 rejection。
      return c.json({ snapshot: await withFoundationTruth(bookId, await service.status(loopId, { view: "workbench" }), record.title) });
    } catch (readError) {
      if (!(readError instanceof Error) || !/Workflow.*not found/.test(readError.message)) throw readError;
      // 已确认的初始化由 recoverWorkflow 内的跨进程锁保护；活跃执行不能被抢跑。
      const status = await readPersistedLoopStatus(projectRoot, bookId);
      if (!recoverWorkflow || !LOOP_STATUS_IMPLIES_WORKFLOW.has(status ?? "")) {
        return c.json({ snapshot: null });
      }
      try {
        console.warn(`[creation-loop] GET 命中缺失的 workflow(${loopId})，按 book.json 的 ${status} 重建`);
        return c.json({ snapshot: await recoverWorkflow(bookId, loopId) });
      } catch (error) {
        if (error instanceof ApiError && error.code === "CREATION_INITIALIZING") return c.json({ snapshot: null });
        throw error;
      }
    }
  });

  return app;
}

/** 书完成 → 天王模板基础:构建章节索引(TianwangNovelIndex——书内 story/index/)。 */
/**
 * 书完成 → 模板闭环:把随写书进程已入图的资产(章节索引 + 角色 + 正向大纲卷纲)
 * 蒸馏成二创小说 Skill(novel-source skill 落地 .skoob/skills,可查询原文证据——
 * 同人/魔改/续写/混改引用)。书写完即自动成模板,不再需要单独的"拆书"动作;
 * 下次启动注册时挂 NovelTemplate 图谱节点。
 * 注:写书产物是正向大纲,本函数以卷为单位组织,不复用拆书"逆向大纲"语义。
 */
/** 从写书产物组装统一书模板数据（写书 = 建模板，图谱数据即模板数据，不另造拆解报告）。 */
async function buildBookDataFromWrittenBook(bookId: string, projectRoot: string): Promise<BookTemplateData> {
  const bookDir = join(projectRoot, "books", bookId);
  const bookCfg = ((await readBook(bookId).catch(() => null))?.config ?? {}) as {
    title?: string; genre?: string; style?: BookStyle; tianyanGraphId?: string;
  };
  const graphId = bookCfg.tianyanGraphId ?? bookId;
  const index = TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
  const storyDir = join(bookDir, "story");
  const readStory = (p: string): Promise<string> => readFile(join(storyDir, p), "utf-8").catch(() => "");

  const synopsis = (await readStory("synopsis.md")).replace(/^#.*\n?/u, "").trim();
  const storyFrame = (await readStory("outline/story_frame.md")).trim();
  const bookRules = (await readStory("book_rules.md"))
    .split("\n").map((l) => l.replace(/^[-*]\s*/u, "").trim()).filter(Boolean);

  /**
   * 专家团 —— 写完的书要靠它成为可复用资产。
   *
   * 落盘记录**先过 normalizeAgentRecord 归一字段名再校验**：历史记录用的是
   * agent_type / plot_participation，直接 safeParse 会全军覆没（记忆猎手实测
   * 15 条命中 0 条），结果书写完了、模板发布了，专家团却是空的——
   * 与 AgentSync.load() 同一个病，这里是另一个读取点。
   */
  // Phase 1.4：改读 PG 名册。原来读 agent_cards.json，而 PG 才是画像的真相源；
  // 名册里还包含跨书复用与用户化身，模板里也该带上。
  const rawCards: ReadonlyArray<unknown> = (await listBookCast(bookId).catch(() => []))
    .map((a) => ({
      name: a.name, kind: a.kind,
      // 字段名沿用落盘记录的规范口径（下面还要过 normalizeAgentRecord）
      type: a.agentType,
      tier: a.tier,
      plot_weight: a.plotWeight,
      ...(a.profileExtra ?? {}),
      persona: a.persona,
      bio: a.bio,
      appearance: a.appearance,
      goal: a.goal,
      conflict: a.conflict,
      abilities: a.abilities,
      relationships: a.relationships,
      growth: a.growth,
      behavior: a.behavior,
      flow_tags: [...a.flowTags],
      // 角色在这本书里长出来的记忆与手段，随书模板进图谱：别的书引用这本书时角色带着来历。
      ...(() => { const memory = renderAgentMemoryDigest(digestFromCard(a), 1500); return memory ? { memory } : {}; })(),
    }));
  const agents: AgentCard[] = [];
  const incomplete: string[] = [];
  for (const card of rawCards) {
    const merged = { ...(card as Record<string, unknown>), ...normalizeAgentRecord(card) };
    const parsed = AgentCardSchema.safeParse(merged);
    if (parsed.success) agents.push(parsed.data);
    else if (merged.name) incomplete.push(String(merged.name));
  }
  if (incomplete.length > 0) {
    // 残缺档案不进模板（空壳智能体没有复用价值），但要说出来——
    // 静默丢弃会让用户以为这本书就这么几个智能体。
    console.warn(
      `[tianwang] ${bookId} 有 ${incomplete.length} 个智能体档案不完整，未进模板：`
      + `${incomplete.slice(0, 5).join("、")}${incomplete.length > 5 ? "…" : ""}`
      + `（可在「智能体」页一键补全）`,
    );
  }


  /**
   * 章节卡：写完的书有结算师逐章写的摘要（story/state/chapter_summaries.json），
   * 书 Skill 靠它让别的书引用时能按章查到发生了什么——以前这里给空数组，Skill 几乎是空壳。
   */
  const chapterCards = await (async () => {
    try {
      const raw = JSON.parse(await readStory("state/chapter_summaries.json") || "{}") as { rows?: ReadonlyArray<Record<string, unknown>> };
      return (raw.rows ?? []).flatMap((row) => {
        const number = Number(row.chapter);
        const text = (key: string) => (typeof row[key] === "string" ? (row[key] as string).trim() : "");
        const summary = text("events") || text("stateChanges");
        if (!Number.isInteger(number) || number <= 0 || !summary) return [];
        return [{
          number, title: text("title"), summary,
          events: text("events") ? [text("events")] : [],
          hooks: text("hookActivity") ? [text("hookActivity")] : [],
          rhythm: text("chapterType"),
        }];
      });
    } catch {
      return [];
    }
  })();

  const volumes = (index.volumes ?? []).map((v) => ({
    number: v.number, title: v.title, summary: v.summary, chapterStart: v.chapterStart, chapterEnd: v.chapterEnd,
  }));

  const genre = bookCfg.genre ?? "其他";
  return {
    origin: "written",
    /**
     * 章节卡取结算师的逐章摘要；逆向大纲是拆书特有的提炼、关系边由智能体档案的
     * relationships 字段承载，这两样写书路径不产出。
     * 显式给空数组而不是省略——省略会让"忘了填"和"确实没有"看起来一样。
     */
    chapterCards,
    outlines: [],
    relations: [],
    graphId,
    title: bookCfg.title ?? bookId,
    author: "本书作者",
    license: "owned",
    genre,
    synopsis,
    style: bookCfg.style ?? defaultBookStyle(genre),
    worldview: {
      era: "",
      setting: storyFrame || synopsis,
      socialOrder: "",
      powerSystem: "",
      coreConflict: "",
      hardRules: bookRules,
    },
    volumes,
    cycles: [],
    agents,
    settings: [],
    index,
  };
}

async function publishBookTemplateSkill(
  bookId: string,
  projectRoot: string,
  graphPort: BookTemplateGraphPort,
  /** 返回 skill id —— 调用方要拿它去归档对象存储。 */
): Promise<string> {
  const bookData = await buildBookDataFromWrittenBook(bookId, projectRoot);
  // 作者自己的书：归属作者、私有。以前不传属主，落成「公开 + 已审核」，谁都能选来当参考书。
  const owner = (await readBook(bookId).catch(() => null))?.ownerUserId ?? null;
  const publisher = new TianwangSkillPublisher({ projectRoot, creatorUserId: owner, visibility: "private" });
  const { skill } = await finalizeBookTemplate({ graphPort, publisher }, bookData, { kind: "book", id: bookId });
  // 境界天梯随书 Skill 沉淀：二创这本书时按模式继承（与拆书天梯师的产出同一字段）。
  const ladders = await readBookRealmLadders(bookId).catch(() => null);
  if (ladders && graphPort.writeRealmLadder) await graphPort.writeRealmLadder(bookData.graphId, ladders).catch(() => undefined);
  // 索引目录登记到书记录上：skill 只指向这条记录。
  await saveNovelLocator(buildBookLocator({
    bookId,
    indexRevision: skill.indexRevision,
    graphId: bookData.graphId,
    skill: skill.id,
  }));
  console.log(`[tianwang] book template skill published: ${skill.id} (${bookData.index.chapters.length} chapters)`);
  return skill.id;
}

async function buildBookIndexForTemplate(bookId: string, projectRoot: string): Promise<void> {
  const bookDir = join(projectRoot, "books", bookId);
  const chaptersDir = join(bookDir, "chapters");
  // 索引与章节都在真相源：注入门面读写，不落本机盘（以前默认写本机 story/index/）。
  const indexPath = join(bookDir, "story", "index", "tianwang-index.v2.json");
  const indexStore = new TianwangNovelIndexStore(bookDir, {
    readIndex: () => readFile(indexPath, "utf-8"),
    writeIndex: (json) => writeFile(indexPath, json, "utf-8"),
    readSource: (relPath) => readFile(join(bookDir, relPath), "utf-8"),
  });
  const bookCfg = ((await readBook(bookId).catch(() => null))?.config ?? {}) as { title?: string };
  const files = readdir(chaptersDir).catch(() => []) as Promise<string[]>;
  const names = (await files).filter((f) => f.endsWith(".md")).sort();
  if (names.length === 0) return;
  const chapters = [];
  for (const name of names) {
    const m = name.match(/^(\d+)_(.+)\.md$/);
    if (!m) continue;
    const num = Number(m[1]);
    const title = m[2] ?? `第${num}章`;
    const sourcePath = `chapters/${name}`;
    const content = await readFile(join(chaptersDir, name), "utf-8").catch(() => "");
    const sha = createHash("sha256").update(content).digest("hex");
    chapters.push({
      id: `chapter-${num}`,
      kind: "chapter",
      title,
      // 索引只存链接（原文位置 + 校验值）；章节摘要在图谱的章节卡上。
      summary: "",
      chapterNumber: num,
      page: num,
      sourcePath,
      startOffset: 0,
      endOffset: Math.max(1, content.length),
      contentSha256: sha,
    });
  }
  if (chapters.length === 0) return;
  const index = {
    schemaVersion: 2,
    bookId,
    title: bookCfg.title ?? bookId,
    builtAt: new Date().toISOString(),
    // 修订号 = 全部章节正文校验值的摘要：内容变了才变，skill / 索引目录据此对版本。
    // （原来是书号的前 16 位——schema 要 64 位 sha256，save 必抛，这条发布链从未走通。）
    sourceRevision: createHash("sha256").update(chapters.map((c) => `${c.chapterNumber}:${c.contentSha256}`).join("\n")).digest("hex"),
    chapters,
  };
  await indexStore.save(index as never);
  console.log(`[tianwang] book index built: ${bookId} (${chapters.length} chapters)`);
}


function readLoopId(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    // 空 loopId 是客户端缺陷,返回 400(而非 500,让前端可诊断)。
    throw new HTTPException(400, { message: "creation-loop loopId must be a non-empty string." });
  }
  return value.trim();
}

/** 同一 loop 的后台推进去重(避免并发 advance 造成版本冲突/回退)。 */
const inFlightAdvances = new Map<string, Promise<void>>();
// 推进句柄:loopId → AbortController(暂停/停止时 abort 正在跑的后台推进)。
const advanceAborts = new Map<string, AbortController>();
/**
 * 同一 loop 的 review 去重:双发时第二发直接 409,不去打一个已经不是
 * awaiting 的步骤(那会报「step is not awaiting review」,用户看到的是一个
 * 莫名其妙的错误,其实只是他把确认按钮点了两下)。
 *
 * review 不在本模块的路由里——它走 agent SSE 的 loop_review 意图,
 * 所以锁在这里定义、由 server.ts 取用。以前这个 Set 定义了却没人引用,
 * 双击确认一直是裸奔的。
 */
const inFlightReviews = new Set<string>();

/** 抢占一次 review;拿不到说明同一 loop 正在 review 中。 */
export function claimReview(loopId: string): boolean {
  if (inFlightReviews.has(loopId)) return false;
  inFlightReviews.add(loopId);
  return true;
}

/** 释放 review 锁。务必放在 finally 里——漏放会把这个 loop 永久锁死。 */
export function releaseReview(loopId: string): void {
  inFlightReviews.delete(loopId);
}

/** Every persisted transition increments the workflow version. */
function snapshotKey(snapshot: WorkflowSnapshot): string {
  return `${snapshot.workflowId}:${snapshot.version}`;
}

/**
 * 仿真 hooks 重挂器(server 启动时注入)。
 *
 * 注册表是模块级内存态,服务重启即清空;ensureLoopWorkflow/controls.resume
 * 会补挂,但 regenerate(重新生成)/rejectStep 后直接 advanceInBackground 的路径
 * 不经过它们——2026-10-15 实测:发版重启后第一次「重新生成」在章前仿真闸门
 * 报「no hooks registered」。所有推进入口统一在推进前重挂,幂等。
 */
let simulationHooksInstaller: ((bookId: string) => void) | undefined;
export function registerLoopSimulationHooksInstaller(install: (bookId: string) => void): void {
  simulationHooksInstaller = install;
}

/**
 * 后台推进 workflow,并在推进过程中持续把快照推给前端。
 *
 * 为什么需要它:单步 LLM(世界观/大纲/正文)可能跑数分钟。若 HTTP 侧
 * 同步 await service.advance,整段时间内前端拿不到任何 running 快照,
 * 于是输入框不进入「执行中/锁定」态、面板还显示「推进下一步」,
 * 用户重复点击就会触发并发 advance 并最终失败/回退。
 *
 * 做法:
 * 1. 先处理 rejected 步骤(projection 里 step.rejected → workflow paused),
 *    advance 语义 = 重新生成该步骤,所以先 resume 再推进。
 * 2. 步骤启动和落定时按版本广播进度，按本次确认的产出落盘。
 * 3. advance 落地后强制广播一次终态,succeeded 再补 creation-loop:completed。
 * 4. 异常统一广播 creation-loop:error,避免前端静默失败。
 *
 * 导出的原因:server.ts 的 create_book 确认分支(唯一启动入口)在
 * 自动确认意图卡后复用同一推进机制,保证两处行为一致。
 *
 * @param startingSnapshot 调用方已持有的当前快照,作为去重基线(可选)。
 */
export function advanceInBackground(
  bookId: string,
  loopId: string,
  service: CreationLoopService,
  broadcast: (event: string, payload: unknown) => void,
  projectRoot: string,
  startingSnapshot?: WorkflowSnapshot,
  /**
   * 要不要自动过闸门。
   *
   * **默认读这本书的「全自动运行」开关**，而且是每到一道闸门读一次——
   * 用户在工作台中途打开它立刻生效。写死成 false 的话，开关只能等下一次
   * 推进才起作用，而「下一次推进」正是要靠这个开关触发的。
   *
   * 身份在**调用的这一刻**取（那时还在请求的异步链上），之后的每次读取都
   * 用这个 userId——后台推进跑到一半时早已没有请求上下文了。
   */
  autoReview: boolean | (() => boolean | Promise<boolean>) = (() => {
    const userId = currentIdentity().userId;
    return () => readAutoRun(userId, bookId);
  })(),
  storyDeps?: StoryWriteDeps,
  stopAfterConfirmedStepId?: string,
): void {
  if (inFlightAdvances.has(loopId)) {
    // 已有后台推进在跑:忽略重复触发,让它自己把快照推完。
    console.warn(`[creation-loop] advance already running, skipped: ${loopId}`);
    return;
  }

  const ownerId = currentIdentity().userId;
  const requestedThinking = requestThinkingOverride();
  const startingVersion = startingSnapshot?.version;
  let lastKey = startingSnapshot ? snapshotKey(startingSnapshot) : "";
  // 后台推进的取消句柄:推进结束后 abort,断开 harness 上挂的 abort 监听,
  // 同时为后续「主动取消推进」留出接线点(service.advance 已尊重该 signal)。
  const bgAbort = new AbortController();
  advanceAborts.set(loopId, bgAbort);

  const emit = async (snapshot: WorkflowSnapshot, force = false, transition?: "started"): Promise<void> => {
    const key = snapshotKey(snapshot);
    if (!force && key === lastKey) return;
    const changed = key !== lastKey;
    lastKey = key;
    broadcast("creation-loop:advanced", {
      bookId, loopId, status: snapshot.status, currentStepId: snapshot.currentStepId,
      progress: snapshot, transition,
    });
    if (changed && storyDeps) await writeConfirmedOutputsToStory(projectRoot, bookId, snapshot, storyDeps, false);
  };

  const advancing = backgroundQueue.run(async () => {
    try {
      // 推进前重挂仿真 hooks(内存注册表随重启丢失;幂等,已挂则覆盖)。
      try { simulationHooksInstaller?.(bookId); }
      catch (error) { console.warn(`[creation-loop] simulation hooks re-register skipped: ${error instanceof Error ? error.message : String(error)}`); }
      // 失败/驳回后 workflow 处于 paused 或 failed(projection 语义);
      // advance 语义 = 重新生成该步骤:先 resume 再推进。
      if (storyDeps) await recoverStoryProjections(projectRoot, bookId, loopId, service, storyDeps);
      const current = await service.status(loopId, { view: "interaction" });
      if (current.status === "paused" || current.status === "failed") {
        if (startingVersion !== undefined && current.version !== startingVersion) { await emit(current, true); return; }
        await emit(await service.resume(loopId, { resultView: { view: "progress" } }));
      }
      let advanced = await withRequestThinkingOverride(requestedThinking, () => service.advance(loopId, {
        progressOnly: true, targetStepId: stopAfterConfirmedStepId,
        signal: bgAbort.signal,
        guard: stopAfterConfirmedStepId
          ? (snapshot) => {
              if (snapshot.steps.find((s) => s.id === stopAfterConfirmedStepId)?.status === "confirmed") {
                return { stop: true, reason: `regenerated step ${stopAfterConfirmedStepId} confirmed` };
              }
              return defaultAdvanceGuard(snapshot);
            }
          : defaultAdvanceGuard,
        onSnapshot: (snapshot, transition) => emit(snapshot, false, transition),
        ...(autoReview ? { autoReview: async () => {
          const requested = typeof autoReview === "function" ? await autoReview() : autoReview;
          return requested;
        } } : {}),
      }));
      if (stopAfterConfirmedStepId && advanced.status === "running"
        && advanced.steps.find((s) => s.id === stopAfterConfirmedStepId)?.status === "confirmed") {
        advanced = await service.pause(loopId, { view: "progress" });
      }
      await emit(advanced, true);
      if (advanced.status === "succeeded") {
        broadcast("creation-loop:completed", { bookId, loopId });
        // 全书写完 = 终态「已完结」：书状态自动翻 completed，作品库展示与二创搂取都按这个状态认。
        // 已是完结就幂等跳过；失败只告警，不挡下面的备份/成模板。
        void (async () => {
          const book = await readBook(bookId).catch(() => null);
          if (!book || book.status === "completed") return;
          await saveBook({ ...book.config, status: "completed" }, book.ownerUserId);
        })().catch((error) => {
          console.warn(`[creation-loop] ${bookId} 完结状态未写入: ${error instanceof Error ? error.message : String(error)}`);
        });
        // 书稿备份：正文、大纲、世界观这些**写出来就没法重建**的东西收进对象存储。
        // 此前书稿只存在本地磁盘，换机器/误删就没了。失败只告警，写书优先。
        void backupManuscript(projectRoot, bookId).catch(() => undefined);
        // 书完成 → 自动成模板:蒸馏二创小说 Skill 落地 .skoob/skills(书写完即模板,
        // 不再需要单独的拆书动作;下次启动注册挂 NovelTemplate 图谱节点)。
        void buildBookIndexForTemplate(bookId, projectRoot).then(async () => {
          // 聊天里确认最后一章、工厂建书等路径不传 storyDeps——以前在这里静默 return，书写完了却没成 Skill。
          const resolve = storyDeps ? () => storyDeps.getTianyanEngine() : templateEngineResolver ? () => templateEngineResolver!(bookId) : undefined;
          const engine = resolve ? await resolve().catch(() => undefined) : undefined;
          if (!engine) {
            console.warn(`[tianwang] ${bookId} 已写完，但拿不到图谱写入口，本书 Skill 未发布`);
            return;
          }
          const published = await publishBookTemplateSkill(bookId, projectRoot, {
            upsertBook: (data) => engine.graphBuilder.upsertBook(data),
            writeRealmLadder: async (graphId, ladders) => {
              await engine.neo4j?.executeWrite(
                `MATCH (g:Graph {graph_id: $graphId}) SET g.realm_ladder = $json, g.realm_ladder_state = 'ready', g.realm_ladder_at = datetime()`,
                { graphId, json: JSON.stringify(ladders) },
              );
            },
          });
          // 写完的书也会成模板——同样落对象存储，理由见 deconstruction-run 那处。
          void backupSkill(projectRoot, published).catch(() => undefined);
        }).catch((error) => {
          console.warn(`[tianwang] book template skill publish skipped: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } catch (error) {
      // Pause/cancel explicitly aborts this controller. A model deadline does
      // not: it must remain a real failure, with its original timeout reason.
      if (bgAbort.signal.aborted) return;
      // 另一条路径（审阅通过、聊天里的推进）已在推进同一工作流：让给它，不是失败。
      // 以前这里照样广播 error，书被标成出错，而下一步其实正常在跑（2026-09-24 08:54）。
      if (error instanceof WorkflowBusyError || (error instanceof Error && error.name === "WorkflowBusyError")) {
        console.log(`[creation-loop] background advance skipped, already advancing: ${loopId}`);
        return;
      }
      const message = error instanceof AdvanceIterationLimitError
        // 触顶 = 推不动的死循环被护栏拦下:必须广播,绝不让 promise 静默挂起。
        ? `creation-loop advance stalled after ${error.maxIterations} iterations; `
          + "the workflow never reached a terminal state. Original: "
          + error.message
        : error instanceof Error ? error.message : String(error);
      console.error(`[creation-loop] background advance failed: ${message}`);
      // 给人看的那句（结构化校验错误不再把一串 JSON 透传到聊天里）；原文留在日志。
      broadcast("creation-loop:error", { bookId, loopId, error: humanizeLoopError(message) });
    } finally {
      // 无论成功/失败/触顶都必须放行去重锁,否则二次点击被永久吃掉。
      inFlightAdvances.delete(loopId);
      advanceAborts.delete(loopId);
      bgAbort.abort();
    }
  }).catch((error: unknown) => {
    inFlightAdvances.delete(loopId);
    advanceAborts.delete(loopId);
    broadcast("creation-loop:error", { bookId, loopId, error: humanizeLoopError(error instanceof Error ? error.message : String(error)) });
  });
  inFlightAdvances.set(loopId, advancing);
}

/** 工作台看到的基础设定 = 生成读到的基础设定：已确认步骤的输出换成书稿真相源版本。 */
async function withFoundationTruth(bookId: string, snapshot: WorkflowSnapshot | null, title: string): Promise<WorkflowSnapshot | null> {
  if (!snapshot) return snapshot;
  return { ...snapshot, steps: await overlayFoundationTruth(bookId, snapshot.steps, "workbench", title) };
}

/**
 * 伏笔池纯文本 → 表格格式(前端 parsePendingHooks 解析用)。
 * 大纲产出的 pendingHooks 是行文本,转成 markdown 表:
 * | hook_id | 类型 | 备注 | 回收卷 | 核心 | 升级 |
 */
function toPendingHooksTable(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return raw;
  const rows = lines.map((line, index) => {
    const content = line.replace(/^[-*•]\s*/, "").trim();
    return `| H${index + 1} | 主线伏笔 | ${content.replace(/\|/g, "\\|")} | | 是 | 活跃 |`;
  });
  return [
    "| hook_id | 类型 | 备注 | 回收卷 | 核心 | 升级 |",
    "|---------|------|------|--------|------|------|",
    ...rows,
  ].join("\n");
}
