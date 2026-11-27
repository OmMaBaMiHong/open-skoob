/**
 * 创作编排失败消息的整理（与后端 studio/src/api/loop-error-text.ts 同一口径）。
 *
 * 后端以前把结构化校验错误的原文（一串 JSON）拼进聊天：
 *   \u274c 创作编排失败：[{"code":"custom","message":"本卷各小循环章数合计必须覆盖本卷预算","path":[]}]
 *   当前任务已中断。点击下方「重试」重新执行中断的步骤。
 * 库里已经存下的历史消息还是这个形状，前端读的时候转成一句人话。
 */
const LOOP_ERROR_PREFIX = "\u274c 创作编排失败：";

export function humanizeLoopError(raw: string): string {
  const text = raw.trim();
  const start = text.indexOf("[");
  if (start < 0) return text;
  try {
    const issues = JSON.parse(text.slice(start)) as unknown;
    if (!Array.isArray(issues)) return text;
    const messages = [...new Set(issues
      .map((issue) => (issue && typeof issue === "object" ? (issue as { message?: unknown }).message : null))
      .filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      .map((m) => m.trim()))];
    if (messages.length === 0) return text;
    const prefix = text.slice(0, start).trim().replace(/[:：]$/u, "");
    return [prefix, messages.join("；")].filter(Boolean).join("：");
  } catch {
    return text;
  }
}

/** 是创作编排失败消息就返回整理后的原因，否则 null。 */
export function loopErrorReason(content: string): string | null {
  if (!content.startsWith(LOOP_ERROR_PREFIX)) return null;
  const body = content.slice(LOOP_ERROR_PREFIX.length);
  const cut = body.indexOf("\n\n当前任务已中断");
  return humanizeLoopError(cut >= 0 ? body.slice(0, cut) : body) || "未知原因";
}
