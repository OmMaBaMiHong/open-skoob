import type { DecisionCallOptions, DecisionOutcome, DecisionQuestion, DecisionState, MemoryDecisionPort } from "@skoob/memory/decisions";
import { DECISION_SYSTEM_PROMPT, buildDecisionUserPrompt, validateDecisionOutcome } from "@skoob/memory/decisions";
import { chatCompletion, withLlmCallScope } from "@skoob/core";
import { resolveCurrentUserLLM } from "./user-llm.js";
import { currentIdentity, runAsUser } from "./auth-context.js";

/**
 * 记忆决策口的 studio 实现：走「执行者的模型配置」（扫榜 buildLLM 同一套解析）。
 *
 * 记账口径（每次调用只记一行模型账）：模型请求本身由 chatCompletion 内部的
 * llm_call_log sink 记一行（成功/失败都记），这里只用 withLlmCallScope 带上
 * step=memory_decision / node=<operation> / ownerUserId=<实际执行者>。
 * 模型未配置和响应校验失败只告警，不能在物理调用表中补一条并未发出的请求。
 *
 * 执行者解析顺序：请求上下文里的登录用户 → 调用方传入的 actorUserId（如书的属主）
 * → 平台属主兜底（SKOOB_MEMORY_DECISION_PLATFORM_FALLBACK=off 可关；开启时每次都显式告警，
 * 账上 node 带 `:platform_fallback` 标注，不许静默把用户的决策费用记到平台头上）。
 */

export interface MemoryDecisionPortOptions {
  readonly projectRoot: string;
  /** 请求上下文与 actorUserId 都解析不到模型时的平台属主兜底。 */
  readonly ownerUserId?: () => Promise<string | null>;
  /** 决策调用超时毫秒数（默认 60s；决策失败走保守路径，不该拖住写章）。 */
  readonly timeoutMs?: number;
  /** 是否允许平台兜底；默认读 SKOOB_MEMORY_DECISION_PLATFORM_FALLBACK（非 off 即允许）。 */
  readonly allowPlatformFallback?: boolean;
}

type Resolved = NonNullable<Awaited<ReturnType<typeof resolveCurrentUserLLM>>>;

