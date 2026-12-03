import { createHash } from "node:crypto";
import { getBookPersistence, withBookPersistence, type BookPersistence, type BookChapterRecord } from "../state/book-persistence.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { mergeWorkflowUsage } from "../workflow/usage.js";
import { captureLlmCallIds } from "../llm/call-log.js";
import { observeExecutionSpan } from '../utils/execution-span.js';

export interface ChapterCheckpointScope {
  readonly bookId: string;
  readonly workflowId: string;
  readonly stepId: string;
  readonly chapterNumber: number;
  readonly generationRevision: string;
}

export interface ChapterCommitTarget {
  readonly path: string;
  readonly before: string | null;
  readonly content: string | null;
}

export interface ChapterFinalizationPlan {
  readonly files: ReadonlyArray<ChapterCommitTarget>;
  readonly chapters?: { readonly before: ReadonlyArray<BookChapterRecord>; readonly content: ReadonlyArray<BookChapterRecord> };
}

/** Freeze exactly the existing writer's formal text targets, without touching the real store. */
export async function planChapterCommit(bookId: string, write: () => Promise<void>): Promise<ReadonlyArray<ChapterCommitTarget>> {
  return captureChapterCommit(bookId, write);
}

/** 冲突 = 计划外的真实写入改了结算文件或章节目录；调用方按「稿子变过不硬拒」以当前真相重规划，不无限回放旧计划。验证失败（verification failed）不属于此类，照常上抛。 */
export function isChapterCommitConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.startsWith("Chapter commit conflict")
    || error.message.startsWith("Chapter directory commit conflict");
}

/** Capture the host's authoritative chapter rows as well as its text targets. */
export async function planChapterFinalization(bookId: string, write: () => Promise<void>): Promise<ChapterFinalizationPlan> {
  const chapters: { before: ReadonlyArray<BookChapterRecord>; content: ReadonlyArray<BookChapterRecord> } = {
    before: await getBookPersistence().listChapters(bookId), content: [],
  };
  chapters.content = chapters.before;
  const files = await captureChapterCommit(bookId, write, chapters);
  // syncBookObjects skips equal hashes even when the chapter filename changed.
  // Freeze the new path/hash that the actual source-backed body put projects.
  chapters.content = chapters.content.map(row => {
    const body = files.find(target => target.content !== null && /^chapters\/\d+.*\.md$/.test(target.path)
      && Number(target.path.slice(9).match(/^\d+/)?.[0]) === row.meta.number);
    return body ? { ...row, objectPath: body.path,
      contentSha256: createHash("sha256").update(body.content!).digest("hex"),
    } : row;
  });
  return { files, chapters };
}

