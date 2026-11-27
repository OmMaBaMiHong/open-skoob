import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerSimulationTheaterRoutes } from "./routes.js";

const fixture = vi.hoisted(() => ({ bookId: "book", write: vi.fn(), load: vi.fn() }));
vi.mock("@skoob/core", async original => ({ ...await original<object>(), loadBookSession: async (_root: string, id: string) => { fixture.load(id); return id === "session" ? { bookId: fixture.bookId } : null; } }));
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(), getChatSession: async () => null }));
vi.mock("./share-store.js", async original => ({ ...await original<object>(), writeShare: fixture.write }));
beforeEach(() => { fixture.bookId = "book"; fixture.write.mockClear(); fixture.load.mockClear(); });

it("shares the real six-master transcript without a shadow group, rejecting missing or foreign book sessions", async () => {
  const app = new Hono();
  registerSimulationTheaterRoutes(app, { root: "/unused", loadCurrentProjectConfig: async () => ({ llm: { model: "unused" } }) as never, broadcast: () => {} });
  const request = (uid: string) => app.request(`/api/v1/books/book/theater/sessions/${uid}/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "六师", memberNames: ["规划师"], members: [{ id: "planner", name: "规划师", hue: 30, agentType: "planner", portraitUrl: "https://example.com/portrait.png" }, { id: "unsafe", name: "坏链接", portraitUrl: "javascript:alert(1)" }], messages: [{ senderId: "planner", senderName: "规划师", kind: "agent", content: "计划", round: -1, ts: 1 }] }) });
  expect((await request("masters:session")).status).toBe(200);
  expect(fixture.load).toHaveBeenCalledWith("session");
  expect(fixture.write).toHaveBeenCalledWith("/unused", expect.objectContaining({ groupId: "masters:session", members: [{ id: "planner", name: "规划师", hue: 30, agentType: "planner", portraitUrl: "https://example.com/portrait.png" }, { id: "unsafe", name: "坏链接", hue: 0 }], messages: [expect.objectContaining({ senderId: "planner" })] }));
  fixture.bookId = "another-book";
  expect((await request("masters:session")).status).toBe(404);
  expect((await request("masters:missing")).status).toBe(404);
  expect((await request("invented-group")).status).toBe(404);
  expect(fixture.write).toHaveBeenCalledTimes(1);
});
