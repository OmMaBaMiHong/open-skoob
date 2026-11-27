import { z } from "zod";

const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);

export const RawTrendItemSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceUrl: z.string().url(),
  title: z.string().min(1),
  summary: z.string(),
  publishedAt: z.string().datetime().optional(),
  capturedAt: z.string().datetime(),
  rank: z.number().int().positive().optional(),
  heat: z.number().finite().optional(),
  contentSha256: Sha256Schema,
}).strict();
export type RawTrendItem = z.infer<typeof RawTrendItemSchema>;

export const SourceHealthSchema = z.object({
  sourceId: z.string().min(1),
  status: z.enum(["healthy", "degraded", "failed"]),
  lastSuccessAt: z.string().datetime().optional(),
  latencyMs: z.number().finite().nonnegative(),
  consecutiveFailures: z.number().int().nonnegative(),
  error: z.string().min(1).optional(),
}).strict();
export type SourceHealth = z.infer<typeof SourceHealthSchema>;

export const TrendSnapshotSchema = z.object({
  id: z.string().min(1),
  scheduledAt: z.string().datetime(),
  items: z.array(RawTrendItemSchema),
  sourceHealth: z.array(SourceHealthSchema).min(1),
  coverage: z.number().finite().min(0).max(1),
}).strict();
export type TrendSnapshot = z.infer<typeof TrendSnapshotSchema>;

export interface TrendFetchContext {
  readonly scheduledAt: string;
  readonly cursor?: string;
  readonly signal: AbortSignal;
}
