import { randomUUID } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { GeneralAgentStore, requirePool, type GeneralExternalTask } from "@skoob/core/db";
import { buildCreationLoopPlan, UnifiedBookSkillSchema, type AgentMessageInput, type WorkflowSnapshot } from "@skoob/core";
import { continueConfirmedNovelIntent, GeneralCreationTools, type GeneralCreationPorts, type GeneralCreationRequest } from "./creation-tools.js";

let store: GeneralAgentStore;
beforeAll(() => {
  expect(new URL(process.env.SKOOB_DATABASE_URL!).searchParams.get("options")).toContain("search_path=");
  store = new GeneralAgentStore(requirePool());
});
async function fixture(strategy: AgentMessageInput["creationStrategy"] = "fast") {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const input: AgentMessageInput = { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "创建一部雨桥悬疑小说" }], model: { service: "fixture", model: "chosen-model:free" },
    selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: strategy };
  const { runId } = await store.submitMessage(owner, input); const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  let snapshot: WorkflowSnapshot | null = null;
  const requests: GeneralCreationRequest[] = [];
  const ports: GeneralCreationPorts = { authorize: vi.fn(async () => undefined), start: vi.fn(async request => {
    requests.push(request);
    snapshot = { id: request.workflowId, status: "awaiting_review", currentStepId: "worldview", steps: [{ id: "worldview", status: "awaiting_review", output: { content: "真实端口产出的世界观" } }] } as unknown as WorkflowSnapshot;
  }), status: vi.fn(async () => snapshot), stop: vi.fn(async () => ({ ...snapshot, status: "cancelled" }) as WorkflowSnapshot) };
  const tools = new GeneralCreationTools(store, ports);
  return { owner, input, lease, tools, ports, requests, snapshot: (next: WorkflowSnapshot | null) => { snapshot = next; } };
}
async function propose(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await f.tools.capabilities(f.lease, f.input)[0]!.tool.execute("proposal", { title: "雨桥", genre: "悬疑", instruction: "围绕北岸九灯的失踪案创作十章小说", targetChapters: 10 });
  return result.details as { questionId: string; revision: number; action: { proposalId: string } };
}
async function approve(f: Awaited<ReturnType<typeof fixture>>) {
  const proposal = await propose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision, { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认意图并开始创作" }] }, 0);
  return proposal.action.proposalId;
}
async function start(f: Awaited<ReturnType<typeof fixture>>, proposalId: string) {
  const tool = f.tools.capabilities(f.lease, f.input)[1]!.tool;
  const call = await store.prepareTool(f.lease, { stepKey: "create", tool: tool.name, input: { proposalId }, sideEffect: true });
  await store.startTool(f.lease, call.id);
  return tool.execute("create", { proposalId });
}

it("proposes a real confirmation card without creating a book and refuses an invented approval", async () => {
  const f = await fixture(); const proposal = await propose(f);
  expect(f.ports.start).not.toHaveBeenCalled();
  expect((await store.readSnapshot(f.owner, f.input.sessionId)).events.some(e => e.type === "question" && e.payload.action?.proposalId === proposal.action.proposalId)).toBe(true);
  await expect(start(f, proposal.action.proposalId)).rejects.toMatchObject({ code: "ACTION_NOT_CONFIRMED" });
  expect(f.ports.start).not.toHaveBeenCalled();
});

it("carries selected graph-only references through confirmation into the creation request", async () => {
  const f = await fixture();
  f.input = { ...f.input, capabilityRefs: [{kind:"book-team",id:"graph-one"},{kind:"book-team",id:"graph-two"}] };
  const proposalId = await approve(f);
  await start(f, proposalId);
  expect(f.requests[0]?.intent.referenceBookIds).toEqual(["graph-one", "graph-two"]);
});

it("accepts an initial idea with provisional details and keeps supplied scope when updating the card", async () => {
  const f = await fixture();
  const tool = f.tools.capabilities(f.lease, f.input)[0]!.tool;
  const first = await tool.execute("first-idea", { title: "仙侠新书（暂名）", genre: "仙侠", instruction: "类似仙逆的冷硬隐忍风格；主角与设定待定。" });
  expect(first.details).toMatchObject({ status: "waiting_user", action: { intent: {
    title: "仙侠新书（暂名）", platform: "qidian", targetChapters: 500, chapterWordCount: 2000, templateIds: [],
  } } });
  const question = first.details as { questionId: string; revision: number };
  await store.answerQuestion(f.owner, f.lease.id, question.questionId, question.revision, { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "改成番茄，300章，每章2500字" }] }, 1);
  const updated = await tool.execute("revised-idea", { title: "仙侠新书（暂名）", genre: "仙侠", instruction: "原罪掠夺型，参考仙逆风格，尚未选择母本。", platform: "tomato", targetChapters: 300, chapterWordCount: 2500 });
  expect(updated.details).toMatchObject({ status: "waiting_user", action: { intent: {
    platform: "tomato", targetChapters: 300, chapterWordCount: 2500, templateIds: [], model: f.input.model,
  } } });
  expect(f.ports.start).not.toHaveBeenCalled();
});

