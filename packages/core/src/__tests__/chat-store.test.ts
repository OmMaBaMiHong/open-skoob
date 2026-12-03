/**
 * 聊天存储的六条真相：
 *   1. 一条消息一行 —— 不再像 jsonl 那样把同一轮写进本书每一个会话；
 *   2. `sourceRef` 让回填**可反复重跑**（同一条只会有一行）；
 *   3. `seq` 由会话上的发号器给，并发追加不会撞号；
 *   4. 左栏要的东西（成员/最后一句/未读）**一次查询**拿齐；
 *   5. 只有智能体发言算「在场」，导演与系统提示不进成员列表；
 *   6. 已读只前进不后退 —— 翻回历史不该让未读数又冒出来。
 *
 * 需要 SKOOB_DATABASE_URL；没配就整体跳过。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import {
  ensureChatSession, getChatSession, deleteChatSession, appendChatMessage,
  addChatParticipants, listChatMessages, listBookChat, listBookRoundSessions, markChatRead,
} from "../db/chat-store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("chat"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (hasCatalogDatabase) await pg.cleanup(); });

const BOOK = "废土梦机";

const round = (title = "全书大纲推演") => ensureChatSession({
  bookId: BOOK, uid: "round:run-A", kind: "round", title, stage: "outline", runId: "run-A",
});

describeDb("会话", () => {
  it("取或建：同一个 uid 只会有一个会话", async () => {
    const a = await round();
    const b = await round();
    expect(b.id).toBe(a.id);
    expect((await listBookChat(BOOK))).toHaveLength(1);
  });

  it("补字段只补空的，不覆盖已有标题", async () => {
    await round("第 1 章 · 场景预演");
    const again = await ensureChatSession({
      bookId: BOOK, uid: "round:run-A", kind: "round", title: "", stage: "", runId: "",
    });
    expect(again.title).toBe("第 1 章 · 场景预演");
    expect(again.stage).toBe("outline");
  });

  it("不同书的同名会话互不干扰", async () => {
    await round();
    await ensureChatSession({ bookId: "另一本", uid: "round:run-A", kind: "round", title: "别的" });
    expect(await listBookChat(BOOK)).toHaveLength(1);
    expect(await listBookChat("另一本")).toHaveLength(1);
  });

  it("projects only simulation sessions for the selected workbench stage", async () => {
    const session = await round();
    await appendChatMessage({ sessionId: session.id, senderKind: "agent", senderName: "角色", content: "推演" });
    await ensureChatSession({ bookId: BOOK, uid: "other-round", kind: "round", title: "正文", stage: "chapter_write" });
    await ensureChatSession({ bookId: BOOK, uid: "discussion", kind: "custom", title: "讨论", stage: "outline" });
    expect(await listBookRoundSessions(BOOK, "outline")).toEqual([{
      uid: session.uid, kind: "round", stage: session.stage, runId: session.runId,
      chapter: session.chapter, createdAt: session.createdAt, lastSeq: 1,
    }]);
  });

  it("删会话连带删消息", async () => {
    const s = await round();
    await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "林默", content: "…" });
    expect(await deleteChatSession(BOOK, "round:run-A")).toBe(true);
    expect(await getChatSession(BOOK, "round:run-A")).toBeNull();
    expect(await listBookChat(BOOK)).toEqual([]);
  });
});

describeDb("消息", () => {
  it("concurrent replay of a sourceRef commits only one message and one speech", async () => {
    const s = await round();
    const input = { sessionId: s.id, senderKind: "agent" as const, senderName: "林默", content: "同一个动作", sourceRef: "run-A:0:twitter:0:0" };
    const results = await Promise.all(Array.from({ length: 10 }, () => appendChatMessage(input)));
    expect(new Set(results.map((m) => m.id)).size).toBe(1);
    expect(await listChatMessages(s.id)).toHaveLength(1);
    const [summary] = await listBookChat(BOOK);
    expect(summary?.messageCount).toBe(1);
  });

  it("seq 从 1 起单调递增", async () => {
    const s = await round();
    const a = await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "林默", content: "一" });
    const b = await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "灰狐", content: "二" });
    expect([a.seq, b.seq]).toEqual([1, 2]);
  });

  it("并发追加不会撞号（发号器拿的是行锁）", async () => {
    const s = await round();
    const written = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: `甲${i}`, content: `第${i}句` })),
    );
    const seqs = written.map((m) => m.seq).sort((x, y) => x - y);
    expect(new Set(seqs).size).toBe(12);
    expect(seqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  });

  /**
   * 回填要扫几十个 jsonl，同一条 tianyan_dialogue 会被读到很多次；
   * 没有这条保证，重跑一次回填消息就翻一倍。
   */
  it("同一个 sourceRef 只入库一次（回填可重跑）", async () => {
    const s = await round();
    const first = await appendChatMessage({
      sessionId: s.id, senderKind: "agent", senderName: "林默", content: "他动手了", sourceRef: "exec-1#0",
    });
    const again = await appendChatMessage({
      sessionId: s.id, senderKind: "agent", senderName: "林默", content: "他动手了", sourceRef: "exec-1#0",
    });
    expect(again.id).toBe(first.id);
    expect(await listChatMessages(s.id)).toHaveLength(1);
  });

  it("按 seq 增量拉（前端只取新的那几条）", async () => {
    const s = await round();
    for (const t of ["一", "二", "三"]) {
      await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "甲", content: t });
    }
    expect((await listChatMessages(s.id, { afterSeq: 1 })).map((m) => m.content)).toEqual(["二", "三"]);
  });

  it("meta 存得进也读得回（mentions / userMode 这类）", async () => {
    const s = await round();
    const m = await appendChatMessage({
      sessionId: s.id, senderKind: "user", senderName: "导演", content: "@林默 别动手",
      meta: { mentions: ["林默"], userMode: "guide" },
    });
    expect(m.meta).toEqual({ mentions: ["林默"], userMode: "guide" });
  });

  it("往不存在的会话写要报错，不能静默丢消息", async () => {
    await expect(appendChatMessage({
      sessionId: 999999, senderKind: "agent", senderName: "甲", content: "…",
    })).rejects.toThrow(/会话不存在/);
  });
});

