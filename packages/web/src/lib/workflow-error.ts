/** 原样透出：不再做摘要、翻译或截断，上游/持久化的错误原文直接展示（老板裁决 2026-10-19）。 */
export function summarizeWorkflowError(error: string): string {
  return error;
}

export function isModelAvailabilityError(error: string | null | undefined): boolean {
  return /\b(?:429|503)\s*:|all available accounts exhausted|no available accounts|no available channel for model|upstream rate limit exceeded|model_not_found/i.test(error ?? "");
}
