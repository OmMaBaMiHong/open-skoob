import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { GeneralAgentError } from "../../../core/src/db/general-agent-events.js";
import { projectBookInteraction } from "./creation-pending-effects.js";

// Exercise the real book action method without booting unrelated server services.
const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function declaration(node: ts.Node): ts.VariableDeclaration | undefined {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "bookInteraction") return node;
  return ts.forEachChild(node, declaration);
}
const port = declaration(source)!.initializer as ts.ObjectLiteralExpression;
const method = port.properties.find(node => ts.isMethodDeclaration(node) && node.name.getText(source) === "execute")!;
const code = ts.transpileModule(`({${method.getText(source)}}).execute`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function bookAction(stepType: "chapter_write" | "outline", status: "paused" | "failed") {
  const stepId = stepType === "chapter_write" ? "chapter_write-13" : stepType;
  const receipt = { workflowId: "workflow", version: 87, currentStepId: stepId, status: "running",
    steps: [{ id: stepId, type: stepType, status: "running" }] };
  const resume = vi.fn(async () => receipt);
  const restartFailedChapter = vi.fn(async () => receipt);
  const withExecutionModel = vi.fn((_owner: string, _model: unknown, run: () => unknown) => run());
  const execute = runInNewContext(code, {
    canWriteBook: async () => true, runAsUser: (_id: string, run: () => unknown) => run(),
    writersRoomOf: undefined,
    bookWorkspaceRuntime: undefined, currentIdentity: () => ({ userId: "owner" }), assertBookExecutionWritable: async () => {},
    GeneralAgentError, projectBookInteraction,
    retryCreationPendingEffects: async () => undefined,
    validateCreationModelSelection: async () => {}, withExecutionModel,
    creationLoopRuntime: { service: { status: async () => ({ status, version: 86, currentStepId: stepId, steps: [
      { id: stepId, type: stepType, status, attempt: 40, error: '503: {"message":"All available accounts exhausted"}' },
    ] }) }, controls: { resume, restartFailedChapter } },
  });
  const target = { workflowId: "workflow", stepId, version: 86 };
  return { resume, restartFailedChapter, withExecutionModel,
    submit: (kind: "retry" | "resume", model?: { service: string; model: string }) => execute("owner", { kind, binding: { kind: "book", id: "book" }, target, model }) };
}

it.each([undefined, { service: "another-provider", model: "another-model" }])("regenerates the failed chapter when its author retries with model %j", async model => {
  const action = bookAction("chapter_write", "failed");
  await expect(action.submit("retry", model)).resolves.toMatchObject({ status: "running",
    target: { workflowId: "workflow", version: 87, stepId: "chapter_write-13" } });
  expect(action.restartFailedChapter).toHaveBeenCalledExactlyOnceWith("book", "workflow", "chapter_write-13", 86);
  expect(action.resume).not.toHaveBeenCalled();
  if (model) expect(action.withExecutionModel).toHaveBeenCalledWith("owner", model, expect.any(Function));
});

it.each([["chapter_write", "paused", "resume"], ["outline", "failed", "retry"]] as const)
("continues a %s step in state %s through its existing action", async (type, state, kind) => {
  const { submit, resume, restartFailedChapter } = bookAction(type, state);
  await expect(submit(kind)).resolves.toMatchObject({ status: "running" });
  expect(resume).toHaveBeenCalledExactlyOnceWith("book", "workflow");
  expect(restartFailedChapter).not.toHaveBeenCalled();
});
