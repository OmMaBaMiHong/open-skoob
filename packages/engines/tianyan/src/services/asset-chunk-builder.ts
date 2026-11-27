import type { TianwangEmbedder } from "@skoob/tianwang";
import type { TianwangChunkInput } from "@skoob/tianwang";

/**
 * node_cards → asset chunk（P0-5b）。
 *
 * 从 node_cards（设定卡）生成 TianwangChunk(kind=asset) + 嵌入，
 * 供天王混合检索语义召回（"王平 黑佛网络"召回对应卡）。
 * 写入由调用方走 chunkStore.replaceBookChunks（P0-7b 已支持 asset 字段）。
 */
export interface AssetChunkSource {
  readonly nodeUuid: string;
  readonly bookId: string;
  readonly cardType: string;
  readonly name: string;
  readonly summary: string;
  readonly payload: string;
  readonly filePath?: string;
  readonly plotParticipation?: number;
  readonly mapParticipation?: string;
  readonly revision?: string;
}

/** payload 摘录（避免整张卡全部进 text——截取可读摘要即可）。 */
function payloadDigest(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    const parts: string[] = [];
    for (const value of Object.values(parsed)) {
      if (typeof value === "string" && value.trim()) {
        parts.push(value.trim());
      } else if (value && typeof value === "object") {
        try {
          const serialized = JSON.stringify(value);
          if (serialized && serialized.length < 800) parts.push(serialized);
        } catch {
          // 忽略不可序列化
        }
      }
      if (parts.join("\n").length > 800) break;
    }
    return parts.join("\n");
  } catch {
    return payload.slice(0, 800);
  }
}

export async function buildAssetChunksFromCards(
  cards: ReadonlyArray<AssetChunkSource>,
  embedder: TianwangEmbedder,
): Promise<TianwangChunkInput[]> {
  if (cards.length === 0) return [];
  const texts = cards.map((card) => `# ${card.name}（${card.cardType}）\n${card.summary}\n${payloadDigest(card.payload)}`);
  const vectors = await embedder.embed(texts);
  return cards.map((card, index) => ({
    id: `asset-${card.nodeUuid}`,
    chapterNumber: 0,
    chunkIndex: 0,
    title: card.name,
    text: texts[index],
    chapterSha256: card.revision ?? `asset-${card.nodeUuid}`,
    embedding: vectors[index],
    kind: "asset" as const,
    assetType: card.cardType,
    summary: card.summary,
    filePath: card.filePath,
    nodeUuid: card.nodeUuid,
  }));
}
