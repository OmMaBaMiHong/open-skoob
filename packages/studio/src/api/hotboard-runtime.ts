import {
  HotboardService,
  HOTBOARD_SOURCES,
  matchHotboardItems,
  getHotboardSource,
  rankHistoryFrom,
  type HotboardCategoryId,
  type HotboardRankHistoryEntry,
  type HotboardSnapshotRecord,
  type HotboardSearchMatch,
} from "@skoob/tianmo";
import { randomUUID } from "node:crypto";
import {
  saveHotboardSnapshot, latestHotboardSnapshots, recentHotboardSnapshots,
  listHotboardSubscriptions, setHotboardSubscription,
  listKeywordBoards, createKeywordBoard, updateKeywordBoard, deleteKeywordBoard,
  type HotboardKeywordBoardRow, type HotboardSnapshotRow,
} from "@skoob/core/db";
import { upsertBrainstormTopicsFromSnapshots } from "@skoob/core/db";
import { getTianmoSettings } from "./tianmo-settings.js";
import { tianmoBus } from "./tianmo-bus.js";

/**
 * 存储层不认识榜单条目的形状（`items` 是 JSONB），引擎那边认识。
 * 边界上转一次，别让 `as never` 散落在各处。
 */
const asRecords = (rows: ReadonlyArray<HotboardSnapshotRow>): ReadonlyArray<HotboardSnapshotRecord> =>
  rows as unknown as ReadonlyArray<HotboardSnapshotRecord>;

/** 每个平台保留的封榜条数（历史窗口）。 */
const RETAIN_SNAPSHOTS = 48;

/** 榜单本身仍是天魔的类型，这里只是把 PG 行的形状对上。 */
type HotboardKeywordBoard = HotboardKeywordBoardRow;

export interface StudioHotboardRuntimeOptions {
  readonly projectRoot: string;
  readonly now?: () => Date;
  /** 后台封榜间隔,默认 10 分钟(与 service TTL 一致)。 */
  readonly refreshIntervalMs?: number;
  /** 关键词订阅榜评估时,每个话题最多回看的名次历史条数。 */
  readonly historyLimitPerTopic?: number;
}

/** 订阅管理视图:注册表 × DB 开关,热榜页与配置页共用。 */
export interface HotboardSubscriptionView {
  readonly boardId: string;
  readonly name: string;
  readonly category: HotboardCategoryId;
  /** 领域（fiction 网文 / news 新闻），UI 分组与下游路由依据。 */
  readonly domain: "fiction" | "news";
  readonly enabled: boolean;
  readonly home?: string;
}

export interface HotboardKeywordBoardView {
  readonly board: HotboardKeywordBoard;
  readonly matches: ReadonlyArray<HotboardSearchMatch>;
  /** 命中话题的历史名次(封榜快照回看),按话题标题分组。 */
  readonly history: ReadonlyArray<{
    readonly title: string;
    readonly entries: ReadonlyArray<HotboardRankHistoryEntry>;
  }>;
}

export interface StudioHotboardRuntime {
  readonly service: HotboardService;
  start(): Promise<void>;
  close(): void;
  /** 全量拉取已订阅平台并封榜(只落本次真实抓取成功的板,cache/stale 不重复落)。 */
  refreshAndPersist(): Promise<void>;
  /** 关键词订阅榜评估:基于各平台最新快照做匹配 + 名次历史回看。 */
  evaluateKeywordBoard(board: HotboardKeywordBoard): Promise<HotboardKeywordBoardView>;
  /** 平台订阅(唯一配置源):全量视图 / 已启用清单 / 开关写入。 */
  listSubscriptionViews(): Promise<ReadonlyArray<HotboardSubscriptionView>>;
  enabledBoardIds(): Promise<ReadonlyArray<string>>;
  setSubscription(boardId: string, enabled: boolean): Promise<HotboardSubscriptionView | undefined>;
  /* 关键词订阅榜的增删改查。路由不再直接摸存储 —— id 怎么生成、改不到怎么办
     是运行时的事，散到每个 handler 里迟早写歪一个。 */
  listBoards(): Promise<ReadonlyArray<HotboardKeywordBoard>>;
  createBoard(input: { readonly name: string; readonly keywords: ReadonlyArray<string> }): Promise<HotboardKeywordBoard>;
  updateBoard(input: {
    readonly id: string; readonly name: string;
    readonly keywords: ReadonlyArray<string>; readonly enabled: boolean;
  }): Promise<HotboardKeywordBoard | null>;
  deleteBoard(id: string): Promise<boolean>;
  /** 某关键词在指定平台近期快照里的名次回看。 */
  rankHistory(input: {
    readonly keyword: string;
    readonly boardIds?: ReadonlyArray<string>;
    readonly limit?: number;
  }): Promise<ReadonlyArray<HotboardRankHistoryEntry>>;
}

/**
 * 热榜运行时:进程内单例,持有 HotboardService(TTL 缓存,热榜页/采集管线/灵感直通共用)
 * 与 Postgres 上的封榜快照 / 关键词订阅榜,后台定时刷新并落快照。
 */
