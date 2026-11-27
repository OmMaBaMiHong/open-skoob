/**
 * 扫榜报告存储（迁移 056）：/scan 页的分析产物。
 * 按用户隔离：报告是本人发起的分析，列表/详情只回本人。
 * report/topics 是 Openwrite 模板的 JSON——形状归 studio 侧的类型说了算，
 * 存储层当 JSONB 原样存取（同 hotboard_snapshot.items 的边界哲学）。
 */
import { queryStrict } from "./pool.js";

export interface ScanReportRow {
  readonly id: number;
  readonly userId: string;
  /** long 长篇 / short 短篇。 */
  readonly mode: string;
  readonly platform: string;
  readonly boardIds: ReadonlyArray<string>;
  readonly sampleCount: number;
  readonly qualityNote?: string;
  readonly status: string;
  readonly error?: string;
  readonly report: Record<string, unknown>;
  readonly topics: ReadonlyArray<Record<string, unknown>>;
  readonly createdAt: string;
}

interface RawScanReport {
  readonly id: number | string;
  readonly user_id: string;
  readonly mode: string;
  readonly platform: string;
  readonly board_ids: string[];
  readonly sample_count: number;
  readonly quality_note?: string;
  readonly status: string;
  readonly error?: string;
  readonly report: Record<string, unknown>;
  readonly topics: unknown[];
  readonly created_at: Date | string;
}

const iso = (v: Date | string): string => (typeof v === "string" ? v : v.toISOString());

const toReport = (r: RawScanReport): ScanReportRow => ({
  id: Number(r.id),
  userId: r.user_id,
  mode: r.mode,
  platform: r.platform,
  boardIds: r.board_ids ?? [],
  sampleCount: r.sample_count,
  ...(r.quality_note ? { qualityNote: r.quality_note } : {}),
  status: r.status,
  ...(r.error ? { error: r.error } : {}),
  report: r.report ?? {},
  topics: (r.topics ?? []) as ReadonlyArray<Record<string, unknown>>,
  createdAt: iso(r.created_at),
});

export interface SaveScanReportInput {
  readonly userId: string;
  readonly mode: string;
  readonly platform: string;
  readonly boardIds: ReadonlyArray<string>;
  readonly sampleCount: number;
  readonly qualityNote?: string;
  readonly status?: string;
  readonly error?: string;
  readonly report: Record<string, unknown>;
  readonly topics: ReadonlyArray<Record<string, unknown>>;
}

export async function saveScanReport(input: SaveScanReportInput): Promise<number> {
  const rows = await queryStrict<{ id: number | string }>(
    `INSERT INTO tianmo_scan_report
       (user_id, mode, platform, board_ids, sample_count, quality_note, status, error, report, topics)
     VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
     RETURNING id`,
    [
      input.userId, input.mode, input.platform,
      JSON.stringify(input.boardIds), input.sampleCount,
      input.qualityNote ?? null, input.status ?? "succeeded", input.error ?? null,
      JSON.stringify(input.report), JSON.stringify(input.topics),
    ],
  );
  return Number(rows[0]!.id);
}

/** 本人历史报告（新的在前）。 */
export async function listScanReports(userId: string, limit = 30, filters: {
  readonly platform?: string;
  readonly mode?: string;
  readonly status?: string;
  readonly summary?: boolean;
} = {}): Promise<ReadonlyArray<ScanReportRow>> {
  const rows = await queryStrict<RawScanReport>(
    `SELECT ${filters.summary ? "id,user_id,mode,platform,board_ids,sample_count,quality_note,status,error,created_at, jsonb_build_object('overview',report->>'overview') AS report, '[]'::jsonb AS topics" : "*"}
     FROM tianmo_scan_report WHERE user_id = $1
       AND ($3::text IS NULL OR platform = $3)
       AND ($4::text IS NULL OR mode = $4)
       AND ($5::text IS NULL OR status = $5)
     ORDER BY id DESC LIMIT $2`,
    [userId, limit, filters.platform ?? null, filters.mode ?? null, filters.status ?? null],
  );
  return rows.map(toReport);
}

export async function getScanReport(userId: string, id: number): Promise<ScanReportRow | undefined> {
  const rows = await queryStrict<RawScanReport>(
    `SELECT * FROM tianmo_scan_report WHERE user_id = $1 AND id = $2`,
    [userId, id],
  );
  return rows[0] ? toReport(rows[0]) : undefined;
}
