import { expect, it } from "vitest";
import * as preview from "./creation-preview";
import { AGENT_EVENT_TYPES } from "./api";

it("shows planned index rows alongside written steps and preserves their real state", () => {
  const api = preview as unknown as { catalogChapters: (index: unknown[], steps: unknown[]) => Array<{ number: number; title: string; state: string; stepId: string }> };
  expect(api.catalogChapters).toBeTypeOf("function");
  expect(AGENT_EVENT_TYPES).toContain("creation-loop:catalog");
  const rows = api.catalogChapters([{ number: 2, title: "已规划", status: "planned", wordCount: 0 }, { number: 1, title: "已写", status: "approved", wordCount: 2000 }], [{ id: "chapter_write-1", status: "confirmed" }]);
  expect(rows).toEqual([
    expect.objectContaining({ number: 1, title: "已写", state: "done", stepId: "chapter_write-1" }),
    expect.objectContaining({ number: 2, title: "已规划", state: "waiting", stepId: "chapter_write-2" }),
  ]);
  expect(api.catalogChapters([], [{ id: "chapter_write-3", status: "failed" }])).toEqual([expect.objectContaining({ number: 3, state: "failed" })]);
});
