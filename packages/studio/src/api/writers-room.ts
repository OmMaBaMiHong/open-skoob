/**
 * 编剧室（多人共创 3b）——把「轮值主笔 + 默许通过 / 表决」接到创作循环的闸门上。
 * 设计见 docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步；规则纯函数在 core cocreation/rules.ts。
 *
 * 只对多于一个写作者（发起人 + 共创者）的书生效；个人创作的书一切照旧。
 *
 *   闸门策略（挂在 CreationLoopService.setGatePolicy，所有确认 / 打回入口都经过它）：
 *     - 确认：只有当值主笔能提交；提交 = 开异议窗口（不推进），编剧室里留言。
 *     - 打回 / 重新生成：只有当值主笔能做（重写自己的稿子）；若已提交评审则撤回。
 *   生成触发：推进 / 续跑 / 重新生成只有当值主笔能触发（assertCanDrive），钱也记在主笔身上。
 *   到期扫描（每 30 秒）：异议窗口 / 表决窗口到期的评审按规则定案；定案后以主笔身份回写创作循环
 *     ——通过 = 确认进正史并落盘；打回 = 带上反对理由让主笔重写。**通过后不自动续写**，
 *     等下一单元的主笔来点推进（生成只由主笔触发）。
 */
import type { Hono } from "hono";
import type { CreationLoopGatePolicy, CreationLoopService, GateReview, WorkflowSnapshot } from "@skoob/core";
import {
  activeGateReview, addProposal, advanceGateReview, bookWriters, castGateVote, listDueGateReviews, listGateReviews,
  listOpenProposals, listUnappliedGateReviews, markGateReviewApplied, needsRoomGate, openGateReview, penHolderOf,
  readGateReview, readRoomSettings, resolveProposals, saveRoomSettings, setPenOverride, withdrawGateReview,
} from "@skoob/core";
import { bookRole, queryStrict, readBook } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { isSafeBookId } from "./safety.js";
import { ApiError } from "./errors.js";
import { displayName, postRoomNote } from "./book-member-routes.js";

export interface WritersRoomDeps {
  readonly service: CreationLoopService;
  readonly broadcast: (event: string, data: unknown) => void;
  /** 闸门确认后的收尾（落盘等），与人点确认同一份。 */
  readonly afterConfirmed: (bookId: string, loopId: string, stepId: string, snapshot: WorkflowSnapshot) => Promise<void>;
  readonly runAsUser: <T>(userId: string, fn: () => Promise<T>) => Promise<T>;
  readonly currentUserId: () => string | null;
  /**
   * 支线并入正史（评审 stepId 形如 `merge:<支线书 id>`）定案通过后的执行。
   * 以提交人（支线作者）身份调用；返回给编剧室的说明文字。
   */
  readonly applyMerge?: (review: GateReview) => Promise<string>;
  /** 搭在同一个定时扫描上的其他到期处理（全员确认卡过期）。 */
  readonly onTick?: () => Promise<void>;
}

/** 支线并入正史的评审单元：`merge:<支线书 id>`。 */
export const MERGE_STEP_PREFIX = "merge:";

/** 一个闸门属于哪个轮值单元。 */
export interface RoomUnit {
  readonly unitKey: string;
  readonly unitIndex: number;
  readonly label: string;
}

const SETTING_LABELS: Readonly<Record<string, string>> = {
  intent: "意图卡", worldview: "世界观", title_synopsis: "书名与简介", outline: "全书大纲", anchor: "续写锚点",
};

function stepLabel(stepId: string): string {
  if (stepId.startsWith(MERGE_STEP_PREFIX)) return `支线「${stepId.slice(MERGE_STEP_PREFIX.length)}」并入正史`;
  const write = /^chapter_write-(\d+)$/u.exec(stepId);
  if (write) return `第 ${write[1]} 章正文`;
  const plan = /^chapter_plan-(\d+)$/u.exec(stepId);
  if (plan) return `第 ${plan[1]} 章起的卷纲`;
  return SETTING_LABELS[stepId] ?? stepId;
}

