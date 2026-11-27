import { createHash } from "node:crypto";
import { getBookPersistence, type BookPersistence } from "../state/book-persistence.js";
import type { WorkflowUsage } from "../workflow/contracts.js";
import { mergeWorkflowUsage, normalizeWorkflowUsage } from "../workflow/usage.js";
import type { FoundationGeneration } from "./foundation-adapter.js";
import { createCheckpointFacts, type CheckpointFacts } from "./chapter-checkpoints.js";

export interface OutlineCheckpointOptions<Metadata extends Record<string, unknown>> {
  readonly bookId: string;
  readonly buildKey: string;
  readonly signal?: AbortSignal;
  readonly assertActive?: () => Promise<void>;
  readonly attempt?: number;
  readonly model: string;
  /** JSON metadata with no credentials. A loader runs only when the manifest is absent. */
  readonly metadata: Metadata | (() => Promise<Metadata>);
  readonly persistence?: Pick<BookPersistence, "readFile" | "putFile">;
}

export interface OutlineCheckpoints<Metadata extends Record<string, unknown>> extends CheckpointFacts {
  readonly metadata: Readonly<Metadata>;
  readonly model: string;
  /** Recover an existing paid result without generating or replacing its bytes. */
  readCompleted<T>(key: string, dependency: unknown, validate: (value: unknown) => T): Promise<FoundationGeneration<T> | undefined>;
  stage<T>(
    key: string,
    dependency: unknown,
    validate: (value: unknown) => T,
    generate: () => Promise<FoundationGeneration<T>>,
  ): Promise<FoundationGeneration<T>>;
  /** Unique current keys validated by stage() in this instance; replay stages after restart. */
  totalUsage(): WorkflowUsage;
}

const hash = (value: string): string => createHash("sha256").update(value).digest("hex");

/** JSON semantics (including toJSON), with recursively sorted object keys. */
function stableJson(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Outline checkpoint value must be JSON serializable.");
  return JSON.stringify(JSON.parse(serialized), (_key, item: unknown) => {
    if (item !== null && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
    }
    return item;
  });
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid outline checkpoint record.");
  }
  return value as Record<string, unknown>;
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function readUsage(value: unknown): WorkflowUsage {
  // Missing usage is corruption, not an implicit zero-token success.
  return normalizeWorkflowUsage(record(value) as unknown as WorkflowUsage);
}

/**
 * The caller holds the workflow lease; this utility serializes calls within an instance.
 * Each stage has its own head file. Replaced bytes remain in immutable history files.
 * Dependencies are stored only as hashes; provider errors and requests are never logged.
 */
