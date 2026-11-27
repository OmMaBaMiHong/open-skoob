/**
 * 全员确认卡（多人共创 3d）——删书、移除成员、公开发布 / 定价。
 *
 * 多写作者的书上这些操作不直接执行：发起后成一张卡，全体写作者同意才执行（发起人自动算同意，
 * 被移除的人不计票），任一人反对即作废，7 天没凑齐也作废。只有一个写作者的书照旧直接执行。
 * 规则在 core cocreation/consensus.ts；这里负责发起、投票、执行与编剧室留言。
 */
import type { Hono } from "hono";
import {
  bookWriters, castConsensusVote, consensusVoters, decideConsensus, listConsensus, listExpiredConsensus,
  moveConsensus, needsRoomGate, openConsensus, readConsensus,
  type ConsensusAction, type ConsensusRequest,
} from "@skoob/core";
import { identityOf } from "./auth-context.js";
import { isSafeBookId } from "./safety.js";
import { displayName, postRoomNote } from "./book-member-routes.js";

/** 一类动作真正执行的那一下（以发起人身份调用）。 */
export type ConsensusExecutor = (request: ConsensusRequest) => Promise<string>;

export interface ConsensusDeps {
  readonly broadcast: (event: string, data: unknown) => void;
  readonly runAsUser: <T>(userId: string, fn: () => Promise<T>) => Promise<T>;
}

const ACTION_LABEL: Readonly<Record<ConsensusAction, string>> = {
  delete_book: "删除这本书", remove_member: "移除成员", publish: "公开发布 / 定价",
};

export function createBookConsensus(deps: ConsensusDeps) {
  const executors = new Map<ConsensusAction, ConsensusExecutor>();
  const note = (bookId: string, content: string) => postRoomNote(bookId, content, deps.broadcast).catch(() => undefined);

  const describe = async (request: Pick<ConsensusRequest, "action" | "payload">): Promise<string> => {
    const target = typeof request.payload.target === "string" ? request.payload.target : null;
    if (request.action === "remove_member" && target) return `移除成员 ${await displayName(target)}`;
    if (request.action === "publish" && typeof request.payload.summary === "string") return `${ACTION_LABEL.publish}：${request.payload.summary}`;
    return ACTION_LABEL[request.action];
  };

  /** 执行已全员同意的卡（并发下只有一个执行者能把 approved 改成 executed）。 */
  const execute = async (request: ConsensusRequest): Promise<void> => {
    const executor = executors.get(request.action);
    if (!executor || !await moveConsensus(request.id, "approved", "executed")) return;
    try {
      const done = await deps.runAsUser(request.requestedBy, () => executor(request));
      if (request.action !== "delete_book") await note(request.bookId, `全员同意，已${await describe(request)}。${done}`);
    } catch (error) {
      await moveConsensus(request.id, "executed", "failed", error instanceof Error ? error.message : String(error));
      await note(request.bookId, `全员同意了「${await describe(request)}」，但执行失败：${error instanceof Error ? error.message : String(error)}`);
    }
    deps.broadcast("room:gate", { bookId: request.bookId });
  };

  /** 按规则推进一张卡（投票后、过期扫描时都调）。 */
  const settle = async (id: number, now = new Date()): Promise<ConsensusRequest | null> => {
    const request = await readConsensus(id);
    if (!request) return null;
    const voters = consensusVoters(await bookWriters(request.bookId), request.action, request.payload);
    const decision = decideConsensus({
      status: request.status, requestedBy: request.requestedBy, voters, votes: request.votes,
      expiresAt: Date.parse(request.expiresAt), now: now.getTime(),
    });
    if (decision.status !== request.status && await moveConsensus(id, "pending", decision.status, decision.reason ?? "")) {
      if (decision.status === "approved") await execute({ ...request, status: "approved" });
      else await note(request.bookId, `「${await describe(request)}」${decision.reason}。`);
      deps.broadcast("room:gate", { bookId: request.bookId });
    }
    return readConsensus(id);
  };

  /**
   * 发起：只有一个写作者时直接执行（返回执行说明）；多写作者时成卡（返回卡）。
   */
  const requestOrRun = async (input: {
    bookId: string; action: ConsensusAction; requestedBy: string; payload?: Record<string, unknown>;
  }): Promise<{ executed: string } | { consensus: ConsensusRequest }> => {
    const writers = await bookWriters(input.bookId);
    const executor = executors.get(input.action);
    if (!executor) throw new Error(`没有注册「${input.action}」的执行器`);
    const payload = input.payload ?? {};
    if (!needsRoomGate(writers)) {
      return { executed: await executor({
        id: 0, bookId: input.bookId, action: input.action, payload, requestedBy: input.requestedBy,
        status: "approved", reason: "", expiresAt: new Date().toISOString(), votes: [],
      }) };
    }
    const card = await openConsensus({ bookId: input.bookId, action: input.action, payload, requestedBy: input.requestedBy });
    await note(input.bookId, `${await displayName(input.requestedBy)} 提议「${await describe(card)}」：需要全体写作者同意，任一人反对即作废，7 天内有效。`);
    // 发起人自动同意；若其余写作者为零（比如两人书里移除另一人），立即定案。
    const settled = await settle(card.id);
    deps.broadcast("room:gate", { bookId: input.bookId });
    return { consensus: settled ?? card };
  };

  return {
    register(action: ConsensusAction, executor: ConsensusExecutor): void { executors.set(action, executor); },
    requestOrRun,
    settle,
    describe,
    /** 过期扫描（挂在编剧室的定时扫描上）。 */
    async tick(): Promise<void> {
      for (const id of await listExpiredConsensus().catch(() => [])) await settle(id);
    },
  };
}

