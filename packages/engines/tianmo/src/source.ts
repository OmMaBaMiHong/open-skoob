import { performance } from "node:perf_hooks";
import { TrendSnapshotSchema, type RawTrendItem, type SourceHealth, type TrendFetchContext, type TrendSnapshot } from "./model.js";

export interface TrendSource {
  readonly id: string;
  fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>>;
}

export interface TrendSourceAcquisition {
  readonly sourceId: string;
  readonly items: ReadonlyArray<RawTrendItem>;
  readonly health: SourceHealth;
}

interface SourceState {
  consecutiveFailures: number;
  lastSuccessAt?: string;
}

const states = new WeakMap<object, SourceState>();

export async function collectTrendSource(
  source: TrendSource,
  context: TrendFetchContext,
): Promise<TrendSourceAcquisition> {
  const started = performance.now();
  const state = states.get(source) ?? { consecutiveFailures: 0 };
  states.set(source, state);
  try {
    const items = [...await source.fetch(context)];
    state.consecutiveFailures = 0;
    state.lastSuccessAt = context.scheduledAt;
    return {
      sourceId: source.id,
      items,
      health: {
        sourceId: source.id,
        status: items.length > 0 ? "healthy" : "degraded",
        lastSuccessAt: state.lastSuccessAt,
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
        consecutiveFailures: 0,
      },
    };
  } catch (error) {
    state.consecutiveFailures += 1;
    return {
      sourceId: source.id,
      items: [],
      health: {
        sourceId: source.id,
        status: "failed",
        ...(state.lastSuccessAt ? { lastSuccessAt: state.lastSuccessAt } : {}),
        latencyMs: Math.max(0, Math.round(performance.now() - started)),
        consecutiveFailures: state.consecutiveFailures,
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export async function collectTrendSources(input: {
  readonly id: string;
  readonly scheduledAt: string;
  readonly sources: ReadonlyArray<TrendSource>;
  readonly maxItems?: number;
  readonly signal: AbortSignal;
}): Promise<TrendSnapshot> {
  if (input.sources.length === 0) throw new Error("Tianmo requires at least one TrendSource.");
  const maxItems = input.maxItems ?? 10;
  if (!Number.isInteger(maxItems) || maxItems < 1) throw new Error("Tianmo maxItems must be a positive integer.");
  const context: TrendFetchContext = { scheduledAt: input.scheduledAt, signal: input.signal };
  const acquisitions = await Promise.all(input.sources.map((source) => collectTrendSource(source, context)));
  const healthy = acquisitions.filter((acquisition) => acquisition.health.status === "healthy").length;
  return TrendSnapshotSchema.parse({
    id: input.id,
    scheduledAt: input.scheduledAt,
    items: takeRoundRobin(acquisitions.map((acquisition) => acquisition.items), maxItems),
    sourceHealth: acquisitions.map((acquisition) => acquisition.health),
    coverage: healthy / acquisitions.length,
  });
}

function takeRoundRobin<T>(groups: ReadonlyArray<ReadonlyArray<T>>, limit: number): T[] {
  const selected: T[] = [];
  for (let index = 0; selected.length < limit; index += 1) {
    let added = false;
    for (const group of groups) {
      const item = group[index];
      if (item === undefined) continue;
      selected.push(item);
      added = true;
      if (selected.length === limit) break;
    }
    if (!added) break;
  }
  return selected;
}
