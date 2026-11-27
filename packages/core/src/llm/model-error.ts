/** Browser-safe model error vocabulary shared by model discovery, execution and UI. */
export interface ModelErrorInfo { readonly code: string; readonly message: string }
const messages: Record<string, [string, string]> = {
    INSUFFICIENT_BALANCE: ["余额不足。", "The account for the selected Key has insufficient balance."],
    DAILY_LIMIT_EXCEEDED: ["套餐日额度已用完。", "The selected Key's subscription daily allowance is exhausted."],
    WEEKLY_LIMIT_EXCEEDED: ["套餐周额度已用完。", "The selected Key's subscription weekly allowance is exhausted."],
    MONTHLY_LIMIT_EXCEEDED: ["套餐月额度已用完。", "The selected Key's subscription monthly allowance is exhausted."],
    USAGE_LIMIT_EXCEEDED: ["套餐额度已用完。", "The selected Key's subscription allowance is exhausted."],
    API_KEY_QUOTA_EXHAUSTED: ["Key 额度已用完。", "The selected Key's quota is exhausted."],
    API_KEY_EXPIRED: ["Key 已过期。", "The selected Key has expired."],
    API_KEY_DISABLED: ["Key 已被禁用。", "The selected Key is disabled."],
    INVALID_API_KEY: ["Key 无效或已被删除。", "The selected Key is invalid or has been deleted."],
    SUBSCRIPTION_NOT_FOUND: ["当前 Key 没有有效订阅。", "The selected Key's group has no active subscription."],
    GROUP_DISABLED: ["Key 所属分组已被禁用。", "The selected Key's group is disabled."],
  };
const legacyMessages: Record<string, string> = {
  "当前 Key 所属账户余额不足。": "余额不足。",
  "当前 Key 所属订阅套餐的日额度已用完。": "套餐日额度已用完。",
  "当前 Key 所属订阅套餐的周额度已用完。": "套餐周额度已用完。",
  "当前 Key 所属订阅套餐的月额度已用完。": "套餐月额度已用完。",
  "当前 Key 所属订阅套餐的额度已用完。": "套餐额度已用完。",
  "当前 Key 的额度已用完。": "Key 额度已用完。",
  "当前 Key 已过期。": "Key 已过期。",
  "当前 Key 已被禁用。": "Key 已被禁用。",
  "当前 Key 无效或已被删除。": "Key 无效或已被删除。",
  "当前 Key 所属分组没有有效的订阅套餐。": "当前 Key 没有有效订阅。",
};

/** Only identify a cause supplied by the upstream; HTTP 429 alone is not a billing reason. */
export function describeModelError(error: unknown, lang = "zh"): ModelErrorInfo | null {
  const texts: string[] = [];
  const seen = new Set<unknown>();
  let sourceCode = "";
  function visit(value: unknown, depth = 0): void {
    if (depth > 5 || value == null || seen.has(value)) return;
    seen.add(value);
    if (typeof value === "string") {
      texts.push(value);
      try { visit(JSON.parse(value), depth + 1); } catch { /* SDK messages can contain plain text. */ }
    } else if (typeof value === "object") {
      const row = value as Record<string, unknown>;
      if (!sourceCode && typeof row.code === "string") sourceCode = row.code;
      for (const key of ["code", "reason", "message", "error", "body", "response", "data", "cause"]) visit(row[key], depth + 1);
    }
  }
  visit(error);
  const codes = texts.join("\n").match(/\b[A-Z][A-Z_]+\b/g) ?? [];
  const specific = codes.find(code => /^(DAILY|WEEKLY|MONTHLY)_LIMIT_EXCEEDED$/.test(code));
  const translated = texts.map(text => {
    const clean = text.replace(/^Error:\s*/, "").trim();
    return Object.keys(messages).find(code => messages[code]![0] === (legacyMessages[clean] ?? clean));
  }).find(Boolean);
  const codeReason = codes.find(code => Boolean(messages[code]));
  const reason = specific ?? (codeReason === "USAGE_LIMIT_EXCEEDED" && translated ? translated : codeReason ?? translated);
  if (!reason) return null;
  return { code: sourceCode || reason, message: messages[reason]![lang === "en" ? 1 : 0] };
}

/** 原样透出：上游说了什么就给用户看什么，不做翻译、不改写、不兜底套话。 */
export function modelErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try { return JSON.stringify(error); } catch { return String(error); }
}

export function relayModelError(status: number, body: string, lang = "zh"): ModelErrorInfo {
  const known = describeModelError(body, lang);
  if (known) return known;
  let code = "", detail = "";
  try {
    const json = JSON.parse(body);
    const error = json?.error && typeof json.error === "object" ? json.error : json;
    if (typeof error?.code === "string") code = error.code;
    if (typeof error?.message === "string") detail = error.message;
    else if (typeof json?.error === "string") detail = json.error;
  } catch { /* Non-JSON responses have no structured relay error. */ }
  code ||= `RELAY_HTTP_${status}`;
  return { code, message: lang === "en"
    ? `Model service returned HTTP ${status} (${code})${detail ? `: ${detail}` : "."}`
    : `模型服务返回 HTTP ${status}（${code}）${detail ? `：${detail}` : "。"}` };
}
