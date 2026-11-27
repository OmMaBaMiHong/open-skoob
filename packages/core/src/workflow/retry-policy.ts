import type { PersistedWorkflowEvent, WorkflowSnapshot } from "./contracts.js";

export type WorkflowErrorClass = "transient" | "fatal" | "unknown";

/** Automatic retries per failure streak; after that the item stays failed for the user. */
export const AUTOMATIC_RETRY_LIMIT = 3;

/** One event-derived budget shared by scheduling and execution; never a user gate. */
export function countAutomaticWorkflowResumes(events: readonly Pick<PersistedWorkflowEvent, "type" | "data">[]): number {
  let count = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "step.confirmed" || event.type === "workflow.resumed" && event.data.source === "user") break;
    // Unmarked historical resumes still count, so restarting cannot revive exhausted work.
    if (event.type === "workflow.resumed") count++;
  }
  return count;
}

/** 10s, 20s, 40s for retry n = 0, 1, 2. */
export function automaticRetryDelaySeconds(retry: number): number {
  return 10 * 2 ** Math.max(0, retry);
}

// Gateway account state: quota/usage codes arrive inside 429 bodies and must not read as rate limits.
const ACCOUNT_FATAL = /(?:USAGE|DAILY|WEEKLY|MONTHLY)_LIMIT_EXCEEDED|API_KEY_[A-Z_]+|[A-Z]+_DISABLED|SUBSCRIPTION_NOT_FOUND|INSUFFICIENT_BALANCE|INVALID_API_KEY|insufficient_quota|quota|usage.?limit|disabled|套餐|额度|已用完|已被禁用|已禁用|已过期|已被删除|无效或|有效订阅|未开通/i;
const PAYMENT_FATAL = /\bHTTP\s*402\b|\b402\s+payment\b|payment.required|billing|余额不足|欠费|\bCOST_LEDGER_UNAVAILABLE\b/i;
const REQUEST_FATAL = /\b(?:400|401|402|403|404|422)\b|unauthori[sz]ed|forbidden|insufficient|invalid.{0,30}(?:api.?key|credential)|api.?key.{0,30}(?:missing|invalid|expired)|无权限|鉴权/i;
const CONFIG_FATAL = /model[_ ]not[_ ]available|model.{0,30}(?:not found|unknown|invalid)|config(?:uration)?.{0,30}(?:invalid|missing|not|error)|invalid.{0,30}config|timeout.{0,30}(?:must be|invalid)|invalid.{0,30}timeout|no hooks registered|not configured|模型未配置|缺少.*(?:模型|属主)|context[_ ]length/i;
const DATA_FATAL = /\b(?:schema|validation|malformed|zoderror)\b|invalid_(?:type|enum_value|literal)|"code"\s*:\s*"(?:custom|too_small|too_big|invalid_|unrecognized_)|(?:invalid|not valid|parse|unexpected).{0,40}json|json.{0,40}(?:invalid|parse|unexpected)|校验失败|格式错误/i;
const CONTROL_FATAL = /(?:invalid|corrupt).{0,40}checkpoint|checkpoint.{0,60}(?:invalid|corrupt|collision|digest|mismatch)|cancelled|canceled|\bpaused\b|aborted by (?:caller|user)|用户.*(?:取消|暂停)/i;
const TRANSIENT = /\b(?:429|502|503|504)\b|temporarily unavailable|service unavailable|bad gateway|gateway timeout|too many requests|rate limit|overloaded|timed? ?out|timeout|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|socket hang up|other side closed|network socket disconnected|connection (?:error|closed|reset)|fetch failed|\bterminated\b|与 API 的连接在传输中被断开|API 连接被中断|无法连接到 API 服务或等待响应超时|stream interrupted after \d+ chars|stream (?:closed|ended) without/i;
const PROVIDER_ACCOUNT_LIMIT = /\binsufficient[ _]balance\b|\binsufficient_quota\b|\bquota_exceeded_error\b|\bweekly credit limit\b|请登录platform进行实名认证以获取更高rpm/i;

export function isExplicitProviderAccountLimit(error: string): boolean {
  return PROVIDER_ACCOUNT_LIMIT.test(error);
}

/** Classify the structured cause, not a gateway's unrelated troubleshooting footer. */
function errorCause(error: string): string {
  const start = error.indexOf("{");
  if (start < 0) return error;
  try {
    const body = JSON.parse(error.slice(start));
    const cause = body.error ?? body;
    if (typeof cause === "string") return `${error.slice(0, start)}${cause}`;
    if (!cause || typeof cause !== "object" || Array.isArray(cause)) return error;
    const fields = ["code", "type", "message", "detail", "title", "reason"]
      .filter(key => typeof cause[key] === "string").map(key => [key, cause[key]]);
    return fields.length ? `${error.slice(0, start)}${JSON.stringify(Object.fromEntries(fields), null, 2)}` : error;
  } catch { return error; }
}

/**
 * Fatal context wins over a nested transient status (e.g. `429 {"code":"USAGE_LIMIT_EXCEEDED"}`).
 * Only the transient allowlist is retried; unknown failures surface to the user like fatal ones.
 */
export function classifyWorkflowError(error: string): WorkflowErrorClass {
  error = errorCause(error);
  if (isExplicitProviderAccountLimit(error) || [ACCOUNT_FATAL, PAYMENT_FATAL, REQUEST_FATAL, CONFIG_FATAL, DATA_FATAL, CONTROL_FATAL].some(pattern => pattern.test(error))) return "fatal";
  return TRANSIENT.test(error) ? "transient" : "unknown";
}

/** A model can repair arguments/data, but cannot repair an unavailable provider or account. */
export function classifyToolError(error: string): "correctable" | "transient" | "terminal" {
  error = errorCause(error);
  if (isExplicitProviderAccountLimit(error) || [ACCOUNT_FATAL, PAYMENT_FATAL, CONFIG_FATAL, CONTROL_FATAL].some(pattern => pattern.test(error))) return "terminal";
  if (DATA_FATAL.test(error)) return "correctable";
  if (REQUEST_FATAL.test(error)) return "terminal";
  return TRANSIENT.test(error) ? "transient" : "correctable";
}

/** Payment/ledger facts only; schema and ordinary execution errors remain Agent-correctable. */
export function isWorkflowPaymentBoundary(error: string): boolean {
  return PAYMENT_FATAL.test(error);
}

export function isTransientWorkflowError(error: string): boolean {
  return classifyWorkflowError(error) === "transient";
}

/** Transient failures auto-resume until the streak reaches the limit; user pauses remain authoritative. */
export function isWorkflowAutomaticallyRunnable(snapshot: WorkflowSnapshot, consecutiveResumes = 0): boolean {
  if (snapshot.status === "queued" || snapshot.status === "running") return true;
  if (snapshot.status !== "failed" || consecutiveResumes >= AUTOMATIC_RETRY_LIMIT) return false;
  const error = snapshot.steps.find(step => step.id === snapshot.currentStepId)?.error;
  return typeof error === "string" && isTransientWorkflowError(error);
}
