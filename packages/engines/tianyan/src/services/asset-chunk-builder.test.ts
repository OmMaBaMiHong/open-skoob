import { describe, it, expect } from "vitest";
import type { TianwangEmbedder, TianwangChunkInput } from "@skoob/tianwang";
import { buildAssetChunksFromCards, type AssetChunkSource } from "./asset-chunk-builder.js";

const fakeEmbedder: TianwangEmbedder = {
  modelId: "fake",
  dimensions: 4,
  async embed(texts) {
    return texts.map((_, i) => [0.1, 0.2, 0.3, 0.4 + i * 0.01]);
  },
};

const cards: AssetChunkSource[] = [
  {
    nodeUuid: "uuid_王平",
    bookId: "book-1",
    cardType: "character",
    name: "王平",
    summary: "山村少年，从舔狗逆袭成镇魂将，终成宇宙霸主",
    payload: JSON.stringify({ profile: "山村少年逆袭", growth_timeline: [{ phase: "山村少年" }] }),
    filePath: "story/roles/王平.md",
    plotParticipation: 95,
  },
  {
    nodeUuid: "uuid_黑佛网络",
    bookId: "book-1",
    cardType: "faction",
    name: "黑佛网络",
    summary: "靠放贷修仙的邪恶公司",
    payload: "{}",
    plotParticipation: 80,
  },
];

describe("buildAssetChunksFromCards（P0-5b node_cards→asset chunk）", () => {
  it("每张卡生成一个 asset chunk（kind/assetType/title/text/嵌入）", async () => {
    const chunks = await buildAssetChunksFromCards(cards, fakeEmbedder);
    expect(chunks).toHaveLength(2);

    const wang = chunks[0];
    expect(wang.kind).toBe("asset");
    expect(wang.assetType).toBe("character");
    expect(wang.title).toBe("王平");
    expect(wang.text).toContain("宇宙霸主");
    expect(wang.filePath).toBe("story/roles/王平.md");
    expect(wang.nodeUuid).toBe("uuid_王平");
    expect(wang.embedding).toHaveLength(4);

    const hei = chunks[1];
    expect(hei.kind).toBe("asset");
    expect(hei.assetType).toBe("faction");
    expect(hei.title).toBe("黑佛网络");
  });

  it("text 含 summary + payload 摘录（语义检索用）", async () => {
    const chunks = await buildAssetChunksFromCards(cards, fakeEmbedder);
    expect(chunks[0].text).toContain("山村少年");
    expect(chunks[0].text).toContain("逆袭");
  });

  it("空卡列表返回空（不调用嵌入）", async () => {
    const chunks = await buildAssetChunksFromCards([], fakeEmbedder);
    expect(chunks).toHaveLength(0);
  });
});
