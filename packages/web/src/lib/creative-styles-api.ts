import type { CreativeStyleDefinition, CreativeStyleDetail, CreativeStyleDimension, CreativeStyleFacets, CreativeStyleOutputModality, CreativeStylePage, CreativeStylePresentation, CreativeStyleRef, CreativeStyleSummary } from "@skoob/core/creative-styles/creative-styles";
import type { SkillCreationDomain } from "../../../engine-contracts/src/skill-classification";
import { fetchJson } from "./api";

export type { CreativeStyleDefinition, CreativeStyleDetail, CreativeStyleDimension, CreativeStyleFacets, CreativeStyleOutputModality, CreativeStylePage, CreativeStylePresentation, CreativeStyleRef, CreativeStyleSummary };
export type CreativeStyleMedia = CreativeStylePresentation["media"][number];
export type CreativeStyleScope = "all" | "favorites" | "mine" | "recent";
export type CreativeStyleFilters = { scope?: CreativeStyleScope; domain?: SkillCreationDomain; modality?: CreativeStyleOutputModality; dimension?: CreativeStyleDimension; category?: string; family?: string; q?: string; cursor?: string; limit?: number };
export type CreativeStyleSelection = CreativeStyleRef & { label: string; consumption: CreativeStyleDetail["consumption"] };

const queryString = (input: Record<string, string | number | undefined>) => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(input)) if (value !== undefined && value !== "") query.set(key, String(value));
  return query.size ? `?${query}` : "";
};
export function listCreativeStyles(filters: CreativeStyleFilters = {}, signal?: AbortSignal) {
  return fetchJson<CreativeStylePage>(`/creative-styles${queryString(filters)}`, { signal });
}
export function getCreativeStyle(assetId: string, version?: number, signal?: AbortSignal) {
  return fetchJson<{ style: CreativeStyleDetail }>(`/creative-styles/${encodeURIComponent(assetId)}${queryString({ version })}`, { signal });
}
export function getCreativeStyleFacets(filters: Pick<CreativeStyleFilters, "domain" | "modality" | "dimension"> = {}, signal?: AbortSignal) {
  return fetchJson<CreativeStyleFacets>(`/creative-styles/facets${queryString(filters)}`, { signal });
}
export function setCreativeStyleFavorite(assetId: string, isFavorite: boolean) {
  return fetchJson<{ isFavorite: boolean }>(`/creative-styles/${encodeURIComponent(assetId)}/favorite`, { method: "PUT", body: JSON.stringify({ isFavorite }) });
}
export function recordCreativeStyleApplied(assetId: string, version: number, creationDomain?: SkillCreationDomain) {
  return fetchJson<{ lastUsed: string }>(`/creative-styles/${encodeURIComponent(assetId)}/applied`, { method: "POST", body: JSON.stringify({ version, ...(creationDomain ? { creationDomain } : {}) }) });
}
/** Object-store keys are persisted; their signed read URLs are not saved in a version. */
export function saveCreativeStyle(input: { style: CreativeStyleDefinition; baseVersion?: number; changelog?: string }, assetId?: string) {
  return fetchJson<{ style: CreativeStyleDetail }>(`/creative-styles${assetId ? `/${encodeURIComponent(assetId)}` : ""}`, { method: assetId ? "PUT" : "POST", body: JSON.stringify(input) });
}
