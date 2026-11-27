import { TianwangNovelIndexSchema } from "@skoob/tianwang";
import type { TianwangNovelIndex, TianwangNovelIndexChapter } from "@skoob/engine-contracts";
import type {
  StoryEvidenceRef,
  TianwangChapterCard,
  TianwangDeconstructionResult,
} from "./deconstructor.js";

interface EvidenceResolutionOptions {
  readonly label: string;
  readonly allowedNodeIds?: ReadonlySet<string>;
  readonly chapterRange?: readonly [number, number];
}

export function evidenceNodesForChapter(
  index: TianwangNovelIndex,
  chapter: TianwangNovelIndexChapter,
): TianwangNovelIndexChapter[] {
  const parsed = TianwangNovelIndexSchema.parse(index);
  const indexed = parsed.chapters.find((candidate) => candidate.id === chapter.id);
  if (!indexed) throw new Error(`Tianwang novel index chapter ${chapter.id} is missing.`);
  return [indexed];
}

export function resolveEvidenceNodeIds(
  index: TianwangNovelIndex,
  nodeIds: ReadonlyArray<string>,
  options: EvidenceResolutionOptions,
): StoryEvidenceRef[] {
  if (nodeIds.length === 0) throw new Error(`Tianwang ${options.label} requires evidence.`);
  const byId = new Map(index.chapters.map((node) => [node.id, node]));
  const refs: StoryEvidenceRef[] = [];
  for (const nodeId of [...new Set(nodeIds)]) {
    const node = byId.get(nodeId);
    if (!node || !node.sourcePath) {
      throw new Error(`Tianwang ${options.label} evidence ref does not exist: ${nodeId}.`);
    }
    if (options.allowedNodeIds && !options.allowedNodeIds.has(nodeId)) {
      throw new Error(`Tianwang ${options.label} evidence ${nodeId} is outside chapter scope.`);
    }
    if (options.chapterRange) {
      const [start, end] = options.chapterRange;
      if (node.chapterNumber < start || node.chapterNumber > end) {
        throw new Error(`Tianwang ${options.label} evidence ${nodeId} is outside narrative chapter range.`);
      }
    }
    refs.push({
      nodeId: node.id,
      sourcePath: node.sourcePath,
      startOffset: node.startOffset,
      endOffset: node.endOffset,
      contentSha256: node.contentSha256,
    });
  }
  return refs;
}

export function validateTianwangNarrativeCoverage(
  chapterCards: ReadonlyArray<TianwangChapterCard>,
  units: ReadonlyArray<{ readonly id: string; readonly chapterStart: number; readonly chapterEnd: number; readonly dependencyIds: ReadonlyArray<string> }>,
): void {
  if (chapterCards.length === 0 || units.length === 0) {
    throw new Error("Tianwang narrative coverage requires chapters and causal units.");
  }
  const chapterNumbers = chapterCards.map((card) => card.chapterNumber).sort((left, right) => left - right);
  for (let index = 1; index < chapterNumbers.length; index += 1) {
    if (chapterNumbers[index] !== chapterNumbers[index - 1]! + 1) {
      throw new Error("Tianwang novel index chapter coverage is not contiguous.");
    }
  }
  validateTianwangNarrativeRangeCoverage(chapterNumbers[0]!, chapterNumbers.at(-1)!, units);
}

