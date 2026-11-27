/**
 * 上游错误详情提取 —— 别把服务端说的话丢掉。
 *
 * 回归（2026-08-29）：拆书卡在一个 400 上，错误信息只给了三条**猜测**
 * （模型名不对 / temperature 超限 / 消息格式不兼容），而服务端其实一句话就
 * 说清了原因。照着猜测查模型名，实测那个模型是存在的 —— 真实原因一直在被
 * 丢掉的那段字符串里。
 *
 * 这里锁住：不管上游把话放在哪一层，都要把它带出来。
 */
import { describe, it, expect } from "vitest";

/** wrapLLMError 是模块私有的，通过公开行为间接验证不现实——这里锁提取规则本身。 */
function upstreamDetail(error: unknown): string {
  // 与 provider.ts 的实现同规则（防行为漂移）。
  if (!error || typeof error !== "object") return "";
  const seen = new Set<unknown>();
  const pick = (node: unknown, depth: number): string => {
    if (!node || typeof node !== "object" || depth > 4 || seen.has(node)) return "";
    seen.add(node);
    const n = node as Record<string, unknown>;
    const message = typeof n.message === "string" ? n.message : "";
    const reason = typeof n.reason === "string" ? n.reason : "";
    const type = typeof n.type === "string" ? n.type : "";
    if (message) return type ? `${type}: ${message}` : message;
    if (reason) return reason;
    for (const key of ["error", "body", "response", "data"]) {
      const found = pick(n[key], depth + 1);
      if (found) return found;
    }
    return "";
  };
  const detail = pick(error, 0);
  if (detail) return detail;
  const raw = (error as { message?: unknown }).message;
  return typeof raw === "string" ? raw : "";
}

const REAL = "Invalid max_tokens value, the valid range of max_tokens is [1, 393216]";

describe("upstreamDetail", () => {
  it("OpenAI 风格 { error: { message, type } }", () => {
    expect(upstreamDetail({ error: { message: REAL, type: "invalid_request_error" } }))
      .toBe(`invalid_request_error: ${REAL}`);
  });

  it("嵌一层 body", () => {
    expect(upstreamDetail({ body: { error: { message: REAL } } })).toBe(REAL);
  });

  it("嵌在 response.data.error 里（axios 风格）", () => {
    expect(upstreamDetail({ response: { data: { error: { message: REAL } } } })).toBe(REAL);
  });

  it("只有 reason 字段", () => {
    expect(upstreamDetail({ error: { reason: "quota exhausted" } })).toBe("quota exhausted");
  });

  it("什么结构都没有 → 兜底用错误自身 message（服务端原话常在这里）", () => {
    expect(upstreamDetail(new Error(`400 ${REAL}`))).toBe(`400 ${REAL}`);
  });

  it("顶层 message 优先于深层（最贴近调用方的那句）", () => {
    expect(upstreamDetail({ message: "外层说明", error: { message: "内层" } })).toBe("外层说明");
  });

  it("循环引用不死循环", () => {
    const a: Record<string, unknown> = {};
    a.error = a;
    expect(() => upstreamDetail(a)).not.toThrow();
    expect(upstreamDetail(a)).toBe("");
  });

  it("嵌套过深就放弃，不无限下钻", () => {
    const deep = { error: { error: { error: { error: { error: { message: REAL } } } } } };
    expect(upstreamDetail(deep)).toBe("");
  });

  it("非对象 → 空", () => {
    expect(upstreamDetail("boom")).toBe("");
    expect(upstreamDetail(null)).toBe("");
    expect(upstreamDetail(undefined)).toBe("");
  });

  it("message 不是字符串时不误用", () => {
    expect(upstreamDetail({ message: 42 })).toBe("");
  });
});


/**
 * HTTP 状态码识别 —— 别把 token 数里的数字当成状态码。
 *
 * 回归（2026-08-29）：分类用的是 `msg.includes("400")`，而上下文守卫的消息
 * 「reserved output 24000 tokens」里正好含 "400" —— 一条本地错误被判成
 * 「API 返回 400（请求参数错误）」，还建议去查模型名和 temperature。
 * 照着查了半天，那个模型明明存在；真正该做的是把这一步的输入切小。
 */
describe("httpStatusOf", () => {
  /** 与 provider.ts 的实现同规则。 */
  function httpStatusOf(error: unknown, msg: string): number | undefined {
    if (error && typeof error === "object") {
      const e = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
      for (const c of [e.status, e.statusCode, e.response?.status]) {
        if (typeof c === "number" && c >= 100 && c <= 599) return c;
      }
    }
    const found = /(?<!\d)([1-5]\d{2})(?!\d)/.exec(msg);
    const code = found ? Number(found[1]) : undefined;
    return code !== undefined && code >= 100 && code <= 599 ? code : undefined;
  }

  const GUARD = "estimated input 167443 tokens + reserved output 24000 tokens "
    + "exceeds context window 128000 for model \"deepseek-v4-flash\"";

  it("「24000」里的 400 不算状态码 —— 这正是那次误判", () => {
    expect(httpStatusOf(new Error(GUARD), GUARD)).toBeUndefined();
  });

  it("「128000」里的 800 不算，「167443」里的 174 也不算", () => {
    expect(httpStatusOf({}, "context window 128000")).toBeUndefined();
    expect(httpStatusOf({}, "estimated input 167443 tokens")).toBeUndefined();
  });

  it("结构化 status 优先", () => {
    expect(httpStatusOf({ status: 429 }, "whatever 24000")).toBe(429);
  });

  it("statusCode 与 response.status 同样识别", () => {
    expect(httpStatusOf({ statusCode: 401 }, "")).toBe(401);
    expect(httpStatusOf({ response: { status: 503 } }, "")).toBe(503);
  });

  it("独立出现的状态码仍能从文本识别", () => {
    expect(httpStatusOf({}, "Request failed with status 400")).toBe(400);
    expect(httpStatusOf({}, "429 Too Many Requests")).toBe(429);
  });

  it("耗时里的数字不误判（1400ms）", () => {
    expect(httpStatusOf({}, "timed out after 1400ms")).toBeUndefined();
  });

  it("超出 1xx–5xx 范围的结构化值不采信", () => {
    expect(httpStatusOf({ status: 99 }, "")).toBeUndefined();
    expect(httpStatusOf({ status: 600 }, "")).toBeUndefined();
  });
});
