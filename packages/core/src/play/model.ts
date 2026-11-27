import { z } from "zod";

export const PlayModeSchema = z.enum(["free", "choice"]);
export type PlayMode = z.infer<typeof PlayModeSchema>;

export const PlayActionKindSchema = z.enum(["look", "say", "move", "do", "wait"]);
export type PlayActionKind = z.infer<typeof PlayActionKindSchema>;

export const PlayActionIntentSchema = z.object({
  actionKind: PlayActionKindSchema,
  intent: z.string().min(1),
  targetEntityId: z.string().min(1).optional(),
  targetLocationId: z.string().min(1).optional(),
  manner: z.string().default(""),
  risk: z.string().default(""),
  secondaryActions: z.array(z.string()).default([]),
});
export type PlayActionIntent = z.infer<typeof PlayActionIntentSchema>;

export const PlayEntityTypeSchema = z.enum([
  "actor", "location", "item", "evidence", "clue", "claim", "organization", "rule", "scene", "event",
]);
export const PlayEntitySchema = z.object({
  id: z.string().min(1),
  type: PlayEntityTypeSchema,
  label: z.string().min(1),
  summary: z.string().default(""),
  status: z.string().default(""),
  createdEventId: z.string().min(1).optional(),
  updatedEventId: z.string().min(1).optional(),
});
export type PlayEntity = z.infer<typeof PlayEntitySchema>;

export const PlayEdgeSchema = z.object({
  id: z.string().min(1),
  fromId: z.string().min(1),
  type: z.string().min(1),
  toId: z.string().min(1),
  value: z.record(z.string(), z.unknown()).default({}),
  validFromEventId: z.string().min(1),
  validUntilEventId: z.string().min(1).nullable().default(null),
  sourceEventId: z.string().min(1),
  visibility: z.record(z.string(), z.string()).default({}),
  strength: z.number().finite().optional(),
  confidence: z.number().finite().optional(),
});
export type PlayEdge = z.infer<typeof PlayEdgeSchema>;

export const PlayStateSlotSchema = z.object({
  id: z.string().min(1),
  ownerEntityId: z.string().min(1).nullable().optional(),
  kind: z.enum(["resource", "relation", "pressure", "clue", "evidence", "flag", "timer"]),
  label: z.string().min(1),
  value: z.unknown(),
  updatedEventId: z.string().min(1),
});
export type PlayStateSlot = z.infer<typeof PlayStateSlotSchema>;

export const PlayEvidenceStatusSchema = z.enum([
  "unknown", "hinted", "seen", "collected", "verified", "weaponized", "exposed", "exhausted",
]);
export type PlayEvidenceStatus = z.infer<typeof PlayEvidenceStatusSchema>;

export const PlayEvidenceTransitionSchema = z.object({
  entityId: z.string().min(1),
  from: PlayEvidenceStatusSchema.optional(),
  to: PlayEvidenceStatusSchema,
  reason: z.string().default(""),
});

export const PlayTimeAdvanceSchema = z.object({
  elapsed: z.string().default(""),
  anchor: z.string().default(""),
  rationale: z.string().default(""),
  synchronized: z.array(z.string()).default([]),
});

export const PlayEventSchema = z.object({
  id: z.string().min(1),
  turn: z.number().int().min(0),
  actionKind: PlayActionKindSchema,
  rawInput: z.string().min(1),
  outcomeSummary: z.string().default(""),
  timeAdvance: PlayTimeAdvanceSchema.optional(),
  createdAt: z.string().min(1),
});
export type PlayEvent = z.infer<typeof PlayEventSchema>;

const PlayUpsertSchema = <T extends z.ZodTypeAny>(item: T) => z.object({ upsert: z.array(item).default([]) });

export const PlayMutationSchema = z.object({
  eventId: z.string().min(1),
  turn: z.number().int().min(0),
  actionKind: PlayActionKindSchema,
  summary: z.string().default(""),
  timeAdvance: PlayTimeAdvanceSchema.optional(),
  entities: PlayUpsertSchema(PlayEntitySchema),
  edges: z.object({
    upsert: z.array(PlayEdgeSchema).default([]),
    expire: z.array(z.object({ edgeId: z.string().min(1), validUntilEventId: z.string().min(1), reason: z.string().default("") })).default([]),
  }),
  stateSlots: PlayUpsertSchema(PlayStateSlotSchema),
  evidence: z.object({ transitions: z.array(PlayEvidenceTransitionSchema).default([]) }),
  blocked: z.boolean().default(false),
  blockedReason: z.string().default(""),
  notes: z.array(z.string()).default([]),
});
export type PlayMutation = z.infer<typeof PlayMutationSchema>;

export const PlayTranscriptTurnSchema = z.object({
  turn: z.number().int().min(0),
  action: z.string(),
  narration: z.string(),
  choices: z.array(z.string()).default([]),
});
export type PlayTranscriptTurn = z.infer<typeof PlayTranscriptTurnSchema>;

export const PlayRunSchema = z.object({
  id: z.string().min(1),
  storyId: z.string().min(1),
  mode: PlayModeSchema,
  turn: z.number().int().min(0),
  entities: z.array(PlayEntitySchema),
  edges: z.array(PlayEdgeSchema),
  stateSlots: z.array(PlayStateSlotSchema),
  events: z.array(PlayEventSchema),
  transcript: z.array(PlayTranscriptTurnSchema),
});
export type PlayRun = z.infer<typeof PlayRunSchema>;

export function createEmptyPlayRun(id: string, storyId: string, mode: PlayMode): PlayRun {
  return PlayRunSchema.parse({ id, storyId, mode, turn: 0, entities: [], edges: [], stateSlots: [], events: [], transcript: [] });
}
