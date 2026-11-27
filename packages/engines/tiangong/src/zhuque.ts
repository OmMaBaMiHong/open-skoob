/**
 * 朱雀文本检测客户端 —— 腾讯云 EdgeOne AI 网关的 zhuque-text/classify。
 *
 * 这是**外部检测通道**，不是自研融合层的一部分：朱雀给的是它自己的
 * AIGC 判定（softmax 置信度 + 人工/AI/疑似三类占比 + 逐段标注），
 * 与本系统融合分是两个刻度，独立呈现、不互相折算（2026-09-22 黑盒
 * 实测结论，见 docs/research/2026-09-22-detection-aware-writing）。
 *
 * 网关契约（以实测为准，文档未承诺的部分全部防御性解析）：
 *   入：POST {gateway}/v1/providers/zhuque-text/classify  { text, is_merge }
 *   出：status / softmax_confidence / ratio_confidence / labels_ratio{"0","1","2"}
 *       / segment_labels[{ text, label, conf, order, position }] / usage
 *       / makers_models_usage
 *   - label：0=人工、1=AI、2=疑似 AI；position 实测是 [start, length] 字符偏移
 *     （四段首尾相接恰好等于总字符数）。文档未承诺偏移单位，前端只把它当
 *     「高亮参考」，越界一律截断，不拿它做编辑器选区。
 *   - 计费用 makers_models_usage.total_tokens，不是 usage.total_tokens。
 *   - 每月免费额度按文档为 50 万 token；一次 2000 字检测约 2000 token。
 *
 * 本文件只做纯逻辑：发请求 → 校验 → 规范化。配置（网关地址、密钥）存
 * deai_scorer 表，由调用方注入。
 */

export const ZHUQUE_DEFAULT_GATEWAY = "https://ai-gateway.edgeone.link";

export interface ZhuqueConfig {
  /** 网关地址（不带尾部斜杠）。空/缺省用内置默认网关。 */
  readonly gatewayUrl?: string;
  readonly apiKey?: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
}

/** 0=人工、1=AI、2=疑似 AI（网关原始编码，不私改语义）。 */
export type ZhuqueRawLabel = 0 | 1 | 2;

export interface ZhuqueSegment {
  readonly text: string;
  readonly label: ZhuqueRawLabel;
  /** 这一段的判定置信度 0–1。 */
  readonly conf: number;
  readonly order: number;
  /** 网关返回的 [start, length] 字符偏移（未承诺契约，仅作高亮参考）。 */
  readonly position: readonly [number, number];
}

export interface ZhuqueClassifyResponse {
  readonly status: string;
  /** 模型整体置信度 0–1（朱雀对「这段文本是 AI」的整体打分）。 */
  readonly softmaxConfidence: number;
  /** 整体疑似风险内容占比 0–1（= AI 占比 + 疑似占比，实测口径）。 */
  readonly ratioConfidence: number;
  /** 三类内容占比（和恒为 1）。 */
  readonly labelsRatio: { readonly human: number; readonly ai: number; readonly suspect: number };
  readonly segments: ReadonlyArray<ZhuqueSegment>;
  /** usage.total_tokens（朱雀模型侧）与 makers_models_usage.total_tokens（计费侧）。 */
  readonly usage: { readonly totalTokens: number | null; readonly makersTokens: number | null };
  readonly msg: string;
}

