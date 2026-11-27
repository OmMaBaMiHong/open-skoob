import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useMembership } from "./use-membership";
import { fetchAccountStatus, fetchMembership } from "../lib/account";

vi.mock("../lib/account", () => ({ fetchAccountStatus: vi.fn(), fetchMembership: vi.fn() }));
vi.mock("../lib/api", () => ({ setLoginRequiredHandler: vi.fn() }));
vi.mock("../lib/auth-storage", () => ({ AUTH_CHANGED_EVENT: "test-auth-change", readAuth: () => null, clearAuth: vi.fn() }));

it("keeps a confirmed identity when subscription lookup fails, but honors a later logged-out response", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(fetchAccountStatus).mockResolvedValue({ loggedIn: true, user: { id: 1, email: "test@example.com" }, sub2apiUrl: null } as never);
  vi.mocked(fetchMembership).mockRejectedValue(new Error("subscription service unavailable"));
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  let membership!: ReturnType<typeof useMembership>;
  function View() { membership = useMembership(); return <div>{String(membership.loggedIn)}</div>; }
  try {
    await act(async () => root.render(<View />));
    expect(membership).toMatchObject({ loggedIn: true, stale: true, featureAccess: null, entitlements: [] });
    expect(host.textContent).toBe("true");
    vi.mocked(fetchAccountStatus).mockResolvedValue({ loggedIn: false, sub2apiUrl: null } as never);
    await act(async () => { await membership.refresh(); });
    expect(membership.loggedIn).toBe(false);
    expect(fetchMembership).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
