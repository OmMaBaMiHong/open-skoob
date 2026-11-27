import { randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import { queryStrict } from "../db/pool.js";
import { reserveUnlockTrade, claimUnlockDebit, markUnlockDebited, claimUnlockRefund, finishUnlockRefund, markUnlockDebitFailed } from "../db/book-unlock-store.js";
const buyerUserId = `settlement-test-${randomUUID()}`;
afterAll(async () => { await queryStrict("DELETE FROM book_unlock_trade WHERE buyer_user_id=$1", [buyerUserId]); });
it("uses one persisted trade and one debit claim across concurrent PostgreSQL connections", async () => {
  const input = { assetId: 90000001, assetSlug: "isolated-test", graphId: "isolated-test", buyerUserId,
    ownerUserId: null, price: 2, words: 300000, tierLabel: "test" };
  const trades = await Promise.all(Array.from({ length: 8 }, () => reserveUnlockTrade(input)));
  expect(new Set(trades.map(t => t.id)).size).toBe(1);
  const id = trades[0]!.id;
  expect((await Promise.all(Array.from({ length: 8 }, () => claimUnlockDebit(id)))).filter(Boolean)).toHaveLength(1);
  await markUnlockDebited(id);
  expect(await claimUnlockRefund(id)).toBe(true);
  await finishUnlockRefund(id, true);
  const next = await reserveUnlockTrade({ ...input, price: 10, words: 1200000, tierLabel: "new" });
  expect(next.id).not.toBe(id);
  const rows = await queryStrict<{ id: string; status: string; price: string; words: string; tier_label: string }>("SELECT id,status,price::text,words::text,tier_label FROM book_unlock_trade WHERE buyer_user_id=$1", [buyerUserId]);
  expect(rows).toContainEqual({ id, status: "refunded", price: "2", words: "300000", tier_label: "test" });
  expect(rows).toHaveLength(2);
  expect(await claimUnlockDebit(next.id)).toBe(true);
  await markUnlockDebitFailed(next.id);
  const retry = await reserveUnlockTrade(input);
  expect(retry.id).not.toBe(next.id);
  expect((await queryStrict("SELECT id FROM book_unlock_trade WHERE buyer_user_id=$1", [buyerUserId]))).toHaveLength(3);
});
