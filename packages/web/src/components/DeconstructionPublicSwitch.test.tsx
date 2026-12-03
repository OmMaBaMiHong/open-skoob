// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../lib/api", () => ({ fetchJson: calls.fetch }));
import { DeconstructionContributionActions, DeconstructionPublicSwitch } from "./DeconstructionPublicSwitch";
it("explains default public upload, preserves privacy on cancellation, and sends the confirmed public flag", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  calls.fetch.mockResolvedValue({ title: "测试书", visibility: "public" });
  try {
    await act(async () => root.render(<DeconstructionContributionActions slug="test-book" />));
    expect(host.textContent).toContain("默认上传并公开");
    const upload = [...host.querySelectorAll("button")].find(b => b.textContent === "上传并公开")!;
    await act(async () => upload.click());
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("不能再设为私密"));
    expect(calls.fetch).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    await act(async () => upload.click());
    expect(calls.fetch).toHaveBeenCalledExactlyOnceWith("/deconstructions/test-book/cloud-upload", { method: "POST", body: JSON.stringify({ public: true }) });
    expect(host.textContent).toContain("已进入官方公共模板库");
  } finally {
    await act(async () => root.unmount()); host.remove(); confirm.mockRestore();
  }
});

it("shows pending reward after publication and retries the existing claim to an actual paid receipt", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  calls.fetch.mockReset().mockResolvedValueOnce({ public: true, canManage: true, canPublish: true, bounty: { amountYuan: 5, status: "pending" } })
    .mockResolvedValueOnce({ bounty: { amountYuan: 5, status: "paid" } });
  try {
    await act(async () => root.render(<DeconstructionPublicSwitch slug="reward-book" />));
    expect(host.textContent).toContain("首完奖励待到账");
    const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "重试到账")!;
    await act(async () => retry.click());
    expect(calls.fetch).toHaveBeenLastCalledWith("/deconstructions/reward-book/reward", { method: "POST", body: "{}" });
    expect(host.textContent).toContain("已充入中转站余额");
    expect(host.textContent).not.toContain("重试到账");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
