import { z } from "zod";
import {
  AgentMessageInputSchema, GENERAL_ATTACHMENT_LIMIT, IdSchema, LegacyAttachmentSchema, ModelRefSchema, RevisionSchema,
  type AgentMessageInput, type LegacyAttachment, type MessagePart, type ResourceRef,
} from "./contracts.js";

export function normalizeGeneralInput(input: unknown): AgentMessageInput {
  return AgentMessageInputSchema.parse(input);
}

const LegacyInputSchema = z.object({
  messageId: IdSchema, sessionId: IdSchema, instruction: z.string(),
  attachments: z.array(LegacyAttachmentSchema).max(GENERAL_ATTACHMENT_LIMIT),
  model: ModelRefSchema,
  selectedSkillAssetIds: z.array(IdSchema), selectedAgentAssetIds: z.array(IdSchema),
  selectedSkillVersions: z.record(z.string().regex(/^[1-9][0-9]{0,18}$/), RevisionSchema).optional(),
  capabilityRefs: z.array(z.object({ kind: IdSchema, id: IdSchema }).strict()),
  creationStrategy: z.enum(["fast", "simulate", "coding"]),
}).strict();

/** Upload failures abort submission; the caller retains the stable upload/message IDs for retry. */
export async function upgradeLegacyInput(
  input: unknown,
  storeAttachment: (file: LegacyAttachment) => Promise<ResourceRef>,
): Promise<AgentMessageInput> {
  const legacy = LegacyInputSchema.parse(input);
  const { instruction, attachments, ...selection } = legacy;
  const parts: MessagePart[] = instruction.length ? [{ type: "text", text: instruction }] : [];
  for (const file of attachments) parts.push({ type: "resource", ref: await storeAttachment(file) });
  return normalizeGeneralInput({ ...selection, parts });
}
