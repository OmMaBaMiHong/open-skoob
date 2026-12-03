import { afterEach, expect, it, vi } from "vitest";
import { callAgent, confirmCreateBook, regenerateLoopStep, resumeLoop, reviewLoopStep } from "./api";
import { writeThinkingChoice } from "./model-choice";

afterEach(() => { writeThinkingChoice(null); vi.unstubAllGlobals(); });

it.each([true, false])("keeps creation thinking=%s on explicit controls and defers regeneration and resume to the saved book setting", async thinking => {
  writeThinkingChoice(thinking);
  const request = vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith("/agent/jobs")
    ? { jobId: "job" } : url.endsWith("/agent/jobs/job") ? { status: "completed", httpStatus: 200, response: {} } : {} }));
  vi.stubGlobal("fetch", request);
  await confirmCreateBook({ sessionId: "session", instruction: "create", createBook: { title: "book" } });
  await reviewLoopStep({ sessionId: "session", bookId: "book", loopId: "loop", stepId: "worldview", decision: "confirm" });
  await regenerateLoopStep({ bookId: "book", loopId: "loop", stepId: "outline" });
  await resumeLoop("book", "loop");
  await callAgent({ sessionId: "session", instruction: "continue" });
  const bodies = request.mock.calls.filter(call => (call as unknown as [string, RequestInit])[1]?.method === "POST")
    .map(call => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
  expect(bodies.map(body => body.thinking)).toEqual([thinking, thinking, undefined, undefined, thinking]);
});

it("retains an explicit false even when the window has thinking enabled", async () => {
  writeThinkingChoice(true);
  const request = vi.fn(async (url: string) => ({ ok: true, json: async () => url.endsWith("/agent/jobs")
    ? { jobId: "job" } : url.endsWith("/agent/jobs/job") ? { status: "completed", httpStatus: 200, response: {} } : {} }));
  vi.stubGlobal("fetch", request);
  await resumeLoop("book", "loop", { thinking: false });
  await regenerateLoopStep({ bookId: "book", loopId: "loop", stepId: "outline", thinking: false });
  await reviewLoopStep({ sessionId: "session", bookId: "book", loopId: "loop", stepId: "worldview", decision: "confirm", thinking: false });
  await confirmCreateBook({ sessionId: "session", instruction: "create", createBook: { title: "book" }, thinking: false });
  const bodies = request.mock.calls.filter(call => (call as unknown as [string, RequestInit])[1]?.method === "POST")
    .map(call => JSON.parse((call as unknown as [string, RequestInit])[1].body as string));
  expect(bodies.map(body => body.thinking)).toEqual([false, false, false, false]);
});
