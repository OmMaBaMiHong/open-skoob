import { withCostContext } from "../llm/cost-context.js";
import { isTianwangAnalysisAccountError } from "./deconstructor.js";

/**
 * 纯瞬时的渠道故障（429/5xx/网络抖动）。真实案例（2026-10-28 吞噬星空）：
 * 免费渠道单账号被上游限流 5 秒，窗口内的调用被网关回 503，脉络师原本
 * attempts=1，一个 5 秒抖动直接打断 1545 章的全书拆解。执行锁丢失、暂停、
 * 计费/鉴权边界不在其列——那些重试无意义或有害。
 */
const TRANSIENT_CHANNEL_ERROR = /timeout|timed?[\s-]*out|econn|socket|network|fetch\s*failed|429|rate[\s-]*limit|5\d{2}|限流|超时|网络|稍后重试|temporarily\s+unavailable/iu;
const NON_RETRYABLE_ERROR = /lock_lost/iu;
/**
 * 拆书编排器 —— 让七师真正按顺序跑起来。
 *
 * 在这个模块之前，`masters.ts` 里的七师、18 道门禁、`deconstruction-state.ts`
 * 的状态机、`deconstruction-audit.ts` 的验收师**全都写好了，但没有任何东西
 * 把它们串起来**。实际在跑的还是老的 `workflow.ts`：它按步骤类型编排，
 * 图谱写在倒数第二步，而且只在最后验一次。
 *
 * 结果有实测数据：
 *   《苟在初圣魔门当人材》1440 章、353 步全绿、workflow succeeded，
 *   图谱里 Entity 0 个、关系边 0 条、Graph 节点 0 个。
 *   《红楼抄家后》同样：Chunk 1022、Chapter 174，Entity 0。
 *   两本书的角色其实都抽出来了（红楼 18 个：朱慈、林黛玉、薛宝钗…），
 *   只是躺在产物文件里，从没进过图谱。
 *
 * 这个编排器改的是**失败模式**，不只是顺序：
 *
 *   老流程   跑几小时 → 全绿 → 最后发现什么都没进库
 *   新流程   每位师傅做完 → 立刻回读数据库数一遍 → 不合格当场停
 *
 * 两条硬规矩：
 *
 *   1. **图谱前置。** 本体师排在第 3 位（archivist → cartographer →
 *      ontologist），在任何内容工作之前就把 Graph 节点、受控词表、卷骨架、
 *      章骨架立起来。后面每一位师傅都是往这个骨架里**填**，而不是最后
 *      再拼一个。图谱建不起来就直接停——没有骨架，后面填的东西无处可落，
 *      那正是前两次拆书「全绿但空库」的根因。
 *
 *   2. **门禁判据只来自回读。** 每位师傅做完，重新去 Neo4j / Postgres /
 *      对象存储数一遍，拿真实数字跑 `runMasterGates`。一条都不采信师傅的
 *      自述返回值——「我抽了 18 个角色」和「库里真有 18 个 Entity」是两回事，
 *      前两次拆书栽的就是这个。
 *
 * 本模块**不做具体的活**：抽实体、建图谱、生成档案都由调用方通过 `handlers`
 * 注入（studio 侧接真实的 Neo4j / LLM）。这里只管顺序、门禁、进度、失败策略。
 * 这样它是纯的、可单测的——不需要起数据库就能验证「门禁不过会不会真的停」。
 */
import {
  DECONSTRUCTION_MASTERS,
  runMasterGates,
  auditDeconstruction,
  describeFailure,
  type DeconstructionFacts,
  type DeconstructionMaster,
  type DeconstructionMasterId,
  type DeconstructionStage,
  type GateResult,
  type AuditReport,
} from "./masters.js";
import type { WorkflowUsage } from "../workflow/contracts.js";

/** 能被 `advanceStage` 接受的阶段（终态由 fail/complete 单独写）。 */
export type AdvanceableStage = Exclude<DeconstructionStage, "pending" | "ready" | "failed">;

/**
 * 状态机端口。
 *
 * 对应 `@skoob/core/db` 的 `deconstruction-state`，这里用接口隔开，
 * 单测时塞个假的就能跑，不用连 Postgres。
 */
