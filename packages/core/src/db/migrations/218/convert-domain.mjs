// Run against a replayed, read-only scope from the retired image.
async function* pages(read) {
  let cursor;
  do {
    const page = await read(cursor);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined && cursor !== null);
}

async function readDoc(storage, ctx, conversationId, kind) {
  const query = { scope: { kind: 'conversation', conversationId }, kind, at: 'current' };
  for await (const record of pages(cursor => storage.scanDocuments(query, 32, cursor, ctx))) {
    const material = await storage.document(record.id, 'current', ctx);
    if (!material) throw new Error('Current document could not be materialized: ' + record.id);
    return structuredClone(material.value);
  }
  return null;
}

async function modelMessages(storage, ctx, conversationId) {
  const out = [];
  if (!await storage.conversation(conversationId, ctx)) return out;
  const query = { conversationId, order: 'ascending' };
  for await (const entry of pages(cursor => storage.scanEntries(query, 256, cursor, ctx))) {
    for (const message of entry.model ?? []) out.push({ entryId: entry.id, message });
  }
  return out;
}

function textOf(message) {
  return (message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
}

function hasToolCall(message) {
  return message?.content?.some(part => part.type === 'toolCall');
}

// Step inputs and injected instructions remain on the workflow; generated content
// and tool observations must be reconciled before an otherwise empty scope is retired.
function unsettledStepEntry(entries) {
  const aborted = new Set(entries.filter(({message:m}) => m.role === 'toolResult' &&
    m.toolName === 'execute_creation_step' && m.isError && textOf(m).includes('Tool execute_creation_step was aborted'))
    .map(({message}) => message.toolCallId));
  return entries.find(({message:m}) => m.role === 'toolResult' && !aborted.has(m.toolCallId) ||
    m.role === 'assistant' && m.content?.some(part =>
      part.type === 'toolCall' && !aborted.has(part.id) || part.type === 'text' && part.text?.trim() ||
      part.type === 'thinking' && part.thinking?.trim()));
}

function unaccountedChapterEvidence(entries) {
  const readers = new Set(['read_skill_resource','read_book_file','list_book_files','read_draft']);
  const failed = new Set(entries.filter(({message}) => message.role === 'toolResult' && message.isError)
    .map(({message}) => message.toolCallId));
  for (const entry of entries) {
    const m = entry.message;
    if (m.role === 'toolResult' && !m.isError) {
      if (!readers.has(m.toolName)) return entry;
      if (m.toolName === 'read_draft') {
        const value = m.details ?? JSON.parse(textOf(m));
        if (value.content || value.length || value.revision || value.complete) return entry;
      }
    }
    if (m.role === 'assistant') {
      if (textOf(m).trim()) return entry;
      if ((m.content ?? []).some(part => part.type === 'toolCall' &&
          !readers.has(part.name) && !failed.has(part.id))) return entry;
    }
  }
  return null;
}

function applyDraftCall(base, call) {
  const args = call.arguments ?? {};
  if (call.name === 'append_draft') return typeof args.content === 'string' && args.content.trim() ? base + args.content : base;
  if (call.name === 'save_draft' || call.name === 'finish_chapter') {
    return typeof args.content === 'string' && args.content.trim() ? args.content : base;
  }
  if (call.name !== 'edit_draft' || typeof args.oldText !== 'string' || !args.oldText || typeof args.newText !== 'string') return base;
  const start = base.indexOf(args.oldText);
  if (start < 0 || base.indexOf(args.oldText, start + args.oldText.length) >= 0) return base;
  return base.slice(0, start) + args.newText + base.slice(start + args.oldText.length);
}

function restoreDraftCalls(state, entries) {
  const failed = new Set(entries.flatMap(({message}) =>
    message.role === 'toolResult' && message.isError ? [message.toolCallId] : []));
  let reached = !state.lastMutation;
  for (const {message} of entries) {
    if (message.role !== 'assistant') continue;
    if (reached && !hasToolCall(message) && ['stop','length'].includes(message.stopReason)) {
      const text = textOf(message);
      if (text.trim()) state.content = text;
    }
    for (const part of message.content ?? []) {
      if (part.type !== 'toolCall') continue;
      if (part.id === state.lastMutation) { reached = true; continue; }
      if (reached && !failed.has(part.id)) state.content = applyDraftCall(state.content, part);
    }
  }
}

function storeReceived(state, text, message, entryId) {
  if (!text.trim()) return;
  const current = state.received;
  if (current && !current.hasTools && current.content.startsWith(text)) return;
  state.received = {
    callId: current?.callId ?? 'assistant:' + (message.timestamp ?? entryId),
    content: text, hasTools: false,
  };
}

async function convertChapter({scope, storage, ctx, root}) {
  const doc = await readDoc(storage, ctx, root, 'skoob.chapter-draft');
  const state = doc ?? {content:'', revision:0, complete:false, lastMutation:'', compaction:null};
  const entries = await modelMessages(storage, ctx, root);
  if (!state.outputContract) restoreDraftCalls(state, entries);
  // An interrupted metadata response may be in the final assistant entry or
  // in the scheduler's last throttled partial, before the host saved received.
  const live = await readDoc(storage, ctx, root, 'pi.live');
  const inFlight = live?.generation?.message;
  const latest = entries.findLast(({message}) => message.role === 'assistant');
  const source = inFlight ? {message:inFlight, entryId:'live'} : latest;
  if (source && !hasToolCall(source.message) && (!state.complete || state.formatRepair)) {
    const message = source.message;
    const text = textOf(message);
    if (state.lastMutation !== 'assistant:' + message.timestamp) {
      if (state.formatRepair) {
        if (/<CHAPTER_CHANGES_JSON>/iu.test(text)) storeReceived(state, text, message, source.entryId);
      } else if (inFlight || ['aborted','error'].includes(message.stopReason) ||
          state.outputContract && !state.complete) {
        storeReceived(state, text, message, source.entryId);
      }
    }
  }
  if (state.content || state.received?.content || state.formatRepair || state.compaction || state.complete || state.revision || state.targetLength) {
    return state;
  }
  const observation = unaccountedChapterEvidence(entries);
  if (observation) throw new Error('Unsettled chapter observation needs business reconciliation: ' + scope + ' entry ' + observation.entryId);
  return null;
}

async function convertStep({scope, storage, ctx, root}) {
  const ids = [root];
  for await (const candidate of pages(cursor => storage.scanConversations({order:'descending'}, 256, cursor, ctx))) {
    if (candidate.id !== root) ids.push(candidate.id);
  }
  let compaction = null;
  for (const id of ids) {
    const doc = await readDoc(storage, ctx, id, 'skoob.creation-step');
    if (!doc) continue;
    if (doc.compaction && JSON.parse(doc.compaction) !== null) compaction ??= doc.compaction;
    if (doc.result) {
      const result = JSON.parse(doc.result);
      if (!Array.isArray(result.artifacts) || !result.output || typeof result.output !== 'object') {
        throw new Error('Unrecognized saved business step result: ' + scope + ' conversation ' + id);
      }
      return {...doc, compaction: doc.compaction ?? compaction};
    }
  }
  for (const id of ids) {
    const entries = await modelMessages(storage, ctx, id);
    const observation = unsettledStepEntry(entries);
    if (observation) throw new Error('Unsettled step observation needs business reconciliation: ' + scope + ' entry ' + observation.entryId);
  }
  return compaction ? {result:null, compaction} : null;
}

export async function convertDomain(input) {
  const scope = input.scope;
  const kind = Array.isArray(scope) ? scope[0] : scope.startsWith('[') ? JSON.parse(scope)[0] : scope.split(':',1)[0];
  if (kind === 'chapter-writing') return {kind, state: await convertChapter(input)};
  if (kind === 'creation-step') return {kind, state: await convertStep(input)};
  throw new Error('Not a chapter or creation-step scope: ' + kind);
}
