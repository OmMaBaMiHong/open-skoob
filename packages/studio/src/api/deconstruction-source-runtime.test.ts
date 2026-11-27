import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { TianwangNovelIndexStore } from "@skoob/tianwang";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestTianwangSource, TianwangDeconstructionAgent, withPromptContext, getBookPersistence } from "@skoob/core";
import * as deconstructionCore from "@skoob/core";
import { __setS3ForTest, putAnalysisFile, readSourceManifest, readAnalysisFile, readEvidence } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createStudioTianwangRuntime } from "./tianwang-runtime.js";
import { tianwangSourceWriter } from "./tianwang-source-io.js";
import { buildAnalyzer, type StartDeconstructionRunInput } from "./deconstruction-run.js";
import * as deconstructionRun from "./deconstruction-run.js";
import { repairUnavailableChapters } from "./deconstruction-masters.js";
import * as deconstructionMasters from "./deconstruction-masters.js";
import { runAsUser } from "./auth-context.js";
import { executionModel, withExecutionModel } from "./execution-model.js";
import { tianwangIndexFixture } from "../../../core/src/__tests__/tianwang-index-fixture.js";

const db = vi.hoisted(() => ({
  source: null as Record<string, unknown> | null,
  prompt: vi.fn(), saveRefs: vi.fn(), chat: vi.fn(), config: vi.fn(), promptQuery: vi.fn(),
  released: vi.fn(), failed: vi.fn(), advance: vi.fn(), clearPause: vi.fn(), activity: vi.fn(),
  paused: false, pauseVersion: "2026-10-20 10:00:00.000001+00", readPauseVersion: vi.fn(), pause: vi.fn(), finishCost: vi.fn(),
  readExecution: vi.fn(), readState: vi.fn(), active: vi.fn(), claim: vi.fn(), reset: vi.fn(), existing: vi.fn(),
}));
vi.mock("../../../core/src/creation-loop/prompt-library.js", async original => ({
  ...await original<typeof import("../../../core/src/creation-loop/prompt-library.js")>(),
  resolveStepPrompt: db.prompt, saveBookPromptReferences: db.saveRefs,
}));
vi.mock("../../../core/src/llm/provider.js", async original => ({
  ...await original<typeof import("../../../core/src/llm/provider.js")>(), chatCompletion: db.chat,
}));
vi.mock("@skoob/core/db", async (original) => ({
  ...await original<typeof import("@skoob/core/db")>(),
  getPlatformConfig: db.config, queryStrict: db.promptQuery,
  readSourceRow: async () => db.source,
  findExistingDeconstruction: db.existing,
  registerSource: async (row: Record<string, unknown>) => { db.source = row; return row; },
  claimDeconstructionExecution: db.claim,
  assertDeconstructionRecordActive: db.active,
  readDeconstructionState: db.readState,
  resetDeconstruction: db.reset,
  isDeconstructionPaused: async () => db.paused,
  readDeconstructionPauseVersion: db.readPauseVersion,
  pauseDeconstruction: db.pause,
  clearDeconstructionPause: db.clearPause,
  emitDeconstructionActivity: db.activity,
  createCostRun: async (_input: unknown, execution?: boolean) => execution
    ? { id: "fixture-cost-run", startedAt: "2026-10-21T00:00:00.000Z", status: "running" }
    : "fixture-cost-run",
  readDeconstructionExecution: db.readExecution,
  finishCostRun: db.finishCost,
  advanceStage: db.advance,
  reportStageProgress: async () => undefined,
  reportUsage: async () => undefined,
  failDeconstruction: db.failed,
  query: async () => [],
  readCapabilityFile: async () => null,
}));
vi.mock("@xenova/transformers", () => ({
  pipeline: vi.fn(), AutoTokenizer: {}, AutoModelForSequenceClassification: {},
}));