function hhmm(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function createWritersRoom(deps: WritersRoomDeps) {
  const { service, broadcast } = deps;
  const note = (bookId: string, content: string) => postRoomNote(bookId, content, broadcast).catch(() => undefined);
  const notifyChanged = (bookId: string) => broadcast("room:gate", { bookId });

  const resolveBookId = async (loopId: string, hint: string | null): Promise<string | null> => {
    if (hint) return hint;
    const rows = await queryStrict<{ book_id: string | null }>(`SELECT book_id FROM workflow_streams WHERE workflow_id = $1`, [loopId]).catch(() => []);
    return rows[0]?.book_id ?? null;
  };

  /**
   * 闸门 → 轮值单元。按章轮值：第 N 章正文与从第 N 章起的卷纲都归第 N 章的主笔。
   * 按卷轮值：第几个卷纲（chapter_plan）就是第几卷。设定步骤（世界观、大纲……）归第一位写作者（发起人）。
   */
  const unitOf = async (bookId: string, loopId: string, stepId: string): Promise<RoomUnit> => {
    const label = stepLabel(stepId);
    const chapter = Number(/^chapter_(?:write|plan)-(\d+)$/u.exec(stepId)?.[1] ?? NaN);
    if (!Number.isFinite(chapter)) return { unitKey: "", unitIndex: 1, label };
    const settings = await readRoomSettings(bookId);
    if (settings.rotationUnit === "chapter") return { unitKey: `chapter:${chapter}`, unitIndex: chapter, label };
    const rows = await queryStrict<{ count: number }>(
      `SELECT count(*)::int AS count FROM workflow_steps WHERE workflow_id=$1 AND type='chapter_plan'
         AND substring(step_id from '^chapter_plan-([0-9]+)$')::numeric <= $2`, [loopId, chapter]);
    const volume = Math.max(1, rows[0]?.count ?? 0);
    return { unitKey: `volume:${volume}`, unitIndex: volume, label };
  };

  const notPenHolder = async (penHolder: string, unit: RoomUnit): Promise<never> => {
    throw new ApiError(403, "NOT_PEN_HOLDER",
      `「${unit.label}」的当值主笔是 ${await displayName(penHolder)}。你可以在编剧室里提案、反对或投票。`);
  };

  const gatePolicy: CreationLoopGatePolicy = async (input) => {
    // 意图卡由系统在建书 / 重建时自动确认，锚点不产出内容：都不进编剧室。
    if (input.stepId === "intent" || input.stepId === "anchor") return "proceed";
    const bookId = await resolveBookId(input.loopId, input.bookId);
    if (!bookId) return "proceed";
    const writers = await bookWriters(bookId);
    if (!needsRoomGate(writers)) return "proceed";
    const actor = deps.currentUserId();
    const unit = await unitOf(bookId, input.loopId, input.stepId);
    const penHolder = await penHolderOf(bookId, unit.unitKey, unit.unitIndex) ?? writers[0]!;
    if (actor !== penHolder) return notPenHolder(penHolder, unit);

    if (input.decision === "reject") {
      // 主笔重写自己的稿子不用表决；已经提交的评审就此撤回。
      const withdrawn = await withdrawGateReview(bookId, input.loopId, input.stepId, "主笔撤回重写");
      if (withdrawn) {
        await note(bookId, `${await displayName(penHolder)} 撤回了「${unit.label}」的提交，重新写。`);
        notifyChanged(bookId);
      }
      return "proceed";
    }

    const existing = await activeGateReview(bookId, input.loopId, input.stepId);
    const review = existing ?? await openGateReview({
      bookId, loopId: input.loopId, stepId: input.stepId, unitKey: unit.unitKey, penHolder, feedback: input.feedback,
    });
    if (!existing) {
      await note(bookId, `${await displayName(penHolder)} 把「${unit.label}」提交到闸门。${hhmm(review.objectionDeadline)} 前没人反对就进正史；有异议请在编剧室里投反对并写理由。`);
      notifyChanged(bookId);
    }
    return "deferred";
  };

  /**
   * 推进 / 续跑 / 重新生成之前：多写作者的书只有当值主笔能触发生成。
   * 当前单元 = 停着的闸门，或者下一个还没定的步骤。
   */
  const roomPosition = async (loopId: string) => (await queryStrict<{
    current_step_id: string | null; next_step_id: string | null; status: string;
  }>(`SELECT s.current_step_id, s.status,
            (SELECT step_id FROM workflow_steps WHERE workflow_id=s.workflow_id
               AND step_id <> 'anchor' AND status NOT IN ('confirmed', 'cancelled') ORDER BY ordinal LIMIT 1) AS next_step_id
       FROM workflow_streams s WHERE s.workflow_id=$1`, [loopId]))[0];
  const assertCanDrive = async (bookId: string, userId: string | null): Promise<void> => {
    const writers = await bookWriters(bookId).catch(() => []);
    if (!needsRoomGate(writers)) return;
    const loopId = ((await readBook(bookId).catch(() => null))?.config.creationLoop as { loopId?: string } | undefined)?.loopId;
    if (!loopId) return;
    const position = await roomPosition(loopId);
    const stepId = position?.current_step_id ?? position?.next_step_id;
    if (!stepId) return;
    const unit = await unitOf(bookId, loopId, stepId);
    const penHolder = await penHolderOf(bookId, unit.unitKey, unit.unitIndex) ?? writers[0]!;
    if (userId !== penHolder) await notPenHolder(penHolder, unit);
  };

  /** 当前单元的主笔与要交给生成的提案（主笔生成时读）。 */
  const proposalsFor = async (bookId: string, stepId: string): Promise<string> => {
    const writers = await bookWriters(bookId).catch(() => []);
    if (!needsRoomGate(writers)) return "";
    const loopId = ((await readBook(bookId).catch(() => null))?.config.creationLoop as { loopId?: string } | undefined)?.loopId ?? "";
    const unit = await unitOf(bookId, loopId, stepId);
    const proposals = await listOpenProposals(bookId, unit.unitKey).catch(() => []);
    if (proposals.length === 0) return "";
    const lines = await Promise.all(proposals.map(async (p) => `- ${await displayName(p.authorUserId)}：${p.content}`));
    return ["编剧室里其他共创者的提案（参考，不必全采纳；与已定正史冲突时以正史为准）：", ...lines].join("\n");
  };

  /** 定案后回写创作循环（以主笔身份）。 */
  const apply = async (review: GateReview): Promise<void> => {
    if (!await markGateReviewApplied(review.id)) return;
    const unit = await unitOf(review.bookId, review.loopId, review.stepId);
    if (review.stepId.startsWith(MERGE_STEP_PREFIX)) {
      // 支线并入：通过就执行合并；打回就留着支线（仍是全体资产，可以继续写、再提）。
      if (review.status === "passed" && deps.applyMerge) {
        try {
          const done = await deps.runAsUser(review.penHolder, () => deps.applyMerge!(review));
          await note(review.bookId, `「${unit.label}」通过（${review.decisionReason}）。${done}`);
        } catch (error) {
          await note(review.bookId, `「${unit.label}」通过了，但合并没能完成：${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        await note(review.bookId, `「${unit.label}」没有通过（${review.decisionReason}），支线保留为平行线。`);
      }
      notifyChanged(review.bookId);
      return;
    }
    try {
      await deps.runAsUser(review.penHolder, async () => {
        if (review.status === "passed") {
          const snapshot = await service.review(review.loopId, review.stepId, { decision: "confirm" }, { source: "room", resultView: { view: "progress", targetStepId: review.stepId } });
          await deps.afterConfirmed(review.bookId, review.loopId, review.stepId, snapshot);
          const adopted = await listOpenProposals(review.bookId, review.unitKey).catch(() => []);
          await resolveProposals(review.bookId, adopted.filter((p) => p.unitKey === review.unitKey).map((p) => p.id), "adopted").catch(() => undefined);
          broadcast("creation-loop:reviewed", { bookId: review.bookId, loopId: review.loopId, stepId: review.stepId, decision: "confirm", snapshot: await service.status(review.loopId, { view: "workbench" }) });
        } else {
          const reasons = review.votes.filter((v) => v.choice === "reject" && v.reason).map((v) => v.reason!);
          const feedback = [review.feedback, ...reasons].filter(Boolean).join("\n");
          const snapshot = await service.rejectStep(review.loopId, review.stepId, feedback, { source: "room", resultView: { view: "workbench" } });
          broadcast("creation-loop:reviewed", { bookId: review.bookId, loopId: review.loopId, stepId: review.stepId, decision: "reject", snapshot });
        }
      });
      if (review.status === "passed") {
        const nextHolder = await nextPenHolder(review.bookId, review.loopId);
        await note(review.bookId, `「${unit.label}」进正史（${review.decisionReason}）。${nextHolder ? `下一棒由 ${await displayName(nextHolder)} 执笔，点「推进」开始。` : ""}`);
      } else {
        await note(review.bookId, `「${unit.label}」被打回（${review.decisionReason}），请 ${await displayName(review.penHolder)} 按反对理由重写。`);
      }
    } catch (error) {
      await note(review.bookId, `「${unit.label}」的评审结果没能回写创作循环：${error instanceof Error ? error.message : String(error)}`);
    }
    notifyChanged(review.bookId);
  };

  const nextPenHolder = async (bookId: string, loopId: string): Promise<string | null> => {
    const position = await roomPosition(loopId);
    const next = position?.next_step_id;
    if (!next) return null;
    const unit = await unitOf(bookId, loopId, next);
    return penHolderOf(bookId, unit.unitKey, unit.unitIndex);
  };

  /** 推进到期的评审并回写定案的。投票后也直接调一次，不用等下一轮扫描。 */
  const tick = async (): Promise<void> => {
    for (const id of await listDueGateReviews().catch(() => [])) await settle(id);
    for (const review of await listUnappliedGateReviews().catch(() => [])) await apply(review);
    await deps.onTick?.().catch(() => undefined);
  };

  const settle = async (reviewId: number): Promise<void> => {
    const result = await advanceGateReview(reviewId).catch(() => null);
    if (!result?.decision.reason) return;
    const unit = await unitOf(result.review.bookId, result.review.loopId, result.review.stepId);
    if (result.review.status === "voting") {
      await note(result.review.bookId, `「${unit.label}」${result.decision.reason}，表决到 ${hhmm(result.review.voteDeadline!)}。`);
    }
    notifyChanged(result.review.bookId);
  };

  /** 这本书当前停在哪个单元（停着的闸门，或下一个还没定的步骤）。 */
  const currentUnit = async (bookId: string) => {
    const loopId = ((await readBook(bookId).catch(() => null))?.config.creationLoop as { loopId?: string } | undefined)?.loopId;
    if (!loopId) return null;
    const position = await roomPosition(loopId);
    const stepId = position?.current_step_id ?? position?.next_step_id;
    if (!stepId) return null;
    const unit = await unitOf(bookId, loopId, stepId);
    const penHolder = await penHolderOf(bookId, unit.unitKey, unit.unitIndex);
    return { loopId, stepId, awaitingReview: position?.status === "awaiting_review", ...unit, penHolder };
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  /** 多写作者的书每一步都要停在闸门（不让「全自动」绕过编剧室）。挂到 WorkflowHarness.setReviewOverride。 */
  const forceReview = async (workflowId: string): Promise<boolean> => {
    const bookId = await resolveBookId(workflowId, null);
    return bookId ? needsRoomGate(await bookWriters(bookId)) : false;
  };

  return {
    currentUnit,
    forceReview,
    gatePolicy,
    assertCanDrive,
    proposalsFor,
    unitOf,
    settle,
    tick,
    start(intervalMs = 30_000): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void tick().catch((error: unknown) => console.warn(`[writers-room] 扫描失败：${error instanceof Error ? error.message : String(error)}`))
          .finally(() => { running = false; });
      }, intervalMs);
      timer.unref?.();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export type WritersRoom = ReturnType<typeof createWritersRoom>;

const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;

/**
 * 编剧室接口。挂在 /books/:bookId/* 下，先过 assertBookAccess：写请求（提案、投票、换班）只放行
 * 发起人与共创者，围观者只能读。
 *
 *   GET  /api/v1/books/:bookId/room                       编剧室状态：规则、写作者、当前单元与主笔、评审、提案
 *   POST /api/v1/books/:bookId/room/proposals             提一条提案（进当值主笔生成的上下文）
 *   POST /api/v1/books/:bookId/room/reviews/:id/votes     对进行中的评审投赞成 / 反对（反对必须写理由）
 *   PUT  /api/v1/books/:bookId/room/settings              改规则（发起人）
 *   PUT  /api/v1/books/:bookId/room/pen                   换班：当值主笔或发起人把某个单元交给另一位写作者
 */
export function registerWritersRoomRoutes(app: Hono, room: WritersRoom, broadcast: (event: string, data: unknown) => void): void {
  const named = async (userId: string | null) => (userId ? { userId, name: await displayName(userId) } : null);

  app.get("/api/v1/books/:bookId/room", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const writers = await bookWriters(bookId);
    const enabled = needsRoomGate(writers);
    if (!enabled && c.req.query("view") === "workbench") return c.json({ enabled: false });
    const current = enabled ? await room.currentUnit(bookId) : null;
    const reviews = enabled ? await listGateReviews(bookId, 10) : [];
    const proposals = enabled ? await listOpenProposals(bookId) : [];
    return c.json({
      enabled,
      myRole: await bookRole(bookId, userId),
      me: userId,
      settings: await readRoomSettings(bookId),
      writers: await Promise.all(writers.map(named)),
      current: current ? { ...current, penHolder: await named(current.penHolder) } : null,
      reviews: await Promise.all(reviews.map(async (r) => ({
        ...r,
        label: (await room.unitOf(bookId, r.loopId, r.stepId)).label,
        penHolder: await named(r.penHolder),
        votes: await Promise.all(r.votes.map(async (v) => ({ ...v, name: await displayName(v.userId) }))),
      }))),
      proposals: await Promise.all(proposals.map(async (p) => ({ ...p, author: await displayName(p.authorUserId) }))),
    });
  });

  app.post("/api/v1/books/:bookId/room/proposals", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const body = await c.req.json().catch(() => ({})) as { content?: string; stepId?: string };
    const content = (body.content ?? "").trim();
    if (!userId || !content) return c.json({ error: { code: "EMPTY_CONTENT", message: "提案不能为空" } }, 400);
    const current = await room.currentUnit(bookId);
    const unitKey = body.stepId && current ? (await room.unitOf(bookId, current.loopId, body.stepId)).unitKey : current?.unitKey ?? "";
    const proposal = await addProposal({ bookId, unitKey, authorUserId: userId, content });
    await postRoomNote(bookId, `【提案】${await displayName(userId)}：${content}`, broadcast);
    broadcast("room:gate", { bookId });
    return c.json({ proposal });
  });

  app.post("/api/v1/books/:bookId/room/reviews/:id/votes", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const review = await readGateReview(Number(c.req.param("id")));
    if (!userId || !review || review.bookId !== bookId) return c.json({ error: { code: "NOT_FOUND", message: "评审不存在" } }, 404);
    if (review.status !== "objection" && review.status !== "voting") return c.json({ error: { code: "CLOSED", message: "这场评审已经结束" } }, 409);
    const body = await c.req.json().catch(() => ({})) as { choice?: string; reason?: string };
    const choice = body.choice === "reject" ? "reject" : body.choice === "approve" ? "approve" : null;
    const reason = (body.reason ?? "").trim();
    if (!choice) return c.json({ error: { code: "BAD_CHOICE", message: "请选择赞成或反对" } }, 400);
    if (choice === "reject" && !reason) return c.json({ error: { code: "REASON_REQUIRED", message: "反对要写理由：主笔要按理由重写" } }, 400);
    await castGateVote(review.id, userId, choice, reason);
    await postRoomNote(bookId, `${await displayName(userId)} ${choice === "approve" ? "赞成" : `反对：${reason}`}`, broadcast);
    await room.settle(review.id);
    await room.tick();
    broadcast("room:gate", { bookId });
    return c.json({ review: await readGateReview(review.id) });
  });

  app.put("/api/v1/books/:bookId/room/settings", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (await bookRole(bookId, userId) !== "owner") return c.json({ error: { code: "OWNER_ONLY", message: "编剧室规则由发起人设置" } }, 403);
    const body = await c.req.json().catch(() => ({})) as { rotationUnit?: string; objectionHours?: number; voteHours?: number };
    const settings = await saveRoomSettings(bookId, {
      ...(body.rotationUnit === "volume" || body.rotationUnit === "chapter" ? { rotationUnit: body.rotationUnit } : {}),
      ...(typeof body.objectionHours === "number" ? { objectionHours: body.objectionHours } : {}),
      ...(typeof body.voteHours === "number" ? { voteHours: body.voteHours } : {}),
    });
    await postRoomNote(bookId, `编剧室规则更新：按${settings.rotationUnit === "volume" ? "卷" : "章"}轮值，异议窗口 ${settings.objectionHours} 小时，表决 ${settings.voteHours} 小时。`, broadcast);
    broadcast("room:gate", { bookId });
    return c.json({ settings });
  });

  app.put("/api/v1/books/:bookId/room/pen", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const body = await c.req.json().catch(() => ({})) as { userId?: string };
    const current = await room.currentUnit(bookId);
    if (!userId || !current) return c.json({ error: { code: "NO_UNIT", message: "现在没有可换班的单元" } }, 409);
    if (userId !== current.penHolder && await bookRole(bookId, userId) !== "owner") {
      return c.json({ error: { code: "NOT_PEN_HOLDER", message: "只有当值主笔或发起人能换班" } }, 403);
    }
    const target = body.userId ?? "";
    if (!(await bookWriters(bookId)).includes(target)) return c.json({ error: { code: "NOT_WRITER", message: "只能交给发起人或共创者" } }, 400);
    await setPenOverride(bookId, current.unitKey, target, userId);
    await postRoomNote(bookId, `「${current.label}」改由 ${await displayName(target)} 执笔。`, broadcast);
    broadcast("room:gate", { bookId });
    return c.json({ ok: true });
  });
}