export class ZhuqueUnavailableError extends Error {
  constructor(message: string, readonly hint?: string) {
    super(message);
    this.name = "ZhuqueUnavailableError";
  }
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function parseLabel(value: unknown): ZhuqueRawLabel | null {
  return value === 0 || value === 1 || value === 2 ? value : null;
}

/** 解析并规范化网关响应。字段缺失/类型不对按「上游违约」抛，不静默补默认值。 */
export function parseZhuqueResponse(data: unknown): ZhuqueClassifyResponse {
  if (typeof data !== "object" || data === null) {
    throw new ZhuqueUnavailableError("朱雀返回了无法解析的响应。");
  }
  const raw = data as Record<string, unknown>;
  if (raw.status !== "success") {
    const msg = typeof raw.msg === "string" && raw.msg ? raw.msg : "未知原因";
    throw new ZhuqueUnavailableError(`朱雀检测未成功：${msg.slice(0, 200)}`);
  }
  const softmax = num(raw.softmax_confidence);
  const ratio = num(raw.ratio_confidence);
  if (softmax === null || ratio === null) {
    throw new ZhuqueUnavailableError("朱雀响应缺少整体置信度/风险占比字段。");
  }
  const labels = (typeof raw.labels_ratio === "object" && raw.labels_ratio !== null ? raw.labels_ratio : {}) as Record<string, unknown>;
  const human = num(labels["0"]) ?? 0;
  const ai = num(labels["1"]) ?? 0;
  const suspect = num(labels["2"]) ?? 0;

  const rawSegments = Array.isArray(raw.segment_labels) ? raw.segment_labels : [];
  const segments = rawSegments.flatMap((item, index) => {
    if (typeof item !== "object" || item === null) return [];
    const seg = item as Record<string, unknown>;
    const label = parseLabel(seg.label);
    const text = typeof seg.text === "string" ? seg.text : "";
    const conf = num(seg.conf);
    if (label === null || !text || conf === null) return [];
    const position = Array.isArray(seg.position) ? seg.position : [];
    const start = num(position[0]) ?? 0;
    const length = num(position[1]) ?? text.length;
    return [{
      text, label, conf: clamp01(conf), order: num(seg.order) ?? index + 1,
      position: [Math.max(0, start), Math.max(0, length)] as readonly [number, number],
    }];
  });

  const usage = (typeof raw.usage === "object" && raw.usage !== null ? raw.usage : {}) as Record<string, unknown>;
  const makers = (typeof raw.makers_models_usage === "object" && raw.makers_models_usage !== null ? raw.makers_models_usage : {}) as Record<string, unknown>;
  return {
    status: "success",
    softmaxConfidence: clamp01(softmax),
    ratioConfidence: clamp01(ratio),
    labelsRatio: { human: clamp01(human), ai: clamp01(ai), suspect: clamp01(suspect) },
    segments,
    usage: { totalTokens: num(usage.total_tokens), makersTokens: num(makers.total_tokens) },
    msg: typeof raw.msg === "string" ? raw.msg : "",
  };
}

/** 整章正文送检。文本过长时由调用方先截断（网关侧上限文档未承诺）。 */
export async function classifyZhuqueText(text: string, config: ZhuqueConfig): Promise<ZhuqueClassifyResponse> {
  const base = (config.gatewayUrl?.trim() || ZHUQUE_DEFAULT_GATEWAY).replace(/\/+$/u, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 30_000);
  try {
    const response = await (config.fetch ?? globalThis.fetch)(`${base}/v1/providers/zhuque-text/classify`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({ text, is_merge: false }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const hint = response.status === 401 || response.status === 403
        ? "API Key 无效或没有朱雀检测权限，请在平台管理端「天工检测」核对密钥。"
        : response.status === 429
          ? "朱雀限流或免费额度已用尽（文档口径：每月 50 万 token），请稍后重试或检查额度。"
          : undefined;
      throw new ZhuqueUnavailableError(
        `朱雀网关返回 ${response.status}：${body.slice(0, 200)}`, hint,
      );
    }
    return parseZhuqueResponse(await response.json().catch(() => {
      throw new ZhuqueUnavailableError("朱雀网关返回了非 JSON 响应。");
    }));
  } catch (error) {
    if (error instanceof ZhuqueUnavailableError) throw error;
    const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined;
    const reason = controller.signal.aborted ? "请求超时"
      : cause?.code === "ENOTFOUND" || cause?.code === "EAI_AGAIN" ? "网关地址解析失败"
      : cause?.code === "ECONNREFUSED" ? "连接被拒绝" : "网络连接或响应解析失败";
    throw new ZhuqueUnavailableError(`朱雀检测请求失败：${reason}（${base}）。`,
      "请检查网关地址与网络连接，或稍后重试。");
  } finally {
    clearTimeout(timer);
  }
}

/** 配置页连接测试：一小段固定文本，通了就回报本次消耗的 token 数。 */
export async function probeZhuque(config: ZhuqueConfig): Promise<
  { ok: true; tokens: number | null } | { ok: false; reason: string; hint?: string }
> {
  try {
    const result = await classifyZhuqueText("人类的悲欢并不相通，我只觉得他们吵闹。", {
      ...config, timeoutMs: config.timeoutMs ?? 20_000,
    });
    return { ok: true, tokens: result.usage.makersTokens ?? result.usage.totalTokens };
  } catch (error) {
    if (error instanceof ZhuqueUnavailableError) {
      return { ok: false, reason: error.message, ...(error.hint ? { hint: error.hint } : {}) };
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
