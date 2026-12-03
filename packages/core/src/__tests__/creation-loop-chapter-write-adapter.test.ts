/**
 * 正文 step handler：重点验证智能体同步失败被写进步骤产出（而非静默丢失）。
 *
 * 回归：此前 `chapter-write-adapter.ts` 对 `agentSync.syncAfterStep` 用 `.catch`
 * 只打 console.warn，失败不进入步骤产出。用户成书发布时看不到「档案同步失败过」，
 * 导致门禁拦截但说不出原因。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";
import { rm } from "../state/book-fs.js";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChapterWriteHandler, type ChapterWritePort } from "../creation-loop/chapter-write-adapter.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";
import type { AgentSync, SyncAfterStepOptions } from "../agents/agent-sync.js";
import { getBookPersistence } from "../state/book-persistence.js";
import { chapterSourceMaterials, createChapterCheckpoints } from "../creation-loop/chapter-checkpoints.js";

/*
 * 工作流 id 每次跑都换：产物现在存在**共享的**对象存储里，不再是每个用例一个
 * 临时目录。id 写死的话上一轮留下的产物会跟这一轮撞——
 * "already exists with different content"，而看起来像是不可变保护误伤。
 */
let WF_ID = "";
beforeEach(() => {
  __setS3ForTest(fakeS3() as never); WF_ID = `test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; });

const roots: string[] = [];

async function makeArtifactStore(): Promise<ArtifactStore> {
  const root = await mkdtemp(join(tmpdir(), "skoob-chapter-write-"));
  roots.push(root);
  return new ArtifactStore(join(root, "artifacts"));
}

function fakePort(): ChapterWritePort {
  return {
    writeChapter: vi.fn(async () => ({
      content: "测试正文内容。",
      usage: { tokens: 100, costUsd: 0 },
    })),
  };
}

function fakeExecution(artifacts: ArtifactStore) {
  return {
    context: {
      workflowId: `${WF_ID}-loop-1`,
      stepId: "chapter_write-1",
      attempt: 1,
      signal: new AbortController().signal,
      artifacts,
      requestId: "req-1",
    },
    input: {
      bookId: "book-1",
      chapterPlanStepId: "chapter_plan-1",
      chapterNumber: 1,
      strategy: "fast",
      approvalPolicy: "manual",
    },
    confirmedOutputs: {
      worldview: { storyFrame: "世界观", bookRules: ["规则"] },
      outline: { roles: [] },
      "chapter_plan-1": {
        chapters: [{ chapter_num: 1, title: "第一章", purpose: "开篇" }],
        active_chapter: { chapter_num: 1, title: "第一章", purpose: "开篇" },
      },
    },
  };
}

describe("createChapterWriteHandler", () => {
  it("loads character from current sources on retry (2026-10-29 草稿行裁决:无回滚日志,幂等重跑)", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    const current = { uid: "a_main", name: "主角", persona: "本章新事实", bio: "作者后来修改的经历" };
    await getBookPersistence().putFile("book-1", "story/tianyan/agent_cards.json", JSON.stringify([current]));
    registerAgentSync({ readProfilesForObservation: async () => [current], syncAfterStep: async () => ({ status: "complete", items: [], usage: { tokens: 0, costUsd: 0 } }) } as unknown as AgentSync);
    const writeChapter = vi.fn(async () => ({ content: "已保存正文", profileChanges: [], usage: { tokens: 0, costUsd: 0 } }));
    const confirmedOutputs = { ...execution.confirmedOutputs, "chapter_plan-1": { ...execution.confirmedOutputs["chapter_plan-1"], agents: [{ name: "主角" }] } };
    await createChapterWriteHandler({ writeChapter }).chapter_write({ ...execution, confirmedOutputs, context: { ...execution.context, attempt: 2 } });
    expect(await writeChapter.mock.calls[0]?.[0].readCharacters()).toMatchObject({ roles: [{ uid: "a_main", persona: "本章新事实" }] });
  });
  it("writes from confirmed materials after pre-chapter simulation fails", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts); const port = fakePort();
    registerSimulationHooks("book-1", { preChapterSimulation: async () => { throw new Error("503 simulation unavailable"); } });
    try {
      const result = await createChapterWriteHandler(port).chapter_write({ ...execution, input: { ...execution.input, strategy: "simulate" } });
      expect(result.output).toMatchObject({ content: "测试正文内容。" });
      expect(port.writeChapter).toHaveBeenCalledWith(expect.objectContaining({ tianyanContext: expect.stringContaining("预演本次未完成") }));
    } finally { unregisterSimulationHooks("book-1"); }
  });

  it("does not generate a chapter after the user cancels during pre-chapter simulation", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts); const port = fakePort(); const controller = new AbortController();
    registerSimulationHooks("book-1", { preChapterSimulation: async () => { controller.abort(); throw controller.signal.reason; } });
    try {
      await expect(createChapterWriteHandler(port).chapter_write({ ...execution, input: { ...execution.input, strategy: "simulate" },
        context: { ...execution.context, signal: controller.signal } })).rejects.toMatchObject({ name: "AbortError" });
      expect(port.writeChapter).not.toHaveBeenCalled();
    } finally { unregisterSimulationHooks("book-1"); }
  });

  it("retries a failed optional sync idempotently after an artifact failure (草稿行机制:无 facts 日志)", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    let card = { name: "主角", persona: "旧档案" };
    const syncAfterStep = vi.fn(async () => {
      card = { name: "主角", persona: syncAfterStep.mock.calls.length === 1 ? "部分更新" : "同步完成" };
      await getBookPersistence().putFile("book-1", "story/tianyan/agent_cards.json", JSON.stringify([card]));
      if (syncAfterStep.mock.calls.length === 1) throw new Error("optional sync interrupted");
      return {};
    });
    registerAgentSync({ syncAfterStep, load: async () => [card] } as unknown as AgentSync);
    const confirmedOutputs = { ...execution.confirmedOutputs, "chapter_plan-1": { ...execution.confirmedOutputs["chapter_plan-1"], agents: [{ name: "主角" }] } };
    const writeChapter = vi.fn(async (_request: Parameters<ChapterWritePort["writeChapter"]>[0]) => ({ content: "正文", usage: { tokens: 0, costUsd: 0 } }));
    const failArtifacts = { write: async () => { throw new Error("artifact unavailable"); }, verify: artifacts.verify.bind(artifacts) };
    await expect(createChapterWriteHandler({ writeChapter }).chapter_write({ ...execution, confirmedOutputs, context: { ...execution.context, artifacts: failArtifacts } })).rejects.toThrow("artifact unavailable");
    const result = await createChapterWriteHandler({ writeChapter }).chapter_write({ ...execution, confirmedOutputs, context: { ...execution.context, attempt: 2 } });
    expect(syncAfterStep).toHaveBeenCalledTimes(2);
    expect(result.output.agentSync).toMatchObject({ ok: true });
  });
  it("re-runs agent sync on retry with characters loaded from the current store (草稿行机制)", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    const newCard = { name: "主角", persona: "本章更新档案" };
    const syncAfterStep = vi.fn(async () => {
      await getBookPersistence().putFile("book-1", "story/tianyan/agent_cards.json", JSON.stringify([newCard]));
      return {};
    });
    registerAgentSync({ syncAfterStep, load: async () => [newCard] } as unknown as AgentSync);
    const planned = { ...execution.confirmedOutputs["chapter_plan-1"], agents: [{ name: "主角" }] };
    const confirmedOutputs = { ...execution.confirmedOutputs, "chapter_plan-1": planned };
    const writeChapter = vi.fn(async (_request: Parameters<ChapterWritePort["writeChapter"]>[0]) => ({ content: "正文", usage: { tokens: 0, costUsd: 0 } }));
    const failArtifacts = { write: async () => { throw new Error("artifact unavailable"); }, verify: artifacts.verify.bind(artifacts) };
    await expect(createChapterWriteHandler({ writeChapter }).chapter_write({ ...execution, confirmedOutputs, context: { ...execution.context, artifacts: failArtifacts } })).rejects.toThrow("artifact unavailable");
    await createChapterWriteHandler({ writeChapter }).chapter_write({ ...execution, confirmedOutputs, context: { ...execution.context, attempt: 2 } });
    expect(syncAfterStep).toHaveBeenCalledTimes(2);
  });
  it("passes actual workflow identity and preserves evidence refs in the original output and artifact", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    const parentExecution = { workflowId: execution.context.workflowId, stepId: execution.context.stepId, attempt: execution.context.attempt };
    execution.context.requestId = "opaque:do-not-derive:workflow:99";
    const reviewEvidenceRefs = [{ taskId: "review-task", inputDigest: "a".repeat(64), sourceDigest: "b".repeat(64), parentExecution }];
    const reviewEvidence = { sourceDigest: "b".repeat(64), reviews: [] };
    const writeChapter = vi.fn(async () => ({ content: "原章节正文。", usage: { tokens: 12 }, reviewEvidence, reviewEvidenceRefs }));
    const result = await createChapterWriteHandler({ writeChapter }).chapter_write(execution);
    expect(writeChapter).toHaveBeenCalledWith(expect.objectContaining({ parentExecution, requestId: execution.context.requestId }));
    expect(result.output).toMatchObject({ content: "原章节正文。", reviewEvidence, reviewEvidenceRefs });
    expect(JSON.parse((await artifacts.read(result.artifacts[0]!))!)).toEqual(result.output);
  });

  it("streams the archive sync phase before it finishes and flushes on completion", async () => {
    const artifacts = await makeArtifactStore();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    registerAgentSync({syncAfterStep:vi.fn(async () => { await waiting; return {}; })} as unknown as AgentSync);
    const reportProgress = vi.fn(); const flushProgress = vi.fn().mockResolvedValue(undefined);
    const result = createChapterWriteHandler({writeChapter:async () => ({content:"正文",usage:{tokens:1},reportProgress,flushProgress})}).chapter_write(fakeExecution(artifacts));
    await vi.waitFor(() => expect(reportProgress).toHaveBeenCalledWith(expect.objectContaining({stage:"agent-sync",status:"running"})));
    expect(flushProgress).not.toHaveBeenCalled();
    release(); await result;
    expect(reportProgress).toHaveBeenCalledWith(expect.objectContaining({stage:"agent-sync",status:"done"}));
    expect(reportProgress).toHaveBeenLastCalledWith(expect.objectContaining({stage:"archive",status:"done"}));
    expect(flushProgress).toHaveBeenCalledOnce();
  });

  it("保留循环首章的完整场景，不被目录摘要覆盖", async () => {
    const artifacts=await makeArtifactStore();
    const execution=fakeExecution(artifacts);
    const active={chapter_num:1,title:"第一章",purpose:"开篇",scenes:[{content:"具体开篇场景"}]};
    execution.confirmedOutputs["chapter_plan-1"].active_chapter=active;
    const port=fakePort();
    await createChapterWriteHandler(port).chapter_write(execution);
    expect(port.writeChapter).toHaveBeenCalledWith(expect.objectContaining({cyclePlan:expect.objectContaining({active_chapter:active})}));
  });
  it.each([true, false])("下一章保存所属规划步骤 ID，同一循环或换循环 (%s)", async (sameCycle) => {
    const execution = fakeExecution(await makeArtifactStore());
    const plan = execution.confirmedOutputs["chapter_plan-1"];
    if (sameCycle) plan.chapters.push({ chapter_num: 2, title: "第二章", purpose: "推进" });
    const result = await createChapterWriteHandler(fakePort()).chapter_write({
      ...execution, input: { ...execution.input, targetChapters: 3, chapterPlanStepId: "chapter_plan-1" },
    });
    const steps = result.continuation?.steps ?? [];
    expect(steps.map(step => step.id)).toEqual(sameCycle ? ["chapter_write-2"] : ["chapter_plan-2", "chapter_write-2"]);
    expect(steps.at(-1)?.input.chapterPlanStepId).toBe(sameCycle ? "chapter_plan-1" : "chapter_plan-2");
  });
  it("keeps the confirmed cycle boundary when the chapter listing is partial", async () => {
    const execution = fakeExecution(await makeArtifactStore());
    const plan = { ...execution.confirmedOutputs["chapter_plan-1"], chapter_range: "1-14" };
    const output = await createChapterWriteHandler(fakePort()).chapter_write({ ...execution,
      input: { ...execution.input, targetChapters: 30 },
      confirmedOutputs: { ...execution.confirmedOutputs, "chapter_plan-1": plan },
    });
    expect(output.continuation?.steps.map(step => [step.id,step.input.chapterPlanStepId])).toEqual([["chapter_write-2","chapter_plan-1"]]);
  });

  it("resolves an adopted chapter through its explicit plan reference", async () => {
    const execution = fakeExecution(await makeArtifactStore());
    const port = fakePort();
    const approved = {chapter_num:2,title:"第二章",purpose:"承接第一章"};
    await createChapterWriteHandler(port).chapter_write({ ...execution,
      input: {...execution.input, chapterNumber:2, chapterPlanStepId:"chapter_plan-2"},
      confirmedOutputs:{...execution.confirmedOutputs, "chapter_plan-2":{ chapters:[approved] }},
    });
    expect(port.writeChapter).toHaveBeenCalledWith(expect.objectContaining({cyclePlan:expect.objectContaining({active_chapter:approved})}));
  });

  beforeEach(() => unregisterAgentSync());
  afterEach(async () => {
  __setS3ForTest(null);
    unregisterAgentSync();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it("终章完成不再追加下一轮或正文", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    const result = await createChapterWriteHandler(fakePort()).chapter_write({
      ...execution, input: {...execution.input, targetChapters: 1},
    });
    expect(result.continuation).toBeUndefined();
  });

  it("preserves a short single-response chapter and keeps changes issues visible without legacy extraction", async () => {
    const artifacts = await makeArtifactStore();
    const sync = { syncAfterStep: vi.fn(async () => ({ added: 0, evolved: 0, derived: 0, skipped: 0, total: 0 })) } as unknown as AgentSync;
    registerAgentSync(sync);
    const content = "# 第一章\n" + "正".repeat(1500);
    const writeChapter = vi.fn(async () => ({ content, usage: { tokens: 100, costUsd: 0 },
      chapterChangesWarnings: ["一项档案变化缺少依据，原记录已保留"], profileSyncError: "一项档案变化缺少依据，原记录已保留" }));
    const result = await createChapterWriteHandler({ writeChapter }).chapter_write(fakeExecution(artifacts));
    expect(writeChapter).toHaveBeenCalledTimes(1);
    expect(result.output).toMatchObject({ content, wordCount: 1500, pendingEffects: true,
      chapterChangesWarnings: ["一项档案变化缺少依据，原记录已保留"] });
    expect(sync.syncAfterStep).toHaveBeenCalledWith("book-1", expect.objectContaining({ profileChanges: [] }));
  });

  it("projects same-response chapter relations after profiles without another writing call", async () => {
    const artifacts = await makeArtifactStore();
    const events: string[] = [];
    registerAgentSync({ syncAfterStep: async () => { events.push("profiles"); return { status: "complete", items: [] }; } } as unknown as AgentSync);
    const relations = [{ from: "主角", to: "钥匙", type: "owns", evidence: "主角拿起钥匙。" }];
    const writeChapter = vi.fn(async () => ({ content: "主角拿起钥匙。", chapterRelations: relations, profileChanges: [], usage: { tokens: 1, costUsd: 0 } }));
    const enhanceGraph = vi.fn(async () => { events.push("relations"); });
    const execution = fakeExecution(artifacts);
    const result = await createChapterWriteHandler({ writeChapter }, { enhanceGraph }).chapter_write({
      ...execution, input: { ...execution.input, tianyanGraphId: "graph-book-one" },
    });
    expect(events).toEqual(["profiles", "relations"]);
    expect(enhanceGraph).toHaveBeenCalledWith(expect.objectContaining({ graphId: "graph-book-one", bookId: "book-1", output: expect.objectContaining({ relations }) }));
    expect(writeChapter).toHaveBeenCalledOnce();
    expect(result.output).toMatchObject({ relations, content: "主角拿起钥匙。" });
  });

  it("keeps metadata warnings pending without mislabeling successful profiles", async () => {
    const artifacts = await makeArtifactStore();
    registerAgentSync({ syncAfterStep: async () => ({ status: "complete", items: [] }) } as unknown as AgentSync);
    const result = await createChapterWriteHandler({ writeChapter: async () => ({ content: "已保存正文", profileChanges: [],
      chapterChangesWarnings: ["本章状态变化缺失，旧状态保留"], usage: { tokens: 1, costUsd: 0 } }) }).chapter_write(fakeExecution(artifacts));
    expect(result.output).toMatchObject({ pendingEffects: true, agentSync: { ok: true }, chapterChangesWarnings: ["本章状态变化缺失，旧状态保留"] });
  });

  it("keeps prose and pending relation output when graph projection fails", async () => {
    const artifacts = await makeArtifactStore();
    const execution = fakeExecution(artifacts);
    const result = await createChapterWriteHandler(fakePort(), { enhanceGraph: async () => { throw new Error("关系端点缺失"); } }).chapter_write({
      ...execution, input: { ...execution.input, tianyanGraphId: "graph-book-one" },
    });
    expect(result.output).toMatchObject({ content: "测试正文内容。", pendingEffects: true, graphSync: { ok: false, error: "关系端点缺失" } });
  });

  it("agentSync 成功时不写 sync error，模型 UID 不认领已有档案", async () => {
    const artifacts = await makeArtifactStore();
    const sync: AgentSync = {
      syncAfterStep: vi.fn(async (_bookId: string, _opts: SyncAfterStepOptions) => ({ added: 0, evolved: 0, derived: 0, skipped: 0, total: 0 })),
    } as unknown as AgentSync;
    registerAgentSync(sync);

    const handler = createChapterWriteHandler({ writeChapter: async () => ({
      content: "测试正文内容。", usage: { tokens: 100, costUsd: 0 },
      agents: [{ name: "主角", bio: "新经历", uid: "model-chosen-existing-uid", agent_uid: "model-chosen-existing-uid" }],
    }) });
    const result = await handler.chapter_write(fakeExecution(artifacts));

    expect(result.output).toMatchObject({ content: "测试正文内容。" });
    expect(result.output.agentSync).toMatchObject({ ok: true });
    expect(sync.syncAfterStep).toHaveBeenCalledWith("book-1", expect.objectContaining({ roles: [expect.objectContaining({ name: "主角", bio: "新经历", uid: undefined, agent_uid: undefined })] }));
  });

  it("agentSync 失败时把错误写进步骤产出", async () => {
    const artifacts = await makeArtifactStore();
    const sync: AgentSync = {
      syncAfterStep: vi.fn(async () => { throw new Error("图谱写入超时"); }),
    } as unknown as AgentSync;
    registerAgentSync(sync);

    const handler = createChapterWriteHandler(fakePort());
    const result = await handler.chapter_write(fakeExecution(artifacts));

    expect(result.output).toMatchObject({
      agentSync: { ok: false, error: "图谱写入超时" },
    });
    // 正文内容仍应正常落盘
    expect(result.output).toMatchObject({ content: "测试正文内容。" });
  });

  it("未注册 agentSync 时正常写正文", async () => {
    const artifacts = await makeArtifactStore();
    const handler = createChapterWriteHandler(fakePort());
    const result = await handler.chapter_write(fakeExecution(artifacts));

    expect(result.output).toMatchObject({ content: "测试正文内容。" });
    expect(result.output.agentSync).toMatchObject({ ok: true });
  });
});
