import { createHash } from "node:crypto";
import type { ContextSource } from "../models/input-governance.js";
import { estimateTextTokens } from "../llm/provider.js";
import { isProtectedContextSource } from "./context-assembly.js";

interface InventoryMessage {
  readonly role: string;
  readonly content: string;
}

export interface WritingPromptBlock {
  readonly id: string;
  readonly source: string;
  readonly role: string;
  readonly text: string;
  readonly protection: "protected" | "compressible" | "unclassified";
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/** Measure the final sent text, never include manuscript text in the returned trace. */
export function inventoryWritingRequest(input: {
  readonly chain: string;
  readonly messages: ReadonlyArray<InventoryMessage>;
  readonly blocks: ReadonlyArray<WritingPromptBlock>;
  readonly previous?: { readonly chain: string; readonly messages: ReadonlyArray<InventoryMessage> };
}) {
  const spans = input.messages.map(() => [] as Array<[number, number]>);
  const blocks = input.blocks.map(block => {
    const occurrences: Array<{ message: number; startByte: number; endByte: number }> = [];
    input.messages.forEach((message, index) => {
      if (message.role !== block.role || !block.text) return;
      for (let start = message.content.indexOf(block.text); start !== -1; start = message.content.indexOf(block.text, start + block.text.length)) {
        const end = start + block.text.length;
        spans[index]!.push([start, end]);
        occurrences.push({ message: index, startByte: Buffer.byteLength(message.content.slice(0, start)), endByte: Buffer.byteLength(message.content.slice(0, end)) });
      }
    });
    return { id: block.id, source: block.source, role: block.role, protection: block.protection,
      sha256: digest(block.text), characters: block.text.length, bytes: Buffer.byteLength(block.text),
      estimatedTokens: estimateTextTokens(block.text), occurrences };
  });
  const messages = input.messages.map((message, index) => {
    const merged: Array<[number, number]> = [];
    for (const [start, end] of spans[index]!.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    const attributed = merged.map(([start, end]) => message.content.slice(start, end));
    const unattributed: string[] = [];
    let cursor = 0;
    for (const [start, end] of merged) { unattributed.push(message.content.slice(cursor, start)); cursor = end; }
    unattributed.push(message.content.slice(cursor));
    const attributedEstimatedTokens = attributed.reduce((n, text) => n + estimateTextTokens(text), 0);
    const unattributedEstimatedTokens = unattributed.reduce((n, text) => n + estimateTextTokens(text), 0);
    const estimatedTokens = estimateTextTokens(message.content);
    return { role: message.role, sha256: digest(message.content), characters: message.content.length,
      bytes: Buffer.byteLength(message.content), estimatedTokens,
      attributedBytes: attributed.reduce((n, text) => n + Buffer.byteLength(text), 0),
      unattributedBytes: unattributed.reduce((n, text) => n + Buffer.byteLength(text), 0),
      attributedEstimatedTokens, unattributedEstimatedTokens,
      roundingDifferenceTokens: attributedEstimatedTokens + unattributedEstimatedTokens - estimatedTokens };
  });
  const groups = new Map<string, typeof blocks>();
  for (const block of blocks) groups.set(block.sha256, [...(groups.get(block.sha256) ?? []), block]);
  const duplicateBlocks = [...groups].flatMap(([sha256, group]) => {
    // The same range may have several source labels; count its bytes only once.
    const occurrenceCount = new Set(group.flatMap(block => block.occurrences.map(o => `${o.message}:${o.startByte}:${o.endByte}`))).size;
    return occurrenceCount > 1 ? [{ sha256, blockIds: group.map(b => b.id), bytesPerOccurrence: group[0]!.bytes,
      occurrenceCount, repeatedBytes: (occurrenceCount - 1) * group[0]!.bytes }] : [];
  });
  const commonPrefixes = input.previous?.chain === input.chain ? input.messages.flatMap((message, index) => {
    const previous = input.previous!.messages[index];
    if (!previous || previous.role !== message.role) return [];
    const currentPoints = [...message.content];
    const previousPoints = [...previous.content];
    let length = 0;
    while (length < currentPoints.length && currentPoints[length] === previousPoints[length]) length++;
    const prefix = currentPoints.slice(0, length).join("");
    return prefix ? [{ message: index, previousMessage: index, bytes: Buffer.byteLength(prefix),
      estimatedTokens: estimateTextTokens(prefix), sha256: digest(prefix) }] : [];
  }) : [];
  return { version: "writing-request-inventory-v1", chain: input.chain,
    tokenEstimator: "estimateTextTokens:cjk+nonCjk/4:v1", messages, blocks, duplicateBlocks, commonPrefixes,
    estimatedInputTokens: messages.reduce((n, message) => n + message.estimatedTokens, 0),
    unmatchedBlockIds: blocks.filter(block => !block.occurrences.length).map(block => block.id) };
}

export interface WritingHistoryChapter {
  readonly chapter: number;
  readonly content: string;
}

export interface WritingPreflightInput {
  readonly chapterNumber: number;
  readonly language?: "zh" | "en";
  /** Already selected, book-scoped evidence. Selection/budgeting belongs to the composer. */
  readonly sources?: ReadonlyArray<ContextSource>;
  readonly recentChapters?: ReadonlyArray<WritingHistoryChapter>;
  /**
   * 写前资料的 token 预算（换段线口径，2026-10-05 用户裁决）：资料块总估算超预算时
   * 从最旧（最前）的资料块开始整块丢弃，重复叙述块与最后一块保底。不传则不裁。
   */
  readonly budgetTokens?: number;
}

/** Exact cross-chapter narration repeats are editorial evidence, not AI labels. */
export function findRepeatedNarration(chapters: ReadonlyArray<WritingHistoryChapter>, currentChapter: number) {
  const occurrences = new Map<string, Set<number>>();
  for (const chapter of chapters.filter(item => item.chapter < currentChapter)) {
    // Keep dialogue/catchphrases out of this mechanical narration check.
    const narration = chapter.content.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/g, "");
    for (const line of narration.split(/\n+/).filter(line => !/^\s*(?:#|\||<|={3}|-{3})/.test(line))) {
      for (const sentence of line.split(/[。！？.!?]+/)) {
        const text = sentence.trim().replace(/\s+/g, " ");
        if (text.length < 12 || text.length > 100) continue;
        const seen = occurrences.get(text) ?? new Set<number>();
        seen.add(chapter.chapter);
        occurrences.set(text, seen);
      }
    }
  }
  return [...occurrences]
    .filter(([, chapters]) => chapters.size >= 2)
    .sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([text, chapters]) => ({ text, chapters: [...chapters].sort((a, b) => a - b) }));
}

/** Shared by product generation and SDK callers; never calls a model or detector. */
export function prepareWritingPreflight(input: WritingPreflightInput) {
  const isEn = input.language === "en";
  const sources = (input.sources ?? []).filter(entry => entry.excerpt?.trim());
  const repeats = findRepeatedNarration(input.recentChapters ?? [], input.chapterNumber);
  const sourceBlocks = sources.map(entry => [
    `### ${entry.source}`,
    entry.reason,
    entry.excerpt,
  ].join("\n"));
  const repeatsBlock = repeats.length ? [
    `### ${isEn ? "Repeated narration in earlier chapters" : "此前章节的重复叙述"}`,
    isEn
      ? "These exact passages recur across chapters. Avoid reusing them mechanically; retain necessary facts, deliberate echoes and character catchphrases. Do not invent events or substitute synonyms merely to differ."
      : "以下原句在多个前章重复。避免机械复用；必要事实、刻意呼应和人物口癖可以保留，不为求变化编造事件或轮换同义词。",
    ...repeats.map(item => `- ${JSON.stringify(item.text)} (${isEn ? "chapters" : "章节"}: ${item.chapters.join(", ")})`),
  ].join("\n") : undefined;
  // 预算裁剪（换段线口径）：从最旧（最前）的资料块开始整块丢，重复叙述块与
  // 最后一块资料保底——宁可少带旧证据，也绝不让整次调用撞上守卫线。
  // 受保护资料（文风指南/例证/终局卡等，isProtectedContextSource）不参与裁剪。
  const droppedSources: string[] = [];
  const droppedIndexes = new Set<number>();
  if (input.budgetTokens && input.budgetTokens > 0 && sourceBlocks.length > 1) {
    const costs = sourceBlocks.map(block => estimateTextTokens(block));
    const totalCost = () => costs.reduce((n, cost) => n + cost, 0) + (repeatsBlock ? estimateTextTokens(repeatsBlock) : 0);
    let index = 0;
    while (totalCost() > input.budgetTokens && index < sourceBlocks.length - 1) {
      if (!isProtectedContextSource(sources[index]!.source)) {
        droppedIndexes.add(index);
        droppedSources.push(sources[index]!.source);
        costs[index] = 0;
      }
      index += 1;
    }
  }
  const blocks = [
    ...sourceBlocks.filter((_, blockIndex) => !droppedIndexes.has(blockIndex)),
    ...(repeatsBlock ? [repeatsBlock] : []),
  ];
  const prompt = blocks.length ? [
    `## ${isEn ? "Writing preparation" : "写前资料"}`,
    isEn
      ? "Use the following book-specific evidence and style guidance while drafting. Examples illustrate expression, not new story facts. Source labels and editorial notes must not appear in the prose. Follow the current output contract."
      : "写作时使用以下本书事实与文风资料。示例只示范表达，不把示例中的人物事件带入本章；来源标记和编辑提醒不得写进正文。输出仍遵守当前正文契约。",
    ...blocks,
  ].join("\n\n") : "";
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  return {
    prompt,
    trace: {
      version: "writing-preflight-v1",
      chapter: input.chapterNumber,
      budgetTokens: input.budgetTokens ?? null,
      droppedSources,
      sources: sources.map(entry => ({ source: entry.source, sha256: hash(entry.excerpt!),
        characters: entry.excerpt!.length, bytes: Buffer.byteLength(entry.excerpt!), estimatedTokens: estimateTextTokens(entry.excerpt!) })),
      repeatedPassageCount: repeats.length,
      historyChapters: [...new Set((input.recentChapters ?? []).filter(item => item.chapter < input.chapterNumber).map(item => item.chapter))],
      promptCharacters: prompt.length,
      promptSha256: hash(prompt),
    },
  };
}
