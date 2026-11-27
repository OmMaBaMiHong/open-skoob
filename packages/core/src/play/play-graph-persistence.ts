/**
 * 世界图往哪儿存 —— 由宿主在启动时接上。
 *
 * 为什么是注册而不是参数：`db/` 是 core 的独立子路径，**主 barrel 不该 import 它**
 * （那样 `import "@skoob/core"` 就会把 pg 驱动一起拉进来）。而游玩工具是从主
 * barrel 出去的，所以真实现只能在边界上注入。
 *
 * 默认是**进程内内存** —— 用例开箱可用，且语义诚实（新进程从空图开始），
 * 不会偷偷往某个目录里写文件。生产必须调 setPlayGraphPersistence，
 * studio 在启动自检旁边接（见 server.ts）。
 */
import type { PlayGraphSnapshot } from "./play-file-db.js";

export interface PlayGraphPersistence {
  read(worldId: string, runId: string): Promise<PlayGraphSnapshot | undefined>;
  write(worldId: string, runId: string, snapshot: PlayGraphSnapshot): Promise<void>;
}

function memoryPersistence(): PlayGraphPersistence {
  const store = new Map<string, PlayGraphSnapshot>();
  const key = (worldId: string, runId: string) => `${worldId} ${runId}`;
  return {
    async read(worldId, runId) { return store.get(key(worldId, runId)); },
    async write(worldId, runId, snapshot) { store.set(key(worldId, runId), snapshot); },
  };
}

let current: PlayGraphPersistence = memoryPersistence();

export function setPlayGraphPersistence(persistence: PlayGraphPersistence): void {
  current = persistence;
}

export function getPlayGraphPersistence(): PlayGraphPersistence {
  return current;
}

/** 仅测试用：回到干净的内存实现。 */
export function __resetPlayGraphPersistence(): void {
  current = memoryPersistence();
}
