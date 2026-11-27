import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMembership } from "./use-membership";
import { useFeatureAllowed } from "./use-features";

const mock = vi.hoisted(() => ({
  auth: { userId: "member", token: "test" } as { userId: string; token: string } | null,
  status: vi.fn(), membership: vi.fn(), features: vi.fn(),
}));
vi.mock("../lib/auth-storage", () => ({ AUTH_CHANGED_EVENT: "skoob:auth-changed", readAuth: () => mock.auth, clearAuth: vi.fn() }));
vi.mock("../lib/account", () => ({ fetchAccountStatus: () => mock.status(), fetchMembership: () => mock.membership() }));
vi.mock("../lib/api", () => ({ setLoginRequiredHandler: vi.fn(), fetchJson: () => mock.features() }));

const access = (allowed: boolean, stale = false) => ({ loggedIn: true, isMember: allowed, plan: allowed ? "month" : null, expiresAt: null, entitlements: [], stale, featureAccess: { "deai.check": allowed } });
const status = (allowed: boolean, stale = false) => ({ loggedIn: true, user: {}, sub2apiUrl: "https://relay.example", membership: access(allowed, stale) });
let root: Root;
let host: HTMLDivElement;
let refresh: () => Promise<unknown>;
function Probe() {
  const member = useMembership();
  refresh = member.refresh;
  const allowed = useFeatureAllowed("deai.check");
  return <output>{JSON.stringify({ member: member.isMember, allowed, loading: member.loading })}</output>;
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mock.auth = { userId: "member", token: "test" };
  mock.status.mockReset().mockResolvedValue(status(true));
  mock.membership.mockReset().mockResolvedValue(access(true));
  mock.features.mockReset().mockResolvedValue({ features: [{ key: "deai.check", allowed: false }] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); root.render(<Probe />); });
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });
const value = () => JSON.parse(host.textContent || "{}");
it("uses the same confirmed membership result as the account menu without another flags request", () => {
  expect(value()).toMatchObject({ member: true, allowed: true, loading: false });
  expect(mock.features).not.toHaveBeenCalled();
});
it("updates page permissions when membership is refreshed", async () => {
  mock.membership.mockResolvedValue(access(false));
  await act(async () => { await refresh(); });
  expect(value()).toMatchObject({ member: false, allowed: false });
  mock.membership.mockResolvedValue(access(true));
  await act(async () => { await refresh(); });
  expect(value()).toMatchObject({ member: true, allowed: true });
});
it("does not turn a temporarily unavailable membership check into an upgrade wall", async () => {
  mock.status.mockResolvedValue(status(false, true));
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  expect(value().allowed).toBe(true);
});
it("does not reuse a member's flags after switching to a confirmed non-member", async () => {
  mock.auth = { userId: "other", token: "other-test" }; mock.status.mockResolvedValue(status(false));
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  expect(value()).toMatchObject({ member: false, allowed: false });
});
it("preserves confirmed account display while a forced refresh fails", async () => {
  mock.membership.mockRejectedValue(new Error("temporary upstream failure"));
  await act(async () => { await refresh(); });
  expect(value()).toMatchObject({ member: true, allowed: true, loading: false });
});

it("clears confirmed membership when logging out", async () => {
  mock.auth = null; mock.status.mockResolvedValue({ loggedIn: false, user: null, membership: null });
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  expect(value().member).toBe(false);
});
it("does not replace the confirmed account with a spinner while its token rotates", async () => {
  let resolve!: (value: unknown) => void;
  mock.status.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  mock.auth = { userId: "member", token: "rotated" };
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  expect(value()).toMatchObject({ member: true, loading: false });
  await act(async () => { resolve(status(true)); });
});
it("ignores a previous account's late response", async () => {
  let resolveOld!: (value: unknown) => void;
  mock.status.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  mock.auth = { userId: "other", token: "other-test" }; mock.status.mockResolvedValue(status(false));
  await act(async () => { window.dispatchEvent(new Event("skoob:auth-changed")); });
  await act(async () => { resolveOld(status(true)); });
  expect(value()).toMatchObject({ member: false, allowed: false });
});

it("shares one background session check and preserves the confirmed page on failure", async () => {
  // 重挂载让后台检查使用虚拟时钟；两个hook订阅仍只有一个检查。
  await act(async () => root.unmount()); root = createRoot(host); vi.useFakeTimers();
  await act(async () => root.render(<><Probe /><Probe /></>));
  mock.status.mockClear().mockRejectedValue(new Error("network unavailable"));
  await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
  expect(mock.status).toHaveBeenCalledTimes(1);
  expect(JSON.parse(host.querySelector("output")!.textContent!)).toMatchObject({ member: true, loading: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
  expect(mock.status).toHaveBeenCalledTimes(2);
  mock.auth = null;
  await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000); });
  expect(mock.status).toHaveBeenCalledTimes(2);
});