describeDb("成员", () => {
  it("只有智能体发言算在场，导演与系统提示不进成员列表", async () => {
    const s = await round();
    await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "林默", content: "一" });
    await appendChatMessage({ sessionId: s.id, senderKind: "user", senderName: "导演", content: "二" });
    await appendChatMessage({ sessionId: s.id, senderKind: "system", senderName: "剧场", content: "三" });

    const [summary] = await listBookChat(BOOK);
    expect(summary!.members.map((m) => m.ref)).toEqual(["林默"]);
  });

  it("发言数累计，按发言多的排前", async () => {
    const s = await round();
    for (const n of ["林默", "灰狐", "林默"]) {
      await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: n, content: "…" });
    }
    const [summary] = await listBookChat(BOOK);
    expect(summary!.members).toEqual([
      { ref: "林默", speeches: 2 },
      { ref: "灰狐", speeches: 1 },
    ]);
  });

  it("没发过言的成员也要在群里（刚拉进来的人）", async () => {
    const s = await ensureChatSession({ bookId: BOOK, uid: "user:1", kind: "custom", title: "密谋" });
    await addChatParticipants(s.id, ["林默", "灰狐"]);
    const [summary] = await listBookChat(BOOK);
    expect(summary!.members.map((m) => m.ref).sort()).toEqual(["林默", "灰狐"].sort());
    expect(summary!.members.every((m) => m.speeches === 0)).toBe(true);
  });
});

describeDb("左栏一次查询", () => {
  it("成员 / 最后一句 / 条数 一起拿到", async () => {
    const s = await round();
    await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "林默", content: "他动手了" });
    await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "灰狐", content: "别急" });

    const [summary] = await listBookChat(BOOK);
    expect(summary!.messageCount).toBe(2);
    expect(summary!.lastMessage).toBe("灰狐：别急");
    expect(summary!.lastSeq).toBe(2);
    expect(summary!.members).toHaveLength(2);
  });

  it("空会话不炸：最后一句是 null，不是崩", async () => {
    await round();
    const [summary] = await listBookChat(BOOK);
    expect(summary!.messageCount).toBe(0);
    expect(summary!.lastMessage).toBeNull();
    expect(summary!.members).toEqual([]);
  });

  it("按最近更新排序（有新消息的浮上来）", async () => {
    const a = await ensureChatSession({ bookId: BOOK, uid: "round:A", kind: "round", title: "A" });
    await ensureChatSession({ bookId: BOOK, uid: "round:B", kind: "round", title: "B" });
    await appendChatMessage({ sessionId: a.id, senderKind: "agent", senderName: "甲", content: "…" });
    expect((await listBookChat(BOOK)).map((x) => x.title)).toEqual(["A", "B"]);
  });
});

describeDb("未读", () => {
  it("没读过时未读数 = 消息数", async () => {
    const s = await round();
    for (const t of ["一", "二"]) {
      await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "甲", content: t });
    }
    expect((await listBookChat(BOOK, "u1"))[0]!.unread).toBe(2);
  });

  it("读到某条之后只剩后面的", async () => {
    const s = await round();
    for (const t of ["一", "二", "三"]) {
      await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "甲", content: t });
    }
    await markChatRead(s.id, "u1", 2);
    expect((await listBookChat(BOOK, "u1"))[0]!.unread).toBe(1);
  });

  it("已读只前进不后退（翻回历史不该让未读又冒出来）", async () => {
    const s = await round();
    for (const t of ["一", "二", "三"]) {
      await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "甲", content: t });
    }
    await markChatRead(s.id, "u1", 3);
    await markChatRead(s.id, "u1", 1);   // 翻回去看第一条
    expect((await listBookChat(BOOK, "u1"))[0]!.unread).toBe(0);
  });

  it("各人各算各的未读", async () => {
    const s = await round();
    await appendChatMessage({ sessionId: s.id, senderKind: "agent", senderName: "甲", content: "一" });
    await markChatRead(s.id, "u1", 1);
    expect((await listBookChat(BOOK, "u1"))[0]!.unread).toBe(0);
    expect((await listBookChat(BOOK, "u2"))[0]!.unread).toBe(1);
  });
});
