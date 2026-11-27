import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { OnboardingModal } from "./OnboardingModal";
import { RequireLogin } from "./RequireLogin";

const mock = vi.hoisted(() => ({ member: { loggedIn: true, loading: false, stale: false, sub2apiUrl: null, refresh: vi.fn() }, gate: vi.fn(), status: vi.fn(), oauth: vi.fn() }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => mock.member }));
vi.mock("../lib/account", async (importOriginal) => ({ ...(await importOriginal<typeof import("../lib/account")>()), fetchAccountStatus: () => mock.status(), startOAuthLogin: vi.fn(), consumeOAuthResult: () => mock.oauth() }));
vi.mock("../lib/api", () => ({ fetchJson: () => mock.gate(), fetchServiceModels: vi.fn(), importGatewayKey: vi.fn(), saveServiceFull: vi.fn(), saveServicesConfig: vi.fn() }));
let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(mock.member, { loggedIn: true, loading: false, stale: false });
  mock.oauth.mockReset().mockReturnValue(null);
  mock.gate.mockReset().mockResolvedValue({ loggedIn: true, hasKey: true, keys: [], defaultModel: null }); mock.status.mockReset().mockResolvedValue({ sub2apiUrl: null });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const render = async (gate = false) => { await act(async () => root.render(<MemoryRouter>{gate ? <RequireLogin>protected</RequireLogin> : <OnboardingModal />}</MemoryRouter>)); };
it("does not show a login popup when the key service fails for a confirmed user", async () => {
  mock.gate.mockRejectedValue(new Error("502")); await render();
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(mock.status).not.toHaveBeenCalled();
});
it("waits for session restoration before checking keys or opening the popup", async () => {
  Object.assign(mock.member, { loggedIn: false, loading: true }); await render();
  expect(mock.gate).not.toHaveBeenCalled(); expect(host.querySelector('[role="dialog"]')).toBeNull();
});
it("shows login only for confirmed anonymous visitors without querying keys", async () => {
  mock.member.loggedIn = false; await render();
  expect(host.textContent).toContain("授权登录，免费开写"); expect(mock.gate).not.toHaveBeenCalled();
});
it("shows expired OAuth state in the existing authorization modal", async () => {
  mock.member.loggedIn = false;
  mock.oauth.mockReturnValueOnce({ ok: false, reason: "state_expired" });
  await render(true);
  expect(host.textContent).toContain("授权已过期或浏览器未保留授权状态，请重新授权登录。");
  expect(host.textContent).toContain("授权登录，免费开写");
});
it("offers retry rather than login while the session is unknown", async () => {
  Object.assign(mock.member, { loggedIn: false, stale: true }); await render(true);
  expect(host.textContent).toContain("暂时无法确认"); expect(host.querySelector('[role="dialog"]')).toBeNull();
});
it("keeps the original authorization modal and returns to public browsing on dismissal", async () => {
  mock.member.loggedIn = false;
  await act(async () => root.render(<MemoryRouter initialEntries={["/library"]}><Routes>
    <Route path="/library" element={<RequireLogin>protected</RequireLogin>} />
    <Route path="/create" element={<p>公开首页</p>} />
  </Routes></MemoryRouter>));
  expect(host.textContent).toContain("三步开始创作");
  expect(host.textContent).not.toContain("protected");
  expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  expect(mock.gate).not.toHaveBeenCalled();
  await act(async () => (host.querySelector(".onb-skip") as HTMLButtonElement).click());
  expect(host.textContent).toBe("公开首页");
  expect(host.querySelector('[role="dialog"]')).toBeNull();
});
it("renders private content only after a confirmed login", async () => {
  await render(true); expect(host.textContent).toBe("protected");
  expect(mock.gate).not.toHaveBeenCalled();
});
it("keeps the existing key setup step for a confirmed user without a connected key", async () => {
  mock.gate.mockResolvedValue({ loggedIn: true, hasKey: false, keys: [], defaultModel: null }); await render();
  expect(host.textContent).toContain("去官方领取密钥"); expect(host.textContent).not.toContain("授权登录，免费开写");
});
it("ignores a late key response after the session becomes anonymous", async () => {
  let resolve!: (gate: unknown) => void;
  mock.gate.mockReturnValue(new Promise(done => { resolve = done; })); await render();
  mock.member.loggedIn = false; await render();
  await act(async () => { resolve({ loggedIn: true, hasKey: false, keys: [], defaultModel: null }); });
  expect(host.textContent).toContain("授权登录，免费开写"); expect(host.textContent).not.toContain("去官方领取密钥");
});
