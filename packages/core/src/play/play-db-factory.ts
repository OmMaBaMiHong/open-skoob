/**
 * 打开一次游玩会话的世界图。
 *
 * 原来这里在「SQLite（`play-db.ts`）」与「JSON 文件（`PlayFileDB`）」之间二选一 ——
 * 同一张图两套实现，靠 `node:sqlite` 在不在来决定走哪套。现在只有一套：
 * **图在内存**（reducer 是同步的，必须如此），**快照在 Postgres**。
 *
 * 持久化由调用方注入：核心包不该直接 import `db/`（那会把 pg 拉进主 barrel），
 * 也让用例可以给一个纯内存的图。
 */
import { PlayFileDB, type PlayGraphPersist, type PlayGraphSnapshot } from "./play-file-db.js";
import { getPlayGraphPersistence } from "./play-graph-persistence.js";
import type { PlayReducerDB } from "./play-reducer.js";

export interface PlayGraphDB extends PlayReducerDB {
  readonly snapshot: () => PlayGraphSnapshot;
  readonly replaceWithSnapshot: (snapshot: PlayGraphSnapshot) => void;
  /** 把攒下的改动写出去。**必须 await**。 */
  readonly flush: () => Promise<void>;
}

export interface OpenPlayGraphInput {
  /** 开局快照（从存储读回来的）。没有就是空图。 */
  readonly initial?: PlayGraphSnapshot;
  /** 落存储。省略 = 纯内存。 */
  readonly persist?: PlayGraphPersist;
}

export function openPlayGraph(input: OpenPlayGraphInput = {}): PlayGraphDB {
  return new PlayFileDB(input.initial, input.persist);
}

/** 收尾：把没写出去的改动落下去。图本身没有需要释放的句柄。 */
export async function closePlayGraph(db: PlayGraphDB): Promise<void> {
  await db.flush();
}

/**
 * 按 (worldId, runId) 打开世界图：从注册的持久化读回快照，落回同一处。
 *
 * **必须 await `closePlayGraph`**，否则这一轮的改动不会写出去 —— 老实现是
 * 每改一个字段就写一次整份文件，现在攒到边界写一次。
 */
export async function openPlayGraphFor(worldId: string, runId: string): Promise<PlayGraphDB> {
  const persistence = getPlayGraphPersistence();
  const initial = await persistence.read(worldId, runId);
  return openPlayGraph({
    ...(initial ? { initial } : {}),
    persist: (snapshot) => persistence.write(worldId, runId, snapshot),
  });
}
