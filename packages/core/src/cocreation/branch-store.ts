/** 支线登记（3c）：哪本书是从哪本正史的第几章拉出来的、并入到哪了。 */
import { queryStrict } from "../db/pool.js";

export type BranchStatus = "open" | "merging" | "merged" | "abandoned";

export interface BookBranch {
  readonly branchBookId: string;
  readonly canonBookId: string;
  readonly forkChapter: number;
  readonly createdBy: string;
  readonly status: BranchStatus;
  readonly mergedUntil: number | null;
  readonly createdAt: string;
}

interface RawBranch {
  branch_book_id: string; canon_book_id: string; fork_chapter: number; created_by: string;
  status: BranchStatus; merged_until: number | null; created_at: Date;
}
const toBranch = (r: RawBranch): BookBranch => ({
  branchBookId: r.branch_book_id, canonBookId: r.canon_book_id, forkChapter: r.fork_chapter, createdBy: r.created_by,
  status: r.status, mergedUntil: r.merged_until, createdAt: r.created_at.toISOString(),
});
const COLUMNS = "branch_book_id, canon_book_id, fork_chapter, created_by, status, merged_until, created_at";

export async function recordBranch(input: { branchBookId: string; canonBookId: string; forkChapter: number; createdBy: string }): Promise<BookBranch> {
  const rows = await queryStrict<RawBranch>(
    `INSERT INTO book_branch (branch_book_id, canon_book_id, fork_chapter, created_by) VALUES ($1,$2,$3,$4) RETURNING ${COLUMNS}`,
    [input.branchBookId, input.canonBookId, input.forkChapter, input.createdBy],
  );
  return toBranch(rows[0]!);
}

export async function readBranch(branchBookId: string): Promise<BookBranch | null> {
  const rows = await queryStrict<RawBranch>(`SELECT ${COLUMNS} FROM book_branch WHERE branch_book_id = $1`, [branchBookId]);
  return rows[0] ? toBranch(rows[0]) : null;
}

export async function listBranches(canonBookId: string): Promise<ReadonlyArray<BookBranch>> {
  const rows = await queryStrict<RawBranch>(`SELECT ${COLUMNS} FROM book_branch WHERE canon_book_id = $1 ORDER BY created_at DESC`, [canonBookId]);
  return rows.map(toBranch);
}

/** 状态迁移带前置状态（并发下只有一个人能把 open 改成 merging）。 */
export async function moveBranch(branchBookId: string, from: BranchStatus, to: BranchStatus, mergedUntil?: number): Promise<boolean> {
  const rows = await queryStrict<{ branch_book_id: string }>(
    `UPDATE book_branch SET status = $3,
            merged_until = COALESCE($4, merged_until),
            merged_at = CASE WHEN $3 = 'merged' THEN now() ELSE merged_at END
      WHERE branch_book_id = $1 AND status = $2 RETURNING branch_book_id`,
    [branchBookId, from, to, mergedUntil ?? null],
  );
  return rows.length > 0;
}
