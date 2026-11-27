import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { CreationLoopService, WorkflowHarness, projectWorkflow, type PersistedWorkflowEvent, type WorkflowEventInput } from "@skoob/core";
import { advanceInBackground, createCreationLoopControls } from "./creation-loop-routes.js";
import { createCreationActivity } from "./creation-activity.js";
import { createCreationPreview } from "./creation-preview.js";

const files = vi.hoisted(() => new Map<string, string>());
vi.mock("@skoob/core", async original => ({ ...await original<typeof import("@skoob/core")>(), getBookPersistence: () => ({
  putFile: async (_book: string, path: string, text: string) => { files.set(path, text); },
  readFile: async (_book: string, path: string) => files.get(path) ?? null,
}) }));
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readBook: async () => ({ config: { creationLoop: { thinking: false } } }),
}));
const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function method(node: ts.Node): ts.MethodDeclaration | undefined {
  if (ts.isMethodDeclaration(node) && node.name.getText(source) === "writeChapter" && node.getText(source).includes("createCreationActivity")) return node;
  return ts.forEachChild(node, method);
}
const code = ts.transpileModule(`({${method(source)!.getText(source)}}).writeChapter`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

it.each(["user-pause", "model-deadline", "lease-lost", "different-error-during-pause"] as const)("records %s using the actual chapter wrapper without losing the paid draft", async mode => {
  files.clear();
  const rows: PersistedWorkflowEvent[] = [];
  let leased = false, entered = false;
  const loopId = `writer-${mode}`, bookId = `book-${mode}`, draft = "已生成正文".repeat(701);
  const events = { read: async () => rows, snapshot: async () => rows.length ? projectWorkflow(rows) : null, version: async () => rows.length,
    append: async (workflowId: string, version: number, inputs: WorkflowEventInput[]) => {
      expect(version).toBe(rows.length);
      for (const input of inputs) rows.push({ ...input, workflowId, sequence: rows.length + 1, id: `e${rows.length + 1}`, occurredAt: new Date().toISOString() });
    },
    claim: async () => { if (leased) return false; leased = true; return true; }, holdsLease: async () => leased,
    renewLease: async () => leased, releaseLease: async () => { leased = false; }, bindExecutionHost: async () => true,
  };
  const broadcast = vi.fn(), persistChapter = vi.fn();
  let service!: CreationLoopService;
  const deadline = Object.assign(new Error("provider deadline reached"), { name: "AbortError" });
  const leaseAbort = new AbortController(), leaseError = new Error(`Workflow ${loopId} lost its execution lease.`);
  const unrelated = new Error("S3 receipt not acknowledged");
  const writeChapter = runInNewContext(code, { Error, state: { loadBookConfig: async () => ({}) }, writersRoomOf: undefined,
    createCreationPreview, createCreationActivity, broadcast, creationLoopRuntime: { service: { status: (id: string) => service.status(id) } },
    persistCycleChapter: persistChapter,
    load: async (_book: string, request: { signal: AbortSignal }, preview: ReturnType<typeof createCreationPreview>, report: ReturnType<typeof createCreationActivity>["report"]) => ({
      writeChapter: async () => {
        report({ stage: "check_draft", status: "running", message: "回读正文草稿" });
        await preview.onStageText({ phase: "delta", stage: "chapter_write", callId: "writer-call", text: draft });
        entered = true;
        if (mode === "model-deadline") throw deadline;
        await new Promise<void>(resolve => request.signal.addEventListener("abort", () => resolve(), { once: true }));
        throw mode === "different-error-during-pause" ? unrelated : request.signal.reason;
      },
    }),
  });
  const harness = new WorkflowHarness({ eventStore: events as never, artifactStore: {} as never, executors: [{
    type: "chapter_write", version: 1, fingerprint: () => "a".repeat(64),
    execute: async context => writeChapter({ input: { bookId, chapterNumber: 1 }, signal: mode === "lease-lost" ? leaseAbort.signal : context.signal, assertActive: context.assertActive,
      requestId: context.requestId, parentExecution: { workflowId: loopId, stepId: "chapter_write-1" } }),
  }] });
  await harness.start({ id: loopId, mode: "write", steps: [{ id: "chapter_write-1", type: "chapter_write", version: 1, input: { bookId }, requiresReview: true }] });
  service = new CreationLoopService(harness);
  const controls = createCreationLoopControls(service, { projectRoot: "/tmp", broadcast });
  advanceInBackground(bookId, loopId, service, broadcast, "/tmp", undefined, false);
  await vi.waitFor(() => expect(entered).toBe(true));
  if (mode === "lease-lost") leaseAbort.abort(leaseError);
  else if (mode !== "model-deadline") await controls.pause(bookId, loopId);
  await vi.waitFor(() => expect(leased).toBe(false));
  const activity = JSON.parse(files.get(".runtime/creation-activity/chapter_write-1.json")!);
  const item = activity.items.find((value: { stage: string }) => value.stage === "check_draft");
  if (mode === "user-pause") {
    expect(item).toMatchObject({ status: "running" });
    expect(activity.items.some((value: { status: string }) => value.status === "error")).toBe(false);
    expect(broadcast.mock.calls.some(([event]) => event === "creation-loop:error")).toBe(false);
    expect(await service.status(loopId)).toMatchObject({ status: "paused", steps: [expect.objectContaining({ status: "paused", error: null })] });
  } else expect(item).toMatchObject({ status: "error", message: mode === "model-deadline" ? deadline.message : mode === "lease-lost" ? leaseError.message : unrelated.message });
  expect(JSON.parse(files.get(".runtime/creation-previews/chapter_write-1.json")!).text).toBe(draft);
  expect(persistChapter).not.toHaveBeenCalled();
});
