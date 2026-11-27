// 部分 OpenAI 兼容服务（如 MiniMax M2.x、经网关代理的 DeepSeek-R1 类模型）会把
// 思考内容以 <think>...</think> 标签内联在 content 字段的开头返回（issue #329）。
// 只将响应起始处的 think 块识别为思考：正文中间出现的 "<think>" 字样不动；
// 未闭合时不把思考残文冒充正文，若后面已有独立 JSON 行则保留答案。

const OPEN_TAG = "<think>";
const CLOSE_TAG = "</think>";

type StripperState = "detecting" | "insideThink" | "passthrough";

export interface LeadingThinkTagStripper {
  /** 送入一段增量文本，返回可以安全并入正文的部分（可能为空串，表示还在缓冲判断）。 */
  readonly push: (chunk: string) => string;
  /** 流结束时调用：返回识别出的答案后缀；未闭合 think 且无答案时返回空串。 */
  readonly flush: () => string;
  /** leading <think> 标签中的独立思考文本，不包含标签。 */
  readonly reasoning: () => string;
}

/**
 * 流式剥离器：只处理响应起始处的 <think>...</think> 块。
 * 在能确定"开头不是 think 块"之前先缓冲，不向外发出任何文本，
 * 保证思考内容不会先展示再消失以外——根本不会被发出。
 */
export function createLeadingThinkTagStripper(): LeadingThinkTagStripper {
  let state: StripperState = "detecting";
  let pending = "";
  let reasoning = "";

  const push = (chunk: string): string => {
    if (state === "passthrough") return chunk;
    pending += chunk;

    if (state === "detecting") {
      const leadingWhitespace = /^\s*/.exec(pending)![0];
      const rest = pending.slice(leadingWhitespace.length);
      if (rest.length < OPEN_TAG.length) {
        if (OPEN_TAG.startsWith(rest)) return ""; // 还无法判断，继续缓冲
        state = "passthrough";
        const out = pending;
        pending = "";
        return out;
      }
      if (!rest.startsWith(OPEN_TAG)) {
        state = "passthrough";
        const out = pending;
        pending = "";
        return out;
      }
      state = "insideThink";
    }

    // state === "insideThink"：等待闭合标签
    const closeIndex = pending.indexOf(CLOSE_TAG);
    if (closeIndex < 0) return "";
    const leadingWhitespace = /^\s*/.exec(pending)![0];
    reasoning += pending.slice(leadingWhitespace.length + OPEN_TAG.length, closeIndex);
    // 闭合后继续检查紧邻的开头标签。只有遇到首段非 think 正文时才切换 passthrough；
    // 这样连续的 reasoning block 不会泄漏到正文/正文计数。
    pending = pending.slice(closeIndex + CLOSE_TAG.length).replace(/^\s+/, "");
    state = "detecting";
    return push("");
  };

  const flush = (): string => {
    const out = pending;
    pending = "";
    if (state === "insideThink") {
      const leadingTag = /^\s*<think>/u.exec(out)?.[0];
      const answer = stripThinkBeforeJson(out);
      if (leadingTag) {
        const answerOffset = answer !== out ? out.lastIndexOf(answer) : -1;
        reasoning += out.slice(leadingTag.length, answerOffset >= 0 ? answerOffset : out.length);
      }
      state = "passthrough";
      return answer === out ? "" : answer;
    }
    state = "passthrough";
    return out;
  };

  return { push, flush, reasoning: () => reasoning };
}

/** 非流式版本：剥离leading think；未闭合时只保留可识别的JSON答案，不把思考当正文。 */
export function stripLeadingThinkBlock(text: string): string {
  const stripper = createLeadingThinkTagStripper();
  return stripper.push(text) + stripper.flush();
}

/**
 * 结构化（JSON）输出专用：去掉开头的思考块再交给 JSON 解析。
 * 闭合的 <think>…</think> 直接去掉；未闭合的（部分中转站只给开标签、或把闭合标签放进 reasoning 通道）
 * 跳到第一处以 { 或 [ 开头的行——JSON 调用的正文就是那个对象，思考文字不可能是合法答案。
 * 不以 <think> 开头的文本原样返回。
 */
export function stripThinkBeforeJson(text: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(OPEN_TAG)) return text;
  const closeIndex = trimmed.indexOf(CLOSE_TAG);
  if (closeIndex >= 0) return trimmed.slice(closeIndex + CLOSE_TAG.length).trimStart();
  const start = trimmed.search(/\n\s*[[{]/u);
  return start >= 0 ? trimmed.slice(start).trimStart() : "";
}
