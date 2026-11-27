/**
 * 采集落库 + 脑洞消费频道 —— 榜天下 hot-news 模式在 skoob 的落地。
 *
 * 数据流：tianmo 采集 tick → 本文件 persistHotboardCollection() 把条目
 * **落 PG**（tianmo_topic / tianmo_hot_item，迁移 042/043）→ 发布
 * `hotboard:collected` 事件 → 脑洞生成频道（setupTianmoBrainstormConsumer）
 * 自动消费：当日没生成过卡就从库里选 3 条候选 → LLM 出脑洞卡落库；
 * 顺带跑淘汰评估（LFU+LRU，used≥1 永不淘汰）。
 *
 * 读侧（首页榜单/聚合/搜索）永远只读 PG——"一直在刷新"的根源
 * （每次请求实时现拉平台）由此消失。
 */
import { tianmoBus } from "./tianmo-bus.js";
import {
  persistHotItems,
  type HotItemUpsert,
} from "@skoob/core/db";
import { getHotboardSource } from "@skoob/tianmo";

/** getBoard 需要的最小结构面（避免直接依赖 @skoob/tianmo 引擎包）。 */
interface BoardServiceLike {
  getBoard(id: string, options?: { readonly refresh?: boolean }): Promise<{
    readonly status: string;
    readonly name: string;
    readonly items: ReadonlyArray<{ readonly title: string; readonly url: string }>;
  }>;
}

/** 一轮采集的全部条目落 PG，成功后发布事件。返回落库条目数。 */
export async function persistHotboardCollection(input: {
  readonly service: { getBoard: BoardServiceLike["getBoard"] };
  readonly boardIds: ReadonlyArray<string>;
}): Promise<number> {
  const items: Array<HotItemUpsert> = [];
  for (const boardId of input.boardIds) {
    try {
      const snapshot = await input.service.getBoard(boardId);
      if (snapshot.status === "failed") continue;
      // 领域随注册表带出：fiction 不进同题聚合（persistHotItems 内分区）。
      const domain = getHotboardSource(boardId)?.domain ?? "news";
      snapshot.items.forEach((item, index) => {
        items.push({
          boardId,
          boardName: snapshot.name,
          title: item.title,
          url: item.url,
          rank: index + 1,
          payload: item,
          domain,
        });
      });
    } catch (error) {
      console.warn(`[tianmo-persist] 榜单 ${boardId} 读取失败（跳过）:`, error instanceof Error ? error.message : String(error));
    }
  }
  if (items.length === 0) return 0;
  await persistHotItems(items);
  tianmoBus.publishHotboardCollected({ items: items.length, collectedAt: Date.now() });
  return items.length;
}

export interface BrainstormConsumerDeps {
  /** LLM：与线上创作同一套模型配置。 */
  readonly buildLLM: () => Promise<{ complete: (system: string, user: string) => Promise<string> }>;
  readonly onError?: (error: Error, stage: string) => void;
}

/**
 * 脑洞生成消费者（worker 启动时装配一次）：
 * 收到采集事件后，当日没生成过卡才跑（幂等）——
 * 从库里选没出过卡的候选 → LLM 挑 3 条生成脑洞卡 → 顺带跑淘汰评估。
 */
