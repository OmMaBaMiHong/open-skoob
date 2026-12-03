import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it } from "vitest";
import { buildCreationLoopPlan } from "../../../core/src/creation-loop/model.js";
import { requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";
import { executeAgentInteraction } from "./general-agent/interaction.js";
import { workflowInteraction } from "@skoob/core/general-agent";
import { projectBookInteraction } from "./creation-pending-effects.js";

// Execute the actual server call arguments without loading services or database setup.
const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function calls(node: ts.Node, name: string): ts.CallExpression[] {
  return [ ...(ts.isCallExpression(node) && node.expression.getText(source) === name ? [node] : []),
    ...node.getChildren(source).flatMap(child => calls(child, name)) ];
}
const starts = calls(source, "creationLoopRuntime.service.start");
const initial = starts.find(call => call.arguments[0]?.getText(source).includes("bookId: orchestratedBookId"))!.arguments[0]!;
const restore = starts.find(call => call.arguments[0]?.getText(source).includes("cfg.platform"))!.arguments[0]!;
const starting = calls(source, "persistCreationLoop").find(call => call.arguments[0]?.getText(source) === "pendingBookId"
  && call.arguments[1]?.getText(source).includes('status: "starting"'))!.arguments[1]!;
function argument(node: ts.Node, values: Record<string, unknown> = {}) {
  const code = ts.transpileModule(`(${node.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(code, {
    loopId: "creation-thinking", orchestratedBookId: "book", bookId: "book", instruction: "原有创作要求",
    createBook: { platform: "qidian", language: "zh", targetChapters: 30, chapterWordCount: 2000, title: "原有作品" },
    surfaceLanguage: "zh", templateIds: [], creationPromptRefs: [], requestedApprovalPolicy: "review", approvalPolicy: "review",
    creationStrategy: "fast", initializationModel: { service: "selected", model: "selected" }, bookSession: { sessionId: "session" },
    generateTitleCandidates: undefined, preOutlineSimulation: undefined, preVolumeSimulation: undefined, postStepSimulation: undefined,
    preChapterSimulation: undefined, tianyanGraphId: undefined, tianyanSimDir: undefined, reqThinking: undefined,
    selectedPromptReferences: () => [], cfg: { platform: "qidian", language: "zh", title: "原有作品", genre: "悬疑", targetChapters: 30, chapterWordCount: 2000 },
    loop: { instruction: "原有创作要求", strategy: "fast" }, ...values,
    requestThinkingOverride: () => undefined,
  });
}

it.each([false, true])("persists create_book thinking=%s in every serializable generation step", thinking => {
  const input = argument(initial, { reqThinking: thinking, creationThinking: thinking });
  const plan = JSON.parse(JSON.stringify(buildCreationLoopPlan(input)));
  expect(plan.steps.filter((step: { type: string }) => step.type !== "anchor")).toHaveLength(6);
  for (const step of plan.steps.filter((step: { type: string }) => step.type !== "anchor")) expect(step.input.thinking).toBe(thinking);
  expect(argument(starting, { reqThinking: thinking, creationThinking: thinking }).thinking).toBe(thinking);
});

it.each([false, true])("restores the same optional thinking=%s from persisted task config when rebuilding a missing workflow", thinking => {
  const input = argument(restore, { loop: { instruction: "原有创作要求", strategy: "fast", thinking } });
  const plan = JSON.parse(JSON.stringify(buildCreationLoopPlan(input)));
  for (const step of plan.steps.filter((step: { type: string }) => step.type !== "anchor")) expect(step.input.thinking).toBe(thinking);
});

it("does not invent a thinking default for an old request or task", () => {
  const initialInput = argument(initial, { creationThinking: undefined });
  const restoredInput = argument(restore);
  for (const input of [initialInput, restoredInput]) {
    const plan = JSON.parse(JSON.stringify(buildCreationLoopPlan(input)));
    expect(plan.steps.every((step: { input: object }) => !Object.hasOwn(step.input, "thinking"))).toBe(true);
  }
});

it.each([false, true])("saves command thinking=%s on the existing book task without changing its workflow or partial draft", async thinking => {
  function declaration(node: ts.Node): ts.VariableDeclaration | undefined {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "bookInteraction") return node;
    return ts.forEachChild(node, declaration);
  }
  const port = declaration(source)!.initializer as ts.ObjectLiteralExpression;
  const method = port.properties.find(node => ts.isMethodDeclaration(node) && node.name.getText(source) === "execute")!;
  const code = ts.transpileModule(`({${method.getText(source)}}).execute`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let saved = { thinking: !thinking, loopId: "same-workflow", status: "paused" };
  const partial = "已经保存的1752字草稿";
  const routes = ts.createSourceFile("creation-loop-routes.ts", await readFile(new URL("./creation-loop-routes.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
  function controlsDeclaration(node: ts.Node): ts.FunctionDeclaration | undefined {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "createCreationLoopControls") return node;
    return ts.forEachChild(node, controlsDeclaration);
  }
  const controlsCode = ts.transpileModule(`(${controlsDeclaration(routes)!.getText(routes).replace(/^export /, "")})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const updateBookFieldStrict = async (_book: string, patch: { creationLoop: { thinking: boolean } }) => { saved = { ...saved, ...patch.creationLoop }; };
  const controls = runInNewContext(controlsCode, { requestThinkingOverride, inFlightAdvances: new Map(), advanceInBackground: () => {} })(
    { resume: async () => {
      expect(requestThinkingOverride()).toBe(thinking);
      return { workflowId: "same-workflow", status: "running", version: 2, currentStepId: "worldview",
        steps: [{ id: "worldview", type: "worldview" }] };
    } },
    { projectRoot: "/tmp", broadcast: () => {}, persistRequestThinking: (bookId: string, requested: boolean) => updateBookFieldStrict(bookId, { creationLoop: { thinking: requested } }),
      recoverWorkflow: async () => { expect(saved.thinking).toBe(thinking); } },
  );
  const execute = runInNewContext(code, { canWriteBook: async () => true, runAsUser: (_owner: string, run: () => unknown) => run(),
    bookWorkspaceRuntime: undefined, assertBookExecutionWritable: async () => {}, ensureLoopWorkflow: async () => {},
    currentIdentity: () => ({ userId: "owner" }),
    updateBookFieldStrict, projectBookInteraction,
    creationLoopRuntime: { controls },
  });
  const binding = { kind: "book" as const, id: "same-book" };
  const snapshot = workflowInteraction(binding, { workflowId: "same-workflow", version: 1, status: "paused", currentStepId: "worldview" }, "世界观");
  await executeAgentInteraction({ book: { read: async () => snapshot, execute } }, "owner", {
    requestId: "resume-current", binding, kind: "resume", target: snapshot.target!, thinking,
  });
  expect(saved).toEqual({ thinking, loopId: "same-workflow", status: "paused" });
  expect(partial).toBe("已经保存的1752字草稿");
});

it.each([false, true])("carries explicit thinking=%s into the background runner when the request scope has ended", async thinking => {
  function named(node: ts.Node): ts.FunctionDeclaration | undefined {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "advanceInBackground") return node;
    return ts.forEachChild(node, named);
  }
  const routes = ts.createSourceFile("creation-loop-routes.ts", await readFile(new URL("./creation-loop-routes.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
  const body = named(routes)!;
  const statements: ts.VariableStatement[] = [];
  function collect(node: ts.Node) {
    if (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => ["requestedThinking", "advanced"].includes(d.name.getText(routes)))) statements.push(node);
    ts.forEachChild(node, collect);
  }
  collect(body);
  const code = ts.transpileModule(`(async()=>{${statements.map(node => node.getText(routes)).join("\n")} return advanced;})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const restored = await runInNewContext(code, { loopId: "same-workflow", requestThinkingOverride: () => thinking, withRequestThinkingOverride,
    stopAfterConfirmedStepId: undefined,
    service: { advance: async () => ({ thinking: requestThinkingOverride() }) }, bgAbort: new AbortController(), defaultAdvanceGuard: () => ({}), autoReview: false,
  });
  expect(restored.thinking).toBe(thinking);
});

it.each([false, true])("General existing-book continuation saves frozen request thinking=%s when ambient selection is opposite", async thinking => {
  function existingBranch(node: ts.Node): ts.IfStatement | undefined {
    if (ts.isIfStatement(node) && node.expression.getText(source) === "existing"
      && node.thenStatement.getText(source).includes("existing.config.generalAgentOrigin")) return node;
    return ts.forEachChild(node, existingBranch);
  }
  const block = existingBranch(source)!.thenStatement;
  const code = ts.transpileModule(`(async()=>${block.getText(source)})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let persisted: boolean | undefined;
  await runInNewContext(code, { bookId: "existing-book", request: { ownerId: "owner", digest: "same-origin", sessionId: "same-session", thinking },
    existing: { ownerUserId: "owner", config: { generalAgentOrigin: { digest: "same-origin", sessionId: "same-session" } } },
    requestThinkingOverride: () => !thinking,
    creationLoopRuntime: { controls: { persistRequestThinking: () => { throw new Error("ambient thinking must not replace frozen request"); } } },
    writeBookCreationThinking: async (_id: string, value: boolean) => { persisted = value; return true; },
  });
  expect(persisted).toBe(thinking);
});
