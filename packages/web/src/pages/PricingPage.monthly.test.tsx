// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { resolvePlans } from "../types/plans";
import { PricingPage } from "./PricingPage";

const fixture = vi.hoisted(() => ({ checkout: vi.fn(), plans: [] as readonly unknown[] }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: true, isMember: false, loading: false, sub2apiUrl: "https://relay.example", refresh: vi.fn() }) }));
vi.mock("../hooks/use-plans-catalog", () => ({ usePlansCatalog: () => ({ plans: fixture.plans }) }));
vi.mock("../lib/account", () => ({ openCheckout: fixture.checkout, openRelay: vi.fn(), startOAuthLogin: vi.fn(), consumeOAuthResult: () => null, oauthReasonText: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot>;
afterEach(async () => { if (root) await act(async () => root.unmount()); fixture.checkout.mockClear(); });

/** 按可见文本点套餐位 Tab（免费体验 / 包月 / 包季 / 包年）。 */
async function clickTab(label: string) {
  const tab = Array.from(host.querySelectorAll<HTMLButtonElement>("[role='tab']")).find((el) => el.textContent === label);
  expect(tab, `tab ${label} 应存在`).toBeTruthy();
  await act(async () => tab!.click());
}

it("lands on the monthly tab with one row of tiers; the Free anchor lives in its own tab", async () => {
  const configured = [
    { groupId: 12, planId: 102, name: "焚诀·启笔·月卡", price: 30 },
    { groupId: 22, planId: 106, name: "焚诀·成章·月卡", price: 69 },
    { groupId: 24, planId: 108, name: "焚诀·旗舰·月卡", price: 299 },
  ].map(p => ({ ...p, planCode: "month" as const, tagline: "30天有效", unit: "/月", featured: false, benefits: ["会员权益与模型额度"] }));
  fixture.plans = resolvePlans(configured);
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><PricingPage /></MemoryRouter>));

  // 默认落在包月 Tab：三张付费卡同屏，Free 卡不在墙里（独立 Tab）。
  expect(host.querySelectorAll(".pr-plan")).toHaveLength(3);
  expect(host.textContent).toContain("焚诀·旗舰·月卡");
  expect(host.querySelector('[aria-label="Free 免费套餐"]')).toBeNull();
  expect(host.textContent).toContain("免费体验");

  const buyButtons = Array.from(host.querySelectorAll<HTMLElement>(".pr-plan-btn")).filter((el) => el.tagName === "BUTTON");
  expect(buyButtons).toHaveLength(3);
  for (const button of buyButtons) await act(async () => button.click());
  expect(fixture.checkout.mock.calls.map(c => c[2])).toEqual([102, 106, 108]);

  // 切到免费体验 Tab：只剩 Free 卡（¥0 + 领取 Free Key），付费卡退场。
  await clickTab("免费体验");
  const free = host.querySelector('[aria-label="Free 免费套餐"]');
  expect(free?.textContent).toContain("不稳定的免费模型");
  expect(free?.textContent).toContain("¥0");
  expect(host.querySelectorAll(".pr-plan")).toHaveLength(1);

  // 没配季/年套餐位时，对应 Tab 不出现，页面也不出现「季卡/年卡」字样。
  expect(Array.from(host.querySelectorAll("[role='tab']")).map(el => el.textContent)).toEqual(["免费体验", "包月"]);
  expect(host.textContent).not.toMatch(/季卡|年卡/);
});

it("shows quarter and year tabs only when configured plans claim those slots", async () => {
  const configured = [
    { groupId: 12, planId: 102, name: "焚诀·启笔·月卡", price: 30, planCode: "month" as const },
    { groupId: 13, planId: 103, name: "焚诀·季卡", price: 75, planCode: "quarter" as const },
    { groupId: 14, planId: 104, name: "焚诀·年卡", price: 240, planCode: "year" as const },
  ].map(p => ({ ...p, tagline: "30天有效", unit: "/月", featured: false, benefits: ["会员权益与模型额度"] }));
  fixture.plans = resolvePlans(configured);
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}><PricingPage /></MemoryRouter>));
  expect(Array.from(host.querySelectorAll("[role='tab']")).map(el => el.textContent)).toEqual(["免费体验", "包月", "包季", "包年"]);

  await clickTab("包季");
  expect(host.querySelectorAll(".pr-plan")).toHaveLength(1);
  expect(host.textContent).toContain("焚诀·季卡");
  await clickTab("包年");
  expect(host.textContent).toContain("焚诀·年卡");
});

it("falls back to the Free anchor plus the same three monthly tiers without advertising old annual plans", () => {
  const plans = resolvePlans(undefined);
  expect(plans.map(p => p.planCode)).toEqual(["free", "month", "month", "month"]);
  expect(plans.map(p => p.price)).toEqual([0, 30, 69, 299]);
});
