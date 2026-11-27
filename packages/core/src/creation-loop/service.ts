import { overlayFoundationTruth } from "./foundation-truth.js";
import { readTaskPromptReferences } from "./prompt-library.js";
import { createHash } from "node:crypto";
import { requestThinkingOverride, withRequestThinkingOverride } from "../llm/thinking-policy.js";
import type {
  PersistedWorkflowEvent,
  WorkflowReview,
  WorkflowSnapshot,
  WorkflowStepContext,
  WorkflowStatus,
  WorkflowStepExecutor,
  WorkflowStepResult,
} from "../workflow/contracts.js";
import type { PgWorkflowEventStore } from "../workflow/pg-event-store.js";
import type { WorkflowHarness, WorkflowRunOptions } from "../workflow/harness.js";
import { projectWorkflow } from "../workflow/projection.js";
import { abortableDelay } from "../utils/abortable-delay.js";
import {
  buildCreationLoopPlan,
  CREATION_LOOP_STEP_TYPES,
  type CreationLoopStartInput,
  type CreationLoopStepType,
} from "./model.js";

export interface CreationLoopStepExecution {
  readonly context: WorkflowStepContext;
  readonly input: Readonly<Record<string, unknown>>;
  readonly confirmedOutputs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly reviewFeedback?: string;
  readonly expertBotPrompt?: string;
  readonly retryPendingEffects?: boolean;
  /** 这一步上一次的产出（重新生成时在它的基础上改）。 */
  readonly previousOutput?: Readonly<Record<string, unknown>>;
}

export type CreationLoopStepHandler = (
  execution: CreationLoopStepExecution,
) => Promise<WorkflowStepResult>;

export type CreationLoopStepHandlers = {
  readonly [Type in CreationLoopStepType]: CreationLoopStepHandler;
};

/** Native execution adapter; fixed Plan order and workflow persistence stay in this service. */
export type CreationLoopStepRunner = (input: {
  type: CreationLoopStepType;
  execution: CreationLoopStepExecution;
  handler: CreationLoopStepHandler;
  generation: string;
  readPlan: () => Promise<WorkflowSnapshot>;
}) => Promise<WorkflowStepResult>;

