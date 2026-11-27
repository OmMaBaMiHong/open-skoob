import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppLayout } from "./AppLayout";

vi.mock("../lib/ui-shell", async original => ({ ...await original<object>(), resolveUiShell: () => "desktop" }));
vi.mock("../lib/api", () => ({ fetchBooks: vi.fn().mockResolvedValue([]), fetchJson: vi.fn().mockResolvedValue({ campaigns: [] }) }));
vi.mock("../lib/account", () => ({ logout: vi.fn(), startOAuthLogin: vi.fn() }));
vi.mock("../hooks/use-desktop-updater", () => ({ useDesktopUpdater: () => {} }));
vi.mock("../hooks/use-theme", () => ({ useTheme: () => ({ theme: "light", toggleTheme: vi.fn() }) }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loading: false, loggedIn: true, isMember: true, user: null }) }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (key: string) => key, locale: "zh", setLocale: vi.fn() }) }));
vi.mock("./ClientLoginGate", () => ({ ClientLoginGate: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("./AnnouncementBar", () => ({ AnnouncementBar: () => null }));
vi.mock("./NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("./agent/RecentAgentSessions", () => ({ RecentAgentSessions: () => null, RecentAgentSessionsTrigger: () => null }));
vi.mock("./ui/SegmentThumb", () => ({ SegmentThumb: () => null }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  localStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const render = (path = "/create") => act(async () => root.render(
  <MemoryRouter initialEntries={[path]}><Routes><Route element={<AppLayout />}>
    <Route path="*" element={<p>页面内容</p>} />
  </Route></Routes></MemoryRouter>,
));

// 2026-11-21 裁决：客户端与网页端统一顶栏，侧栏退役。
it.each(["/create", "/conversation", "/workbench/story"])("renders the web top bar without a client sidebar on %s", async path => {
  await render(path);
  expect(host.querySelector(".client-side")).toBeNull();
  expect(host.querySelector(".app-layout--desk-workbench")).toBeNull();
  expect(host.querySelector(".app-layout--desk-theater")).toBeNull();
  if (path === "/conversation") {
    expect(host.querySelector(".app-conversation-back")).not.toBeNull();
    expect(host.querySelector(".app-header")).toBeNull();
  } else {
    expect(host.querySelector(".app-header")).not.toBeNull();
    expect(host.querySelector(".app-nav")).not.toBeNull();
  }
  if (path === "/create") {
    expect(host.querySelector('[data-ui-shell="web"]')).not.toBeNull();
    expect(host.querySelector(".app-header--web")).not.toBeNull();
  }
});

it("keeps the account menu in the top bar on desktop", async () => {
  await render();
  const trigger = host.querySelector<HTMLButtonElement>('.app-header .app-account-trigger')!;
  expect(trigger).not.toBeNull();
  await act(async () => trigger.click());
  expect(host.querySelector(".app-header .app-menu")).not.toBeNull();
});
