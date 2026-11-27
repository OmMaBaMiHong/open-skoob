import type { ProductionVideoModelCatalog } from "@skoob/core";
import { fetchJson } from "./api";

export type { ProductionVideoModelCatalog } from "@skoob/core";

export const listProductionVideoModels = (service: string, signal?: AbortSignal) =>
  fetchJson<ProductionVideoModelCatalog>(`/productions/media-models?${new URLSearchParams({ service })}`, { signal });
