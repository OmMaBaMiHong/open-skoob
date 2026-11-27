import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { SimulationSeedSchema, type SimulationSeed } from "@skoob/core";
import { TianmoFictionalizer } from "./fictionalizer.js";
import type { TianmoDirectionSkill } from "./direction-skills.js";
import { TrendSnapshotSchema } from "./model.js";
import type { TianmoSchedule, TrendSnapshot } from "./model.js";
import { TrendSignalClusterSchema, clusterTrendSignals } from "./signal-cluster.js";
import type { TrendSignalCluster } from "./signal-cluster.js";
import { collectTrendSources } from "./source.js";
import type { TrendSource } from "./source.js";
import type { TianmoScheduleStorePort } from "./store-port.js";

const TianmoFictionalizationAttemptBaseSchema = z.object({
  clusterId: z.string().min(1),
  requestKey: z.string().min(1),
  idempotency: z.enum(["none", "provider"]),
  idempotencyScope: z.string().min(1).optional(),
}).strict();

export const TianmoFictionalizationAttemptSchema = z.discriminatedUnion("status", [
  TianmoFictionalizationAttemptBaseSchema.extend({ status: z.literal("started") }).strict(),
  TianmoFictionalizationAttemptBaseSchema.extend({
    status: z.literal("completed"),
    usageTokens: z.number().int().nonnegative(),
  }).strict(),

]);
export type TianmoFictionalizationAttempt = z.infer<typeof TianmoFictionalizationAttemptSchema>;

export const TianmoServiceCheckpointSchema = z.object({
  stage: z.enum(["started", "collected", "clustered", "fictionalizing", "completed"]).default("started"),
  origin: z.object({
    kind: z.literal("manual-signal"),
    sourceRunId: z.string().min(1),
    clusterId: z.string().min(1),
  }).strict().optional(),
  snapshot: TrendSnapshotSchema.optional(),
  clusters: z.array(TrendSignalClusterSchema).default([]),
  seeds: z.array(SimulationSeedSchema).default([]),
  usedTokens: z.number().int().nonnegative().default(0),
  budgetExhausted: z.boolean().default(false),
  fictionalizationAttempts: z.array(TianmoFictionalizationAttemptSchema).default([]),
}).strict().superRefine((checkpoint, context) => {
  const clusterIds = new Set<string>();
  const requestKeys = new Set<string>();
  for (const [index, attempt] of checkpoint.fictionalizationAttempts.entries()) {
    if (clusterIds.has(attempt.clusterId)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fictionalizationAttempts", index, "clusterId"],
        message: `Duplicate Tianmo fictionalization cluster ${attempt.clusterId}.`,
      });
    }
    if (requestKeys.has(attempt.requestKey)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fictionalizationAttempts", index, "requestKey"],
        message: `Duplicate Tianmo fictionalization request key ${attempt.requestKey}.`,
      });
    }
    if (attempt.idempotency === "provider" && !attempt.idempotencyScope) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fictionalizationAttempts", index, "idempotencyScope"],
        message: "Provider-idempotent Tianmo attempts require an idempotency scope.",
      });
    }
    if (attempt.idempotency === "none" && attempt.idempotencyScope) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fictionalizationAttempts", index, "idempotencyScope"],
        message: "Non-idempotent Tianmo attempts cannot declare an idempotency scope.",
      });
    }
    clusterIds.add(attempt.clusterId);
    requestKeys.add(attempt.requestKey);
  }
});
export type TianmoServiceCheckpoint = z.infer<typeof TianmoServiceCheckpointSchema>;

export interface TianmoServiceOptions {
  readonly store: TianmoScheduleStorePort;
  readonly sources: ReadonlyMap<string, TrendSource>;
  readonly fictionalizer: TianmoFictionalizer;
  /** seed 产出钩子(智能体库回写等)。 */
  readonly onSeedGenerated?: (seed: SimulationSeed) => void;
}

export class TianmoSnapshotUnavailableError extends Error {
  readonly code = "TIANMO_SNAPSHOT_UNAVAILABLE";

  constructor(message: string) {
    super(message);
    this.name = "TianmoSnapshotUnavailableError";
  }
}

export async function readLatestTrendSnapshot(
  store: TianmoScheduleStorePort,
  options: { readonly now?: Date; readonly maxAgeMs: number },
): Promise<TrendSnapshot> {
  if (!Number.isInteger(options.maxAgeMs) || options.maxAgeMs < 1) {
    throw new Error("Trend snapshot maxAgeMs must be a positive integer.");
  }
  const now = options.now ?? new Date();
  for (const run of await store.listLatestSuccessfulRuns(100)) {
    const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
    if (!parsed.success || !parsed.data.snapshot) continue;
    const ageMs = now.getTime() - Date.parse(parsed.data.snapshot.scheduledAt);
    if (ageMs >= 0 && ageMs <= options.maxAgeMs) return parsed.data.snapshot;
  }
  throw new TianmoSnapshotUnavailableError(`No successful Tianmo trend snapshot is available within ${options.maxAgeMs}ms.`);
}

export class TianmoService {
  private readonly store: TianmoScheduleStorePort;
  private readonly sources: ReadonlyMap<string, TrendSource>;
  private readonly fictionalizer: TianmoFictionalizer;
  private readonly onSeedGenerated?: (seed: SimulationSeed) => void;