export function createStudioHotboardRuntime(options: StudioHotboardRuntimeOptions): StudioHotboardRuntime {
  const now = options.now ?? (() => new Date());
  const service = new HotboardService({ now: () => now().getTime() });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let refreshing: Promise<void> | undefined;

  /**
   * 自排程采集循环：每轮从 DB 读采集间隔（默认 2 小时，运营可改、下一轮生效）。
   * 显式传了 refreshIntervalMs（测试）时以它为准，不查 DB。
   */
  async function scheduleNextCycle(): Promise<void> {
    if (closed) return;
    const minutes = options.refreshIntervalMs
      ? options.refreshIntervalMs / 60_000
      : (await getTianmoSettings().catch(() => undefined))?.collectIntervalMinutes ?? 120;
    timer = setTimeout(() => {
      timer = undefined;
      void runtime.refreshAndPersist()
        .catch((error: unknown) => {
          console.error(`[skoob-hotboard] Background refresh failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => { void scheduleNextCycle(); });
    }, Math.max(1, Math.round(minutes)) * 60_000);
  }

  const runtime: StudioHotboardRuntime = {
    service,
    async start() {
      if (closed || timer) return;
      try { await runtime.refreshAndPersist(); }
      finally { await scheduleNextCycle(); }
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
    },
    async refreshAndPersist() {
      // 并发去重:同一时刻只跑一轮封榜;范围=当前已订阅平台。
      refreshing ??= runtime.enabledBoardIds()
        .then(async (ids) => {
          await persistAll(service, ids, now);
          if (ids.length === 0) return;
          // 封榜后顺带完成「采集落库 + 事件发布」——service 缓存刚刷新，零额外网络。
          // 消费链路（脑洞卡）由此获得真正的定时驱动：此前事件只在 3 个 API
          // 被调用时顺带触发，日常运行根本不会消费（见 docs/tianmo-engine.md §三）。
          try {
            const { persistHotboardCollection } = await import("./tianmo-hotboard-persistence.js");
            await persistHotboardCollection({ service, boardIds: ids });
          } catch (error) {
            console.warn(`[skoob-hotboard] 采集落库失败（不影响封榜）: ${error instanceof Error ? error.message : String(error)}`);
          }
        })
        .finally(() => { refreshing = undefined; });
      await refreshing;
    },
    async evaluateKeywordBoard(board) {
      const keywords = board.keywords.length > 0 ? board.keywords : [];
      if (keywords.length === 0 || !board.enabled) return { board, matches: [], history: [] };
      const snapshots = asRecords(await latestHotboardSnapshots());
      const boards = snapshots
        .map((snapshot) => {
          const source = getHotboardSource(snapshot.boardId);
          return source
            ? { boardId: snapshot.boardId, boardName: source.name, category: source.category, items: snapshot.items }
            : undefined;
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
      const matches = matchHotboardItems(keywords, boards).slice(0, 100);
      /* 名次回看只查一次库：老实现是每个话题查一遍（20 个话题 = 20 次全表扫），
         而它们扫的是同一批快照。 */
      const recent = asRecords(await recentHotboardSnapshots());
      const history = buildTopicHistory(matches, keywords, recent, options.historyLimitPerTopic ?? 8);
      return { board, matches, history };
    },
    async listSubscriptionViews() {
      const states = new Map(
        (await listHotboardSubscriptions(HOTBOARD_SOURCES.map((source) => source.id)))
          .map((entry) => [entry.boardId, entry.enabled]),
      );
      return HOTBOARD_SOURCES.map((source) => ({
        boardId: source.id,
        name: source.name,
        category: source.category,
        domain: source.domain,
        enabled: states.get(source.id) ?? true,
        ...(source.home ? { home: source.home } : {}),
      }));
    },
    async enabledBoardIds() {
      return (await runtime.listSubscriptionViews()).filter((view) => view.enabled).map((view) => view.boardId);
    },
    async setSubscription(boardId, enabled) {
      if (!getHotboardSource(boardId)) return undefined;
      await setHotboardSubscription(boardId, enabled);
      return (await runtime.listSubscriptionViews()).find((view) => view.boardId === boardId);
    },
    listBoards: () => listKeywordBoards(),
    createBoard: (input) => createKeywordBoard({ id: randomUUID(), name: input.name, keywords: input.keywords, enabled: true }),
    updateBoard: (input) => updateKeywordBoard(input),
    deleteBoard: (id) => deleteKeywordBoard(id),
    async rankHistory(input) {
      return rankHistoryFrom(asRecords(await recentHotboardSnapshots(input.boardIds)), input);
    },
  };
  return runtime;
}

async function persistAll(
  service: HotboardService,
  boardIds: ReadonlyArray<string>,
  now: () => Date,
): Promise<void> {
  const { boards } = await service.getBoards(boardIds.length > 0 ? { boardIds } : {});
  const capturedAt = now().toISOString();
  for (const board of boards) {
    if (board.status !== "success") continue;
    await saveHotboardSnapshot(
      {
        boardId: board.id, capturedAt, status: board.status, items: [...board.items] as never,
        domain: getHotboardSource(board.id)?.domain ?? "news",
      },
      RETAIN_SNAPSHOTS,
    );
  }
}

function buildTopicHistory(
  matches: ReadonlyArray<HotboardSearchMatch>,
  keywords: ReadonlyArray<string>,
  snapshots: ReadonlyArray<HotboardSnapshotRecord>,
  limitPerTopic: number,
): HotboardKeywordBoardView["history"] {
  const seen = new Map<string, { title: string; entries: HotboardRankHistoryEntry[] }>();
  for (const match of matches) {
    if (seen.size >= 20) break;
    const key = match.item.title;
    if (seen.has(key)) continue;
    const entries = rankHistoryFrom(snapshots, { keyword: key, limit: limitPerTopic })
      .filter((entry: HotboardRankHistoryEntry) => keywords.some((keyword) => entry.title.includes(keyword) || normalizeContains(entry.title, keyword)));
    seen.set(key, { title: key, entries });
  }
  return [...seen.values()];
}

function normalizeContains(title: string, keyword: string): boolean {
  return title.normalize("NFKC").toLocaleLowerCase("zh-CN").includes(keyword.normalize("NFKC").toLocaleLowerCase("zh-CN"));
}
