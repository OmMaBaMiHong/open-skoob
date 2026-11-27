/**
 * 编剧室规则（纯函数，零 IO）——docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步。
 *
 * 1. 轮值主笔：发起人 + 共创者按加入顺序轮值（第 n 个单元 → 第 (n-1) % 人数 位）；可手动换班。
 * 2. 闸门默许通过：主笔提交 → 异议窗口；期内有人反对 → 转表决；到期无人反对 → 通过。
 * 3. 表决：只有真人（发起人 / 共创者）投票，反对计作否决；任一方过半立即定；
 *    到期按已投票计，平票按主笔，一票没有按主笔版本——**任何情况都不会卡死**。
 * 4. 只有发起人一个写作者的书：不开窗口，行为与个人创作完全一样。
 */

export type GateVoteChoice = "approve" | "reject";

export interface GateVote {
  readonly userId: string;
  readonly choice: GateVoteChoice;
  readonly reason?: string;
}

export type GateReviewStatus = "objection" | "voting" | "passed" | "rejected";

export interface GateReviewState {
  readonly status: GateReviewStatus;
  /** 当值主笔（提交人）。平票、无票时按主笔。 */
  readonly penHolder: string;
  readonly objectionDeadline: number;
  /** 进入表决后才有。 */
  readonly voteDeadline: number | null;
}

export interface GateDecision {
  readonly status: GateReviewStatus;
  readonly voteDeadline: number | null;
  /** 为什么这样定（落进编剧室群里）。只有状态变化时才有。 */
  readonly reason?: string;
}

/** 写作者（能当主笔、能投票的人）按加入顺序排好：发起人在最前。 */
export function penHolderFor(unitIndex: number, writers: ReadonlyArray<string>, override?: string | null): string | null {
  if (override && writers.includes(override)) return override;
  if (writers.length === 0) return null;
  const i = Math.max(1, Math.floor(unitIndex));
  return writers[(i - 1) % writers.length]!;
}

/** 多于一个写作者才走编剧室闸门；一个人的书保持个人创作原样。 */
export function needsRoomGate(writers: ReadonlyArray<string>): boolean {
  return writers.length > 1;
}

/**
 * 推进一次闸门状态（反对 / 投票 / 时间到都调它）。已经定了的不再变。
 * @param writers 有投票权的人（发起人 + 共创者）
 */
export function decideGate(
  review: GateReviewState,
  votes: ReadonlyArray<GateVote>,
  writers: ReadonlyArray<string>,
  now: number,
  voteWindowMs: number,
): GateDecision {
  if (review.status === "passed" || review.status === "rejected") {
    return { status: review.status, voteDeadline: review.voteDeadline };
  }
  const valid = votes.filter((v) => writers.includes(v.userId));
  const objections = valid.filter((v) => v.choice === "reject" && v.userId !== review.penHolder);

  if (review.status === "objection") {
    if (objections.length > 0) {
      return { status: "voting", voteDeadline: now + voteWindowMs, reason: `有人提出异议，转入表决` };
    }
    if (now >= review.objectionDeadline) {
      return { status: "passed", voteDeadline: null, reason: "异议窗口内没人反对，默许通过" };
    }
    return { status: "objection", voteDeadline: null };
  }

  // 表决中。主笔本人默认站在自己的版本一边（没投就算赞成）。
  const ballots = new Map(valid.map((v) => [v.userId, v.choice]));
  if (!ballots.has(review.penHolder)) ballots.set(review.penHolder, "approve");
  let approve = 0;
  let reject = 0;
  for (const choice of ballots.values()) (choice === "approve" ? approve += 1 : reject += 1);
  const half = writers.length / 2;
  if (approve > half) return { status: "passed", voteDeadline: review.voteDeadline, reason: `表决通过（${approve} 赞成 / ${reject} 反对）` };
  if (reject > half) return { status: "rejected", voteDeadline: review.voteDeadline, reason: `表决打回（${approve} 赞成 / ${reject} 反对）` };
  const deadline = review.voteDeadline ?? now;
  if (ballots.size >= writers.length || now >= deadline) {
    if (reject > approve) return { status: "rejected", voteDeadline: review.voteDeadline, reason: `表决打回（${approve} 赞成 / ${reject} 反对）` };
    const why = approve === reject ? "平票，按主笔的版本" : now >= deadline && ballots.size < writers.length ? "表决到期" : "表决结束";
    return { status: "passed", voteDeadline: review.voteDeadline, reason: `${why}，通过（${approve} 赞成 / ${reject} 反对）` };
  }
  return { status: "voting", voteDeadline: review.voteDeadline };
}
