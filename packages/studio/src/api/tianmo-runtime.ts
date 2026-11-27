import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  ProjectConfigSchema,
  TianmoScheduleConfigSchema,
  createSkillRegistry,
  fetchWithProxy,
  loadConfiguredCapabilitySkills,
  type ProjectConfig,
  type TianmoScheduleConfig,
  type SimulationSeed,
} from "@skoob/core";
import {
  TianmoScheduler,
  TianmoService,
  TianmoServiceCheckpointSchema,
  SubscribedHotboardTrendSource,
  SUBSCRIBED_HOTBOARD_SOURCE_ID,
  assembleConfiguredTrendSources,
  buildHotboardInspirationCheckpoint,
  resolveTianmoDirectionSkills,
  type HotboardItem,
  type HotboardService,
  type TianmoFictionalizer,
  type TianmoRun,
  type TianmoSchedule,
  type TianmoScheduleStorePort,
} from "@skoob/tianmo";
import { TianmoWorker } from "./tianmo-worker.js";
import {
  upsertTianmoSchedule, readTianmoSchedule, listTianmoSchedules, listDueTianmoSchedules,
  advanceTianmoSchedule, enqueueTianmoRun, readTianmoRun, listTianmoRuns,
  listSuccessfulTianmoRuns, listLatestSuccessfulTianmoRuns, hasActiveTianmoRun,
  listRetryableTianmoRuns, claimTianmoRun, renewTianmoLease, ownsActiveTianmoLease,
  updateTianmoCheckpoint, failTianmoRun, completeTianmoRun,
} from "@skoob/core/db";

/**
 * 队列存储的适配层：把 `@skoob/core/db` 那组函数装成引擎要的端口。
 *
 * 引擎不直接引 core/db —— 它只认端口，这样调度算法用一个内存假实现就能测
 * （见 tianmo 包的 helpers/fake-schedule-store.ts）。`now` 由这里注入，
 * 存储那边不自己读时钟，用例才好把时间捏在手里。
 */
function createScheduleStore(now: () => Date): TianmoScheduleStorePort & {
  upsertSchedule(schedule: TianmoSchedule): Promise<void>;
  listSchedules(): Promise<ReadonlyArray<TianmoSchedule>>;
  listRuns(options: { readonly scheduleId?: string; readonly limit: number }): Promise<ReadonlyArray<TianmoRun>>;
  ownsActiveLease(runId: string, ownerId: string): Promise<boolean>;
  renewLease(runId: string, ownerId: string, leaseMs: number): Promise<boolean>;
  failRun(
    runId: string, ownerId: string, checkpoint: Readonly<Record<string, unknown>>,
    error: string, options?: { readonly retryable?: boolean },
  ): Promise<void>;
} {
  const undef = <T>(v: T | null): T | undefined => v ?? undefined;
  return {
    upsertSchedule: (schedule) => upsertTianmoSchedule(schedule as never),
    listSchedules: () => listTianmoSchedules() as never,
    listDueSchedules: (at) => listDueTianmoSchedules(at) as never,
    readSchedule: async (id) => undef(await readTianmoSchedule(id)) as never,
    advanceSchedule: (id, nextRunAt, lastRunAt) => advanceTianmoSchedule(id, nextRunAt, lastRunAt),
    enqueueRun: (scheduleId, scheduledAt, checkpoint) =>
      enqueueTianmoRun(scheduleId, scheduledAt, checkpoint) as never,
    readRun: async (runId) => undef(await readTianmoRun(runId)) as never,
    listRuns: (o) => listTianmoRuns(o) as never,
    hasActiveRun: (scheduleId, at) => hasActiveTianmoRun(scheduleId, at),
    listRetryableRuns: (at) => listRetryableTianmoRuns(at) as never,
    listSuccessfulRuns: (scheduleId, limit) => listSuccessfulTianmoRuns(scheduleId, limit) as never,
    listLatestSuccessfulRuns: (limit) => listLatestSuccessfulTianmoRuns(limit) as never,
    claimRun: (runId, ownerId, leaseMs) => claimTianmoRun(runId, ownerId, leaseMs, now()),
    renewLease: (runId, ownerId, leaseMs) => renewTianmoLease(runId, ownerId, leaseMs, now()),
    ownsActiveLease: (runId, ownerId) => ownsActiveTianmoLease(runId, ownerId, now()),
    updateCheckpoint: (runId, ownerId, checkpoint) =>
      updateTianmoCheckpoint(runId, ownerId, checkpoint, now()),
    failRun: (runId, ownerId, checkpoint, error, o) =>
      failTianmoRun(runId, ownerId, checkpoint, error, now(), o),
    completeRun: (runId, ownerId, status, checkpoint, error) =>
      completeTianmoRun(runId, ownerId, status, checkpoint, now(), error),
  };
}

