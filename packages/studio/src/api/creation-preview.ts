import { getBookPersistence, recordExecutionSpan, type AgentContext } from '@skoob/core';
import { createChapterThinking } from "./chapter-thinking.js";
import { createHash, randomUUID } from 'node:crypto';

export type GenerationStageText = Parameters<NonNullable<AgentContext['onStageText']>>[0];
export type GenerationPreviewSnapshot = GenerationStageText & Record<string, unknown> & { revision: number; updatedAt: number; awaitingText?: boolean; draft: true };

/** One live-text accumulator for novel and screenplay hosts; persistence stays in their domain. */
export function createGenerationPreview(options: {
  identity: Record<string, unknown>;
  emit: (event: GenerationPreviewSnapshot) => void;
  persist: (snapshot: GenerationPreviewSnapshot, finalize?: boolean) => Promise<unknown>;
  onStorageError?: (error: unknown, snapshot: GenerationPreviewSnapshot) => void;
}) {
  let latest: GenerationPreviewSnapshot | undefined;
  let revision = 0;
  let writes = Promise.resolve();
  type QueuedSnapshot = { snapshot: GenerationPreviewSnapshot; finalize: boolean; resolve: Array<() => void>; reject: Array<(error: unknown) => void> };
  const queued: QueuedSnapshot[] = [];
  let draining = false;
  let pending = '';
  let pendingSnapshot: GenerationPreviewSnapshot | undefined;
  let callStructured: boolean | undefined;
  let implicitCallId = '', implicitScope = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  const key = (event: GenerationStageText) => { const value={...options.identity,...event};return JSON.stringify([value.stage,value.workflowId,value.stepId,value.attempt,value.requestId,value.callId]); };
  const scope = (event: GenerationStageText) => { const value:Record<string,unknown>={...options.identity,...event};return JSON.stringify([value.bookId,value.projectId,value.workflowId,value.stepId]); };
  const emitPending = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (!pending || !pendingSnapshot) return;
    const textOffset = (pendingSnapshot.text ?? '').length - pending.length;
    options.emit({...pendingSnapshot, phase: 'delta', text: pending, ...(pendingSnapshot.bookId ? {textOffset} : {})});
    pending = '';
  };
  const drain = async () => {
    while (queued.length) {
      const entry = queued.shift()!;
      try {
        await options.persist(entry.snapshot, entry.finalize);
        entry.resolve.forEach(resolve => resolve());
      } catch (error) {
        if (options.onStorageError) {
          try { options.onStorageError(error, entry.snapshot); } catch { /* reporting cannot fail generation */ }
          entry.resolve.forEach(resolve => resolve());
        } else entry.reject.forEach(reject => reject(error));
      }
    }
    draining = false;
  };
  const save = (finalize = false) => {
    // A restarted host may not have loaded the previous object yet. An empty
    // start/complete must never overwrite already-paid text in that object.
    if (!latest?.text) return writes;
    const snapshot = {...latest};
    writes = new Promise<void>((resolve, reject) => {
      const tail = queued.at(-1);
      // A later cumulative delta contains all text acknowledged by the replaced snapshot.
      if (tail && !finalize && !tail.finalize && snapshot.phase === 'delta' && tail.snapshot.phase === 'delta'
        && key(tail.snapshot) === key(snapshot)) {
        tail.snapshot = snapshot;
        tail.resolve.push(resolve); tail.reject.push(reject);
      } else queued.push({ snapshot, finalize, resolve: [resolve], reject: [reject] });
    });
    if (!draining) { draining = true; void Promise.resolve().then(drain); }
    void writes.catch(() => undefined);
    return writes;
  };
  return {
    onStageText(event: GenerationStageText) {
      const callScope = key({...event,callId:undefined});
      if (!event.callId) {
        if (event.phase === 'start' || callScope !== implicitScope || !implicitCallId) implicitCallId = randomUUID();
        implicitScope = callScope;
        event = {...event,callId:implicitCallId};
      }
      const same = latest !== undefined && key(latest) === key(event);
      const previous = latest;
      const retained = previous && scope(previous) === scope(event) ? previous.text ?? '' : '';
      if (event.phase === 'start' || !same) callStructured = event.structured;
      const hasText = Boolean(event.text);
      const waiting = event.phase === 'start' || !hasText && (event.phase === 'complete' || !same || previous?.awaitingText === true);
      const text = event.phase === 'delta' && hasText
        ? `${same && !previous?.awaitingText ? previous?.text ?? '' : ''}${event.text}`
        : event.phase === 'complete' && hasText ? event.text! : retained;
      const tag = {...options.identity,updatedAt:Date.now(),revision:++revision,draft:true as const};
      latest = {...(same ? previous : {}),...tag,...event,text,awaitingText:waiting,
        structured:waiting && retained ? previous?.structured : event.structured ?? (same && !previous?.awaitingText ? previous?.structured : callStructured)};
      const snapshot = {...latest};
      const published = save(event.phase === 'complete').then(() => {
        if (event.phase !== 'delta' || !same) emitPending();
        if (event.phase === 'delta') {
          pending += event.text ?? '';
          pendingSnapshot = snapshot;
          timer ??= setTimeout(emitPending, 60);
          timer.unref();
        } else options.emit({...tag,...event});
      });
      void published.catch(() => undefined);
      return published;
    },
    snapshot() { return latest ? {...latest} : null; },
    async flush() { await save(true); emitPending(); },
  };
}

