/** Shared context selection, token budget, and rendering primitives. */

/**
 * 上下文三区纪律（2026-10-09 治理定案，参照 DeepSeek-Reasonix 的 cache-first loop）：
 * 给模型的每次请求按三区组装——
 *  1. 不可变前缀：全书契约/世界观/工具说明，一经发出字节不改动；
 *  2. 追加式日志：历史按序增长，永不重排、永不重写旧内容；
 *  3. 易失性草稿：思考与临时规划用完即弃，绝不写入持久提示路径。
 * 击穿厂商前缀缓存（KV cache）的四种操作：重排消息、注入不稳定元数据（时间戳/随机
 * ID/模型名等换一次变一次的东西）、重写旧内容、草稿混入持久路径。缓存键同理：
 * 只认内容，不认调用环境（参见 creation-chapter-detail 的 detailKey 去模型名）。
 * 压缩（general-context.ts）是临近窗口上限的低频重置点：压中段、留近期，之后在新
 * 前缀上重新稳定——不是每轮清理。
 */

export interface ContextBudgetInput {
  readonly contextWindowTokens?: number;
  readonly reservedOutputTokens?: number;
}

export interface ContextExcerpt {
  readonly source: string;
  readonly excerpt?: string;
}

export interface ContextEntryEstimateInput {
  readonly source: string;
  readonly reason?: string;
  readonly excerpt?: string;
}

export interface ContextBudgetPartition<T extends ContextExcerpt> {
  readonly availableInputTokens: number;
  readonly totalTokens: number;
  readonly protectedTokens: number;
  readonly compressibleTokens: number;
  readonly protectedEntries: T[];
  readonly compressibleEntries: T[];
}

/**
 * 未知模型窗口的保守输入预算（审计 P1-H：预算保护不能在「恰好最需要裁剪」的时刻缺席
 * ——此前未知窗口返回 undefined = 完全不裁剪，静默退化为全量拼接）。24k 输入是覆盖
 * 主流 32k+ 窗口的保守下限；显式声明了窗口的模型不受影响。
 */
const UNKNOWN_WINDOW_FALLBACK_INPUT_TOKENS = 24_000;

let warnedUnknownWindow = false;

export function availableContextInputTokens(budget: ContextBudgetInput | undefined): number | undefined {
  const window = budget?.contextWindowTokens;
  const reserved = budget?.reservedOutputTokens;
  const safeReserved = Number.isFinite(reserved) && reserved !== undefined && reserved >= 0 ? reserved : 0;
  if (!Number.isFinite(window) || window === undefined || window <= 0) {
    if (!warnedUnknownWindow) {
      warnedUnknownWindow = true;
      console.warn("[context-budget] 模型未声明 contextWindow，输入预算按保守默认 "
        + `${UNKNOWN_WINDOW_FALLBACK_INPUT_TOKENS} tokens 生效（此前为不裁剪）。`);
    }
    // 大输出预留（maxTokens ≥ 24k 的模型很常见）会把「兜底窗口 − 预留」减成 0，下游可选记忆
    // 被静默清空、压缩器每步报保护区溢出。未知窗口时预留不可信，输入至少保留兜底窗口的一半。
    return Math.max(
      UNKNOWN_WINDOW_FALLBACK_INPUT_TOKENS - safeReserved,
      Math.floor(UNKNOWN_WINDOW_FALLBACK_INPUT_TOKENS / 2),
    );
  }
  if (!Number.isFinite(reserved) || reserved === undefined) return undefined;
  return Math.max(0, window - Math.max(0, reserved));
}

