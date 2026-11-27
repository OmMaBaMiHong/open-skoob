// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { DeAiPage } from "./DeAiPage";
const calls = vi.hoisted(() => ({ detect: vi.fn(), rewrite: vi.fn(), records: vi.fn(), record: vi.fn(), loggedIn: true, loading: false, authPresent: undefined as boolean | undefined, allowed: true, login: vi.fn() }));
vi.mock("../components/FeatureGate", () => ({ FeatureGatePage: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loading: calls.loading, loggedIn: calls.loggedIn }) }));
vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: () => calls.allowed }));
vi.mock("../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => (calls.authPresent ?? calls.loggedIn) ? ({ userId: "free-user", token: "test" }) : null }));
vi.mock("../lib/account", async original => ({ ...await original<object>(), startOAuthLogin: calls.login }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), deAiVerdict: calls.detect, deAiRewrite: calls.rewrite, listDeAiRecords: calls.records, getDeAiRecord: calls.record }));
vi.mock("../components/DeAiReport", () => ({ fmtAiPct: () => "70%", DeAiReport: () => <p>报告分析</p> }));
beforeEach(() => {
  sessionStorage.clear(); vi.clearAllMocks(); calls.loggedIn = true; calls.allowed = true; calls.loading = false; calls.authPresent = undefined;
  calls.records.mockResolvedValue([]);
  calls.login.mockImplementation(() => window.dispatchEvent(new Event("skoob:oauth-start", { cancelable: true })));
});

it("keeps input on the current page if saving the OAuth draft fails", async () => {
  calls.loggedIn = false;
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<DeAiPage />));
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("示例 · AI 味重"))!.click());
    const text = host.querySelector<HTMLTextAreaElement>("textarea")!.value;
    const storage = vi.spyOn(Object.getPrototypeOf(sessionStorage), "setItem").mockImplementation(() => { throw new DOMException("Quota exceeded"); });
    try {
      await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "登录后检测")!.click());
      expect(calls.login.mock.results[0].value).toBe(false);
      expect(host.textContent).toContain("尚未跳转登录");
      expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(text);
      expect(calls.detect).not.toHaveBeenCalled();
    } finally { storage.mockRestore(); }
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("allows anonymous editing, defers private records and restores text and engine after OAuth without charging", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.loggedIn = false; calls.allowed = false;
  const host = document.createElement("div"); document.body.append(host); let root = createRoot(host);
  const click = async (label: string) => { const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(label)); expect(button).toBeDefined(); await act(async () => button!.click()); };
  try {
    await act(async () => root.render(<DeAiPage />));
    expect(host.querySelector("textarea")).not.toBeNull();
    expect(calls.records).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("开通会员");
    await click("示例 · AI 味重");
    const text = host.querySelector<HTMLTextAreaElement>("textarea")!.value;
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="切换检测引擎"]')!.click());
    await click("朱雀 · 腾讯"); await click("登录后检测");
    expect(calls.login).toHaveBeenCalledOnce(); expect(calls.detect).not.toHaveBeenCalled(); expect(calls.rewrite).not.toHaveBeenCalled();
    await act(async () => root.unmount()); root = createRoot(host);
    calls.authPresent = true; calls.loading = true;
    await act(async () => root.render(<DeAiPage />));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(text);
    expect(calls.records).not.toHaveBeenCalled();
    calls.loggedIn = true; calls.loading = false; calls.allowed = true;
    await act(async () => root.render(<DeAiPage />));
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe(text);
    expect(host.textContent).toContain("开始检测 · 朱雀");
    expect(calls.records).toHaveBeenCalledOnce(); expect(calls.detect).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("runs detection, rewrites the original and replays history with the existing actions", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const result = { verdict: { band: "ai", aigcValue: .7, bandLabel: "AI 特征" }, detection: { score: 30, passed: false, issues: [] } };
  calls.detect.mockResolvedValue(result);
  calls.rewrite.mockResolvedValue({ rewritten: "改写后的原稿", improvement: 20, newScore: 50 });
  calls.records.mockResolvedValue([]);
  calls.record.mockResolvedValue({ id: "saved", content: "历史原稿", createdAt: "2026-10-01", result });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const click = async (text: string) => { const button = [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text)); expect(button).toBeDefined(); await act(async () => button!.click()); };
  try {
    await act(async () => root.render(<DeAiPage />));
    expect(host.querySelector(".deai-donut")).toBeNull();
    await click("示例 · AI 味重");
    const original = host.querySelector<HTMLTextAreaElement>("textarea")!.value;
    calls.records.mockResolvedValue([{ id: "saved", engine: "tian", createdAt: "2026-10-01", excerpt: "历史原稿", band: "ai", aigcValue: .7 }]);
    await click("开始检测");
    expect(calls.detect).toHaveBeenCalledWith(original, { source: "page" });
    expect(host.textContent).toContain("报告分析");
    await click("一键改写");
    expect(calls.rewrite).toHaveBeenCalledWith(original);
    await click("替换原稿");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("改写后的原稿");
    expect(host.textContent).toContain("已修改，报告为修改前结果");
    await click("留档 1"); await click("历史原稿");
    expect(calls.record).toHaveBeenCalledWith("saved");
    expect(host.textContent).toContain("留档回放");
    await click("返回本次");
    expect(host.querySelector<HTMLTextAreaElement>("textarea")!.value).toBe("改写后的原稿");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
