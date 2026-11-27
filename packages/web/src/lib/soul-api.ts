import type { SoulBotOption, SoulPreferences, SoulPreferencesView, SoulSequence, SoulSubject, SoulSubjectRef } from "../../../engine-contracts/src/soul";
import type { SoulBlock, SoulBlockHistory, SoulBlockRollback, SoulBlocksView, SoulBlockWrite } from "../../../engine-contracts/src/soul-blocks";
import { fetchAgentCards, fetchJson } from "./api";

export const SOUL_PREFERENCES_CHANGED = "skoob:soul-preferences-saved";

export function fetchSoulPreferences(signal?: AbortSignal) {
  return fetchJson<SoulPreferencesView>("/soul/preferences", { cache: "no-store", signal });
}
export async function fetchSoulCatalog(signal?: AbortSignal): Promise<{ bots: SoulBotOption[] }> {
  const bots: SoulBotOption[] = [];
  const pageSize = 100;
  let offset = 0;
  for (;;) {
    const agents = await fetchAgentCards(undefined, offset, "", signal, undefined, { scope: "bot-candidates" });
    for (const agent of agents) {
      if (!agent.uid || !agent.soulCandidate) continue;
      bots.push({ id: agent.uid, name: agent.name, subject: { namespace: "agent", uid: agent.uid },
        sequenceId: "", sequenceVersion: 0, sequenceName: "", stageLabel: "", enabled: false,
        group: agent.bookTitle ?? "来源作品未登记", ...agent.soulCandidate });
    }
    if (agents.length < pageSize) return { bots };
    offset += agents.length;
  }
}

export function fetchSoulSequences(signal?: AbortSignal) {
  return fetchJson<{ sequences: SoulSequence[]; editable?: boolean }>("/soul/sequences", { cache: "no-store", signal });
}

export function saveSoulSequenceVersion(sequence: SoulSequence, signal?: AbortSignal) {
  return fetchJson<SoulSequence>("/soul/sequences", { method: "POST", body: JSON.stringify(sequence), signal });
}

export function saveSoulPreferences(preferences: SoulPreferences, signal?: AbortSignal) {
  return fetchJson<SoulPreferencesView>("/soul/preferences", {
    method: "PUT", body: JSON.stringify(preferences), signal,
  });
}

export function assembleSoulSubject(subject: SoulSubjectRef, sequenceId: string, version: number, signal?: AbortSignal, authorizeStageFour?: boolean) {
  return fetchJson<SoulSubject>("/soul/subjects/assemble", {
    method: "POST", body: JSON.stringify({ subject, sequenceId, version, authorizeStageFour }), signal,
  });
}

const subjectBooksPath = (subjectId: string) => `/soul/subjects/${encodeURIComponent(subjectId)}/books`;
export function fetchSoulBookBindings(subjectId: string, signal?: AbortSignal) {
  return fetchJson<{ bookIds: string[] }>(subjectBooksPath(subjectId), { cache: "no-store", signal });
}

export function saveSoulBookBinding(subjectId: string, bookId: string, bound: boolean, signal?: AbortSignal) {
  return fetchJson<{ bound: boolean }>(`${subjectBooksPath(subjectId)}/${encodeURIComponent(bookId)}`, {
    method: "PUT", body: JSON.stringify({ bound }), signal,
  });
}

const blocksPath = (subject: SoulSubjectRef) => `/soul/blocks/${encodeURIComponent(subject.namespace)}/${encodeURIComponent(subject.uid)}`;
const notesPath = (subject: SoulSubjectRef) => `${blocksPath(subject)}/working-notes`;
export function fetchSoulBlocks(subject: SoulSubjectRef, signal?: AbortSignal) {
  return fetchJson<SoulBlocksView>(blocksPath(subject), { cache: "no-store", signal });
}
export function saveSoulWorkingNotes(subject: SoulSubjectRef, input: SoulBlockWrite, signal?: AbortSignal) {
  return fetchJson<SoulBlock>(notesPath(subject), { method: "PUT", body: JSON.stringify(input), signal });
}
export function fetchSoulNoteHistory(subject: SoulSubjectRef, signal?: AbortSignal) {
  return fetchJson<SoulBlockHistory>(`${notesPath(subject)}/history`, { cache: "no-store", signal });
}
export function restoreSoulWorkingNotes(subject: SoulSubjectRef, input: SoulBlockRollback, signal?: AbortSignal) {
  return fetchJson<SoulBlock>(`${notesPath(subject)}/rollback`, { method: "POST", body: JSON.stringify(input), signal });
}

export function notifySoulPreferencesChanged() {
  window.dispatchEvent(new Event(SOUL_PREFERENCES_CHANGED));
}
