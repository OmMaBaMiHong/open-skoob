import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AUTH_CHANGED_EVENT, authHeaders, clearAuth, getVisitorId, readAuth, writeAuth } from "./auth-storage";
import { fetchJson, setLoginRequiredHandler } from "./api";
import { fetchAccountStatus, logout } from "./account";

const auth = { token: "tok-1", userId: "111" };
beforeEach(() => { clearAuth(); writeAuth(auth); });
afterEach(() => { vi.unstubAllGlobals(); setLoginRequiredHandler(null); clearAuth(); });

it("stores only token and userId, purging legacy renewal fields", () => {
  localStorage.setItem("skoob.auth.refresh", "legacy-refresh");
  localStorage.setItem("skoob.auth.expiresAt", "123");
  writeAuth({ token: "tok-2", userId: "222" });
  expect(readAuth()).toEqual({ token: "tok-2", userId: "222" });
  expect(localStorage.getItem("skoob.auth.refresh")).toBeNull();
  expect(localStorage.getItem("skoob.auth.expiresAt")).toBeNull();
  expect(localStorage.getItem("skoob.auth.token")).toBe("tok-2");
  expect(localStorage.getItem("skoob.auth.userId")).toBe("222");
});

it("treats a missing token or userId as logged out", () => {
  localStorage.removeItem("skoob.auth.token");
  expect(readAuth()).toBeNull();
});

it("attaches bearer headers when logged in and nothing when anonymous", () => {
  expect(authHeaders()).toEqual({ Authorization: "Bearer tok-1", "X-Skoob-User": "111" });
  clearAuth();
  expect(authHeaders()).toEqual({});
});

it("clearAuth removes credentials and dispatches the auth-changed event", () => {
  const events: Event[] = [];
  window.addEventListener(AUTH_CHANGED_EVENT, (e) => events.push(e));
  clearAuth();
  expect(readAuth()).toBeNull();
  expect(events.length).toBe(1);
});

it("keeps credentials on a transient upstream failure and reports the error", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("upstream unavailable", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expect(fetchJson("/protected")).rejects.toThrow();
  expect(readAuth()).toEqual(auth);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("sends the current bearer for logout before clearing local credentials", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  await logout();
  expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer tok-1" });
  expect(readAuth()).toBeNull();
});

it("clears local credentials but reports an upstream logout failure", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 503 })));
  await expect(logout()).rejects.toThrow();
  expect(readAuth()).toBeNull();
});

it("signals the login wall on a confirmed session expiry without renewing", async () => {
  const onLoginRequired = vi.fn();
  setLoginRequiredHandler(onLoginRequired);
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: "LOGIN_REQUIRED", message: "登录凭据已失效，请重新登录。" } }), { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(fetchJson("/protected")).rejects.toThrow("登录凭据已失效，请重新登录。");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(onLoginRequired).toHaveBeenCalledTimes(1);
  expect(readAuth()).toEqual(auth); // 清登录态是 use-membership 回调的职责，这里只负责信号
});

it("does not signal the login wall for anonymous 401s", async () => {
  const onLoginRequired = vi.fn();
  setLoginRequiredHandler(onLoginRequired);
  clearAuth();
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: "LOGIN_REQUIRED" } }), { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await expect(fetchJson("/protected")).rejects.toThrow();
  expect(onLoginRequired).not.toHaveBeenCalled();
});

it("keeps a stable anonymous visitor id across calls", () => {
  const first = getVisitorId();
  expect(getVisitorId()).toBe(first);
});

it.each(["api", "account"])("never replays an old %s request or clears a newly selected account", async entry => {
  let reply!: (response: Response) => void;
  const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve; }));
  vi.stubGlobal("fetch", fetch);
  const pending = entry === "api" ? fetchJson("/protected") : fetchAccountStatus();
  const other = { token: "other", userId: "222" };
  writeAuth(other); reply(new Response("{}", { status: 401 }));
  await expect(pending).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(readAuth()).toEqual(other);
});