export function createCreationLoopExecutors(
  eventStore: PgWorkflowEventStore,
  handlers: Partial<CreationLoopStepHandlers>,
  runStep?: CreationLoopStepRunner,
): ReadonlyArray<WorkflowStepExecutor> {
  return [
    ...CREATION_LOOP_STEP_TYPES.map((type) => {
      const handler = handlers[type];
      if (!handler) throw new Error(`Creation Loop requires a ${type} handler.`);
      return {
        type,
        version: 1,
        fingerprint(input: Readonly<Record<string, unknown>>) {
          return createHash("sha256").update(JSON.stringify(input)).digest("hex");
        },
        async execute(context: WorkflowStepContext, input: Readonly<Record<string, unknown>>) {
          const events = await eventStore.read(context.workflowId);
          // Provider/storage retries still import. Only an explicit rejection authorizes regeneration.
          const restored = input.restoredStep as { output: Record<string, unknown>; sourceFiles: string[] } | undefined;
          if (restored && !events.some(e => e.type === "step.rejected" && e.data.stepId === context.stepId)) {
            const output = { ...restored.output, restoredFromFiles: restored.sourceFiles };
            const artifact = await context.artifacts.write({
              workflowId: context.workflowId, stepId: context.stepId,
              artifactId: `${context.stepId}-result`, kind: "creation-loop-restored", schemaVersion: 1,
              relativePath: `${context.stepId}.json`, content: JSON.stringify(output),
            });
            return { artifacts: [artifact], output, usage: { tokens: 0, costUsd: 0 } };
          }
          const snapshot = projectWorkflow(events);
          const confirmedOutputs: Record<string, Readonly<Record<string, unknown>>> = {};
          // 基础设定以书稿真相源为准（作者在确认之后的编辑、改名要生效），没有才用步骤快照。
          const steps = await overlayFoundationTruth(typeof input.bookId === "string" ? input.bookId : "", snapshot.steps);
          for (const step of steps) {
            if (step.status === "confirmed" && step.output) confirmedOutputs[step.id] = step.output;
          }
          const reviewFeedback = latestReviewFeedback(events, context.stepId);
          const generation = [...events].reverse().find(event =>
            (event.type === "step.rejected" || event.type === "step.stale" || event.type === "step.revised")
              && event.data.stepId === context.stepId)?.id ?? `${context.workflowId}:initial`;
          // An explicit rejection starts a new outline generation, even with identical/empty feedback.
          // Event identity survives restarts and retries; attempt numbers do not identify a generation.
          const outlineGenerationRevision = type === "outline"
            ? [...events].reverse().find((event) => event.type === "step.rejected" && event.data.stepId === context.stepId)?.id ?? `${context.workflowId}:initial`
            : undefined;
          const chapterGenerationRevision = type === "chapter_write"
            ? [...events].reverse().find((event) => event.type === "step.rejected" && event.data.stepId === context.stepId)?.id ?? `${context.workflowId}:initial`
            : undefined;
          const { restoredStep: _restoredStep, ...rawInput } = input;
          // 意图卡以**已确认的最新一版**为准：作者重新生成过意图卡，后面每一步的创作灵感都要跟着变，
          // 不能继续用建书时冻结在计划里的原文。
          const handlerInput = type === "intent" ? rawInput : withConfirmedIntent(rawInput, confirmedOutputs.intent);
          // 上一次产出从事件里取：步骤开跑时投影会清掉它的 output。
          const previousOutput = [...events].reverse()
            .find((event) => event.type === "step.output-written" && event.data.stepId === context.stepId)
            ?.data.output as Readonly<Record<string, unknown>> | undefined;
          const taskRefs = typeof input.bookId === "string" ? await readTaskPromptReferences(input.bookId, `${context.workflowId}:${context.stepId}`) : undefined;
          const userTransition = type === "chapter_write"
            ? [...events].reverse().find(event => (event.type === "workflow.resumed" && event.data.source === "user")
              || (event.type === "step.rejected" && event.data.stepId === context.stepId))
            : undefined;
          const execution: CreationLoopStepExecution = {
            context,
            input: { ...handlerInput, ...(outlineGenerationRevision ? { outlineGenerationRevision } : {}), ...(chapterGenerationRevision ? { chapterGenerationRevision } : {}), ...(taskRefs ? { promptRefs: taskRefs } : {}), ...(restored?.output.priorChapterPlan ? { priorChapterPlan: restored.output.priorChapterPlan } : {}) },
            confirmedOutputs,
            ...(reviewFeedback ? { reviewFeedback } : {}),
            ...(userTransition?.type === "workflow.resumed" && userTransition.data.pendingEffectsStepId === context.stepId ? { retryPendingEffects: true } : {}),
            ...(previousOutput ? { previousOutput } : {}),
          };
          // The intent step is deterministic. The host can supply the writer Bot to the existing chapter session.
          const thinking = requestThinkingOverride() ?? (typeof input.thinking === "boolean" ? input.thinking : undefined);
          if (!runStep || type === "intent") return withRequestThinkingOverride(thinking, () => handler({
            ...execution, input: { ...execution.input, creationGenerationRevision: generation === `${context.workflowId}:initial` ? undefined : generation },
          }));
          return withRequestThinkingOverride(thinking, () => runStep({ type, execution, handler, generation,
            readPlan: async () => projectWorkflow(await eventStore.read(context.workflowId)) }));
        },
      };
    }),
    // 章节追加锚点:空操作 executor,立即完成,供 continuation 作为插入位置。
    {
      type: "anchor",
      version: 1,
      fingerprint(input) {
        return createHash("sha256").update(JSON.stringify(input)).digest("hex");
      },
      async execute() {
        return { artifacts: [], output: { anchored: true }, usage: { tokens: 0, costUsd: 0 } };
      },
    },
  ];
}

/** 建书前半段：意图卡 → 世界观 → 书名简介 → 大纲。任何一步重做，后面都要重来。 */
const FOUNDATION_STEPS = new Set(["intent", "worldview", "title_synopsis", "outline"]);

function withConfirmedIntent(
  input: Readonly<Record<string, unknown>>,
  intentOutput: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  const intent = intentOutput?.intent as { title?: unknown; instruction?: unknown; coreConflict?: unknown } | undefined;
  const instruction = typeof intent?.instruction === "string" ? intent.instruction.trim() : "";
  if (!instruction) return input;
  const card = (input.intentCard ?? {}) as Record<string, unknown>;
  return {
    ...input,
    inspiration: instruction,
    intentCard: {
      ...card,
      instruction,
      ...(typeof intent?.title === "string" && intent.title.trim() ? { title: intent.title.trim() } : {}),
      ...(typeof intent?.coreConflict === "string" && intent.coreConflict.trim() ? { coreConflict: intent.coreConflict.trim() } : {}),
    },
  };
}