it("applies chat approval when a fresh Plan has no current step, without approving later stages", async () => {
  let snapshot = { status: "queued", currentStepId: null, steps: [{ id: "intent", status: "pending" }] } as unknown as WorkflowSnapshot;
  const service = {
    status: vi.fn(async () => snapshot),
    runNext: vi.fn(async () => snapshot = { ...snapshot, status: "awaiting_review", currentStepId: "intent" }),
    review: vi.fn(async () => snapshot = { ...snapshot, status: "running", currentStepId: null }),
  };
  const active = vi.fn(async () => undefined);
  expect(await continueConfirmedNovelIntent(service, "same-plan", active)).toMatchObject({ status: "running" });
  expect(service.runNext).toHaveBeenCalledWith("same-plan");
  expect(service.review).toHaveBeenCalledWith("same-plan", "intent", { decision: "confirm" });
  snapshot = { ...snapshot, status: "awaiting_review", currentStepId: "worldview" };
  await continueConfirmedNovelIntent(service, "same-plan", active);
  expect(service.review).toHaveBeenCalledTimes(1);
  expect(service.runNext).toHaveBeenCalledTimes(1);
});

it("keeps observing an approved intent while another initializer still owns dispatch", async () => {
  const f = await fixture();
  await start(f, await approve(f));
  f.snapshot({ status: "awaiting_review", currentStepId: "intent", steps: [] } as unknown as WorkflowSnapshot);
  f.ports.start = vi.fn(async () => undefined);
  const run = await store.readRun(f.lease);
  const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  expect(await f.tools.observe(run, task)).toMatchObject({ state: "running" });
  expect(f.ports.start).toHaveBeenCalledTimes(1);
  f.snapshot({ status: "awaiting_review", currentStepId: "worldview", steps: [] } as unknown as WorkflowSnapshot);
  expect(await f.tools.observe(run, task)).toMatchObject({ state: "succeeded" });
});

it("pins the conversation mode and returns the created book without reopening intent", async () => {
  const f = await fixture(); f.input.creationMode = "conversation";
  const proposalId = await approve(f);
  const result = await start(f, proposalId);
  expect(f.requests[0]!.intent.creationMode).toBe("conversation");
  expect(result.details).toMatchObject({ destination: { kind: "creation", bookId: f.requests[0]!.bookId, mode: "conversation" } });
});

it("creates separate same-title novels for two owners and keeps their sessions private", async () => {
  const first = await fixture(), second = await fixture();
  await start(first, await approve(first));
  await start(second, await approve(second));
  expect(first.requests[0]!.intent.title).toBe(second.requests[0]!.intent.title);
  expect(first.requests[0]!.bookId).not.toBe(second.requests[0]!.bookId);
  expect(first.requests[0]!.workflowId).not.toBe(second.requests[0]!.workflowId);
  expect(first.requests[0]!.ownerId).toBe(first.owner);
  expect(second.requests[0]!.ownerId).toBe(second.owner);
  await expect(store.readSnapshot(first.owner, second.input.sessionId)).rejects.toMatchObject({ httpStatus: 404 });
  await expect(store.readSnapshot(second.owner, first.input.sessionId)).rejects.toMatchObject({ httpStatus: 404 });
});

