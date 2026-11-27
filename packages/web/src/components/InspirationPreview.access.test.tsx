import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ auth: true, member: vi.fn(), assess: vi.fn(), generate: vi.fn(), login: vi.fn() }));
vi.mock("../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => calls.auth ? { userId: "free-user" } : null }));
vi.mock("../lib/account", () => ({ fetchMembership: calls.member, startOAuthLogin: calls.login }));
vi.mock("../lib/api", async original => ({ ...await original<object>(), fetchInspirationAssessment: calls.assess, generateInspirationPlan: calls.generate, reportFunnelEvents: vi.fn() }));
import { InspirationPreview } from "./InspirationPreview";
beforeEach(() => {
  vi.clearAllMocks(); calls.auth = true;
  calls.member.mockResolvedValue({ isMember: false, entitlements: [], featureAccess: { "hotnews.adapt": true } });
  calls.assess.mockResolvedValue({ status: "assessed", source: null, directions: [{ id: "d1", category: "都市", platform: "fanqie", mode: "long", reason: "测试方向",
    score: { score: 80, contributions: { D: 24, M: 16, X: 16, H: 12, O: 8, E: 4 }, missing: [], reasons: [] } }] });
  calls.generate.mockResolvedValue({ status: "ready", bookTitle: "测试书名", genre: ["都市"], coreConflict: "测试冲突", protagonist: "测试主角", premise: "测试前提", entityRisks: [], sourceTitle: "原始素材" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
async function mount() {
  const host = document.createElement("div"), root = createRoot(host);
  await act(async () => root.render(<InspirationPreview hotTopic={{ title: "原始素材" }} onClose={() => {}} onUsePlan={() => {}} />));
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
    expect(button).toBeTruthy(); await act(async () => button!.click());
  };
  return { host, click, close: () => act(async () => root.unmount()) };
}
it("lets a nonmember assess and generate only after explicit clicks", async () => {
  const view = await mount();
  try {
    expect(view.host.textContent).toContain("按你选定的模型和 Key 消耗 Token");
    expect(calls.assess).not.toHaveBeenCalled(); expect(calls.generate).not.toHaveBeenCalled();
    await view.click("开始评估");
    expect(calls.assess).toHaveBeenCalledTimes(1); expect(calls.generate).not.toHaveBeenCalled();
    await view.click("生成这个方向的方案");
    expect(calls.generate).toHaveBeenCalledTimes(1);
    expect(calls.generate).toHaveBeenCalledWith({ title: "原始素材", directionId: "d1" });
    expect(view.host.textContent).toContain("测试书名");
    expect(calls.login).not.toHaveBeenCalled();
  } finally { await view.close(); }
});
it("asks anonymous users to log in without offering a default membership paywall", async () => {
  calls.auth = false; const view = await mount();
  try {
    expect(view.host.textContent).toContain("登录后生成改写方案");
    expect(view.host.querySelector('a[href="/pricing"]')).toBeNull();
    await view.click("登录后使用");
    expect(calls.login).toHaveBeenCalledTimes(1); expect(calls.assess).not.toHaveBeenCalled(); expect(calls.generate).not.toHaveBeenCalled();
  } finally { await view.close(); }
});
