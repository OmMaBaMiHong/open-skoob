// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchAgentCards, type GraphAgent } from "../lib/api";
import { useBookSettings } from "./use-book-settings";

vi.mock("../lib/api", () => ({ fetchAgentCards: vi.fn() }));
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
let state: ReturnType<typeof useBookSettings>;
function Harness({ revision = "review", kind = "character" }: { revision?: string; kind?: string | null }) { state = useBookSettings("saved-book", kind, revision); return null; }
const card = (n: number) => ({ uid: `a${n}`, name: `角色${n}`, kind: "character" } as GraphAgent);
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); host = document.createElement("div"); root = createRoot(host); vi.clearAllMocks(); });
afterEach(async () => { await act(async () => root.unmount()); });

it("loads the selected kind only, then appends the next page on request", async () => {
  vi.mocked(fetchAgentCards).mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => card(i)))
    .mockResolvedValueOnce([card(100)]);
  await act(async () => root.render(<Harness />));
  expect(state.agents).toHaveLength(100); expect(state.hasMore).toBe(true);
  expect(fetchAgentCards).toHaveBeenCalledTimes(1);
  await act(async () => state.loadMore());
  expect(state.agents).toHaveLength(101);
  expect(state.loading).toBe(false);
  expect(fetchAgentCards).toHaveBeenNthCalledWith(2, "saved-book", 100, "", expect.any(AbortSignal), "character");
});

it("keeps already read cards on a later page failure and retries the same book", async () => {
  const first = Array.from({ length: 100 }, (_, i) => card(i));
  vi.mocked(fetchAgentCards).mockResolvedValueOnce(first).mockRejectedValueOnce(new Error("暂时不可用"));
  await act(async () => root.render(<Harness />));
  await act(async () => state.loadMore());
  expect(state.agents).toHaveLength(100); expect(state.error).toBe("暂时不可用");
  vi.mocked(fetchAgentCards).mockResolvedValueOnce([card(100)]);
  await act(async () => state.reload());
  expect(state.agents).toHaveLength(101); expect(state.error).toBe("");
});

it("ignores an old request after the workflow revision changes", async () => {
  let resolveOld!: (agents: readonly GraphAgent[]) => void;
  vi.mocked(fetchAgentCards).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValueOnce([card(2)]);
  await act(async () => root.render(<Harness revision="running" />));
  const signal = vi.mocked(fetchAgentCards).mock.calls[0]![3]!;
  await act(async () => root.render(<Harness revision="review" />));
  await act(async () => resolveOld([card(1)]));
  expect(signal.aborted).toBe(true); expect(state.agents[0]?.uid).toBe("a2");
});

it("does not read any roster when the author is reading the novel or relationship graph", async () => {
  await act(async () => root.render(<Harness kind={null} />));
  expect(fetchAgentCards).not.toHaveBeenCalled();
  expect(state.agents).toEqual([]); expect(state.loading).toBe(false);
});
