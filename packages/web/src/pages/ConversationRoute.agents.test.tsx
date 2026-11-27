// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ConversationRoute } from "./ConversationRoute";
import { createSession } from "../lib/api";
import type { Summoned } from "../types/composer";
vi.mock("../lib/api", () => ({ createSession: vi.fn(async () => ({ sessionId: "new" })), restoreWorkbenchSession: vi.fn(async () => ({ sessionId: "book" })) }));
vi.mock("./ConversationMode", () => ({ ConversationMode: (props: { initialAgents?: Summoned["agents"]; onBookCreated: (id: string, caps: Summoned["caps"]) => void }) =>
  <div><p>{props.initialAgents?.[0]?.uid}:{props.initialAgents?.[0]?.goal}</p><button onClick={() => props.onBookCreated("created-book", [])}>确认建书</button></div> }));

it("preserves a selected full role outside the old roster across the create-book route change", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const agent = { uid: "outside-first-500", name: "角色", goal: "完整目标" };
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[{ pathname: "/conversation", state: {
      initialInput: { text: "故事", summoned: { skills: [], caps: [], agents: [agent] }, files: [], model: null }, summonedAgentNames: [agent.name],
    } }]}><Routes><Route path="/conversation/:bookId?" element={<ConversationRoute />} /></Routes></MemoryRouter>));
    expect(host.textContent).toContain("outside-first-500:完整目标");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("outside-first-500:完整目标");
  } finally { await act(async () => root.unmount()); host.remove(); }
});


it("starts a separate session when a second novel enters the same conversation route", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(createSession).mockClear();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  function NextNovel() {
    const navigate = useNavigate();
    return <button data-next onClick={() => navigate("/conversation", { state: {
      initialInput: { text: "新书乙", summoned: { skills: [], caps: [], agents: [] }, files: [], model: null },
    } })}>新建另一部</button>;
  }
  try {
    await act(async () => root.render(<MemoryRouter initialEntries={[{ pathname: "/conversation", state: {
      initialInput: { text: "新书甲", summoned: { skills: [], caps: [], agents: [{ uid: "mother-a", name: "母本甲", goal: "旧目标" }] }, files: [], model: null },
    } }]}><NextNovel /><Routes><Route path="/conversation/:bookId?" element={<ConversationRoute />} /></Routes></MemoryRouter>));
    expect(host.textContent).toContain("mother-a:旧目标");
    expect(createSession).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>("[data-next]")!.click());
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("mother-a");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
