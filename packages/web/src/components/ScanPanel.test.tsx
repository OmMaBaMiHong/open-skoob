// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { UiShellContext } from "../lib/ui-shell";
import { ScanPanel } from "./ScanPanel";
const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn() }));
vi.mock("react-router-dom", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => ({ userId: "alice" }) }));
vi.mock("../lib/tianmo-view", () => ({ useTianmoScope: () => "alice", readTianmoView: () => ({}), saveTianmoView: vi.fn() }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchHotboards: async () => ({ boards: [] }),
  fetchScanPlatforms: async () => [{ id: "fanqie", name: "番茄", mode: "long", boards: [{ id: "fiction", name: "热门", sampleCount: 10 }] }],
  listScanReports: api.list, fetchScanReport: api.detail, reportFunnelEvents: vi.fn().mockResolvedValue({}),
}));
vi.mock("./ScanRankings", () => ({ ScanRankings: ({ actions }: { actions?: React.ReactNode }) => <div>{actions}</div> }));
vi.mock("./ScanReportContent", () => ({ ScanReportContent: () => <p>已读取报告</p>, formatScanTime: () => "现在", scanTopicSeed: () => "" }));
it.each(["web", "desktop"] as const)("%s does not read private history or full reports until the reader is opened", async shell => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const report = { id: 1, platform: "fanqie", mode: "long", boardIds: ["fiction"], status: "succeeded", overview: "摘要", createdAt: "2026-10-01" };
  api.list.mockReset(); api.detail.mockReset();
  api.list.mockResolvedValue([report]); api.detail.mockResolvedValue(report);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  try {
    await act(async () => root.render(<UiShellContext.Provider value={shell}><ScanPanel /></UiShellContext.Provider>));
    expect(api.list).not.toHaveBeenCalled(); expect(api.detail).not.toHaveBeenCalled();
    const open = [...host.querySelectorAll("button")].find(button => button.textContent === "查看报告")!;
    await act(async () => open.click());
    expect(api.list).toHaveBeenCalledOnce(); expect(api.detail).toHaveBeenCalledExactlyOnceWith(1);
    expect(host.querySelector("dialog")?.textContent).toContain("已读取报告");
    const close = host.querySelector<HTMLButtonElement>("[aria-label='关闭扫榜报告']")!;
    close.focus();
    await act(async () => close.click());
    expect(host.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(open);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
