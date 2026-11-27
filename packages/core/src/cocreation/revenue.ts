/**
 * 共创贡献与收入份额（3d）。
 *
 * 份额 = 一半按人头平分（共同拥有，在场就有份）+ 一半按贡献：
 *   - 当主笔写进正史的章节：每章 1 分（并入正史的支线章节算支线作者；共创开始前的章节算发起人）；
 *   - 被采纳的提案：每条 0.2 分。
 * 以万分比（bps）表示，合计正好 10000，取整尾差给发起人。
 */
import { queryStrict } from "../db/pool.js";
import { listChapters } from "../db/book-store.js";
import { bookWriters } from "./store.js";

export const PROPOSAL_POINTS = 0.2;

export interface ContributionShare {
  readonly userId: string;
  readonly chapters: number;
  readonly proposals: number;
  readonly points: number;
  readonly shareBps: number;
}

/** 纯函数：写作者（发起人在最前）+ 各自的章数、提案数 → 份额。 */
export function computeShares(
  writers: ReadonlyArray<string>,
  chapters: ReadonlyMap<string, number>,
  proposals: ReadonlyMap<string, number>,
): ContributionShare[] {
  if (writers.length === 0) return [];
  const rows = writers.map((userId) => {
    const c = chapters.get(userId) ?? 0;
    const p = proposals.get(userId) ?? 0;
    return { userId, chapters: c, proposals: p, points: c + p * PROPOSAL_POINTS };
  });
  const total = rows.reduce((sum, r) => sum + r.points, 0);
  const raw = rows.map((r) => 0.5 / writers.length + 0.5 * (total > 0 ? r.points / total : 1 / writers.length));
  const bps = raw.map((x) => Math.floor(x * 10000));
  bps[0] = bps[0]! + (10000 - bps.reduce((a, b) => a + b, 0));
  return rows.map((r, i) => ({ ...r, points: Math.round(r.points * 100) / 100, shareBps: bps[i]! }));
}

/** 这本书每个写作者的贡献与份额（现算，基于编剧室评审、支线并入与提案记录）。 */
export async function contributionShares(bookId: string): Promise<ContributionShare[]> {
  const writers = await bookWriters(bookId);
  if (writers.length === 0) return [];
  const owner = writers[0]!;

  // 正史已写的连续章节数。
  const written = (await listChapters(bookId)).filter((c) => c.objectPath && c.wordCount > 0).map((c) => c.number).sort((a, b) => a - b);
  let total = 0;
  while (written[total] === total + 1) total += 1;

  const credited = new Map<number, string>();
  // 编剧室里通过的正文闸门：第 N 章算当值主笔。
  const passed = await queryStrict<{ step_id: string; pen_holder: string }>(
    `SELECT step_id, pen_holder FROM book_gate_review WHERE book_id = $1 AND status = 'passed' ORDER BY decided_at`, [bookId],
  );
  for (const r of passed) {
    const n = Number(/^chapter_write-(\d+)$/u.exec(r.step_id)?.[1] ?? NaN);
    if (Number.isFinite(n)) credited.set(n, r.pen_holder);
  }
  // 并入正史的支线章节：算支线作者。
  const merged = await queryStrict<{ created_by: string; fork_chapter: number; merged_until: number | null }>(
    `SELECT created_by, fork_chapter, merged_until FROM book_branch WHERE canon_book_id = $1 AND status = 'merged'`, [bookId],
  );
  for (const b of merged) for (let n = b.fork_chapter + 1; n <= (b.merged_until ?? b.fork_chapter); n += 1) credited.set(n, b.created_by);

  const chapters = new Map<string, number>();
  for (let n = 1; n <= total; n += 1) {
    const who = credited.get(n);
    // 共创开始前（没有评审记录）的章节、或评审人已离开的：算发起人。
    const holder = who && writers.includes(who) ? who : owner;
    chapters.set(holder, (chapters.get(holder) ?? 0) + 1);
  }
  const proposals = new Map((await queryStrict<{ author_user_id: string; n: string }>(
    `SELECT author_user_id, count(*)::text AS n FROM book_proposal WHERE book_id = $1 AND status = 'adopted' GROUP BY author_user_id`, [bookId],
  )).map((r) => [r.author_user_id, Number(r.n)]));
  return computeShares(writers, chapters, proposals);
}

/** 记一笔收入的拆分（幂等：同一笔交易重复记不会多出行）。 */
export async function recordRevenueSplit(input: {
  tradeId: string; bookId: string; assetId: string; price: number; shares: ReadonlyArray<ContributionShare>;
}): Promise<void> {
  for (const share of input.shares) {
    await queryStrict(
      `INSERT INTO book_revenue_split (trade_id, book_id, asset_id, user_id, share_bps, price, basis)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (trade_id, user_id) DO NOTHING`,
      [input.tradeId, input.bookId, input.assetId, share.userId, share.shareBps, input.price,
        JSON.stringify({ chapters: share.chapters, proposals: share.proposals, points: share.points })],
    );
  }
}

/** 这本书的收入记账汇总：每人累计记账的份额金额（price × bps，未结算）。 */
export async function revenueSummary(bookId: string): Promise<ReadonlyArray<{ userId: string; trades: number; amount: number }>> {
  const rows = await queryStrict<{ user_id: string; trades: string; amount: string | null }>(
    `SELECT user_id, count(*)::text AS trades, sum(price * share_bps / 10000)::text AS amount
       FROM book_revenue_split WHERE book_id = $1 GROUP BY user_id`, [bookId],
  );
  return rows.map((r) => ({ userId: r.user_id, trades: Number(r.trades), amount: Math.round(Number(r.amount ?? 0) * 100) / 100 }));
}
