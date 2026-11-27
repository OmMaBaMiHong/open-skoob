import { z } from "zod";

/**
 * 记忆决策口（MemoryDecisionPort）——批量类型化命题协议。
 *
 * 设计移植自 Jev-Mem 的 Noul 协议（memory/jev_questions.py + jev_client.py）：
 * 一次调用携带共享 state 上的多个独立二值命题，模型对每个命题输出 0-1 概率；
 * 本包不依赖任何模型 SDK——由宿主（core/studio）注入实现，失败返回 null，
 * 调用方必须显式记账并走保守路径，禁止把 null 冒充「判定为否」。
 */

/** 一条类型化命题。ID 不发给模型；题意完全由 instructions 表达，且必须显式点名 state 字段。 */
export interface DecisionQuestion {
  readonly id: string;
  readonly instructions: string;
  readonly trueCriteria: string;
  readonly falseCriteria: string;
}

/** 决策共享状态：序列化为 JSON 进入提示词；字段名与 instructions 中引用的名称一一对应。 */
export type DecisionState = Readonly<Record<string, unknown>>;

export interface DecisionOutcome {
  readonly probabilities: Readonly<Record<string, number>>;
  readonly model: string;
  readonly usage?: Readonly<{ inputTokens?: number; outputTokens?: number }>;
}

export interface DecisionCallOptions {
  /** 调用方的取消/墙钟信号；宿主必须透传给模型请求。 */
  readonly signal?: AbortSignal;
  /** 实际执行者（如书的属主）：宿主按其模型配置发起调用并记账归属。 */
  readonly actorUserId?: string | null;
}

export interface MemoryDecisionPort {
  /** 返回 null 表示决策不可用（模型未配置/调用失败/响应不合法），调用方走保守路径并记 fallback 日志。 */
  evaluate(
    operation: string,
    state: DecisionState,
    questions: readonly DecisionQuestion[],
    options?: DecisionCallOptions,
  ): Promise<DecisionOutcome | null>;
}

const ParsedOutcomeSchema = z.object({
  answers: z.record(z.string(), z.number()),
  model: z.string().default(""),
  usage: z.object({ inputTokens: z.number().optional(), outputTokens: z.number().optional() }).optional(),
}).strict();

/**
 * 校验模型响应：要求的每个命题都必须有 [0,1] 内的有限概率，缺一个或多一个都整体作废。
 * 这是「缺答案不得冒充否定」的防线（0922 天工审计反面教材：`.get('noul', 0.0)` 把错误伪装成判断）。
 */
export function validateDecisionOutcome(raw: unknown, questions: readonly DecisionQuestion[]): DecisionOutcome | null {
  const parsed = ParsedOutcomeSchema.safeParse(raw);
  if (!parsed.success) return null;
  const probabilities: Record<string, number> = {};
  for (const question of questions) {
    const value = parsed.data.answers[question.id];
    if (value === undefined || !Number.isFinite(value) || value < 0 || value > 1) return null;
    probabilities[question.id] = value;
  }
  if (Object.keys(parsed.data.answers).length !== questions.length) return null;
  return {
    probabilities,
    model: parsed.data.model,
    ...(parsed.data.usage ? { usage: parsed.data.usage } : {}),
  };
}

/** 统一的系统提示词：要求只输出 JSON，概率语义为「命题为真的概率」。 */
export const DECISION_SYSTEM_PROMPT = [
  "你是一个记忆系统的判定器。针对给出的每条判定题（含题干、为真的判据、为假的判据），",
  "基于给定状态独立判断「该命题为真」的概率（0 到 1 的小数）。",
  "规则：只依据给出的状态判断，不引入外部假设；判据之间互不暗示；",
  "必须对每条判定题给出概率。只输出 JSON，格式：",
  '{"answers": {"<判定题id>": <0到1的小数>}}',
].join("");

/** 把 state 与 questions 组装成用户提示词（决策线上协议的唯一组装点，宿主只负责传输）。 */
export function buildDecisionUserPrompt(state: DecisionState, questions: readonly DecisionQuestion[]): string {
  const lines: string[] = ["【状态】", JSON.stringify(state, null, 2), "", "【判定题】"];
  questions.forEach((question, index) => {
    lines.push(
      `${index + 1}. id=${question.id}`,
      `   题干：${question.instructions}`,
      `   为真判据：${question.trueCriteria}`,
      `   为假判据：${question.falseCriteria}`,
    );
  });
  lines.push("", "请对以上每条判定题输出概率 JSON。");
  return lines.join("\n");
}
