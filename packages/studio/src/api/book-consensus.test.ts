/**
 * 全员确认卡（3d）：一个人的书直接执行；多写作者的书成卡，全员同意才执行（只执行一次），
 * 一人反对即作废；移除成员时被移除的人不计票；发起人退出转给最早加入的共创者。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import { acceptBookInvite, bookRole, createBookInvite, transferBookOwnership } from "@skoob/core/db";
import { castConsensusVote } from "@skoob/core";
import { createBookConsensus } from "./book-consensus.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;
const executed = vi.fn(async () => "done");

function consensus() {
  const c = createBookConsensus({ broadcast: vi.fn(), runAsUser: async (_u, fn) => fn() });
  c.register("delete_book", executed);
  c.register("remove_member", executed);
  return c;
}

describeDb("全员确认卡", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book_consensus"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    vi.clearAllMocks();
    await pg.pool.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES('co-book','共创书','{}','alice')");
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("一个人的书：直接执行", async () => {
    const r = await consensus().requestOrRun({ bookId: "co-book", action: "delete_book", requestedBy: "alice" });
    expect(r).toEqual({ executed: "done" });
    expect(executed).toHaveBeenCalledTimes(1);
  });

  describe("三位写作者", () => {
    beforeEach(async () => {
      for (const who of ["bob", "carol"]) await acceptBookInvite((await createBookInvite({ bookId: "co-book", createdBy: "alice" })).token, who);
    });

    it("删书：成卡；全员同意才执行，且只执行一次", async () => {
      const c = consensus();
      const r = await c.requestOrRun({ bookId: "co-book", action: "delete_book", requestedBy: "alice" });
      expect("consensus" in r && r.consensus.status).toBe("pending");
      const id = ("consensus" in r) ? r.consensus.id : 0;
      await castConsensusVote(id, "bob", "approve");
      expect((await c.settle(id))?.status).toBe("pending");
      expect(executed).not.toHaveBeenCalled();
      await castConsensusVote(id, "carol", "approve");
      expect((await c.settle(id))?.status).toBe("executed");
      await c.settle(id);
      expect(executed).toHaveBeenCalledTimes(1);
    });

    it("一人反对即作废", async () => {
      const c = consensus();
      const r = await c.requestOrRun({ bookId: "co-book", action: "delete_book", requestedBy: "alice" });
      const id = ("consensus" in r) ? r.consensus.id : 0;
      await castConsensusVote(id, "carol", "reject");
      expect((await c.settle(id))?.status).toBe("rejected");
      expect(executed).not.toHaveBeenCalled();
    });

    it("移除 carol：carol 不计票，bob 同意即执行", async () => {
      const c = consensus();
      const r = await c.requestOrRun({ bookId: "co-book", action: "remove_member", requestedBy: "alice", payload: { target: "carol" } });
      const id = ("consensus" in r) ? r.consensus.id : 0;
      await castConsensusVote(id, "carol", "reject");
      await castConsensusVote(id, "bob", "approve");
      expect((await c.settle(id))?.status).toBe("executed");
    });

    it("发起人退出：转给最早加入的共创者", async () => {
      expect(await transferBookOwnership("co-book", "alice")).toBe("bob");
      expect(await bookRole("co-book", "bob")).toBe("owner");
      expect(await bookRole("co-book", "alice")).toBeNull();
      expect(await bookRole("co-book", "carol")).toBe("co_creator");
    });
  });
});
