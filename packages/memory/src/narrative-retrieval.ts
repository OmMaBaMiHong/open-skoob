import type { MemoryReadItem } from "./contracts.js";
import { readOptionalMemory } from "./optional-read.js";
import type { Fact, StoredHook, StoredSummary, MemoryDB } from "./narrative-memory.js";
import { filterActiveHooks, isFuturePlannedHook, isHookWithinChapterWindow } from "./narrative-hooks.js";

export interface MemorySelection {
  readonly summaries: ReadonlyArray<StoredSummary>;
  readonly hooks: ReadonlyArray<StoredHook>;
  readonly activeHooks: ReadonlyArray<StoredHook>;
  /**
   * Hooks with recycling pressure — stale hooks that the planner must
   * advance/resolve/defer (and if deferred, justify). Sorted by staleness DESC
   * (most overdue first). See computeRecyclableHooks for the selection rule.
   */
  readonly recyclableHooks: ReadonlyArray<StoredHook>;
  readonly facts: ReadonlyArray<Fact>;
  readonly volumeSummaries: ReadonlyArray<VolumeSummarySelection>;
  readonly dbPath?: string;
  readonly derived?: readonly MemoryReadItem[];
}

export interface VolumeSummarySelection {
  readonly heading: string;
  readonly content: string;
  readonly anchor: string;
  readonly scope: "historical" | "planning-reference";
  readonly chapterRange?: { readonly from: number; readonly through: number };
}


export interface NarrativeMemoryRequest {
  readonly bookDir: string;
  readonly chapterNumber: number;
  readonly goal: string;
  readonly outlineNode?: string;
  readonly mustKeep?: ReadonlyArray<string>;
}
export interface NarrativeSourceData {
  facts: readonly Fact[];
  hooks: readonly StoredHook[];
  summaries: readonly StoredSummary[];
  volumeSummariesMarkdown: string;
}
export type NarrativeProjection = Pick<MemoryDB, "getCurrentFacts" | "getFactsAt" | "getSummaries" | "getActiveHooks" | "close"> & Partial<Pick<MemoryDB, "getAllFactsAt">>;

/** Authority sources are sufficient; a failed derived projection never prevents writing. */
export async function retrieveNarrativeMemory(params: NarrativeMemoryRequest, ports: {
  load(): Promise<NarrativeSourceData>;
  openProjection(): Promise<NarrativeProjection | null>;
  projectionLocation(): string;
  recallDerived?(): Promise<MemoryReadItem[]>;
}): Promise<MemorySelection> {
  const [source, derived] = await Promise.all([
    readOptionalMemory(ports.load, { facts: [], hooks: [], summaries: [], volumeSummariesMarkdown: "" }),
    readOptionalMemory(() => ports.recallDerived?.() ?? Promise.resolve([]), []),
  ]);
  const narrativeTerms = extractQueryTerms(params.goal, params.outlineNode, []);
  const factTerms = extractQueryTerms(params.goal, params.outlineNode, params.mustKeep ?? []);
  let summaries = source.summaries;
  let facts = factsEffectiveAt(source.facts, params.chapterNumber);
  let activeHooks = filterActiveHooks(source.hooks);
  let dbPath: string | undefined;
  const projected = await readOptionalMemory(async () => {
    const db = await ports.openProjection();
    if (!db) return null;
    try {
      const [summaries, factsAtChapter, hooks] = await Promise.all([
        db.getSummaries(1, Math.max(1, params.chapterNumber - 1)),
        typeof db.getAllFactsAt === "function"
          ? db.getAllFactsAt(params.chapterNumber)
          : (async () => {
              const currentFacts = await db.getCurrentFacts();
              const subjects = [...new Set([...source.facts, ...currentFacts].map((fact) => fact.subject))];
              return (await Promise.all(subjects.map((subject) => db.getFactsAt(subject, params.chapterNumber)))).flat();
            })(),
        activeHooks.length ? Promise.resolve([]) : db.getActiveHooks(),
      ]);
      return { summaries, facts: factsEffectiveAt(factsAtChapter, params.chapterNumber), hooks, dbPath: ports.projectionLocation() };
    } finally { db.close?.(); }
  }, null);
  if (projected) {
    if (!summaries.length) summaries = projected.summaries;
    facts = mergeFactsPreferSource(facts, projected.facts);
    if (!activeHooks.length) activeHooks = filterActiveHooks(projected.hooks);
    dbPath = projected.dbPath;
  }
  return {
    derived,
    summaries: selectRelevantSummaries(summaries, params.chapterNumber, narrativeTerms),
    hooks: selectRelevantHooks(activeHooks, narrativeTerms, params.chapterNumber),
    activeHooks,
    recyclableHooks: computeRecyclableHooks(activeHooks, params.chapterNumber),
    facts: selectRelevantFacts(facts, factTerms),
    volumeSummaries: selectRelevantVolumeSummaries(
      parseVolumeSummariesMarkdown(source.volumeSummariesMarkdown, params.chapterNumber),
      narrativeTerms,
    ),
    ...(dbPath ? { dbPath } : {}),
  };
}

