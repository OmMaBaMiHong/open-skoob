import { basename, dirname } from "node:path";
import { recallBookMemory } from "@skoob/memory/book-recall";
import { queryStrict, requirePool } from "../db/pool.js";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";
import { readFile } from "../state/book-fs.js";
import { join } from "node:path";
import { readCurrentStateWithFallback } from "./outline-paths.js";
import {
  ChapterSummariesStateSchema,
  CurrentStateStateSchema,
  HooksStateSchema,
} from "../models/runtime-state.js";
import { MemoryDB, memoryLocation, type Fact, type StoredHook, type StoredSummary } from "../state/memory-db.js";
import { bootstrapStructuredStateFromMarkdown } from "../state/state-bootstrap.js";
import {
  isFuturePlannedHook,
  isHookWithinChapterWindow,
} from "./hook-lifecycle.js";
import {
  parseChapterSummariesMarkdown,
  parseCurrentStateFacts,
  parsePendingHooksMarkdown,
  renderHookSnapshot,
  renderSummarySnapshot,
} from "./story-markdown.js";
// 书内文件走门面：底下是 PG + 对象存储，不落本机盘。
import { bookFs } from "../state/book-fs.js";
export {
  isFuturePlannedHook,
  isHookWithinChapterWindow,
} from "./hook-lifecycle.js";
export {
  parseChapterSummariesMarkdown,
  parseCurrentStateFacts,
  parsePendingHooksMarkdown,
  renderHookSnapshot,
  renderSummarySnapshot,
} from "./story-markdown.js";

import { retrieveNarrativeMemory, type NarrativeMemoryRequest } from "@skoob/memory/narrative-retrieval";
import type { MemoryDecisionPort } from "@skoob/memory/decisions";
import type { MemoryIndexSearchPort } from "@skoob/memory/native";
import type { RecallTrace } from "@skoob/memory/book-recall";
export { computeRecyclableHooks, extractQueryTerms } from "@skoob/memory/narrative-retrieval";
export type { MemorySelection, VolumeSummarySelection } from "@skoob/memory/narrative-retrieval";

/**
 * 记忆运行时端口（宿主一次性注册，仿 requirePool 的模块级单例模式）：
 * memoryIndex = tianwang 混合检索口（向量+全文+RRF+重排）；decisionPort = 记忆决策口。
 * 未注册时全部回退现状行为（PG 关键词、单轮召回），功能永不因缺端口而崩。
 */
let memoryRuntimePorts: { memoryIndex?: MemoryIndexSearchPort | null; decisionPort?: MemoryDecisionPort | null } = {};
export function setMemoryRuntimePorts(ports: { memoryIndex?: MemoryIndexSearchPort | null; decisionPort?: MemoryDecisionPort | null }): void {
  memoryRuntimePorts = ports;
}
/** 宿主内其他链路（如结算冲突观测）读取已注册端口；未注册返回 null。 */
export function getMemoryRuntimePorts(): { memoryIndex: MemoryIndexSearchPort | null; decisionPort: MemoryDecisionPort | null } {
  return { memoryIndex: memoryRuntimePorts.memoryIndex ?? null, decisionPort: memoryRuntimePorts.decisionPort ?? null };
}

export function retrieveMemorySelection(params: NarrativeMemoryRequest) {
  return retrieveNarrativeMemory(params, {
    projectionLocation: () => memoryLocation(params.bookDir),
    recallDerived: async () => {
      if (basename(dirname(params.bookDir)) !== "books") return [];
      const bookId = basename(params.bookDir);
      const rows = await queryStrict<{ owner_user_id: string | null }>(
        "SELECT owner_user_id FROM book WHERE slug=$1", [bookId]);
      const ownerId = rows[0]?.owner_user_id;
      if (!ownerId) return [];
      const trace: RecallTrace = { rounds: 0 };
      const items = await recallBookMemory(new AgentMemoryStore(requirePool()),
        { ownerId, domain: "book", domainId: bookId, branchKey: "main" }, params,
        { index: memoryRuntimePorts.memoryIndex ?? null, decisionPort: memoryRuntimePorts.decisionPort ?? null, trace });
      if (trace.mode === "hybrid" || trace.rounds > 1 || trace.decisionCalls) {
        console.log(`[memory-recall] book=${bookId} ch=${params.chapterNumber} mode=${trace.mode ?? "pg"}`
          + ` rounds=${trace.rounds} decisions=${trace.decisionCalls ?? 0}`
          + ` reassess=${trace.reassess ? trace.reassess.action : "off"} stop=${trace.stopReason ?? "-"}`);
      }
      return items;
    },
    openProjection: async () => new MemoryDB(params.bookDir),
    load: async () => {
      const storyDir = join(params.bookDir, "story");
      const stateDir = join(storyDir, "state");
      const fallbackChapter = Math.max(0, params.chapterNumber - 1);
      await bootstrapStructuredStateFromMarkdown({ bookDir: params.bookDir, fallbackChapter }).catch(() => undefined);
      const [current, hooks, summaries, volumes, structuredCurrent, structuredHooks, structuredSummaries] = await Promise.all([
        readCurrentStateWithFallback(params.bookDir).catch(() => ""),
        bookFs.readFile(join(storyDir, "pending_hooks.md"), "utf-8").catch(() => ""),
        bookFs.readFile(join(storyDir, "chapter_summaries.md"), "utf-8").catch(() => ""),
        bookFs.readFile(join(storyDir, "volume_summaries.md"), "utf-8").catch(() => ""),
        readStructuredState(join(stateDir, "current_state.json"), CurrentStateStateSchema),
        readStructuredState(join(stateDir, "hooks.json"), HooksStateSchema),
        readStructuredState(join(stateDir, "chapter_summaries.json"), ChapterSummariesStateSchema),
      ]);
      return {
        facts: structuredCurrent?.facts ?? parseCurrentStateFacts(current, fallbackChapter),
        hooks: structuredHooks?.hooks ?? parsePendingHooksMarkdown(hooks),
        summaries: structuredSummaries?.rows ?? parseChapterSummariesMarkdown(summaries),
        volumeSummariesMarkdown: volumes,
      };
    },
  });
}

async function readStructuredState<T>(path: string, schema: { parse(value: unknown): T }): Promise<T | null> {
  try { return schema.parse(JSON.parse(await readFile(path, "utf-8"))); } catch { return null; }
}
