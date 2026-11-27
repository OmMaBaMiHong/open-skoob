/**
 * 创作编排错误 → 给人看的一句话。
 *
 * 结构化输出校验（zod）失败时 error.message 是一串 JSON 数组
 * `[{"code":"custom","message":"本卷各小循环章数合计必须覆盖本卷预算","path":[]}]`，
 * 原样透传到聊天里用户只会看到一堆括号。这里抽出其中的 message、去重后用「；」连起来；
 * 不是这种形状的原样返回（去掉首尾空白）。
 */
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
