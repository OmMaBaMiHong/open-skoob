import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, afterAll, beforeEach, describe, expect, it, vi, beforeAll } from "vitest";
import {
  createTianmoEntityAnalysis,
  type SimulationSeed,
  type WorkflowSnapshot,
} from "@skoob/core";
import {
  upsertTianmoSchedule, enqueueTianmoRun, claimTianmoRun, completeTianmoRun,
  queryStrict,
} from "@skoob/core/db";
import {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "./test-helpers/pg-store.js";
import { createEngineRoutes } from "./engine-routes.js";
import { executionModel } from "./execution-model.js";
import type { StudioTianmoRuntime } from "./tianmo-runtime.js";
import {
  TianwangKnowledgeGraphUnavailableError,
  type StudioTianwangRuntime,
} from "./tianwang-runtime.js";

const NOW = "2026-07-25T12:00:00.000Z";
const roots: string[] = [];
const seedEntityAnalysis = createTianmoEntityAnalysis("cluster:vault", [{
  kind: "organization",
  name: "现实甲公司",
  evidence: [{ sourceEventId: "trend:1", sourceUrl: "https://news.example/trend-1", excerpt: "现实甲公司宣布调整规则" }],
}]);

function seed(): SimulationSeed {
  return {
    id: "seed:vault",
    sourceClusterId: "cluster:vault",
    trendSnapshotIds: ["snapshot:daily"],
    status: "draft",
    genre: "玄幻",
    premise: "边城灵脉突然苏醒。",
    incitingIncident: "守脉人公开灵脉开启。",
    actors: [
      { id: "keeper", role: "守脉人", publicGoal: "维持秩序", hiddenGoal: "寻找师父", resources: ["封山令"], constraints: [] },
      { id: "lin", role: "游侠", publicGoal: "调查真相", hiddenGoal: "夺回信物", resources: ["旧地图"], constraints: [] },
      { id: "scribe", role: "史官", publicGoal: "记录异变", hiddenGoal: "寻找失落档案", resources: ["残卷"], constraints: [] },
    ],
    factions: ["守山盟", "行旅会"],
    locations: ["北岭", "边城"],
    rules: ["灵脉迁移"],
    triggers: ["封锁令"],
    sourceEventIds: ["trend:1"],
    entityAnalysis: seedEntityAnalysis,
    transformationReport: {
      quotesRemoved: 1,
      protectedTermHashes: [],
      industryShift: "宗门争夺",
      locationShift: "边城",
      timeShift: "架空纪年",
      similarityScore: 0.02,
      similarityRisk: "low",
    },
    usageTokens: 20,
  };
}

/* 采集队列已迁 Postgres：夹具直接往库里放一条跑成功的运行。 */
async function projectRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "skoob-engine-routes-"));
  roots.push(root);
  const at = new Date(NOW);
  await upsertTianmoSchedule({
    id: "daily", enabled: true, timezone: "UTC", cron: "0 12 * * *", sourceIds: ["fixture"],
    maxItemsPerRun: 10, maxSeedsPerRun: 1, nextRunAt: NOW,
    catchUpPolicy: "latest", overlapPolicy: "skip",
    maxAttempts: 3, retryBackoffMs: 60_000, freshnessDeadlineMs: 172_800_000,
  });
  const run = await enqueueTianmoRun("daily", NOW, {}, () => "tianmo-run");
  await claimTianmoRun(run.id, "fixture-worker", 60_000, at);
  await completeTianmoRun(run.id, "fixture-worker", "succeeded", {
    stage: "completed",
    seeds: [seed()],
    clusters: [],
    usedTokens: 20,
    budgetExhausted: false,
  }, at);
  return root;
}

async function approveSeed(app: ReturnType<typeof createEngineRoutes>): Promise<void> {
  const review = await app.request("/api/v1/tianmo/seeds/seed%3Avault/review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      decision: "approve",
      reviewer: "author",
      analysisDigest: seedEntityAnalysis.digest,
      emptyAnalysisConfirmed: false,
      resolutions: [{ entityId: seedEntityAnalysis.detectedEntities[0]!.id, resolution: "confirmed_removed" }],
    }),
  });
  expect(review.status).toBe(200);
}

/* 这一组要碰采集队列与种子审阅两张真表，所以跑真实迁移建隔离 schema。 */
const describeDb = hasCatalogDatabase ? describe : describe.skip;

