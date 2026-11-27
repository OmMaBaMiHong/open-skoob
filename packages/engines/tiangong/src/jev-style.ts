import { createRequire } from "node:module";
import type QuestionDefinitions from "./jev-style-questions.json";

export const JEV_STYLE_MODEL = "jev-1.13.0";
export const JEV_STYLE_VERSION = "zh-fiction-style-v2";
const questions = createRequire(import.meta.url)("./jev-style-questions.json") as typeof QuestionDefinitions;
export const JEV_STYLE_QUESTIONS = questions;
const dimensions = [
  { id: "emotion_restatement", label: "情绪重复解释", suggestion: "复核人物动作或对白是否已经传达情绪；只删重复解释，保留新原因和情绪变化。" },
  { id: "generic_moral", label: "空泛升华", suggestion: "复核是否用通用人生道理代替了具体后果；保留有情境依据的思考及人物对白。" },
  { id: "redundant_paraphrase", label: "事实换词复述", suggestion: "复核相邻叙述是否重复同一事实；保留有新信息、节奏作用或人物声音的重复。" },
] as const;

/**
 * 整章级结论，不带定位。
 *
 * 刻意不复用 DeAiIssue：那个形状要求 matchedText 和 position，而这里的判断是
 * 「整章有没有这个毛病」，拿不到句子。为了塞进那个形状就填 matchedText:""、
 * position: 0..全文长度，等于谎称"命中位置是整章"——前端按 span 高亮会把整章刷亮，
 * 读报告的人也无从下手。宁可让类型说实话：只有维度和建议，没有位置。
 */
export interface JevStyleFinding {
  readonly dimension: string;
  readonly name: string;
  readonly description: string;
  readonly suggestion: string;
}

export interface JevStyleReport {
  readonly status: "complete" | "failed" | "unconfigured";
  readonly model: string;
  readonly version: string;
  readonly findings: ReadonlyArray<JevStyleFinding>;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly errorCode?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** One chapter, one request, three writing-pattern questions. No rewriting or automatic retry. */
export async function diagnoseJevStyle(content: string, options: {
  readonly apiKey?: string;
  readonly signal?: AbortSignal;
  readonly fetch?: typeof globalThis.fetch;
} = {}): Promise<JevStyleReport> {
  if (!content.trim() || Array.from(content).length > 50_000) throw new Error("请输入 1–50000 字的非空正文。");
  const base = { model: JEV_STYLE_MODEL, version: JEV_STYLE_VERSION, findings: [], usage: null } as const;
  const apiKey = options.apiKey?.trim();
  if (!apiKey) return { ...base, status: "unconfigured" };
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(options.signal ? [options.signal] : [])]);
  if (signal.aborted) return { ...base, status: "failed", errorCode: "canceled_or_timeout" };
  let usage: JevStyleReport["usage"] = null;
  try {
    const response = await (options.fetch ?? globalThis.fetch)("https://api.typesafe.ai/v1/systemone", {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: JEV_STYLE_MODEL, state: { passage: content }, questions }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ...base, status: "failed", errorCode: `upstream_${response.status}` };
    }
    const data = record(await response.json());
    const used = record(data?.usage);
    if (tokenCount(used?.input_tokens) && tokenCount(used?.output_tokens)) {
      usage = { inputTokens: used.input_tokens, outputTokens: used.output_tokens };
    }
    const answers = record(data?.answers);
    const values = dimensions.map(dimension => record(answers?.[dimension.id]));
    if (data?.model !== JEV_STYLE_MODEL || values.some(answer => answer?.type !== "noul"
      || typeof answer.noul !== "number" || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1)) {
      return { ...base, usage, status: "failed", errorCode: "invalid_response" };
    }
    // Conservative initial review threshold, not an AI authorship probability.
    const findings: JevStyleFinding[] = dimensions.flatMap((dimension, index) => (values[index]!.noul as number) >= 0.8 ? [{
      dimension: dimension.id, name: dimension.label,
      description: `本章可能存在${dimension.label}`,
      suggestion: dimension.suggestion,
    }] : []);
    return { ...base, status: "complete", usage, findings };
  } catch {
    return { ...base, usage, status: "failed", errorCode: signal.aborted ? "canceled_or_timeout" : "request_failed" };
  }
}