export type BookConsensus = ReturnType<typeof createBookConsensus>;

const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;

/**
 *   GET  /api/v1/books/:bookId/consensus              这本书的确认卡（进行中的在前）
 *   POST /api/v1/books/:bookId/consensus/:id/votes    同意 / 反对
 *   POST /api/v1/books/:bookId/consensus/delete-book  提议删书（任何写作者都能提）
 * 写请求经 assertBookAccess：只有发起人与共创者能表态。
 */
export function registerBookConsensusRoutes(app: Hono, consensus: BookConsensus): void {
  app.get("/api/v1/books/:bookId/consensus", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const list = await listConsensus(bookId);
    return c.json({
      requests: await Promise.all(list.map(async (r) => ({
        ...r,
        label: await consensus.describe(r),
        requester: await displayName(r.requestedBy),
        voters: await Promise.all(consensusVoters(await bookWriters(bookId), r.action, r.payload).map(async (userId) => ({
          userId, name: await displayName(userId),
          choice: r.votes.find((v) => v.userId === userId)?.choice ?? (userId === r.requestedBy ? "approve" : null),
        }))),
      }))),
    });
  });

  app.post("/api/v1/books/:bookId/consensus/:id/votes", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const request = await readConsensus(Number(c.req.param("id")));
    if (!userId || !request || request.bookId !== bookId) return c.json({ error: { code: "NOT_FOUND", message: "确认卡不存在" } }, 404);
    if (request.status !== "pending") return c.json({ error: { code: "CLOSED", message: "这张确认卡已经结束" } }, 409);
    if (!consensusVoters(await bookWriters(bookId), request.action, request.payload).includes(userId)) {
      return c.json({ error: { code: "NOT_VOTER", message: "这张卡不需要你表态" } }, 403);
    }
    const body = await c.req.json().catch(() => ({})) as { choice?: string };
    const choice = body.choice === "reject" ? "reject" : body.choice === "approve" ? "approve" : null;
    if (!choice) return c.json({ error: { code: "BAD_CHOICE", message: "请选择同意或反对" } }, 400);
    await castConsensusVote(request.id, userId, choice);
    return c.json({ request: await consensus.settle(request.id) });
  });

  app.post("/api/v1/books/:bookId/consensus/delete-book", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    return c.json(await consensus.requestOrRun({ bookId, action: "delete_book", requestedBy: userId }));
  });
}
