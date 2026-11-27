import { createHash } from "node:crypto";
import { PersonaAssessmentSchema, personaAssessmentBasis, type PersonaAssessment, type PersonaWorkEvidence } from "@skoob/engine-contracts";

const retrievalTools = new Set([
  "read_skill_resource", "read_attachment", "search_attachment", "web_search", "fetch_url",
  "search_soul_memory", "search_user_memory", "read_user_memory",
  "read_novel_asset", "read_novel_evidence", "retrieve_material",
  "query_book_graph", "query_novel_index", "explore_novel_graph", "ask_knowledge_base",
]);

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return Object.fromEntries(entries.map(([key, item]) => [key, canonical(item)]));
  }
  return value;
}

/** PostgreSQL JSONB serialization does not preserve the input's key iteration order. */
export function personaEvidenceHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value)) ?? "null").digest("hex");
}

function messageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") return message.content;
  return Array.isArray(message.content)
    ? message.content.map(object).filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
}

/** Accepts only facts read by the host from an original successfully completed run. */
export function projectPersonaWorkEvidence(input: {
  runId: string;
  occurredAt: string;
  checkpoint: Record<string, unknown>;
  appliedInputs: ReadonlyArray<{ messageId: string }>;
  successfulTools: ReadonlyArray<{ slug: string; tool: string; input?: unknown; receipt: unknown }>;
  artifacts?: ReadonlyArray<unknown>;
  methodVersions?: Record<string, number>;
}): PersonaWorkEvidence[] {
  if (!input.appliedInputs.length) return [];
  const { checkpoint, runId } = input;
  const messages = Array.isArray(checkpoint.messages) ? checkpoint.messages.map(object) : [];
  const publicText = object(checkpoint.publicResponse).text;
  const output = typeof publicText === "string" && publicText.trim()
    ? publicText : messageText(messages.slice().reverse().find(message => message.role === "assistant" && messageText(message).trim()) ?? {});
  if (!output.trim() && !input.artifacts?.length) return [];

  const transcriptHash = personaEvidenceHash(messages);
  const evidence = new Map<PersonaWorkEvidence["capability"], PersonaWorkEvidence>();
  const add = (capability: PersonaWorkEvidence["capability"], kind: PersonaWorkEvidence["kind"], sourceRef: string, value: unknown) => {
    evidence.set(capability, { runId, capability, kind, sourceRef, transcriptHash,
      quoteHash: personaEvidenceHash(value), methodVersions: input.methodVersions ?? {}, occurredAt: input.occurredAt });
  };
  add("task", "completion", `general-run:${runId}`, [output, input.artifacts ?? []]);
  const experiences = object(checkpoint.soulAssembly).experienceRevisions;
  if (Array.isArray(experiences) && experiences.length) add("context", "context", `general-run:${runId}:experiences`, experiences);

  let previousReply = "", receivedFollowup = false;
  for (const message of messages) {
    if (message.role === "user" && previousReply) receivedFollowup = true;
    if (message.role !== "assistant") continue;
    const reply = messageText(message);
    if (!reply.trim()) continue;
    if (receivedFollowup && reply !== previousReply) {
      add("context", "context", `general-run:${runId}:conversation`, messages);
      const question = object(checkpoint.question);
      if (question.state === "answered" && typeof question.questionId === "string"
        && input.appliedInputs.some(item => item.messageId === question.answerMessageId)) {
        add("adaptation", "feedback", `general-run:${runId}:question:${question.questionId}`, [question, messages]);
      }
      break;
    }
    previousReply = reply;
  }
  for (const tool of input.successfulTools) {
    if (tool.receipt != null && retrievalTools.has(tool.tool)) {
      add("retrieval", "tool", `general-tool:${runId}:${tool.slug}`, [tool.input, tool.receipt]);
    }
  }
  const completedAssignments = new Set(
    (Array.isArray(checkpoint.externalTasks) ? checkpoint.externalTasks.map(object) : [])
      .filter(item => item.kind === "expert_team" && item.state === "succeeded").map(item => item.externalId),
  );
  for (const tool of input.successfulTools) {
    const details = object(object(tool.receipt).details);
    if (tool.tool !== "assign_expert_task" || typeof details.taskId !== "string" || !completedAssignments.has(details.taskId)) continue;
    add("planning", "tool", `general-tool:${runId}:${tool.slug}`, [tool.input, details.taskId]);
    if (Array.isArray(details.inputTaskIds) && details.inputTaskIds.length) {
      add("strategy", "adoption", `general-tool:${runId}:${tool.slug}:adopted-input`, details.inputTaskIds);
    }
  }
  return [...evidence.values()];
}

/** Keep one supporting receipt per ability on the original profile. */
export function mergePersonaWorkAssessment(profile: Readonly<Record<string, unknown>>, incoming: PersonaAssessment): PersonaAssessment {
  const parsed = PersonaAssessmentSchema.safeParse(profile.capabilityAssessment);
  const bound = new Set(Array.isArray(profile.skillAssetIds) ? profile.skillAssetIds : []);
  const prior = parsed.success && !parsed.data.unavailable && Object.keys(parsed.data.methodVersions).every(id => bound.has(id)) ? parsed.data : undefined;
  const work = new Map<PersonaWorkEvidence["capability"], PersonaWorkEvidence>();
  for (const item of [...(prior?.workEvidence ?? []), ...(incoming.workEvidence ?? [])]) {
    const existing = work.get(item.capability);
    if (!existing || (item.occurredAt ?? "") >= (existing.occurredAt ?? "")) work.set(item.capability, item);
  }
  const workEvidence = [...work.values()].sort((left, right) => left.capability.localeCompare(right.capability));
  const samples = new Map((prior?.samples ?? []).map(item => [item.capability, item]));
  for (const { runId, capability, transcriptHash, quoteHash } of workEvidence) {
    if (runId) samples.set(capability, { runId, capability, transcriptHash, quoteHash });
    else samples.delete(capability);
  }
  const methodVersions = Object.assign({}, prior?.methodVersions,
    ...workEvidence.slice().sort((left, right) => (left.occurredAt ?? "").localeCompare(right.occurredAt ?? "")).map(item => item.methodVersions));
  const evidenceRef = `general-work:${personaEvidenceHash([workEvidence, [...samples.values()], methodVersions])}`;
  if (prior?.evidenceRef === evidenceRef) return prior;
  return { basis: incoming.basis, checks: [...new Set([...(prior?.checks ?? []), ...workEvidence.map(item => item.capability)])].sort(),
    assessedAt: incoming.assessedAt, methodVersions, workEvidence, samples: [...samples.values()], evidenceRef,
    ...((incoming.needsReview || incoming.basis !== personaAssessmentBasis(profile) || prior?.needsReview || prior?.stale) ? { needsReview: true } : {}) };
}