it("forwards evidence page offsets and rejects invalid cursors before reading", async () => {
  const runtime = tianwangRuntime();
  const read = vi.spyOn(runtime, "readNovelSkillEvidence");
  const app = createEngineRoutes({ projectRoot: tmpdir(), tianwangRuntime: runtime });
  const path = "/api/v1/tianwang/skills/novel-source-test/evidence/chapter-1";
  expect((await app.request(`${path}?offset=4000&maxCharacters=2000`)).status).toBe(200);
  expect(read).toHaveBeenLastCalledWith({ skillId: "novel-source-test", nodeId: "chapter-1", offset: 4000, maxCharacters: 2000 });
  expect((await app.request(path)).status).toBe(200);
  expect(read).toHaveBeenLastCalledWith({ skillId: "novel-source-test", nodeId: "chapter-1", offset: 0, maxCharacters: 2000 });
  for (const offset of ["-1", "0.5", "NaN", "9007199254740992"]) {
    expect((await app.request(`${path}?offset=${offset}`)).status).toBe(400);
  }
  expect(read).toHaveBeenCalledTimes(2);
  read.mockRestore();
});

describeDb("engine routes durable projection", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => { pg = await createPgCatalogSchema("engine-routes"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });
  afterAll(async () => { await pg.cleanup(); });


  it("rejects duplicate workflow ids, missing inputs, invalid contracts, and illegal transitions", async () => {
    const root = await projectRoot();
    const runtime = tianwangRuntime();
    const app = createEngineRoutes({ projectRoot: root, tianwangRuntime: runtime });
    for (const bookId of ["book-1", "missing-book"]) {
      await queryStrict(
        "INSERT INTO book(slug,title,config,owner_user_id) VALUES ($1,$1,'{}',$2)",
        [bookId, "engine-owner"],
      );
    }
    const authHeaders = {
      Authorization: "Bearer engine-owner-test",
      "X-Skoob-User": "engine-owner",
    };

    vi.mocked(runtime.startNovelIndex).mockRejectedValueOnce(new Error("Workflow duplicate-index already exists."));
    expect((await app.request("/api/v1/books/book-1/index", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ workflowId: "duplicate-index" }),
    })).status).toBe(409);

    vi.spyOn(runtime, "readBookIndex").mockRejectedValueOnce(new Error("Book missing-book not found."));
    expect((await app.request("/api/v1/books/missing-book/index", { headers: authHeaders })).status).toBe(404);

    const deconstructionBody = {
      workflowId: "invalid-deconstruction",
      author: "作者甲",
      license: "owned",
      version: "1.0.0",
      genres: ["悬疑"],
      stages: ["outline"],
    };
    expect((await app.request("/api/v1/books/book-1/deconstructions", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ ...deconstructionBody, license: "unknown" }),
    })).status).toBe(400);
    expect((await app.request("/api/v1/books/book-1/deconstructions", {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ ...deconstructionBody, stages: ["copy-source-prose"] }),
    })).status).toBe(400);

    // 拆书没有人工评审门了：七师的门禁是确定性断言，过不了就停，没有"放行"这个动作。
    // 所以这里只验入参校验，不再有 review/resume 的状态机断言。
  });

  it("does not report a successful resume while the previous executor still holds its lock", async () => {
    const root = await projectRoot();
    const runtime = tianwangRuntime();
    runtime.resumeDeconstruction = vi.fn(async () => false);
    const app = createEngineRoutes({ projectRoot: root, tianwangRuntime: runtime });
    await queryStrict("INSERT INTO book(slug,title,config,owner_user_id) VALUES ('paused-source','paused','{}','resume-owner')", []);
    await queryStrict("INSERT INTO book_catalog(slug,title) VALUES ('paused-source','paused')", []);
    const response = await app.request("/api/v1/deconstructions/paused-source/resume", {
      method: "POST", headers: { Authorization: "Bearer resume-owner-test", "X-Skoob-User": "resume-owner" },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ resumed: false });
    expect(runtime.resumeDeconstruction).toHaveBeenCalledExactlyOnceWith("paused-source");
  });

  it.each([{}, { remaining: true }, { replayProfiles: true }])("binds the selected model to a new resume execution (%j)", async scope => {
    const root = await projectRoot();
    const runtime = tianwangRuntime();
    const owner = `resume-model-${crypto.randomUUID()}`;
    const slug = `paused-${crypto.randomUUID()}`;
    await queryStrict("INSERT INTO book(slug,title,config,owner_user_id) VALUES ($1,'paused','{}',$2)", [slug, owner]);
    await queryStrict("INSERT INTO book_catalog(slug,title) VALUES ($1,'paused')", [slug]);
    const selected = { service: "new-provider", model: "selected-B" };
    runtime.resumeDeconstruction = vi.fn(async () => {
      await Promise.resolve();
      expect(executionModel(owner)).toEqual(selected);
      expect(executionModel("other-owner")).toBeUndefined();
      return true;
    });
    const app = createEngineRoutes({ projectRoot: root, tianwangRuntime: runtime });
    const response = await app.request(`/api/v1/deconstructions/${slug}/resume`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture", "X-Skoob-User": owner },
      body: JSON.stringify({ ...scope, ...selected }),
    });
    expect(response.status).toBe(200);
    expect(runtime.resumeDeconstruction).toHaveBeenCalledOnce();
    expect(executionModel(owner)).toBeUndefined();
  });
});

