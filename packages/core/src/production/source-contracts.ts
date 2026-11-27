import { z } from "zod";

const nonEmpty = z.string().trim().min(1);
const positive = z.number().int().positive();

/** User-selected source scope; execution resolves this through the existing authorized source service. */
export const ProductionCreateSourceSchema = z.union([
  z.object({ kind: z.literal("blank") }).strict(),
  z.object({ kind: z.literal("screenplay_episode"), projectId: nonEmpty, episodeId: nonEmpty, revision: positive }).strict(),
  z.object({
    kind: z.enum(["book", "source", "short"]), id: nonEmpty,
    chapterStart: positive, chapterEnd: positive,
    scope: z.object({ kind: z.enum(["volume", "arc", "cycle"]), key: nonEmpty }).strict().optional(),
    agentUids: z.array(nonEmpty).default([]),
  }).strict(),
]).superRefine((value, ctx) => {
  if (value.kind !== "screenplay_episode" && value.kind !== "blank" && value.chapterEnd < value.chapterStart) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["chapterEnd"], message: "Source range is inverted" });
  }
});
export type ProductionCreateSource = z.input<typeof ProductionCreateSourceSchema>;