export function createMemoryDecisionPort(options: MemoryDecisionPortOptions): MemoryDecisionPort {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const allowPlatformFallback = options.allowPlatformFallback
    ?? (process.env.SKOOB_MEMORY_DECISION_PLATFORM_FALLBACK ?? "").trim().toLowerCase() !== "off";

  const logNonModelFailure = async (record: {
    operation: string; ownerUserId: string | null; service: string; model: string; startedAt: Date; error: string;
  }) => {
    console.warn("[memory-decision] 非模型请求失败", {
      operation: record.operation, ownerUserId: record.ownerUserId,
      service: record.service, model: record.model,
      kind: record.error === "invalid_decision_response" ? "invalid_decision_response" : "model_not_configured",
    });
  };

  /** 以某身份解析模型配置：null 身份 = 当前请求上下文。 */
  const resolveAs = async (userId: string | null): Promise<Resolved | null> => {
    const resolve = () => resolveCurrentUserLLM(options.projectRoot).catch(() => null);
    return userId ? runAsUser(userId, resolve) : resolve();
  };

  const resolveExecutor = async (actorUserId: string | null | undefined): Promise<{
    resolved: Resolved | null; userId: string | null; platformFallback: boolean;
  }> => {
    const requestUser = currentIdentity().userId ?? null;
    if (requestUser) {
      const resolved = await resolveAs(null);
      if (resolved) return { resolved, userId: requestUser, platformFallback: false };
    }
    if (actorUserId && actorUserId !== requestUser) {
      const resolved = await resolveAs(actorUserId);
      if (resolved) return { resolved, userId: actorUserId, platformFallback: false };
    }
    if (!requestUser && !actorUserId) {
      // 无任何身份上下文（本地开发/CLI）：按项目配置解析。
      const resolved = await resolveAs(null);
      if (resolved) return { resolved, userId: null, platformFallback: false };
    }
    if (allowPlatformFallback && options.ownerUserId) {
      const owner = await options.ownerUserId().catch(() => null);
      if (owner) {
        const resolved = await resolveAs(owner);
        if (resolved) return { resolved, userId: owner, platformFallback: true };
      }
    }
    return { resolved: null, userId: actorUserId ?? requestUser, platformFallback: false };
  };

  return {
    async evaluate(
      operation: string,
      state: DecisionState,
      questions: readonly DecisionQuestion[],
      callOptions: DecisionCallOptions = {},
    ): Promise<DecisionOutcome | null> {
      const startedAt = new Date();
      let executor: Awaited<ReturnType<typeof resolveExecutor>>;
      try {
        executor = await resolveExecutor(callOptions.actorUserId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[memory-decision] ${operation}: 模型配置解析失败，决策跳过：${message}`);
        await logNonModelFailure({ operation, ownerUserId: callOptions.actorUserId ?? null, service: "unresolved", model: "unresolved", startedAt, error: message });
        return null;
      }
      const { resolved, userId, platformFallback } = executor;
      if (!resolved) {
        console.warn(`[memory-decision] ${operation}: 执行者 ${userId ?? "(anonymous)"} 未配置模型服务`
          + `（设置 → 模型配置）${allowPlatformFallback ? "" : "，且平台兜底已关闭"}，决策跳过。`);
        await logNonModelFailure({ operation, ownerUserId: userId, service: "unresolved", model: "unresolved", startedAt, error: "model_not_configured" });
        return null;
      }
      const node = platformFallback ? `${operation}:platform_fallback` : operation;
      if (platformFallback) {
        console.warn(`[memory-decision] ${operation}: 执行者 ${callOptions.actorUserId ?? currentIdentity().userId ?? "(anonymous)"}`
          + ` 无可用模型配置，使用平台属主模型兜底（费用记平台账；SKOOB_MEMORY_DECISION_PLATFORM_FALLBACK=off 可关闭）。`);
      }
      const signals = [AbortSignal.timeout(timeoutMs), ...(callOptions.signal ? [callOptions.signal] : [])];
      const prompt = buildDecisionUserPrompt(state, questions);
      // 每题概率约 10-16 token；按题数给输出上限，避免批量判定的 JSON 被截断成「不合法」。
      const maxTokens = Math.min(4096, Math.max(512, questions.length * 16 + 64));
      const call = () => chatCompletion(resolved.client, resolved.model, [
        { role: "system", content: DECISION_SYSTEM_PROMPT },
        { role: "user", content: prompt },
      ], { temperature: 0, maxTokens, responseFormat: { type: "json_object" }, signal: AbortSignal.any(signals) });
      let content: string;
      try {
        const response = await withLlmCallScope({ step: "memory_decision", node, ownerUserId: userId },
          () => platformFallback && userId ? runAsUser(userId, call) : call());
        content = response.content ?? "";
      } catch (error) {
        // 模型请求的失败账已由 chatCompletion 的 sink 记过，这里只告警。
        if (callOptions.signal?.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[memory-decision] ${operation} fallback: ${message}`);
        return null;
      }
      const outcome = parseAnswers(content, questions);
      if (!outcome) {
        console.warn(`[memory-decision] ${operation}: 模型响应不合法（${questions.length} 题），决策跳过。`);
        await logNonModelFailure({ operation: `${node}:invalid_response`, ownerUserId: userId, service: resolved.service, model: resolved.model, startedAt, error: "invalid_decision_response" });
        return null;
      }
      return outcome;
    },
  };
}

function parseAnswers(text: string, questions: readonly DecisionQuestion[]): DecisionOutcome | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return validateDecisionOutcome(parsed, questions);
}