function tianmoRuntime(
  updateSchedule: StudioTianmoRuntime["updateSchedule"],
  enqueueSignalInspiration: StudioTianmoRuntime["enqueueSignalInspiration"] = () => { throw new Error("not used"); },
): StudioTianmoRuntime {
  return {
    enabled: true,
    async start() {},
    async tick() {},
    async close() {},
    async listSchedules() { return []; },
    async listScheduleConfigs() { return []; },
    async listSourceConfigs() { return []; },
    async listRuns() { return []; },
    readRun: () => undefined,
    enqueueImmediateScan() { throw new Error("not used"); },
    enqueueSignalInspiration,
    updateSchedule,
  };
}

function tianwangRuntime(): StudioTianwangRuntime & {
  readonly startNovelIndex: ReturnType<typeof vi.fn<StudioTianwangRuntime["startNovelIndex"]>>;
  readonly readEvents: ReturnType<typeof vi.fn<StudioTianwangRuntime["readEvents"]>>;
  readonly resume: ReturnType<typeof vi.fn<StudioTianwangRuntime["resume"]>>;
  readonly tick: ReturnType<typeof vi.fn<StudioTianwangRuntime["tick"]>>;
  readonly queryNovelSkill: ReturnType<typeof vi.fn<StudioTianwangRuntime["queryNovelSkill"]>>;
} {
  const snapshot = workflowSnapshot();
  return {
    async start() {},
    tick: vi.fn(async () => {}),
    async close() {},
    listWorkflowIds: () => [snapshot.workflowId],
    classifyWorkflow: (workflowId) => ({
      supported: true,
      kind: workflowId.startsWith("index-")
        ? "novel-index"
        : workflowId.startsWith("loop-")
          ? "creation-loop"
          : "deconstruction",
      bookId: workflowId.startsWith("loop-") ? "new-book" : "book-1",
      status: "queued",
    }),
    readWorkflow: () => snapshot,
    knowledgeGraphStatus: () => ({ status: "available" }),
    readExecutionModel: vi.fn(async () => undefined),
    readEvents: vi.fn((_workflowId: string, _after?: number) => [{
      id: "event-2",
      workflowId: snapshot.workflowId,
      sequence: 2,
      type: "workflow.started",
      occurredAt: NOW,
      data: {},
      causationId: null,
      correlationId: null,
    }]),
    async runNext() { return snapshot; },
    startNovelIndex: vi.fn(async (_input) => snapshot),
    async readBookIndex() { return { index: { bookId: "book-1" }, workflow: snapshot }; },
    async startSourceDeconstruction() { return snapshot; },
    async startDeconstruction() { return snapshot; },
    listDeconstructions: () => [snapshot],
    async readDeconstruction() {
      return {
        workflow: snapshot,
        verifiedArtifacts: [],
        indexGraph: { nodes: [], edges: [], indexedNodes: 0, visibleIndexedNodes: 0 },
        deconstruction: null,
        skill: null,
        publication: null,
        novelSkillPublication: null,
        assets: null,
        sourceSeed: null,
        graph: null,
      };
    },
    queryNovelSkill: vi.fn(async (input) => ({ skillId: input.skillId, results: [] })),
    async listNovelSkills() { return []; },
    async readNovelSkillAsset(input) { return { skillId: input.skillId, asset: { id: input.assetId } }; },
    async readNovelSkillEvidence(input) { return { skillId: input.skillId, text: "evidence", nodeId: input.nodeId }; },
    async exploreNovelSkillGraph(input) { return { skillId: input.skillId, node: { id: input.nodeId }, neighbors: [] }; },
    async startCreationLoop() { return snapshot; },
    async review() { return snapshot; },
    resume: vi.fn(async (_workflowId) => snapshot),
    async cancel() { return snapshot; },
    async publish() { return snapshot; },
  };
}

function workflowSnapshot(): WorkflowSnapshot {
  return {
    workflowId: "deconstruct-book-1",
    mode: "deconstruct",
    createdAt: NOW,
    version: 1,
    status: "queued",
    currentStepId: null,
    steps: [],
  };
}
