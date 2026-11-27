/**
 * 全员确认卡（3d）：不可逆、影响所有人的操作要全体写作者同意。
 *   - 发起人自动算同意；移除成员时被移除的人不计票；
 *   - 任一人反对 → 作废；全员同意 → 待执行；7 天没凑齐 → 作废（不执行）。
 * 规则判断 `decideConsensus` 是纯函数；执行（真正删书 / 移除）由调用方在状态变成 approved 后做。
 */
import { queryStrict } from "../db/pool.js";

export type ConsensusAction = "delete_book" | "remove_member" | "publish";
export type ConsensusStatus = "pending" | "approved" | "rejected" | "expired" | "executed" | "failed";

export const CONSENSUS_TTL_MS = 7 * 24 * 3600_000;

export interface ConsensusRequest {
  readonly id: number;
  readonly bookId: string;
  readonly action: ConsensusAction;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly requestedBy: string;
  readonly status: ConsensusStatus;
  readonly reason: string;
  readonly expiresAt: string;
  readonly votes: ReadonlyArray<{ readonly userId: string; readonly choice: "approve" | "reject" }>;
}

/** 谁要表态：全体写作者，去掉被移除的那个人。 */
export function consensusVoters(writers: ReadonlyArray<string>, action: ConsensusAction, payload: Readonly<Record<string, unknown>>): string[] {
  const target = action === "remove_member" && typeof payload.target === "string" ? payload.target : null;
  return writers.filter((w) => w !== target);
}

export function decideConsensus(input: {
  readonly status: ConsensusStatus;
  readonly requestedBy: string;
  readonly voters: ReadonlyArray<string>;
  readonly votes: ReadonlyArray<{ userId: string; choice: "approve" | "reject" }>;
  readonly expiresAt: number;
  readonly now: number;
}): { status: ConsensusStatus; reason?: string } {
  if (input.status !== "pending") return { status: input.status };
  const ballots = new Map(input.votes.filter((v) => input.voters.includes(v.userId)).map((v) => [v.userId, v.choice]));
  if (input.voters.includes(input.requestedBy) && !ballots.has(input.requestedBy)) ballots.set(input.requestedBy, "approve");
  if ([...ballots.values()].includes("reject")) return { status: "rejected", reason: "有人不同意，作废" };
  if (input.voters.every((v) => ballots.get(v) === "approve")) return { status: "approved", reason: "全员同意" };
  if (input.now >= input.expiresAt) return { status: "expired", reason: "7 天内没有全员同意，作废" };
  return { status: "pending" };
}

interface RawRequest {
  id: string | number; book_id: string; action: ConsensusAction; payload: Record<string, unknown> | null; requested_by: string;
  status: ConsensusStatus; reason: string; expires_at: Date;
}
const COLUMNS = "id, book_id, action, payload, requested_by, status, reason, expires_at";

async function withVotes(rows: RawRequest[]): Promise<ConsensusRequest[]> {
  if (rows.length === 0) return [];
  const votes = await queryStrict<{ request_id: string | number; user_id: string; choice: "approve" | "reject" }>(
    `SELECT request_id, user_id, choice FROM book_consensus_vote WHERE request_id = ANY($1::bigint[]) ORDER BY created_at`,
    [rows.map((r) => r.id)],
  );
  return rows.map((r) => ({
    id: Number(r.id), bookId: r.book_id, action: r.action, payload: r.payload ?? {}, requestedBy: r.requested_by,
    status: r.status, reason: r.reason, expiresAt: r.expires_at.toISOString(),
    votes: votes.filter((v) => Number(v.request_id) === Number(r.id)).map((v) => ({ userId: v.user_id, choice: v.choice })),
  }));
}

/** 发起一张确认卡；同一动作（同一目标）已有进行中的卡就返回那张。 */
export async function openConsensus(input: {
  bookId: string; action: ConsensusAction; payload?: Record<string, unknown>; requestedBy: string; now?: Date;
}): Promise<ConsensusRequest> {
  const payload = input.payload ?? {};
  const expires = new Date((input.now ?? new Date()).getTime() + CONSENSUS_TTL_MS);
  const inserted = await queryStrict<RawRequest>(
    `INSERT INTO book_consensus_request (book_id, action, payload, requested_by, expires_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (book_id, action, (payload->>'target')) WHERE status = 'pending' DO NOTHING
     RETURNING ${COLUMNS}`,
    [input.bookId, input.action, JSON.stringify(payload), input.requestedBy, expires],
  );
  if (inserted[0]) return (await withVotes(inserted))[0]!;
  const existing = await queryStrict<RawRequest>(
    `SELECT ${COLUMNS} FROM book_consensus_request
      WHERE book_id = $1 AND action = $2 AND status = 'pending' AND (payload->>'target') IS NOT DISTINCT FROM $3`,
    [input.bookId, input.action, typeof payload.target === "string" ? payload.target : null],
  );
  return (await withVotes(existing))[0]!;
}

export async function readConsensus(id: number): Promise<ConsensusRequest | null> {
  return (await withVotes(await queryStrict<RawRequest>(`SELECT ${COLUMNS} FROM book_consensus_request WHERE id = $1`, [id])))[0] ?? null;
}

export async function listConsensus(bookId: string, limit = 20): Promise<ReadonlyArray<ConsensusRequest>> {
  return withVotes(await queryStrict<RawRequest>(
    `SELECT ${COLUMNS} FROM book_consensus_request WHERE book_id = $1 ORDER BY (status = 'pending') DESC, created_at DESC LIMIT $2`,
    [bookId, limit],
  ));
}

export async function castConsensusVote(requestId: number, userId: string, choice: "approve" | "reject"): Promise<void> {
  await queryStrict(
    `INSERT INTO book_consensus_vote (request_id, user_id, choice) VALUES ($1,$2,$3)
     ON CONFLICT (request_id, user_id) DO UPDATE SET choice = EXCLUDED.choice, created_at = now()`,
    [requestId, userId, choice],
  );
}

/** 状态迁移带前置状态（approved → executed 只有一个执行者能拿到）。 */
export async function moveConsensus(id: number, from: ConsensusStatus, to: ConsensusStatus, reason = ""): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_consensus_request SET status = $3, reason = CASE WHEN $4 = '' THEN reason ELSE $4 END,
            decided_at = COALESCE(decided_at, now())
      WHERE id = $1 AND status = $2 RETURNING id`,
    [id, from, to, reason],
  );
  return rows.length > 0;
}

/** 已过期还在 pending 的卡。 */
export async function listExpiredConsensus(now = new Date()): Promise<ReadonlyArray<number>> {
  const rows = await queryStrict<{ id: string }>(
    `SELECT id FROM book_consensus_request WHERE status = 'pending' AND expires_at <= $1 LIMIT 100`, [now],
  );
  return rows.map((r) => Number(r.id));
}