export interface DeconstructionStatePort {
  advanceStage(input: {
    readonly slug: string;
    readonly stage: AdvanceableStage;
    readonly done?: number;
    readonly total?: number;
  }): Promise<void>;
  reportStageProgress(slug: string, done: number, total: number): Promise<void>;
  /** 档案生成等贵价调用的 token/成本入账（增量累加）。 */
  reportUsage(slug: string, usage: WorkflowUsage): Promise<void>;
  failDeconstruction(input: {
    readonly slug: string;
    readonly stage: DeconstructionStage;
    readonly reason: string;
    readonly report?: AuditReport;
  }): Promise<void>;
  completeDeconstruction(input: {
    readonly slug: string;
    readonly report: AuditReport;
    readonly agentCount: number;
    readonly graphId: string;
    readonly sourceBlobKey: string;
  }): Promise<void>;
  /**
   * 部分范围的终点：只拆了前 N 章时停在这里（已暂停，可续拆）。
   * 验收与发布是全本的事——部分书转了 ready，既骗用户又堵死续拆
   * （同 id 重发 skill 撞不可变冲突）。
   */
  pausePartialDeconstruction(input: {
    readonly slug: string;
    readonly scopeChapters: number;
    readonly bookChapters: number;
    readonly agentCount: number;
  }): Promise<void>;
}

/** 一位师傅干活时能用的上下文。 */
export interface MasterContext {
  readonly resumeStage?: string | null;
  readonly slug: string;
  readonly title: string;
  /** 当前这位师傅。 */
  readonly master: DeconstructionMaster;
  /** 第几次尝试（retry-then-stop 时会是 2）。 */
  readonly attempt: number;
  /**
   * 报告阶段内进度。拆 1440 章时高频调用——前端要看得到 856/1440，
   * 而不是一个转了两小时的圈。
   */
  report(done: number, total: number): Promise<void>;
  /** 贵价调用（如档案生成）的 usage 入账。 */
  reportUsage(usage: WorkflowUsage): Promise<void>;
  /**
   * 进入本师傅名下的下一个阶段（设定师有 extracting → profiling 两阶段）。
   * 只能进本师傅 `stages` 里声明过的阶段，越界直接抛——
   * 阶段乱跳会让前端进度条倒退，也会让门禁对不上号。
   */
  enterStage(stage: AdvanceableStage): Promise<void>;
  /**
   * 该停了吗 —— 跑批的师傅每批查一次。
   *
   * 纪事师拆 1440 章要几十分钟，不查的话「暂停」得等这一整关跑完才生效，
   * 那就不叫暂停了。
   */
  shouldStop(): Promise<boolean>;
}

export type MasterHandler = (ctx: MasterContext) => Promise<void>;

export interface DeconstructionEvent {
  readonly kind:
    | "master.started" | "master.passed" | "master.gate-failed"
    | "master.retrying" | "run.succeeded" | "run.failed" | "run.paused";
  readonly master?: DeconstructionMasterId;
  readonly stage?: DeconstructionStage;
  readonly message: string;
  readonly gates?: ReadonlyArray<GateResult>;
}

export interface RunDeconstructionInput {
  /** 调用方已校验来源和范围；仅跳过门禁复核通过的前序关卡。 */
  readonly resumeFromStage?: string;
  readonly slug: string;
  readonly title: string;
  /** 图谱 id。本体师建的就是它，验收通过时要写进 book_catalog。 */
  readonly graphId: string;
  /** 母本在对象存储里的 key，溯源链的最后一跳。 */
  readonly sourceBlobKey: string;
  /**
   * 每位师傅具体干什么。没注册的师傅视为**空操作**——它的门禁照样跑。
   *
   * 这是有意的：一位师傅没实现，就应该在它自己的门禁上现原形
   * （「图谱节点数 期望 1 实际 0」），而不是被悄悄跳过、留到最后
   * 由验收师报一个看不出源头的错。
   */
  readonly handlers: Readonly<Partial<Record<DeconstructionMasterId, MasterHandler>>>;
  readonly state: DeconstructionStatePort;
  /** 回读三处事实源。每关跑完调一次——这是门禁的唯一判据来源。 */
  collectFacts(slug: string): Promise<DeconstructionFacts>;
  /**
   * 总验收失败时的回滚补偿。验收师可能已经发布了 skill / 登记了模板，
   * 验收不过就必须撤下来，不能让半成品资产留在库里。
   */
  readonly rollback?: {
    unpublishSkill(input: { readonly slug: string; readonly graphId: string }): Promise<void>;
    unregisterAsset(input: { readonly slug: string; readonly graphId: string }): Promise<void>;
  };
  readonly onEvent?: (event: DeconstructionEvent) => void;
  /** `retry-then-stop` 的师傅最多试几次。默认 2。 */
  readonly maxAttempts?: number;
  /**
   * 本次拆解的范围。scopeChapters < bookChapters = 部分拆解（chapterLimit）：
   * 六位师傅跑完就停成「已暂停」，不进验收师——验收、发布、转 ready
   * 都是全本拆完才发生的事。
   */
  readonly scope?: { readonly scopeChapters: number; readonly bookChapters: number };
  /**
   * 该停了吗 —— 每位师傅之间查一次，师傅内部也可以自己查（纪事师每批查）。
   *
   * 用轮询而不是 AbortSignal：暂停请求来自另一个 HTTP 请求、可能还是另一个进程，
   * 内存里的 signal 传不过去。查一次数据库很便宜，而拆书本身是小时级的。
   */
  readonly shouldStop?: () => Promise<boolean>;
}

