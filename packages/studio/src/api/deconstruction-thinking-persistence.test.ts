import { beforeEach, expect, it, vi } from "vitest";
import { requestThinkingOverride } from "@skoob/core";
import { createTianwangNovelIndex } from "@skoob/tianwang";

const fixture = vi.hoisted(() => ({ files: new Map<string, string>(), seen: [] as Array<boolean | undefined> }));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  assertDeconstructionRecordActive: vi.fn(async () => {}),
  readSourceRow: vi.fn(async () => ({ sourceId: "source", title: "原书", author: "原作者", canonicalSha256: "revision" })),
  readDeconstructionState: vi.fn(async () => ({ stage: "chaptering", stageDone: 1 })),
  readDeconstructionPauseVersion: vi.fn(async () => null), clearDeconstructionPause: vi.fn(async () => true),
  claimDeconstructionExecution: vi.fn(async () => ({ signal: new AbortController().signal, release: async () => {} })),
  readAnalysisFile: vi.fn(async (_source: string, key: string) => fixture.files.get(key) ?? null),
  putAnalysisFile: vi.fn(async (_source: string, key: string, value: string) => { fixture.files.set(key, value); }),
  createCostRun: vi.fn(async () => ({ id: "cost", slug: "source" })), finishCostRun: vi.fn(async () => {}),
  readDeconstructionExecution: vi.fn(async () => null), queryStrict: vi.fn(async () => [{ here: true }]),
  advanceStage: vi.fn(async () => {}), failDeconstruction: vi.fn(async () => {}), emitDeconstructionActivity: vi.fn(),
}));
vi.mock("./auth-context.js", () => ({ currentIdentity: () => ({ userId: "owner" }), featureAllowedInContext: async () => true }));
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), currentUserId: () => "owner" }));
vi.mock("./novel-source-service.js", () => ({ novelSkillService: () => ({}) }));
vi.mock("@xenova/transformers", () => ({}));
import { createStudioTianwangRuntime } from "./tianwang-runtime.js";

beforeEach(() => {
  fixture.files.clear(); fixture.seen.length = 0;
  fixture.files.set("chapters/index.json", JSON.stringify([{ number: 1, title: "第一章", wordCount: 20, status: "imported", createdAt: "2026-10-21T00:00:00.000Z", updatedAt: "2026-10-21T00:00:00.000Z" }]));
  fixture.files.set("story/index/tianwang-index.v2.json", JSON.stringify(createTianwangNovelIndex({ bookId: "source", title: "原书", pages: [{ page: 1, kind: "chapter", chapterNumber: 1, title: "第一章", sourcePath: "chapters/1.txt", startOffset: 0, endOffset: 2, content: "原文" }], volumes: [] })));
  fixture.files.set("deconstruction-scope.json", JSON.stringify({ thinking: false, chapterNumbers: [1], promptContext: {
    ownerUserId: "owner", workflowId: "workflow", bookId: "source", sourceId: "source", sourceRevision: "revision", refs: [],
  } }));
});

it("persists a new repair choice before model preparation and retains the original task", async () => {
  const runtime = await createStudioTianwangRuntime({ projectRoot: "/tmp", environment: {}, eventStore: { read: async () => [] },
    getGraph: async () => ({ executeRead: async () => [], executeWrite: async () => {} }),
    loadConfig: async () => { fixture.seen.push(requestThinkingOverride()); throw new Error("fixture stops before model setup"); },
  } as never);
  await expect(runtime.repairDeconstructionChapters("source", { thinking: true })).rejects.toThrow("fixture stops before model setup");
  expect(fixture.seen).toEqual([true]);
  expect(JSON.parse(fixture.files.get("deconstruction-scope.json")!).thinking).toBe(true);
});

it.each([undefined, true, false])("restores a saved false after restart and respects an explicit new choice (%s)", async thinking => {
  const runtime = await createStudioTianwangRuntime({ projectRoot: "/tmp", environment: {}, eventStore: { read: async () => [] },
    getGraph: async () => ({ executeRead: async () => [], executeWrite: async () => {} }),
    loadConfig: async () => { fixture.seen.push(requestThinkingOverride()); throw new Error("fixture stops before model setup"); },
  } as never);
  await runtime.resumeDeconstruction("source", { background: true, ...(thinking === undefined ? {} : { thinking }) });
  for (let turn = 0; turn < 10 && !fixture.seen.length; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(fixture.seen).toEqual([thinking ?? false]);
  expect(JSON.parse(fixture.files.get("deconstruction-scope.json")!).thinking).toBe(thinking ?? false);
});
