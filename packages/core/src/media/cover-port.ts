import { z } from "zod";

export const CoverBriefSchema = z.object({
  storyId: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
});
export type CoverBrief = z.infer<typeof CoverBriefSchema>;

export const GeneratedMediaSchema = z.object({
  mediaType: z.string().min(1),
  path: z.string().min(1),
});
export type GeneratedMedia = z.infer<typeof GeneratedMediaSchema>;

export interface StoryCoverGenerator {
  generate(input: CoverBrief, signal?: AbortSignal): Promise<GeneratedMedia>;
}

export async function requestStoryCover(
  generator: StoryCoverGenerator | undefined,
  input: CoverBrief,
  signal?: AbortSignal,
): Promise<{ readonly status: "media_pending" } | { readonly status: "generated"; readonly media: GeneratedMedia }> {
  const brief = CoverBriefSchema.parse(input);
  if (!generator) return { status: "media_pending" };
  return { status: "generated", media: GeneratedMediaSchema.parse(await generator.generate(brief, signal)) };
}
