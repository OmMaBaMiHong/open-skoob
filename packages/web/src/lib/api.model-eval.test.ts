// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { fetchJson, fetchModelEvalReports, fetchModelEvalReport, startPredefinedRewardTask } from "./api";
import { writeModelChoice } from "./model-choice";
vi.mock("./auth-storage", async original => ({ ...await original<object>(), authHeaders: () => ({ Authorization: "Bearer stale-token", "X-Skoob-User": "user" }), getVisitorId: () => "visitor" }));
afterEach(() => { writeModelChoice(null); vi.unstubAllGlobals(); });
it("reads public model reports without identity while private calls retain authentication", async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ reports: [], report: { slug: "a/b" } }) });
  vi.stubGlobal("fetch", request);
  await fetchModelEvalReports(); await fetchModelEvalReport("a/b"); await fetchJson("/deai/records");
  for (const call of request.mock.calls.slice(0, 2)) {
    expect(call[1].credentials).toBe("omit"); expect(call[1].headers.Authorization).toBeUndefined(); expect(call[1].headers["X-Skoob-User"]).toBeUndefined();
  }
  expect(request.mock.calls[1][0]).toContain("a%2Fb");
  expect(request.mock.calls[2][1].headers.Authorization).toBe("Bearer stale-token");
});
it("sends a reward-task file with authentication and leaves multipart boundaries to the browser", async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ deconstruction: { slug: "task" } }) });
  vi.stubGlobal("fetch", request);
  const file = new File(["原件"], "book.txt");
  writeModelChoice({ service: "new-provider", id: "selected-B", serviceLabel: "new", name: "B" });
  await startPredefinedRewardTask("123", file);
  const [url, init] = request.mock.calls[0]!;
  expect(url).toContain("/tianwang/reward-tasks/123/deconstruction");
  expect(init.body.get("file")).toBe(file);
  expect(init.body.get("service")).toBe("new-provider");
  expect(init.body.get("model")).toBe("selected-B");
  expect(init.headers.Authorization).toBe("Bearer stale-token");
  expect(init.headers["Content-Type"]).toBeUndefined();
});
