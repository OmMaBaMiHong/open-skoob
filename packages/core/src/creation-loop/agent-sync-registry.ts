/**
 * 智能体统一组件注册表（AgentSync 单例）。
 *
 * 背景：AgentSync 是全局单例（缓存池按 bookId 在实例内，所有书共用同一实例、
 * 同一个 LLM 解析与图谱回调）。编排 adapter（core）需要拿到它来在步骤产出后
 * 调 syncAfterStep，但不随 workflow input 序列化（函数序列化即丢）——
 * 与 simulation-hooks-registry 同模式：server 启动时注册一次，adapter 按需查询。
 */
import type { AgentSync } from "../agents/agent-sync.js";

let sync: AgentSync | undefined;

/** 注册全局 AgentSync 单例（幂等——重复注册覆盖）。 */
export function registerAgentSync(instance: AgentSync): void {
  sync = instance;
}

/** 取全局 AgentSync；未注册返回 undefined（adapter 跳过同步，不阻塞步骤）。 */
export function getAgentSync(): AgentSync | undefined {
  return sync;
}

/** 解绑（测试/清理用）。 */
export function unregisterAgentSync(): void {
  sync = undefined;
}
