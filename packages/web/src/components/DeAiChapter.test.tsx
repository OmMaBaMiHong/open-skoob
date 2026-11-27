// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { DeAiPanel } from "./DeAiPanel";
import { DeAiReport } from "./DeAiReport";
import { buildDeaiReportHtml } from "../lib/deai-report";
import { isTianResult, type DeAiRecordDetail } from "../lib/api";
const calls = vi.hoisted(() => ({ verdict: vi.fn().mockResolvedValue(null) }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), deAiVerdict: calls.verdict }));
vi.mock("../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => ({ userId: "free-user", token: "test" }) }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: true, isMember: false, entitlements: [], loading: false, featureAccess: { "deai.check": true, "deai.rewrite.tool": true } }) }));

it("uses the existing detection action without an extra switch", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); const root = createRoot(host);
  try {
    await act(async () => root.render(<MemoryRouter><DeAiPanel content="本章正文" /></MemoryRouter>));
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    await act(async () => host.querySelector("button")!.click());
    expect(calls.verdict).toHaveBeenCalledTimes(1);
    expect(calls.verdict.mock.lastCall?.[0]).toBe("本章正文");
    expect(calls.verdict.mock.lastCall?.[1].layers).toBeUndefined();
  } finally { await act(async () => root.unmount()); }
});

it("shows the same chapter finding and advice in the existing report and its download", () => {
  const record = { content: "正文", createdAt: "2026-09-22", result: {
    reportVersion: "full-text-v3",
    verdict: { aigcValue: null, band: null, signals: [], warnings: [] },
    detection: { issues: [], vocabularyIssues: [], summary: { totalIssues: 0, highSeverity: 0, mediumSeverity: 0, lowSeverity: 0 }, score: 100 },
    judge: null,
    styleCheck: { status: "complete", model: "jev-1.13.0", version: "zh-fiction-style-v2",
      findings: [{ dimension: "generic_moral", name: "空泛升华", description: "本章可能存在空泛升华", suggestion: "写出具体后果。" }] },
  } } as unknown as DeAiRecordDetail;
  const result = isTianResult(record.result) ? record.result : null;
  if (!result) throw new Error("天工记录的 result 应当能收窄为 DeAiVerdictResponse");
  for (const rendered of [renderToStaticMarkup(<DeAiReport result={result} />), buildDeaiReportHtml(record, result)]) {
    expect(rendered).toContain("本章可能存在空泛升华");
    expect(rendered).toContain("写出具体后果。");
    // 整章结论自成一节，不混进逐句命中统计，也不能让报告显示"未发现问题"。
    expect(rendered).toContain("整章文风提示 1");
    expect(rendered).not.toContain("检测发现");
    expect(rendered).not.toContain("未发现问题");
    expect(rendered).not.toContain("增强文风诊断");
  }
});
