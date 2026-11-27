import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
// 治理 P2-2：创作回退梯策略族物理迁至模型调度器，结构测试从新模块抠函数体。
const resolverSource = ts.createSourceFile("model-resolver.ts", await readFile(new URL("./llm/model-resolver.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
const observeExecutionSpan = (_phase: string, _details: unknown, execute: () => unknown) => execute();

it.each(["general-existing-source", "ordinary-source", "existing-book"])("deconstruction %s uses the current execution resolver instead of historical or bulk models", async sourceId => {
  function findResolver(node: ts.Node): ts.PropertyAssignment | undefined {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "resolveLLM"
      && ts.isArrowFunction(node.initializer) && node.initializer.parameters[0]?.name.getText(source) === "sourceId") return node;
    return ts.forEachChild(node, findResolver);
  }
  const property = findResolver(source)!;
  const code = ts.transpileModule(`(${property.initializer.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const oldResolve = vi.fn(async () => { throw new Error("historical model A must not be resolved"); });
  const chosen = { client: { service: "new-provider" }, model: { id: "selected-B" } };
  const resolveCreationLLM = vi.fn(async () => chosen);
  const cfg = { llm: { service: "old-provider", model: "removed-A" } };
  const resolve = runInNewContext(code, {
    root: "/fixture", readSourceRow: async () => ({ ownerUserId: "owner" }), readUser: async () => ({ id: "owner", status: "active" }),
    GeneralAgentStore: class { readExternalExecutionModel = oldResolve; }, requirePool: () => ({}),
    loadProjectConfig: async () => cfg, resolveCreationLLM, resolveGeneralModel: oldResolve, resolveAgentLLM: oldResolve,
    resolveConfiguredServiceEntry: oldResolve, getRuntimeContext: () => ({ getModels: async () => ({ service: "old", bulkModel: "bulk-A" }) }), loadRawConfig: oldResolve,
  });
  expect(await resolve(sourceId)).toEqual({ client: chosen.client, model: "selected-B" });
  expect(resolveCreationLLM).toHaveBeenCalledExactlyOnceWith("/fixture", cfg);
  expect(oldResolve).not.toHaveBeenCalled();
});
function find(node: ts.Node, name: string): ts.VariableDeclaration | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) return node;
  return ts.forEachChild(node, child => find(child, name));
}

it.each(["creationFoundation", "creationCycleAgent"])("%s uses the current user default instead of the deleted book binding", async (name) => {
  const declaration = find(source, name)!;
  const loader = find(declaration, "load")!;
  const code = ts.transpileModule(`(${loader.initializer!.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const chosen = { client: { service: "gaotk" }, model: { id: "current-default" } };
  const resolveCreationLLM = vi.fn(async () => chosen);
  const oldResolve = vi.fn(async () => { throw new Error("deleted book service was used"); });
  class Agent { constructor(readonly options: Record<string, unknown>) {} }
  const load = runInNewContext(code, {
    root: "/fixture", resolveCreationLLM, resolveAgentLLM: oldResolve, observeExecutionSpan,
    state: { loadBookConfig: async () => ({ creationLoop: { service: "custom:deleted", model: "old-model" } }) },
    loadCurrentProjectConfig: async () => ({ llm: { service: "gaotk", model: "current-default" } }),
    ensureKnowledgeGraph: async () => {}, resolveBookTemplateIds: async () => [], loadSelectedCreationTemplates: async () => [],
    createSkillRegistry: () => ({}), CreationFoundationAgent: Agent, CreationCycleAgent: Agent,
    tianwangRetrieval: { createRetriever: vi.fn() },
    // A4 起 cycle/foundation 装配 webResearch 端口；沙箱上下文同步补桩。
    createWebResearchPort: vi.fn(() => ({ search: vi.fn(), fetch: vi.fn() })),
    // 31b914c7 起 cycle 装配参考书专家团工具（generalExpertTeams.capabilities + 书的生产参考）；沙箱同步补桩。
    generalExpertTeams: { capabilities: () => [] }, readBookProductionReferences: async () => [],
    currentIdentity: () => ({ userId: "owner" }), process: { env: {} },
    console, broadcast: vi.fn(),
  });
  const first = await load("old-book", { signal: new AbortController().signal });
  expect(first.options.model).toBe("current-default");
  chosen.model.id = "changed-default";
  expect((await load("old-book", { signal: new AbortController().signal })).options.model).toBe("changed-default");
  expect(oldResolve).not.toHaveBeenCalled();
  expect(resolveCreationLLM).toHaveBeenCalledTimes(2);
});

function cycleLoaderFixture(flag = "1") {
  const loader = find(find(source, "creationCycleAgent")!, "load")!;
  const code = ts.transpileModule(`(${loader.initializer!.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const selected = { client: { service: "gaotk" }, model: { id: "deepseek-flash" }, apiKey: "fixture-key" };
  const nativeModel = { id: "deepseek-flash", api: "openai-completions" };
  const port = { collect: vi.fn() };
  const createReviewEvidencePort = vi.fn((_options: Record<string, unknown>) => port);
  const readUser = vi.fn(async () => ({ status: "active" }));
  const assertPromptWorkflowOwner = vi.fn(async () => {});
  const status = vi.fn(async () => ({ status: "running", currentStepId: "write-1", steps: [{ id: "write-1", status: "running", attempt: 2 }] }));
  const nativeModelFromSelected = vi.fn(() => nativeModel);
  const service = {};
  class Agent { constructor(readonly options: Record<string, unknown>, readonly ports: Record<string, unknown>) {} }
  const load = runInNewContext(code, {
    root: "/fixture", resolveCreationLLM: async () => selected, loadCurrentProjectConfig: async () => ({}), observeExecutionSpan,
    ensureKnowledgeGraph: async () => {}, currentIdentity: () => ({ userId: "owner" }),
    process: { env: { SKOOB_AGENT_CREATION_REVIEW_VERSION: flag } }, createReviewEvidencePort, nativeModelFromSelected,
    // A4 起 cycle 装配 webResearch 端口；沙箱上下文同步补桩。
    createWebResearchPort: vi.fn(() => ({ search: vi.fn(), fetch: vi.fn() })),
    // 31b914c7 起 cycle 装配参考书专家团工具；沙箱同步补桩。
    generalExpertTeams: { capabilities: () => [] }, readBookProductionReferences: async () => [],
    delegationService: service, readUser, assertPromptWorkflowOwner, creationLoopRuntime: { service: { status } },
    CreationCycleAgent: Agent, tianwangRetrieval: { createRetriever: vi.fn() }, console, Error,
  });
  const execution = { workflowId: "workflow", stepId: "write-1", attempt: 2 };
  const request = { signal: new AbortController().signal, parentExecution: execution };
  return { load, selected, nativeModel, port, createReviewEvidencePort, nativeModelFromSelected, readUser,
    assertPromptWorkflowOwner, status, service, execution, request };
}

it("keeps the original creation model and omits evidence collection until the quality gate is enabled", async () => {
  const fixture = cycleLoaderFixture("");
  const agent = await fixture.load("book", fixture.request);
  expect(agent.options.client).toBe(fixture.selected.client);
  expect(agent.options.model).toBe("deepseek-flash");
  expect(agent.ports.reviewEvidencePort).toBeUndefined();
  expect(fixture.createReviewEvidencePort).not.toHaveBeenCalled();
});

it("binds review evidence to the exact original model and rechecks the current owned workflow attempt", async () => {
  const fixture = cycleLoaderFixture();
  const agent = await fixture.load("book", fixture.request);
  expect(agent.ports.reviewEvidencePort).toBe(fixture.port);
  const options = fixture.createReviewEvidencePort.mock.calls[0]?.[0] as unknown as { assertActive(execution: typeof fixture.execution): Promise<void> };
  expect(options).toMatchObject({ ownerId: "owner", bookId: "book", service: fixture.service,
    selected: { service: "gaotk", model: fixture.nativeModel, apiKey: "fixture-key" } });
  expect(fixture.nativeModelFromSelected).toHaveBeenCalledWith(fixture.selected.model);
  await options.assertActive(fixture.execution);
  expect(fixture.readUser).toHaveBeenCalledWith("owner");
  expect(fixture.assertPromptWorkflowOwner).toHaveBeenCalledWith({ ownerId: "owner", bookId: "book", loopId: "workflow" });
  fixture.status.mockResolvedValueOnce({ status: "running", currentStepId: "other", steps: [{ id: "write-1", status: "running", attempt: 2 }] });
  await expect(options.assertActive(fixture.execution)).rejects.toThrow("SUBTASK_PARENT_UNAVAILABLE");
  fixture.status.mockResolvedValueOnce({ status: "running", currentStepId: "write-1", steps: [{ id: "write-1", status: "running", attempt: 3 }] });
  await expect(options.assertActive(fixture.execution)).rejects.toThrow("SUBTASK_PARENT_UNAVAILABLE");
  fixture.assertPromptWorkflowOwner.mockRejectedValueOnce(new Error("ownership changed"));
  await expect(options.assertActive(fixture.execution)).rejects.toThrow("ownership changed");
});

it("does not schedule unbound creation requests or change models when native evidence is unsupported", async () => {
  const fixture = cycleLoaderFixture();
  expect((await fixture.load("book", { signal: fixture.request.signal })).ports.reviewEvidencePort).toBeUndefined();
  expect(fixture.createReviewEvidencePort).not.toHaveBeenCalled();
  fixture.nativeModelFromSelected.mockImplementationOnce(() => { throw new Error("SUBTASK_MODEL_API_UNSUPPORTED"); });
  const agent = await fixture.load("book", fixture.request);
  const result = await agent.ports.reviewEvidencePort.collect();
  expect(result.reviews).toEqual([
    { specialist: "character-timeline", status: "failed", missing: ["SUBTASK_MODEL_API_UNSUPPORTED"] },
    { specialist: "hooks-outline", status: "failed", missing: ["SUBTASK_MODEL_API_UNSUPPORTED"] },
  ]);
  expect(agent.options.client).toBe(fixture.selected.client);
  expect(agent.options.model).toBe("deepseek-flash");
  expect(fixture.createReviewEvidencePort).not.toHaveBeenCalled();
});

function namedFunction(node: ts.Node, name: string): ts.FunctionDeclaration | undefined {
  if (ts.isFunctionDeclaration(node) && node.name?.text === name) return node;
  return ts.forEachChild(node, child => namedFunction(child, name));
}
it("a removed custom service fails before creating a client or calling a fallback", async () => {
  const fn = namedFunction(resolverSource, "resolveAgentLLM")!;
  const code = ts.transpileModule(`(${fn.getText(resolverSource).replace(/^export\s+/u, "")})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const createLLMClient = vi.fn(); const resolveGeneralModel = vi.fn();
  class GeneralAgentError extends Error { constructor(readonly code: string, message: string) { super(message); } }
  const resolve = runInNewContext(code, { resolveConfiguredServiceEntry: async () => undefined,
    isCustomServiceId: (s: string) => s.startsWith("custom:"), GeneralAgentError, createLLMClient, resolveGeneralModel });
  await expect(resolve("/fixture", { llm: {} }, "custom:deleted", "deepseek-flash", false)).rejects.toMatchObject({ code: "MODEL_SERVICE_REMOVED" });
  expect(createLLMClient).not.toHaveBeenCalled(); expect(resolveGeneralModel).not.toHaveBeenCalled();
});
it("saving progress discards obsolete book model pins without losing checkpoints", async () => {
  const fn = namedFunction(source, "createLoopStatusPersister")!;
  const code = ts.transpileModule(`(${fn.getText(source)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const saveBookConfig = vi.fn(async () => {});
  const factory = runInNewContext(code, { console });
  const persister = factory({ loadBookConfig: async () => ({ id: "book", title: "Keep", creationLoop: { loopId: "loop", service: "old", model: "old", strategy: "fast", instruction: "keep" } }), saveBookConfig });
  await persister.persistCreationLoop("book", { status: "failed" });
  expect(saveBookConfig).toHaveBeenCalledWith("book", expect.objectContaining({ title: "Keep", creationLoop: { loopId: "loop", strategy: "fast", instruction: "keep", status: "failed", updatedAt: expect.any(Number) } }));
});

it("does not resurrect deleted user services from the server project file", async () => {
  const fn = namedFunction(resolverSource, "loadUserModelConfigView")!;
  const code = ts.transpileModule(`(${fn.getText(resolverSource).replace(/^export\s+/u, "")})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const load = runInNewContext(code, { loadRawConfig: async () => ({ llm: { service: "custom:old", defaultModel: "gpt-old", services: [{ service: "custom", name: "old", baseUrl: "https://old.invalid" }] } }),
    currentIdentity: () => ({ userId: "owner" }), readUserModelConfig: async () => ({ serviceKey: null, defaultModel: null, services: [] }), normalizeServiceConfig: (value: unknown) => value });
  expect(await load("/fixture")).toMatchObject({ llm: { service: null, defaultModel: null, services: [] } });
});
