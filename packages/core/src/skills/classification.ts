import { z } from "zod";
import { SKILL_APPLICATION_SCENES, SKILL_CREATION_DOMAINS, SKILL_OUTPUT_MODALITIES } from "@skoob/engine-contracts";

export const SkillCreationDomainsSchema = z.array(z.enum(SKILL_CREATION_DOMAINS));
export const SkillApplicationScenesSchema = z.array(z.enum(SKILL_APPLICATION_SCENES));
export const SkillOutputModalitiesSchema = z.array(z.enum(SKILL_OUTPUT_MODALITIES));
export const SkillDirectoryFilterSchema = z.object({ domain: z.enum(SKILL_CREATION_DOMAINS).optional(), scene: z.enum(SKILL_APPLICATION_SCENES).optional(), output: z.enum(SKILL_OUTPUT_MODALITIES).optional() });
export const SkillPresentationSchema = z.object({
  coverWidth: z.number().positive().optional(), coverHeight: z.number().positive().optional(),
  media: z.array(z.object({
    type: z.enum(["image", "video"]), objectKey: z.string().optional(), url: z.string().optional(),
    width: z.number().positive().optional(), height: z.number().positive().optional(),
    posterKey: z.string().optional(), posterUrl: z.string().optional(),
  })).readonly().optional(),
  attribution: z.object({ label: z.string(), url: z.string().optional() }).optional(),
});
export const SkillTaxonomySchema = z.object({
  creationDomains: SkillCreationDomainsSchema.optional(),
  applicationScenes: SkillApplicationScenesSchema.optional(),
  outputModalities: SkillOutputModalitiesSchema.optional(),
  presentation: SkillPresentationSchema.optional(),
});

/** Display URLs generated from object keys are read projections, never saved as metadata. */
export function storedSkillPresentation(value: z.infer<typeof SkillPresentationSchema>) {
  return { ...value, ...(value.media ? { media: value.media.map(media => {
    const { url, posterUrl, ...reference } = media;
    return { ...reference, ...(!media.objectKey && url ? { url } : {}), ...(!media.posterKey && posterUrl ? { posterUrl } : {}) };
  }) } : {}) };
}
