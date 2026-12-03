/**
 * 仿真剧场路由。
 *
 * **一条存储路径**（2026-10-01 收拢，docs/plans/2026-10-01-personal-agent-and-co-creation.md P6）：
 * 自动群（每一场仿真）、自建群、私聊、导演发言、角色回话全部是 PG `chat_session` / `chat_message`。
 * 旧的 `theater-groups.json` 在第一次列群时幂等导入（legacy-import.ts），之后不再读写。
 *
 *   GET  theater/sessions                 本书全部群聊 + 成员 + 最后一句 + 未读
 *   GET  theater/sessions/:uid/messages   一个群的消息（afterSeq 增量）
 *   POST theater/chat-groups              拉角色建群 / 私聊
 *   POST theater/sessions/:uid/chat       用户在群里说一句（自动群里的导演发言）
 *   POST theater/sessions/:uid/reply      自建群：落导演这句 → 让该接话的角色开口
 *   POST theater/sessions/:uid/autoplay   自建群：导演协调者调度角色自己演一段（有拍数上限、防重复）
 *   POST theater/sessions/:uid/share      生成（或复用）分享快照
 */
import type { Hono } from "hono";
import { withSimulationMaterial } from './material.js';
import { loadBookSession } from "@skoob/core";
import { isSafeBookId } from "../safety.js";
import {
  workbenchCursor, requirePool, listBookRoundSessions, listBookChat, listChatMessages, getChatSession, ensureChatSession,
  addChatParticipants, deleteChatSession, markChatRead,
} from "@skoob/core/db";
import { getChatShareToken, setChatShareToken } from "@skoob/core/db";
import { importLegacyTheaterStore } from "./legacy-import.js";
import { readShare, writeShare, newToken, isSafeToken } from "./share-store.js";
import { identityOf } from "../auth-context.js";
import { loadCast, pickCast } from "./cast.js";
import { createSimulationTheaterOperations, type SimulationTheaterOperations, type TheaterOperationsOptions } from "./operations.js";

