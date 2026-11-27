import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { PublicEventSchema, type PublicEvent, type PublicEventData } from "../agent/general/contracts.js";

export class GeneralAgentError extends Error {
  constructor(readonly code: string, message: string, readonly httpStatus = 409) {
    super(message);
    this.name = "GeneralAgentError";
  }
}

/** Caller owns a transaction; increment and event insertion commit together. */
export async function appendGeneralEvent(
  db: PoolClient, ownerId: string, sessionId: string, runId: string, data: PublicEventData,
): Promise<PublicEvent> {
  const checked = PublicEventSchema.parse({ ...data, eventId: randomUUID(), sessionId, runId, seq: 1, createdAt: new Date().toISOString() });
  const result = await db.query<{ public_event_seq: string }>(
    `UPDATE agent_session SET public_event_seq=public_event_seq+1, updated_at=now()
     WHERE slug=$1 AND owner_user_id=$2 AND general_contract_version=1 RETURNING public_event_seq`, [sessionId, ownerId],
  );
  if (!result.rows[0]) throw new GeneralAgentError("NOT_FOUND", "会话不存在", 404);
  const event = { ...checked, seq: Number(result.rows[0].public_event_seq) } as PublicEvent;
  await db.query(
    `INSERT INTO agent_public_event(event_id,owner_id,session_id,run_id,seq,type,payload,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [event.eventId, ownerId, sessionId, runId, event.seq, event.type, event.payload, event.createdAt],
  );
  return event;
}

export function eventFromRow(row: Record<string, unknown>): PublicEvent {
  return PublicEventSchema.parse({ eventId: row.event_id, sessionId: row.session_id, runId: row.run_id,
    seq: Number(row.seq), type: row.type, payload: row.payload,
    createdAt: (row.created_at as Date).toISOString() });
}
