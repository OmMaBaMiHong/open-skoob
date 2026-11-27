/**
 * 天魔转化漏斗 —— 行为事件入库与汇总统计（迁移 053）。
 *
 * 用户裁决 2026-09-09：采集到的数据被谁看了、被谁用了、谁搜了什么，都要能统计。
 * 单表写入/单表统计（全库禁 JOIN）；跨表数字在汇总函数里各自查完在内存拼装。
 * 写入降级：埋点失败不影响任何主流程（query，非 queryStrict）。
 */
import { query } from "./pool.js";

export interface FunnelEventInput {
  readonly eventType: "item_view" | "item_click" | "item_use" | "search" | "rewrite"
    // 扫榜漏斗（2026-09-10 计划 G4）：生成报告 / 回看报告 / 选题候选点击开写。
    | "scan_generate" | "scan_view" | "scan_topic_click";
  readonly subjectType: string;
  readonly subjectId: string;
  readonly subjectTitle: string;
  readonly query: string;
  readonly visitorId: string | null;
  readonly userId: string | null;
}

const CUT = (value: string | null | undefined, max: number): string =>
  (value ?? "").replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, max);

export async function recordFunnelEvents(
  events: ReadonlyArray<FunnelEventInput>,
): Promise<number> {
  let recorded = 0;
  for (const event of events) {
    const rows = await query<{ id: string }>(
      `INSERT INTO tianmo_funnel_event
         (event_type, subject_type, subject_id, subject_title, query, visitor_id, user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       RETURNING id`,
      [
        event.eventType, CUT(event.subjectType, 40), CUT(event.subjectId, 300),
        CUT(event.subjectTitle, 300), CUT(event.query, 200),
        event.visitorId, event.userId,
      ],
    );
    if (rows.length > 0) recorded += 1;
  }
  return recorded;
}

export interface FunnelSummary {
  readonly days: number;
  readonly byType: ReadonlyArray<{ readonly eventType: string; readonly count: number }>;
  /** 被查看/使用最多的热点条目。 */
  readonly topItems: ReadonlyArray<{
    readonly title: string; readonly views: number; readonly clicks: number;
  }>;
  readonly topSearches: ReadonlyArray<{ readonly query: string; readonly count: number }>;
}

/** 漏斗汇总（后台统计用）。两张表各查各的，内存拼装。 */
export async function funnelSummary(days: number): Promise<FunnelSummary> {
  const window = `now() - make_interval(days => $1)`;
  const byType = await query<{ event_type: string; count: string }>(
    `SELECT event_type, count(*) AS count FROM tianmo_funnel_event
      WHERE created_at >= ${window} GROUP BY event_type ORDER BY count DESC`,
    [days],
  );
  const topItems = await query<{ subject_title: string; event_type: string; count: string }>(
    `SELECT subject_title, event_type, count(*) AS count FROM tianmo_funnel_event
      WHERE created_at >= ${window} AND event_type IN ('item_view','item_click')
        AND subject_title <> ''
      GROUP BY subject_title, event_type`,
    [days],
  );
  const topSearches = await query<{ query: string; count: string }>(
    `SELECT query, count(*) AS count FROM tianmo_funnel_event
      WHERE created_at >= ${window} AND event_type = 'search' AND query <> ''
      GROUP BY query ORDER BY count DESC LIMIT 20`,
    [days],
  );

  const itemMap = new Map<string, { title: string; views: number; clicks: number }>();
  for (const row of topItems) {
    const entry = itemMap.get(row.subject_title) ?? { title: row.subject_title, views: 0, clicks: 0 };
    if (row.event_type === "item_view") entry.views += Number(row.count);
    else entry.clicks += Number(row.count);
    itemMap.set(row.subject_title, entry);
  }

  return {
    days,
    byType: byType.map((row) => ({ eventType: row.event_type, count: Number(row.count) })),
    topItems: [...itemMap.values()].sort((a, b) => b.clicks - a.clicks || b.views - a.views).slice(0, 20),
    topSearches: topSearches.map((row) => ({ query: row.query, count: Number(row.count) })),
  };
}
