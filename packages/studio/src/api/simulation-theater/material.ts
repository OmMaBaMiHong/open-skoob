import { normalizeSimulationMaterial } from '@skoob/engine-contracts';
import type { ChatMessageRecord, ChatSessionRecord } from '@skoob/core/db';

/** Read projection only: old messages are neither rewritten nor sent to a model. */
export function withSimulationMaterial(session: ChatSessionRecord, message: ChatMessageRecord): ChatMessageRecord {
  if (message.senderKind !== 'agent') return message;
  const meta = message.meta ?? {};
  const material = normalizeSimulationMaterial(meta.material ?? meta.performance ?? meta, {
    dialogue: message.content,
    character: { name: message.senderName,
      ...(message.senderRef && message.senderRef !== message.senderName ? { uid: message.senderRef } : {}) },
    source: { bookId: session.bookId, ...(session.runId ? { runId: session.runId } : {}),
      ...(session.stage ? { stage: session.stage } : {}), ...(typeof session.chapter === 'number' ? { chapter: session.chapter } : {}),
      ...(typeof message.round === 'number' ? { round: message.round } : {}),
      messageId: message.id, sequence: message.seq, ...(message.action ? { actionType: message.action } : {}),
      ...(message.createdAt ? { recordedAt: message.createdAt } : {}) },
  });
  return { ...message, meta: { ...meta, material } };
}
