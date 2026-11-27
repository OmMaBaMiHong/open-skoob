// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { SettingsPage } from "./SettingsPage";
import { fetchAccountStatus } from "../lib/account";
import { I18nProvider } from "../i18n";
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: true, isMember: true, sub2apiUrl: "https://relay.example" }) }));
vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: () => true }));
vi.mock("../hooks/use-plans-catalog", () => ({ usePlansCatalog: () => ({ plans: [] }) }));
vi.mock("../lib/account", () => ({ fetchAccountStatus: vi.fn(() => new Promise(() => undefined)), logout: vi.fn(), openRelay: vi.fn(), startOAuthLogin: vi.fn(), consumeOAuthResult: vi.fn(), oauthReasonText: vi.fn() }));
vi.mock("../lib/api", async importOriginal => ({ ...await importOriginal<object>(), fetchServices: vi.fn(async () => []), fetchServicesConfig: vi.fn(async () => ({ services: [] })), fetchProjectLlm: vi.fn(async () => ({})) }));

it("shows local model configuration without waiting for another external account query", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<I18nProvider><MemoryRouter><SettingsPage tab="models" /></MemoryRouter></I18nProvider>));
    expect(host.textContent).toContain("0 个已连接");
    expect(host.textContent).not.toContain("读取配置中");
    expect(fetchAccountStatus).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
