/**
 * 叙事记忆池适配器（全库唯一）：把 @skoob/memory/storage/narrative-store 的 SQL 实现
 * 绑定到 core 的 PG 连接池。SQL 与表结构唯一属于 packages/memory，本文件只提供连接池
 * 绑定；任何业务代码不得绕过它直查 memory_fact/memory_summary/memory_hook。
 */
import { queryStrict } from "./pool.js";
import { createNarrativeStore } from "@skoob/memory/storage/narrative-store";
export type { MemoryDomain, MemoryFact, NewMemoryFact, MemorySummary, MemoryHook } from "@skoob/memory/storage/narrative-store";

export const {
  insertMemoryFact,
  invalidateMemoryFact,
  currentMemoryFacts,
  memoryFactsAt,
  memoryFactHistory,
  memoryFactsByPredicate,
  memoryFactsForCharacters,
  applyMemoryFactChanges,
  memoryAllFactsAt,
  clearMemoryFacts,
  upsertMemorySummary,
  clearMemorySummaries,
  memorySummaries,
  memorySummariesByCharacters,
  memoryChapterCount,
  recentMemorySummaries,
  upsertMemoryHook,
  clearMemoryHooks,
  activeMemoryHooks, recordMemoryHookVersions, memoryHookVersions
} = createNarrativeStore((sql, params) => queryStrict(sql, params ?? []));
