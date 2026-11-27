import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { afterEach, beforeEach, describe, expect, it, beforeAll, afterAll, vi } from "vitest";
import {
  ProjectConfigSchema,
  parseSkillManifest,
  type ProjectConfig,
} from "@skoob/core";

/*
 * 方向 Skill 现在从库里按订阅装（asset_content + user_asset_subscription），
 * 不再扫 `.skoob/skills` 目录。用例要喂的是「这个人订阅了什么」，
 * 所以这里替掉装载器本身，正文仍走同一份解析。
 */
let subscribedSkills: ReturnType<typeof parseSkillManifest>[] = [];
vi.mock("@skoob/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@skoob/core")>();
  return { ...actual, loadConfiguredCapabilitySkills: async () => ({ skills: subscribedSkills, diagnostics: [] }) };
});
import { TianmoFictionalizer, type FictionalizationDraft, type TianmoFictionalizerAgent } from "@skoob/tianmo";
import {
  createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema,
} from "./test-helpers/pg-store.js";
import { createStudioTianmoRuntime } from "./tianmo-runtime.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/* 采集队列已迁 Postgres：跑真实迁移建隔离 schema，没配 DB 就整体跳过。 */
const describeDb = hasCatalogDatabase ? describe : describe.skip;

describeDb("Studio Tianmo runtime", () => {
  let pg: PgCatalogSchema;
  beforeAll(async () => { pg = await createPgCatalogSchema("tianmo-runtime"); }, 60_000);
beforeEach(async () => { await pg.truncateAll(); });
  afterAll(async () => { await pg.cleanup(); });

  it("runs an immediate scan through the durable worker and restores it in a fresh process", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-runtime-"));
    roots.push(root);
    const now = new Date("2026-07-25T02:00:00.000Z");
    const feed = await readFile(new URL("../../../engines/tianmo/src/__tests__/fixtures/rsshub-feed.xml", import.meta.url), "utf-8");
    subscribedSkills = [parseSkillManifest([
      "---",
      "id: custom-city-remix",
      "name: 城市异闻",
      "description: 把现实城市事件迁移成架空异闻。",
      "whenToUse: 天魔生成城市题材方向时使用。",
      "triggers: [城市异闻]",
      "sessionKinds: [tianmo, category:novel, step:adaptation]",
      "---",
      "保留事件中的角色功能与利益冲突，迁移城市、行业和年代，并建立一条可以进入仿真的异常规则。",
    ].join("\n"), "db")];
    const config = projectConfig(true);
    const agent: TianmoFictionalizerAgent = {
      async generate(request) {
        expect(request.directionSkills.map((skill) => skill.id)).toEqual([
          "custom-city-remix",
          "tianmo-multiverse",
          "tianmo-urban-martial",
          "tianmo-weird-cosmic-horror",
          "tianmo-xianxia",
        ]);
        return {
          kind: "story",
          titleCandidates: ["资格之城", "凭证纪元", "封锁秩序"],
          synopsis: "架空城的资格规则突然改变引发的博弈。",
          premise: "架空城的资格规则突然改变。",
          incitingIncident: "凭证失效。",
          actors: [
            { id: "candidate", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "查明原因", resources: [], constraints: [] },
            { id: "gatekeeper", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: [], constraints: [] },
          ],
          factions: ["旧议会"],
          locations: ["架空城"],
          rules: ["双凭证确认"],
          triggers: ["封锁"],
          detectedEntities: [],
          industryShift: "能源配给",
          locationShift: "架空城邦",
          timeShift: "架空纪年",
          usageTokens: 50,
        } as unknown as FictionalizationDraft;
      },
    };
    const create = () => createStudioTianmoRuntime({
      projectRoot: root,
      now: () => now,
      ownerId: "studio-test",
      loadConfig: async () => config,
      fetchImpl: async () => new Response(feed, { status: 200 }),
      createFictionalizer: async () => new TianmoFictionalizer(agent),
    });

    const first = await create();
    expect(await first.listSchedules()).toEqual([expect.objectContaining({ id: "daily", sourceIds: ["fiction"] })]);
    const queued = await first.enqueueImmediateScan("daily");
    expect(queued.status).toBe("queued");
    await first.tick();
    expect(await first.readRun(queued.id)).toMatchObject({ status: "succeeded", checkpoint: { stage: "completed" } });
    await first.close();

    const reopened = await create();
    expect(await reopened.readRun(queued.id)).toMatchObject({ status: "succeeded", checkpoint: { seeds: [expect.objectContaining({ status: "draft" })] } });
    await reopened.close();
  });

  it("does not expose immediate scanning while Tianmo is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-runtime-disabled-"));
    roots.push(root);
    const runtime = await createStudioTianmoRuntime({
      projectRoot: root,
      loadConfig: async () => projectConfig(false),
      createFictionalizer: async () => {
        throw new Error("disabled runtime must not construct an LLM fictionalizer");
      },
    });
    expect(await runtime.listSchedules()).toEqual([]);
    await expect(runtime.enqueueImmediateScan("daily")).rejects.toThrow(/disabled/i);
    await expect(runtime.updateSchedule(projectConfig(true).tianmo.schedules[0]!)).rejects.toThrow(/disabled/i);
    await runtime.close();
  });

  it("persists an updated configured schedule and restores it in a fresh process", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-runtime-schedule-"));
    roots.push(root);
    let config = projectConfig(true);
    const create = () => createStudioTianmoRuntime({
      projectRoot: root,
      now: () => new Date("2026-07-25T02:00:00.000Z"),
      loadConfig: async () => config,
      saveConfig: async (next) => { config = next; },
      fetchImpl: async () => new Response("", { status: 200 }),
      createFictionalizer: async () => new TianmoFictionalizer({
        async generate() {
          throw new Error("schedule mutation must not invoke the fictionalizer agent");
        },
      }),
    });
    const first = await create();
    const updated = await first.updateSchedule({
      ...config.tianmo.schedules[0]!,
      timezone: "Asia/Shanghai",
      cron: "30 8 * * *",
      maxSeedsPerRun: 2,
    });
    expect(updated).toMatchObject({
      id: "daily",
      timezone: "Asia/Shanghai",
      cron: "30 8 * * *",
      maxSeedsPerRun: 2,
    });
    expect(config.tianmo.schedules[0]).toMatchObject({ timezone: "Asia/Shanghai", cron: "30 8 * * *" });
    await first.close();

    const reopened = await create();
    expect(await reopened.listSchedules()).toEqual([
      expect.objectContaining({ id: "daily", timezone: "Asia/Shanghai", cron: "30 8 * * *", maxSeedsPerRun: 2 }),
    ]);
    await expect(reopened.updateSchedule({ ...config.tianmo.schedules[0]!, id: "missing" })).rejects.toThrow(/not configured/i);
    await expect(reopened.updateSchedule({ ...config.tianmo.schedules[0]!, sourceIds: ["unknown"] })).rejects.toThrow(/unknown source/i);
    await reopened.close();
  });

  it("queues one selected signal through the worker while its schedule is paused", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-runtime-manual-"));
    roots.push(root);
    const now = new Date("2026-07-25T02:00:00.000Z");
    const feed = await readFile(new URL("../../../engines/tianmo/src/__tests__/fixtures/rsshub-feed.xml", import.meta.url), "utf-8");
    let config = projectConfig(true);
    let calls = 0;
    const runtime = await createStudioTianmoRuntime({
      projectRoot: root,
      now: () => now,
      ownerId: "studio-manual-test",
      loadConfig: async () => config,
      saveConfig: async (next) => { config = next; },
      fetchImpl: async () => new Response(feed, { status: 200 }),
      createFictionalizer: async () => new TianmoFictionalizer({
        async generate() {
          calls += 1;
          return {
            kind: "story",
            titleCandidates: ["旧城夜行者"],
            synopsis: "旧城的夜间通行规则突然反转。",
            premise: "旧城的夜间通行规则突然反转。",
            incitingIncident: "全城凭证在午夜失效。",
            actors: [
              { id: "runner", role: "送信人", publicGoal: "送达密函", hiddenGoal: "寻找失踪亲人", resources: [], constraints: [] },
              { id: "warden", role: "守夜人", publicGoal: "封锁街区", hiddenGoal: "掩盖旧案", resources: [], constraints: [] },
            ],
            factions: ["守夜司"], locations: ["旧城"], rules: ["午夜换证"], triggers: ["钟声"],
            detectedEntities: [], industryShift: "夜行秩序", locationShift: "架空旧城", timeShift: "无名纪年", usageTokens: 40,
          } as unknown as FictionalizationDraft;
        },
      }),
    });

    const scan = await runtime.enqueueImmediateScan("daily");
    await runtime.tick();
    const source = (await runtime.readRun(scan.id))!;
    const cluster = (source.checkpoint.clusters as ReadonlyArray<{ readonly id: string }>)[0]!;
    await runtime.updateSchedule({ ...config.tianmo.schedules[0]!, enabled: false });

    const pausedScan = await runtime.enqueueImmediateScan("daily");
    expect(pausedScan).toMatchObject({ status: "queued", scheduleId: "daily" });

    const queued = await runtime.enqueueSignalInspiration(scan.id, cluster.id);
    expect(queued).toMatchObject({
      status: "queued",
      checkpoint: {
        stage: "clustered",
        origin: { kind: "manual-signal", sourceRunId: scan.id, clusterId: cluster.id },
        clusters: [{ id: cluster.id }],
      },
    });
    expect((await runtime.enqueueSignalInspiration(scan.id, cluster.id)).id).toBe(queued.id);
    await runtime.tick();
    expect((await runtime.readRun(queued.id))?.status).toBe("succeeded");
    expect((await runtime.enqueueSignalInspiration(scan.id, cluster.id)).id).toBe(queued.id);
    expect(calls).toBe(3);
    await runtime.close();
  });

  it("uses the configured proxy for production trend source requests", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-runtime-proxy-"));
    roots.push(root);
    const feed = await readFile(new URL("../../../engines/tianmo/src/__tests__/fixtures/rsshub-feed.xml", import.meta.url), "utf-8");
    const requests: string[] = [];
    const proxy = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/rss+xml" });
      response.end(feed);
    });
    proxy.on("connect", (request, socket) => {
      requests.push(request.url ?? "");
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", () => {
        socket.end([
          "HTTP/1.1 200 OK",
          "Content-Type: application/rss+xml",
          `Content-Length: ${Buffer.byteLength(feed)}`,
          "Connection: close",
          "",
          feed,
        ].join("\r\n"));
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    try {
      const address = proxy.address();
      if (!address || typeof address === "string") throw new Error("Proxy test server did not expose a TCP address.");
      const base = projectConfig(true);
      const config = ProjectConfigSchema.parse({
        ...base,
        llm: { ...base.llm, proxyUrl: `http://127.0.0.1:${address.port}` },
        tianmo: {
          ...base.tianmo,
          sources: [{
            id: "fiction",
            candidates: [{ id: "rss", type: "rss", tier: "rsshub", url: "http://unresolvable.skoob.invalid/feed" }],
          }],
        },
      });
      const runtime = await createStudioTianmoRuntime({
        projectRoot: root,
        now: () => new Date("2026-07-25T02:00:00.000Z"),
        ownerId: "proxy-test",
        loadConfig: async () => config,
        createFictionalizer: async () => new TianmoFictionalizer({
          async generate() {
            return {
              kind: "story",
              titleCandidates: ["资格之城", "凭证纪元", "封锁秩序"],
              synopsis: "架空城的资格规则突然改变引发的博弈。",
              premise: "架空城的资格规则突然改变。",
              incitingIncident: "凭证失效。",
              actors: [
                { id: "candidate", role: "候选人", publicGoal: "恢复资格", hiddenGoal: "查明原因", resources: [], constraints: [] },
                { id: "gatekeeper", role: "守门人", publicGoal: "维持秩序", hiddenGoal: "延迟交接", resources: [], constraints: [] },
              ],
              factions: ["旧议会"],
              locations: ["架空城"],
              rules: ["双凭证确认"],
              triggers: ["封锁"],
              detectedEntities: [],
              industryShift: "能源配给",
              locationShift: "架空城邦",
              timeShift: "架空纪年",
              usageTokens: 50,
            } as unknown as FictionalizationDraft;
          },
        }),
      });
      const run = await runtime.enqueueImmediateScan("daily");
      await runtime.tick();
      expect((await runtime.readRun(run.id))?.status).toBe("succeeded");
      expect(requests.some((request) => request.includes("unresolvable.skoob.invalid"))).toBe(true);
      await runtime.close();
    } finally {
      proxy.closeAllConnections();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });
});

function projectConfig(enabled: boolean): ProjectConfig {
  return ProjectConfigSchema.parse({
    name: "runtime-test",
    version: "0.1.0",
    llm: {
      provider: "custom",
      baseUrl: "https://llm.example/v1",
      apiKey: "",
      model: "fixture",
    },
    tianmo: enabled ? {
      enabled: true,
      sources: [{
        id: "fiction",
        candidates: [{ id: "rss", type: "rss", tier: "rsshub", url: "https://rsshub.example/fiction" }],
      }],
      schedules: [{
        id: "daily",
        enabled: true,
        timezone: "UTC",
        cron: "0 7 * * *",
        sourceIds: ["fiction"],
        maxSeedsPerRun: 1,
        genre: "玄幻",
        constraints: [],
        protectedTerms: [],
        maxTokens: 500,
        maxDurationMs: 10_000,
      }],
      worker: { pollIntervalMs: 30_000, leaseMs: 120_000 },
    } : undefined,
  });
}
