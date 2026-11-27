/** 贡献统计：共创前的章节算发起人；评审通过的章节算当值主笔；并入的支线章节算支线作者；采纳的提案计分。 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { acceptBookInvite, createBookInvite } from "../db/book-member-store.js";
import { upsertChapter } from "../db/book-store.js";
import { contributionShares, recordRevenueSplit, revenueSummary } from "../cocreation/revenue.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

describeDb("共创贡献统计", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("co-contribution"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES('cb','共创书','{}','alice')");
    await acceptBookInvite((await createBookInvite({ bookId: "cb", createdBy: "alice" })).token, "bob");
    for (let n = 1; n <= 5; n += 1) {
      await upsertChapter("cb", { number: n, title: `${n}`, status: "approved", wordCount: 100, objectPath: `chapters/${n}.md`, contentSha256: "", meta: {} });
    }
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("1-2 章共创前（alice），第 3 章 bob 当主笔通过，第 4-5 章 bob 的支线并入；bob 一条提案被采纳", async () => {
    await pg.pool.query(`INSERT INTO book_gate_review(book_id,loop_id,step_id,unit_key,pen_holder,status,objection_deadline,decided_at)
      VALUES('cb','l','chapter_write-3','chapter:3','bob','passed',now(),now())`);
    await pg.pool.query(`INSERT INTO book_branch(branch_book_id,canon_book_id,fork_chapter,created_by,status,merged_until)
      VALUES('cb-支线','cb',3,'bob','merged',5)`);
    await pg.pool.query(`INSERT INTO book_proposal(book_id,author_user_id,content,status) VALUES('cb','bob','加个反转','adopted'),('cb','bob','没采纳的','open')`);
    const shares = await contributionShares("cb");
    expect(shares.map((s) => [s.userId, s.chapters, s.proposals])).toEqual([["alice", 2, 0], ["bob", 3, 1]]);
    expect(shares.reduce((sum, s) => sum + s.shareBps, 0)).toBe(10000);
    expect(shares[1]!.shareBps).toBeGreaterThan(shares[0]!.shareBps);

    await recordRevenueSplit({ tradeId: "t1", bookId: "cb", assetId: "9", price: 10, shares });
    await recordRevenueSplit({ tradeId: "t1", bookId: "cb", assetId: "9", price: 10, shares });
    const summary = await revenueSummary("cb");
    expect(summary.reduce((sum, r) => sum + r.amount, 0)).toBeCloseTo(10, 2);
    expect(summary.every((r) => r.trades === 1)).toBe(true);
  });
});