/**
 * Phase 9-2: Hooks that the planner MUST address this chapter.
 *
 * An active hook is "recyclable" (i.e., stale enough to force an
 * advance/resolve/defer decision) when any of the following holds:
 *
 *   - pressured / near_payoff / progressing: silent for ≥ 5 chapters
 *   - planted / open: silent for ≥ 10 chapters
 *   - coreHook === true:                      silent for ≥ 8 chapters
 *
 * "Silent" = (chapterNumber − max(startChapter, lastAdvancedChapter)).
 * Future-planted hooks are excluded (they aren't overdue yet).
 * Sorted by silence DESC — most overdue first — so the planner sees the
 * worst debt at the top of its prompt slice.
 */
export function computeRecyclableHooks(
  hooks: ReadonlyArray<StoredHook>,
  chapterNumber: number,
): StoredHook[] {
  return hooks
    .filter((hook) => !isRecycleTerminalStatus(hook.status))
    .filter((hook) => !isFuturePlannedHook(hook, chapterNumber))
    .map((hook) => ({ hook, silence: hookSilence(hook, chapterNumber) }))
    .filter(({ hook, silence }) => silence >= recycleThreshold(hook))
    .sort((a, b) => b.silence - a.silence || a.hook.startChapter - b.hook.startChapter)
    .map(({ hook }) => hook);
}

function isRecycleTerminalStatus(status: string): boolean {
  return /^(resolved|closed|done|已回收|已解决|deferred|paused|hold|延后|延期|搁置|暂缓)$/i.test(status.trim());
}

function hookSilence(hook: StoredHook, chapterNumber: number): number {
  const lastTouch = Math.max(hook.startChapter, hook.lastAdvancedChapter);
  if (lastTouch <= 0) return chapterNumber;
  return Math.max(0, chapterNumber - lastTouch);
}

function recycleThreshold(hook: StoredHook): number {
  const status = hook.status.trim().toLowerCase();
  if (/pressured|near[_\s-]?payoff|progressing|重大推进|持续推进/.test(status)) return 5;
  if (hook.coreHook === true) return 8;
  return 10;
}

export function extractQueryTerms(goal: string, outlineNode: string | undefined, mustKeep: ReadonlyArray<string>): string[] {
  const primaryTerms = uniqueTerms([
    ...extractTermsFromText(stripNegativeGuidance(goal)),
    ...mustKeep.flatMap((item) => extractTermsFromText(item)),
  ]);

  if (primaryTerms.length >= 2) {
    return primaryTerms.slice(0, 12);
  }

  return uniqueTerms([
    ...primaryTerms,
    ...extractTermsFromText(stripNegativeGuidance(outlineNode ?? "")),
  ]).slice(0, 12);
}

