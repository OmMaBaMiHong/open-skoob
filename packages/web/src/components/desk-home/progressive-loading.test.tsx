// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import * as api from "../../lib/api";
import { WritingNow } from "./WritingNow";
import { GraphMini } from "./GraphMini";
import { TheaterMini } from "./TheaterMini";
import { TeamOrbit, ModelEvalMini } from "./Showcase";
vi.mock("react-router-dom", () => ({ useLocation: () => ({ search: "" }), Link: ({ to, children, ...props }: any) => <a href={to} {...props}>{children}</a> }));
vi.mock("../../lib/auth-storage", () => ({ readAuth: () => ({ userId: "owner" }), AUTH_CHANGED_EVENT: "auth-changed" }));
vi.mock("../../lib/api", async original => ({ ...await original<object>(),
  fetchChapter: vi.fn(async () => ({ content: "真实正文" })), fetchLoopState: vi.fn(async () => ({ snapshot: { steps: [] } })),
  fetchGraphData: vi.fn(async () => ({ nodes: [], edges: [] })), fetchChatSessions: vi.fn(async () => []), fetchChatMessages: vi.fn(),
  fetchAgentTeamSummaries: vi.fn(async () => [{ bookId: "book-a", title: "测试书", agentCount: 120 }]), fetchAgentCards: vi.fn(),
  fetchModelEvalReports: vi.fn(async () => ({ reports: [{ slug: "report-a", title: "一期", period: "十月", periodNumber: 1 }] })),
  fetchModelEvalReport: vi.fn(async () => ({ models: [{ name: "模型", total: 90 }] })),
}));
let root: Root, host: HTMLDivElement;
const book = { id: "book-a", title: "测试书", genre: "悬疑", status: "active" as const, chaptersWritten: 3, creationMode: "conversation" as const };
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); vi.clearAllMocks();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(<><WritingNow book={book} others={[]} /><GraphMini graphId={book.id} title={book.title} />
    <TheaterMini books={[{ ...book, id: "short-one", kind: "short", creationMode: undefined }, book, { ...book, id: "book-b" }]} /><TeamOrbit /><ModelEvalMini /></>));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });
it("renders home metadata without chapter bodies, workflow snapshots, graphs, sessions, members or report detail", () => {
  for (const fetch of [api.fetchChapter, api.fetchLoopState, api.fetchGraphData, api.fetchChatSessions, api.fetchChatMessages, api.fetchAgentCards, api.fetchModelEvalReport]) expect(fetch).not.toHaveBeenCalled();
  expect(host.textContent).toContain("测试书"); expect(host.textContent).toContain("120 个智能体");
});
it("queries only the selected book or report after its preview is clicked", async () => {
  for (const text of ["查看这本书的最新进度与正文", "查看这本书的图谱", "查看这本书的剧场", "查看这期评测"]) {
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === text)!.click());
  }
  expect(api.fetchChapter).toHaveBeenCalledExactlyOnceWith("book-a", 3); expect(api.fetchLoopState).toHaveBeenCalledExactlyOnceWith("book-a");
  expect(api.fetchGraphData).toHaveBeenCalledExactlyOnceWith("book-a"); expect(api.fetchChatSessions).toHaveBeenCalledExactlyOnceWith("book-a");
  expect(api.fetchModelEvalReport).toHaveBeenCalledExactlyOnceWith("report-a"); expect(api.fetchAgentCards).not.toHaveBeenCalled();
});
it("opens a short story's own reader without querying long-book chapters or workflow state", async () => {
  await act(async () => root.render(<WritingNow book={{ ...book, id: "short-one", kind: "short" }} others={[]} />));
  expect(host.querySelector('a.dh-paper')?.getAttribute('href')).toBe('/short/short-one');
  expect(host.querySelector('.dh-actions a')?.getAttribute('href')).toBe('/short/short-one');
  expect(api.fetchChapter).not.toHaveBeenCalled(); expect(api.fetchLoopState).not.toHaveBeenCalled();
});
