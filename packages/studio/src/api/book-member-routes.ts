/**
 * 共创成员与邀请路由（编剧室模式 3a，docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步）。
 *
 *   POST   /api/v1/books/:bookId/invites          发邀请（发起人 / 共创者）
 *   DELETE /api/v1/books/:bookId/invites/:token   撤销邀请
 *   GET    /api/v1/books/:bookId/members          成员名单（任何成员）
 *   DELETE /api/v1/books/:bookId/members/:userId  提议移除成员（多写作者的书要全员同意，被移除的人不计票）
 *   GET    /api/v1/book-invites/:token            看邀请（登录用户）
 *   POST   /api/v1/book-invites/:token/accept     接受邀请 → 成为成员、化身在场、进编剧室
 *   POST   /api/v1/my-books/:bookId/leave         自己退出（围观者也能退，所以不挂在书的写权限下）
 *
 * `/api/v1/books/:bookId/*` 先过 server.ts 的 assertBookAccess：写请求只放行发起人与共创者，
 * 读请求放行全部成员——这里不再重复做那一道。
 */
import type { Hono } from "hono";
import {
  bookRole, readBook, readUser, readUserAvatar, bindUserAssistantToBook, unbindUserAssistantFromBook,
  listBookParticipantAvatars, ensureChatSession, addChatParticipants, appendChatMessage,
  createBookInvite, readBookInvite, acceptBookInvite, revokeBookInvite, removeBookMember, listBookMembers, transferBookOwnership,
  type MemberRole,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { isSafeBookId } from "./safety.js";
import { ensureUserAvatar } from "./user-agent.js";
import type { BookConsensus } from "./book-consensus.js";
import { contributionShares, revenueSummary } from "@skoob/core";

/** 每本共创书一个编剧室：固定 uid 的自建群，全体成员的个人智能体在场。 */
export const WRITERS_ROOM_UID = "writers-room";

const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;

/** 成员的显示名（昵称 > 用户名 > 邮箱前缀）。 */
export async function displayName(userId: string): Promise<string> {
  const user = await readUser(userId).catch(() => null);
  return user?.displayName || user?.username || user?.email?.split("@")[0] || "成员";
}

/** 建（或补齐）编剧室：把本书在场的全部个人智能体拉进群。 */
export async function ensureWritersRoom(bookId: string): Promise<number> {
  const room = await ensureChatSession({ bookId, uid: WRITERS_ROOM_UID, kind: "custom", title: "编剧室" });
  const avatars = await listBookParticipantAvatars(bookId).catch(() => []);
  await addChatParticipants(room.id, avatars.map((a) => a.name));
  return room.id;
}

/** 在编剧室群里留一条系统消息（成员进出、评审进展），落库并推送。 */
export async function postRoomNote(bookId: string, content: string, broadcast: (event: string, data: unknown) => void): Promise<void> {
  const roomId = await ensureWritersRoom(bookId);
  const saved = await appendChatMessage({ sessionId: roomId, senderKind: "system", senderName: "编剧室", content }).catch(() => null);
  if (saved) {
    broadcast("theater:message", {
      bookId, groupId: WRITERS_ROOM_UID,
      message: { id: `m${saved.id}`, senderId: "system", senderName: "编剧室", kind: "system", content, createdAt: Date.parse(saved.createdAt) || Date.now() },
    });
  }
}

export function registerBookMemberRoutes(
  app: Hono,
  options: { readonly broadcast: (event: string, data: unknown) => void; readonly consensus: BookConsensus },
): void {
  const roomNote = (bookId: string, content: string): Promise<void> => postRoomNote(bookId, content, options.broadcast);

  // 移除成员：多写作者的书要全员同意（被移除的人不计票）。
  options.consensus.register("remove_member", async (request) => {
    const target = String(request.payload.target ?? "");
    if (!await removeBookMember(request.bookId, target)) throw new Error("不是这本书的成员（发起人不能被移除）");
    await unbindUserAssistantFromBook(target, request.bookId).catch(() => undefined);
    return `${await displayName(target)} 已离开这本书，已经写进正史的内容保留。`;
  });

  app.post("/api/v1/books/:bookId/invites", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { role?: string };
    const role: MemberRole = body.role === "viewer" ? "viewer" : "co_creator";
    try {
      const invite = await createBookInvite({ bookId, createdBy: userId, role });
      // 发出第一条邀请时编剧室就该在了：发起人先进去等人。
      await ensureWritersRoom(bookId);
      return c.json({ invite: { token: invite.token, role: invite.role, expiresAt: invite.expiresAt, path: `/invite/${invite.token}` } });
    } catch (error) {
      return c.json({ error: { code: "FORBIDDEN", message: error instanceof Error ? error.message : String(error) } }, 403);
    }
  });

  app.delete("/api/v1/books/:bookId/invites/:token", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    return (await revokeBookInvite(bookId, c.req.param("token")))
      ? c.json({ ok: true })
      : c.json({ error: { code: "NOT_FOUND", message: "邀请不存在或已失效" } }, 404);
  });

  app.get("/api/v1/books/:bookId/members", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const members = await listBookMembers(bookId);
    const { userId } = await identityOf(c);
    return c.json({
      myRole: await bookRole(bookId, userId),
      members: await Promise.all(members.map(async (m) => ({
        ...m,
        name: await displayName(m.userId),
        avatarName: (await readUserAvatar(m.userId).catch(() => null))?.name ?? null,
        isMe: m.userId === userId,
      }))),
    });
  });

  app.delete("/api/v1/books/:bookId/members/:userId", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    const target = c.req.param("userId");
    // 任何写作者都能提议移除别人（写请求已过 assertBookAccess）；退出自己走 /my-books/:id/leave。
    if (!userId || target === userId) return c.json({ error: { code: "USE_LEAVE", message: "退出自己请用「退出这本书」" } }, 400);
    const targetRole = await bookRole(bookId, target);
    if (!targetRole) return c.json({ error: { code: "NOT_FOUND", message: "不是这本书的成员" } }, 404);
    if (targetRole === "owner") return c.json({ error: { code: "OWNER", message: "发起人不能被移除（发起人可以自己退出，身份会转给最早加入的共创者）" } }, 409);
    try {
      const result = await options.consensus.requestOrRun({ bookId, action: "remove_member", requestedBy: userId, payload: { target } });
      if ("consensus" in result) return c.json({ ok: false, pending: true, consensus: result.consensus }, 202);
      await roomNote(bookId, result.executed);
      return c.json({ ok: true });
    } catch (error) {
      return c.json({ error: { code: "FAILED", message: error instanceof Error ? error.message : String(error) } }, 409);
    }
  });

  /** 贡献与份额（一半平分 + 一半按贡献）以及收入记账汇总（平台当前不向作者分成，只记账）。 */
  app.get("/api/v1/books/:bookId/contributions", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const [shares, revenue] = await Promise.all([contributionShares(bookId), revenueSummary(bookId)]);
    const earned = new Map(revenue.map((r) => [r.userId, r]));
    return c.json({
      shares: await Promise.all(shares.map(async (s) => ({
        ...s, name: await displayName(s.userId), recorded: earned.get(s.userId)?.amount ?? 0, trades: earned.get(s.userId)?.trades ?? 0,
      }))),
      settlement: "platform-only",
    });
  });

  app.get("/api/v1/book-invites/:token", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录再查看邀请" } }, 401);
    const invite = await readBookInvite(c.req.param("token"));
    if (!invite) return c.json({ error: { code: "NOT_FOUND", message: "邀请已过期或不存在" } }, 404);
    const book = await readBook(invite.bookId).catch(() => null);
    if (!book) return c.json({ error: { code: "NOT_FOUND", message: "这本书已经不在了" } }, 404);
    return c.json({
      invite: {
        bookId: invite.bookId, title: book.title, genre: book.genre, role: invite.role, expiresAt: invite.expiresAt,
        inviter: await displayName(invite.createdBy),
        members: (await listBookMembers(invite.bookId)).length,
        myRole: await bookRole(invite.bookId, userId),
      },
    });
  });

  app.post("/api/v1/book-invites/:token/accept", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    const result = await acceptBookInvite(c.req.param("token"), userId);
    if (!result) return c.json({ error: { code: "NOT_FOUND", message: "邀请已过期或不存在" } }, 404);
    // 成员入场 = 个人智能体入场：在场才会进仿真、进剧场、在编剧室里替你说话，并跟着这本书成长。
    await ensureUserAvatar(userId).catch(() => undefined);
    await bindUserAssistantToBook(userId, result.bookId).catch(() => undefined);
    const label = result.role === "owner" ? "发起人" : result.role === "co_creator" ? "共创者" : "围观者";
    await roomNote(result.bookId, `${await displayName(userId)} 以${label}身份加入了这本书`);
    return c.json({ bookId: result.bookId, role: result.role });
  });

  app.post("/api/v1/my-books/:bookId/leave", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    if (await bookRole(bookId, userId) === "owner") {
      // 发起人退出：身份转给加入最早的共创者；没有共创者时书不能没有主人。
      const heir = await transferBookOwnership(bookId, userId);
      if (!heir) return c.json({ error: { code: "OWNER_CANNOT_LEAVE", message: "这本书只有你一个写作者：书不能没有主人，可以直接删书，或先邀请共创者再退出。" } }, 409);
      await unbindUserAssistantFromBook(userId, bookId).catch(() => undefined);
      await roomNote(bookId, `${await displayName(userId)} 退出了这本书，发起人身份转给 ${await displayName(heir)}。`);
      return c.json({ ok: true, newOwner: heir });
    }
    if (!await removeBookMember(bookId, userId)) return c.json({ error: { code: "NOT_FOUND", message: "你不是这本书的成员" } }, 404);
    await unbindUserAssistantFromBook(userId, bookId).catch(() => undefined);
    await roomNote(bookId, `${await displayName(userId)} 退出了这本书`);
    return c.json({ ok: true });
  });
}
