/**
 * 模型评测报告存储（migration 114）：benchmark.soloent.ai 采集的公共数据。
 * 与 tianmo_scan_report（用户隔离）不同——slug 是主键，全表公共可见。
 * 上游更新时 upsert，不锁用户。
 */
import { queryStrict } from "./pool.js";

export interface ModelEvalReportRow {
  readonly slug: string;
  readonly period: string;
  readonly periodNumber: number;
  readonly date: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly stats: ReadonlyArray<string>;
  readonly metrics: Record<string, unknown>;
  readonly models: ReadonlyArray<Record<string, unknown>>;
  readonly dims: ReadonlyArray<Record<string, unknown>>;
  readonly works: ReadonlyArray<Record<string, unknown>>;
  readonly workTexts: Record<string, unknown>;
  readonly comments: ReadonlyArray<Record<string, unknown>>;
  readonly recs: Record<string, unknown>;
  readonly patterns: ReadonlyArray<Record<string, unknown>>;
  readonly url: string;
  readonly detailCrawledAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawRow {
  readonly slug: string;
  readonly period: string;
  readonly period_number: number;
  readonly date: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: string[];
  readonly stats: string[];
  readonly metrics: Record<string, unknown>;
  readonly models: unknown[];
  readonly dims: unknown[];
  readonly works: unknown[];
  readonly work_texts: Record<string, unknown>;
  readonly comments: unknown[];
  readonly recs: Record<string, unknown>;
  readonly patterns: unknown[];
  readonly url: string;
  readonly detail_crawled_at?: Date | string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

const iso = (v: Date | string | undefined): string | undefined =>
  v === undefined || v === null ? undefined : (typeof v === "string" ? v : v.toISOString());

function toRow(r: RawRow): ModelEvalReportRow {
  return {
    slug: r.slug,
    period: r.period,
    periodNumber: r.period_number,
    date: r.date,
    title: r.title,
    summary: r.summary,
    tags: r.tags,
    stats: r.stats,
    metrics: r.metrics ?? {},
    models: (r.models as Record<string, unknown>[]) ?? [],
    dims: (r.dims as Record<string, unknown>[]) ?? [],
    works: (r.works as Record<string, unknown>[]) ?? [],
    workTexts: r.work_texts ?? {},
    comments: (r.comments as Record<string, unknown>[]) ?? [],
    recs: r.recs ?? {},
    patterns: (r.patterns as Record<string, unknown>[]) ?? [],
    url: r.url,
    detailCrawledAt: iso(r.detail_crawled_at),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

export async function upsertModelEvalReport(input: {
  readonly slug: string;
  readonly period: string;
  readonly periodNumber: number;
  readonly date: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: ReadonlyArray<string>;
  readonly stats: ReadonlyArray<string>;
  readonly metrics: Record<string, unknown>;
  readonly models: ReadonlyArray<Record<string, unknown>>;
  readonly dims: ReadonlyArray<Record<string, unknown>>;
  readonly works: ReadonlyArray<Record<string, unknown>>;
  readonly workTexts: Record<string, unknown>;
  readonly comments: ReadonlyArray<Record<string, unknown>>;
  readonly recs: Record<string, unknown>;
  readonly patterns: ReadonlyArray<Record<string, unknown>>;
  readonly url: string;
  readonly detailCrawledAt: string;
}): Promise<void> {
  await queryStrict(
    `INSERT INTO model_eval_report
       (slug, period, period_number, date, title, summary, tags, stats, metrics,
        models, dims, works, work_texts, comments, recs, patterns, url,
        detail_crawled_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19)
     ON CONFLICT (slug) DO UPDATE SET
       period = EXCLUDED.period,
       period_number = EXCLUDED.period_number,
       date = EXCLUDED.date,
       title = EXCLUDED.title,
       summary = EXCLUDED.summary,
       tags = EXCLUDED.tags,
       stats = EXCLUDED.stats,
       metrics = EXCLUDED.metrics,
       models = EXCLUDED.models,
       dims = EXCLUDED.dims,
       works = EXCLUDED.works,
       work_texts = EXCLUDED.work_texts,
       comments = EXCLUDED.comments,
       recs = EXCLUDED.recs,
       patterns = EXCLUDED.patterns,
       url = EXCLUDED.url,
       detail_crawled_at = EXCLUDED.detail_crawled_at,
       updated_at = now()`,
    [
      input.slug, input.period, input.periodNumber, input.date,
      input.title, input.summary, input.tags, input.stats,
      JSON.stringify(input.metrics), JSON.stringify(input.models),
      JSON.stringify(input.dims), JSON.stringify(input.works),
      JSON.stringify(input.workTexts), JSON.stringify(input.comments),
      JSON.stringify(input.recs), JSON.stringify(input.patterns),
      input.url, input.detailCrawledAt, input.detailCrawledAt,
    ],
  );
}

export async function listModelEvalReports(summary = false): Promise<ReadonlyArray<ModelEvalReportRow>> {
  const rows = await queryStrict<RawRow>(
    `SELECT ${summary ? "slug,period,period_number,date,title,summary,tags,stats,metrics,url,detail_crawled_at,created_at,updated_at" : "*"}
     FROM model_eval_report ORDER BY period_number DESC`,
    [],
  );
  return rows.map(toRow);
}

export async function getModelEvalReport(slug: string, summary = false): Promise<ModelEvalReportRow | undefined> {
  const rows = await queryStrict<RawRow>(
    `SELECT ${summary ? "slug,period,period_number,date,title,summary,tags,stats,metrics,models,dims,recs,patterns,url,detail_crawled_at,created_at,updated_at" : "*"}
     FROM model_eval_report WHERE slug = $1`,
    [slug],
  );
  return rows[0] ? toRow(rows[0]) : undefined;
}