it.each(["fast", "simulate"] as const)("passes the confirmed %s strategy and original model into the same six-master plan", async strategy => {
  const f = await fixture(strategy); const proposalId = await approve(f);
  const result = await start(f, proposalId);
  expect(result.details).toMatchObject({ status: "waiting_external", workflowId: expect.stringContaining("general-creation-") });
  const request = f.requests[0]!;
  expect(request.intent.strategy).toBe(strategy); expect(request.intent.model).toEqual(f.input.model);
  expect(request.sessionId).toBe(f.input.sessionId);
  const plan = buildCreationLoopPlan({ loopId: request.workflowId, bookId: request.bookId, ...request.intent, inspiration: request.intent.instruction,
    genreId: request.intent.genre, style: "克制、具象", approvalPolicy: "review", intentCard: { title: request.intent.title, instruction: request.intent.instruction } });
  expect(plan.steps.slice(0, 6).map(step => step.type)).toEqual(["intent", "worldview", "title_synopsis", "outline", "chapter_plan", "chapter_write"]);
  expect(plan.steps.every(step => step.type === "anchor" || step.input.strategy === strategy)).toBe(true);
  const run = await store.readRun(f.lease); const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  const observed = await f.tools.observe(run, task);
  expect(observed?.receipt?.details).toMatchObject({ status: "awaiting_review", bookId: request.bookId, workbenchUrl: `/workbench/${request.bookId}` });
  expect((await requirePool().query("SELECT session_kind,book_id FROM agent_session WHERE slug=$1 AND owner_user_id=$2", [f.input.sessionId, f.owner])).rows[0]).toMatchObject({ session_kind: "general", book_id: null });
});

it("checks current membership before dispatch and does not silently downgrade simulation", async () => {
  const f = await fixture("simulate"); const proposalId = await approve(f);
  f.ports.authorize = vi.fn(async () => { throw new Error("MEMBER_REQUIRED"); });
  await expect(start(f, proposalId)).rejects.toThrow("MEMBER_REQUIRED");
  expect(f.ports.start).not.toHaveBeenCalled();
  expect((await store.readRun(f.lease)).checkpoint.externalTasks).toBeUndefined();
});

it("recovers the original confirmed workflow identity after dispatch but before its receipt", async () => {
  const f = await fixture(); const proposalId = await approve(f); await start(f, proposalId);
  f.snapshot(null);
  const run = await store.readRun(f.lease); const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  const observation = await f.tools.observe(run, task);
  expect(observation?.state).toBe("succeeded");
  expect(f.requests[1]).toEqual(f.requests[0]);
  expect(new Set(f.requests.map(r => r.bookId)).size).toBe(1);
});

it("stops the actual creation workflow and preserves its workbench link", async () => {
  const f = await fixture(); const proposalId = await approve(f); await start(f, proposalId);
  const run = await store.readRun(f.lease); const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  const observed = await f.tools.observe({ ...run, cancelRequested: true }, task);
  expect(f.ports.stop).toHaveBeenCalledWith(f.owner, task.resourceId, task.externalId);
  expect(observed?.state).toBe("cancelled");
});

it("waits for an active initializer to stop and handles cancellation before a workflow exists", async () => {
  const f = await fixture(); const proposalId = await approve(f); await start(f, proposalId);
  const run = { ...await store.readRun(f.lease), cancelRequested: true };
  const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  f.ports.stop = vi.fn(async () => null);
  expect((await f.tools.observe(run, task))?.state).toBe("running");
  f.ports.stop = vi.fn(async () => ({ status: "not_started" as const }));
  const observed = await f.tools.observe(run, task);
  expect(observed?.state).toBe("cancelled");
  expect(observed?.receipt?.details).toMatchObject({ status: "cancelled", started: false });
  expect(observed?.receipt?.details).not.toHaveProperty("workbenchUrl");
  expect(f.requests).toHaveLength(1);
});