  constructor(options: TianmoServiceOptions) {
    this.store = options.store;
    this.sources = options.sources;
    this.fictionalizer = options.fictionalizer;
    this.onSeedGenerated = options.onSeedGenerated;
  }

  async execute(input: {
    readonly runId: string;
    readonly ownerId: string;
    readonly schedule: TianmoSchedule;
    readonly genre: string;
    readonly constraints: ReadonlyArray<string>;
    readonly protectedTerms: ReadonlyArray<string>;
    readonly directionSkills?: ReadonlyArray<TianmoDirectionSkill>;
    readonly previousSnapshots?: ReadonlyArray<TrendSnapshot>;
    readonly maxTokens: number;
    readonly maxDurationMs: number;
    readonly signal: AbortSignal;
  }): Promise<TianmoServiceCheckpoint> {
    const started = performance.now();
    const run = await this.store.readRun(input.runId);
    if (!run) throw new Error(`Tianmo run ${input.runId} not found.`);
    let checkpoint = TianmoServiceCheckpointSchema.parse(run.checkpoint);
    if (run.status === "succeeded") return checkpoint;
    if (run.status !== "running" || run.leaseOwner !== input.ownerId) {
      throw new Error(`Tianmo run ${input.runId} is not owned by ${input.ownerId}.`);
    }
    input.signal.throwIfAborted();

    let snapshot = checkpoint.snapshot;
    if (!snapshot || snapshot.sourceHealth.every((health) => health.status === "failed")) {
      const selectedSources = input.schedule.sourceIds.map((sourceId) => {
        const source = this.sources.get(sourceId);
        if (!source) throw new Error(`Tianmo source ${sourceId} is not registered.`);
        return source;
      });
      snapshot = await collectTrendSources({
        id: snapshotId(input.schedule.id, run.scheduledAt),
        scheduledAt: run.scheduledAt,
        sources: selectedSources,
        maxItems: input.schedule.maxItemsPerRun,
        signal: input.signal,
      });
      checkpoint = { ...checkpoint, stage: "collected", snapshot };
      await this.store.updateCheckpoint(input.runId, input.ownerId, checkpoint);
    }
    if (snapshot.sourceHealth.every((health) => health.status === "failed")) {
      throw new Error(`Tianmo run ${input.runId} has no successful or degraded source acquisition.`);
    }

    if (checkpoint.clusters.length === 0) {
      const previousSnapshots = input.previousSnapshots ?? (await this.store.listSuccessfulRuns(input.schedule.id, 7))
        .map((previousRun) => TianmoServiceCheckpointSchema.parse(previousRun.checkpoint).snapshot)
        .filter((previousSnapshot): previousSnapshot is TrendSnapshot => previousSnapshot !== undefined);
      const clusters = [...clusterTrendSignals({
        snapshot,
        previousSnapshots,
      })];
      checkpoint = { ...checkpoint, stage: "clustered", clusters };
      await this.store.updateCheckpoint(input.runId, input.ownerId, checkpoint);
    }

    const seeds: SimulationSeed[] = [...checkpoint.seeds];
    let usedTokens = checkpoint.usedTokens;
    let budgetExhausted = checkpoint.budgetExhausted;
    for (const cluster of checkpoint.clusters.slice(0, input.schedule.maxSeedsPerRun)) {
      if (seeds.some((seed) => seed.sourceClusterId === cluster.id)) continue;
      const requestKey = `${input.runId}:${cluster.id}`;
      input.signal.throwIfAborted();
      if (usedTokens >= input.maxTokens || performance.now() - started >= input.maxDurationMs) {
        budgetExhausted = true;
        break;
      }
      {
        checkpoint = {
          ...checkpoint,
          stage: "fictionalizing",
          fictionalizationAttempts: [...checkpoint.fictionalizationAttempts, {
            clusterId: cluster.id,
            requestKey,
            idempotency: "none",
            status: "started",
          }],
        };
        await this.store.updateCheckpoint(input.runId, input.ownerId, checkpoint);
      }
      const seed = await this.fictionalizer.fictionalize({
        cluster,
        requestKey,
        items: snapshot.items,
        genre: input.genre,
        constraints: input.constraints,
        protectedTerms: input.protectedTerms,
        ...(input.directionSkills ? { directionSkills: input.directionSkills } : {}),
        signal: input.signal,
      });
      seeds.push(seed);
      this.onSeedGenerated?.(seed);
      usedTokens += seed.usageTokens;
      checkpoint = {
        ...checkpoint,
        stage: "fictionalizing",
        seeds,
        usedTokens,
        budgetExhausted,
        fictionalizationAttempts: checkpoint.fictionalizationAttempts.map((attempt) => attempt.clusterId === cluster.id
          ? { ...attempt, status: "completed" as const, usageTokens: seed.usageTokens }
          : attempt),
      };
      await this.store.updateCheckpoint(input.runId, input.ownerId, checkpoint);
    }

    checkpoint = { ...checkpoint, stage: "completed", seeds, usedTokens, budgetExhausted };
    await this.store.completeRun(input.runId, input.ownerId, "succeeded", checkpoint);
    return checkpoint;
  }
}

function snapshotId(scheduleId: string, scheduledAt: string): string {
  return `trend:${createHash("sha256").update(`${scheduleId}\n${scheduledAt}`).digest("hex").slice(0, 24)}`;
}
