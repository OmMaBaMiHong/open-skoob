// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { fetchGeneralSnapshot, readGeneralEvents } from "../lib/general-agent-api";
import { useGeneralAgent } from "./use-general-agent";

vi.mock("../lib/general-agent-api", () => ({ fetchGeneralSnapshot: vi.fn(), readGeneralEvents: vi.fn() }));

it("releases a hidden tab's stream and resumes from its last cursor", async () => {
  const visibility = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const root = createRoot(document.createElement("div"));
  const streams = vi.mocked(readGeneralEvents);
  const snapshot = vi.mocked(fetchGeneralSnapshot);
  const sessionId = "creation";
  const setHidden = (hidden: boolean) => act(async () => {
    visibility.mockReturnValue(hidden);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  snapshot.mockResolvedValue({ sessionId, sessionKind: "general", projected: true, cursor: 3, historyCursor: null,
    events: [], messages: [], attachments: [], artifacts: [], runs: [] });
  streams.mockImplementation(async (_session, _cursor, _event, signal) => {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  function View() {
    useGeneralAgent(sessionId);
    return null;
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  try {
    await act(async () => root.render(<View />));
    expect(streams.mock.calls.map(([, cursor]) => cursor)).toEqual([3]);
    const [, , event, firstSignal] = streams.mock.calls[0]!;
    await act(async () => event({ type: "status", payload: { status: "running", summary: "正在处理" }, runId: "run", sessionId,
      seq: 4, eventId: "event-4", createdAt: "2026-11-27T00:00:00Z" }));
    await setHidden(true);
    expect(firstSignal.aborted).toBe(true);
    expect(streams).toHaveBeenCalledOnce();
    await setHidden(false);
    expect(streams.mock.calls.map(([, cursor]) => cursor)).toEqual([3, 4]);
    expect(snapshot).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
    vi.unstubAllGlobals();
  }
});
