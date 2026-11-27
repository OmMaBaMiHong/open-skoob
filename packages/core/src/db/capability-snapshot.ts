import { createHash } from "node:crypto";
import { z } from "zod";
import { SkillCreationDomainsSchema, SkillApplicationScenesSchema, SkillPresentationSchema, SkillOutputModalitiesSchema } from "../skills/classification.js";

const Payload = z.object({
  asset: z.object({ id: z.string().regex(/^[1-9][0-9]{0,18}$/), version: z.number().int().positive(), type: z.string(), slug: z.string(), title: z.string(), summary: z.string(),
    source: z.string().optional(), subtype: z.string().optional(), catalog_group: z.string().optional(), cover_key: z.string().nullable().optional(),
    creation_domains: SkillCreationDomainsSchema.optional(), application_scenes: SkillApplicationScenesSchema.optional(), output_modalities: SkillOutputModalitiesSchema.optional(), presentation: SkillPresentationSchema.optional(),
  }).strict(),
  files: z.array(z.object({ path: z.string(), content: z.string() }).strict()),
}).strict();
type Payload = z.infer<typeof Payload>;

/** Complete legacy files, including non-Skill capabilities, are archived without
 * inventing a manifest or claiming validation of their executable contents. */
export function createCapabilitySnapshot(asset: Payload["asset"], files: readonly Payload["files"][number][]) {
  const payload = Payload.parse({ asset, files: [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) });
  return { format: "skoob-capability-files-v1" as const, ...payload, sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

export function readCapabilitySnapshot(value: unknown, expected: { id: string; version: number; type: string }) {
  const parsed = Payload.extend({ format: z.literal("skoob-capability-files-v1"), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(value);
  const snapshot = createCapabilitySnapshot(parsed.asset, parsed.files);
  if (snapshot.sha256 !== parsed.sha256 || parsed.asset.id !== expected.id || parsed.asset.version !== expected.version || parsed.asset.type !== expected.type) throw new Error("Capability snapshot identity or hash mismatch");
  return snapshot;
}