export function validateTianwangNarrativeRangeCoverage(
  chapterStart: number,
  chapterEnd: number,
  units: ReadonlyArray<{ readonly id: string; readonly chapterStart: number; readonly chapterEnd: number; readonly dependencyIds: ReadonlyArray<string> }>,
): void {
  if (!Number.isInteger(chapterStart) || !Number.isInteger(chapterEnd) || chapterStart < 1 || chapterEnd < chapterStart) {
    throw new Error("Tianwang narrative coverage requires a valid chapter range.");
  }
  if (units.length === 0) throw new Error("Tianwang narrative coverage requires causal units.");
  const ordered = [...units].sort((left, right) => left.chapterStart - right.chapterStart);
  let expected = chapterStart;
  const ids = new Set(ordered.map((unit) => unit.id));
  if (ids.size !== ordered.length) throw new Error("Tianwang narrative unit ids must be unique.");
  for (const unit of ordered) {
    if (unit.chapterStart !== expected || unit.chapterEnd < unit.chapterStart) {
      throw new Error(`Tianwang narrative units must be contiguous without gap or overlap at ${unit.id}.`);
    }
    for (const dependencyId of unit.dependencyIds) {
      if (!ids.has(dependencyId) || dependencyId === unit.id) {
        throw new Error(`Tianwang narrative unit ${unit.id} has an invalid dependency ${dependencyId}.`);
      }
    }
    expected = unit.chapterEnd + 1;
  }
  if (expected !== chapterEnd + 1) {
    throw new Error("Tianwang narrative units do not provide full chapter coverage.");
  }
}

export function validateTianwangDeconstruction(index: TianwangNovelIndex, result: TianwangDeconstructionResult): void {
  if (result.source.sourceBookId !== index.bookId || result.indexRevision !== index.sourceRevision) {
    throw new Error("Tianwang result provenance does not match the source novel index.");
  }
  const cardsByChapter = new Map(result.chapterCards.map((card) => [card.chapterNumber, card]));
  const indexedChapterNumbers = index.chapters
    .map((node) => node.chapterNumber)
    .sort((left, right) => left - right);
  if (cardsByChapter.size !== indexedChapterNumbers.length
    || indexedChapterNumbers.some((number) => !cardsByChapter.has(number))) {
    throw new Error("Tianwang chapter cards do not cover every novel index chapter exactly once.");
  }
  validateTianwangNarrativeCoverage(result.chapterCards, result.narrativeUnits);
  const byId = new Map(index.chapters.map((node) => [node.id, node]));
  for (const [label, records] of [
    ["chapter card", result.chapterCards],
    ["narrative unit", result.narrativeUnits],
    ["domain asset", result.domainAssets],
    ["reverse outline", result.reverseOutline],
  ] as const) {
    for (const record of records) {
      if (record.evidenceRefs.length === 0) throw new Error(`Tianwang ${label} requires evidence.`);
      for (const ref of record.evidenceRefs) validateEvidenceRef(byId, ref, label);
    }
  }
}

export function assertNoTianwangSurfaceCopy(input: {
  readonly recipeValues: ReadonlyArray<string>;
  readonly forbiddenTerms: ReadonlyArray<string>;
  readonly sourceExcerpts: ReadonlyArray<string>;
}): void {
  const values = input.recipeValues.map(normalizeSurface).filter(Boolean);
  const terms = [...new Set(input.forbiddenTerms.map(normalizeSurface).filter((term) => term.length > 0))];
  for (const value of values) {
    const term = terms.find((candidate) => value.includes(candidate));
    if (term) throw new Error(`Tianwang surface copy contains a source proper name: ${term}.`);
  }
  const sourceSentences = input.sourceExcerpts
    .flatMap((excerpt) => excerpt.split(/[。！？!?；;\n]+/u))
    .map(normalizeSurface)
    .filter((sentence) => sentence.length >= 8);
  for (const value of values) {
    const sentence = sourceSentences.find((candidate) => value.includes(candidate));
    if (sentence) throw new Error("Tianwang verbatim surface copy is forbidden in a distilled recipe.");
  }
}

function validateEvidenceRef(
  nodes: ReadonlyMap<string, TianwangNovelIndexChapter>,
  ref: StoryEvidenceRef,
  label: string,
): void {
  const node = nodes.get(ref.nodeId);
  if (!node) {
    throw new Error(`Tianwang ${label} references missing evidence node ${ref.nodeId}.`);
  }
  if (node.sourcePath !== ref.sourcePath || node.startOffset !== ref.startOffset
    || node.endOffset !== ref.endOffset || node.contentSha256 !== ref.contentSha256) {
    throw new Error(`Tianwang ${label} evidence ${ref.nodeId} does not match novel index provenance.`);
  }
}

function normalizeSurface(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, "").toLowerCase();
}

