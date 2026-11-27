// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useBookGraphPreview } from "./use-book-graph-preview";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import { fetchAssetPage, fetchGraphData, type GraphData } from "../lib/api";
vi.mock("../lib/api", () => ({ fetchAssetPage: vi.fn(), fetchGraphData: vi.fn() }));
let root: Root, host: HTMLDivElement;
function View({ slug }: { slug: string }) {
  const { preview, loading, error } = useBookGraphPreview({ slug, graphId: `cloud:${slug}` });
  return <p>{loading ? "loading" : error ?? preview?.protagonist.label ?? "empty"}</p>;
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks(); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.mocked(fetchAssetPage).mockImplementation(async slug => ({ items: [{ id: "worldview", name: "世界观", fields: [{ label: "主角", value: slug }] }], total: 1, offset: 0 } as never));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const graph = (name: string): GraphData => ({ nodes: [{ id: name, label: name, kind: "Character" }], edges: [] });
it("ignores a slow previous book's response after the reader switches books", async () => {
  let finish!: (value: GraphData) => void;
  vi.mocked(fetchGraphData).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(graph("new"));
  await act(async () => root.render(<View slug="old" />));
  expect(host.textContent).toBe("loading");
  await act(async () => root.render(<View slug="new" />));
  expect(host.textContent).toBe("new");
  await act(async () => finish(graph("old")));
  expect(host.textContent).toBe("new");
  expect(fetchGraphData).toHaveBeenLastCalledWith("cloud:new");
});
it("invalidates the preview when the authenticated reader changes", async () => {
  vi.mocked(fetchGraphData).mockResolvedValueOnce(graph("same"));
  await act(async () => root.render(<View slug="same" />));
  expect(host.textContent).toBe("same");
  vi.mocked(fetchGraphData).mockRejectedValueOnce(new Error("permission changed"));
  await act(async () => window.dispatchEvent(new Event(AUTH_CHANGED_EVENT)));
  expect(host.textContent).toBe("关系预览暂未加载");
  expect(fetchGraphData).toHaveBeenCalledTimes(2);
});
