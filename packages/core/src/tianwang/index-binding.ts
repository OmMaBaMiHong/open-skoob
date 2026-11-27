/**
 * 索引绑定与证据加载 —— 拆书流程的共享地基。
 *
 * 这三个函数原先是 `workflow.ts` 的私有函数。抽出来的直接原因是：新的七师
 * 编排器也要靠它们给模型喂章节原文与证据节点，而老的 `workflow.ts` 要被删掉。
 * 它们本来就不属于「步骤编排」，属于「怎么安全地读原文」——放在这里更对。
 *
 * `evidenceNodesForChapter` 不在这里，它已经从 `validator.ts` 导出。
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  TianwangNovelIndexSchema,
  TianwangNovelIndexStore,
  type TianwangNovelIndex,
  type TianwangNovelIndexChapter,
  type TianwangIndexIO,
} from "@skoob/tianwang";
import type { TianwangRetrievalEvidence } from "@skoob/engine-contracts";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * 索引绑定摘要 —— 只哈希**决定分析结果的内容**，不含构建时间。
 *
 * 拆书要跑几小时，中途若索引被换掉（换了源文、章节偏移移位），后面所有卡片
 * 都会挂在错误的证据上。所以每一步都要校验索引没变。
 *
 * 但原来哈希的是整个索引 JSON，其中含 `builtAt` 构建时间戳——于是**重建一次
 * 索引就会让所有在跑的工作流全部失效**，哪怕源文一字未改、章节逐字节相同。
 * 实测代价：一个已完成 140 批次的拆书任务，因为另一处重建了同一本书的索引，
 * 此后每一步都报「索引摘要漂移」，几小时的模型开销全部作废，且无法恢复。
 *
 * 所以绑定落在语义上：书、源文修订、以及每一章的定位与内容指纹。
 * 章节顺序参与哈希（顺序变了，分批也就变了）；`builtAt`、`title` 这类
 * 不影响分析的元数据不参与。
 */
export function novelIndexBindingDigest(index: TianwangNovelIndex): string {
  return digest(JSON.stringify({
    bookId: index.bookId,
    sourceRevision: index.sourceRevision,
    chapters: index.chapters.map((chapter) => [
      chapter.id, chapter.kind, chapter.chapterNumber,
      chapter.sourcePath, chapter.startOffset, chapter.endOffset, chapter.contentSha256,
    ]),
  }));
}

export interface IndexBinding {
  readonly bookDir: string;
  readonly projectRoot: string;
  readonly sourceBookId: string;
  readonly indexRevision: string;
  readonly indexSha256: string;
}

/**
 * 读索引，并校验它与规划时绑定的那份一致。
 *
 * 摘要对不上就抛——带着漂移的索引继续跑，产出的证据引用会指向错误的原文位置，
 * 那比直接失败更糟：它会安静地产出看起来合理、但溯源全错的档案。
 */
export async function loadBoundIndex(
  bookDir: string,
  projectRoot: string,
  binding: IndexBinding,
): Promise<TianwangNovelIndex> {
  if (resolve(binding.bookDir) !== bookDir) throw new Error("Tianwang workflow bookDir changed.");
  if (resolve(binding.projectRoot) !== projectRoot) throw new Error("Tianwang workflow projectRoot changed.");
  const index = TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir).load());
  const bound = novelIndexBindingDigest(index);
  if (
    index.bookId !== binding.sourceBookId
    || index.sourceRevision !== binding.indexRevision
    // 兼容 2026-08-29 之前规划的工作流：它们绑的是含 builtAt 的整体摘要。
    || (bound !== binding.indexSha256 && digest(JSON.stringify(index)) !== binding.indexSha256)
  ) {
    throw new Error("Tianwang workflow novel index digest drifted after planning.");
  }
  return index;
}

/** 直接按索引读，不做绑定校验——新流程在自己建骨架时用（那时还没有绑定）。 */
export async function loadNovelIndex(bookDir: string, io?: TianwangIndexIO): Promise<TianwangNovelIndex> {
  return TianwangNovelIndexSchema.parse(await new TianwangNovelIndexStore(bookDir, io).load());
}

/**
 * 按索引节点读原文，并逐段校验内容指纹。
 *
 * 指纹对不上说明索引与源文已经脱节（源文被改过，或偏移算错了）。这时候读到的
 * 是错的文本，宁可当场失败——喂给模型只会得到一份挂着正确 evidenceRef、
 * 内容却对不上的档案，事后极难发现。
 */
export async function loadVerifiedEvidence(
  bookDir: string,
  nodes: ReadonlyArray<TianwangNovelIndexChapter>,
  io?: TianwangIndexIO,
): Promise<ReadonlyArray<TianwangRetrievalEvidence>> {
  const store = new TianwangNovelIndexStore(bookDir, io);
  const sources = new Map<string, string>();
  const evidence: TianwangRetrievalEvidence[] = [];
  for (const node of nodes) {
    let source = sources.get(node.sourcePath);
    if (source === undefined) {
      source = await store.readSource(node.sourcePath);
      sources.set(node.sourcePath, source);
    }
    const text = source.slice(node.startOffset, node.endOffset);
    if (digest(text) !== node.contentSha256) {
      throw new Error(`Tianwang stale index evidence digest for ${node.id}.`);
    }
    evidence.push({
      nodeId: node.id,
      sourcePath: node.sourcePath,
      startOffset: node.startOffset,
      endOffset: node.endOffset,
      contentSha256: node.contentSha256,
      text,
      reason: "Tianwang durable chapter deconstruction",
    });
  }
  return evidence;
}

/** 按 id 取章，取不到就抛——静默跳章会让后面的批次错位。 */
export function requiredChapter(
  index: TianwangNovelIndex, chapterNodeId: string,
): TianwangNovelIndexChapter {
  const chapter = index.chapters.find((node) => node.id === chapterNodeId);
  if (!chapter) throw new Error(`Tianwang workflow has no chapter node ${chapterNodeId}.`);
  return chapter;
}
