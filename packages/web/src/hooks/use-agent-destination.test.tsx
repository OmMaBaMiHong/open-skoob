import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAgentDestination } from "./use-agent-destination";
import { emptyGeneralAgentState, type GeneralAgentState } from "../lib/general-agent-state";
let host: HTMLDivElement, root: Root;
const open = vi.fn();
let state: GeneralAgentState;
let connection = "connected";
function View({ restoreHistory = true }: { restoreHistory?: boolean }) {
  useAgentDestination({ sessionId: state.sessionId, state, connection, restoreHistory, onDestination: open });
  return null;
}
const receipt = (id: string, order: number, status = "succeeded", runId = "run") => ({
  callId: id, runId, order, status, label: "拆书", destination: { kind: "deconstruction", sourceId: id },
}) as GeneralAgentState["tools"][string];
const render = (restoreHistory = true) => act(async () => root.render(<View restoreHistory={restoreHistory} />));
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); sessionStorage.clear(); open.mockReset();
  state = emptyGeneralAgentState("session"); connection = "connected";
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
it("ignores historical destinations, then follows the newly accepted book once", async () => {
  state = { ...state, cursor: 10, tools: { "run:old": receipt("old", 5) } }; await render();
  expect(open).not.toHaveBeenCalled();
  state = { ...state, cursor: 12, tools: { ...state.tools, "run:new": receipt("new", 11) } }; await render();
  expect(open).toHaveBeenCalledWith("new", { kind: "deconstruction", sourceId: "new" });
  connection = "reconnecting"; await render(); connection = "connected"; await render();
  expect(open).toHaveBeenCalledTimes(1);
});
it("follows a pending tool from the initial snapshot when it later completes", async () => {
  state = { ...state, cursor: 10, tools: { "run:new": receipt("new", 5, "running") } }; await render();
  state = { ...state, cursor: 11, tools: { "run:new": receipt("new", 5) } }; await render();
  expect(open).toHaveBeenCalledTimes(1);
});
it("does not redirect on loading older history", async () => {
  state = { ...state, cursor: 20 }; await render();
  state = { ...state, tools: { "run:old": receipt("old", 5) } }; await render();
  expect(open).not.toHaveBeenCalled();
});
it("retains automatic navigation from the general conversation on initial load", async () => {
  state = { ...state, cursor: 10, tools: { "run:new": receipt("new", 5) } }; await render(false);
  expect(open).toHaveBeenCalledTimes(1);
});
it("allows the same provider call ID in a later run", async () => {
  await render();
  state = { ...state, cursor: 2, tools: { "run:x": receipt("x", 1) } }; await render();
  state = { ...state, cursor: 4, tools: { ...state.tools, "run2:x": receipt("x", 3, "succeeded", "run2") } }; await render();
  expect(open).toHaveBeenCalledTimes(2);
});