export interface DeconstructionRunResult {
  readonly slug: string;
  readonly ok: boolean;
  /** 被叫停而中止（不是失败——进度都在，续跑即可）。 */
  readonly stopped?: boolean;
  /** 部分范围拆完而停（chapterLimit）——不是失败，也不是全书拆完。 */
  readonly partial?: boolean;
  /** 跑到哪一关（失败时是卡住的那一关）。 */
  readonly stage: DeconstructionStage;
  readonly failedMaster?: DeconstructionMasterId;
  readonly reason?: string;
  /** 最终验收报告，只有走到验收师才有。 */
  readonly report?: AuditReport;
}

/** 验收师之外的六位——它们按 position 顺序跑，验收师最后单独处理。 */
function workingMasters(): ReadonlyArray<DeconstructionMaster> {
  return DECONSTRUCTION_MASTERS.filter((m) => m.id !== "auditor");
}

function masterForStageName(stage: DeconstructionStage): string {
  return DECONSTRUCTION_MASTERS.find((m) => m.stages.includes(stage))?.name ?? stage;
}

function firstAdvanceable(master: DeconstructionMaster): AdvanceableStage {
  const stage = master.stages.find(
    (s): s is AdvanceableStage => s !== "pending" && s !== "ready" && s !== "failed",
  );
  if (!stage) throw new Error(`Master ${master.id} has no advanceable stage`);
  return stage;
}

/**
 * 跑完整条拆书流水线。
 *
 * 不抛异常——失败通过返回值和 `failDeconstruction` 表达。拆书是长流程，
 * 调用方需要的是「卡在哪一关、为什么」，不是一个冒到顶上的堆栈。
 */