/** Existing novel wrapper and creation-loop:text protocol stay unchanged. */
export function createCreationPreview(bookId: string, stepId: string, requestId: string | undefined, broadcast: (event: string, data: unknown) => void, options: { signal?: AbortSignal; execution?: {workflowId: string; attempt: number} } = {}) {
  const thinking = createChapterThinking(bookId, stepId, requestId, chunk => broadcast("chapter:thinking", chunk), options.signal, options.execution);
  const saved = new Map<string, string>();
  const mirrorTargets = new Map<string, string>();
  const writes={durableCount:0,durableMs:0,mirrorCount:0,mirrorMs:0};
  const preview = createGenerationPreview({
    identity: {bookId,stepId,requestId},
    emit: event => { if (!options.signal?.aborted) broadcast('creation-loop:text',event); },
    persist: async (snapshot, finalize) => {
      const persistence = getBookPersistence(), content = JSON.stringify(snapshot);
      const put = async (path: string, value: string, durable=false) => {
        if (saved.get(path) === value) return;
        const startedAt=performance.now();
        try {await persistence.putFile(bookId, path, value);}
        finally {if(durable){writes.durableCount++;writes.durableMs+=performance.now()-startedAt;}else{writes.mirrorCount++;writes.mirrorMs+=performance.now()-startedAt;}}
        saved.set(path, value);
      };
      const record = !snapshot.awaitingText ? creationPreviewPath(stepId,String(snapshot.callId),requestId) : undefined;
      // One authoritative call record is durable before acknowledging each received delta.
      if (record) await put(record, content, true);
      if (options.signal?.aborted) return;
      const mirrors = [
        ...(snapshot.dependencyKey && record ? [creationStageDraftPath(stepId,snapshot.stage,snapshot.dependencyKey)] : []),
        creationPreviewPath(stepId), '.runtime/creation-preview.json',
      ];
      const target = record ?? content;
      const head = record ? JSON.stringify({...snapshot, previewRecord: record}) : content;
      const results = await Promise.allSettled(mirrors.map(async path => {
        if (options.signal?.aborted) return;
        if (!finalize && mirrorTargets.get(path) === target) return;
        await put(path, head);
        mirrorTargets.set(path, target);
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
  });
  return {...preview,onThinkingText:thinking.append,flush:async()=>{
    thinking.close();
    const startedAt=performance.now();let status='succeeded';
    try {await preview.flush();}catch(error){status='failed';throw error;}
    finally {recordExecutionSpan('preview.flush',startedAt,{bookId,stepId,requestId,...writes},status);}
  },readDraft: async (stage: string, dependencyKey: string, priorRequestIds?: readonly string[]) => {
    const exact = await readStoredPreview(bookId, creationStageDraftPath(stepId, stage, dependencyKey));
    if (exact || stage !== 'chapter_write' || !priorRequestIds?.length) return exact;
    // A restart can change the call identity. Only a prior attempt of this same generation may supply unfinished prose.
    const partial = await readStoredPreview(bookId, creationPreviewPath(stepId));
    if (partial?.stage === stage && partial.text?.trim() && !partial.structured && partial.phase !== 'complete'
      && typeof partial.requestId === 'string' && priorRequestIds.includes(partial.requestId)) return partial;
    return null;
  }};
}

async function readStoredPreview(bookId: string, path: string): Promise<GenerationPreviewSnapshot | null> {
  const persistence = getBookPersistence();
  const raw = await persistence.readFile(bookId, path);
  if (!raw) return null;
  const head = JSON.parse(raw) as GenerationPreviewSnapshot & { previewRecord?: string };
  if (typeof head.previewRecord === 'string') {
    const record = await persistence.readFile(bookId, head.previewRecord);
    if (record) return JSON.parse(record) as GenerationPreviewSnapshot;
  }
  return head;
}

function creationStageDraftPath(stepId: string, stage: string, dependencyKey: string) {
  return `.runtime/creation-previews/${encodeURIComponent(stepId)}/stages/${createHash('sha256').update(JSON.stringify([stage,dependencyKey])).digest('hex')}.json`;
}

function creationPreviewPath(stepId: string, callId?: string, requestId?: string) {
  const step = encodeURIComponent(stepId);
  return callId ? `.runtime/creation-previews/${step}/${createHash('sha256').update(JSON.stringify([requestId??null,callId])).digest('hex')}.json`
    : `.runtime/creation-previews/${step}.json`;
}

/** A step's saved draft remains readable after another step or a fresh host takes over. */
export async function readCreationPreview(bookId: string, stepId?: string, callId?: string, requestId?: string): Promise<GenerationPreviewSnapshot | null> {
  if (stepId) {
    const head = await readStoredPreview(bookId,creationPreviewPath(stepId,callId,requestId));
    if (head) return head;
    if (callId) return null;
  }
  const snapshot = await readStoredPreview(bookId,'.runtime/creation-preview.json');
  return !stepId || snapshot?.stepId === stepId ? snapshot : null;
}
