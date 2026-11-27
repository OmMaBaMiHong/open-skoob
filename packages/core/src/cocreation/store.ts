/**
 * 编剧室存储（3b）：编剧室规则、换班、提案、闸门评审与投票。
 * 规则判断在 rules.ts（纯函数）；这里只管读写，全部单表查询（全库禁 JOIN）。
 */
import { queryStrict } from "../db/pool.js";
import { listBookMembers } from "../db/book-member-store.js";
import { decideGate, penHolderFor, type GateDecision, type GateReviewStatus, type GateVote, type GateVoteChoice } from "./rules.js";

export interface RoomSettings {
  readonly rotationUnit: "chapter" | "volume";
  readonly objectionHours: number;
  readonly voteHours: number;
}

export const DEFAULT_ROOM_SETTINGS: RoomSettings = { rotationUnit: "chapter", objectionHours: 12, voteHours: 12 };

export async function readRoomSettings(bookId: string): Promise<RoomSettings> {
  const rows = await queryStrict<{ rotation_unit: "chapter" | "volume"; objection_hours: number; vote_hours: number }>(
    `SELECT rotation_unit, objection_hours, vote_hours FROM book_room_settings WHERE book_id = $1`, [bookId],
  );
  const r = rows[0];
  return r ? { rotationUnit: r.rotation_unit, objectionHours: r.objection_hours, voteHours: r.vote_hours } : DEFAULT_ROOM_SETTINGS;
}

export async function saveRoomSettings(bookId: string, input: Partial<RoomSettings>): Promise<RoomSettings> {
  const next = { ...await readRoomSettings(bookId), ...input };
  const clamp = (n: number) => Math.min(168, Math.max(1, Math.round(n)));
  const saved: RoomSettings = {
    rotationUnit: next.rotationUnit === "volume" ? "volume" : "chapter",
    objectionHours: clamp(next.objectionHours),
    voteHours: clamp(next.voteHours),
  };
  await queryStrict(
    `INSERT INTO book_room_settings (book_id, rotation_unit, objection_hours, vote_hours) VALUES ($1,$2,$3,$4)
     ON CONFLICT (book_id) DO UPDATE SET rotation_unit = EXCLUDED.rotation_unit,
       objection_hours = EXCLUDED.objection_hours, vote_hours = EXCLUDED.vote_hours, updated_at = now()`,
    [bookId, saved.rotationUnit, saved.objectionHours, saved.voteHours],
  );
  return saved;
}

/** 写作者（能当主笔、能投票）：发起人 + 共创者，按加入顺序。 */
export async function bookWriters(bookId: string): Promise<string[]> {
  return (await listBookMembers(bookId)).filter((m) => m.role === "owner" || m.role === "co_creator").map((m) => m.userId);
}

export async function setPenOverride(bookId: string, unitKey: string, userId: string, setBy: string): Promise<void> {
  await queryStrict(
    `INSERT INTO book_pen_override (book_id, unit_key, user_id, set_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (book_id, unit_key) DO UPDATE SET user_id = EXCLUDED.user_id, set_by = EXCLUDED.set_by, created_at = now()`,
    [bookId, unitKey, userId, setBy],
  );
}

/** 这个单元由谁当主笔（没有写作者时 null）。 */
export async function penHolderOf(bookId: string, unitKey: string, unitIndex: number): Promise<string | null> {
  const [writers, override] = await Promise.all([
    bookWriters(bookId),
    queryStrict<{ user_id: string }>(`SELECT user_id FROM book_pen_override WHERE book_id = $1 AND unit_key = $2`, [bookId, unitKey]),
  ]);
  return penHolderFor(unitIndex, writers, override[0]?.user_id ?? null);
}

/* ── 提案 ── */

export interface BookProposal {
  readonly id: number;
  readonly unitKey: string;
  readonly authorUserId: string;
  readonly content: string;
  readonly status: "open" | "adopted" | "dismissed";
  readonly createdAt: string;
}

export async function addProposal(input: { bookId: string; unitKey?: string; authorUserId: string; content: string }): Promise<BookProposal> {
  const rows = await queryStrict<RawProposal>(
    `INSERT INTO book_proposal (book_id, unit_key, author_user_id, content) VALUES ($1,$2,$3,$4)
     RETURNING id, unit_key, author_user_id, content, status, created_at`,
    [input.bookId, input.unitKey ?? "", input.authorUserId, input.content.slice(0, 2000)],
  );
  return toProposal(rows[0]!);
}

/** 进行中的提案：这个单元的 + 全书通用的。 */
export async function listOpenProposals(bookId: string, unitKey?: string): Promise<ReadonlyArray<BookProposal>> {
  const rows = await queryStrict<RawProposal>(
    `SELECT id, unit_key, author_user_id, content, status, created_at FROM book_proposal
      WHERE book_id = $1 AND status = 'open' AND ($2::text IS NULL OR unit_key IN ($2, ''))
      ORDER BY created_at`,
    [bookId, unitKey ?? null],
  );
  return rows.map(toProposal);
}

