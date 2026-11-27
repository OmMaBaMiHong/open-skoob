import { productionMediaMetadata, type ProductionMediaKind, type ProductionMediaMetadata, type ProductionMediaRecord } from "../db/production-media-store.js";
import { coverUrl } from "../db/cover-store.js";

export interface ProductionMediaView {
  /** Stable business ref distinct from numeric Agent-media IDs. */
  readonly id: `production:${number}`;
  readonly numericId: number;
  readonly projectId: string;
  readonly kind: ProductionMediaKind;
  readonly mediaType: string;
  readonly url: string | null;
  readonly fileName: string;
  readonly contentType: string;
  readonly byteSize: number;
  readonly prompt: string;
  readonly view: string;
  readonly purpose: string;
  readonly source: string;
  readonly metadata: ProductionMediaMetadata;
  readonly isOriginal: true;
  readonly createdAt: string;
}

/** Read URLs are ephemeral projections; only the stable row/object identity is saved. */
export async function productionMediaView(row: ProductionMediaRecord): Promise<ProductionMediaView> {
  return { id: `production:${row.id}`, numericId: row.id, projectId: row.projectId, kind: row.kind,
    mediaType: row.mediaType, url: await coverUrl(row.objectKey), fileName: row.fileName,
    contentType: row.contentType, byteSize: row.byteSize, prompt: row.prompt, view: row.view,
    purpose: row.purpose, source: row.source, metadata: productionMediaMetadata(row.metadata),
    isOriginal: true, createdAt: row.createdAt };
}