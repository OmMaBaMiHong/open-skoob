import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { Hono } from "hono";
import ts from "typescript";
import { beforeEach, expect, it, vi } from "vitest";
import { requestThinkingOverride, withRequestThinkingOverride, type CreationLoopService, type WorkflowSnapshot } from "@skoob/core";
import { advanceInBackground, claimReview, createCreationLoopControls, releaseReview } from "./creation-loop-routes.js";
import { assertPromptWorkflowOwner } from "./general-agent/prompt-references.js";

const books = vi.hoisted(() => new Map<string, { ownerUserId: string; config: Record<string, unknown> }>());
vi.mock("@skoob/core/db", async original => ({ ...await original<typeof import("@skoob/core/db")>(),
  readBook: async (id: string) => structuredClone(books.get(id)),
}));

const routes = ts.createSourceFile("creation-loop-routes.ts", await readFile(new URL("./creation-loop-routes.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
const server = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function find(node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, child => find(child, predicate));
}
function evaluate(node: ts.Node, source: ts.SourceFile, globals: Record<string, unknown>): any {
  const code = ts.transpileModule(`(${node.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(code, globals);
}
const buildApp = find(routes, node => ts.isFunctionDeclaration(node) && node.name?.text === "buildCreationLoopApp")!;
const review = (find(server, node => ts.isVariableDeclaration(node) && node.name.getText(server) === "reviewBookWorkflow") as ts.VariableDeclaration).initializer!;
const runtimeOptions = (find(server, node => ts.isCallExpression(node) && node.expression.getText(server) === "createCreationLoopRuntime") as ts.CallExpression).arguments[0] as ts.ObjectLiteralExpression;
const persistThinking = (runtimeOptions.properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(server) === "persistRequestThinking") as ts.PropertyAssignment).initializer;
const legacyAction = find(server, node => ts.isIfStatement(node) && node.expression.getText(server) === 'requestedIntent === "loop_review"'
  && node.thenStatement.getText(server).includes("await reviewBookWorkflow")) as ts.IfStatement;

beforeEach(() => books.clear());

function fixture(key: string, savedThinking: boolean, initialStatus: "paused" | "awaiting_review" = "paused", assertCanDrive?: () => Promise<void>) {
  const bookId = `legacy-thinking-${key}`, loopId = `workflow-${key}`, partial = "已付费并保存的世界观/大纲草稿";
  books.set(bookId, { ownerUserId: "owner", config: { title: "已有作品", creationLoop: { loopId, thinking: savedThinking, strategy: "fast", status: "paused" }, partial } });
  const writes = vi.fn(async (id: string, thinking: boolean) => {
    const book = books.get(id)!;
    book.config.creationLoop = { ...(book.config.creationLoop as object), thinking };
  });
  let snapshot = { id: loopId, status: initialStatus, currentStepId: "outline", version: 1,
    steps: [{ id: "outline", type: "outline", status: initialStatus, attempt: 2, output: { volumeMap: "已完成旧大纲" } }] } as unknown as WorkflowSnapshot;
  const seen: Array<{ requested: boolean | undefined; persisted: unknown }> = [];
  const service = {
    status: async () => snapshot,
    resume: vi.fn(async () => snapshot = { ...snapshot, status: "running", version: snapshot.version + 1 }),
    rejectStep: vi.fn(async () => snapshot = { ...snapshot, status: "paused", version: snapshot.version + 1,
      steps: snapshot.steps.map(step => ({ ...step, status: "rejected" })) }),
    review: vi.fn(async () => snapshot = { ...snapshot, status: "running", currentStepId: "chapter_plan", version: snapshot.version + 1,
      steps: snapshot.steps.map(step => ({ ...step, status: "confirmed" })) }),
    advance: vi.fn(async () => {
      seen.push({ requested: requestThinkingOverride(), persisted: (books.get(bookId)!.config.creationLoop as { thinking: boolean }).thinking });
      return snapshot = { ...snapshot, status: "awaiting_review" };
    }),
  } as unknown as CreationLoopService;
  const broadcast = vi.fn();
  // The runtime injects the existing strict task-config writer once, regardless of caller storyDeps.
  const controls = createCreationLoopControls(service, { projectRoot: "/tmp", broadcast, persistRequestThinking: writes } as Parameters<typeof createCreationLoopControls>[1]);
  const routeApp = evaluate(buildApp, routes, { Hono, createCreationLoopControls, advanceInBackground,
    readLoopId: (id: unknown) => id, currentIdentity: () => ({ userId: "owner" }), assertPromptWorkflowOwner,
  })(service, broadcast, {}, "/tmp", undefined, undefined, undefined, undefined, undefined, undefined, controls) as Hono;
  // Map cross-realm VM errors at the HTTP boundary; the running server uses its shared error handler.
  const app = new Hono();
  app.use("*", async (context, next) => {
    try { await next(); }
    catch (error) { return context.json({ error: (error as Error).message }, 500); }
  });
  app.route("/", routeApp);
  const reviewBookWorkflow = evaluate(review, server, { creationLoopRuntime: { service, controls }, root: "/tmp",
    loopStatusBroadcast: broadcast, broadcast, advanceInBackground, claimReview, releaseReview,
    ensureLoopWorkflow: async () => snapshot, afterLoopConfirmed: async () => {}, assertPromptWorkflowOwner,
  });
  async function invokeRaw(entry: "resume" | "regenerate" | "loop_review" | "loop_advance", thinking?: boolean, suppliedLoopId = loopId) {
    return withRequestThinkingOverride(thinking, async () => {
      if (entry === "loop_review" || entry === "loop_advance") {
        const block = entry === "loop_review" ? legacyAction.thenStatement : legacyAction.elseStatement!;
        const code = ts.transpileModule(`(async()=>${block.getText(server)})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
        return runInNewContext(code, { loopPayloadSafe: { stepId: "outline" }, agentBookId: bookId, loopId: suppliedLoopId,
          decision: "confirm", promptRefs: [], streamSessionId: "same-session", isRetry: false, replyText: "", loopSnapshot: undefined,
          c: {}, identityOf: async () => ({ userId: "owner" }), currentIdentity: () => ({ userId: "owner" }), writersRoomOf: assertCanDrive ? { assertCanDrive } : undefined,
          reviewBookWorkflow, creationLoopRuntime: { service, controls }, advanceInBackground, loopStatusBroadcast: broadcast, root: "/tmp",
          state: { loadBookConfig: async () => books.get(bookId)!.config }, getTianyanEngine: async () => ({}), upsertAgents: async () => {}, seedCreationChapterPlan: async () => {},
          ensureLoopWorkflow: async () => snapshot, requestThinkingOverride, reqThinking: thinking,
          updateBookFieldStrict: async (id: string, patch: { creationLoop: { thinking: boolean } }) => writes(id, patch.creationLoop.thinking),
        });
      } else {
        return app.request(`/api/v1/books/${bookId}/creation-loop/${entry}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ loopId: suppliedLoopId, stepId: "outline", ...(thinking === undefined ? {} : { thinking }) }),
        });
      }
    });
  }
  async function invoke(entry: "resume" | "regenerate" | "loop_review", thinking?: boolean) {
    const response = await invokeRaw(entry, thinking);
    if (response instanceof Response) expect(response.status).toBe(200);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
  }
  return { bookId, loopId, service, writes, seen, invoke, invokeRaw, partial, broadcast, controls, reviewBookWorkflow };
}

it.each((["resume", "regenerate", "loop_review"] as const).flatMap(entry => [false, true].map(thinking => ({ entry, thinking }))))(
  "legacy $entry persists explicit thinking=$thinking before generation and a fresh host reuses the task value", async ({ entry, thinking }) => {
    const current = fixture(`${entry}-${thinking}`, !thinking);
    await current.invoke(entry, thinking);
    expect(current.seen).toEqual([{ requested: thinking, persisted: thinking }]);
    expect(current.writes).toHaveBeenCalledExactlyOnceWith(current.bookId, thinking);
    expect(books.get(current.bookId)!.config).toMatchObject({ title: "已有作品", partial: current.partial,
      creationLoop: { loopId: current.loopId, thinking, strategy: "fast" } });

    // No request ALS survives a host restart; only the serializable task config does.
    expect(requestThinkingOverride()).toBeUndefined();
    const next = { ...current.service, advance: vi.fn(async () => ({ status: "awaiting_review", currentStepId: "outline", version: 2, steps: [], thinking: requestThinkingOverride() })) } as unknown as CreationLoopService;
    advanceInBackground(current.bookId, `${current.loopId}-fresh-host`, next, () => {}, "/tmp", undefined, false);
    await vi.waitFor(() => expect(next.advance).toHaveReturned());
    expect(await vi.mocked(next.advance).mock.results[0]!.value).toMatchObject({ thinking });
});

it("legacy requests without thinking preserve the saved value and never write an invented default", async () => {
  const current = fixture("unspecified", false);
  await current.invoke("resume");
  expect(current.seen).toEqual([{ requested: false, persisted: false }]);
  expect(current.writes).not.toHaveBeenCalled();
});

it("reports task persistence failure without advancing or pretending the new thinking value was saved", async () => {
  const current = fixture("save-failed", true);
  current.writes.mockRejectedValueOnce(new Error("task JSON storage unavailable"));
  await expect(current.invokeRaw("loop_advance", false)).rejects.toThrow("task JSON storage unavailable");
  expect(current.service.advance).not.toHaveBeenCalled();
  expect(books.get(current.bookId)!.config).toMatchObject({ creationLoop: { thinking: true } });
});

it.each(["resume", "regenerate", "loop_review"] as const)("legacy %s waits for strict saving before any state transition and returns failure without consuming the old step", async entry => {
  const current = fixture(`before-transition-${entry}`, true, entry === "resume" ? "paused" : "awaiting_review");
  const before = structuredClone(await current.service.status(current.loopId));
  let rejectWrite!: (error: Error) => void;
  current.writes.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectWrite = reject; }));
  let settled = false;
  const outcome = current.invokeRaw(entry, false).then(response => ({ response, error: undefined }), error => ({ response: undefined, error }))
    .finally(() => { settled = true; });
  await vi.waitFor(() => expect(current.writes).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 10));
  expect.soft(settled).toBe(false);
  expect.soft(current.service.resume).not.toHaveBeenCalled();
  expect.soft(current.service.rejectStep).not.toHaveBeenCalled();
  expect.soft(current.service.review).not.toHaveBeenCalled();
  rejectWrite(new Error("task JSON strict save failed"));
  const result = await outcome;
  if (entry === "loop_review") expect.soft(result.error).toMatchObject({ message: "task JSON strict save failed" });
  else {
    expect.soft(result.error).toBeUndefined();
    expect.soft(result.response?.status).toBeGreaterThanOrEqual(400);
  }
  expect.soft(await current.service.status(current.loopId)).toEqual(before);
  expect(current.service.advance).not.toHaveBeenCalled();
  expect(books.get(current.bookId)!.config).toMatchObject({ creationLoop: { thinking: true }, partial: current.partial });
});

it("persists a newly requested false even when the same workflow already has an in-flight advance", async () => {
  const current = fixture("deduplicated-new-choice", true);
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(current.service.advance).mockImplementationOnce(async () => {
    await running;
    return { status: "awaiting_review", currentStepId: "outline", version: 2, steps: [] } as unknown as WorkflowSnapshot;
  });
  advanceInBackground(current.bookId, current.loopId, current.service, current.broadcast, "/tmp", undefined, false);
  await vi.waitFor(() => expect(current.service.advance).toHaveBeenCalledOnce());
  await current.invokeRaw("loop_advance", false);
  try {
    await vi.waitFor(() => expect(books.get(current.bookId)!.config).toMatchObject({ creationLoop: { thinking: false } }));
    expect(current.service.advance).toHaveBeenCalledOnce();
    expect(current.writes).toHaveBeenCalledExactlyOnceWith(current.bookId, false);
  } finally { release(); }
});

it("does not swallow workflow recovery failure or resume after the thinking choice is strictly saved", async () => {
  const current = fixture("recover-failed", true), recover = vi.fn(async () => { throw new Error("workflow recovery unavailable"); });
  const controls = createCreationLoopControls(current.service, { projectRoot: "/tmp", broadcast: current.broadcast,
    persistRequestThinking: current.writes, recoverWorkflow: recover });
  await expect(withRequestThinkingOverride(false, () => controls.resume(current.bookId, current.loopId)))
    .rejects.toThrow("workflow recovery unavailable");
  expect(books.get(current.bookId)!.config).toMatchObject({ creationLoop: { thinking: false } });
  expect(current.service.resume).not.toHaveBeenCalled();
  expect(current.service.advance).not.toHaveBeenCalled();
});

it.each([false, true])("the injected writer rejects a book the actor cannot edit before saving thinking=%s", async thinking => {
  const write = vi.fn(), allowed = vi.fn(async () => false);
  const persist = evaluate(persistThinking, server, { canWriteBook: allowed, currentIdentity: () => ({ userId: "owner-a" }),
    updateBookFieldStrict: write, ApiError: class extends Error { constructor(_status: number, _code: string, message: string) { super(message); } },
  });
  await expect(Promise.resolve().then(() => persist("book-b", thinking))).rejects.toThrow("作品不存在或不可编辑");
  expect(allowed).toHaveBeenCalledExactlyOnceWith("book-b", "owner-a");
  expect(write).not.toHaveBeenCalled();
});

it("legacy review verifies the existing driver permission before saving or consuming the waiting step", async () => {
  const current = fixture("review-not-driver", true, "awaiting_review", async () => { throw new Error("current driver required"); });
  await expect(current.invokeRaw("loop_review", false)).rejects.toThrow("current driver required");
  expect(current.writes).not.toHaveBeenCalled();
  expect(current.service.review).not.toHaveBeenCalled();
  expect(current.service.advance).not.toHaveBeenCalled();
});

it("book interaction review verifies driver permission before its existing strict write", async () => {
  const port = (find(server, node => ts.isVariableDeclaration(node) && node.name.getText(server) === "bookInteraction") as ts.VariableDeclaration).initializer as ts.ObjectLiteralExpression;
  const method = port.properties.find(node => ts.isMethodDeclaration(node) && node.name.getText(server) === "execute")!;
  const code = ts.transpileModule(`({${method.getText(server)}}).execute`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const write = vi.fn(), review = vi.fn();
  const execute = runInNewContext(code, { canWriteBook: async () => true, runAsUser: (_owner: string, run: () => unknown) => run(),
    bookWorkspaceRuntime: undefined, assertBookExecutionWritable: async () => {}, currentIdentity: () => ({ userId: "owner" }),
    writersRoomOf: { assertCanDrive: async () => { throw new Error("current driver required"); } },
    updateBookFieldStrict: write, reviewBookWorkflow: review,
  });
  await expect(execute("owner", { binding: { id: "book" }, kind: "confirm", thinking: false, target: { workflowId: "same-workflow", stepId: "outline" } }))
    .rejects.toThrow("current driver required");
  expect(write).not.toHaveBeenCalled();
  expect(review).not.toHaveBeenCalled();
});

it("the existing regenerate tool checks driver permission before strict saving or rejecting the step", async () => {
  const property = find(server, node => ts.isPropertyAssignment(node) && node.name.getText(server) === "regenerate"
    && node.initializer.getText(server).includes("creationLoopRuntime.service.rejectStep")) as ts.PropertyAssignment;
  const write = vi.fn(), reject = vi.fn();
  const regenerate = evaluate(property.initializer, server, { ownerId: "owner", writersRoomOf: { assertCanDrive: async () => { throw new Error("current driver required"); } },
    assertPromptWorkflowOwner: async () => {},
    creationLoopRuntime: { controls: { persistRequestThinking: write }, service: { rejectStep: reject, status: async () => ({}) } },
    advanceInBackground: vi.fn(), loopStatusBroadcast: vi.fn(), root: "/tmp", state: {}, getTianyanEngine: vi.fn(), upsertAgents: vi.fn(),
  });
  await expect(regenerate({ bookId: "book", loopId: "same-workflow", stepId: "outline" })).rejects.toThrow("current driver required");
  expect(write).not.toHaveBeenCalled();
  expect(reject).not.toHaveBeenCalled();
});

it.each(["regenerate", "loop_review"] as const)("%s rejects an unrelated workflow before changing either book's thinking or steps", async entry => {
  const current = fixture(`wrong-loop-${entry}`, true, "awaiting_review"), foreign = fixture(`foreign-${entry}`, true, "awaiting_review");
  const ownBefore = structuredClone(books.get(current.bookId)), foreignBefore = structuredClone(books.get(foreign.bookId));
  const result = await current.invokeRaw(entry, false, foreign.loopId).then(response => ({ response, error: undefined }), error => ({ response: undefined, error }));
  if (entry === "loop_review") expect(result.error).toMatchObject({ message: "作品或创作任务不存在或不可访问" });
  else expect(result.response?.status).toBeGreaterThanOrEqual(400);
  expect(current.writes).not.toHaveBeenCalled();
  expect(current.service.rejectStep).not.toHaveBeenCalled();
  expect(current.service.review).not.toHaveBeenCalled();
  expect(current.service.advance).not.toHaveBeenCalled();
  expect(books.get(current.bookId)).toEqual(ownBefore);
  expect(books.get(foreign.bookId)).toEqual(foreignBefore);
});

it("the regenerate tool rejects book A paired with workflow B before saving or rejecting any step", async () => {
  const current = fixture("tool-book-a", true), foreign = fixture("tool-book-b", true);
  const property = find(server, node => ts.isPropertyAssignment(node) && node.name.getText(server) === "regenerate"
    && node.initializer.getText(server).includes("creationLoopRuntime.service.rejectStep")) as ts.PropertyAssignment;
  const regenerate = evaluate(property.initializer, server, { ownerId: "owner", assertPromptWorkflowOwner, writersRoomOf: undefined,
    creationLoopRuntime: { controls: current.controls, service: current.service }, advanceInBackground: vi.fn(), loopStatusBroadcast: vi.fn(),
    root: "/tmp", state: {}, getTianyanEngine: vi.fn(), upsertAgents: vi.fn(),
  });
  await expect(withRequestThinkingOverride(false, () => regenerate({ bookId: current.bookId, loopId: foreign.loopId, stepId: "outline" })))
    .rejects.toThrow("作品或创作任务不存在或不可访问");
  expect(current.writes).not.toHaveBeenCalled();
  expect(current.service.rejectStep).not.toHaveBeenCalled();
});

it("a direct book interaction review uses command false rather than ambient true and saves it once", async () => {
  const current = fixture("direct-command-false", true, "awaiting_review");
  const port = (find(server, node => ts.isVariableDeclaration(node) && node.name.getText(server) === "bookInteraction") as ts.VariableDeclaration).initializer as ts.ObjectLiteralExpression;
  const method = port.properties.find(node => ts.isMethodDeclaration(node) && node.name.getText(server) === "execute")!;
  const code = ts.transpileModule(`({${method.getText(server)}}).execute`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const execute = runInNewContext(code, { canWriteBook: async () => true, runAsUser: (_owner: string, run: () => unknown) => run(),
    bookWorkspaceRuntime: undefined, assertBookExecutionWritable: async () => {}, currentIdentity: () => ({ userId: "owner" }), writersRoomOf: undefined,
    updateBookFieldStrict: async (id: string, patch: { creationLoop: { thinking: boolean } }) => current.writes(id, patch.creationLoop.thinking),
    reviewBookWorkflow: current.reviewBookWorkflow, withRequestThinkingOverride, requestThinkingOverride,
  });
  await withRequestThinkingOverride(true, () => execute("owner", { binding: { id: current.bookId }, kind: "confirm", thinking: false,
    target: { workflowId: current.loopId, stepId: "outline" } }));
  await vi.waitFor(() => expect(current.seen).toHaveLength(1));
  expect(current.seen).toEqual([{ requested: false, persisted: false }]);
  expect(current.writes).toHaveBeenCalledExactlyOnceWith(current.bookId, false);
});