it.each(["guided", "conversation", "film"] as const)("persists a %s page handoff without creating or confirming a book", async mode => {
  const { creationNavigationCapability } = await import("./navigation-tools.js");
  const f = await fixture(); const capability = creationNavigationCapability({ ...f.input, creationMode: mode });
  const call = await store.prepareTool(f.lease, { stepKey: "navigate", tool: capability.tool.name, input: {}, sideEffect: false });
  await store.startTool(f.lease, call.id);
  const receipt = await capability.tool.execute("navigate", { instruction: "写一本雨桥悬疑小说" });
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt });
  const snapshot = await store.readSnapshot(f.owner, f.input.sessionId);
  expect(snapshot.events.find(event => event.type === "tool" && event.payload.status === "succeeded")).toMatchObject({ payload: { destination: {
    kind: "creation", mode, instruction: "写一本雨桥悬疑小说", messageId: f.input.messageId,
  } } });
  expect(snapshot.events.some(event => event.type === "question")).toBe(false);
  expect(f.ports.start).not.toHaveBeenCalled();
});

it("persists the resolved mother-book ID in a text-reference handoff", async () => {
  const { creationNavigationCapability } = await import("./navigation-tools.js");
  const f = await fixture();
  const resolve = vi.fn(async () => [{ skillId: "novel-source-real-revision", graphId: "private-graph", sourceBookId: "source-real", title: "母本", revision: "a".repeat(64) }]);
  const capability = creationNavigationCapability({ ...f.input, creationMode: "guided" }, resolve);
  const call = await store.prepareTool(f.lease, { stepKey: "navigate-mother", tool: capability.tool.name, input: {}, sideEffect: false });
  await store.startTool(f.lease, call.id);
  const receipt = await capability.tool.execute("navigate-mother", { instruction: "参考母本写同人", sourceBookIds: ["private-graph"] });
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt });
  expect(resolve).toHaveBeenCalledWith(["private-graph"]);
  const snapshot = await store.readSnapshot(f.owner, f.input.sessionId);
  expect(snapshot.events.find(event => event.type === "tool" && event.payload.status === "succeeded"))
    .toMatchObject({ payload: { destination: { novelSources: [{ skillId: "novel-source-real-revision", graphId: "private-graph", title: "母本" }] } } });
});

it.each(["skill", "team"])("keeps the selected mother book (%s) in creation and retry even when the model omits templateIds", async selection => {
  const f = await fixture(), graph = randomUUID();
  const skill = UnifiedBookSkillSchema.parse({ id: `novel-source-${graph}-aaaaaaaaaaaa`, name: "母本 Skill", description: "母本", whenToUse: "二创",
    kind: "novel-source", version: 3, sourceBookId: graph, graphId: graph, license: "licensed", sourceRevision: "a".repeat(64), indexRevision: "a".repeat(64),
    capabilities: ["query-index"], queryScope: { maxEvidenceCharactersPerCall: 2000, maxResultsPerCall: 5 } });
  const asset = await requirePool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,version) VALUES('skill',$1,'母本',$2,'private',1) RETURNING id::text", [skill.id, f.owner]);
  await requirePool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)", [asset.rows[0].id, JSON.stringify(skill)]);
  await requirePool().query("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES('book',$1,'母本',$1,$2,'private')", [graph, f.owner]);
  if (selection === "skill") f.input.selectedSkillAssetIds = [asset.rows[0].id];
  else f.input.capabilityRefs = [{ kind: "book-team", id: graph }];
  const proposalId = await approve(f);
  f.input.selectedSkillAssetIds = [];
  f.input.capabilityRefs = [];
  await start(f, proposalId);
  expect(f.requests[0]!.intent.templateIds).toEqual([skill.id]);
  const run = await store.readRun(f.lease), task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  f.snapshot(null); await f.tools.observe(run, task);
  expect(f.requests[1]!.intent.templateIds).toEqual([skill.id]);
});


it("freezes user prompt references in the approved intent and recovers them after restart", async () => {
  const f = await fixture();
  const promptRefs = [{ kind: "prompt-template" as const, id: "writing-worldview" }, { kind: "prompt-template-once" as const, id: "style-suspense" }];
  f.input.capabilityRefs = [...promptRefs, { kind: "book-team", id: "unrelated-team" }];
  const proposalId = await approve(f);
  f.input.capabilityRefs = [{ kind: "prompt-template", id: "changed-after-approval" }];
  await start(f, proposalId);
  expect(f.requests[0]!.intent.promptRefs).toEqual(promptRefs);
  const run = await store.readRun(f.lease), task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  expect((JSON.parse(JSON.stringify(task.metadata.request)) as GeneralCreationRequest).intent.promptRefs).toEqual(promptRefs);
  f.snapshot(null);
  await new GeneralCreationTools(store, f.ports).observe(run, task);
  expect(f.requests[1]!.intent.promptRefs).toEqual(promptRefs);
});

