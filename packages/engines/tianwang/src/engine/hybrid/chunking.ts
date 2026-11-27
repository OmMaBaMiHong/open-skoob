import { SentenceSplitter } from "llamaindex";

export const TIANWANG_CHUNK_SIZE = 700;
export const TIANWANG_CHUNK_OVERLAP = 112;

export interface TianwangTextChunk {
  readonly chapterNumber: number;
  readonly chunkIndex: number;
  readonly text: string;
}

export function chunkTianwangChapter(input: {
  readonly chapterNumber: number;
  readonly text: string;
  readonly chunkSize?: number;
  readonly chunkOverlap?: number;
}): TianwangTextChunk[] {
  const splitter = new SentenceSplitter({
    chunkSize: input.chunkSize ?? TIANWANG_CHUNK_SIZE,
    chunkOverlap: input.chunkOverlap ?? TIANWANG_CHUNK_OVERLAP,
  });
  return splitter.splitText(input.text)
    .map((text, chunkIndex) => ({ chapterNumber: input.chapterNumber, chunkIndex, text: text.trim() }))
    .filter((chunk) => chunk.text.length > 0);
}
