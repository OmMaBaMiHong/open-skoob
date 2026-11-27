import { z } from "zod";
import { DelegationContextSchema } from "./contracts.js";
import { MemoryReadSnapshotSchema } from "@skoob/memory/contracts";

const id = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
/** Host-issued author delegation snapshot. Native session binding is added by M2, not fabricated here. */
export const ContextPacketSchema = z.object({
  schemaVersion: z.literal(1), taskId: id, rootTaskKey: id, scopeGrantId: id, budgetGrantId: id,
  inputDigest: digest, modelBindingId: id, scope: DelegationContextSchema,
  rules: z.string().min(1), objective: z.string().min(1), outputContract: id,
  protectedInput: z.object({ content: z.string(), digest }).strict(),
  memory: MemoryReadSnapshotSchema.optional(),
  memoryLifecycle: z.literal(1).optional(),
  packetDigest: digest,
}).strict();
export type ContextPacket = z.infer<typeof ContextPacketSchema>;