it("does not let model-authored arguments inject a prompt selection", async () => {
  const f = await fixture();
  const result = await f.tools.capabilities(f.lease, f.input)[0]!.tool.execute("proposal", {
    title: "雨桥", genre: "悬疑", instruction: "围绕北岸九灯创作", promptRefs: [{ kind: "prompt-template", id: "injected" }],
  });
  expect((result.details as { action: { intent: { promptRefs?: unknown } } }).action.intent.promptRefs).toBeUndefined();
});

it("serializes both reference lifetimes in the page handoff and excludes unrelated capabilities", async () => {
  const { creationNavigationCapability } = await import("./navigation-tools.js");
  const f = await fixture();
  const promptRefs = [{ kind: "prompt-template" as const, id: "writing-outline" }, { kind: "prompt-template-once" as const, id: "style-suspense" }];
  const capability = creationNavigationCapability({ ...f.input, creationMode: "guided", capabilityRefs: [...promptRefs, { kind: "source", id: "source-a" }] });
  const call = await store.prepareTool(f.lease, { stepKey: "navigate-refs", tool: capability.tool.name, input: {}, sideEffect: false });
  await store.startTool(f.lease, call.id);
  const receipt = await capability.tool.execute("navigate-refs", { instruction: "创作雨桥悬疑小说" });
  await store.finishTool(f.lease, call.id, { status: "succeeded", receipt });
  const snapshot = await store.readSnapshot(f.owner, f.input.sessionId);
  expect(snapshot.events.find(event => event.type === "tool" && event.payload.status === "succeeded"))
    .toMatchObject({ payload: { destination: { promptRefs } } });
});

// ── 短篇小说：意图卡 → 确认 → 一次性后台生成（协议与长篇同构） ──

import { createShortStory, finishShortStory } from "@skoob/core/db";
import { GeneralShortCreationTools, type GeneralShortCreationPorts, type GeneralShortCreationRequest } from "./creation-tools.js";

async function shortFixture(simulate = true, strategy: AgentMessageInput["creationStrategy"] = "simulate") {
  const owner = randomUUID(); const { sessionId } = await store.createSession(owner, randomUUID());
  const input: AgentMessageInput = { sessionId, messageId: randomUUID(), parts: [{ type: "text", text: "写一篇婚姻背叛证据反杀的短篇" }],
    model: { service: "fixture", model: "chosen-model:free" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: strategy };
  const { runId } = await store.submitMessage(owner, input); const lease = (await store.claimRun(runId, "worker", 60_000))!;
  await store.consumeInputs(lease);
  const requests: GeneralShortCreationRequest[] = [];
  const ports: GeneralShortCreationPorts = {
    authorize: vi.fn(async () => undefined),
    // 假执行器：真实端口会建 short_story 行——这里复刻最小行为，供 observe 断言。
    start: vi.fn(async request => {
      requests.push(request);
      await createShortStory({ ownerUserId: request.ownerId, storyId: request.storyId, chapterCount: request.intent.chapters,
        charsPerChapter: request.intent.charsPerChapter, direction: request.intent.direction, sessionId: request.sessionId });
    }),
    stop: vi.fn(async () => undefined),
  };
  const tools = new GeneralShortCreationTools(store, ports, async () => simulate);
  return { owner, input, lease, tools, ports, requests };
}
async function shortPropose(f: Awaited<ReturnType<typeof shortFixture>>) {
  const result = await f.tools.capabilities(f.lease, f.input)[0]!.tool.execute("short", { direction: "婚姻背叛 证据反杀", chapters: 12 });
  return result.details as { questionId: string; revision: number; action: { proposalId: string } };
}
async function shortStart(f: Awaited<ReturnType<typeof shortFixture>>, proposalId: string) {
  const tool = f.tools.capabilities(f.lease, f.input)[1]!.tool;
  const call = await store.prepareTool(f.lease, { stepKey: "short-start", tool: tool.name, input: { proposalId }, sideEffect: true });
  await store.startTool(f.lease, call.id);
  return tool.execute("short-start", { proposalId });
}

it("lets general mode explicitly propose novels and short fiction using the existing writing strategies", async () => {
  const f = await fixture("coding");
  const input = f.input;
  const novel = await f.tools.capabilities(f.lease, input)[0]!.tool.execute("general-novel", { title: "雨桥", genre: "悬疑", instruction: "写一本雨桥悬疑小说" });
  expect(novel.details).toMatchObject({ status: "waiting_user", action: { intent: { strategy: "fast", model: input.model } } });
  const proposal = novel.details as { questionId: string; revision: number; action: { proposalId: string } };
  expect(f.ports.start).not.toHaveBeenCalled();
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...input, creationStrategy: "simulate", model: { service: "other", model: "other" }, messageId: randomUUID(), parts: [{ type: "text", text: "确认意图并开始创作" }] }, 0);
  await start(f, proposal.action.proposalId);
  expect(f.requests[0]!.intent.strategy).toBe("simulate");
  expect(f.requests[0]!.intent.model).toEqual({ service: "other", model: "other" });
  const short = await shortFixture(true, "coding");
  const story = await short.tools.capabilities(short.lease, short.input)[0]!.tool.execute("general-short", { direction: "写一篇悬疑短篇" });
  expect(story.details).toMatchObject({ status: "waiting_user", action: { intent: { simulate: false, model: short.input.model } } });
  expect(short.ports.start).not.toHaveBeenCalled();
});

