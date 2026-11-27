import type { ScanReportSummary } from "./api";

export function sameScanBoards(left: readonly string[], right: readonly string[]): boolean {
  const ids = new Set(left);
  return ids.size === new Set(right).size && right.every(id => ids.has(id));
}

/** 优先精确范围；综合报告作为明确标识的回退，绝不拿其他渠道报告补位。 */
export function matchScanReport(reports: readonly ScanReportSummary[], platform: string, mode: string, boards: readonly string[]) {
  if (!boards.length) return undefined;
  const candidates = reports.filter(report => report.platform === platform && report.mode === mode && report.status === "succeeded")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
  return candidates.find(report => sameScanBoards(report.boardIds, boards))
    ?? candidates.find(report => boards.every(id => report.boardIds.includes(id)));
}