type ScheduleStore = ReturnType<typeof createScheduleStore>;

export interface StudioTianmoRuntimeOptions {
  readonly projectRoot: string;
  loadConfig(): Promise<ProjectConfig>;
  saveConfig?(config: ProjectConfig): Promise<void>;
  createFictionalizer(config: ProjectConfig): Promise<TianmoFictionalizer>;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly now?: () => Date;
  readonly ownerId?: string;
  readonly onError?: (error: Error, runId: string) => void;
  /** ④ 采集→智能体库:seed 产出后写库(公共卡)。 */
  readonly onSeedGenerated?: (seed: SimulationSeed) => void;
  /**
   * 热榜订阅运行时(DB 单一配置源):schedule.sourceIds 里的保留字 "hotboard"
   * 由 SubscribedHotboardTrendSource 承接,按 DB 开关展开平台。
   */
  readonly hotboard?: {
    readonly service: HotboardService;
    readonly listSubscriptions: () => Promise<ReadonlyArray<{ readonly boardId: string; readonly enabled: boolean }>>;
  };
}

export interface StudioTianmoRuntime {
  readonly enabled: boolean;
  start(): Promise<void>;
  tick(): Promise<void>;
  close(): Promise<void>;
  /* 队列迁 Postgres 后全部异步。 */
  listSchedules(): Promise<ReadonlyArray<TianmoSchedule>>;
  listScheduleConfigs(): Promise<ProjectConfig["tianmo"]["schedules"]>;
  listSourceConfigs(): Promise<ProjectConfig["tianmo"]["sources"]>;
  listRuns(options?: { readonly scheduleId?: string; readonly limit?: number }): Promise<ReadonlyArray<TianmoRun>>;
  readRun(runId: string): Promise<TianmoRun | undefined>;
  enqueueImmediateScan(scheduleId: string): Promise<TianmoRun>;
  enqueueSignalInspiration(sourceRunId: string, clusterId: string): Promise<TianmoRun>;
  /** 热榜→灵感直通:选中热榜条目组装成信号簇 run,复用既有魔改管线。 */
  enqueueHotboardInspiration(input: {
    readonly items: ReadonlyArray<{ readonly boardId: string; readonly item: HotboardItem }>;
  }): Promise<TianmoRun>;
  updateSchedule(schedule: TianmoScheduleConfig): Promise<TianmoSchedule>;
}