export function latestReviewFeedback(
  events: ReadonlyArray<PersistedWorkflowEvent>,
  stepId: string,
): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.data.stepId !== stepId) continue;
    if (event.type === "step.confirmed") return undefined;
    if (event.type === "step.rejected" && typeof event.data.feedback === "string") return event.data.feedback.trim() || undefined;
  }
  return undefined;
}

/**
 * 终态 / 闸门态列表(真源)。
 *
 * - 终态:succeeded / failed / cancelled
 * - 闸门态:paused / awaiting_review(等人工介入,继续 runNext 只会抛错空转)
 *
 * 以数组形式导出是为了给前端做「同源核对」:客户端不能 import 本包
 * (会把 node:crypto 带进浏览器打包),只能各自持有一份字符串列表,
 * 由 studio 的防漂移测试断言两份内容相等。
 * 见 studio/src/pages/creation-loop-ui-state.ts 的
 * `CREATION_LOOP_STOP_STATUSES`。
 */
export const ADVANCE_STOP_STATUS_LIST: ReadonlyArray<WorkflowStatus> = [
  "succeeded",
  "failed",
  "cancelled",
  "paused",
  "awaiting_review",
];

/**
 * 终态 / 闸门态集合:命中即停止推进。
 *
 * 从 {@link ADVANCE_STOP_STATUS_LIST} 派生,保证只有一份字面量。
 */
export const ADVANCE_STOP_STATUSES: ReadonlySet<WorkflowStatus> = new Set<WorkflowStatus>(
  ADVANCE_STOP_STATUS_LIST,
);

/** advance 的停止谓词:返回 `stop: true` 时立即结束推进并返回当前快照。 */
export type AdvanceGuard = (snapshot: WorkflowSnapshot) => {
  readonly stop: boolean;
  readonly reason?: string;
};

/** 默认停止谓词:命中终态/闸门态即停。 */
export const defaultAdvanceGuard: AdvanceGuard = (snapshot) => {
  if (ADVANCE_STOP_STATUSES.has(snapshot.status)) {
    return { stop: true, reason: snapshot.status };
  }
  return { stop: false };
};

/** advance 被上层 signal 取消时抛出(区别于步骤自身失败)。 */
export class CreationLoopAbortError extends Error {
  readonly code = "CREATION_LOOP_ABORTED";
  readonly loopId: string;

  constructor(loopId: string, cause?: unknown) {
    super(
      `Creation Loop ${loopId} advance was aborted by the caller.`,
      ...(cause === undefined ? [] : [{ cause }]),
    );
    this.name = "CreationLoopAbortError";
    this.loopId = loopId;
  }
}

/**
 * advance 触顶硬上限时抛出。
 *
 * 语义:workflow 长时间停在 queued/running 却推不动(典型为某步失败后状态
 * 未落到终态),旧实现会无上限重跑 runNext 形成死循环——现在改为如实抛错,
 * 让调用方广播失败而不是把 CPU/额度烧光。
 */
export class AdvanceIterationLimitError extends Error {
  readonly code = "CREATION_LOOP_ADVANCE_ITERATION_LIMIT";
  readonly loopId: string;
  readonly maxIterations: number;

  constructor(loopId: string, maxIterations: number) {
    super(
      `Creation Loop ${loopId} advance exceeded ${maxIterations} iterations without reaching a terminal state. ` +
      "This is an iteration-budget guard, not a workflow failure. Call advance again to continue progressing if the workflow is still runnable.",
    );
    this.name = "AdvanceIterationLimitError";
    this.loopId = loopId;
    this.maxIterations = maxIterations;
  }
}

