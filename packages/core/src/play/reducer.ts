import {
  PlayEventSchema,
  PlayMutationSchema,
  PlayRunSchema,
  type PlayEntity,
  type PlayEvidenceStatus,
  type PlayMutation,
  type PlayRun,
} from "./model.ts";

const evidenceOrder: readonly PlayEvidenceStatus[] = [
  "unknown", "hinted", "seen", "collected", "verified", "weaponized", "exposed", "exhausted",
];

export function applyPlayMutation(
  current: PlayRun | undefined,
  input: PlayMutation,
  rawInput: string,
  createdAt = new Date().toISOString(),
): PlayRun {
  const mutation = PlayMutationSchema.parse(input);
  const state = current ? PlayRunSchema.parse(current) : {
    id: "unbound", storyId: "unbound", mode: "free" as const, turn: 0,
    entities: [], edges: [], stateSlots: [], events: [], transcript: [],
  };
  if (state.events.some((event) => event.id === mutation.eventId)) throw new Error(`Duplicate Play event ${mutation.eventId}`);
  if (state.events.length > 0 && mutation.turn <= state.turn) throw new Error(`Play turn ${mutation.turn} must follow ${state.turn}`);

  const event = PlayEventSchema.parse({
    id: mutation.eventId, turn: mutation.turn, actionKind: mutation.actionKind,
    rawInput, outcomeSummary: mutation.summary || mutation.blockedReason,
    timeAdvance: mutation.timeAdvance, createdAt,
  });
  if (mutation.blocked) return PlayRunSchema.parse({ ...state, turn: mutation.turn, events: [...state.events, event] });

  const entities = upsert(state.entities, mutation.entities.upsert);
  validateEvidenceTransitions(entities, mutation);
  applyEvidenceTransitions(entities, mutation);
  const entityIds = new Set(entities.map((entity) => entity.id));
  for (const edge of mutation.edges.upsert) {
    if (!entityIds.has(edge.fromId) || !entityIds.has(edge.toId)) {
      throw new Error(`Play edge ${edge.id} has missing endpoint`);
    }
  }
  for (const slot of mutation.stateSlots.upsert) {
    if (slot.ownerEntityId && !entityIds.has(slot.ownerEntityId)) throw new Error(`Play state slot ${slot.id} has missing owner`);
  }
  let edges = upsert(state.edges, mutation.edges.upsert);
  const expirations = new Map(mutation.edges.expire.map((item) => [item.edgeId, item.validUntilEventId]));
  edges = edges.map((edge) => expirations.has(edge.id) ? { ...edge, validUntilEventId: expirations.get(edge.id)! } : edge);
  return PlayRunSchema.parse({
    ...state,
    turn: mutation.turn,
    entities,
    edges,
    stateSlots: upsert(state.stateSlots, mutation.stateSlots.upsert),
    events: [...state.events, event],
  });
}

function upsert<T extends { readonly id: string }>(current: readonly T[], additions: readonly T[]): T[] {
  const values = new Map(current.map((item) => [item.id, item]));
  for (const item of additions) values.set(item.id, item);
  return [...values.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function validateEvidenceTransitions(entities: readonly PlayEntity[], mutation: PlayMutation): void {
  for (const transition of mutation.evidence.transitions) {
    const entity = entities.find((candidate) => candidate.id === transition.entityId);
    if (!entity || (entity.type !== "evidence" && entity.type !== "clue")) throw new Error(`Evidence entity ${transition.entityId} is missing`);
    const current = PlayEvidenceStatusFromEntity(entity);
    if (transition.from && current !== transition.from) throw new Error(`Evidence ${entity.id} expected ${transition.from}, found ${current}`);
    if (evidenceOrder.indexOf(transition.to) < evidenceOrder.indexOf(current)) throw new Error(`Evidence ${entity.id} cannot regress from ${current} to ${transition.to}`);
  }
}

function applyEvidenceTransitions(entities: PlayEntity[], mutation: PlayMutation): void {
  for (const transition of mutation.evidence.transitions) {
    const index = entities.findIndex((entity) => entity.id === transition.entityId);
    if (index >= 0) entities[index] = { ...entities[index]!, status: transition.to, updatedEventId: mutation.eventId };
  }
}

function PlayEvidenceStatusFromEntity(entity: PlayEntity): PlayEvidenceStatus {
  return evidenceOrder.includes(entity.status as PlayEvidenceStatus) ? entity.status as PlayEvidenceStatus : "unknown";
}
