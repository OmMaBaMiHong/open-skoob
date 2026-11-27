import { createHash } from "node:crypto";
import { chunkTianwangChapter, memoryProjectionDigest } from "@skoob/tianwang";
import type { MemoryIndexProjection } from "./contracts.js";

export const MEMORY_PROJECTION_COMPILER_VERSION = "skoob-memory-tianwang-700v1";

function chunkId(collectionKey: string, revisionId: string, chunkIndex: number): string {
  const identity = JSON.stringify([
    collectionKey,
    revisionId,
    MEMORY_PROJECTION_COMPILER_VERSION,
    chunkIndex,
  ]);
  return `memory-${createHash("sha256").update(identity).digest("hex")}`;
}

/** Compile one immutable accepted revision into stable, bounded retrieval chunks. */
export function compileMemoryProjection(input: {
  collectionKey: string;
  revisionId: string;
  logicalKey: string;
  content: string;
  contentHash: string;
}): MemoryIndexProjection {
  const parts = chunkTianwangChapter({ chapterNumber: 0, text: input.content });
  const chunks = parts.map(({ chunkIndex, text }) => ({
    id: chunkId(input.collectionKey, input.revisionId, chunkIndex),
    title: Array.from(input.logicalKey).slice(0, 160).join(""),
    text,
    chunkIndex,
  }));
  const body = {
    collectionKey: input.collectionKey,
    revisionId: input.revisionId,
    contentHash: input.contentHash,
    compilerVersion: MEMORY_PROJECTION_COMPILER_VERSION,
    chunks,
  };
  return { ...body, digest: memoryProjectionDigest(body) };
}
