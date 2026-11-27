import type { RawTrendItem, TrendFetchContext } from "../model.js";
import type { TrendSource } from "../source.js";
import { HOTBOARD_SOURCES } from "./registry.js";
import { HotboardService } from "./service.js";
import { hotboardItemToRawTrendItem } from "./trend-source.js";

/** 保留字逻辑源 id:schedule.sourceIds 里的 "hotboard" 由本源承接。 */
export const SUBSCRIBED_HOTBOARD_SOURCE_ID = "hotboard";

export interface SubscribedHotboardTrendSourceOptions {
  /** 共享热榜服务(与热榜页同一 TTL 缓存)。 */
  readonly service: HotboardService;
  /** 订阅状态读取器(来自 Postgres 的 hotboard_board_subscription,UI 开关即时生效)。 */
  /** 订阅状态读取器。订阅已迁 Postgres，所以是异步的。 */
  readonly subscriptions: () => Promise<ReadonlyArray<{ readonly boardId: string; readonly enabled: boolean }>>;
}

/**
 * 复合热榜采集源:fetch 时按 DB 订阅展开平台(与候选容灾机制无关,
 * 每次执行都读取最新开关状态),逐平台失败隔离,条目跨平台轮转交错,
 * 让上游 takeRoundRobin 的取样均衡覆盖各平台头部条目。
 */
export class SubscribedHotboardTrendSource implements TrendSource {
  readonly id = SUBSCRIBED_HOTBOARD_SOURCE_ID;
  private readonly service: HotboardService;
  private readonly subscriptions: () => Promise<ReadonlyArray<{ readonly boardId: string; readonly enabled: boolean }>>;

  constructor(options: SubscribedHotboardTrendSourceOptions) {
    this.service = options.service;
    this.subscriptions = options.subscriptions;
  }

  async fetch(context: TrendFetchContext): Promise<ReadonlyArray<RawTrendItem>> {
    /* 订阅表**取一次**就够：老写法把它放在 filter 谓词里，每个平台读一遍
       （几十个平台 = 几十次查询），而每次拿到的还是同一份。 */
    const states = new Map((await this.subscriptions()).map((entry) => [entry.boardId, entry.enabled]));
    const enabledBoards = HOTBOARD_SOURCES.filter((source) => states.get(source.id) ?? true);
    if (enabledBoards.length === 0) throw new Error("No hotboard platforms are subscribed.");
    const failures: string[] = [];
    const groups: RawTrendItem[][] = [];
    await Promise.all(enabledBoards.map(async (source) => {
      try {
        const board = await this.service.getBoard(source.id);
        if (board.items.length === 0) throw new Error("empty board");
        groups.push(board.items.map((item, index) =>
          hotboardItemToRawTrendItem(`${SUBSCRIBED_HOTBOARD_SOURCE_ID}:${source.id}`, item, index + 1, context.scheduledAt),
        ));
      } catch (error) {
        failures.push(`${source.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }));
    if (groups.length === 0) {
      throw new Error(`All subscribed hotboard platforms failed: ${failures.join("; ")}`);
    }
    return interleave(groups);
  }
}

/** 跨平台按名次交错:第 1 名全部平台、第 2 名全部平台…… */
function interleave(groups: ReadonlyArray<ReadonlyArray<RawTrendItem>>): RawTrendItem[] {
  const items: RawTrendItem[] = [];
  for (let rank = 0; ; rank += 1) {
    let added = false;
    for (const group of groups) {
      const item = group[rank];
      if (item === undefined) continue;
      items.push(item);
      added = true;
    }
    if (!added) break;
  }
  return items;
}