export async function runDeconstruction(
  input: RunDeconstructionInput,
): Promise<DeconstructionRunResult> {
  const { slug, title, graphId, sourceBlobKey, handlers, state, collectFacts, onEvent } = input;
  const maxAttempts = Math.max(1, input.maxAttempts ?? 2);
  const emit = (event: DeconstructionEvent): void => { onEvent?.(event); };

  /** 停在哪一关就记在哪一关——续跑时从这里接着来。 */
  const stopNow = async (stage: DeconstructionStage): Promise<DeconstructionRunResult> => {
    emit({
      kind: "run.paused", stage,
      message: `已在「${masterForStageName(stage)}」这一关暂停，进度已保留`,
    });
    return { slug, ok: false, stopped: true, stage, reason: "已暂停" };
  };

  const resumeMaster = DECONSTRUCTION_MASTERS.find(m => m.stages.some(s => s === input.resumeFromStage));
  const resumeValid = Boolean(resumeMaster);
  for (const master of workingMasters()) {
    const entryStage = firstAdvanceable(master);

    // 每位师傅之前查一次：暂停不打断正在跑的那一关，但不会再往下开新的一关。
    if (await input.shouldStop?.()) return stopNow(entryStage);
    if (resumeValid && resumeMaster && DECONSTRUCTION_MASTERS.indexOf(master) < DECONSTRUCTION_MASTERS.indexOf(resumeMaster)) {
      const gates = runMasterGates(master.id, await collectFacts(slug));
      if (gates.every(g => g.ok || g.severity !== "hard")) {
        emit({kind:"master.passed",master:master.id,stage:entryStage,gates,message:`「${master.name}」已有产物复核通过，继续下一步`});
        continue;
      }
      emit({kind:"master.retrying",master:master.id,stage:entryStage,gates,
        message:`「${master.name}」仍有产物待补，补齐本环节后继续；其他已完成环节保留`});
    }
    // Weaver's failed analysis units recover inside Pi. Never replay the whole
    // master after an account/pause/executor boundary exits that native session.
    const attempts = master.id !== "weaver" && master.onFail === "retry-then-stop" ? maxAttempts : 1;
    let lastGates: ReadonlyArray<GateResult> = [];

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      emit({
        kind: attempt === 1 ? "master.started" : "master.retrying",
        master: master.id, stage: entryStage,
        message: attempt === 1
          ? `「${master.name}」开始：${master.duty}`
          : `「${master.name}」第 ${attempt} 次尝试`,
      });

      await state.advanceStage({ slug, stage: entryStage });

      let currentStage: AdvanceableStage = entryStage;
      const ctx: MasterContext = {
        resumeStage: resumeValid ? input.resumeFromStage ?? null : null,
        slug, title, master, attempt,
        report: (done, total) => state.reportStageProgress(slug, done, total),
        reportUsage: (usage) => state.reportUsage(slug, usage),
        shouldStop: async () => (await input.shouldStop?.()) === true,
        enterStage: async (stage) => {
          if (!master.stages.includes(stage)) {
            throw new Error(
              `Master ${master.id} cannot enter stage ${stage}; declared: ${master.stages.join(",")}`,
            );
          }
          currentStage = stage;
          await state.advanceStage({ slug, stage });
        },
      };

      // 内容缺项可保存；实际调用/持久化错误不能由已有计数掩盖。
      let thrown: string | null = null;
      let accountError = false;
      const runHandler = async () => {
        await withCostContext({ stage: () => currentStage }, () => (handlers[master.id] ?? (async () => undefined))(ctx));
      };
      if (master.id === "weaver") {
        // 脉络师 attempts=1 是为了不做暂停/锁边界后的整师重放；但纯瞬时的
        // 渠道抖动（限流窗口 5 秒的 503）值得原地退避重试——已保存的单元
        // 缓存命中不重复花钱，重试只是把没做完的做完。有界：两次，5s/10s。
        for (let transientAttempt = 0; ; transientAttempt += 1) {
          try { await runHandler(); break; }
          catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            accountError = isTianwangAnalysisAccountError(error);
            const retryable = transientAttempt < 2
              && !accountError
              && TRANSIENT_CHANNEL_ERROR.test(message)
              && !NON_RETRYABLE_ERROR.test(message)
              && !(await input.shouldStop?.());
            if (!retryable) { thrown = message; break; }
            const waitMs = 5000 * (transientAttempt + 1);
            emit({ kind: "master.retrying", master: master.id, stage: currentStage,
              message: `「${master.name}」渠道瞬时故障（${message.slice(0, 80)}），${waitMs / 1000} 秒后第 ${transientAttempt + 1}/2 次原地重试；已保存内容保留` });
            await new Promise(resolve => setTimeout(resolve, waitMs));
          }
        }
      } else {
        try { await runHandler(); }
        catch (error) {
          thrown = error instanceof Error ? error.message : String(error);
          accountError = isTianwangAnalysisAccountError(error);
        }
      }

      /*
       * 师傅跑完先问一句「是不是被叫停了」，再判门禁。
       *
       * 顺序反了就会把暂停判成失败：纪事师收到暂停会在 90/174 处提前返回，
       * 这时候「章纲已落库」门禁当然不过（90≠174），于是一次正常的暂停被写成
       * 「失败于纪事师」。暂停不是失败——进度都在，续跑就接着走。
       */
      if (await input.shouldStop?.()) return stopNow(currentStage);

      const facts = await collectFacts(slug);
      const gates = runMasterGates(master.id, facts);
      lastGates = gates;
      const hardFailures = gates.filter((g) => !g.ok && g.severity === "hard");

      if (hardFailures.length === 0 && !thrown) {
        emit({ kind: "master.passed", master: master.id, stage: currentStage, gates,
          message: `「${master.name}」通过（${gates.length} 道保存检查）` });
        break;
      }

      emit({
        kind: "master.gate-failed", master: master.id, stage: currentStage, gates,
        message: `「${master.name}」门禁未过：${hardFailures[0]?.title ?? thrown}`,
      });

      /*
       * 自动补跑只留给「执行中断」——续着把没做完的做完，缓存命中不重复花钱。
       * 师傅完整跑完后门禁仍不过，是对**已有产物**的判定：重跑只是把已经存在
       * 的东西再买一遍（1018 女巫书事故：判死触发的整轮重跑烧完用户月额度）。
       * 直接判失败、产物保留，续跑时按已有产物复核，缺什么补什么。
       */
      if (accountError || attempt >= attempts || !thrown) {
        // 失败项**逐条**写清楚,并把整份门禁结果一起落 audit_report——
        // 排查时能直接看到每一道门的期望/实际,不必去翻早就滚掉的日志。
        const incomplete = hardFailures
          .map((f) => `${f.title}——期望 ${f.expected}，实际 ${f.actual}`)
          .join("；");
        const reason = thrown
          ? `「${master.name}」执行中断：${thrown}。已产出内容保留${incomplete ? `；尚未完成：${incomplete}` : "；当前环节待续跑"}`
          : `失败于「${master.name}」：${incomplete}`;
        await state.failDeconstruction({
          slug, stage: currentStage, reason,
          report: {
            slug, passed: false, hardFailures,
            softWarnings: gates.filter((g) => !g.ok && g.severity === "soft"),
            results: gates,
          },
        });
        emit({ kind: "run.failed", master: master.id, stage: currentStage, gates, message: reason });
        return { slug, ok: false, stage: currentStage, failedMaster: master.id, reason };
      }
    }

    void lastGates;
  }

  /*
   * 部分拆解（chapterLimit）：六位师傅把本次范围拆完就停，不进验收师。
   *
   * 验收师做的是全本的事——总验收、发布 skill、登记模板、转 ready。
   * 只拆了前 N 章的书走那一套，等于把 10/1440 当成 100% 发布出去，
   * 还把续拆堵死（全本拆完后同 id 重发会撞不可变 skill 冲突）。
   * 停成「已暂停」：进度与产物都在图谱里，续拆从下一章接着来。
   */
  const partial = input.scope && input.scope.scopeChapters < input.scope.bookChapters
    ? input.scope
    : null;
  if (partial) {
    if (await input.shouldStop?.()) return stopNow("profiling");
    const facts = await collectFacts(slug);
    await state.pausePartialDeconstruction({
      slug,
      scopeChapters: partial.scopeChapters,
      bookChapters: partial.bookChapters,
      agentCount: facts.entityNodes,
    });
    const message =
      `本次范围拆完：前 ${partial.scopeChapters}/${partial.bookChapters} 章，`
      + `图谱里已有 ${facts.entityNodes} 个实体。验收与发布留到全本拆完，`
      + `续拆从第 ${partial.scopeChapters + 1} 章接着来。`;
    emit({ kind: "run.succeeded", master: "loremaster", stage: "profiling", message });
    return { slug, ok: true, stopped: true, stage: "profiling", reason: message, partial: true };
  }

  if (await input.shouldStop?.()) return stopNow("auditing");

  /* ── 验收师：总验收，通过才发布、才转 ready ── */
  const auditor = DECONSTRUCTION_MASTERS.find((m) => m.id === "auditor")!;
  emit({ kind: "master.started", master: "auditor", stage: "auditing", message: `「${auditor.name}」开始总验收` });
  await state.advanceStage({ slug, stage: "auditing" });

  let auditThrew: string | null = null;
  try {
    await (handlers.auditor ?? (async () => undefined))({
      slug, title, master: auditor, attempt: 1,
      report: (done, total) => state.reportStageProgress(slug, done, total),
      reportUsage: (usage) => state.reportUsage(slug, usage),
      shouldStop: async () => (await input.shouldStop?.()) === true,
      enterStage: async (stage) => { await state.advanceStage({ slug, stage }); },
    });
  } catch (error) {
    auditThrew = error instanceof Error ? error.message : String(error);
  }

  if (await input.shouldStop?.()) return stopNow("auditing");
  const finalFacts = await collectFacts(slug);
  const audit = auditDeconstruction(finalFacts);
  const report = auditThrew ? { ...audit, passed: false } : audit;

  if (!report.passed || auditThrew) {
    const reason = describeFailure(report) + (auditThrew ? `；验收时报错：${auditThrew}` : "");
    /*
     * 验收师可能已经把 skill 发布出去、把模板登记进库——验收不过就必须回滚，
     * 否则缺失来源或未保存的产物会以已完成身份留在库里。
     * 回滚失败只告警，不掩盖原来的验收失败原因。
     */
    if (input.rollback) {
      await Promise.all([
        input.rollback.unpublishSkill({ slug, graphId }),
        input.rollback.unregisterAsset({ slug, graphId }),
      ]).catch((error: unknown) => {
        console.warn(
          `[拆书·验收] ${slug}：发布回滚失败（验收仍判失败）——`
          + `${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    await state.failDeconstruction({ slug, stage: "auditing", reason, report });
    emit({ kind: "run.failed", master: "auditor", stage: "auditing", gates: report.results, message: reason });
    return { slug, ok: false, stage: "auditing", failedMaster: "auditor", reason, report };
  }

  await state.completeDeconstruction({
    // The registry can retain historical alias cards; the current book count is its saved profiles.
    slug, report, agentCount: finalFacts.completeProfiles, graphId, sourceBlobKey,
  });
  emit({
    kind: "run.succeeded", master: "auditor", stage: "ready", gates: report.results,
    message: `拆书完成：${finalFacts.entityNodes} 个实体、${finalFacts.entityRelationEdges} 条关系边`,
  });
  return { slug, ok: true, stage: "ready", report };
}
