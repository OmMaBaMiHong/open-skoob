import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { AgentCardSchema, resolveBookProfileUid } from "@skoob/core";
import { agentUid, type AgentRecord } from "@skoob/core/db";
import { createBookAgentSync } from "./book-agent-sync.js";
import { projectAgentRecordToGraph } from "./agent-profile-projection.js";

// Exercise the extracted profile service directly; the remaining server/route
// adapters are evaluated without starting a server or loading real engines.
const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
const routeSource = ts.createSourceFile("tianyan-routes.ts", await readFile(new URL("./tianyan-routes.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);

function declaration(node: ts.Node, name: string): ts.VariableDeclaration | undefined {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) return node;
  return ts.forEachChild(node, child => declaration(child, name));
}

function evaluate<T>(initializer: ts.Expression, context: Record<string, unknown>, file = source): T {
  const code = ts.transpileModule(`(${initializer.getText(file)})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return runInNewContext(code, context) as T;
}

const cardsInitializer = declaration(source, "bookAgentCards")!.initializer!;
const ensureGraphInitializer = declaration(source, "ensureKnowledgeGraph")!.initializer!;
const importInitializer = declaration(source, "upsertAgents")!.initializer!;
const deferredInitializer = declaration(source, "persistDeferredPipelineProfiles")!.initializer!;

function callbackFixture(graphId: string | null = "graph-book") {
  const record = {
    uid: "stable-book-agent", name: "New name", origin: "book:book", agentType: "protagonist", tier: "major",
    plotWeight: 90, persona: "Learned persona", bio: "Known history", flowTags: ["growth"],
    appearance: "Known appearance", goal: "Known goal", conflict: "Known conflict", abilities: "Known abilities",
    relationships: "Known relationships", growth: "Known growth",
    profileExtra: { memoryDigest: { version: 1 }, skillAssetIds: ["skill-one"] },
    fieldStates: { goal: "verified" }, sourceAssetRefs: [{ sourceId: "source" }], sourceRevision: "r1",
  };
  const getAgent = vi.fn(async (_uid: string) => record as typeof record | null);
  const scopedBookAgentUid = (bookId:string,uid:unknown)=>resolveBookProfileUid({bookId,uid,graphProfiles:[],readAgent:getAgent});
  const upsertAgent = vi.fn(async (_input: Record<string, unknown>) => record);
  const bindAgentToBook = vi.fn(async () => {});
  const upsertAndBindBookProfile = vi.fn(async (_input: Record<string, unknown>) => record as unknown as AgentRecord);
  const writeAgentProfileToGraph = vi.fn(async () => {});
  const loadBookConfig = vi.fn(async () => ({ tianyanGraphId: graphId ?? undefined }));
  const graph={writeAgentProfileToGraph,readAgentProfiles:vi.fn(async()=>[]),listAgentProfiles:vi.fn(async()=>[])};
  const getTianyanEngine = vi.fn(async () => ({ graphBuilder: graph }));
  const service=createBookAgentSync({
    load:async()=>{
      const config=await loadBookConfig();
      if(!config.tianyanGraphId) return {};
      return {graphId:config.tianyanGraphId,graph:(await getTianyanEngine()).graphBuilder as never};
    },
    store:{get:getAgent as never,read:vi.fn(async()=>[]),list:vi.fn(async()=>[]),save:upsertAndBindBookProfile as never},
  });
  const write=({bookId,name,card}:{bookId:string;name:string;card:Record<string,unknown>})=>service.writeProfile!({bookId,name,card:AgentCardSchema.parse({...card,name})});
  return { record, getAgent, scopedBookAgentUid, upsertAgent, bindAgentToBook, upsertAndBindBookProfile, writeAgentProfileToGraph, getTianyanEngine, loadBookConfig, write };
}

describe("server persona identity boundaries", () => {
  it("resolves only a registered UID belonging to the current book", async () => {
    const fixture = callbackFixture();
    expect(await fixture.scopedBookAgentUid("book", fixture.record.uid)).toBe(fixture.record.uid);
    expect(await fixture.scopedBookAgentUid("book", undefined)).toBeUndefined();
    expect(await fixture.scopedBookAgentUid("book", "")).toBeUndefined();
    expect(await fixture.scopedBookAgentUid("book", 42)).toBeUndefined();
    expect(fixture.getAgent).toHaveBeenCalledExactlyOnceWith(fixture.record.uid);
    fixture.getAgent.mockResolvedValueOnce(null);
    expect(await fixture.scopedBookAgentUid("book", "model-invented-uid")).toBeUndefined();
    fixture.getAgent.mockResolvedValueOnce({ ...fixture.record, origin: "book:another-book" });
    await expect(fixture.scopedBookAgentUid("book", "foreign-agent")).rejects.toThrow("智能体身份与当前作品不一致");
  });

  it.each(["unregistered", "foreign-book"])("rejects a %s callback identity before any registry or graph mutation", async kind => {
    const fixture = callbackFixture();
    fixture.getAgent.mockResolvedValueOnce(kind === "unregistered" ? null : { ...fixture.record, origin: "book:another-book" });
    await expect(fixture.write({ bookId: "book", name: "New name", card: { uid: "untrusted-uid", type: "protagonist" } })).rejects.toThrow("智能体身份");
    expect(fixture.upsertAndBindBookProfile).not.toHaveBeenCalled();
    expect(fixture.upsertAgent).not.toHaveBeenCalled();
    expect(fixture.bindAgentToBook).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).not.toHaveBeenCalled();
  });

  it("keeps one registered UID through a renamed card, PG binding, and graph projection", async () => {
    const fixture = callbackFixture();
    const card = { uid: fixture.record.uid, name: "New name", type: "protagonist", tier: "major", persona: "Learned persona", plot_weight: 90 };
    expect(await fixture.write({ bookId: "book", name: card.name, card })).toEqual({ uid: fixture.record.uid });
    expect(fixture.upsertAndBindBookProfile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookId:"book",uid: fixture.record.uid, name: card.name, origin: "book:book" }));
    expect(fixture.upsertAgent).not.toHaveBeenCalled();
    expect(fixture.bindAgentToBook).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("graph-book", expect.objectContaining({
      uid: fixture.record.uid, name: card.name, profileExtra: fixture.record.profileExtra,
      fieldStates: fixture.record.fieldStates, sourceAssetRefs: fixture.record.sourceAssetRefs, sourceRevision: fixture.record.sourceRevision,
    }));
  });

  it.each([true, false])("returns the saved UID without a graph, including fresh cards (known=%s)", async known => {
    const fixture = callbackFixture(null);
    const card = { ...(known ? { uid: fixture.record.uid } : {}), type: "protagonist" };
    expect(await fixture.write({ bookId: "book", name: "New name", card })).toEqual({ uid: fixture.record.uid });
    expect(fixture.upsertAndBindBookProfile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ bookId:"book",uid: known ? fixture.record.uid : agentUid("book:book","New name"), origin: "book:book" }));
    expect(fixture.upsertAgent).not.toHaveBeenCalled();
    expect(fixture.bindAgentToBook).not.toHaveBeenCalled();
    expect(fixture.getTianyanEngine).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).not.toHaveBeenCalled();
  });

  it("rejects callback projection failure instead of returning a successful identity acknowledgement", async () => {
    const fixture = callbackFixture();
    const failure = new Error("ambiguous graph identity");
    fixture.writeAgentProfileToGraph.mockRejectedValueOnce(failure);
    await expect(fixture.write({ bookId: "book", name: "New name", card: { uid: fixture.record.uid, type: "protagonist" } })).rejects.toBe(failure);
    expect(fixture.upsertAndBindBookProfile).toHaveBeenCalledTimes(1);
    expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("graph-book", expect.objectContaining({ uid: fixture.record.uid }));
  });

  it("does not treat callback book-config read failure as a successful graph-free save", async () => {
    const fixture = callbackFixture();
    const failure = new Error("book config unavailable");
    fixture.loadBookConfig.mockRejectedValueOnce(failure);
    await expect(fixture.write({ bookId: "book", name: "New name", card: { uid: fixture.record.uid, type: "protagonist" } })).rejects.toBe(failure);
    expect(fixture.getTianyanEngine).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).not.toHaveBeenCalled();
  });

  it("returns an empty profile set only when config has no graph, and propagates identity read failures", async () => {
    const loadBookConfig = vi.fn(async () => ({ tianyanGraphId: undefined as string | undefined }));
    const listAgentProfiles = vi.fn(async () => [{ uid: "stored-uid", name: "Name" }]);
    const getTianyanEngine = vi.fn(async () => ({ graphBuilder: { listAgentProfiles } }));
    const service=createBookAgentSync({load:async()=>{
      const config=await loadBookConfig();
      if(!config.tianyanGraphId) return {};
      return {graphId:config.tianyanGraphId,graph:(await getTianyanEngine()).graphBuilder as never};
    }});
    const read = (input:{bookId:string})=>service.listProfiles!(input);
    expect(await read({ bookId: "book" })).toEqual([]);
    expect(getTianyanEngine).not.toHaveBeenCalled();
    const configFailure = new Error("book config unavailable");
    loadBookConfig.mockRejectedValueOnce(configFailure);
    await expect(read({ bookId: "book" })).rejects.toBe(configFailure);
    loadBookConfig.mockResolvedValue({ tianyanGraphId: "graph-book" });
    const graphFailure = new Error("graph unavailable");
    listAgentProfiles.mockRejectedValueOnce(graphFailure);
    await expect(read({ bookId: "book" })).rejects.toBe(graphFailure);
    expect(await read({ bookId: "book" })).toEqual([{ uid: "stored-uid", name: "Name" }]);
    expect(listAgentProfiles).toHaveBeenCalledWith({ graphId: "graph-book" });
  });

  it.each(["model-invented-uid", "stable-book-agent"])("ordinary imports ignore the model UID %s and project the saved registry UID", async modelUid => {
    const fixture = callbackFixture();
    const importAgents = evaluate<(bookId: string, cards: Array<Record<string, unknown>>, source: string) => Promise<void>>(importInitializer, {
      invalidateCatalogResponseCache: vi.fn(),
      AGENT_TYPE_DEFS: [{ typeId: "protagonist", plotWeight: 90 }],
      classifyAgentType: () => ({ agentType: "protagonist", plotParticipation: 90 }),
      upsertAgent: fixture.upsertAgent, bindAgentToBook: fixture.bindAgentToBook,
      scopedBookAgentUid: fixture.scopedBookAgentUid,
      agentAssetMetadata: () => ({}), syncAgentConfigsMd: vi.fn(async () => {}),
      state: { loadBookConfig: fixture.loadBookConfig }, getTianyanEngine: fixture.getTianyanEngine,
      console: { log: vi.fn(), warn: vi.fn() }, Error,
    });
    await importAgents("book", [{ uid: modelUid, name: "Different name", type: "protagonist", persona: "New persona" }], "model-output");
    expect(fixture.upsertAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Different name", origin: "book:book" }));
    expect(fixture.upsertAgent.mock.calls[0]?.[0].uid).toBeUndefined();
    expect(fixture.getAgent).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("graph-book", expect.objectContaining({ uid: fixture.record.uid })));
  });

  it("deferred model profiles ignore supplied UIDs and wait for registry identity before graph projection", async () => {
    const fixture = deferredFixture();
    await fixture.persist("book", "graph-book", { simulationId: "simulation", simDir: "/fixture/simulation" }, fixture.engine);
    expect(fixture.upsertAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "Different name", origin: "book:book", graphId: "graph-book" }));
    expect(fixture.upsertAgent.mock.calls[0]?.[0].uid).toBeUndefined();
    expect(fixture.getAgent).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("graph-book", expect.objectContaining({
      uid:fixture.record.uid,name:fixture.record.name,persona:fixture.record.persona,
      profileExtra:fixture.record.profileExtra,fieldStates:fixture.record.fieldStates,
      sourceAssetRefs:fixture.record.sourceAssetRefs,sourceRevision:fixture.record.sourceRevision,
    }));
    expect(fixture.bindAgentToBook.mock.invocationCallOrder[0]).toBeLessThan(fixture.writeAgentProfileToGraph.mock.invocationCallOrder[0]!);
    expect(fixture.persistBookField).toHaveBeenCalledExactlyOnceWith("book", { tianyanSimDir: "/fixture/simulation" });
    expect(fixture.writeAgentProfileToGraph.mock.invocationCallOrder[0]).toBeLessThan(fixture.persistBookField.mock.invocationCallOrder[0]!);
  });

  it.each(["registry", "graph"])("deferred %s failure is surfaced before declaring persistence complete", async stage => {
    const fixture = deferredFixture();
    const failure = new Error(`${stage} unavailable`);
    if (stage === "registry") fixture.upsertAgent.mockRejectedValueOnce(failure);
    else fixture.writeAgentProfileToGraph.mockRejectedValueOnce(failure);
    await expect(fixture.persist("book", "graph-book", { simulationId: "simulation", simDir: "/fixture/simulation" }, fixture.engine)).rejects.toBe(failure);
    expect(fixture.persistBookField).not.toHaveBeenCalled();
    expect(fixture.log.mock.calls.some(([message]) => String(message).includes("deferred pipeline done"))).toBe(false);
    if (stage === "registry") expect(fixture.writeAgentProfileToGraph).not.toHaveBeenCalled();
  });

  it.each([true, false])("projects the registry UID after profile extras for bound and legacy cards (bound=%s)", async bound => {
    const fixture = callbackFixture();
    const saved = { ...fixture.record, profileExtra: { uid: "extra-forged-uid", skillAssetIds: ["skill-one"] } };
    const listBookCast = vi.fn(async () => bound ? [saved] : []);
    const listAgents = vi.fn(async () => [saved]);
    const read = evaluate<(bookId: string) => Promise<Array<Record<string, unknown>>>>(cardsInitializer, { listBookCast, listAgents });
    expect(await read("book")).toEqual([expect.objectContaining({ uid: fixture.record.uid, skillAssetIds: ["skill-one"], persona: fixture.record.persona })]);
    expect(listBookCast).toHaveBeenCalledExactlyOnceWith("book");
    if (bound) expect(listAgents).not.toHaveBeenCalled();
    else expect(listAgents).toHaveBeenCalledExactlyOnceWith({ origin: "book:book", limit: 500 });
  });

  it("projects persisted cast UIDs when bootstrapping a book graph and persists its ID only after projection", async () => {
    const fixture = callbackFixture();
    const persistBookField = vi.fn(async () => {});
    const createGraph = vi.fn(async () => "created-graph");
    const createRootNode = vi.fn(async () => {});
    const ensure = evaluate<(bookId: string) => Promise<void>>(ensureGraphInitializer, {
      state: { loadBookConfig: async () => ({ title: "Book", genre: "Fantasy" }) },
      listBookCast: async () => [fixture.record], persistBookField,
      getTianyanEngine: async () => ({ graphBuilder: { createGraph, createRootNode, writeAgentProfileToGraph: fixture.writeAgentProfileToGraph } }),
    });
    await ensure("book");
    expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("created-graph", expect.objectContaining({ uid: fixture.record.uid, name: fixture.record.name }));
    expect(persistBookField).toHaveBeenCalledExactlyOnceWith("book", { tianyanGraphId: "created-graph" });
    expect(fixture.writeAgentProfileToGraph.mock.invocationCallOrder[0]).toBeLessThan(persistBookField.mock.invocationCallOrder[0]!);
    fixture.writeAgentProfileToGraph.mockRejectedValueOnce(new Error("ambiguous graph identity"));
    await expect(ensure("book")).rejects.toThrow("ambiguous graph identity");
    expect(persistBookField).toHaveBeenCalledTimes(1);
  });
});

function deferredFixture() {
  const fixture = callbackFixture();
  const persistBookField = vi.fn(async () => {});
  const log = vi.fn();
  const engine = { graphBuilder: { writeAgentProfileToGraph: fixture.writeAgentProfileToGraph } };
  const persist = evaluate<(bookId: string, graphId: string, pipeline: { simulationId: string; simDir: string }, engineInput: typeof engine) => Promise<void>>(deferredInitializer, {
    join: (...parts: string[]) => parts.join("/"), process: { cwd: () => "/fixture" }, existsSync: () => true,
    // 9cc0f25c 起画像目录由 simulationProfilesDirectory() 给（原来是 process.cwd() 拼），沙箱同步补桩。
    simulationProfilesDirectory: () => "/fixture/simulations",
    readFileSync: () => JSON.stringify([{ uid: "stable-book-agent", name: "Different name", persona: "New persona" }]),
    upsertAgent: fixture.upsertAgent, bindAgentToBook: fixture.bindAgentToBook,
    scopedBookAgentUid: fixture.scopedBookAgentUid, agentAssetMetadata: () => ({}),
    syncAgentConfigsMd: vi.fn(async () => {}), pushProfileSummary: vi.fn(async () => {}), persistBookField,
    projectAgentRecordToGraph,
    console: { log, warn: vi.fn() }, Error,
  });
  return { ...fixture, persistBookField, log, engine, persist };
}

function routeHandler(node: ts.Node): ts.ArrowFunction | undefined {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "post" && ts.isStringLiteral(node.arguments[0]!)
    && node.arguments[0].text === "/api/v1/tianyan/graph/:graphId/entity-profile-regen"
    && ts.isArrowFunction(node.arguments[1]!)) return node.arguments[1];
  return ts.forEachChild(node, routeHandler);
}

function regenFixture(matches: Array<Record<string, unknown>>) {
  const executeRead = vi.fn(async () => []).mockResolvedValueOnce(matches.map(props => ({ props })));
  const getNodeRelations = vi.fn(async () => []);
  const writeAgentProfileToGraph = vi.fn(async () => {});
  const evolveCard = vi.fn(async () => ({ uid: "model-forged-uid", name: "New name", persona: "Learned persona", plot_weight: 100 }));
  const handler = evaluate<(context: unknown) => Promise<unknown>>(routeHandler(routeSource)!, {
    platformSampleGate: vi.fn(async () => null), contributionGraphId: vi.fn(async () => "current-origin-graph"),
    getAgentSync: () => ({ evolveCard }),
    engineForRead: async () => ({ neo4j: { executeRead }, graphBuilder: { getNodeRelations, writeAgentProfileToGraph } }),
    console: { error: vi.fn() }, Error,
  }, routeSource);
  const context = {
    req: { param: () => "public-reference", json: async () => ({ name: "New name", uid: "client-forged-uid" }) },
    json: (body: unknown, status = 200) => ({ body, status }),
  };
  return { handler, context, executeRead, getNodeRelations, writeAgentProfileToGraph, evolveCard };
}

describe("manual graph profile regeneration identity", () => {
  it("rejects duplicate names in the current graph before model calls or graph writes", async () => {
    const fixture = regenFixture([{ name: "New name", agent_uid: "one" }, { name: "New name", agent_uid: "two" }]);
    expect(await fixture.handler(fixture.context)).toMatchObject({ status: 409, body: { error: { code: "IDENTITY_CONFLICT" } } });
    expect(fixture.executeRead).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("LIMIT 2"), { graphId: "current-origin-graph", name: "New name" });
    expect(fixture.evolveCard).not.toHaveBeenCalled();
    expect(fixture.getNodeRelations).not.toHaveBeenCalled();
    expect(fixture.writeAgentProfileToGraph).not.toHaveBeenCalled();
  });

  it("uses only the unique stored graph UID and existing graph weight", async () => {
    const fixture = regenFixture([{ name: "New name", agent_uid: "stored-uid", plot_weight: 42, persona: "Existing persona" }]);
    expect(await fixture.handler(fixture.context)).toEqual({ status: 200, body: { regenerated: true } });
    expect(fixture.writeAgentProfileToGraph).toHaveBeenCalledExactlyOnceWith("current-origin-graph", expect.objectContaining({ uid: "stored-uid", name: "New name", plotWeight: 42, persona: "Learned persona" }));
    expect(fixture.evolveCard).toHaveBeenCalledExactlyOnceWith("current-origin-graph", expect.objectContaining({ name: "New name", plot_weight: 42 }), "");
  });
});
