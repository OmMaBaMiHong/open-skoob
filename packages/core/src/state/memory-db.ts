/**
 * MemoryDB 组装根（全库唯一）：core 在这里把自己的 PG 池适配器注入 @skoob/memory 的
 * MemoryDB。存储与召回逻辑唯一属于 @skoob/memory（packages/memory），本文件只是依赖
 * 注入的粘合点，不含任何记忆逻辑；新代码禁止另建记忆类或绕过它直查记忆表。
 */
import { MemoryDB as NarrativeMemoryDB } from "@skoob/memory/narrative-memory";
import * as store from "../db/memory-store.js";

export { splitMemoryPath, memoryLocation } from "@skoob/memory/narrative-memory";
export type { Fact, StoredSummary, StoredHook } from "@skoob/memory/narrative-memory";

export class MemoryDB extends NarrativeMemoryDB {
  constructor(bookDir: string) { super(bookDir, store); }
}