it("short: fast output does not enable simulation for a member", async () => {
  const f = await shortFixture(true, "fast"); const proposal = await shortPropose(f);
  const question = (await store.readSnapshot(f.owner, f.input.sessionId)).events.find(event => event.type === "question");
  expect(question?.payload.action).toMatchObject({ intent: { simulate: false } });
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认，开始生成短篇" }] }, 0);
  await shortStart(f, proposal.action.proposalId);
  expect(f.requests[0]!.intent.simulate).toBe(false);
});

it("short: proposes the intent card and refuses to start before the user confirms", async () => {
  const f = await shortFixture(); const proposal = await shortPropose(f);
  expect(f.ports.start).not.toHaveBeenCalled();
  const events = (await store.readSnapshot(f.owner, f.input.sessionId)).events;
  expect(events.some(e => e.type === "question" && e.payload.action?.kind === "short_creation")).toBe(true);
  await expect(shortStart(f, proposal.action.proposalId)).rejects.toMatchObject({ code: "ACTION_NOT_CONFIRMED" });
  expect(f.ports.start).not.toHaveBeenCalled();
});

it("short: confirmation carries direction, defaults, simulation flag and the original model into one dispatch", async () => {
  const f = await shortFixture(true); const proposal = await shortPropose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认，开始生成短篇" }] }, 0);
  const result = await shortStart(f, proposal.action.proposalId);
  expect(result.details).toMatchObject({ status: "waiting_external" });
  const request = f.requests[0]!;
  expect(request.intent).toMatchObject({ direction: "婚姻背叛 证据反杀", chapters: 12, charsPerChapter: 1000, language: "zh", cover: true, simulate: true });
  expect(request.intent.model).toEqual(f.input.model);
  const run = await store.readRun(f.lease);
  const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  expect(task.kind).toBe("short_creation");
  const observed = await f.tools.observe(run, task);
  expect(observed?.state).toBe("running");
});

it("short: lost simulation benefit is caught at authorize, never dispatched", async () => {
  const f = await shortFixture(true); const proposal = await shortPropose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认，开始生成短篇" }] }, 0);
  f.ports.authorize = vi.fn(async () => { throw new Error("MEMBER_REQUIRED"); });
  await expect(shortStart(f, proposal.action.proposalId)).rejects.toThrow("MEMBER_REQUIRED");
  expect(f.ports.start).not.toHaveBeenCalled();
  expect((await store.readRun(f.lease)).checkpoint.externalTasks).toBeUndefined();
});

