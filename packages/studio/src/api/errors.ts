/**
 * Structured API error handling.
 * Ported from PR #96 (Te9ui1a) — typed error codes for consistent JSON responses.
 */

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /**
   * 结构化补充信息，随响应体一起返回。
   *
   * 用于让前端能**据此行动**而不只是弹一句话：比如归属校验失败时带
   * `{ suggestFork: true }`，界面就能直接给出「复制一份到我的名下」按钮。
   */
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (details) this.details = details;
  }
}