function buildLegacyQueryTerms(goal: string, outlineNode: string | undefined, mustKeep: ReadonlyArray<string>): string[] {
  const stopWords = new Set([
    "bring", "focus", "back", "chapter", "clear", "narrative", "before", "opening",
    "track", "the", "with", "from", "that", "this", "into", "still", "cannot",
    "current", "state", "advance", "conflict", "story", "keep", "must", "local",
  ]);

  const source = [goal, outlineNode ?? "", ...mustKeep].join(" ");
  const english = source.match(/[a-z]{4,}/gi) ?? [];
  const chinese = source.match(/[\u4e00-\u9fff]{2,4}/g) ?? [];

  return [...new Set(
    [...english, ...chinese]
      .map((term) => term.trim())
      .filter((term) => term.length >= 2)
      .filter((term) => !stopWords.has(term.toLowerCase())),
  )].slice(0, 12);
}

function extractTermsFromText(text: string): string[] {
  if (!text.trim()) return [];

  const stopWords = new Set([
    "bring", "focus", "back", "chapter", "clear", "narrative", "before", "opening",
    "track", "the", "with", "from", "that", "this", "into", "still", "cannot",
    "current", "state", "advance", "conflict", "story", "keep", "must", "local",
    "does", "not", "only", "just", "then", "than",
  ]);

  const normalized = text.replace(/第\d+章/g, " ");
  const english = (normalized.match(/[a-z]{4,}/gi) ?? [])
    .map((term) => term.trim())
    .filter((term) => term.length >= 2)
    .filter((term) => !stopWords.has(term.toLowerCase()));

  const chineseSegments = normalized.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const chinese = chineseSegments.flatMap((segment) => extractChineseFocusTerms(segment));

  return [...english, ...chinese];
}

function extractChineseFocusTerms(segment: string): string[] {
  const stripped = segment
    .replace(/^(本章|继续|重新|拉回|回到|推进|优先|围绕|聚焦|坚持|保持|把注意力|注意力|将注意力|请把注意力|先把注意力)+/, "")
    .replace(/^(处理|推进|回拉|拉回到)+/, "")
    .trim();

  const target = stripped.length >= 2 ? stripped : segment;
  const terms = new Set<string>();

  if (target.length <= 4) {
    terms.add(target);
  }

  for (let size = 2; size <= 4; size += 1) {
    if (target.length >= size) {
      terms.add(target.slice(-size));
    }
  }

  return [...terms].filter((term) => term.length >= 2);
}

