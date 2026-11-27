/**
 * 仿真 hooks 注册表(bookId → hooks)。
 *
 * 问题背景:步骤仿真 hooks(preOutlineSimulation/preVolumeSimulation/
 * postStepSimulation/preChapterSimulation)此前经 workflow 步骤 input 传递——
 * workflow plan 在 start 时被 JSON 序列化落库,函数在序列化时被丢弃;
 * 执行时从事件投影恢复的 input 里没有函数 → 所有步骤仿真从未执行。
 *
 * 修复:改为模块级注册表——server 在 service.start / resume 时按 bookId 注册,
 * adapter 执行时按 bookId 查询(不依赖 input 序列化)。服务重启后 resume 路径
 * 重新注册即可恢复。
 */
import type { SimulationHooks } from "./simulation-hooks.js";

const registry = new Map<string, SimulationHooks>();

/** 注册某本书的仿真 hooks(幂等——重复注册覆盖)。 */
export function registerSimulationHooks(bookId: string, hooks: SimulationHooks): void {
  registry.set(bookId, hooks);
}

/** 按书查 hooks;未注册返回 undefined(adapter 跳过仿真,不阻塞步骤)。 */
export function getSimulationHooks(bookId: string): SimulationHooks | undefined {
  return registry.get(bookId);
}

/** 解绑(书删除时清理,防内存泄漏)。 */
export function unregisterSimulationHooks(bookId: string): void {
  registry.delete(bookId);
}
