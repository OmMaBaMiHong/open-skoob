type Environment = { extraObservationContext?: string };
const contexts = new WeakMap<Environment, { base: string; blocks: Map<string, string> }>();
// shared 由 4500 降到 2500：每个角色已经带着自己的记忆摘要进场（system 稳定段），
// 全员共享的原文尾巴只需要最近的公共动态（成本递减，docs/product-positioning.md）。
// belief 从 system 挪到这里（每轮变化的内容只放 user 尾部，保住 system 前缀缓存）。
const budgets: Record<string, number> = { cross: 1000, graph: 2000, shared: 2500, compressed: 1800, belief: 1200 };
/** Replace each source's current view; old rounds must not crowd out new facts. */
export function setObservationContext(environment: Environment, source: string, content: string): void {
  let context = contexts.get(environment);
  if (!context) {
    context = { base: (environment.extraObservationContext ?? '').slice(0, 2500), blocks: new Map() };
    contexts.set(environment, context);
  }
  context.blocks.set(source, content.slice(-(budgets[source] ?? 1000)));
  // Only identical complete blocks are duplicates. Similar events or the same
  // words spoken by different roles must retain their distinct provenance.
  environment.extraObservationContext = [...new Set([context.base, ...context.blocks.values()].filter(Boolean))].join('\n\n');
}

export function snapshotObservation(environment: Environment) {
  const context = contexts.get(environment);
  return { text: environment.extraObservationContext, context: context ? { base: context.base, blocks: new Map(context.blocks) } : undefined };
}
export function restoreObservation(environment: Environment, snapshot: ReturnType<typeof snapshotObservation>): void {
  environment.extraObservationContext = snapshot.text;
  if (snapshot.context) contexts.set(environment, { base: snapshot.context.base, blocks: new Map(snapshot.context.blocks) });
  else contexts.delete(environment);
}