function stripNegativeGuidance(text: string): string {
  if (!text) return "";

  return text
    .replace(/\b(do not|don't|avoid|without|instead of)\b[\s\S]*$/i, " ")
    .replace(/(?:不要|不让|别|禁止|避免|但不允许)[\s\S]*$/u, " ")
    .trim();
}

function uniqueTerms(terms: ReadonlyArray<string>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  for (const term of terms) {
    const normalized = term.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(term.trim());
  }

  return result;
}

function parseVolumeSummariesMarkdown(markdown: string, chapterNumber: number): VolumeSummarySelection[] {
  if (!markdown.trim()) return [];

  const sections = markdown
    .split(/^##\s+/m)
    .map((section) => section.trim())
    .filter(Boolean);

  return sections.map((section) => {
    const [headingLine, ...bodyLines] = section.split("\n");
    const heading = headingLine?.trim() ?? "";
    const content = bodyLines.join("\n").trim();
    const chapterRange = parseVolumeChapterRange(heading);
    const scope: VolumeSummarySelection["scope"] = chapterRange && chapterRange.through < chapterNumber
      ? "historical"
      : "planning-reference";

    return {
      heading,
      content,
      anchor: slugifyAnchor(heading),
      scope,
      ...(chapterRange ? { chapterRange } : {}),
    };
  }).filter((section) => section.heading.length > 0 && section.content.length > 0);
}

function parseVolumeChapterRange(heading: string): { from: number; through: number } | undefined {
  const chinese = /第\s*(\d+)\s*章\s*(?:至|到|[-–—])\s*(?:第\s*)?(\d+)\s*章/u.exec(heading);
  const western = /(?:chapters?|ch\.?)\s*(\d+)\s*(?:[-–—]|to|through)\s*(?:chapters?|ch\.?)?\s*(\d+)/iu.exec(heading);
  const match = chinese ?? western;
  if (!match) return undefined;
  const from = Number(match[1]);
  const through = Number(match[2]);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 1 || through < from) return undefined;
  return { from, through };
}

function factsEffectiveAt(facts: ReadonlyArray<Fact>, chapterNumber: number): Fact[] {
  return facts.filter((fact) => fact.validFromChapter <= chapterNumber
    && (fact.validUntilChapter === null || fact.validUntilChapter > chapterNumber));
}

function mergeFactsPreferSource(sourceFacts: ReadonlyArray<Fact>, projectedFacts: ReadonlyArray<Fact>): Fact[] {
  const sourcePredicates = new Set(sourceFacts.map((fact) => `${fact.subject}\0${fact.predicate}`));
  const seenFacts = new Set<string>();
  const uniqueSourceFacts = sourceFacts.filter((fact) => {
    const identity = `${fact.subject}\0${fact.predicate}\0${fact.object}`;
    if (seenFacts.has(identity)) return false;
    seenFacts.add(identity);
    return true;
  });
  const projectionGaps = projectedFacts.filter((fact) => {
    const predicate = `${fact.subject}\0${fact.predicate}`;
    // 去重口径与上面统一为三元组（subject\0predicate\0object）：二元组键会让
    // 「不同主语 + 同谓语同宾语」的两条投影事实被误判重复而丢掉。
    const identity = `${fact.subject}\0${fact.predicate}\0${fact.object}`;
    if (sourcePredicates.has(predicate) || seenFacts.has(identity)) return false;
    seenFacts.add(identity);
    return true;
  });
  return [...uniqueSourceFacts, ...projectionGaps];
}

function isUnresolvedHook(status: string): boolean {
  return status.trim().length === 0 || /open|待定|推进|active|progressing/i.test(status);
}

function selectRelevantSummaries(
  summaries: ReadonlyArray<StoredSummary>,
  chapterNumber: number,
  queryTerms: ReadonlyArray<string>,
): StoredSummary[] {
  return summaries
    .filter((summary) => summary.chapter < chapterNumber)
    .map((summary) => ({
      summary,
      score: scoreSummary(summary, chapterNumber, queryTerms),
      matched: matchesAny([
        summary.title,
        summary.characters,
        summary.events,
        summary.stateChanges,
        summary.hookActivity,
        summary.chapterType,
      ].join(" "), queryTerms),
    }))
    .filter((entry) => entry.matched || entry.summary.chapter >= chapterNumber - 3)
    .sort((left, right) => right.score - left.score || right.summary.chapter - left.summary.chapter)
    .slice(0, 4)
    .map((entry) => entry.summary)
    .sort((left, right) => left.chapter - right.chapter);
}

function selectRelevantHooks(
  hooks: ReadonlyArray<StoredHook>,
  queryTerms: ReadonlyArray<string>,
  chapterNumber: number,
): StoredHook[] {
  const ranked = hooks
    .map((hook) => ({
      hook,
      score: scoreHook(hook, queryTerms, chapterNumber),
      matched: matchesAny(
        [hook.hookId, hook.type, hook.expectedPayoff, hook.payoffTiming ?? "", hook.notes].join(" "),
        queryTerms,
      ),
    }))
    .filter((entry: { hook: StoredHook; score: number; matched: boolean }) =>
      entry.matched || isUnresolvedHook(entry.hook.status),
    );

  const primary = ranked
    .filter((entry: { hook: StoredHook; score: number; matched: boolean }) =>
      entry.matched || isHookWithinChapterWindow(entry.hook, chapterNumber, 5),
    )
    .sort((left, right) => right.score - left.score || right.hook.lastAdvancedChapter - left.hook.lastAdvancedChapter)
    .slice(0, 6);

  const selectedIds = new Set(primary.map((entry: { hook: StoredHook; score: number; matched: boolean }) => entry.hook.hookId));
  const stale = ranked
    .filter((entry: { hook: StoredHook; score: number; matched: boolean }) =>
      !selectedIds.has(entry.hook.hookId)
      && !isFuturePlannedHook(entry.hook, chapterNumber)
      && isUnresolvedHook(entry.hook.status),
    )
    .sort((left, right) => left.hook.lastAdvancedChapter - right.hook.lastAdvancedChapter || right.score - left.score)
    .slice(0, 2);

  return [...primary, ...stale].map((entry: { hook: StoredHook; score: number; matched: boolean }) => entry.hook);
}

function selectRelevantFacts(
  facts: ReadonlyArray<Fact>,
  queryTerms: ReadonlyArray<string>,
): Fact[] {
  const prioritizedPredicates = [
    /^(当前冲突|current conflict)$/i,
    /^(当前目标|current goal)$/i,
    /^(主角状态|protagonist state)$/i,
    /^(当前限制|current constraint)$/i,
    /^(当前位置|current location)$/i,
    /^(当前敌我|current alliances|current relationships)$/i,
  ];

  return facts
    .map((fact) => {
      const text = [fact.subject, fact.predicate, fact.object].join(" ");
      const priority = prioritizedPredicates.findIndex((pattern) => pattern.test(fact.predicate));
      const baseScore = priority === -1 ? 5 : 20 - priority * 2;
      const termScore = queryTerms.reduce(
        (score, term) => score + (includesTerm(text, term) ? Math.max(8, term.length * 2) : 0),
        0,
      );

      return {
        fact,
        score: baseScore + termScore,
        matched: matchesAny(text, queryTerms),
      };
    })
    .filter((entry) => entry.matched || entry.score >= 14)
    .sort((left, right) => right.score - left.score)
    .slice(0, 4)
    .map((entry) => entry.fact);
}

function selectRelevantVolumeSummaries(
  summaries: ReadonlyArray<VolumeSummarySelection>,
  queryTerms: ReadonlyArray<string>,
): VolumeSummarySelection[] {
  if (summaries.length === 0) return [];

  const ranked = summaries
    .map((summary, index) => {
      const text = `${summary.heading} ${summary.content}`;
      const termScore = queryTerms.reduce(
        (score, term) => score + (includesTerm(text, term) ? Math.max(8, term.length * 2) : 0),
        0,
      );

      return {
        index,
        summary,
        score: termScore + index,
        matched: matchesAny(text, queryTerms),
      };
    })
    .filter((entry, index, all) => entry.matched || index === all.length - 1)
    .sort((left, right) => right.score - left.score)
    .slice(0, 2)
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.summary);

  return ranked;
}

function scoreSummary(summary: StoredSummary, chapterNumber: number, queryTerms: ReadonlyArray<string>): number {
  const text = [
    summary.title,
    summary.characters,
    summary.events,
    summary.stateChanges,
    summary.hookActivity,
    summary.chapterType,
  ].join(" ");
  const age = Math.max(0, chapterNumber - summary.chapter);
  const recencyScore = Math.max(0, 12 - age);
  const termScore = queryTerms.reduce((score, term) => score + (includesTerm(text, term) ? Math.max(8, term.length * 2) : 0), 0);
  return recencyScore + termScore;
}

function scoreHook(
  hook: StoredHook,
  queryTerms: ReadonlyArray<string>,
  _chapterNumber: number,
): number {
  const text = [hook.hookId, hook.type, hook.expectedPayoff, hook.payoffTiming ?? "", hook.notes].join(" ");
  const freshness = Math.max(0, hook.lastAdvancedChapter);
  const termScore = queryTerms.reduce((score, term) => score + (includesTerm(text, term) ? Math.max(8, term.length * 2) : 0), 0);
  return termScore + freshness;
}

function matchesAny(text: string, queryTerms: ReadonlyArray<string>): boolean {
  return queryTerms.some((term) => includesTerm(text, term));
}

function includesTerm(text: string, term: string): boolean {
  return text.toLowerCase().includes(term.toLowerCase());
}

function slugifyAnchor(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    || "volume-summary";
}