/** Drop repeated source excerpts while keeping the first entry and its explanation. */
export function deduplicateContextEntries<T extends ContextExcerpt>(entries: ReadonlyArray<T>): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const entry of entries) {
    const identity = `${entry.source}\0${entry.excerpt ?? ""}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    unique.push(entry);
  }
  return unique;
}

export function estimateContextEntryTokens(
  entries: ReadonlyArray<ContextEntryEstimateInput>,
  estimateTextTokens: (text: string) => number,
): number {
  return entries.reduce((total, entry) => total + estimateTextTokens(
    [entry.source, entry.reason, entry.excerpt].filter(Boolean).join("\n"),
  ), 0);
}

export interface OptionalContextFit<T extends ContextEntryEstimateInput> {
  readonly entries: T[];
  readonly includedOptional: T[];
  readonly omittedOptional: T[];
}

/** Keep optional entries in order only when the caller's full request estimate still fits. */
export function fitOptionalContextEntries<T extends ContextEntryEstimateInput>(options: {
  readonly requiredEntries: ReadonlyArray<T>;
  readonly optionalEntries: ReadonlyArray<T>;
  readonly availableInputTokens?: number;
  readonly estimateTokens: (entries: ReadonlyArray<T>) => number;
}): OptionalContextFit<T> {
  const requiredEntries = deduplicateContextEntries(options.requiredEntries);
  const requiredKeys = new Set(requiredEntries.map(entry => `${entry.source}\0${entry.excerpt ?? ""}`));
  const optionalEntries = deduplicateContextEntries(options.optionalEntries)
    .filter(entry => !requiredKeys.has(`${entry.source}\0${entry.excerpt ?? ""}`));
  if (!Number.isFinite(options.availableInputTokens)) {
    return {
      entries: [...requiredEntries, ...optionalEntries],
      includedOptional: optionalEntries,
      omittedOptional: [],
    };
  }

  const availableInputTokens = Math.max(0, options.availableInputTokens!);
  const includedOptional: T[] = [];
  const omittedOptional: T[] = [];
  for (const entry of optionalEntries) {
    const candidate = [...requiredEntries, ...includedOptional, entry];
    if (options.estimateTokens(candidate) <= availableInputTokens) includedOptional.push(entry);
    else omittedOptional.push(entry);
  }
  return { entries: [...requiredEntries, ...includedOptional], includedOptional, omittedOptional };
}

/** Keep the newest history window that fits, while always retaining its latest item. */
export function fitRecentContextItems<T>(options: {
  readonly items: ReadonlyArray<T>;
  readonly maxItems: number;
  readonly availableInputTokens?: number;
  readonly estimateTokens: (items: ReadonlyArray<T>) => number;
}): T[] {
  const maxItems = Number.isFinite(options.maxItems) ? Math.max(0, Math.floor(options.maxItems)) : 0;
  if (maxItems === 0) return [];
  const selected = options.items.slice(-maxItems);
  if (selected.length === 0 || !Number.isFinite(options.availableInputTokens)) return selected;
  while (selected.length > 1 && options.estimateTokens(selected) > options.availableInputTokens!) selected.shift();
  return selected;
}

/** Partition a context by its existing protection rule and count both sides once. */
export function partitionContextEntries<T extends ContextExcerpt>(options: {
  readonly entries: ReadonlyArray<T>;
  readonly availableInputTokens: number;
  readonly isProtected: (entry: T) => boolean;
  readonly estimateTokens: (entries: ReadonlyArray<T>) => number;
}): ContextBudgetPartition<T> {
  const entries = deduplicateContextEntries(options.entries);
  const protectedEntries = entries.filter(options.isProtected);
  const compressibleEntries = entries.filter(entry => !options.isProtected(entry));
  const totalTokens = options.estimateTokens(entries);
  const protectedTokens = options.estimateTokens(protectedEntries);
  return {
    availableInputTokens: options.availableInputTokens,
    totalTokens,
    protectedTokens,
    compressibleTokens: Math.max(0, totalTokens - protectedTokens),
    protectedEntries,
    compressibleEntries,
  };
}

/** Render ordered, source-labelled context sections without altering their contents. */
export function renderContextSections(sections: ReadonlyArray<{ readonly source: string; readonly content: string }>): string {
  const seen = new Set<string>();
  const rendered: string[] = [];
  for (const section of sections) {
    const identity = `${section.source}\0${section.content}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    rendered.push(section.content);
  }
  return rendered.join("\n\n");
}