/** advance 的执行选项；默认按 Plan 推进到完成、审阅或用户停止。 */
export interface CreationLoopAdvanceOptions extends WorkflowRunOptions {
  /** 调用方显式指定的单次推进预算；默认持续执行既定 Plan，不按步数截停。 */
  readonly maxIterations?: number;
  /** 自定义停止谓词,默认 {@link defaultAdvanceGuard}。 */
  readonly guard?: AdvanceGuard;
  /**
   * P1-12 正文节奏:autoReview 为真时遇 awaiting_review 步骤自动确认继续
   * （「下一轮」= 一次推进整个循环,不逐章人工确认;终态仍停）。
   *
   * 可以传**函数**：那样每到一道闸门都重新问一次，用户在工作台中途打开
   * 「全自动」立刻就生效。传布尔值等于在推进开始时把答案冻住——那时用户
   * 还没做这个决定，开关就只能等下一次推进才起作用。
   */
  readonly autoReview?: boolean | (() => boolean | Promise<boolean>);
  readonly onSnapshot?: (snapshot: WorkflowSnapshot) => void | Promise<void>;
}

export class CreationLoopService {
  private readonly harness: WorkflowHarness;
  private readonly onStepConfirmed:
    ((input: {
      loopId: string; stepId: string; stepType: string; bookId: string;
      /** 该步骤的产出。副作用往往需要它——落盘是**更晚**的事，别指望读到文件。 */
      output: Readonly<Record<string, unknown>> | null;
    }) => void) | undefined;

  /**
   * @param onStepConfirmed 某一步**变成 confirmed** 时回调一次（不阻塞推进）。
   *
   * 为什么按快照比对，而不是挂在 `review()` 上：
   * 一个步骤有三种变 confirmed 的方式——
   *   1. 人点确认       → `review(decision:"confirm")`
   *   2. autoReview     → advance 内部替人调 `review()`
   *   3. **全自动模式**  → `approvalPolicy:"auto"` 让每一步 `requiresReview:false`，
   *                        步骤在 harness 里直接从 running 变 confirmed，
   *                        `review()` 一次都不会被调用
   * 挂在 review 上只覆盖前两种。「世界观确认后跑天衍流水线」曾经挂在第 1 种
   * 上，于是全自动跑完整本书、图谱里没有一个实体、没有一份画像，
   * 每个 chapter_plan 还要白等十分钟再靠补跑兜底。
   *
   * 比对快照覆盖全部三种：谁把它变成 confirmed 的不重要，变了就通知。
   */
  constructor(
    harness: WorkflowHarness,
    onStepConfirmed?: (input: {
      loopId: string; stepId: string; stepType: string; bookId: string;
      output: Readonly<Record<string, unknown>> | null;
    }) => void,
  ) {
    this.harness = harness;
    this.onStepConfirmed = onStepConfirmed;
  }

  /*
   * loopId → bookId。WorkflowSnapshot 里没有 bookId（它是通用工作流契约，
   * 不认识「书」这个概念），而 review 的回调方需要知道是哪本书。
   * start() 是唯一同时握着两者的地方，在这儿记下来。
   * 服务重启后这张表是空的——studio 侧的 ensureLoopWorkflow 会重新 start，
   * 顺带把它填回来。
   */
  private readonly bookIdByLoop = new Map<string, string>();

  /** 编剧室闸门（多人共创），见 {@link setGatePolicy}。 */
  private gatePolicy: CreationLoopGatePolicy | null = null;

  /**
   * 挂上编剧室闸门（多人共创 3b，docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步）。
   *
   * 所有确认 / 打回最终都经过 {@link review} / {@link rejectStep}（界面按钮、聊天工具、
   * autoReview、重新生成），在这里收口一次就不会漏。策略返回 `deferred` 时什么都不推进，
   * 原样返回当前快照——例如主笔的确认改为「提交编剧室、开异议窗口」。
   * 编剧室定案后回写时带 `{ source: "room" }`，不再过闸。
   */
  setGatePolicy(policy: CreationLoopGatePolicy | null): void {
    this.gatePolicy = policy;
  }

  private async gate(loopId: string, stepId: string, decision: "confirm" | "reject", feedback: string, options?: CreationLoopReviewOptions): Promise<boolean> {
    if (!this.gatePolicy || options?.source === "room") return true;
    const verdict = await this.gatePolicy({ loopId, bookId: this.bookIdByLoop.get(loopId) ?? null, stepId, decision, feedback });
    return verdict === "proceed";
  }

  /*
   * 每个 loop 已经通知过的步骤 id。
   *
   * 第一次见到某个 loop 时**只登记、不通知**——服务重启后重建工作流，
   * 那些早就确认过的步骤不该再触发一轮副作用（天衍流水线会重跑一遍）。
   */
  private readonly notifiedByLoop = new Map<string, Set<string>>();