it("short: non-members still get the one-shot generation (no gate on short fiction itself)", async () => {
  const f = await shortFixture(false); const proposal = await shortPropose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认，开始生成短篇" }] }, 0);
  await shortStart(f, proposal.action.proposalId);
  expect(f.requests[0]!.intent.simulate).toBe(false);
});

it("short: observe reports the terminal states with the reader link", async () => {
  const f = await shortFixture(true); const proposal = await shortPropose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认，开始生成短篇" }] }, 0);
  await shortStart(f, proposal.action.proposalId);
  const run = await store.readRun(f.lease);
  const task = (run.checkpoint.externalTasks as GeneralExternalTask[])[0]!;
  const storyId = task.externalId;
  await finishShortStory({ storyId, status: "failed", error: "模型返回为空" });
  expect((await f.tools.observe(await store.readRun(f.lease), task))?.state).toBe("failed");
  await finishShortStory({ storyId, status: "succeeded", title: "反杀", synopsis: "简介" });
  const done = await f.tools.observe(await store.readRun(f.lease), task);
  expect(done?.state).toBe("succeeded");
  expect(done?.receipt?.details).toMatchObject({ status: "succeeded", title: "反杀", readerUrl: expect.stringMatching(/^\/short\/\d+$/) });
});

it("short: refuses a proposalId confirmed for a novel (kind mismatch)", async () => {
  const f = await fixture();
  const proposal = await propose(f);
  await store.answerQuestion(f.owner, f.lease.id, proposal.questionId, proposal.revision,
    { ...f.input, messageId: randomUUID(), parts: [{ type: "text", text: "确认意图并开始创作" }] }, 0);
  const shortTools = new GeneralShortCreationTools(store, {
    authorize: vi.fn(async () => undefined), start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined),
  }, async () => false);
  const tool = shortTools.capabilities(f.lease, f.input)[1]!.tool;
  const call = await store.prepareTool(f.lease, { stepKey: "short-mismatch", tool: tool.name, input: { proposalId: proposal.action.proposalId }, sideEffect: true });
  await store.startTool(f.lease, call.id);
  await expect(tool.execute("short-mismatch", { proposalId: proposal.action.proposalId })).rejects.toMatchObject({ code: "ACTION_CHANGED" });
});

it("preserves the selected numeric Skill revision when its team has a newer publication", async () => {
  const f = await fixture(), graph = randomUUID();
  const manifest = (revision: string) => UnifiedBookSkillSchema.parse({ id: `novel-source-${graph}-${revision.repeat(12)}`, name: "母本 Skill", description: "母本", whenToUse: "二创",
    kind: "novel-source", version: 3, sourceBookId: graph, graphId: graph, license: "licensed", sourceRevision: revision.repeat(64), indexRevision: revision.repeat(64),
    capabilities: ["query-index"], queryScope: { maxEvidenceCharactersPerCall: 2000, maxResultsPerCall: 5 } });
  const [mother] = (await requirePool().query("INSERT INTO asset(type,slug,title,graph_id,creator_user_id,visibility) VALUES('book',$1,'母本',$1,$2,'private') RETURNING id::text", [graph, f.owner])).rows;
  let chosen = "";
  for (const revision of ["a", "b"]) {
    const skill = manifest(revision);
    const [asset] = (await requirePool().query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,version) VALUES('skill',$1,'母本',$2,'private',1) RETURNING id::text", [skill.id, f.owner])).rows;
    await requirePool().query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'novel-skill.json',$2)", [asset.id, JSON.stringify(skill)]);
    if (revision === "a") chosen = asset.id;
  }
  f.input.selectedSkillAssetIds = [chosen]; f.input.capabilityRefs = [{ kind: "book-team", id: graph }];
  const result = await f.tools.capabilities(f.lease, f.input)[0]!.tool.execute("numeric-proposal", { title: "雨桥", genre: "悬疑", instruction: "保留母本", templateIds: [graph, mother.id, chosen, "fanfic-policy"] });
  expect(result.details).toMatchObject({ action: { intent: { templateIds: [manifest("a").id, "fanfic-policy"] } } });
});
