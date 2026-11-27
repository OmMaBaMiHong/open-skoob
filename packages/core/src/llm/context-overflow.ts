/**
 * 上下文超限的统一恢复阶梯（2026-10-05 用户裁决）。
 *
 * 两条线：
 * - 守卫线 100%：真放不下才触发。触发后走「结构化瘦身 → 语义压缩」阶梯，
 *   每档压完重新量，塞得下立刻停，不多压一次（防「一直压缩一直压缩」）。
 * - 换段线 70%（CONTEXT_ROLL_SHARE）：压缩后占用率仍高于 70% —— 说明这个
 *   会话还会继续膨胀、迟早再撞守卫线。调用方应在本步跑完后换新内部段
 *   （摘要落库 + 最近几轮原文 + 当前任务），对外窗口/会话不变。
 *   70 的取值：60 太勤（白付摘要费、摘要层层叠加丢细节），80 离悬崖太近
 *   （token 是估的，误差一成上下，输出还会超预留，80% 的估算可能是 95% 的
 *   现实）；70 换段后新段占用掉回 10% 以内，离两条线都有整个量级的跑道。
 *
 * 结构性保证（用户裁决「失败一次之后必须根治」）：恢复只允许在塞得下的
 * 状态下返回；压完仍超线就报终态，绝不返回一个"大概率还炸"的状态让外层
 * 盲目重试。
 */

/** 统一配置（环境变量覆盖，默认=拍板值），与 structured-output 同一份口径。 */
const envShare = (name: string, fallback: number): number => {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 && raw < 1 ? raw : fallback;
};

/** SKOOB_CONTEXT_ROLL_SHARE：换段线，占用率超过该比例即应在自然边界换新内部段。 */
export const CONTEXT_ROLL_SHARE = envShare("SKOOB_CONTEXT_ROLL_SHARE", 0.7);

/** SKOOB_CONTEXT_RECOVER_SHARE：守卫线之下的恢复目标（估算有误差，必须低于 1）。 */
export const CONTEXT_RECOVER_SHARE = envShare("SKOOB_CONTEXT_RECOVER_SHARE", 0.92);

export interface ContextOverflowRecoveryInput {
  readonly contextWindow: number;
  readonly reservedOutputTokens: number;
  /** 每档压缩后重新估算当前输入 token 数。 */
  readonly estimateInputTokens: () => number;
  /**
   * 压缩阶梯：第 attempt 次调用执行第 attempt 档（1=结构化瘦身，2=语义压缩…）。
   * 返回 false 表示没有更多档位可压。
   */
  readonly compressTier: (attempt: number) => Promise<boolean>;
  /** 可选换段：压缩后仍高于换段线时，在边界换新内部段。返回 false=无法换段。 */
  readonly rollSegment?: () => Promise<boolean>;
  /** 进度播报（进入恢复阶梯/换段时提示，用户可见文案用大白话）。 */
  readonly onProgress?: (message: string) => void;
}

export interface ContextOverflowRecoveryResult {
  /** true=已恢复到可发送状态；false=阶梯走完仍放不下（调用方报终态）。 */
  readonly recovered: boolean;
  /** 恢复后的输入 token 估算。 */
  readonly estimatedInputTokens: number;
  /** 恢复后占用率（0-1）。 */
  readonly occupancy: number;
  /** 是否触发了换段。 */
  readonly rolled: boolean;
}

export function isContextOverflowError(error: unknown): boolean {
  return error instanceof Error && error.name === "ContextWindowExceededError";
}

/** 终态文案（大白话，不出现"压缩"这类用户不懂的指令）。 */
export function describeContextOverflow(estimatedInputTokens: number, contextWindow: number, model: string): string {
  const format = (tokens: number) => tokens >= 10000
    ? `${(tokens / 10000).toFixed(1)} 万`
    : String(tokens);
  return `这次要携带的内容约 ${format(estimatedInputTokens)} token，超出模型「${model}」一次能读的上限（约 ${format(contextWindow)}），自动整理后仍然放不下。可在当前对话框换一个上下文更大的模型重试，或减少本次携带的资料。`;
}

/**
 * 守卫触发后的恢复阶梯。调用方在捕获超限错误后调用；返回 recovered=false 时
 * 应报终态（describeContextOverflow），不要再把原始输入重发给上游。
 */
export async function recoverFromContextOverflow(
  input: ContextOverflowRecoveryInput,
): Promise<ContextOverflowRecoveryResult> {
  const { contextWindow, reservedOutputTokens, estimateInputTokens, compressTier } = input;
  const hardLimit = Math.max(1, Math.floor(contextWindow * CONTEXT_RECOVER_SHARE) - reservedOutputTokens);
  const rollLimit = Math.max(1, Math.floor(contextWindow * CONTEXT_ROLL_SHARE) - reservedOutputTokens);

  input.onProgress?.("本次携带的内容较多，超出模型一次能读的上限，正在自动整理后重试。");

  let rolled = false;
  let estimated = estimateInputTokens();
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (estimated <= hardLimit) break;
    const compressed = await compressTier(attempt);
    estimated = estimateInputTokens();
    if (!compressed) break;
  }

  if (estimated <= hardLimit) {
    // 塞得下了：再看是否该换段（防"一会之后又报错"）。换段只在有边界能力时做，
    // 且整次恢复最多换一次——换完仍高于换段线就接受现状，交给守卫线兜底。
    if (estimated > rollLimit && input.rollSegment && !rolled) {
      input.onProgress?.("上下文占用仍然偏高，正在自动整理历史并开启新的执行段。");
      rolled = await input.rollSegment();
      estimated = estimateInputTokens();
    }
    return { recovered: true, estimatedInputTokens: estimated, occupancy: estimated / contextWindow, rolled };
  }
  return { recovered: false, estimatedInputTokens: estimated, occupancy: estimated / contextWindow, rolled };
}
