import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { RecentAgentSessions, RecentAgentSessionsTrigger } from "./RecentAgentSessions";
const load = vi.hoisted(() => vi.fn().mockResolvedValue({ sessions: [{ id: "existing", title: "已有小说讨论", updatedAt: "2026-10-13T01:00:00Z", kind: "creation", status: "completed" }], nextCursor: null }));
vi.mock("../../lib/auth-storage", () => ({ readAuth: () => ({ userId: "test" }), AUTH_CHANGED_EVENT: "skoob:auth-changed" }));
vi.mock("../../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: true }) }));
vi.mock("../../lib/general-agent-api", () => ({ fetchRecentAgentSessions: load }));

it("reuses one session reader for multiple entries and returns keyboard focus to the clicked entry", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div");document.body.append(host);const root = createRoot(host);
  try {
    await act(async () => root.render(<MemoryRouter><RecentAgentSessions hideTrigger /><RecentAgentSessionsTrigger /><RecentAgentSessionsTrigger /></MemoryRouter>));
    expect(load).not.toHaveBeenCalled();
    const trigger = host.querySelectorAll<HTMLButtonElement>(".agent-history-entry")[1]!;
    await act(async () => trigger.click());
    expect(load).toHaveBeenCalledOnce();
    expect(document.querySelectorAll("#agent-history")).toHaveLength(1);
    expect(document.querySelector("#agent-history a[href='/agent/existing']")?.textContent).toContain("已有小说讨论");
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.querySelector("#agent-history")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally { await act(async () => root.unmount());host.remove(); }
});
