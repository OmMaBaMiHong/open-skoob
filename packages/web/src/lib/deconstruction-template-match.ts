import { fetchJson } from "./api";
import type { PendingFile } from "../types/composer";

export interface DeconstructionTemplateMatch {
  slug: string;
  title: string;
  revision: string;
  href: string;
}

export async function matchDeconstructionTemplates(files: ReadonlyArray<PendingFile>): Promise<DeconstructionTemplateMatch[]> {
  const matches = new Map<string, DeconstructionTemplateMatch>();
  const results = await Promise.all(files
    .filter(item => !item.mediaType.startsWith("image/"))
    .map(file => {
      // Candidate discovery is optional. It must neither read/hash the uploaded book
      // nor prevent sending it when the catalog is temporarily unavailable.
      return fetchJson<{ templates: DeconstructionTemplateMatch[] }>("/deconstruction-template-match", {
        method: "POST", body: JSON.stringify({ filename: file.filename }), signal: AbortSignal.timeout(1500),
      }).catch(() => ({ templates: [] }));
    }));
  for (const result of results) {
    for (const template of result.templates) matches.set(`${template.slug}:${template.revision}`, template);
  }
  return [...matches.values()];
}