export async function resolveProposals(bookId: string, ids: ReadonlyArray<number>, status: "adopted" | "dismissed"): Promise<void> {
  if (ids.length === 0) return;
  await queryStrict(
    `UPDATE book_proposal SET status = $3, resolved_at = now() WHERE book_id = $1 AND id = ANY($2::bigint[]) AND status = 'open'`,
    [bookId, ids, status],
  );
}

interface RawProposal { id: string | number; unit_key: string; author_user_id: string; content: string; status: BookProposal["status"]; created_at: Date }
function toProposal(r: RawProposal): BookProposal {
  return { id: Number(r.id), unitKey: r.unit_key, authorUserId: r.author_user_id, content: r.content, status: r.status, createdAt: r.created_at.toISOString() };
}

/* ── 闸门评审 ── */

export interface GateReview {
  readonly id: number;
  readonly bookId: string;
  readonly loopId: string;
  readonly stepId: string;
  readonly unitKey: string;
  readonly penHolder: string;
  readonly status: GateReviewStatus;
  /** 主笔提交时选的动作附带的意见（打回重铸时的 feedback）；通过后原样交给闸门。 */
  readonly feedback: string;
  readonly objectionDeadline: string;
  readonly voteDeadline: string | null;
  readonly decisionReason: string;
  readonly decidedAt: string | null;
  readonly appliedAt: string | null;
  readonly votes: ReadonlyArray<GateVote>;
}

interface RawReview {
  id: string | number; book_id: string; loop_id: string; step_id: string; unit_key: string; pen_holder: string;
  status: GateReviewStatus; feedback: string; objection_deadline: Date; vote_deadline: Date | null; decision_reason: string;
  decided_at: Date | null; applied_at: Date | null;
}
const REVIEW_COLUMNS = `id, book_id, loop_id, step_id, unit_key, pen_holder, status, feedback, objection_deadline,
  vote_deadline, decision_reason, decided_at, applied_at`;

async function withVotes(rows: RawReview[]): Promise<GateReview[]> {
  if (rows.length === 0) return [];
  const votes = await queryStrict<{ review_id: string | number; user_id: string; choice: GateVoteChoice; reason: string }>(
    `SELECT review_id, user_id, choice, reason FROM book_gate_vote WHERE review_id = ANY($1::bigint[]) ORDER BY created_at`,
    [rows.map((r) => r.id)],
  );
  return rows.map((r) => ({
    id: Number(r.id), bookId: r.book_id, loopId: r.loop_id, stepId: r.step_id, unitKey: r.unit_key, penHolder: r.pen_holder,
    status: r.status, feedback: r.feedback, objectionDeadline: r.objection_deadline.toISOString(),
    voteDeadline: r.vote_deadline?.toISOString() ?? null, decisionReason: r.decision_reason,
    decidedAt: r.decided_at?.toISOString() ?? null, appliedAt: r.applied_at?.toISOString() ?? null,
    votes: votes.filter((v) => Number(v.review_id) === Number(r.id))
      .map((v) => ({ userId: v.user_id, choice: v.choice, ...(v.reason ? { reason: v.reason } : {}) })),
  }));
}

/** 主笔提交一个闸门：开异议窗口。同一闸门已有进行中的评审就返回那一场（幂等）。 */
export async function openGateReview(input: {
  bookId: string; loopId: string; stepId: string; unitKey: string; penHolder: string; feedback?: string; now?: Date;
}): Promise<GateReview> {
  const active = await activeGateReview(input.bookId, input.loopId, input.stepId);
  if (active) return active;
  const settings = await readRoomSettings(input.bookId);
  const now = input.now ?? new Date();
  const deadline = new Date(now.getTime() + settings.objectionHours * 3600_000);
  const rows = await queryStrict<RawReview>(
    `INSERT INTO book_gate_review (book_id, loop_id, step_id, unit_key, pen_holder, feedback, objection_deadline)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (book_id, loop_id, step_id) WHERE status IN ('objection','voting') DO NOTHING
     RETURNING ${REVIEW_COLUMNS}`,
    [input.bookId, input.loopId, input.stepId, input.unitKey, input.penHolder, input.feedback ?? "", deadline],
  );
  if (rows[0]) return (await withVotes(rows))[0]!;
  return (await activeGateReview(input.bookId, input.loopId, input.stepId))!;
}

export async function activeGateReview(bookId: string, loopId: string, stepId: string): Promise<GateReview | null> {
  const rows = await queryStrict<RawReview>(
    `SELECT ${REVIEW_COLUMNS} FROM book_gate_review
      WHERE book_id = $1 AND loop_id = $2 AND step_id = $3 AND status IN ('objection','voting')`,
    [bookId, loopId, stepId],
  );
  return (await withVotes(rows))[0] ?? null;
}

export async function readGateReview(id: number): Promise<GateReview | null> {
  const rows = await queryStrict<RawReview>(`SELECT ${REVIEW_COLUMNS} FROM book_gate_review WHERE id = $1`, [id]);
  return (await withVotes(rows))[0] ?? null;
}

