import { describe, it, expect } from "vitest";
import { matchScanReport, sameScanBoards } from "./scan-report-match";
import type { ScanReportSummary } from "./api";
const report = (id: number, boardIds: string[], extra = {}): ScanReportSummary => ({ id, boardIds, platform: "fanqie", mode: "long", sampleCount: 30, status: "succeeded", createdAt: `2026-09-${id.toString().padStart(2, "0")}T10:00:00Z`, ...extra });
describe("channel report ownership and scope selection", () => {
  it("prefers exact scope even when a newer channel-wide report exists", () => {
    expect(matchScanReport([report(19, ["hot", "black"]), report(18, ["hot"]), report(17, ["hot"])], "fanqie", "long", ["hot"])?.id).toBe(18);
  });
  it("accepts a covering report, never partial coverage or another channel/mode/failure", () => {
    const reports = [report(19, ["hot", "black"], { platform: "qidian" }), report(18, ["hot", "black"], { status: "failed" }), report(17, ["hot", "black"], { mode: "short" }), report(16, ["hot"]), report(15, ["hot", "black", "other"])];
    expect(matchScanReport(reports, "fanqie", "long", ["hot", "black"])?.id).toBe(15);
    expect(matchScanReport(reports, "fanqie", "long", ["missing"])).toBeUndefined();
    expect(matchScanReport(reports, "fanqie", "long", [])).toBeUndefined();
  });
  it("ignores selection order and distinguishes a single board from a channel report", () => {
    expect(sameScanBoards(["hot", "black"], ["black", "hot"])).toBe(true);
    expect(sameScanBoards(["hot", "black"], ["hot"])).toBe(false);
  });
});
