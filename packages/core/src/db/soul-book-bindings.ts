import type { SoulSubjectRef } from "@skoob/engine-contracts";
import type { Pool, PoolClient } from "pg";
import { GeneralAgentError } from "./general-agent-events.js";
import { invalidateProfileReads } from "../agents/profile-read-cache.js";

/**
 * Dual-track book access bindings for Soul subjects:
 * - Original cast/avatar relationships (`agent_book` / `user_assistant_book`) remain the read-only canon baseline.
 * - Explicit Bot bindings and unbinds live in `soul_subject_book` so toggling Bot access NEVER pollutes or deletes
 *   a novel's canonical cast list.
 */
export class SoulBookBindings {
  constructor(readonly pool: Pool | PoolClient) {}
  private async identity(subject: SoulSubjectRef) {
    const table = subject.namespace === "agent" ? "agent" : "user_assistant";
    const row = (await this.pool.query<{ id: string; owner_user_id: string | null }>(
      `SELECT id, owner_user_id FROM ${table} WHERE uid=$1`,
      [subject.uid],
    )).rows[0];
    if (!row) throw new GeneralAgentError("SOUL_NOT_FOUND", "原智能体不存在", 404);
    return {
      id: row.id,
      ownerId: row.owner_user_id ?? "",
      table: subject.namespace === "agent" ? "agent_book" : "user_assistant_book",
      column: subject.namespace === "agent" ? "agent_id" : "assistant_id",
    };
  }
  async list(subject: SoulSubjectRef, ownerId?: string): Promise<string[]> {
    const info = await this.identity(subject);
    const effectiveOwner = ownerId ?? info.ownerId;
    const base = (await this.pool.query<{ book_id: string }>(
      `SELECT book_id FROM ${info.table} WHERE ${info.column}=$1 ORDER BY book_id`,
      [info.id],
    )).rows.map(row => row.book_id);
    if (!effectiveOwner) return base;
    const overrides = (await this.pool.query<{ book_id: string; bound: boolean }>(
      `SELECT book_id, bound FROM soul_subject_book
       WHERE owner_id=$1 AND subject_namespace=$2 AND subject_uid=$3`,
      [effectiveOwner, subject.namespace, subject.uid],
    )).rows;
    const allowed = new Set(base);
    for (const row of overrides) {
      if (row.bound) allowed.add(row.book_id);
      else allowed.delete(row.book_id);
    }
    return [...allowed].sort();
  }
  /** Persist Bot book binding/unbinding in `soul_subject_book` without mutating canonical cast tables. */
  async set(subject: SoulSubjectRef, bookId: string, bound: boolean, ownerId?: string): Promise<void> {
    const info = await this.identity(subject);
    const effectiveOwner = ownerId ?? info.ownerId;
    if (!effectiveOwner) throw new GeneralAgentError("FORBIDDEN_RESOURCE", "缺少所有者身份，无法调整小说绑定", 403);
    await this.pool.query(
      `INSERT INTO soul_subject_book(owner_id, subject_namespace, subject_uid, book_id, bound, updated_at)
       VALUES($1, $2, $3, $4, $5, now())
       ON CONFLICT(owner_id, subject_namespace, subject_uid, book_id)
       DO UPDATE SET bound=EXCLUDED.bound, updated_at=now()`,
      [effectiveOwner, subject.namespace, subject.uid, bookId, bound],
    );
    invalidateProfileReads({ bookId, uid: subject.uid, projection: "pg" });
  }
}