  private notifyConfirmed(loopId: string, snapshot: WorkflowSnapshot): WorkflowSnapshot {
    if (!this.onStepConfirmed) return snapshot;
    const confirmed = (snapshot.steps ?? []).filter((s) => s.status === "confirmed");
    const seen = this.notifiedByLoop.get(loopId);
    if (!seen) {
      // 首次观测：登记现状，不回调。
      this.notifiedByLoop.set(loopId, new Set(confirmed.map((s) => s.id)));
      return snapshot;
    }
    for (const step of confirmed) {
      if (seen.has(step.id)) continue;
      if (step.output?.restoredFromFiles) { seen.add(step.id); continue; }
      seen.add(step.id);
      // 回调里抛错不能把推进带崩——这一步在 harness 里已经落定了。
      try {
        this.onStepConfirmed({
          loopId, stepId: step.id,
          stepType: step.type ?? step.id.split("-")[0] ?? step.id,
          bookId: this.bookIdByLoop.get(loopId) ?? "",
          output: step.output ?? null,
        });
      } catch (error) {
        console.warn(`[creation-loop] onStepConfirmed 回调失败（不影响推进）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return snapshot;
  }

  async start(input: CreationLoopStartInput): Promise<WorkflowSnapshot> {
    this.bookIdByLoop.set(input.loopId, input.bookId);
    const snapshot = await this.harness.start(buildCreationLoopPlan(input));
    // 新 loop：登记空现状，之后每一步确认都会通知。
    this.notifiedByLoop.set(input.loopId, new Set(
      (snapshot.steps ?? []).filter((s) => s.status === "confirmed").map((s) => s.id),
    ));
    return snapshot;
  }

  async status(loopId: string): Promise<WorkflowSnapshot> {
    return this.harness.status(loopId);
  }

  async runNext(loopId: string, options?: WorkflowRunOptions): Promise<WorkflowSnapshot> {
    return this.notifyConfirmed(loopId, await this.harness.runNext(loopId, options));
  }

  /** Execute the existing Plan in order, yielding between steps for pause/cancel.
   * The default has no step-count ceiling. Explicit caller budgets remain supported.
   */
  async advance(loopId: string, options?: CreationLoopAdvanceOptions): Promise<WorkflowSnapshot> {
    const maxIterations = options?.maxIterations ?? Infinity;
    if (maxIterations !== Infinity && (!Number.isInteger(maxIterations) || maxIterations <= 0)) {
      throw new Error("Creation Loop advance maxIterations must be a positive integer.");
    }
    const guard = options?.guard ?? defaultAdvanceGuard;
    /** 每到闸门重新问一次；传布尔值时就是个常量答案。 */
    const wantsAutoReview = async (): Promise<boolean> => {
      const v = options?.autoReview;
      if (typeof v === "function") {
        // 读不到偏好时按「不自动」处理：宁可停下等人，也不要替人一路跑完。
        return await Promise.resolve(v()).catch(() => false);
      }
      return v === true;
    };
    const signal = options?.signal;
    let snapshot = await this.status(loopId);
    await options?.onSnapshot?.(snapshot);
    for (let iteration = 0; iteration < maxIterations; iteration += 1) {
      if (signal?.aborted) throw await this.abortAdvance(loopId, signal.reason);
      const guarded = guard(snapshot);
      if (guarded.stop) {
        // P1-12:autoReview 时 awaiting_review 步骤自动确认继续(下一轮批量推进),
        // 终态(failed/cancelled/succeeded)仍停。
        if (snapshot.status === "awaiting_review" && snapshot.currentStepId && await wantsAutoReview()) {
          const before = snapshot.currentStepId;
          await this.review(loopId, snapshot.currentStepId, { decision: "confirm" });
          snapshot = await this.status(loopId);
          await options?.onSnapshot?.(snapshot);
          // 编剧室把确认改成了「提交评审」：闸门还停在同一步，交给编剧室，不要原地打转。
          if (snapshot.status === "awaiting_review" && snapshot.currentStepId === before) return snapshot;
          if (guard(snapshot).stop && snapshot.status !== "awaiting_review") return snapshot;
          continue;
        }
        return snapshot;
      }
      if (snapshot.status !== "queued" && snapshot.status !== "running") return snapshot;
      try {
        // 轻退避:让出事件循环,使 abort / pause / cancel 与状态轮询有机会插入。
        await abortableDelay(0, signal);
        snapshot = await this.runNext(loopId, { signal, onSnapshot: options?.onSnapshot });
        await options?.onSnapshot?.(snapshot);
      } catch (error) {
        // 让步/单步因外部取消而抛错:同样先落 cancelled,再转抛统一的中断错误。
        // 非取消导致的失败原样抛出,不掩盖真实原因。
        if (signal?.aborted) throw await this.abortAdvance(loopId, signal.reason ?? error);
        throw error;
      }
    }
    throw new AdvanceIterationLimitError(loopId, maxIterations);
  }

  /**
   * 取消收口:把 workflow 落到 `cancelled` 终态,并构造统一的中断错误。
   *
   * `harness.cancel` 已终态(succeeded/cancelled)时是幂等空操作;
   * workflow 不存在等异常一律吞掉——取消是尽力而为,绝不能用它的错误
   * 覆盖掉「调用方主动取消」这个真实原因。
   */
  private async abortAdvance(loopId: string, reason: unknown): Promise<CreationLoopAbortError> {
    try {
      if ((await this.status(loopId)).status !== "paused") await this.harness.cancel(loopId);
    } catch {
      // 已终态 / 事件流不可写:忽略,仍如实抛出中断错误。
    }
    return new CreationLoopAbortError(loopId, reason);
  }

  async pause(loopId: string): Promise<WorkflowSnapshot> {
    return this.harness.pause(loopId);
  }

  async bindExecutionHost(workflowId: string): Promise<void> {
    await this.harness.bindExecutionHost(workflowId);
  }

  async resume(loopId: string, options?: { source?: "user" | "automatic"; pendingEffectsStepId?: string }): Promise<WorkflowSnapshot> {
    return this.harness.resume(loopId, options);
  }


  async review(loopId: string, stepId: string, review: WorkflowReview, options?: CreationLoopReviewOptions): Promise<WorkflowSnapshot> {
    // 驳回只有一种：和「重新生成」同一条路径（任何可重做的状态都接受，设定步骤作废后面的产出）。
    if (review.decision === "reject") return this.rejectStep(loopId, stepId, review.feedback ?? "", options);
    if (!await this.gate(loopId, stepId, "confirm", review.feedback ?? "", options)) return this.status(loopId);
    return this.notifyConfirmed(loopId, await this.harness.review(loopId, stepId, review));
  }

  async revise(loopId: string, stepId: string, sourceDigest: string): Promise<WorkflowSnapshot> {
    return this.harness.revise(loopId, stepId, sourceDigest);
  }

  /** 驳回 / 重新生成（界面按钮、聊天工具、确认门共用这一个）——标 rejected，设定步骤再作废后面的产出。 */
  async rejectStep(loopId: string, stepId: string, feedback: string, options?: CreationLoopReviewOptions): Promise<WorkflowSnapshot> {
    if (!await this.gate(loopId, stepId, "reject", feedback, options)) return this.status(loopId);
    // 前面的设定步骤重新生成，后面基于旧设定的产出全部作废，按流程从这一步重新往下走。
    // 章节不在此列：重写第 1 章不作废第 2 章（章节有自己的修订链路）。
    return this.harness.rejectStep(loopId, stepId, feedback, {
      staleDownstream: FOUNDATION_STEPS.has(stepId), restartFailedAtVersion: options?.restartFailedAtVersion,
    });
  }

  async cancel(loopId: string): Promise<WorkflowSnapshot> {
    return this.harness.cancel(loopId);
  }
}

/** 确认 / 打回的来源。编剧室定案回写时为 `room`，不再过编剧室闸门。 */
export interface CreationLoopReviewOptions {
  readonly source?: "room";
  readonly restartFailedAtVersion?: number;
}

/**
 * 编剧室闸门策略：`proceed` 照常执行；`deferred` 不推进（已交给编剧室）。
 * 拒绝（比如非当值主笔）时直接抛错，错误原样返回给调用方。
 */
export type CreationLoopGatePolicy = (input: {
  readonly loopId: string;
  /** 进程内记得的书 id；服务重启后可能为空，策略自己按 loopId 兜底查。 */
  readonly bookId: string | null;
  readonly stepId: string;
  readonly decision: "confirm" | "reject";
  readonly feedback: string;
}) => Promise<"proceed" | "deferred">;