export function registerSimulationTheaterRoutes(
  app: Hono,
  options: TheaterOperationsOptions,
): SimulationTheaterOperations {
  const { root } = options;

  const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;

  const operations = createSimulationTheaterOperations(options);
  app.post("/api/v1/books/:bookId/theater/sessions/:uid/reply", async c => {
    const response = await operations.reply(c.req.param("bookId"), c.req.param("uid"), await c.req.json().catch(() => ({})), { ownerId: (await identityOf(c)).userId ?? undefined });
    return c.json(response.body, response.status);
  });
  app.post("/api/v1/books/:bookId/theater/sessions/:uid/autoplay", async c => {
    const response = await operations.autoplay(c.req.param("bookId"), c.req.param("uid"), await c.req.json().catch(() => ({})));
    return c.json(response.body, response.status);
  });

  /**
   * 生成（或复用）这个群的分享链接。
   *
   * 存的是**快照**：分享页看到的是「这场戏当时的样子」，之后群里再说什么都不会
   * 漏出去。一个群一个 token，重复点不会生成一堆链接。
   */
  app.post("/api/v1/books/:bookId/theater/sessions/:uid/share", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const groupId = c.req.param("uid");
    const session = await getChatSession(bookId, groupId);
    // Six-master discussions keep their authoritative transcript; sharing must not create a shadow chat.
    const masters = !session && groupId.startsWith("masters:") ? await loadBookSession(root, groupId.slice("masters:".length)) : null;
    if (!session && (!masters || masters.bookId !== bookId)) return c.json({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
    const body = await c.req.json().catch(() => ({})) as {
      title?: string;
      memberNames?: unknown;
      members?: unknown;
      messages?: unknown;
    };

    const token = session ? await getChatShareToken(session.id) ?? newToken() : newToken();

    const messages = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
      .map((m) => ({
        senderId: String(m.senderId ?? ""),
        senderName: String(m.senderName ?? ""),
        kind: String(m.kind ?? "agent"),
        content: String(m.content ?? ""),
        round: typeof m.round === "number" ? m.round : -1,
        ts: typeof m.ts === "number" ? m.ts : 0,
      }))
      .filter((m) => m.content.trim());

    await writeShare(root, {
      token,
      groupId,
      title: (body.title ?? "").trim() || "群聊",
      // 书名用 bookId（本项目的 bookId 就是书名），不额外暴露别的字段。
      bookTitle: bookId,
      memberNames: Array.isArray(body.memberNames)
        ? body.memberNames.filter((n): n is string => typeof n === "string")
        : [],
      members: (Array.isArray(body.members) ? body.members : [])
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof m.id === "string" && typeof m.name === "string")
        .map(m => ({ id: String(m.id), name: String(m.name), hue: typeof m.hue === "number" && Number.isFinite(m.hue) ? m.hue : 0,
          ...(typeof m.agentType === "string" ? { agentType: m.agentType } : {}),
          ...(typeof m.portraitUrl === "string" && /^(https?:\/\/|\/(?!\/))/.test(m.portraitUrl) ? { portraitUrl: m.portraitUrl } : {}),
        })),
      messages,
      createdAt: Date.now(),
    });
    if (session) await setChatShareToken(session.id, token);

    return c.json({ share: { token, createdAt: Date.now() } });
  });

  /**
   * 分享页读取 —— **公开端点，不需要登录**。
   *
   * 只按 token 读那一份快照，读不到就是 404。这里不接受 bookId、不查书目录：
   * 公开端点一旦能按书 id 取数据，就等于给了一条绕过登录读别人书的路。
   */
  app.get("/api/v1/share/theater/:token", async (c) => {
    const token = c.req.param("token");
    if (!isSafeToken(token)) {
      return c.json({ error: { code: "BAD_TOKEN", message: "链接不正确" } }, 400);
    }
    const snapshot = await readShare(root, token);
    if (!snapshot || snapshot.kind === "film") {
      return c.json({ error: { code: "NOT_FOUND", message: "链接已失效或不存在" } }, 404);
    }
    const { token: _t, groupId: _g, ...group } = snapshot;
    return c.json({ group });
  });

  /**
   * 通用分享读取 —— **公开端点，不需要登录**。
   *
   * 一个 URL 空间放两种分享（剧场的一段戏 / 影游的一条路线），靠 `kind` 分流。
   * 前端 `/share/:token` 一个页面按 kind 渲染，用户不用记两种链接。
   *
   * 与上面那条按类型分的端点并存：老链接仍走得通。
   */
  app.get("/api/v1/share/:token", async (c) => {
    const token = c.req.param("token");
    if (!isSafeToken(token)) {
      return c.json({ error: { code: "BAD_TOKEN", message: "链接不正确" } }, 400);
    }
    const snapshot = await readShare(root, token);
    if (!snapshot) {
      return c.json({ error: { code: "NOT_FOUND", message: "链接已失效或不存在" } }, 404);
    }
    // token 不回传：它就是链接本身，响应里再带一份没有意义
    const { token: _t, ...rest } = snapshot;
    return c.json({ share: rest });
  });

  /* ══════════════════════════════════════════════════════════════
     聊天（Phase 2.5）—— 群聊与消息都读 PG

     替代前端原来那套「fetchBook 拿会话列表 → 逐个 fetchSession 抓几十个
     jsonl → 在浏览器里现算」（实测首屏 5~7 秒）。现在一次查询。
     ══════════════════════════════════════════════════════════════ */

  /** 本书全部群聊 + 成员 + 最后一句 + 未读 —— 一次查询。 */
  app.get("/api/v1/books/:bookId/theater/sessions", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    // 未读数是「这个人的」——query 里自报 userId 等于能替别人重置未读。
    const userId = (await identityOf(c)).userId ?? "";
    try {
      // 旧 theater-groups.json 里的自建群与留痕：第一次列群时搬进 PG（幂等，原文件保留）。
      await importLegacyTheaterStore(root, bookId);
      const cursor = c.req.query("cursor") === "1" ? await workbenchCursor(requirePool(), bookId) : undefined;
      const roundStage = c.req.query("roundStage");
      const sessions = roundStage ? await listBookRoundSessions(bookId, roundStage) : await listBookChat(bookId, userId);
      return c.json({ sessions, cursor });
    } catch (error) {
      console.error(`[chat] 群聊列表读取失败：${(error as Error).message}`);
      return c.json({ error: "仿真历史暂时无法读取，请重试" }, 503);
    }
  });

  /** 一个群的消息。`afterSeq` 用于增量拉（直播只取新的那几条）。 */
  app.get("/api/v1/books/:bookId/theater/sessions/:uid/messages", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const session = await getChatSession(bookId, c.req.param("uid"));
    if (!session) return c.json({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
    const afterRaw = Number(c.req.query("afterSeq"));
    const limitRaw = Number(c.req.query("limit"));
    const messages = await listChatMessages(session.id, {
      ...(Number.isFinite(afterRaw) && afterRaw > 0 ? { afterSeq: afterRaw } : {}),
      ...(Number.isFinite(limitRaw) && limitRaw > 0 ? { limit: limitRaw } : {}),
    });
    return c.json({ session, messages: messages.map(message => withSimulationMaterial(session, message)) });
  });

  /** 建群（PG 版）。members 里没发过言的也要在场。 */
  app.post("/api/v1/books/:bookId/theater/chat-groups", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const body = await c.req.json().catch(() => ({})) as {
      title?: string; memberNames?: unknown; stage?: string; chapter?: number | null;
    };
    const memberNames = Array.isArray(body.memberNames)
      ? body.memberNames.filter((n): n is string => typeof n === "string" && n.trim().length > 0)
      : [];
    if (memberNames.length === 0) {
      return c.json({ error: { code: "NO_MEMBERS", message: "至少要拉一个角色" } }, 400);
    }
    const participants = pickCast(await loadCast(root, bookId), memberNames);
    const names = participants.map(member => member.name);
    const session = await ensureChatSession({
      bookId,
      uid: `user:${Date.now()}`,
      kind: memberNames.length <= 1 ? "direct" : "custom",
      title: (body.title ?? "").trim() || (memberNames.length <= 1 ? names[0]! : `加演（${memberNames.length} 人）`),
      ...(typeof body.stage === "string" ? { stage: body.stage } : {}),
      ...(typeof body.chapter === "number" ? { chapter: body.chapter } : {}),
    });
    await addChatParticipants(session.id, participants.map(member => member.uid || member.name));
    return c.json({ session });
  });

  app.delete("/api/v1/books/:bookId/theater/sessions/:uid", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const ok = await deleteChatSession(bookId, c.req.param("uid"));
    return ok ? c.json({ ok: true }) : c.json({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
  });

  /** 群里发一条消息（导演发言 / 系统回话都走它）。 */
  app.post("/api/v1/books/:bookId/theater/sessions/:uid/chat", async c => {
    const response = await operations.chat(c.req.param("bookId"), c.req.param("uid"), await c.req.json().catch(() => ({})), { ownerId: (await identityOf(c)).userId ?? undefined });
    return c.json(response.body, response.status);
  });

  /** 标记已读到某条 seq（只前进不后退，见 chat-store）。 */
  app.post("/api/v1/books/:bookId/theater/sessions/:uid/read", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const session = await getChatSession(bookId, c.req.param("uid"));
    if (!session) return c.json({ error: { code: "NOT_FOUND", message: "群不存在" } }, 404);
    const body = await c.req.json().catch(() => ({})) as { seq?: number };
    await markChatRead(session.id, (await identityOf(c)).userId ?? "", Number(body.seq ?? 0));
    return c.json({ ok: true });
  });
  return operations;
}

export { THEATER_SINK_CHUNK, theaterSinkChunk } from "./operations.js";