/** 这本书最近的评审（进行中的在前）。 */
export async function listGateReviews(bookId: string, limit = 20): Promise<ReadonlyArray<GateReview>> {
  const rows = await queryStrict<RawReview>(
    `SELECT ${REVIEW_COLUMNS} FROM book_gate_review WHERE book_id = $1
      ORDER BY (status IN ('objection','voting')) DESC, created_at DESC LIMIT $2`,
    [bookId, limit],
  );
  return withVotes(rows);
}

export async function castGateVote(reviewId: number, userId: string, choice: GateVoteChoice, reason = ""): Promise<void> {
  await queryStrict(
    `INSERT INTO book_gate_vote (review_id, user_id, choice, reason) VALUES ($1,$2,$3,$4)
     ON CONFLICT (review_id, user_id) DO UPDATE SET choice = EXCLUDED.choice, reason = EXCLUDED.reason, created_at = now()`,
    [reviewId, userId, choice, reason.slice(0, 500)],
  );
}

/**
 * 按规则推进一场评审（投票后、到期时都调）。返回推进后的评审与这次的决定；
 * 状态没变时 decision.reason 为空。只在状态真的变化时写库（并发下用状态做乐观锁）。
 */
export async function advanceGateReview(reviewId: number, now = new Date()): Promise<{ review: GateReview; decision: GateDecision } | null> {
  const review = await readGateReview(reviewId);
  if (!review) return null;
  const [settings, writers] = await Promise.all([readRoomSettings(review.bookId), bookWriters(review.bookId)]);
  const decision = decideGate(
    {
      status: review.status, penHolder: review.penHolder,
      objectionDeadline: Date.parse(review.objectionDeadline),
      voteDeadline: review.voteDeadline ? Date.parse(review.voteDeadline) : null,
    },
    review.votes, writers, now.getTime(), settings.voteHours * 3600_000,
  );
  if (decision.status === review.status) return { review, decision: { status: decision.status, voteDeadline: decision.voteDeadline } };
  const final = decision.status === "passed" || decision.status === "rejected";
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_gate_review SET status = $2, vote_deadline = $3, decision_reason = $4,
            decided_at = CASE WHEN $5 THEN now() ELSE decided_at END
      WHERE id = $1 AND status = $6 RETURNING id`,
    [reviewId, decision.status, decision.voteDeadline ? new Date(decision.voteDeadline) : null, decision.reason ?? "", final, review.status],
  );
  if (rows.length === 0) return { review: (await readGateReview(reviewId))!, decision: { status: review.status, voteDeadline: decision.voteDeadline } };
  return { review: (await readGateReview(reviewId))!, decision };
}

/** 到期待推进的评审（异议窗口或表决窗口已过）。 */
export async function listDueGateReviews(now = new Date()): Promise<ReadonlyArray<number>> {
  const rows = await queryStrict<{ id: string }>(
    `SELECT id FROM book_gate_review
      WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND ((status = 'objection' AND objection_deadline <= $1) OR (status = 'voting' AND vote_deadline <= $1))
      ORDER BY id LIMIT 100`,
    [now],
  );
  return rows.map((r) => Number(r.id));
}

/** 已定（通过 / 打回）但还没交给创作循环执行的评审。 */
export async function listUnappliedGateReviews(): Promise<ReadonlyArray<GateReview>> {
  const rows = await queryStrict<RawReview>(
    `SELECT ${REVIEW_COLUMNS} FROM book_gate_review WHERE execution_host=coalesce(nullif(current_setting('skoob.execution_host',true),''),'shared') AND status IN ('passed','rejected') AND applied_at IS NULL ORDER BY id LIMIT 100`, [],
  );
  return withVotes(rows);
}

export async function markGateReviewApplied(reviewId: number): Promise<boolean> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_gate_review SET applied_at = now() WHERE id = $1 AND applied_at IS NULL RETURNING id`, [reviewId],
  );
  return rows.length > 0;
}

/** 主笔撤回自己提交的评审（打回重写自己的稿子）：直接结案，不再回写创作循环。 */
export async function withdrawGateReview(bookId: string, loopId: string, stepId: string, reason: string): Promise<GateReview | null> {
  const rows = await queryStrict<RawReview>(
    `UPDATE book_gate_review SET status = 'rejected', decision_reason = $4, decided_at = now(), applied_at = now()
      WHERE book_id = $1 AND loop_id = $2 AND step_id = $3 AND status IN ('objection','voting')
      RETURNING ${REVIEW_COLUMNS}`,
    [bookId, loopId, stepId, reason],
  );
  return (await withVotes(rows))[0] ?? null;
}

/** 某个流程上进行中的评审全部结案（支线并入重建了正史的流程，旧流程上的评审已无从回写）。 */
export async function closeLoopGateReviews(bookId: string, loopId: string, reason: string): Promise<number> {
  const rows = await queryStrict<{ id: string }>(
    `UPDATE book_gate_review SET status = 'rejected', decision_reason = $3, decided_at = now(), applied_at = now()
      WHERE book_id = $1 AND loop_id = $2 AND status IN ('objection','voting') RETURNING id`,
    [bookId, loopId, reason],
  );
  return rows.length;
}
