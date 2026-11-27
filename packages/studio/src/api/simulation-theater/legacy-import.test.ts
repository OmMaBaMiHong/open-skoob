/**
 * 旧 theater-groups.json → PG 一次性导入的三条真相：
 *   1. 自建群和群内留痕搬进 PG 后，列表一次查询就能看到（刷新不再丢群）；
 *   2. 重复导入不会多出一条（sourceRef 幂等）；
 *   3. 挂在自动群下的导演发言接回那个会话；分享 token 跟着群走。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgCatalogSchema, type PgCatalogSchema } from "../../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { ensureChatSession, listBookChat, listChatMessages, getChatSession, getChatShareToken } from "@skoob/core/db";
import { importParsed } from "./legacy-import.js";

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("theater_legacy_import"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

const LEGACY = {
  groups: [
    { id: "user-1-abc", title: "密谋", memberNames: ["王平", "方雨晴"], stage: "outline", chapter: 3, createdAt: 1, updatedAt: 2 },
    { id: "user-2-def", title: "王平", memberNames: ["王平"], stage: "outline", chapter: null, createdAt: 1, updatedAt: 2 },
  ],
  messages: {
    "user-1-abc": [
      { id: "m-1", senderId: "user", senderName: "导演", kind: "user" as const, content: "你们打算怎么办？", userMode: "guide", createdAt: 10 },
      { id: "m-2", senderId: "王平", senderName: "王平", kind: "agent" as const, content: "先按兵不动。", createdAt: 11 },
    ],
    "round:run-9": [
      { id: "m-3", senderId: "user", senderName: "导演", kind: "user" as const, content: "这一场节奏慢了", createdAt: 12 },
    ],
  },
  shares: { "user-1-abc": "a".repeat(32) },
};

describe("旧剧场存储导入 PG", () => {
  it("群、留痕、分享 token 都搬过去，重复导入不加行", async () => {
    await ensureChatSession({ bookId: "book-x", uid: "round:run-9", kind: "round", title: "大纲前推演" });

    expect(await importParsed("book-x", LEGACY)).toBe(3);
    expect(await importParsed("book-x", LEGACY)).toBe(3); // 幂等：返回既有行，不新增

    const list = await listBookChat("book-x", "u1");
    const byUid = new Map(list.map((s) => [s.uid, s]));
    expect(byUid.get("user-1-abc")).toMatchObject({ kind: "custom", title: "密谋", chapter: 3, messageCount: 2 });
    expect(byUid.get("user-2-def")).toMatchObject({ kind: "direct", title: "王平" });
    expect(byUid.get("user-1-abc")!.members.map((m) => m.ref).sort()).toEqual(["方雨晴", "王平"]);

    const group = (await getChatSession("book-x", "user-1-abc"))!;
    const messages = await listChatMessages(group.id);
    expect(messages.map((m) => [m.senderKind, m.senderName, m.content])).toEqual([
      ["user", "导演", "你们打算怎么办？"],
      ["agent", "王平", "先按兵不动。"],
    ]);
    expect(messages[0]!.meta).toMatchObject({ userMode: "guide" });
    expect(await getChatShareToken(group.id)).toBe("a".repeat(32));

    const round = (await getChatSession("book-x", "round:run-9"))!;
    expect((await listChatMessages(round.id)).map((m) => m.content)).toEqual(["这一场节奏慢了"]);
  });

  it("找不到会话的留痕跳过，不凭空造群", async () => {
    expect(await importParsed("book-y", { messages: { "round:gone": LEGACY.messages["round:run-9"] } })).toBe(0);
    expect(await listBookChat("book-y", "u1")).toEqual([]);
  });
});