async function captureChapterCommit(bookId: string, write: () => Promise<void>, chapters?: { before: ReadonlyArray<BookChapterRecord>; content: ReadonlyArray<BookChapterRecord> }): Promise<ReadonlyArray<ChapterCommitTarget>> {
  const persistence = getBookPersistence();
  const targets = new Map<string, ChapterCommitTarget>();
  const check = (id: string, path: string) => {
    if (id !== bookId || !/^(chapters|story)\//.test(path) || path.split("/").some(part => part === ".." || part === ".")) throw new Error("Chapter commit target outside current book truth.");
  };
  const unsupported = async (): Promise<never> => { throw new Error("Unsupported write while planning chapter commit."); };
  const overlay: BookPersistence = Object.assign(Object.create(persistence) as BookPersistence, {
    saveBook: unsupported, deleteBook: unsupported, putFileBytes: unsupported,
    async listChapters(id, number) {
      if (id !== bookId) throw new Error("Chapter commit read outside current book.");
      if (!chapters) return persistence.listChapters(id, number);
      return number === undefined ? chapters.content : chapters.content.filter(row => row.meta.number === number);
    },
    async saveChapters(id, rows) {
      if (!chapters) return unsupported();
      if (id !== bookId) throw new Error("Chapter commit target outside current book truth.");
      // The production adapter treats empty object fields as omitted on index saves.
      const previous = new Map(chapters.content.map(row => [row.meta.number, row]));
      chapters.content = rows.map(row => ({ ...row,
        objectPath: row.objectPath || previous.get(row.meta.number)?.objectPath || "",
        contentSha256: row.contentSha256 || previous.get(row.meta.number)?.contentSha256 || "",
      }));
    },
    async readFile(id, path) {
      if (id !== bookId) throw new Error("Chapter commit read outside current book.");
      const target = targets.get(path);
      return target ? target.content : persistence.readFile(id, path);
    },
    async listFiles(id) {
      if (id !== bookId) throw new Error("Chapter commit read outside current book.");
      const files = new Set(await persistence.listFiles(id));
      for (const target of targets.values()) { if (target.content === null) files.delete(target.path); else files.add(target.path); }
      return [...files];
    },
    async putFile(id, path, content) {
      check(id, path);
      const before = targets.get(path)?.before ?? await persistence.readFile(id, path);
      targets.set(path, { path, before, content });
    },
    async deleteFile(id, path) {
      check(id, path);
      const before = targets.get(path)?.before ?? await persistence.readFile(id, path);
      targets.set(path, { path, before, content: null });
    },
  } satisfies Partial<BookPersistence>);
  await withBookPersistence(overlay, write);
  return [...targets.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const directoryDigest = (rows: ReadonlyArray<BookChapterRecord>) => chapterDigest([...rows].sort((a, b) => a.meta.number - b.meta.number));

/** Read/compare boundaries remain non-atomic; remote fencing is a separate contract. */
export async function applyChapterFinalization(bookId: string, plan: ChapterFinalizationPlan, assertActive: () => Promise<void>): Promise<void> {
  const persistence = getBookPersistence();
  const checkDirectory = async () => {
    await assertActive();
    const current = await persistence.listChapters(bookId);
    if (!plan.chapters) return current;
    const matches = async (expected: ReadonlyArray<BookChapterRecord>) => {
      // Source-backed body writes project path/hash into existing chapter rows. Allow
      // only these fields from an already applied target, never changed chapter meta.
      const reconciled = await Promise.all(expected.map(async row => {
        const actual = current.find(value => value.meta.number === row.meta.number);
        if (!actual || (actual.objectPath === row.objectPath && actual.contentSha256 === row.contentSha256)) return row;
        const target = plan.files.find(value => /^chapters\/\d+.*\.md$/.test(value.path)
          && Number(value.path.slice(9).match(/^\d+/)?.[0]) === row.meta.number
          && (value.content === null ? actual.objectPath === "" : actual.objectPath === value.path));
        if (!target || await persistence.readFile(bookId, target.path) !== target.content) return row;
        const hash = target.content === null ? "" : createHash("sha256").update(target.content).digest("hex");
        return actual.contentSha256 === hash ? { ...row, objectPath: actual.objectPath, contentSha256: actual.contentSha256 } : row;
      }));
      return directoryDigest(current) === directoryDigest(reconciled);
    };
    if (!await matches(plan.chapters.before) && !await matches(plan.chapters.content)) throw new Error("Chapter directory commit conflict.");
    return current;
  };
  await checkDirectory();
  // Validate every file before making any formal write, including the derived index.
  for (const target of plan.files) {
    await assertActive();
    const current = await persistence.readFile(bookId, target.path);
    if (current !== target.before && current !== target.content) throw new Error(`Chapter commit conflict at ${target.path}.`);
  }
  await applyChapterCommit(bookId, plan.files.filter(target => target.path !== "chapters/index.json"), assertActive);
  const current = await checkDirectory();
  if (plan.chapters && directoryDigest(current) !== directoryDigest(plan.chapters.content)) {
    await assertActive();
    await persistence.saveChapters(bookId, plan.chapters.content);
    await assertActive();
    if (directoryDigest(await persistence.listChapters(bookId)) !== directoryDigest(plan.chapters.content)) throw new Error("Chapter directory commit verification failed.");
  }
  await applyChapterCommit(bookId, plan.files.filter(target => target.path === "chapters/index.json"), assertActive);
}

/** Replays absolute targets, never re-applies a runtime delta or appends a summary twice. */
export async function applyChapterCommit(bookId: string, targets: ReadonlyArray<ChapterCommitTarget>, assertActive: () => Promise<void>): Promise<void> {
  const persistence = getBookPersistence();
  for (const target of targets) {
    await assertActive();
    const current = await persistence.readFile(bookId, target.path);
    if (current !== target.before && current !== target.content) throw new Error(`Chapter commit conflict at ${target.path}.`);
  }
  for (const target of targets) {
    await assertActive();
    const current = await persistence.readFile(bookId, target.path);
    if (current === target.content) continue;
    if (current !== target.before) throw new Error(`Chapter commit conflict at ${target.path}.`);
    await assertActive();
    if (target.content === null) await persistence.deleteFile(bookId, target.path);
    else await persistence.putFile(bookId, target.path, target.content);
    await assertActive();
    if (await persistence.readFile(bookId, target.path) !== target.content) throw new Error(`Chapter commit verification failed at ${target.path}.`);
  }
}

/** Reconcile only our own partial writes when checking the generation's source dependencies. */
export async function chapterSourceMaterials(bookId: string, chapterNumber: number, checkpoints?: ChapterCheckpoints): Promise<Record<string, string | null>> {
  const persistence = getBookPersistence();
  const commitTargets = await checkpoints?.readCompleted<ReadonlyArray<ChapterCommitTarget>>("commit-plan");
  const agentSync = await checkpoints?.readCompleted<{ targets?: ReadonlyArray<ChapterCommitTarget> }>("agent-sync")
    ?? await checkpoints?.readCompleted<{ targets?: ReadonlyArray<ChapterCommitTarget> }>("agent-sync-effects")
    ?? (await checkpoints?.readFacts<{ targets?: ReadonlyArray<ChapterCommitTarget> }>("agent-sync-effects"))?.at(-1);
  const priorTargets = [...(commitTargets ?? []), ...(agentSync?.targets ?? []), ...await readAgentSyncSnapshotTargets(checkpoints)];
  const files = new Set(await persistence.listFiles(bookId));
  for (const target of priorTargets ?? []) files.add(target.path);
  const result: Record<string, string | null> = {};
  for (const path of [...files].sort()) {
    if (!/^(story|roles|chapters)\//.test(path) || !/\.(md|json|txt)$/.test(path)) continue;
    // Indexes/traces/checkpoints are derived data. Future/current prose isn't a writer source.
    if (path === "chapters/index.json" || path.startsWith(".runtime/") || path.startsWith("story/runtime/") || path.startsWith("story/index/") || path.startsWith("story/writing-preflight/")) continue;
    if (path.startsWith("chapters/") && Number(path.slice("chapters/".length).match(/^\d+/)?.[0]) >= chapterNumber) continue;
    let content = await persistence.readFile(bookId, path);
    // Walk our own absolute writes backwards; external edits never match these targets.
    for (const target of [...priorTargets].reverse()) if (target.path === path && content === target.content) content = target.before;
    if (content !== null) result[path] = content;
  }
  return result;
}

export async function readAgentSyncSnapshotTargets(checkpoints?: Pick<CheckpointFacts, "readFacts">): Promise<ReadonlyArray<ChapterCommitTarget>> {
  return await checkpoints?.readFacts<ChapterCommitTarget>("profile-snapshot-intent") ?? [];
}
export interface ChapterCheckpointOptions extends ChapterCheckpointScope {
  readonly attempt: number;
  readonly signal: AbortSignal;
  readonly assertActive?: () => Promise<void>;
  readonly model?: string;
  readonly service?: string;
  readonly persistence?: Pick<BookPersistence, "readFile" | "putFile">;
  readonly onReuse?: (stage: string, record: string) => void;
}
export interface ChapterStageResult<T> {
  readonly value: T;
  readonly reused: boolean;
  readonly record: string;
}
export interface ChapterCompletedRecord<T> {
  readonly input: unknown;
  readonly output: T;
  readonly record: string;
  readonly provenance: Readonly<Record<string, unknown>>;
}
export interface ChapterCheckpoints {
  stage<T>(stage: string, input: unknown, generate: () => Promise<T>, validate?: (value: unknown) => T, usage?: (value: T) => WorkflowUsage | undefined): Promise<ChapterStageResult<T>>;
  /** Only calls completed in this attempt. Previously billed calls are not counted again. */
  currentUsage(): WorkflowUsage;
  assertActive(): Promise<void>;
  /** Verified journal entry for recovery diagnostics and reconciling our own commit targets. */
  readCompleted<T>(stage: string): Promise<T | undefined>;
  readCompletedRecord<T>(stage: string): Promise<ChapterCompletedRecord<T> | undefined>;
  appendFact(key: string, value: unknown): Promise<string>;
  readFacts<T>(key: string): Promise<ReadonlyArray<T>>;
}

/** Immutable facts belong to an already-created execution scope, never authorize work. */
export interface CheckpointFacts {
  appendFact(key: string, value: unknown): Promise<string>;
  readFacts<T>(key: string): Promise<ReadonlyArray<T>>;
}

export function createCheckpointFacts(options: {
  bookId: string; root: string; scope: unknown; attempt: number;
  persistence: Pick<BookPersistence, "readFile" | "putFile">;
}): CheckpointFacts {
  const scopeDigest = chapterDigest(options.scope);
  let pending: Promise<unknown> = Promise.resolve();
  const nextOrdinals = new Map<string, number>();
  const pathFor = (key: string, attempt: number, ordinal: number) => `${options.root}/facts/${chapterDigest(key)}/${attempt}-${ordinal}.json`;
  async function read(key: string): Promise<Array<{ value: unknown; path: string }>> {
    const values: Array<{ value: unknown; path: string }> = [];
    for (let attempt = 1; attempt <= options.attempt; attempt++) {
      for (let ordinal = 0; ; ordinal++) {
        const path = pathFor(key, attempt, ordinal);
        const raw = await options.persistence.readFile(options.bookId, path);
        if (raw === null) break;
        const fact = object(JSON.parse(raw));
        if (fact.schemaVersion !== 1 || fact.scopeDigest !== scopeDigest || fact.key !== key || fact.attempt !== attempt || chapterDigest(fact.value) !== fact.valueDigest) throw new Error("Corrupt execution fact.");
        values.push({ value: fact.value, path });
      }
    }
    return values;
  }
  return {
    appendFact(key, value) {
      const run = pending.then(async () => {
        const content = chapterJson({ schemaVersion: 1, scopeDigest, key, attempt: options.attempt, value, valueDigest: chapterDigest(value) });
        for (let ordinal = nextOrdinals.get(key) ?? 0; ; ordinal++) {
          const path = pathFor(key, options.attempt, ordinal);
          const previous = await options.persistence.readFile(options.bookId, path);
          if (previous === content) { nextOrdinals.set(key, ordinal + 1); return path; }
          if (previous !== null) continue;
          // No active-state check here: this only preserves facts of the bound original scope.
          await observeExecutionSpan('checkpoint.fact',{bookId:options.bookId,attempt:options.attempt},()=>options.persistence.putFile(options.bookId,path,content));
          nextOrdinals.set(key, ordinal + 1);
          return path;
        }
      });
      pending = run.catch(() => undefined);
      return run;
    },
    async readFacts<T>(key: string) { await pending; return (await read(key)).map(fact => fact.value as T); },
  };
}

export const chapterDigest = (value: unknown): string => createHash("sha256").update(chapterJson(value)).digest("hex");
export function chapterJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Chapter checkpoint must be JSON serializable.");
  return JSON.stringify(JSON.parse(serialized), (_key, entry: unknown) => {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const object = entry as Record<string, unknown>;
      return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
    }
    return entry;
  });
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid chapter checkpoint record.");
  return value as Record<string, unknown>;
}

/** A small chapter-only journal; the workflow harness remains the lease authority. */
export function createChapterCheckpoints(options: ChapterCheckpointOptions): ChapterCheckpoints {
  const { bookId, workflowId, stepId, chapterNumber, generationRevision } = options;
  if (!bookId || !workflowId || !stepId || !generationRevision || !Number.isSafeInteger(chapterNumber) || chapterNumber < 1 || !Number.isSafeInteger(options.attempt) || options.attempt < 1) {
    throw new Error("Invalid chapter checkpoint scope.");
  }
  const scope = { bookId, workflowId, stepId, chapterNumber, generationRevision };
  const scopeDigest = chapterDigest(scope);
  const root = `.runtime/chapter-checkpoints/${scopeDigest}`;
  const persistence = options.persistence ?? getBookPersistence();
  const facts = createCheckpointFacts({ bookId, root, scope, attempt: options.attempt, persistence });
  const usageByStage = new Map<string, WorkflowUsage>();
  let pending: Promise<unknown> = Promise.resolve();
  async function assertActive() { options.signal.throwIfAborted(); await options.assertActive?.(); options.signal.throwIfAborted(); }

  async function readSaved(stage: string): Promise<{ saved: Record<string, unknown>; path: string } | undefined> {
    await assertActive();
    if (!/^[a-z][a-z0-9-]*$/.test(stage)) throw new Error("Invalid chapter checkpoint stage.");
    const indexContent = await persistence.readFile(bookId, `${root}/${stage}.json`);
    await assertActive();
    if (indexContent === null) return undefined;
    const index = object(JSON.parse(indexContent));
    if (index.schemaVersion !== 1 || index.scopeDigest !== scopeDigest || index.stage !== stage || typeof index.recordDigest !== "string" || !/^[a-f0-9]{64}$/.test(index.recordDigest)) throw new Error("Invalid chapter checkpoint index.");
    const path = `${root}/records/${index.recordDigest}.json`;
    const content = await persistence.readFile(bookId, path);
    await assertActive();
    if (content === null) throw new Error("Incomplete chapter checkpoint: immutable result is missing.");
    const saved = object(JSON.parse(content));
    if (chapterDigest(saved) !== index.recordDigest || saved.schemaVersion !== 1 || saved.implementationVersion !== "chapter-recovery-v1" || saved.scopeDigest !== scopeDigest || saved.stage !== stage || chapterDigest(saved.scope) !== scopeDigest || chapterDigest(saved.input) !== saved.inputDigest || chapterDigest(saved.output) !== saved.outputDigest) throw new Error("Corrupt or unsupported chapter checkpoint content.");
    return { saved, path };
  }

  async function run<T>(stage: string, input: unknown, generate: () => Promise<T>, validate: (value: unknown) => T, usage?: (value: T) => WorkflowUsage | undefined): Promise<ChapterStageResult<T>> {
    await assertActive();
    if (!/^[a-z][a-z0-9-]*$/.test(stage)) throw new Error("Invalid chapter checkpoint stage.");
    usageByStage.delete(stage);
    const inputDigest = chapterDigest(input);
    const indexPath = `${root}/${stage}.json`;
    const previous = await readSaved(stage);
    if (previous) {
      const { saved, path: recordPath } = previous;
      if (saved.inputDigest === inputDigest) {
        const value = validate(saved.output);
        options.onReuse?.(stage, recordPath);
        return { value, reused: true, record: recordPath };
      }
    }
    const factKey = `stage-result:${stage}:${inputDigest}`;
    type StageFact = { attempt: number; value: unknown; callIds: ReadonlyArray<string>; calls: unknown; model: string | null; service: string | null };
    const priorFacts = await facts.readFacts<StageFact>(factKey);
    let source: StageFact | undefined;
    for (const candidate of [...priorFacts].reverse()) {
      try { validate(candidate.value); source = candidate; break; }
      catch { /* Keep failed paid output as evidence; the Agent may correct it locally. */ }
    }
    const recovered = source !== undefined;
    if (!source) {
      const captured = await observeExecutionSpan(`chapter.${stage}`,{bookId,attempt:options.attempt},()=>captureLlmCallIds(generate));
      source = { attempt: options.attempt, value: captured.value, callIds: captured.callIds, calls: captured.calls, model: options.model ?? null, service: options.service ?? null };
      await facts.appendFact(factKey, source);
    }
    const generated = validate(source.value);
    // Preserve object insertion order: it is visible in the writer's serialized outline prompt.
    const output = validate(JSON.parse(JSON.stringify(generated)));
    const callUsage = usage?.(output);
    const saved = {
      schemaVersion: 1, implementationVersion: "chapter-recovery-v1", scope, scopeDigest,
      stage, input, inputDigest, output, outputDigest: chapterDigest(output),
      provenance: { attempt: source.attempt, model: source.model, service: source.service },
      usage: callUsage ?? null,
      callIds: source.callIds, calls: source.calls,
      usageStatus: !(source.calls as Array<{ usage?: unknown }>).length ? "none" : (source.calls as Array<{ usage?: unknown }>).every(call => call.usage !== undefined) ? "reported" : "unknown",
    };
    const content = JSON.stringify(saved);
    const recordDigest = chapterDigest(saved);
    const recordPath = `${root}/records/${recordDigest}.json`;
    const existing = await persistence.readFile(bookId, recordPath);
    if (existing !== null && chapterDigest(JSON.parse(existing)) !== recordDigest) throw new Error("Chapter checkpoint immutable record conflict.");
    if (existing === null) await observeExecutionSpan('checkpoint.record',{bookId,stage,attempt:options.attempt},()=>persistence.putFile(bookId,recordPath,content));
    // Durable result facts may outlive cancellation; only an active attempt publishes completion.
    await assertActive();
    await observeExecutionSpan('checkpoint.head',{bookId,stage,attempt:options.attempt},()=>persistence.putFile(bookId,indexPath,chapterJson({ schemaVersion: 1, scopeDigest, stage, recordDigest, attempt: options.attempt })));
    await assertActive();
    if (callUsage && source.attempt === options.attempt) usageByStage.set(stage, callUsage);
    if (recovered) options.onReuse?.(stage, recordPath);
    return { value: output, reused: recovered, record: recordPath };
  }
  return {
    stage<T>(stage: string, input: unknown, generate: () => Promise<T>, validate: (value: unknown) => T = value => value as T, usage?: (value: T) => WorkflowUsage | undefined) {
      const result = pending.then(() => run(stage, input, generate, validate, usage));
      pending = result.catch(() => undefined);
      return result;
    },
    currentUsage() { return [...usageByStage.values()].reduce(mergeWorkflowUsage, { tokens: 0, costUsd: 0 }); },
    assertActive,
    async readCompleted<T>(stage: string) { return (await readSaved(stage))?.saved.output as T | undefined; },
    async readCompletedRecord<T>(stage: string) {
      const result = await readSaved(stage);
      return result ? { input: result.saved.input, output: result.saved.output as T, record: result.path, provenance: object(result.saved.provenance) } : undefined;
    },
    ...facts,
  };
}
