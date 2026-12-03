interface Part { offset: number; text: string }
interface ThinkingOutput {
  startedAt: number;
  updatedAt: number;
  parts: Part[];
}

export interface ChapterThinking extends ThinkingOutput {
  bookId: string;
  stepId: string;
  workflowId?: string;
  attempt?: number;
  requestId?: string;
}

export interface IntentThinking extends ThinkingOutput {
  sessionId: string;
  runId: string;
}

/** Live and reconnect delivery can overlap. Keep every received range once. */
function mergeThinkingOutput(previous: ThinkingOutput | null, event: Record<string, unknown>, sameRun: boolean): ThinkingOutput | null {
  const { startedAt, offset, text } = event;
  if (typeof startedAt !== "number" || typeof offset !== "number" || typeof text !== "string" || !text) return previous;
  if (previous && previous.startedAt > startedAt) return previous;
  const same = sameRun && previous?.startedAt === startedAt;
  const parts = same ? previous.parts : [];
  if (parts.some(part => part.offset <= offset && part.offset + part.text.length >= offset + text.length)) return previous;
  const merged: Part[] = [];
  for (const part of [...parts, {offset, text}].sort((a,b) => a.offset - b.offset)) {
    const last = merged.at(-1);
    if (!last || last.offset + last.text.length < part.offset) merged.push({...part});
    else last.text += part.text.slice(last.offset + last.text.length - part.offset);
  }
  return { startedAt, updatedAt: Math.max(same ? previous.updatedAt : startedAt, typeof event.updatedAt === "number" ? event.updatedAt : startedAt), parts: merged };
}

export function mergeChapterThinking(previous: ChapterThinking | null, event: Record<string, unknown>): ChapterThinking | null {
  const {bookId, stepId, workflowId, attempt, requestId} = event;
  if (typeof bookId !== "string" || typeof stepId !== "string") return previous;
  const currentBook = previous?.bookId === bookId ? previous : null;
  const next = mergeThinkingOutput(currentBook, event, currentBook?.stepId === stepId && currentBook.requestId === requestId);
  if (!next || next === currentBook) return previous;
  return { ...next, bookId, stepId, workflowId: typeof workflowId === "string" ? workflowId : undefined,
    attempt: typeof attempt === "number" ? attempt : undefined, requestId: typeof requestId === "string" ? requestId : undefined,
  };
}

export function mergeIntentThinking(previous: IntentThinking | null, event: Record<string, unknown>): IntentThinking | null {
  const { sessionId, runId } = event;
  if (typeof sessionId !== "string" || typeof runId !== "string") return previous;
  const currentSession = previous?.sessionId === sessionId ? previous : null;
  const next = mergeThinkingOutput(currentSession, event, currentSession?.runId === runId);
  return !next || next === currentSession ? previous : { ...next, sessionId, runId };
}
