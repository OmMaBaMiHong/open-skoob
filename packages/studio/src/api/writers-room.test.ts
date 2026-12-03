/**
 * 编剧室接到创作循环闸门上（多人共创 3b）：
 *   - 个人创作的书照旧（proceed）；
 *   - 多写作者的书：非当值主笔确认 / 打回被拦；主笔确认 = 提交评审（deferred），不推进；
 *   - 主笔打回 = 撤回评审、重写自己的稿子；
 *   - 定案后以主笔身份回写：通过 → confirm（source=room）；打回 → 带反对理由 rejectStep；回写只做一次。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { acceptBookInvite, createBookInvite } from "@skoob/core/db";
import { activeGateReview, castGateVote, openGateReview, readGateReview } from "@skoob/core";
import { Hono } from "hono";
import { createWritersRoom, registerWritersRoomRoutes } from "./writers-room.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
let actor = "alice";

const snapshot = { status: "awaiting_review", currentStepId: "chapter_write-2", steps: [{ id: "chapter_write-2", status: "awaiting_review" }] };
const service = {
  status: vi.fn(async () => snapshot),
  review: vi.fn(async () => snapshot),
  rejectStep: vi.fn(async () => snapshot),
};
const afterConfirmed = vi.fn(async () => undefined);

const applyMerge = vi.fn(async () => "已并入");

function room() {
  return createWritersRoom({
    service: service as never,
    broadcast: vi.fn(),
    afterConfirmed,
    runAsUser: async (_userId, fn) => fn(),
    currentUserId: () => actor,
    applyMerge,
  });
}

describeDb("编剧室闸门", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("writers_room_gate"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    vi.clearAllMocks();
    actor = "alice";
    await pg.pool.query(
      `INSERT INTO book(slug,title,config,owner_user_id) VALUES('room-book','编剧室书',$1,'alice')`,
      [JSON.stringify({ creationLoop: { loopId: "loop-1" } })],
    );
    await pg.pool.query("INSERT INTO workflow_streams(workflow_id,version,book_id,status,current_step_id) VALUES('loop-1',1,'room-book','awaiting_review','chapter_write-2')");
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  const gate = (decision: "confirm" | "reject", stepId = "chapter_write-2", feedback = "") =>
    room().gatePolicy({ loopId: "loop-1", bookId: "room-book", stepId, decision, feedback });

  it("个人创作的书照旧", async () => {
    expect(await gate("confirm")).toBe("proceed");
    expect(await room().forceReview("loop-1")).toBe(false);
  });

  it("returns only availability to a solo workbench while preserving the full room API", async () => {
    const app = new Hono();
    registerWritersRoomRoutes(app, room(), () => undefined);
    const path = "/api/v1/books/room-book/room";
    expect(await (await app.request(path + "?view=workbench")).json()).toEqual({ enabled: false });
    expect(await (await app.request(path)).json()).toMatchObject({ enabled: false, writers: [{ userId: "alice" }], reviews: [], proposals: [] });
  });

  describe("两位写作者（alice 发起、bob 共创）", () => {
    beforeEach(async () => {
      await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, "bob");
    });

    it("第 2 章的主笔是 bob：alice 确认 / 打回都被拦", async () => {
      await expect(gate("confirm")).rejects.toThrow(/当值主笔/u);
      await expect(gate("reject")).rejects.toThrow(/当值主笔/u);
      await expect(room().assertCanDrive("room-book", "alice")).rejects.toThrow(/当值主笔/u);
      await expect(room().assertCanDrive("room-book", "bob")).resolves.toBeUndefined();
    });

    it("意图卡由系统自动确认，不进编剧室", async () => {
      expect(await gate("confirm", "intent")).toBe("proceed");
    });

    it("bob 确认 = 提交评审（不推进）；再确认是同一场；bob 打回 = 撤回", async () => {
      actor = "bob";
      expect(await gate("confirm")).toBe("deferred");
      expect(await gate("confirm")).toBe("deferred");
      const review = await activeGateReview("room-book", "loop-1", "chapter_write-2");
      expect(review).toMatchObject({ penHolder: "bob", status: "objection", unitKey: "chapter:2" });
      expect(await gate("reject", "chapter_write-2", "我自己重写")).toBe("proceed");
      expect(await activeGateReview("room-book", "loop-1", "chapter_write-2")).toBeNull();
      expect(await room().forceReview("loop-1")).toBe(true);
    });

    it("alice 反对 → 表决 → 打回：以主笔身份带着反对理由回写，只回写一次", async () => {
      actor = "bob";
      await gate("confirm");
      const review = (await activeGateReview("room-book", "loop-1", "chapter_write-2"))!;
      await castGateVote(review.id, "alice", "reject", "反派太早露底");
      const r = room();
      await r.settle(review.id);              // 异议 → 表决（两人：1 赞 1 反，还没到期）
      expect((await readGateReview(review.id))?.status).toBe("voting");
      await pg.pool.query("UPDATE book_gate_review SET vote_deadline = now() - interval '1 minute' WHERE id = $1", [review.id]);
      await r.tick();                         // 到期：平票按主笔 → 通过
      expect((await readGateReview(review.id))?.status).toBe("passed");
      expect(service.review).toHaveBeenCalledWith("loop-1", "chapter_write-2", { decision: "confirm" }, { source: "room", resultView: { view: "progress", targetStepId: "chapter_write-2" } });
      expect(afterConfirmed).toHaveBeenCalledTimes(1);
      await r.tick();
      expect(service.review).toHaveBeenCalledTimes(1);
    });

    it("三人里两人反对 → 打回，反对理由交给重写", async () => {
      await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, "carol");
      // 三人轮值：第 2 章仍是 bob
      actor = "bob";
      await gate("confirm");
      const review = (await activeGateReview("room-book", "loop-1", "chapter_write-2"))!;
      await castGateVote(review.id, "alice", "reject", "节奏太快");
      await castGateVote(review.id, "carol", "reject", "对话太多");
      const r = room();
      await r.settle(review.id);
      await r.settle(review.id);
      await r.tick();
      expect((await readGateReview(review.id))?.status).toBe("rejected");
      expect(service.rejectStep).toHaveBeenCalledWith("loop-1", "chapter_write-2", "节奏太快\n对话太多", { source: "room", resultView: { view: "workbench" } });
      expect(service.review).not.toHaveBeenCalled();
    });
  });

  it("支线并入评审通过 → 调合并，不去确认创作循环", async () => {
    await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, "bob");
    const review = await openGateReview({ bookId: "room-book", loopId: "loop-1", stepId: "merge:room-book-支线-x", unitKey: "", penHolder: "bob",
      now: new Date(Date.now() - 13 * 3600_000) });
    await room().tick();
    expect((await readGateReview(review.id))?.status).toBe("passed");
    expect(applyMerge).toHaveBeenCalledTimes(1);
    expect(service.review).not.toHaveBeenCalled();
  });
});
