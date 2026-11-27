import type { SkillApplicationScene, SkillCreationDomain, SkillPresentation, SkillOutputModality } from "@skoob/engine-contracts";
import { coverUrl } from "./cover-store.js";
import { SkillTaxonomySchema, storedSkillPresentation } from "../skills/classification.js";

export interface SkillDirectoryFilter { readonly domain?: SkillCreationDomain; readonly scene?: SkillApplicationScene; readonly output?: SkillOutputModality }
export interface SkillTaxonomyRow {
  creation_domains?: SkillCreationDomain[] | null;
  application_scenes?: SkillApplicationScene[] | null;
  output_modalities?: SkillOutputModality[] | null;
  presentation?: SkillPresentation | null;
  cover_key?: string | null;
}
export function skillTaxonomy(row: SkillTaxonomyRow) {
  return { creationDomains: row.creation_domains ?? [], applicationScenes: row.application_scenes ?? [], outputModalities: row.output_modalities ?? [], presentation: row.presentation ?? {} };
}
export async function skillPresentationView(row: SkillTaxonomyRow) {
  const taxonomy = skillTaxonomy(row);
  return { ...taxonomy, coverUrl: row.cover_key ? await coverUrl(row.cover_key) : null, coverSource: "current_asset" as const,
    presentation: { ...taxonomy.presentation, ...(taxonomy.presentation.media ? { media: await Promise.all(taxonomy.presentation.media.map(async media => ({ ...media,
      ...(media.objectKey ? { url: await coverUrl(media.objectKey) ?? undefined } : {}),
      ...(media.posterKey ? { posterUrl: await coverUrl(media.posterKey) ?? undefined } : {}),
    }))) } : {}) } };
}
/** Optional metadata is patched, so startup sync without a declaration preserves prior labels. */
export async function writeSkillTaxonomy(db: { query(text: string, values: unknown[]): Promise<unknown> }, assetId: string | number, input: unknown) {
  const parsed = SkillTaxonomySchema.parse(input);
  if (parsed.creationDomains === undefined && parsed.applicationScenes === undefined && parsed.outputModalities === undefined && parsed.presentation === undefined) return;
  await db.query(`UPDATE asset SET
    creation_domains=CASE WHEN $2::text[] IS NULL THEN creation_domains ELSE $2 END,
    application_scenes=CASE WHEN $3::text[] IS NULL THEN application_scenes ELSE $3 END,
    presentation=CASE WHEN $4::jsonb IS NULL THEN presentation ELSE $4 END,
    output_modalities=CASE WHEN $5::text[] IS NULL THEN output_modalities ELSE $5 END WHERE id=$1`,
  [assetId, parsed.creationDomains ?? null, parsed.applicationScenes ?? null, parsed.presentation ? JSON.stringify(storedSkillPresentation(parsed.presentation)) : null, parsed.outputModalities ?? null]);
}
