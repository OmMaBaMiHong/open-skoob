/**
 * 天工AI检测记录存储。
 *
 * 每次检测成功一行：同一段文本测三次就是三条，互不覆盖，永不自动裁剪
 * （用户裁决 2026-09-09：单条删除由用户自己控制）。归属校验在应用层——
 * 全库无外键（迁移 049），列表/详情/删除都必须带 user_id 过滤。
 */
import { queryStrict } from "./pool.js";

export type DeAiRecordSource = "page" | "chapter";
/** 检测引擎：tian=天工三路融合（存量默认），zhuque=朱雀（腾讯网关）。 */
export type DeAiRecordEngine = "tian" | "zhuque";

export interface DeAiDetectionRecord {
  readonly id: string;
  readonly userId: string;
  readonly source: DeAiRecordSource;
  readonly sourceLabel: string;
  /** 检测的原文全文（详情回放与报告下载用）。 */
  readonly content: string;
  readonly language: string | null;
  /** 融合 AIGC 值 0–1；模型侧信号全缺席时 null。 */
  readonly aigcValue: number | null;
  readonly band: "human" | "suspect" | "ai" | null;
  /** 跑的是哪个引擎（迁移 107 起记录；存量与缺省都是 tian）。 */
  readonly engine: DeAiRecordEngine;
  /** POST /deai/verdict 的完整响应（verdict/detection/perplexity/judge）。 */
  readonly result: Record<string, unknown>;
  readonly createdAt: string;
}

export interface DeAiRecordListItem {
  readonly id: string;
  readonly source: DeAiRecordSource;
  readonly sourceLabel: string;
  /** 列表摘要：原文前 80 字。 */
  readonly excerpt: string;
  readonly charCount: number;
  readonly aigcValue: number | null;
  readonly band: "human" | "suspect" | "ai" | null;
  readonly engine: DeAiRecordEngine;
  readonly createdAt: string;
}

const BANDS = new Set(["human", "suspect", "ai"]);
const iso = (v: Date | string): string => (typeof v === "string" ? v : v.toISOString());

function engineOf(value: string | undefined | null): DeAiRecordEngine {
  return value === "zhuque" ? "zhuque" : "tian";
}

function toRecord(r: RawRow): DeAiDetectionRecord {
  return {
    id: String(r.id),
    userId: r.user_id,
    source: r.source === "chapter" ? "chapter" : "page",
    sourceLabel: r.source_label,
    content: r.content,
    language: r.language,
    aigcValue: r.aigc_value,
    band: r.band !== null && BANDS.has(r.band) ? (r.band as DeAiDetectionRecord["band"]) : null,
    engine: engineOf(r.engine),
    result: (r.result ?? {}) as Record<string, unknown>,
    createdAt: iso(r.created_at),
  };
}

interface RawRow {
  readonly id: number | string;
  readonly user_id: string;
  readonly source: string;
  readonly source_label: string;
  readonly content: string;
  readonly language: string | null;
  readonly aigc_value: number | null;
  readonly band: string | null;
  readonly engine?: string | null;
  readonly result: unknown;
  readonly created_at: Date | string;
}

/** 检测成功即入库一条。失败向上抛——存不进库的检测对「回看」承诺是假的。 */
export async function saveDeaiRecord(input: {
  userId: string;
  source: DeAiRecordSource;
  sourceLabel: string;
  content: string;
  language: string | null;
  aigcValue: number | null;
  band: string | null;
  engine?: DeAiRecordEngine;
  result: Record<string, unknown>;
}): Promise<string> {
  const r = await queryStrict<{ id: number | string }>(
    `INSERT INTO deai_detection (user_id, source, source_label, content, language, aigc_value, band, engine, result)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING id`,
    [
      input.userId,
      input.source === "chapter" ? "chapter" : "page",
      input.sourceLabel.slice(0, 200),
      input.content,
      input.language,
      input.aigcValue,
      input.band !== null && BANDS.has(input.band) ? input.band : null,
      engineOf(input.engine),
      JSON.stringify(input.result),
    ],
  );
  return String(r[0]!.id);
}

/** 我的记录列表（时间倒序）。limit 兜底防一次拉穿全表，默认 200。 */
export async function listDeaiRecords(
  userId: string,
  limit = 200,
  offset = 0,
): Promise<DeAiRecordListItem[]> {
  const rows = await queryStrict<
    Pick<RawRow, "id" | "source" | "source_label" | "content" | "aigc_value" | "band" | "engine" | "created_at">
  >(
    `SELECT id, source, source_label, content, aigc_value, band, engine, created_at
     FROM deai_detection WHERE user_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT $2 OFFSET $3`,
    [userId, Math.max(1, Math.min(limit, 500)), Math.max(0, offset)],
  );
  return rows.map((r) => ({
    id: String(r.id),
    source: r.source === "chapter" ? "chapter" : "page",
    sourceLabel: r.source_label,
    excerpt: r.content.replace(/\s+/gu, " ").slice(0, 80),
    charCount: r.content.length,
    aigcValue: r.aigc_value,
    band: r.band !== null && BANDS.has(r.band) ? (r.band as DeAiRecordListItem["band"]) : null,
    engine: engineOf(r.engine),
    createdAt: iso(r.created_at),
  }));
}

/** 单条详情。别人的 id 拿不到——user_id 必须同中，否则当不存在（404）。 */
export async function getDeaiRecord(userId: string, id: string): Promise<DeAiDetectionRecord | null> {
  if (!/^\d+$/.test(id)) return null;
  const rows = await queryStrict<RawRow>(
    `SELECT id, user_id, source, source_label, content, language, aigc_value, band, engine, result, created_at
     FROM deai_detection WHERE id = $1 AND user_id = $2`,
    [Number(id), userId],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

/** 单条删除。返回是否真的删了（别人的 id 同样当不存在）。 */
export async function deleteDeaiRecord(userId: string, id: string): Promise<boolean> {
  if (!/^\d+$/.test(id)) return false;
  const rows = await queryStrict<{ id: number | string }>(
    `DELETE FROM deai_detection WHERE id = $1 AND user_id = $2 RETURNING id`,
    [Number(id), userId],
  );
  return rows.length > 0;
}
