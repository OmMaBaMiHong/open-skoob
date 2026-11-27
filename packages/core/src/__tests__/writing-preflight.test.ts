import { describe, expect, it } from "vitest";
import { prepareWritingPreflight, findRepeatedNarration, inventoryWritingRequest } from "../utils/writing-preflight.js";
import { estimateTextTokens } from "../llm/provider.js";

describe("writing preflight", () => {
  it("preserves complete late evidence after long simulation context", () => {
    const result = prepareWritingPreflight({ chapterNumber: 4, sources: [
      { source: "simulation", reason: "simulation", excerpt: "推演背景".repeat(2000) },
      { source: "story/current_state.md", reason: "fact", excerpt: "钥匙在姐姐手里，弟弟不知道抽屉里有信。" },
      { source: "story/style_guide.md", reason: "style", excerpt: "克制对白，不重复解释人物已经表现的情绪。" },
    ] });
    expect(result.prompt).toContain("推演背景".repeat(2000));
    expect(result.prompt).toContain("弟弟不知道抽屉里有信");
    expect(result.prompt).toContain("克制对白");
    expect(result.trace.sources).toHaveLength(3);
    expect(result.trace.promptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result.trace)).not.toContain("钥匙");
  });

  it("requires repeats across earlier chapters and excludes dialogue and future evidence", () => {
    const repeated = "他把手伸进口袋，又慢慢地收了回来。";
    const dialogue = "“这句话是人物刻意保留的固定口头禅。”";
    const history = [
      { chapter: 1, content: repeated + repeated + dialogue },
      { chapter: 2, content: repeated + dialogue },
      { chapter: 3, content: "不得提前透露的未来剧情内容在这里。" },
    ];
    expect(findRepeatedNarration(history, 3)).toEqual([{ text: repeated.slice(0, -1), chapters: [1, 2] }]);
    expect(findRepeatedNarration(history, 2)).toEqual([]);
    const result = prepareWritingPreflight({ chapterNumber: 3, recentChapters: history });
    expect(result.prompt).not.toContain("未来剧情");
    expect(result.prompt).toContain("人物口癖可以保留");
    expect(result.trace.historyChapters).toEqual([1, 2]);
  });

  it("keeps English instructions and empty evidence explicit", () => {
    expect(prepareWritingPreflight({ chapterNumber: 1 }).prompt).toBe("");
    const result = prepareWritingPreflight({ chapterNumber: 2, language: "en", sources: [
      { source: "style", reason: "Voice", excerpt: "Use restrained dialogue." },
    ] });
    expect(result.prompt).toContain("Writing preparation");
    expect(result.prompt).not.toContain("写前");
    expect(result.trace.sources[0]?.sha256).toBe(prepareWritingPreflight({chapterNumber: 3, sources: [{source: "style",reason:"Voice",excerpt:"Use restrained dialogue."}]}).trace.sources[0]?.sha256);
  });

  it("budget trimming spares protected style sources and drops only older unprotected blocks", () => {
    const fat = "旧推演证据块内容。".repeat(400);
    const result = prepareWritingPreflight({ chapterNumber: 5, budgetTokens: 120, sources: [
      { source: "simulation", reason: "old evidence", excerpt: fat },
      { source: "story/style_guide.md", reason: "style", excerpt: "克制对白，短句快切。" },
      { source: "story/style_guide.examples.md", reason: "samples", excerpt: "> 萧炎握紧了手中的重尺。" },
      { source: "story/current_state.md", reason: "fact", excerpt: "钥匙在姐姐手里。" },
    ] });
    expect(result.trace.droppedSources).toEqual(["simulation"]);
    expect(result.prompt).not.toContain(fat.slice(0, 30));
    expect(result.prompt).toContain("克制对白");
    expect(result.prompt).toContain("重尺");
    expect(result.prompt).toContain("钥匙在姐姐手里");
  });
});

describe("actual writing request inventory", () => {
  it("measures Chinese blocks against final bytes without exposing manuscript text", () => {
    const text = "姐姐持有钥匙";
    const messages = [{ role: "system", content: "遵守契约" }, { role: "user", content: `事实：${text}\n指令：保持第一人称` }];
    const inventory = inventoryWritingRequest({ chain: "chapter_write", messages, blocks: [
      { id: "fact", source: "story/current_state.md", role: "user", text, protection: "protected" },
      { id: "missing", source: "story/old_state.md", role: "user", text: "未发送的秘密", protection: "unclassified" },
    ] });
    expect(inventory.estimatedInputTokens).toBe(messages.reduce((n, m) => n + estimateTextTokens(m.content), 0));
    expect(inventory.blocks[0]).toMatchObject({ bytes: Buffer.byteLength(text), estimatedTokens: estimateTextTokens(text), protection: "protected", occurrences: [{ message: 1, startByte: 9, endByte: 27 }] });
    expect(inventory.blocks[1]?.occurrences).toEqual([]);
    expect(inventory.unmatchedBlockIds).toEqual(["missing"]);
    expect(inventory.messages[1]?.unattributedBytes).toBe(Buffer.byteLength(messages[1]!.content) - Buffer.byteLength(text));
    expect(JSON.stringify(inventory)).not.toContain(text);
    expect(JSON.stringify(inventory)).not.toContain("未发送的秘密");
    expect(inventory.messages.every(m => m.attributedEstimatedTokens + m.unattributedEstimatedTokens - m.estimatedTokens === m.roundingDifferenceTokens)).toBe(true);
  });

  it("finds exact repeated bytes and does not double count nested attribution", () => {
    const inventory = inventoryWritingRequest({ chain: "audit", messages: [{ role: "user", content: "甲乙丙甲乙丙" }], blocks: [
      { id: "first", source: "a", role: "user", text: "甲乙丙", protection: "protected" },
      { id: "same", source: "b", role: "user", text: "甲乙丙", protection: "compressible" },
      { id: "nested", source: "c", role: "user", text: "乙", protection: "unclassified" },
    ] });
    expect(inventory.duplicateBlocks).toEqual([
      { sha256: inventory.blocks[0]!.sha256, blockIds: ["first", "same"], bytesPerOccurrence: 9, occurrenceCount: 2, repeatedBytes: 9 },
      { sha256: inventory.blocks[2]!.sha256, blockIds: ["nested"], bytesPerOccurrence: 3, occurrenceCount: 2, repeatedBytes: 3 },
    ]);
    expect(inventory.messages[0]).toMatchObject({ attributedBytes: 18, unattributedBytes: 0, attributedEstimatedTokens: 6, unattributedEstimatedTokens: 0 });
    expect(inventory.chain).toBe("audit");
  });

  it("records common prefix evidence for the same chain and keeps changed suffix private", () => {
    const previous = { chain: "chapter_write", messages: [{ role: "user", content: "固定契约\n本章甲" }] };
    const inventory = inventoryWritingRequest({ chain: "chapter_write", messages: [{ role: "user", content: "固定契约\n本章乙" }], blocks: [], previous });
    expect(inventory.commonPrefixes).toEqual([{ message: 0, previousMessage: 0, bytes: Buffer.byteLength("固定契约\n本章"), estimatedTokens: estimateTextTokens("固定契约\n本章"), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    expect(inventoryWritingRequest({ chain: "settlement", messages: previous.messages, blocks: [], previous }).commonPrefixes).toEqual([]);
    expect(JSON.stringify(inventory)).not.toContain("固定契约");
  });
});
