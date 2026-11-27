/**
 * 模型思考（reasoning）的平台统一开关。
 *
 * 默认开启（2026-10-20 裁决，推翻 2026-09-23 的默认关）：思考流随执行日志
 * 实时展示，让「模型此刻在干什么」可见。结构化 JSON 与自由文本调用
 * 都按请求、节点及平台的思考设置解析，响应格式不改变思考选择。
 *
 * 开关由 studio 从平台配置（platform_config）读取后写进这里；core 只认这一个值，
 * 不自己查库。平台配置未设置时落库侧（model-thinking-settings）同样按开启处理。
 */

let modelThinkingEnabled = true;

export function isModelThinkingEnabled(): boolean {
  return modelThinkingEnabled;
}

/*
 * 请求级覆盖（2026-10-04）：Composer 模型菜单顶部的「思考模式」开关随聊天请求
 * 传入，优先级最高——用户对这一次会话的显式表态，压过平台默认开关。
 * AsyncLocalStorage 作用域贯穿整个 agent 会话（含后台续跑），与执行模型选择
 * （execution-model.ts）同一形态。未设置 = 用户没表态，回落节点与平台设置。
 */
import { AsyncLocalStorage } from "node:async_hooks";

type ThinkingSource = boolean | undefined | (() => boolean | undefined);
const requestOverrideStore = new AsyncLocalStorage<ThinkingSource>();

export function withRequestThinkingOverride<T>(override: ThinkingSource, run: () => T): T {
  return requestOverrideStore.run(override, run);
}

export function requestThinkingOverride(): boolean | undefined {
  const source = requestOverrideStore.getStore();
  return typeof source === "function" ? source() : source;
}

export function setModelThinkingEnabled(enabled: boolean): void {
  modelThinkingEnabled = enabled;
}

/**
 * 按节点覆盖（节点名取自调用日志 scope.node，如 "deconstruct.entity relations"）。
 * 用途：全局关思考后，若某个节点经 A/B 证实关思考会降质，只给它单独开。
 * 优先于平台设置；请求级显式选择仍具有最高优先级。
 */
let nodeOverrides: ReadonlyMap<string, boolean> = new Map();

export function setThinkingNodeOverrides(overrides: Readonly<Record<string, boolean>>): void {
  nodeOverrides = new Map(Object.entries(overrides).filter(([, value]) => typeof value === "boolean"));
}

export function thinkingNodeOverrides(): Readonly<Record<string, boolean>> {
  return Object.fromEntries(nodeOverrides);
}

/** 本次调用是否允许思考：请求级开关 > 节点覆盖 > 平台开关。 */
export function resolveThinkingEnabled(input: { readonly node?: string }): boolean {
  const requestOverride = requestThinkingOverride();
  if (requestOverride !== undefined) return requestOverride;
  const override = input.node ? nodeOverrides.get(input.node) : undefined;
  if (override !== undefined) return override;
  return modelThinkingEnabled;
}
