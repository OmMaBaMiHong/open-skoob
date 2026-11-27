import type { SoulSubjectRef } from "@skoob/engine-contracts";
import type { Pool, PoolClient } from "pg";
import { GeneralAgentError } from "./general-agent-events.js";
import { invalidateProfileReads } from "../agents/profile-read-cache.js";

/** The original cast/avatar relationships are the authority; there is no second Bot ACL table. */
export class SoulBookBindings {
  constructor(readonly pool: Pool | PoolClient) {}
  private async identity(subject: SoulSubjectRef) {
    const table = subject.namespace === "agent" ? "agent" : "user_assistant";
    const row = (await this.pool.query<{ id: string }>(`SELECT id FROM ${table} WHERE uid=$1`, [subject.uid])).rows[0];
    if (!row) throw new GeneralAgentError("SOUL_NOT_FOUND", "原智能体不存在", 404);
    return { id: row.id, table: subject.namespace === "agent" ? "agent_book" : "user_assistant_book",
      column: subject.namespace === "agent" ? "agent_id" : "assistant_id" };
  }
  async list(subject: SoulSubjectRef): Promise<string[]> {
    const { id, table, column } = await this.identity(subject);
    return (await this.pool.query<{ book_id: string }>(`SELECT book_id FROM ${table} WHERE ${column}=$1 ORDER BY book_id`, [id])).rows.map(row => row.book_id);
  }
  /** An individual toggle avoids overwriting another tab's additions and preserves role/weight metadata. */
  async set(subject: SoulSubjectRef, bookId: string, bound: boolean): Promise<void> {
    const { id, table, column } = await this.identity(subject);
    if (bound) await this.pool.query(`INSERT INTO ${table}(${column},book_id) VALUES($1,$2) ON CONFLICT(${column},book_id) DO NOTHING`, [id, bookId]);
    else await this.pool.query(`DELETE FROM ${table} WHERE ${column}=$1 AND book_id=$2`, [id, bookId]);
    invalidateProfileReads({ bookId, uid: subject.uid, projection: "pg" });
  }
}
