import { z } from "zod";

const IdSchema = z.string().trim().min(1).max(256);

/** Composer-visible capability reference shape shared by Agent and production inputs. */
export const ComposerCapabilityRefSchema = z.object({
  kind: z.enum(["genre", "template", "persona", "user-agent", "book-team", "book-agent", "cloud-template", "prompt-template", "prompt-template-once", "template-resource", "soul-bot"]),
  id: IdSchema,
}).strict();
export type ComposerCapabilityRef = z.infer<typeof ComposerCapabilityRefSchema>;