export async function createOutlineCheckpoints<Metadata extends Record<string, unknown>>(
  options: OutlineCheckpointOptions<Metadata>,
): Promise<OutlineCheckpoints<Metadata>> {
  const { bookId, buildKey, signal } = options;
  signal?.throwIfAborted();
  if (!/^[a-zA-Z0-9_-]+$/.test(buildKey)) throw new Error("Invalid outline checkpoint buildKey.");
  const persistence = options.persistence ?? getBookPersistence();
  const root = `.runtime/outline-v3-${buildKey}`;
  const facts = createCheckpointFacts({ bookId, root, scope: { bookId, buildKey }, attempt: options.attempt ?? 1, persistence });
  const assertActive = async () => { signal?.throwIfAborted(); await options.assertActive?.(); signal?.throwIfAborted(); };
  const manifestPath = `${root}/manifest.json`;
  const existing = await persistence.readFile(bookId, manifestPath);
  signal?.throwIfAborted();
  // Do not replace a damaged manifest: the original run's frozen context is unknowable.
  const manifest = record(JSON.parse(existing ?? stableJson({
    version: 1,
    model: options.model,
    metadata: typeof options.metadata === "function" ? await options.metadata() : options.metadata,
  })));
  signal?.throwIfAborted();
  if (manifest.version !== 1 || typeof manifest.model !== "string") {
    throw new Error("Invalid outline checkpoint manifest.");
  }
  const metadata = freeze(record(manifest.metadata) as Metadata);
  if (existing === null) await persistence.putFile(bookId, manifestPath, stableJson(manifest));

  const usageByKey = new Map<string, WorkflowUsage>();
  let pending: Promise<unknown> = Promise.resolve();

  async function readCompleted<T>(key: string, dependency: unknown, validate: (value: unknown) => T): Promise<FoundationGeneration<T> | undefined> {
    await assertActive();
    const dependencyHash = hash(stableJson(dependency));
    const previous = await persistence.readFile(bookId, `${root}/${hash(key)}.json`);
    await assertActive();
    if (previous !== null) {
      try {
        const saved = record(JSON.parse(previous));
        if (saved.version === 1 && saved.key === key && saved.dependencyHash === dependencyHash) {
          const result = { output: validate(saved.output), usage: readUsage(saved.usage) };
          usageByKey.set(key, freeze(result.usage));
          return result;
        }
      } catch { /* Keep invalid or incomplete receipts intact. */ }
    }
    const priorFacts = await facts.readFacts<FoundationGeneration<T>>(`stage-result:${key}:${dependencyHash}`);
    for (const prior of [...priorFacts].reverse()) {
      try {
        const result = { output: validate(prior.output), usage: readUsage(prior.usage) };
        usageByKey.set(key, freeze(result.usage));
        return result;
      } catch { /* A missing field never authorizes another paid request. */ }
    }
    return undefined;
  }

  async function runStage<T>(
    key: string,
    dependency: unknown,
    validate: (value: unknown) => T,
    generate: () => Promise<FoundationGeneration<T>>,
  ): Promise<FoundationGeneration<T>> {
    signal?.throwIfAborted();
    // A failed revalidation must not leave a formerly valid usage entry behind.
    usageByKey.delete(key);
    const dependencyHash = hash(stableJson(dependency));
    const keyHash = hash(key);
    const stagePath = `${root}/${keyHash}.json`;
    const previous = await persistence.readFile(bookId, stagePath);
    signal?.throwIfAborted();
    if (previous !== null) {
      let cached: FoundationGeneration<T> | undefined;
      try {
        const saved = record(JSON.parse(previous));
        // Check dependency identity before accepting any schema-valid output.
        if (saved.version === 1 && saved.key === key && saved.dependencyHash === dependencyHash) {
          cached = { output: validate(saved.output), usage: readUsage(saved.usage) };
        }
      } catch {
        // Only decoding/validation errors are repairable here. Storage errors propagate.
      }
      if (cached) {
        usageByKey.set(key, freeze(cached.usage));
        return cached;
      }
      // Preserve exact bytes before regeneration; no error details or raw dependencies.
      const historyPath = `${root}/history/${keyHash}-${hash(previous)}.json`;
      const history = await persistence.readFile(bookId, historyPath);
      signal?.throwIfAborted();
      if (history === null) await persistence.putFile(bookId, historyPath, previous);
      else if (history !== previous) throw new Error("Outline checkpoint history collision.");
    }

    signal?.throwIfAborted();
    await assertActive();
    const factKey = `stage-result:${key}:${dependencyHash}`;
    const priorFacts = await facts.readFacts<FoundationGeneration<T>>(factKey);
    const prior = [...priorFacts].reverse().find(value => {
      try { validate(value.output); readUsage(value.usage); return true; } catch { return false; }
    });
    const generated = prior ?? await generate();
    if (!prior) await facts.appendFact(factKey, generated);
    const output = validate(generated.output);
    const usage = readUsage(generated.usage);
    // Validate the actual serialized representation too (e.g. undefined fields/toJSON).
    const content = stableJson({ version: 1, key, dependencyHash, model: options.model, output, usage });
    const saved = record(JSON.parse(content));
    const result = { output: validate(saved.output), usage: readUsage(saved.usage) };
    // Paid output is already durable; a cancelled old attempt cannot publish completion.
    await assertActive();
    await persistence.putFile(bookId, stagePath, content);
    usageByKey.set(key, freeze(result.usage));
    return result;
  }

  return Object.freeze({
    ...facts,
    metadata,
    model: manifest.model,
    readCompleted,
    stage<T>(key: string, dependency: unknown, validate: (value: unknown) => T, generate: () => Promise<FoundationGeneration<T>>) {
      const result = pending.then(() => runStage(key, dependency, validate, generate));
      // Failure is returned to this caller without poisoning subsequent explicitly retried stages.
      pending = result.catch(() => undefined);
      return result;
    },
    totalUsage() {
      return [...usageByKey.values()].reduce(mergeWorkflowUsage, { tokens: 0, costUsd: 0 });
    },
  });
}
