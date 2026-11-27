/** 编剧室存储：轮值 / 换班、提案、闸门评审从异议到表决到落定，幂等与并发保护。 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { createBookInvite, acceptBookInvite } from "../db/book-member-store.js";
import {
  penHolderOf, setPenOverride, saveRoomSettings, addProposal, listOpenProposals, resolveProposals,
  openGateReview, castGateVote, advanceGateReview, listDueGateReviews, listUnappliedGateReviews, markGateReviewApplied,
} from "../cocreation/store.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
const H = 3600_000;

describeDb("编剧室存储", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("writers-room"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES('room-book','编剧室书','{}','alice')");
    for (const who of ["bob", "carol"]) {
      await acceptBookInvite((await createBookInvite({ bookId: "room-book", createdBy: "alice" })).token, who);
    }
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("轮值主笔按加入顺序，换班优先", async () => {
    expect(await penHolderOf("room-book", "chapter:1", 1)).toBe("alice");
    expect(await penHolderOf("room-book", "chapter:2", 2)).toBe("bob");
    expect(await penHolderOf("room-book", "chapter:3", 3)).toBe("carol");
    await setPenOverride("room-book", "chapter:3", "alice", "carol");
    expect(await penHolderOf("room-book", "chapter:3", 3)).toBe("alice");
  });

  it("提案：本单元 + 全书通用的进上下文，采纳后不再出现", async () => {
    const a = await addProposal({ bookId: "room-book", unitKey: "chapter:2", authorUserId: "carol", content: "让反派先露个破绽" });
    await addProposal({ bookId: "room-book", authorUserId: "bob", content: "全书基调保持冷峻" });
    await addProposal({ bookId: "room-book", unitKey: "chapter:9", authorUserId: "bob", content: "第九章的事" });
    expect((await listOpenProposals("room-book", "chapter:2")).map((p) => p.content)).toEqual(["让反派先露个破绽", "全书基调保持冷峻"]);
    await resolveProposals("room-book", [a.id], "adopted");
    expect((await listOpenProposals("room-book", "chapter:2")).map((p) => p.content)).toEqual(["全书基调保持冷峻"]);
  });

  it("异议 → 表决 → 打回；同一闸门进行中只有一场", async () => {
    await saveRoomSettings("room-book", { objectionHours: 12, voteHours: 6 });
    const t0 = new Date("2026-10-02T00:00:00Z");
    const review = await openGateReview({ bookId: "room-book", loopId: "loop-1", stepId: "chapter_write-2", unitKey: "chapter:2", penHolder: "bob", now: t0 });
    expect((await openGateReview({ bookId: "room-book", loopId: "loop-1", stepId: "chapter_write-2", unitKey: "chapter:2", penHolder: "bob" })).id).toBe(review.id);

    await castGateVote(review.id, "carol", "reject", "节奏太快");
    const voting = await advanceGateReview(review.id, new Date(t0.getTime() + 1 * H));
    expect(voting?.review.status).toBe("voting");
    expect(voting?.decision.reason).toMatch(/异议/u);

    await castGateVote(review.id, "alice", "reject", "同意 carol");
    const done = await advanceGateReview(review.id, new Date(t0.getTime() + 2 * H));
    expect(done?.review.status).toBe("rejected");
    expect((await listUnappliedGateReviews()).map((r) => r.id)).toEqual([review.id]);
    expect(await markGateReviewApplied(review.id)).toBe(true);
    expect(await markGateReviewApplied(review.id)).toBe(false);
    expect(await listUnappliedGateReviews()).toEqual([]);
  });

  it("到期无人反对 → 被扫到 → 默许通过", async () => {
    const t0 = new Date("2026-10-02T00:00:00Z");
    const review = await openGateReview({ bookId: "room-book", loopId: "loop-1", stepId: "outline", unitKey: "", penHolder: "alice", now: t0 });
    expect(await listDueGateReviews(new Date(t0.getTime() + 11 * H))).toEqual([]);
    const later = new Date(t0.getTime() + 13 * H);
    expect(await listDueGateReviews(later)).toEqual([review.id]);
    const r = await advanceGateReview(review.id, later);
    expect(r?.review.status).toBe("passed");
    expect(r?.review.decisionReason).toMatch(/默许通过/u);
  });
});
