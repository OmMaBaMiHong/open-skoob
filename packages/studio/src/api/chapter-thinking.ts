// Only the active writer keeps this display buffer. The manuscript and run log never receive it.
interface ThinkingFragment {
  startedAt: number;
  updatedAt: number;
  offset: number;
  text: string;
}

export interface ChapterThinkingChunk extends ThinkingFragment {
  bookId: string;
  stepId: string;
  requestId?: string;
  workflowId?: string;
  attempt?: number;
}

export interface IntentThinkingChunk extends ThinkingFragment {
  sessionId: string;
  runId: string;
}

const liveBooks = new Map<string, () => ChapterThinkingChunk>();
const liveIntents = new Map<string, () => IntentThinkingChunk>();
export function currentChapterThinking(bookId: string) {
  return liveBooks.get(bookId)?.();
}
function intentKey(ownerId: string, sessionId: string) {
  return JSON.stringify([ownerId, sessionId]);
}
export function currentIntentThinking(ownerId: string, sessionId: string) {
  return liveIntents.get(intentKey(ownerId, sessionId))?.();
}

/** Each fragment fits in one PostgreSQL notification even after JSON escaping. */
export function* thinkingFragments<T extends ThinkingFragment>(chunk: T): Generator<T> {
  for (let index = 0; index < chunk.text.length;) {
    let end = Math.min(index + 900, chunk.text.length);
    if (end < chunk.text.length && /[\uD800-\uDBFF]/.test(chunk.text[end - 1]!)) end--;
    yield { ...chunk, offset: chunk.offset + index, text: chunk.text.slice(index, end) };
    index = end;
  }
}

export function createChapterThinking(bookId: string, stepId: string, requestId: string | undefined,
  publish: (chunk: ChapterThinkingChunk) => void, signal?: AbortSignal, execution?: {workflowId: string; attempt: number}) {
  return createThinkingBuffer<Omit<ChapterThinkingChunk, keyof ThinkingFragment>>(liveBooks, bookId,
    {bookId, stepId, requestId, workflowId: execution?.workflowId, attempt: execution?.attempt}, publish, signal);
}

export function createIntentThinking(ownerId: string, sessionId: string, runId: string,
  publish: (chunk: IntentThinkingChunk) => void, signal: AbortSignal) {
  return createThinkingBuffer(liveIntents, intentKey(ownerId, sessionId), {sessionId, runId}, publish, signal);
}

function createThinkingBuffer<Identity extends object>(
  live: Map<string, () => Identity & ThinkingFragment>,
  key: string,
  scope: Identity,
  publish: (chunk: Identity & ThinkingFragment) => void,
  signal?: AbortSignal,
) {
  const identity = { ...scope, startedAt: Date.now() };
  let updatedAt = identity.startedAt;
  let text = "", offset = 0, block = "", closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const snapshot = () => ({ ...identity, updatedAt, offset: 0, text });
  const flush = () => {
    timer = undefined;
    if (closed || signal?.aborted || live.get(key) !== snapshot) return;
    for (const chunk of thinkingFragments({ ...identity, updatedAt, text: text.slice(offset), offset })) publish(chunk);
    offset = text.length;
  };
  const close = () => {
    if (timer) clearTimeout(timer);
    flush();
    closed = true;
    if (live.get(key) === snapshot) live.delete(key);
    signal?.removeEventListener("abort", close);
  };
  return {
    append(delta: string, blockId: string) {
      if (!delta || closed || signal?.aborted) return;
      if (!text) { live.set(key, snapshot); signal?.addEventListener("abort", close, { once: true }); }
      updatedAt = Date.now();
      text += (block && block !== blockId ? "\n\n" : "") + delta;
      block = blockId;
      if (!offset) flush();
      else if (!timer) { timer = setTimeout(flush, 60); timer.unref(); }
    },
    close,
  };
}