export async function createStudioTianmoRuntime(
  options: StudioTianmoRuntimeOptions,
): Promise<StudioTianmoRuntime> {
  const config = await options.loadConfig();
  const now = options.now ?? (() => new Date());
  const store = createScheduleStore(now);
  if (!config.tianmo.enabled) return disabledRuntime();

  const scheduler = new TianmoScheduler({ now });
  await syncSchedules(store, scheduler, config, now());
  const fetchImpl = options.fetchImpl
    ?? ((input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => fetchWithProxy(input, init, config.llm.proxyUrl));
  const configuredSources = assembleConfiguredTrendSources(config.tianmo.sources, {
    fetchImpl,
    ...(options.hotboard ? { hotboardService: options.hotboard.service } : {}),
  });
  // 保留字 "hotboard":DB 订阅驱动的复合源,热榜平台清单/启停不在 JSON 里。
  const sources = new Map(configuredSources);
  if (options.hotboard) {
    sources.set(SUBSCRIBED_HOTBOARD_SOURCE_ID, new SubscribedHotboardTrendSource({
      service: options.hotboard.service,
      subscriptions: options.hotboard.listSubscriptions,
    }));
  }
  const fictionalizer = await options.createFictionalizer(config);
  const service = new TianmoService({
    store,
    sources,
    fictionalizer,
    // ④ 采集→智能体库:seed 产出后,detectedEntities(现实人物/机构)→ 全局库(公共卡)。
    ...(options.onSeedGenerated ? { onSeedGenerated: options.onSeedGenerated } : {}),
  });
  /* 显式给类型参数：worker 只用到 store 的四个方法，推断会把 TStore 收窄成
     那四个，调度器却要用完整的端口 —— 让它按实际的 store 类型走。 */
  const worker = new TianmoWorker<ScheduleStore, TianmoSchedule>({
    store,
    scheduler,
    service,
    ownerId: options.ownerId ?? `studio-${process.pid}`,
    leaseMs: config.tianmo.worker.leaseMs,
    pollIntervalMs: config.tianmo.worker.pollIntervalMs,
    async resolveRunInput(schedule) {
      const current = await options.loadConfig();
      const configured = current.tianmo.schedules.find((candidate) => candidate.id === schedule.id);
      if (!current.tianmo.enabled || !configured) {
        throw new Error(`Tianmo schedule ${schedule.id} is no longer enabled in project config.`);
      }
      const loaded = await loadConfiguredCapabilitySkills();
      if (loaded.diagnostics.length > 0) {
        throw new Error(`Tianmo Skill load failed: ${loaded.diagnostics.map((item) => `${item.path}: ${item.message}`).join("; ")}`);
      }
      const registry = createSkillRegistry(loaded);
      const directionIds = [...new Set(registry.listSkills().filter(skill => skill.id.startsWith("tianmo-") || skill.sessionKinds.includes("tianmo"))
        .map(skill => skill.assetId ? `asset:${skill.assetId}` : skill.id))];
      const directionSkills = resolveTianmoDirectionSkills((await Promise.all(directionIds.map(id => registry.loadSkill(id)))).filter(skill => skill !== undefined));
      if (directionSkills.length === 0) throw new Error("Tianmo requires at least one direction Skill.");
      return { ...runInput(configured), directionSkills };
    },
    onError: options.onError,
  });
  let closed = false;
  return {
    enabled: true,
    start: () => worker.start(),
    tick: async () => {
      await worker.tick();
      /*
       * 采集落库 + 发布（榜天下 hot-news 模式）：
       * 数据第一归宿是 PG（tianmo_topic / tianmo_hot_item），落库后发
       * hotboard:collected 事件，脑洞生成等频道自动消费——读侧（首页榜单/
       * 聚合/搜索）永远只读库，不再实时现拉平台。
       * 落库失败只告警：采集本身已完成，不能因为分析链路回滚。
       */
      try {
        const hotboard = options.hotboard;
        if (!hotboard) return;
        const boardIds = (await hotboard.listSubscriptions() ?? [])
          .filter((entry) => entry.enabled)
          .map((entry) => entry.boardId);
        if (boardIds.length === 0) return;
        const { persistHotboardCollection } = await import("./tianmo-hotboard-persistence.js");
        await persistHotboardCollection({ service: hotboard.service, boardIds });
      } catch (error) {
        console.warn("[tianmo] 热点落库失败（不影响采集）:", error instanceof Error ? error.message : String(error));
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      worker.stop();
    },
    listSchedules: () => store.listSchedules(),
    async listScheduleConfigs() {
      return (await options.loadConfig()).tianmo.schedules;
    },
    async listSourceConfigs() {
      return (await options.loadConfig()).tianmo.sources;
    },
    listRuns: (filter = {}) => store.listRuns({
      ...(filter.scheduleId ? { scheduleId: filter.scheduleId } : {}),
      limit: filter.limit ?? 50,
    }),
    readRun: (runId) => store.readRun(runId),
    async enqueueImmediateScan(scheduleId) {
      const schedule = await store.readSchedule(scheduleId);
      if (!schedule) throw new Error(`Tianmo schedule ${scheduleId} not found.`);
      return store.enqueueRun(schedule.id, await nextAvailableRunAt(store, schedule.id, now().getTime()));
    },
    async enqueueSignalInspiration(sourceRunId, clusterId) {
      const sourceRun = await store.readRun(sourceRunId);
      if (!sourceRun) throw new Error(`Tianmo run ${sourceRunId} not found.`);
      const sourceCheckpoint = TianmoServiceCheckpointSchema.parse(sourceRun.checkpoint);
      if (!sourceCheckpoint.snapshot) throw new Error(`Tianmo run ${sourceRunId} has no trend snapshot.`);
      const cluster = sourceCheckpoint.clusters.find((candidate) => candidate.id === clusterId);
      if (!cluster) throw new Error(`Tianmo signal ${clusterId} not found in run ${sourceRunId}.`);
      const existing = (await store.listRuns({ scheduleId: sourceRun.scheduleId, limit: 1_000 })).find((run) => {
        const origin = run.checkpoint.origin;
        if (!origin || typeof origin !== "object" || Array.isArray(origin)) return false;
        const originRecord = origin as Readonly<Record<string, unknown>>;
        const matches = originRecord.kind === "manual-signal"
          && originRecord.sourceRunId === sourceRunId
          && originRecord.clusterId === clusterId;
        return matches;
      });
      if (existing) return existing;
      const clusterItemIds = new Set(cluster.itemIds);
      const snapshot = {
        ...sourceCheckpoint.snapshot,
        items: sourceCheckpoint.snapshot.items.filter((item) => clusterItemIds.has(item.id)),
      };
      const scheduledAt = await nextAvailableRunAt(
        store,
        sourceRun.scheduleId,
        Math.max(now().getTime(), Date.parse(sourceRun.scheduledAt) + 1),
      );
      return store.enqueueRun(sourceRun.scheduleId, scheduledAt, {
        stage: "clustered",
        origin: { kind: "manual-signal", sourceRunId, clusterId },
        snapshot,
        clusters: [cluster],
        seeds: [],
        usedTokens: 0,
        budgetExhausted: false,
        fictionalizationAttempts: [],
      });
    },
    async enqueueHotboardInspiration(input) {
      const schedules = await store.listSchedules();
      const schedule = schedules.find((candidate) => candidate.enabled) ?? schedules[0];
      if (!schedule) throw new Error("Tianmo has no schedule to attach hotboard inspirations.");
      const scheduledAt = await nextAvailableRunAt(store, schedule.id, now().getTime());
      const { snapshot, clusters } = buildHotboardInspirationCheckpoint({
        items: input.items,
        scheduledAt,
        snapshotId: `hotboard:${scheduledAt}`,
      });
      const cluster = clusters[0]!;
      const digest = createHash("sha256").update(cluster.itemIds.join("\n")).digest("hex");
      const existing = (await store.listRuns({ scheduleId: schedule.id, limit: 1_000 })).find((run) => {
        const origin = run.checkpoint.origin;
        if (!origin || typeof origin !== "object" || Array.isArray(origin)) return false;
        const originRecord = origin as Readonly<Record<string, unknown>>;
        return originRecord.kind === "hotboard-signal" && originRecord.digest === digest;
      });
      if (existing) return existing;
      return store.enqueueRun(schedule.id, scheduledAt, {
        stage: "clustered",
        origin: { kind: "hotboard-signal", digest },
        snapshot,
        clusters: [cluster],
        seeds: [],
        usedTokens: 0,
        budgetExhausted: false,
        fictionalizationAttempts: [],
      });
    },
    async updateSchedule(schedule) {
      if (!options.saveConfig) throw new Error("Tianmo schedule persistence is not configured.");
      const parsed = TianmoScheduleConfigSchema.parse(schedule);
      const current = await options.loadConfig();
      if (!current.tianmo.schedules.some((candidate) => candidate.id === parsed.id)) {
        throw new Error(`Tianmo schedule ${parsed.id} is not configured.`);
      }
      const next = ProjectConfigSchema.parse({
        ...current,
        tianmo: {
          ...current.tianmo,
          schedules: current.tianmo.schedules.map((candidate) => candidate.id === parsed.id ? parsed : candidate),
        },
      });
      await options.saveConfig(next);
      await syncSchedules(store, scheduler, next, now());
      const persisted = await store.readSchedule(parsed.id);
      if (!persisted) throw new Error(`Tianmo schedule ${parsed.id} was not persisted.`);
      return persisted;
    },
  };
}

function disabledRuntime(): StudioTianmoRuntime {
  let closed = false;
  return {
    enabled: false,
    async start() {},
    async tick() {},
    async close() {
      if (closed) return;
      closed = true;
    },
    async listSchedules() { return []; },
    async listScheduleConfigs() { return []; },
    async listSourceConfigs() { return []; },
    async listRuns() { return []; },
    async readRun() { return undefined; },
    async enqueueImmediateScan() {
      throw new Error("Tianmo is disabled in project config.");
    },
    async enqueueSignalInspiration() {
      throw new Error("Tianmo is disabled in project config.");
    },
    async enqueueHotboardInspiration() {
      throw new Error("Tianmo is disabled in project config.");
    },
    async updateSchedule() {
      throw new Error("Tianmo is disabled in project config.");
    },
  };
}

async function syncSchedules(
  store: ScheduleStore,
  scheduler: TianmoScheduler,
  config: ProjectConfig,
  now: Date,
): Promise<void> {
  const configuredIds = new Set(config.tianmo.schedules.map((schedule) => schedule.id));
  for (const persisted of await store.listSchedules()) {
    if (configuredIds.has(persisted.id) || !persisted.enabled) continue;
    await store.upsertSchedule({ ...persisted, enabled: false });
  }
  for (const configured of config.tianmo.schedules) {
    const persisted = await store.readSchedule(configured.id);
    const unchangedClock = persisted?.cron === configured.cron && persisted.timezone === configured.timezone;
    await store.upsertSchedule({
      id: configured.id,
      enabled: configured.enabled,
      timezone: configured.timezone,
      cron: configured.cron,
      sourceIds: configured.sourceIds,
      maxItemsPerRun: configured.maxItemsPerRun,
      maxSeedsPerRun: configured.maxSeedsPerRun,
      nextRunAt: unchangedClock && persisted ? persisted.nextRunAt : scheduler.nextRunAt(configured.cron, configured.timezone, now),
      ...(persisted?.lastRunAt ? { lastRunAt: persisted.lastRunAt } : {}),
      catchUpPolicy: configured.catchUpPolicy,
      overlapPolicy: configured.overlapPolicy,
      maxAttempts: configured.maxAttempts,
      retryBackoffMs: configured.retryBackoffMs,
      freshnessDeadlineMs: configured.freshnessDeadlineMs,
    });
  }
}

function runInput(schedule: TianmoScheduleConfig) {
  return {
    genre: schedule.genre,
    constraints: schedule.constraints,
    protectedTerms: schedule.protectedTerms,
    maxTokens: schedule.maxTokens,
    maxDurationMs: schedule.maxDurationMs,
  };
}

async function nextAvailableRunAt(
  store: ScheduleStore, scheduleId: string, candidateMs: number,
): Promise<string> {
  const occupied = new Set((await store.listRuns({ scheduleId, limit: 1_000 })).map((run) => run.scheduledAt));
  let timestamp = candidateMs;
  while (occupied.has(new Date(timestamp).toISOString())) timestamp += 1;
  return new Date(timestamp).toISOString();
}
