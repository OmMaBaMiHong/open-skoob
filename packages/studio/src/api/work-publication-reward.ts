import { queryStrict } from "@skoob/core/db";
import { isLocalService } from "./runtime-env.js";
import { payPredefinedReward, quotePredefinedReward } from "./sub2api-balance.js";

export const WORK_PUBLICATION_REWARD_YUAN = 1;
type RewardKind = "long" | "short" | "screenplay" | "deconstruction";
type RewardRow = { id: string; receipt_code: string; amount_yuan: number; gateway_origin: string | null; credit_amount: string | null; paid_at: Date | null };

export function mayEarnWorkPublicationReward(owner: string) {
  // The platform verifies completed work against its own execution data and owns the balance ledger.
  return !isLocalService() && /^[1-9]\d*$/u.test(owner) && Number.isSafeInteger(Number(owner));
}

export async function reserveWorkPublicationReward(db: { query(text: string, values: unknown[]): Promise<unknown> }, kind: RewardKind, publicationId: string, owner: string) {
  await db.query(`INSERT INTO work_publication_reward (kind,publication_id,owner_user_id,amount_yuan)
    VALUES ($1,$2,$3,$4) ON CONFLICT (kind,publication_id) DO NOTHING`, [kind, publicationId, owner, WORK_PUBLICATION_REWARD_YUAN]);
}

async function findReward(kind: RewardKind, publicationId: string, owner: string) {
  const [row] = await queryStrict<RewardRow>(`SELECT id::text,receipt_code,amount_yuan,gateway_origin,credit_amount,paid_at
    FROM work_publication_reward WHERE kind=$1 AND publication_id=$2 AND owner_user_id=$3`, [kind, publicationId, owner]);
  return row;
}

export async function readWorkPublicationReward(kind: RewardKind, publicationId: string, owner: string) {
  const row = await findReward(kind, publicationId, owner);
  return row ? { amountYuan: row.amount_yuan, status: row.paid_at ? "paid" as const : "pending" as const } : undefined;
}

export async function settleWorkPublicationReward(kind: RewardKind, publicationId: string, owner: string) {
  let row = await findReward(kind, publicationId, owner);
  if (!row) return undefined;
  const amountYuan = row.amount_yuan;
  if (row.paid_at) return { amountYuan, status: "paid" as const };
  try {
    if (!row.credit_amount) {
      const quote = await quotePredefinedReward(amountYuan);
      await queryStrict(`UPDATE work_publication_reward SET gateway_origin=$2,credit_amount=$3
        WHERE id=$1 AND credit_amount IS NULL`, [row.id, quote.origin, quote.amount]);
      row = (await findReward(kind, publicationId, owner))!;
    }
    if (!row.paid_at) {
      await payPredefinedReward({ userId: owner, origin: row.gateway_origin!, amount: Number(row.credit_amount),
        code: `skoob-work-publication-${row.receipt_code}`, notes: `Skoob 完结作品公开奖励 ¥${amountYuan}` });
      await queryStrict("UPDATE work_publication_reward SET paid_at=now() WHERE id=$1 AND paid_at IS NULL", [row.id]);
    }
    return { amountYuan, status: "paid" as const };
  } catch {
    return { amountYuan, status: "pending" as const };
  }
}
