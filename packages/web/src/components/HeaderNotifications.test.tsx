import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { AnnouncementBar } from "./AnnouncementBar";
import { NotificationBell } from "./NotificationBell";
import type { NotificationItem } from "../lib/api";
import { clearAuth, writeAuth } from "../lib/auth-storage";

const mocks = vi.hoisted(() => ({
  announcements: vi.fn(), notifications: vi.fn(), unread: vi.fn(), markRead: vi.fn(),
}));
vi.mock("../lib/api", () => ({ fetchJson: () => Promise.reject(new Error("offline")),
  fetchAnnouncements: mocks.announcements,
  fetchNotifications: mocks.notifications,
  fetchUnreadCount: mocks.unread,
  markNotificationsRead: mocks.markRead,
}));
vi.mock("../hooks/use-membership", async () => {
  const { useSyncExternalStore } = await import("react");
  const { AUTH_CHANGED_EVENT, readAuth } = await import("../lib/auth-storage");
  return { useMembership: () => {
    const userId = useSyncExternalStore(
      (notify) => { window.addEventListener(AUTH_CHANGED_EVENT, notify); return () => window.removeEventListener(AUTH_CHANGED_EVENT, notify); },
      () => readAuth()?.userId ?? null,
    );
    return { loggedIn: Boolean(userId), loading: false, stale: false, isMember: true, plan: "测试会员" };
  } };
});

const item = (id: string, type = "system", read = false): NotificationItem => ({
  id, type, title: id, body: "", ref: {}, read, createdAt: new Date().toISOString(),
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  writeAuth({ userId: "A", token: "test-A" });
  mocks.announcements.mockReset();
  mocks.notifications.mockReset();
  mocks.unread.mockReset().mockResolvedValue(0);
  mocks.markRead.mockReset().mockResolvedValue(0);
  localStorage.removeItem("skoob.announcement.dismissed");
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearAuth();
  host.remove();
});

it("shows the next broadcast after dismissing the first, including after remount", async () => {
  mocks.announcements.mockResolvedValue({ notifications: [item("first", "announcement"), item("second", "announcement")] });
  await act(async () => root.render(<MemoryRouter><AnnouncementBar /></MemoryRouter>));
  expect(host.textContent).toContain("first");
  await act(async () => host.querySelector<HTMLButtonElement>(".announce-bar-close")!.click());
  expect(host.textContent).toContain("second");
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><AnnouncementBar /></MemoryRouter>));
  expect(host.textContent).toContain("second");
  expect(mocks.announcements).toHaveBeenCalledTimes(2);
  expect(mocks.notifications).not.toHaveBeenCalled();
});

it("marks only displayed unread personal notifications", async () => {
  mocks.unread.mockResolvedValue(3);
  mocks.notifications.mockResolvedValue({ notifications: [item("new"), item("old", "system", true), item("broadcast", "announcement")], unread: 3 });
  mocks.markRead.mockResolvedValue(2);
  await act(async () => root.render(<NotificationBell />));
  await act(async () => host.querySelector<HTMLButtonElement>(".app-bell-trigger")!.click());
  expect(mocks.markRead).toHaveBeenCalledExactlyOnceWith(["new"]);
  expect(host.querySelector(".app-bell-badge")?.textContent).toBe("2");
});

it("clears the prior account's panel and ignores its late response", async () => {
  let finishOld!: (value: { notifications: NotificationItem[]; unread: number }) => void;
  const oldRequest = new Promise<{ notifications: NotificationItem[]; unread: number }>((resolve) => { finishOld = resolve; });
  mocks.notifications
    .mockResolvedValueOnce({ notifications: [item("A-visible", "system", true)], unread: 0 })
    .mockImplementationOnce(() => oldRequest)
    .mockResolvedValueOnce({ notifications: [item("B-visible", "system", true)], unread: 0 });
  await act(async () => root.render(<NotificationBell />));
  await act(async () => host.querySelector<HTMLButtonElement>(".app-bell-trigger")!.click());
  expect(host.textContent).toContain("A-visible");
  await act(async () => host.querySelector<HTMLButtonElement>(".app-bell-trigger")!.click());
  await act(async () => host.querySelector<HTMLButtonElement>(".app-bell-trigger")!.click());
  await act(async () => writeAuth({ userId: "B", token: "test-B" }));
  expect(host.textContent).not.toContain("A-visible");
  await act(async () => host.querySelector<HTMLButtonElement>(".app-bell-trigger")!.click());
  expect(host.textContent).toContain("B-visible");
  await act(async () => finishOld({ notifications: [item("A-late")], unread: 1 }));
  expect(host.textContent).not.toContain("A-late");
  expect(mocks.markRead).not.toHaveBeenCalled();
});
