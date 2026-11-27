import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutoMode } from "./AutoMode";

const state = vi.hoisted(() => ({ phase: "running", save: vi.fn(), pause: vi.fn(), enabled: true }));
vi.mock("../components/LiveGraph", () => ({ LiveGraph: () => null, GraphLegend: () => null }));
vi.mock("../components/IntentDraftStage", () => ({ IntentDraftStage: () => { const [draft, setDraft] = useState(""); return <input aria-label="自动模式草稿" value={draft} onChange={event => setDraft(event.target.value)} />; } }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  AgentEventSource: class { connect() {} disconnect() {} }, pauseLoop: state.pause,
  fetchGraphData: async () => ({ nodes: [], edges: [] }), fetchChatSessions: async () => [],
  fetchLoopState: async () => ({ loopId: "auto-loop", strategy: "simulate", hasSimulation: false, snapshot: { workflowId: "auto-loop", version: 1, status: state.phase, currentStepId: "outline", steps: [{ id: "outline", type: "outline", status: state.phase, attempt: 1 }] } }),
  fetchSimulationSettings: async () => ({ enabled: state.enabled, cast: [], stages: { outline: { rounds: 6, platform: "twitter", enabled: state.enabled } } }),
  saveSimulationSettings: async (book: string, patch: { enabled: boolean }) => { state.save(book, patch); state.enabled = patch.enabled; },
}));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); state.enabled = true; state.save.mockReset(); state.pause.mockReset(); HTMLElement.prototype.scrollIntoView = vi.fn(); HTMLElement.prototype.scrollTo = vi.fn(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
it.each(["running", "paused", "awaiting_review"])("keeps shared settings in automatic mode (%s) before artifacts exist", async phase => {
  state.phase = phase;
  await act(async () => root.render(<MemoryRouter initialEntries={["/auto/book"]}><Routes><Route path="/auto/:bookId" element={<AutoMode />} /></Routes></MemoryRouter>));
  const panel = host.querySelector<HTMLElement>("#wb-sim-feed")!;
  expect(panel).toBeTruthy();
  const pause = panel.querySelector<HTMLButtonElement>(".btn-pause")!;
  await act(async () => pause.click());
  expect(state.save).toHaveBeenLastCalledWith("book", { enabled: false });
  expect(state.pause).not.toHaveBeenCalled();
  expect(panel.textContent).toContain("创作继续");
  expect(panel.querySelector(".btn-resume")).toBeTruthy();
});

it("resets the unfinished intent stage when another new novel enters /auto", async () => {
  function NextNovel() { const navigate = useNavigate(); return <button data-next onClick={() => navigate("/auto", { state: { instruction: "另一本书" } })}>另建新书</button>; }
  await act(async () => root.render(<MemoryRouter initialEntries={["/auto"]}><NextNovel /><Routes><Route path="/auto" element={<AutoMode />} /></Routes></MemoryRouter>));
  const input = host.querySelector<HTMLInputElement>("input[aria-label='自动模式草稿']")!;
  expect(input).toBeTruthy();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-next]")!.click());
  expect(host.querySelector("input[aria-label='自动模式草稿']")).not.toBe(input);
});