// Run the actual runtime, index readers, master handlers and manifest storage.
// Only external database/graph/model boundaries are replaced; the model deliberately
// stops at its first request so this test never pretends to validate generated analysis.
describe("uploaded source → real deconstruction startup", () => {
  beforeEach(() => { db.existing.mockReset().mockResolvedValue(null); });
  beforeEach(() => {
    db.paused = false;
    db.pauseVersion = "2026-10-20 10:00:00.000001+00";
    db.readPauseVersion.mockReset().mockImplementation(async () => db.paused ? db.pauseVersion : null);
    db.clearPause.mockReset().mockImplementation(async (_slug: string, options?: { expectedPauseVersion?: string | null }) => {
      if (options && "expectedPauseVersion" in options && options.expectedPauseVersion !== (db.paused ? db.pauseVersion : null)) return false;
      db.paused = false;
      return true;
    });
    db.pause.mockReset().mockImplementation(async () => { db.paused = true; db.pauseVersion = "2026-10-20 10:00:00.000002+00"; return true; });
    db.finishCost.mockReset().mockResolvedValue(undefined);
    db.readExecution.mockReset().mockResolvedValue(null);
  });
  beforeEach(() => { vi.clearAllMocks(); db.readState.mockReset().mockResolvedValue(null); db.active.mockReset().mockResolvedValue(undefined); db.claim.mockReset().mockResolvedValue({ signal: new AbortController().signal, release: db.released }); db.prompt.mockResolvedValue(null); db.saveRefs.mockReset().mockResolvedValue(undefined); db.config.mockReset().mockResolvedValue(null); db.promptQuery.mockReset().mockResolvedValue([]); db.chat.mockRejectedValue(new Error("PROMPT_MODEL_CAPTURE")); __setS3ForTest(fakeS3() as never); });
  afterEach(() => { __setS3ForTest(null); vi.restoreAllMocks(); });

  it.each(["ready", "in_progress"])("returns the same %s task on a repeated startup request", async status => {
    db.source = { sourceId: "same-source", title: "同一本书", chapterCount: 1813 };
    db.existing.mockResolvedValue({ slug: "same-source", title: "同一本书", status });
    const started = vi.fn(); const resolveLLM = vi.fn();
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never, onDeconstructionStarted: started, resolveLLM });
    try {
      const result = await runtime.startSourceDeconstruction({ sourceId: "same-source", license: "licensed", version: "1", genres: [], stages: [] });
      expect(result).toMatchObject({ slug: "same-source", chapterCount: 1813, stage: status === "ready" ? "ready" : "stored" });
      expect(started).not.toHaveBeenCalled(); expect(resolveLLM).not.toHaveBeenCalled(); expect(db.claim).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it("dispatches an explicitly new source even when another completed source has the same content", async () => {
    await ingestTianwangSource({ sourceId: "explicit-new", title: "同一本书", author: "作者", originalPath: "book.txt",
      readOriginal: async () => Buffer.from("第一章 雨城\n保留原文。"), writer: tianwangSourceWriter("explicit-new") });
    db.existing.mockResolvedValue({ slug: "old-completed", title: "同一本书", status: "ready" });
    const started = vi.fn(async () => { throw new Error("NEW_DISPATCH_CAPTURE"); });
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never, onDeconstructionStarted: started });
    const input = { sourceId: "explicit-new", workflowId: "explicit-new-run", license: "licensed" as const, version: "1", genres: [], stages: [] };
    try {
      await expect(runtime.startSourceDeconstruction(input)).rejects.toThrow("ALREADY_DECONSTRUCTED");
      await expect(runtime.startSourceDeconstruction({ ...input, newAttempt: true })).rejects.toThrow("NEW_DISPATCH_CAPTURE");
      expect(started).toHaveBeenCalledOnce(); expect(db.released).toHaveBeenCalledOnce();
    } finally { await runtime.close(); }
  });

  it("keeps removed task provenance readable without pretending partial assets are a completed book", async () => {
    db.promptQuery.mockResolvedValue([{ source_title: "保留的资产来源", source_revision: "revision-1" }]);
    const getGraph = vi.fn();
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {}, getGraph,
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never });
    try {
      expect(await runtime.readDeconstruction("removed-task")).toMatchObject({
        originRemoved: true, templateOnly: true, status: "failed", stageDone: 0, masters: [],
        failedReason: expect.stringContaining("原任务已删除"),
      });
      expect(getGraph).not.toHaveBeenCalled();
      expect(db.chat).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it.each(["busy", "deleted"])("does not reset or purge a %s record", async state => {
    db.reset.mockResolvedValue({ ok: true, previousStage: "failed", idleMs: null, reason: "重置" });
    if (state === "busy") db.claim.mockResolvedValue(null);
    else db.active.mockRejectedValue(new Error("已删除，请先恢复"));
    const getGraph = vi.fn();
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {}, getGraph,
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never });
    try {
      if (state === "busy") expect((await runtime.resetDeconstruction("protected", true)).ok).toBe(false);
      else await expect(runtime.resetDeconstruction("protected", true)).rejects.toThrow(/已删除/u);
      expect(db.reset).not.toHaveBeenCalled(); expect(getGraph).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it.each(["ready", "failed"])("reuses completed results when the current stage is %s without registering or calling the model", async stage => {
    await ingestTianwangSource({ sourceId: "completed-source", title: "已完成", author: "作者", originalPath: "book.txt",
      readOriginal: async () => Buffer.from("第一章 雨城\n已保存原文。"), writer: tianwangSourceWriter("completed-source") });
    db.readState.mockResolvedValue({ stage, hasCompleted: true, title: "已完成" });
    const started = vi.fn(); const resolveLLM = vi.fn();
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never, onDeconstructionStarted: started, resolveLLM });
    try {
      expect(await runtime.startSourceDeconstruction({ sourceId: "completed-source", license: "licensed", version: "1", genres: [], stages: [] }))
        .toMatchObject({ stage: "ready" });
      expect(started).not.toHaveBeenCalled(); expect(resolveLLM).not.toHaveBeenCalled();
      expect(db.released).toHaveBeenCalledOnce();
      expect(await readAnalysisFile("completed-source", "deconstruction-scope.json")).toBeNull();
    } finally { await runtime.close(); }
  });

  it("rechecks deletion after acquiring the lock before registering the source", async () => {
    await ingestTianwangSource({ sourceId: "deleted-source", title: "已删除", author: "作者", originalPath: "book.txt",
      readOriginal: async () => Buffer.from("第一章 雨城\n已保存原文。"), writer: tianwangSourceWriter("deleted-source") });
    db.claim.mockImplementation(async () => {
      db.active.mockRejectedValue(new Error("已删除，请先恢复"));
      return { signal: new AbortController().signal, release: db.released };
    });
    const started = vi.fn();
    const runtime = await createStudioTianwangRuntime({ projectRoot: "/unused", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never, onDeconstructionStarted: started });
    try {
      await expect(runtime.startSourceDeconstruction({ sourceId: "deleted-source", license: "licensed", version: "1", genres: [], stages: [] }))
        .rejects.toThrow(/已删除/u);
      expect(started).not.toHaveBeenCalled(); expect(db.released).toHaveBeenCalledOnce();
    } finally { await runtime.close(); }
  });

  it("grounds reverse-outline cycles in indexed chapter evidence, including middle chapters", async () => {
    const buildReverseOutline = vi.fn(async (input: { narrativeUnits: Array<{ evidenceNodeIds: string[] }> }) => ({
      value: [{ id: "engine", type: "story-engine", title: "压力链", summary: "目标与代价升级", evidenceNodeIds: input.narrativeUnits[0]!.evidenceNodeIds }],
    }));
    const analyzer = buildAnalyzer({
      slug: "book-1", bookDir: "/nonexistent", analyzerAgent: { buildReverseOutline },
    } as unknown as StartDeconstructionRunInput, tianwangIndexFixture({ chapters: ["第一章", "第二章", "第三章", "第四章"] }));
    const result = await analyzer.reverseOutline({ cycles: [{ id: "c1", title: "入城", summary: "入城探案", chapterNumbers: [1, 3] }] });
    expect(buildReverseOutline).toHaveBeenCalledWith(expect.objectContaining({
      narrativeUnits: [expect.objectContaining({ evidenceNodeIds: ["outline-evidence-1"] })],
    }));
    expect(result[0]).toMatchObject({ evidenceNodeIds: ["chapter-1", "chapter-2", "chapter-3"] });
  });

  it("passes each weaver correction into the original analyzer request and delegates recovery to the same agent", async () => {
    const scoreEmotion = vi.fn().mockResolvedValue({ value: [{ number: 1, intensity: 5, valence: 0 }] });
    const summarizeCycle = vi.fn().mockResolvedValue({ value: { title: "循环", summary: "完整剧情", goal: "追查" } });
    const summarizeVolume = vi.fn().mockResolvedValue({ value: { title: "卷", goal: "揭晓", volume: { name: "第一卷" } } });
    const buildReverseOutline = vi.fn().mockResolvedValue({ value: [{ id: "o", title: "结论", evidenceNodeIds: ["outline-evidence-1"] }] });
    const recoverAnalysis = vi.fn().mockResolvedValue("recovered");
    const analyzer = buildAnalyzer({ slug: "book-1", bookDir: "/unused", analyzerAgent: { scoreEmotion, summarizeCycle, summarizeVolume, buildReverseOutline, recoverAnalysis } } as unknown as StartDeconstructionRunInput, tianwangIndexFixture({ chapters: ["第一章"] }));
    const guidance = "保留证据补齐正式结构";
    await analyzer.scoreEmotion({ chapters: [{ number: 1, summary: "完整章纲" }], guidance });
    await analyzer.summarizeCycle({ chapters: [], boundaryReason: "收束", guidance });
    await analyzer.summarizeVolume({ cycles: [], guidance });
    await analyzer.reverseOutline({ cycles: [{ id: "c", title: "循环", summary: "剧情", chapterNumbers: [1] }], guidance });
    for (const call of [scoreEmotion, summarizeCycle, summarizeVolume, buildReverseOutline]) expect(call).toHaveBeenCalledWith(expect.objectContaining({ executionGuidance: guidance }));
    const request = { stage: "cycle", error: new Error("empty"), attempted: {}, execute: async () => "value" };
    expect(await analyzer.recoverAnalysis!(request)).toBe("recovered");
    expect(recoverAnalysis).toHaveBeenCalledWith(request);
  });

  it("fits long-book outline evidence in one response without dropping chapters or redoing cached work", async () => {
    const chapters = Array.from({ length: 928 }, (_, i) => `第${i + 1}章 完整材料`);
    const checkpoint = new Map<string, unknown>();
    const agent = () => new TianwangDeconstructionAgent({ client: { defaults: { maxTokens: 8192 } }, model: "chosen-model" } as never, {}, {
      read: async key => checkpoint.get(key), write: async (key, value) => { checkpoint.set(key, value); },
    });
    db.chat.mockImplementation(async (_client, selected, messages) => {
      expect(selected).toBe("chosen-model");
      const units = JSON.parse(messages[1].content).narrativeUnits;
      const refs = units.flatMap((unit: { evidenceNodeIds: string[] }) => unit.evidenceNodeIds);
      const content = JSON.stringify({ conclusions: Array.from({ length: 5 }, (_, i) => ({
        id: `outline-${i}`, type: "原书新类别", title: `结论${i}`, summary: "保持原书结论与证据", evidenceNodeIds: refs,
      })) });
      return { content, finishReason: content.length > 12000 ? "length" : "stop", usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } };
    });
    const cycles = [{ id: "early", title: "前半部", summary: "调查与升级", chapterNumbers: [1, 464] },
      { id: "late", title: "后半部", summary: "揭晓与终局", chapterNumbers: [465, 928] }];
    const run = () => buildAnalyzer({ slug: "book-1", bookDir: "/unused", analyzerAgent: agent() } as unknown as StartDeconstructionRunInput,
      tianwangIndexFixture({ chapters })).reverseOutline({ cycles });
    const result = await run();
    expect(result).toHaveLength(5);
    for (const conclusion of result) expect(conclusion).toMatchObject({ evidenceNodeIds: chapters.map((_, i) => `chapter-${i + 1}`) });
    expect(await run()).toEqual(result);
    expect(db.chat).toHaveBeenCalledOnce();
  });

  it.each(["outline-evidence-999", "chapter-2"])("rejects unknown or out-of-scope outline evidence: %s", async (reference) => {
    const analyzer = buildAnalyzer({ slug: "book-1", bookDir: "/unused", analyzerAgent: {
      buildReverseOutline: async () => ({ value: [{ id: "x", title: "无依据结论", evidenceNodeIds: [reference] }] }),
    } } as unknown as StartDeconstructionRunInput, tianwangIndexFixture({ chapters: ["第一章", "第二章"] }));
    await expect(analyzer.reverseOutline({ cycles: [{ id: "c1", title: "入城", summary: "调查", chapterNumbers: [1] }] }))
      .rejects.toThrow(/unknown.*evidence/i);
  });

  it("deduplicates outline evidence while retaining valid direct chapter references", async () => {
    const analyzer = buildAnalyzer({ slug: "book-1", bookDir: "/unused", analyzerAgent: {
      buildReverseOutline: async () => ({ value: [{ title: "重叠证据", type: "新类别", detail: "保留字段",
        evidenceNodeIds: ["outline-evidence-1", "chapter-2", "outline-evidence-2"] }] }),
    } } as unknown as StartDeconstructionRunInput, tianwangIndexFixture({ chapters: ["第一章", "第二章", "第三章"] }));
    const result = await analyzer.reverseOutline({ cycles: [
      { id: "c1", title: "前段", summary: "调查", chapterNumbers: [1, 2] },
      { id: "c2", title: "后段", summary: "揭晓", chapterNumbers: [2, 3] },
    ] });
    expect(result[0]).toMatchObject({ kind: "新类别", detail: "保留字段", evidenceNodeIds: ["chapter-1", "chapter-2", "chapter-3"] });
  });

  it("rejects outline units with no indexed evidence before calling the model", async () => {
    const buildReverseOutline = vi.fn();
    const analyzer = buildAnalyzer({ slug: "book-1", bookDir: "/unused", analyzerAgent: { buildReverseOutline },
    } as unknown as StartDeconstructionRunInput, tianwangIndexFixture({ chapters: ["第一章"] }));
    await expect(analyzer.reverseOutline({ cycles: [{ id: "missing", title: "缺失", summary: "", chapterNumbers: [2, 3] }] }))
      .rejects.toThrow(/no indexed evidence/i);
    expect(buildReverseOutline).not.toHaveBeenCalled();
  });

  it("archives all 1813 chapters in order with bounded source reads before analysis", async () => {
    const sourceId = "general-long-upload";
    const storage = fakeS3();
    let active = 0, peak = 0;
    __setS3ForTest({ send: async (command: Parameters<typeof storage.send>[0]) => {
      if (command.constructor.name !== "GetObjectCommand" || !String(command.input.Key).includes("/analysis-book/chapters/")) return storage.send(command);
      active += 1; peak = Math.max(peak, active);
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        return await storage.send(command);
      } finally { active -= 1; }
    } } as never);
    const uploaded = await ingestTianwangSource({
      sourceId, title: "长篇母本", author: "测试作者", originalPath: "uploaded.txt",
      readOriginal: async () => Buffer.from(Array.from({ length: 1813 }, (_, i) => `第${i + 1}章 正文\n第${i + 1}章的完整内容。\n`).join("\n")),
      writer: tianwangSourceWriter(sourceId),
    });
    const opening = vi.spyOn(TianwangDeconstructionAgent.prototype, "analyzeOpening")
      .mockRejectedValue(new Error("TEST_STOP_AFTER_ARCHIVE"));
    const runtime = await createStudioTianwangRuntime({
      projectRoot: "/nonexistent-chat-upload-project", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never,
      resolveLLM: async () => ({ client: {} as never, model: "fixture" }),
      getGraph: async () => ({ executeRead: async () => [], executeWrite: async () => null }),
    });
    try {
      await runtime.startSourceDeconstruction({ sourceId, license: "licensed", version: "1", genres: [], stages: ["worldview"] });
      // 1813 章要真写一遍对象存储，默认 1 秒的等待在机器忙时会超（实测 0.5~1.5s 抖动），
      // 超了就漏一个后台任务到下一条用例去多调一次 released。
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce(), { timeout: 15_000 });
      expect(opening).toHaveBeenCalled();
      const manifest = await readSourceManifest(sourceId, uploaded.canonicalSha256);
      expect(manifest?.chapters).toEqual(uploaded.chapters.map(chapter => chapter.sourcePath));
      expect(manifest?.chapters).toHaveLength(1813);
      expect(peak).toBeLessThanOrEqual(5);
      expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ stage: "opening", reason: expect.stringContaining("TEST_STOP_AFTER_ARCHIVE") }));
    } finally { await runtime.close(); }
  });

  it.each([false, true, "partial", "retry", "next"])("reads object storage and reaches analysis (resume=%s)", async (resume) => {
    const sourceId = "general-upload-fixture";
    let release!: () => void;
    db.released.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    await ingestTianwangSource({
      sourceId, title: "上传小说", author: "测试作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨/城\n林簿在雨城打开玄镜。\n\n第二章 门外\n门外传来脚步声。\n"),
      writer: tianwangSourceWriter(sourceId),
    });
    const opening = vi.spyOn(TianwangDeconstructionAgent.prototype, "analyzeOpening")
      .mockRejectedValue(new Error("TEST_STOP_AFTER_EVIDENCE"));
    const runtime = await createStudioTianwangRuntime({
      projectRoot: "/nonexistent-chat-upload-project", environment: {},
      eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
      loadConfig: async () => ({}) as never,
      resolveLLM: async () => ({ client: {} as never, model: "fixture" }),
      getGraph: async () => ({ executeRead: async (query: string) => query.includes("RETURN c.number AS number") ? [{ number: 1 }] as never : [], executeWrite: async () => null }),
    });
    try {
      if (resume === "retry" || resume === "next") await putAnalysisFile(sourceId, "deconstruction-scope.json", JSON.stringify({ chapterNumbers: [1] }));
      if (resume && resume !== "partial") {
        await runtime.resumeDeconstruction(sourceId, resume === "next" ? { additionalChapters: 1 } : undefined);
        expect(db.advance).toHaveBeenCalledWith({ slug: sourceId, stage: "stored" });
      }
      else await runtime.startSourceDeconstruction({
        sourceId, workflowId: "upload-task", license: "licensed", version: "1",
        genres: ["未分类"], stages: ["worldview"], ...(resume === "partial" ? { chapterNumbers: [1] } : {}),
      });
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(db.activity).not.toHaveBeenCalledWith(sourceId, "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" }));
      release();
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(sourceId, "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" })));
      expect(db.activity.mock.invocationCallOrder.at(-1)).toBeGreaterThan(db.released.mock.invocationCallOrder[0]!);
      expect(opening).toHaveBeenCalled();
      expect(db.activity).toHaveBeenCalledWith(sourceId, expect.stringContaining("「开卷师」开始"), undefined, true,
        { stage: "opening", kind: "master.started" });
      const index = JSON.parse((await readAnalysisFile(sourceId, "story/index/tianwang-index.v2.json"))!);
      expect(index.chapters).toHaveLength(2);
      expect(JSON.parse((await readAnalysisFile(sourceId, "deconstruction-scope.json"))!).chapterNumbers)
        .toEqual(resume === "partial" || resume === "retry" ? [1] : [1, 2]);
      expect(opening.mock.calls[0]![0].chapters).toHaveLength(resume === "partial" || resume === "retry" ? 1 : 2);
      const revision = db.source!.canonicalSha256 as string;
      expect(index.sourceRevision).toBe(revision);
      const manifest = await readSourceManifest(sourceId, revision);
      expect(manifest?.chapters).toEqual(index.chapters.map((c: { sourcePath: string }) => c.sourcePath));
      const evidence = opening.mock.calls[0]![0].chapters[0]!.evidence[0]!;
      expect(evidence.text).toContain("林簿在雨城打开玄镜");
      await expect(readEvidence({ slug: sourceId, sourceRevision: revision, ...evidence, maxChars: 1000 }))
        .resolves.toMatchObject({ text: evidence.text, truncated: false });
      expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ stage: "opening", reason: expect.stringContaining("TEST_STOP_AFTER_EVIDENCE") }));
      expect(db.advance.mock.calls.map(([input]) => input.stage)).toEqual(expect.arrayContaining(["stored", "indexed", "opening"]));
      if (resume && resume !== "partial") expect(db.clearPause).toHaveBeenCalledWith(sourceId, { expectedPauseVersion: null });
    } finally { release?.(); await runtime.close(); }
  });
  it.each([{ paused: true, pauseAgain: false }, { paused: true, pauseAgain: true }, { paused: false, pauseAgain: true }])("repairs only missing chapters and preserves pause on exit (original=$paused, pause again=$pauseAgain)", async ({ paused, pauseAgain }) => {
    const slug = "paused-repair";
    await ingestTianwangSource({ sourceId: slug, title: "暂停书籍", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n第一章原文。\n第二章 门外\n第二章原文。\n第三章 回家\n第三章原文。\n"), writer: tianwangSourceWriter(slug) });
    db.paused = paused;
    const saved: number[] = [];
    const chapterCards = vi.fn(async ({ chapterNodeIds }: { chapterNodeIds: string[] }) => chapterNodeIds.map(id => ({
      chapterNodeId: id, chapterNumber: Number(id.slice(1)), summary: `章纲${id}`, events: [], hooks: [], appearances: [],
      rhythmPosition: "setup", hookType: "无", climaxLevel: "none", place: "", timeJump: false, foreshadow: { planted: [], paidOff: [] },
    })));
    const chapters = [1, 2, 3].map(number => ({ id: `c${number}`, number, title: `第${number}章`, volume: "卷" }));
    vi.spyOn(deconstructionRun, "planDeconstructionChapterRepair").mockResolvedValue({
      plan: { retryable: chapters, permanent: [], hangingMarked: [] },
      execute: () => repairUnavailableChapters({ slug, chapters, shouldStop: async () => db.paused,
        onProgress: async () => { if (pauseAgain) await db.pause(slug); },
        deps: { graphId: slug, sourceRevision: "revision", llmConcurrency: 2, analyzer: { chapterCards }, graph: {
          executeRead: async () => [], executeWrite: async (query: string, params: Record<string, unknown>) => {
            if (query.includes("c.summary = $summary")) saved.push(Number(params.number));
          },
        } } as never }),
    });
    const runtime = await promptRuntime();
    try {
      expect(await runtime.repairDeconstructionChapters(slug)).toMatchObject({ started: true, retryable: [1, 2, 3] });
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(slug, "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" })));
      expect(chapterCards).toHaveBeenCalledTimes(pauseAgain ? 2 : 3);
      expect(saved).toEqual(pauseAgain ? [1, 2] : [1, 2, 3]);
      expect(db.paused).toBe(true);
      if (paused) expect(db.clearPause).toHaveBeenCalledExactlyOnceWith(slug, { preserveCompletion: true, expectedPauseVersion: "2026-10-20 10:00:00.000001+00" });
      else expect(db.clearPause).not.toHaveBeenCalled();
      expect(db.pause.mock.invocationCallOrder.at(-1)).toBeLessThan(db.released.mock.invocationCallOrder[0]!);
      expect(db.finishCost).toHaveBeenCalledWith("fixture-cost-run", pauseAgain ? "partial" : "completed");
      expect(db.advance).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });
  it.each(["repair", "resume"])("preserves a new pause committed after %s acquires its execution lock", async operation => {
    const slug = "pause-during-startup";
    await ingestTianwangSource({ sourceId: slug, title: "启动时暂停", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n保留原文。\n"), writer: tianwangSourceWriter(slug) });
    let continueStartup!: () => void;
    const locked = vi.fn();
    db.claim.mockImplementationOnce(async () => {
      locked();
      await new Promise<void>(resolve => { continueStartup = resolve; });
      return { signal: new AbortController().signal, release: db.released };
    });
    const analyze = vi.fn();
    const opening = vi.spyOn(TianwangDeconstructionAgent.prototype, "analyzeOpening");
    vi.spyOn(deconstructionRun, "planDeconstructionChapterRepair").mockResolvedValue({
      plan: { retryable: [{ number: 1 } as never], permanent: [], hangingMarked: [] },
      execute: async () => { if (!db.paused) analyze(); return { repaired: [], failed: [] }; },
    });
    const runtime = await promptRuntime();
    try {
      const running = operation === "repair" ? runtime.repairDeconstructionChapters(slug) : runtime.resumeDeconstruction(slug);
      await vi.waitFor(() => expect(locked).toHaveBeenCalledOnce());
      await db.pause(slug);
      const newVersion = db.pauseVersion;
      continueStartup();
      await running;
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(slug, "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" })));
      expect(db.paused).toBe(true);
      expect(db.pauseVersion).toBe(newVersion);
      expect(analyze).not.toHaveBeenCalled();
      expect(opening).not.toHaveBeenCalled();
      expect(db.readPauseVersion.mock.invocationCallOrder[0]).toBeLessThan(db.claim.mock.invocationCallOrder[0]!);
    } finally { continueStartup?.(); await runtime.close(); }
  });

  it("does not restore an old pause that another executor cleared before repair claimed its lock", async () => {
    const slug = "old-pause-already-cleared";
    await ingestTianwangSource({ sourceId: slug, title: "旧暂停已解除", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n保留原文。\n"), writer: tianwangSourceWriter(slug) });
    db.paused = true;
    let claimReady!: () => void;
    const waitingForLock = vi.fn();
    db.claim.mockImplementationOnce(async () => {
      waitingForLock();
      await new Promise<void>(resolve => { claimReady = resolve; });
      return { signal: new AbortController().signal, release: db.released };
    });
    const analyze = vi.fn();
    vi.spyOn(deconstructionRun, "planDeconstructionChapterRepair").mockResolvedValue({
      plan: { retryable: [{ number: 1 } as never], permanent: [], hangingMarked: [] },
      execute: async () => { if (!db.paused) analyze(); return { repaired: [1], failed: [] }; },
    });
    const runtime = await promptRuntime();
    try {
      const running = runtime.repairDeconstructionChapters(slug);
      await vi.waitFor(() => expect(waitingForLock).toHaveBeenCalledOnce());
      await db.clearPause(slug, { expectedPauseVersion: db.pauseVersion });
      claimReady();
      await running;
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(slug, "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" })));
      expect(analyze).toHaveBeenCalledOnce();
      expect(db.paused).toBe(false);
      expect(db.pause).not.toHaveBeenCalled();
    } finally { claimReady?.(); await runtime.close(); }
  });

  it.each([false, true])("restores a paused book before releasing a repair that has no accepted work (planning error=%s)", async planningError => {
    const slug = "paused-repair-empty";
    await ingestTianwangSource({ sourceId: slug, title: "保留暂停", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n保留原文。\n"), writer: tianwangSourceWriter(slug) });
    db.paused = true;
    const execute = vi.fn();
    const planner = vi.spyOn(deconstructionRun, "planDeconstructionChapterRepair");
    if (planningError) planner.mockRejectedValue(new Error("repair discovery unavailable"));
    else planner.mockResolvedValue({ plan: { retryable: [], permanent: [], hangingMarked: [] }, execute });
    const runtime = await promptRuntime();
    try {
      if (planningError) await expect(runtime.repairDeconstructionChapters(slug)).rejects.toThrow("repair discovery unavailable");
      else expect(await runtime.repairDeconstructionChapters(slug)).toMatchObject({ started: false });
      expect(db.paused).toBe(true);
      expect(db.pause.mock.invocationCallOrder.at(-1)).toBeLessThan(db.released.mock.invocationCallOrder[0]!);
      expect(db.released).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(db.finishCost).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });
  it("notifies the repair exit only after its execution lock is released", async () => {
    await ingestTianwangSource({ sourceId: "repair-exit", title: "补拆原文", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n这是一章保留的原文。\n"), writer: tianwangSourceWriter("repair-exit") });
    let finishExecution!: () => void;
    let release!: () => void;
    db.released.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    vi.spyOn(deconstructionRun, "planDeconstructionChapterRepair").mockResolvedValue({
      plan: { retryable: [{ number: 1 } as never], permanent: [], hangingMarked: [] },
      execute: () => new Promise(resolve => { finishExecution = () => resolve({ repaired: [1], failed: [] }); }),
    });
    const runtime = await promptRuntime();
    try {
      expect(await runtime.repairDeconstructionChapters("repair-exit")).toMatchObject({ started: true, retryable: [1] });
      expect(db.released).not.toHaveBeenCalled();
      finishExecution();
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(db.activity).not.toHaveBeenCalledWith("repair-exit", "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" }));
      release();
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith("repair-exit", "执行已退出", undefined, true, expect.objectContaining({ kind: "run.released" })));
    } finally { finishExecution?.(); release?.(); await runtime.close(); }
  });
  const promptRefs = [{ kind: "prompt-template-once" as const, id: "once-opening" }, { kind: "prompt-template" as const, id: "default-card" }];
  const sourceInput = { sourceId: "general-prompt-fixture", workflowId: "original-workflow", license: "licensed" as const, version: "1", genres: ["suspense"], stages: ["worldview" as const], promptRefs };
  async function uploadPromptSource() {
    await ingestTianwangSource({ sourceId: sourceInput.sourceId, title: "路由测试", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode("第一章 雨城\n林簿在雨城打开玄镜。\n"), writer: tianwangSourceWriter(sourceInput.sourceId) });
    db.prompt.mockResolvedValue({ content: "## 职责\n选定模板\n## 规范\n原文证据\n## 输出\nJSON", supplement: "执行智能体真实职责", templateId: "once-opening", source: "manual" });
  }
  const promptRuntime = (overrides: Record<string, unknown> = {}) => createStudioTianwangRuntime({
    projectRoot: "/nonexistent-prompt-project", environment: {},
    eventStore: { releaseOwnerLeases: async () => 0, close: async () => undefined } as never,
    loadConfig: async () => ({}) as never, resolveLLM: async () => ({ client: { defaults: { maxTokens: 12000 } } as never, model: "fixture" }),
    getGraph: async () => ({ executeRead: async () => [], executeWrite: async () => null }), ...overrides,
  });
  it("publishes detailed handler activity under its source and current pipeline stage", async () => {
    await uploadPromptSource();
    const build = deconstructionMasters.buildMasterHandlers;
    vi.spyOn(deconstructionMasters, "buildMasterHandlers").mockImplementation(deps => ({
      ...build(deps),
      opener: async () => {
        await deconstructionMasters.reportActivity(deps, "开篇原文证据已读取");
        deps.onActivity?.("章号透传测试", true, { kind: "chapter.analysis.started", chapterNumbers: [2, 7] });
        throw new Error("TEST_STOP_AFTER_PROCESS_ACTIVITY");
      },
    }));
    const graphWrite = vi.fn(async () => null);
    const runtime = await promptRuntime({ getGraph: async () => ({ executeRead: async () => [], executeWrite: graphWrite }) });
    try {
      await runtime.startSourceDeconstruction(sourceInput);
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(graphWrite).toHaveBeenCalledWith(expect.stringContaining("g.activity_message=$message"),
        expect.objectContaining({ graphId: sourceInput.sourceId, message: "开篇原文证据已读取" }));
      expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "开篇原文证据已读取", undefined, false,
        { stage: "opening", kind: "activity" });
      expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "章号透传测试", undefined, true,
        { stage: "opening", kind: "chapter.analysis.started", chapterNumbers: [2, 7] });
      expect(db.chat).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });
  it("uses an entered substage for activity instead of the master's initial stage", async () => {
    await uploadPromptSource();
    const build = deconstructionMasters.buildMasterHandlers;
    let handlerDeps!: Parameters<typeof build>[0];
    vi.spyOn(deconstructionMasters, "buildMasterHandlers").mockImplementation(deps => { handlerDeps = deps; return build(deps); });
    vi.spyOn(deconstructionCore, "runDeconstruction").mockImplementation(async input => {
      input.onEvent?.({ kind: "master.started", stage: "extracting", master: "loremaster", message: "设定师开始" });
      await input.state.advanceStage({ slug: input.slug, stage: "extracting" });
      await input.state.advanceStage({ slug: input.slug, stage: "profiling" });
      await deconstructionMasters.reportActivity(handlerDeps, "档案已保存");
      return { slug: input.slug, ok: false, stopped: true, stage: "profiling", reason: "已暂停" };
    });
    const runtime = await promptRuntime();
    try {
      await runtime.startSourceDeconstruction(sourceInput);
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "档案已保存", undefined, false,
        { stage: "profiling", kind: "activity" });
      expect(db.chat).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });
  it.each(["general", "rest"])("keeps the %s execution identity through startup, work and failed release", async originKind => {
    await uploadPromptSource();
    const origin = { sessionId: "session-current", runId: "general-current", callId: "call-current" };
    const bind = vi.fn(async () => origin);
    const operation = { label: "真实分析失败", detail: "模型返回错误", at: "2026-10-21T00:01:00.000Z", kind: "run.failed" };
    db.readExecution.mockResolvedValue({ id: "fixture-cost-run", startedAt: "2026-10-21T00:00:00.000Z", status: "failed", operation,
      ...(originKind === "general" ? { origin } : {}) });
    const work = vi.spyOn(deconstructionRun, "startDeconstructionRun").mockImplementation(async () => {
      expect(deconstructionCore.currentCostContext()?.execution).toMatchObject({ id: "fixture-cost-run", status: "running",
        ...(originKind === "general" ? { origin } : {}) });
      if (originKind === "rest") expect(deconstructionCore.currentCostContext()?.execution?.origin).toBeUndefined();
      return { slug: sourceInput.sourceId, ok: false, stage: "chaptering", failedMaster: "chronicler", reason: "模型返回错误" };
    });
    const runtime = await promptRuntime();
    try {
      await runtime.startSourceDeconstruction({ ...sourceInput, ...(originKind === "general" ? { onExecutionStarted: bind } : {}) });
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "执行已退出", undefined, true,
        expect.objectContaining({ kind: "run.released", execution: expect.objectContaining({ id: "fixture-cost-run", status: "failed", operation }) })));
      expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "开始拆书", undefined, true,
        expect.objectContaining({ kind: "run.started", execution: expect.objectContaining({ id: "fixture-cost-run", status: "running" }) }));
      expect(bind).toHaveBeenCalledTimes(originKind === "general" ? 1 : 0);
      expect(work).toHaveBeenCalledOnce();
      expect(db.readExecution).toHaveBeenCalledWith(sourceInput.sourceId, "fixture-cost-run");
    } finally { await runtime.close(); }
  });

  it("keeps authorized work when optional execution visibility cannot be saved or read", async () => {
    await uploadPromptSource();
    vi.spyOn(deconstructionRun, "startDeconstructionRun").mockResolvedValue({ slug: sourceInput.sourceId, ok: false, stopped: true, stage: "chaptering", reason: "已暂停" });
    db.readExecution.mockRejectedValue(new Error("visibility read unavailable"));
    const runtime = await promptRuntime();
    try {
      await runtime.startSourceDeconstruction({ ...sourceInput, onExecutionStarted: async () => { throw new Error("visibility write unavailable"); } });
      await vi.waitFor(() => expect(db.activity).toHaveBeenCalledWith(sourceInput.sourceId, "执行已退出", undefined, true,
        expect.objectContaining({ execution: expect.objectContaining({ id: "fixture-cost-run" }) })));
      expect(db.finishCost).toHaveBeenCalledWith("fixture-cost-run", "partial");
      expect(db.failed).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  it("forwards a General cancellation's expected execution identity to the existing pause update", async () => {
    const runtime = await promptRuntime();
    try {
      await runtime.pauseDeconstruction("source", "bound-cost-run");
      expect(db.pause).toHaveBeenCalledWith("source", "bound-cost-run");
    } finally { await runtime.close(); }
  });
  it("records a requested pause as partial cost accounting and logs a pause without a failed master", async () => {
    await uploadPromptSource();
    vi.spyOn(deconstructionRun, "startDeconstructionRun").mockResolvedValue({
      slug: sourceInput.sourceId, ok: false, stopped: true, stage: "chaptering", reason: "已暂停",
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const runtime = await promptRuntime();
    try {
      await runtime.startSourceDeconstruction(sourceInput);
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(db.finishCost).toHaveBeenCalledExactlyOnceWith("fixture-cost-run", "partial");
      expect(db.failed).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("[拆书]《路由测试》已暂停");
      expect(log.mock.calls.flat().some(message => String(message).includes("失败于"))).toBe(false);
    } finally { await runtime.close(); }
  });
  it("records a manifest storage failure at its actual stage without reporting missing chapters", async () => {
    const storage = fakeS3();
    __setS3ForTest(storage as never);
    await uploadPromptSource();
    let currentStage = "stored", manifestReads = 0;
    db.advance.mockImplementation(async ({ stage }) => { currentStage = stage; });
    db.readState.mockImplementation(async () => ({ stage: currentStage, hasCompleted: false }));
    __setS3ForTest({ send: async (command: Parameters<typeof storage.send>[0]) => {
      if (command.constructor.name === "GetObjectCommand" && String(command.input.Key).endsWith("/manifest.json") && ++manifestReads === 2) {
        throw Object.assign(new Error("Access Denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403, requestId: "manifest-denied" } });
      }
      return storage.send(command);
    } } as never);
    const runtime = await promptRuntime();
    try {
      await runtime.startSourceDeconstruction(sourceInput);
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ stage: "indexed", reason: expect.stringContaining("AccessDenied；HTTP 403；requestId=manifest-denied") }));
      expect(db.failed.mock.calls[0]![0].reason).not.toContain("章节不在");
      expect(db.chat).not.toHaveBeenCalled();
    } finally { db.advance.mockReset(); await runtime.close(); }
  });
  it.each([
    { sameRevision: true, savedChapters: [1, 2], accepted: true },
    { sameRevision: false, savedChapters: [1, 2], accepted: false },
    { sameRevision: true, savedChapters: [1, 2, 4], accepted: false },
  ])("accepts an additional chapter only over the same original and complete saved coverage (%j)", async ({ sameRevision, savedChapters, accepted }) => {
    const slug = "append-one-chapter";
    await ingestTianwangSource({ sourceId: slug, title: "只追加一章", author: "作者", originalPath: "uploaded.txt",
      readOriginal: async () => new TextEncoder().encode([1, 2, 3, 4].map(n => `第${n}章 雨城\n第${n}章原文。\n`).join("")), writer: tianwangSourceWriter(slug) });
    const revision = db.source!.canonicalSha256 as string;
    const storedRevision = sameRevision ? revision : "different-original-revision";
    const oldKey = createHash("sha256").update(JSON.stringify([storedRevision, [1, 2, 3, 4]])).digest("hex");
    db.readState.mockResolvedValue({ stage: "failed", failedStage: "chaptering", stageDone: 2, hasCompleted: false });
    const checkpointWrite = vi.fn();
    const writes: string[] = [];
    const runtime = await promptRuntime({ getGraph: async () => ({
      executeRead: async (query: string) => query.includes("deconstruction_resume_key")
        ? [{ key: oldKey, revision: storedRevision, savedChapters }]
        : query.includes("RETURN c.number AS number") ? [{ number: 1 }, { number: 2 }] : [],
      executeWrite: async (query: string, params: Record<string, unknown>) => {
        writes.push(query);
        if (query.includes("SET g.deconstruction_resume_key=$key")) {
          checkpointWrite(params);
          throw new Error("TEST_SCOPE_APPEND_ACCEPTED");
        }
      },
    }) });
    try {
      await runtime.resumeDeconstruction(slug, { additionalChapters: 1 });
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(JSON.parse((await readAnalysisFile(slug, "deconstruction-scope.json"))!).chapterNumbers).toEqual([1, 2, 3]);
      if (accepted) {
        expect(checkpointWrite).toHaveBeenCalledWith({ graphId: slug,
          key: createHash("sha256").update(JSON.stringify([revision, [1, 2, 3]])).digest("hex") });
        expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("TEST_SCOPE_APPEND_ACCEPTED") }));
      } else {
        expect(checkpointWrite).not.toHaveBeenCalled();
        expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("原文版本或章节范围与已有产物不一致") }));
      }
      expect(db.advance).toHaveBeenCalledWith({ slug, stage: "chaptering", done: 2 });
      // Resume still refreshes the controlled relation-type vocabulary; it never deletes book products.
      expect(writes.filter(query => query.includes("DETACH DELETE") && !query.includes("(t:RelationType)"))).toEqual([]);
      expect(db.reset).not.toHaveBeenCalled();
      expect(db.chat).not.toHaveBeenCalled();
    } finally { await runtime.close(); }
  });

  // 2026-10-18: a changed version never purges existing products; the user restarts from scratch explicitly.
  it("refuses to resume a changed version and leaves existing products untouched", async () => {
    await uploadPromptSource();
    db.readState.mockResolvedValue({ stage: "failed", failedStage: "outlining", hasCompleted: false });
    const write = vi.fn(async (_query: string) => null);
    const runtime = await promptRuntime({ getGraph: async () => ({ executeRead: async (query: string) =>
      query.includes("deconstruction_resume_key") ? [{ key: "previous-version" }] : [], executeWrite: write }) });
    try {
      await runAsUser("owner-a", () => runtime.resumeDeconstruction(sourceInput.sourceId));
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
      expect(write.mock.calls.filter(([query]) => query.includes("DETACH DELETE"))).toEqual([]);
      expect(db.reset).not.toHaveBeenCalled();
      expect(db.chat).not.toHaveBeenCalled();
      expect(db.failed).toHaveBeenCalledWith(expect.objectContaining({ reason: expect.stringContaining("从头重拆") }));
    } finally { await runtime.close(); }
  });

  it("persists scoped refs, restores them in a fresh runtime and sends them to the actual model", async () => {
    await uploadPromptSource();
    let runtime = await promptRuntime();
    await runAsUser("owner-a", () => runtime.startSourceDeconstruction(sourceInput));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(1));
    const scope = JSON.parse((await readAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json"))!);
    expect(scope.promptContext).toMatchObject({ ownerUserId: "owner-a", workflowId: "original-workflow", sourceRevision: db.source!.canonicalSha256, sourceId: sourceInput.sourceId, refs: promptRefs });
    expect(db.saveRefs).toHaveBeenCalledWith(`source:owner-a:${sourceInput.sourceId}`, [promptRefs[1]]);
    expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId: `source:owner-a:${sourceInput.sourceId}`, genre: "suspense", refs: [promptRefs[0]] }));
    expect(db.chat.mock.calls[0]![2][0].content).toContain("执行智能体真实职责");
    await runtime.close(); runtime = await promptRuntime();
    await runAsUser("owner-a", () => withPromptContext({ bookId: "foreign-book", refs: [{ kind: "prompt-template-once", id: "foreign-template" }] }, () => runtime.resumeDeconstruction(sourceInput.sourceId, { workflowId: "original-workflow", promptRefs: [{ kind: "prompt-template-once", id: "current-message" }] })));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(2));
    expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId: `source:owner-a:${sourceInput.sourceId}`, refs: [promptRefs[0]] }));
    expect(db.saveRefs).toHaveBeenCalledOnce();
    expect(db.chat.mock.calls[1]![2][0].content).toContain("选定模板"); await runtime.close();
  });
  it("rebinds a restarted source to the next selected model without replacing its saved scope or evidence", async () => {
    await uploadPromptSource();
    const owner = "owner-a";
    const original = { service: "removed-provider", model: "removed-A" };
    const selected = { service: "new-provider", model: "selected-B" };
    const make = () => promptRuntime({ resolveLLM: async () => ({
      client: { defaults: { maxTokens: 12000 } }, model: executionModel(owner)!.model,
    }) });
    let runtime = await make();
    await runAsUser(owner, () => withExecutionModel(owner, original, () => runtime.startSourceDeconstruction(sourceInput)));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(1));
    const before = await readAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json");
    const index = await readAnalysisFile(sourceInput.sourceId, "story/index/tianwang-index.v2.json");
    expect(db.chat.mock.calls[0]![1]).toBe(original.model);
    const previousCalls = db.chat.mock.calls.length;
    await runtime.close(); runtime = await make();
    await runAsUser(owner, () => withExecutionModel(owner, selected, () => runtime.resumeDeconstruction(sourceInput.sourceId)));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(2));
    expect(db.chat.mock.calls.slice(previousCalls).map(call => call[1])).toEqual(Array(db.chat.mock.calls.length - previousCalls).fill(selected.model));
    expect(db.chat.mock.calls.length).toBeGreaterThan(previousCalls);
    expect(executionModel(owner)).toBeUndefined();
    expect(await readAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json")).toBe(before);
    expect(await readAnalysisFile(sourceInput.sourceId, "story/index/tianwang-index.v2.json")).toBe(index);
    await runtime.close();
  });
  it("preserves a newer manually selected default when resuming an older task", async () => {
    await uploadPromptSource();
    const real = await vi.importActual<typeof import("../../../core/src/creation-loop/prompt-library.js")>("../../../core/src/creation-loop/prompt-library.js");
    const templates = ["old-opening", "new-opening"].map(id => ({ id, business: "deconstruction", step: "opening-chapter", name: id,
      description: "", content: `## 职责\n${id}\n## 规范\n原文证据\n## 输出\nJSON`, tags: [], enabled: true, isDefault: false }));
    // A complete library keeps this selection test out of first-access initialization.
    const writing = Object.entries(real.PROMPT_STEPS.writing).map(([step, name]) => ({ id: `writing-${step}`, business: "writing", step, name,
      description: "", content: `## 职责\n${name}`, tags: [], enabled: true, isDefault: true }));
    const agents = writing.map(template => ({ id: `agent-${template.id}`, business: "writing", step: template.step, name: template.name,
      description: "", systemPrompt: template.content, enabled: true }));
    db.config.mockResolvedValue(JSON.stringify({ templates: [...templates, ...writing], routes: [], agents }));
    const pins = new Map<string, { templateId: string; source: string }>();
    // The real resolver/save functions run against an isolated in-memory SQL boundary.
    db.promptQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      if (!sql.includes("book_prompt_selection")) return [];
      const key = `${params[0]}:deconstruction:opening-chapter`;
      const previous = pins.get(key);
      if (sql.startsWith("SELECT")) return previous ? [{ slot: "deconstruction:opening-chapter", selection: previous }] : [];
      const next = JSON.parse(String(params[2]));
      if (!sql.includes("RETURNING selection") || !previous || previous.templateId === params[3]) pins.set(key, next);
      return sql.includes("RETURNING selection") ? [{ selection: pins.get(key) }] : [];
    });
    db.saveRefs.mockImplementation(real.saveBookPromptReferences);
    db.prompt.mockImplementation(real.resolveStepPrompt);
    const originalRefs = [{ kind: "prompt-template" as const, id: "old-opening" }];
    const namespace = `source:owner-a:${sourceInput.sourceId}`;
    let runtime = await promptRuntime();
    try {
      await runAsUser("owner-a", () => runtime.startSourceDeconstruction({ ...sourceInput, promptRefs: originalRefs }));
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(1));
      expect(db.chat.mock.calls[0]![2][0].content).toContain("old-opening");
      await real.saveBookPromptReferences(namespace, [{ kind: "prompt-template", id: "new-opening" }]);
      await runtime.close(); runtime = await promptRuntime(); db.chat.mockClear();
      await runAsUser("owner-a", () => withPromptContext({ refs: originalRefs }, () => runtime.resumeDeconstruction(sourceInput.sourceId, { workflowId: sourceInput.workflowId, promptRefs: originalRefs })));
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(2));
      expect(db.saveRefs).toHaveBeenCalledOnce();
      expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId: namespace, refs: [] }));
      expect(pins.get(`${namespace}:deconstruction:opening-chapter`)?.templateId).toBe("new-opening");
      expect(db.chat.mock.calls[0]![2][0].content).toContain("new-opening");
      expect(db.chat.mock.calls[0]![2][0].content).not.toContain("old-opening");
      expect(JSON.parse((await readAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json"))!).promptContext.refs).toEqual(originalRefs);
    } finally { await runtime.close(); }
  });
  it.each(["owner", "revision", "workflow", "legacy"])("does not restore foreign or unbound refs (%s)", async mismatch => {
    await uploadPromptSource();
    const context = { ownerUserId: mismatch === "owner" ? "other-owner" : "owner-a", workflowId: "original-workflow", sourceRevision: mismatch === "revision" ? "old-revision" : db.source!.canonicalSha256,
      sourceId: sourceInput.sourceId, bookId: sourceInput.sourceId, refs: promptRefs, genre: "suspense" };
    await putAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json", JSON.stringify({ chapterNumbers: [1], promptContext: mismatch === "legacy" ? { refs: promptRefs } : context }));
    const runtime = await promptRuntime();
    await runAsUser("owner-a", () => runtime.resumeDeconstruction(sourceInput.sourceId, { workflowId: mismatch === "workflow" ? "another-workflow" : "original-workflow", promptRefs }));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
    expect(db.saveRefs).not.toHaveBeenCalled();
    expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId: undefined, refs: [] }));
    await runtime.close();
  });
  it("does not persist refs before execution identity authorization succeeds", async () => {
    await uploadPromptSource(); const runtime = await promptRuntime({ runAsSourceOwner: async () => { throw new Error("OWNER_DENIED"); } });
    await expect(runAsUser("owner-a", () => runtime.startSourceDeconstruction(sourceInput))).rejects.toThrow("OWNER_DENIED");
    expect(db.saveRefs).not.toHaveBeenCalled(); expect(await readAnalysisFile(sourceInput.sourceId, "deconstruction-scope.json")).toBeNull();
    expect(db.chat).not.toHaveBeenCalled(); expect(db.released).toHaveBeenCalledOnce(); await runtime.close();
  });

  it("isolates two users selecting templates on the same shared source", async () => {
    await uploadPromptSource(); const runtime = await promptRuntime();
    await runAsUser("owner-a", () => runtime.startSourceDeconstruction(sourceInput));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(1));
    await runAsUser("owner-b", () => runtime.startSourceDeconstruction({ ...sourceInput, workflowId: "workflow-b" }));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(2));
    expect(db.saveRefs.mock.calls.map(call => call[0])).toEqual([`source:owner-a:${sourceInput.sourceId}`, `source:owner-b:${sourceInput.sourceId}`]);
    expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId: `source:owner-b:${sourceInput.sourceId}` })); await runtime.close();
  });
  it("reads the existing opening profile genre during recovery", async () => {
    await uploadPromptSource();
    const runtime = await promptRuntime({ getGraph: async () => ({ executeRead: async (query: string) => query.includes("g.genre AS genre") ? [{ genre: "suspense", subGenre: "密室" }] : [], executeWrite: async () => null }) });
    await runAsUser("owner-a", () => runtime.resumeDeconstruction(sourceInput.sourceId));
    await vi.waitFor(() => expect(db.released).toHaveBeenCalledOnce());
    expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ genre: "suspense 密室", refs: [], bookId: undefined })); await runtime.close();
  });
  it("persists book refs in book storage and recovers with its ordinary book ID", async () => {
    db.source = null; const projectRoot = await mkdtemp(join(tmpdir(), "deconstruction-prompts-"));
    const bookId = "book-prompt-fixture", bookDir = join(projectRoot, "books", bookId), text = "林簿在雨城打开玄镜。";
    await getBookPersistence().saveBook({ id: bookId, title: "已有书籍", genre: "悬疑", status: "active", platform: "qidian", createdAt: "2026-09-12T00:00:00.000Z", updatedAt: "2026-09-12T00:00:00.000Z" } as never);
    await mkdir(join(bookDir, "chapters"), { recursive: true }); await writeFile(join(bookDir, "chapters", "1.md"), text);
    const index = tianwangIndexFixture({ bookId, chapters: [text] }); await new TianwangNovelIndexStore(bookDir).save(index);
    let runtime = await promptRuntime({ projectRoot });
    try {
      await runAsUser("owner-a", () => runtime.startDeconstruction({ ...sourceInput, bookId, author: "作者" }));
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(1));
      expect(db.saveRefs).toHaveBeenCalledWith(bookId, [promptRefs[1]]);
      const raw = await getBookPersistence().readFile(bookId, "deconstruction-scope.json");
      expect(JSON.parse(raw!).promptContext).toMatchObject({ ownerUserId: "owner-a", bookId, sourceRevision: index.sourceRevision, refs: promptRefs });
      await runtime.close(); runtime = await promptRuntime({ projectRoot });
      await runAsUser("owner-a", () => runtime.resumeDeconstruction(bookId, { workflowId: sourceInput.workflowId }));
      await vi.waitFor(() => expect(db.released).toHaveBeenCalledTimes(2));
      expect(db.prompt).toHaveBeenLastCalledWith("deconstruction", "opening-chapter", expect.objectContaining({ bookId, refs: [promptRefs[0]] }));
      expect((await new TianwangNovelIndexStore(bookDir).load()).sourceRevision).toBe(index.sourceRevision);
    } finally { await runtime.close(); await rm(projectRoot, { recursive: true, force: true }); }
  });

});
