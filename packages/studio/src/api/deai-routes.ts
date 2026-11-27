/**
 * 天工AI检测（AI 检测 + 改写）HTTP 路由。
 *
 * 四个端点、三层能力：
 *
 * - POST /api/v1/deai/detect     —— 登录手动调用。纯本地规则引擎 + 文体统计，零模型成本；
 *                                  给作者可执行的修改建议，**判不了**精心生成的正文。
 * - POST /api/v1/deai/perplexity —— 困惑度层。走独立打分模型 teacher forcing；
 *                                  要一台能回 prompt logprobs 的后端（配置在 deai_scorer 表）。
 * - POST /api/v1/deai/verdict    —— **对外结论**。把 detect + perplexity + AI 特征审校师
 *                                  三路信号融合成实验风险分（0–1，三档）。
 *                                  审校师用的是「设置 → 模型路由 → 天工AI检测」指定的 chat 模型。
 * - POST /api/v1/deai/rewrite    —— 登录可用，LLM 按触发用户的 Key 计费。
 *
 * 这些路径同时是后续「对外 AI 检测 API」的内核：路径公开、入出参稳定，
 * 以后接 API key 鉴权即可对外。
 */
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { Context } from "hono";
import {
  detectDeAi, rewriteDeAi, fuseAigc, makeSignal, STRONG_FINGERPRINTS, diagnoseJevStyle, bandOf,
  type AigcSignal, type JudgeVerdict, type PerplexityVerdict, type AgentLLMOverride,
} from "@skoob/core";
import {
  readDeaiScorer, saveDeaiScorer, readDeaiStyleApiKey, saveDeaiStyleApiKey,
  readDeaiZhuqueConfig, saveDeaiZhuqueConfig,
  saveDeaiRecord, listDeaiRecords, getDeaiRecord, deleteDeaiRecord,
  type DeAiRecordSource, type DeAiRecordEngine,
} from "@skoob/core/db";
import { requireFeature } from "./auth-context.js";
import { currentUserServiceKeys } from "./credential-adapter.js";
import { identityOf, isAdminRequest } from "./auth-context.js";
import { readVerdictCache, verdictCacheKey, writeVerdictCache, zhuqueCacheKey } from "./deai-verdict-cache.js";
import { resolveCurrentUserLLM } from "./user-llm.js";

/** 单次文本上限（字符）。防滥用，也防正则灾难性回溯拖住进程。 */
const MAX_CONTENT = 50_000;

function invalidJson(error: unknown): null {
  // Preserve Hono's streamed-body size error so its middleware returns 413.
  if (error instanceof Error && error.name === "BodyLimitError") throw error;
  return null;
}

type Language = "zh" | "en";

/**
 * 三个检测端点共用的入参校验。返回 Response 即校验失败，直接回给客户端。
 */
async function readContent(
  c: Context,
  verb: string,
): Promise<{ content: string; language: Language | undefined; body: Record<string, unknown> } | Response> {
  const body = await c.req.json<Record<string, unknown>>().catch(invalidJson) ?? {};
  const content = typeof body.content === "string" ? body.content : "";
  if (!content.trim()) {
    return c.json({ error: "EMPTY_CONTENT", message: `没有可${verb}的文本。` }, 400);
  }
  if (Array.from(content).length > MAX_CONTENT) {
    return c.json({ error: "TOO_LONG", message: `文本超过 ${MAX_CONTENT.toLocaleString()} 字上限，请分段${verb}。` }, 413);
  }
  const language = body.language === "zh" || body.language === "en" ? body.language : undefined;
  return { content, language, body };
}

/** 检测来源（记录列表展示用）：page=检测页手动，chapter=写书页章节内嵌。缺省 page。 */
function readSource(body: Record<string, unknown>): DeAiRecordSource {
  return body.source === "chapter" ? "chapter" : "page";
}

/** 来源展示名（书名·章节标签等），最长 200，砍掉控制字符。 */
function readSourceLabel(body: Record<string, unknown>): string {
  if (typeof body.sourceLabel !== "string") return "";
  return body.sourceLabel.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, 200);
}

export function createDeAiRoutes(options: {
  readonly projectRoot: string;
  /** 测试可注入同形状的功能校验；生产默认使用统一权限模块。 */
  readonly accessCheck?: typeof requireFeature;
}): Hono {
  const app = new Hono();
  const accessCheck = options.accessCheck ?? requireFeature;
  // 在读取文本、缓存或调用检测器之前校验；管理员探活保留独立管理员门。
  app.use("/api/v1/deai/*", async (c, next) => {
    const probePath = c.req.path === "/api/v1/deai/perplexity/probe" || c.req.path === "/api/v1/deai/zhuque/probe";
    if (c.req.method === "POST" && !probePath) {
      const denied = await accessCheck(c, c.req.path.endsWith("/rewrite") ? "deai.rewrite.tool" : "deai.check");
      if (denied) return denied;
    }
    await next();
  });
  app.use("/api/v1/deai/*", bodyLimit({
    maxSize: 512_000,
    onError: (c) => c.json({ error: "REQUEST_TOO_LARGE", message: "检测请求超过 512 KB 上限，请缩短文本后重试。" }, 413),
  }));

  app.post("/api/v1/deai/detect", async (c) => {
    const input = await readContent(c, "检测");
    if (input instanceof Response) return input;
    const detection = detectDeAi(input.content, { language: input.language });
    return c.json({ detection });
  });

  app.post("/api/v1/deai/rewrite", async (c) => {
    const input = await readContent(c, "改写");
    if (input instanceof Response) return input;
    const { content, language, body } = input;
    const { chatCompletion } = await import("@skoob/core");
    // 改写是用户触发的生成：用触发用户自己的模型与 Key（谁触发谁付费）。
    // 模型审校同样用触发用户自己的 Key。
    const userLlm = await resolveCurrentUserLLM(options.projectRoot);
    if (!userLlm) {
      return c.json({ error: "LLM_NOT_CONFIGURED", message: "未配置可用的模型，无法改写。请先到「设置 → 模型」配置。" }, 503);
    }
    const { client, model } = userLlm;
    const detection = detectDeAi(content, { language });
    const rewrite = await rewriteDeAi(
      content,
      detection,
      async (prompt) => {
        const r = await chatCompletion(client, model, [{ role: "user", content: prompt }]);
        return r.content;
      },
      { language, aggressive: body.aggressive === true },
    );
    return c.json({ rewrite });
  });

  /**
   * 模型侧 AI 检测 —— 困惑度 / burstiness。
   *
   * 打分模型只认 deai_scorer 表里那份配置，**不受**「天工AI检测」模型路由影响：
   * 那条路由指向的是 chat 模型（审校师用），chat 模型拿不到 prompt token 的
   * logprob，把它的 id 塞给打分端点只会得到 404 / 模型不存在。
   *
   * 对外卖 API 时这条路径的出入参就是契约，注意保持稳定：
   *   入：{ content }
   *   出：{ aiProbability, features, calibration, warnings, scorerModel }
   */
  app.post("/api/v1/deai/perplexity", async (c) => {
    const input = await readContent(c, "检测");
    if (input instanceof Response) return input;

    const scorer = await loadScorerConfig(options.projectRoot);
    if (!scorer) {
      return c.json({
        error: "SCORER_NOT_CONFIGURED",
        message: "未配置打分模型。困惑度检测需要一台能回 prompt logprobs 的模型"
          + "（vLLM / SGLang / OpenAI gpt-3.5-turbo-instruct）；"
          + "写书用的 chat API 做不了 teacher forcing。",
      }, 503);
    }

    const { ScorerUnavailableError } = await import("@skoob/core");
    try {
      const result = await perplexitySignal(input.content, options.projectRoot);
      const verdict = result.verdict;
      return c.json({
        aiProbability: result.signal.value,
        features: verdict?.features ?? null,
        coverage: result.coverage,
        segments: result.segments,
        ratios: segmentRatios(result.segments, Array.from(input.content).length),
        calibration: scorer.calibration
          ? { modelId: scorer.calibration.modelId, ...scorer.calibration.provenance }
          : null,
        warnings: [result.signal.note].filter(Boolean),
        scorerModel: scorer.config.model,
      });
    } catch (error) {
      if (error instanceof ScorerUnavailableError) {
        return c.json({ error: "SCORER_UNAVAILABLE", message: (error as Error).message, hint: (error as { hint?: string }).hint }, 502);
      }
      throw error;
    }
  });

  /**
   * 困惑度打分模型配置（库里 deai_scorer 单例）——平台管理端「天工检测」读写。
   * 与模型路由分开：模型路由选的是 chat 模型（审校师），这里是能回 prompt logprobs 的打分端点。
   */
  app.get("/api/v1/deai/scorer", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED", message: "打分模型是平台级配置，仅管理员可查看。" }, 403);
    const row = await readDeaiScorer().catch(() => null);
    const scorer = await loadScorerConfig(options.projectRoot);
    return c.json({
      configured: Boolean(scorer),
      baseUrl: row?.baseUrl ?? "",
      model: row?.model ?? "",
      // 只说有没有，不回明文——密钥密封在库里，出接口就是泄露。
      hasApiKey: Boolean(row?.apiKey),
      calibrationLabel: row?.calibrationLabel ?? "",
      calibration: scorer?.calibration
        ? { modelId: scorer.calibration.modelId, ...scorer.calibration.provenance }
        : null,
      referenceCommand: "python3 packages/core/scripts/reference-scorer.py --model Qwen/Qwen2.5-0.5B --port 8129",
    });
  });

  app.put("/api/v1/deai/scorer", async (c) => {
    // 平台级单例：谁都能改的话，恶意用户把 baseUrl 指向自己的收集器，
    // 全平台的检测请求（带书稿文本）就都打到他那去了。
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "打分模型是平台级配置，仅管理员可改。" }, 403);
    }
    const body = await c.req.json<{
      baseUrl?: string; model?: string; apiKey?: string;
      topLogprobs?: number; calibration?: unknown; calibrationLabel?: string;
    }>().catch(invalidJson);
    if (!body || typeof body.baseUrl !== "string" || typeof body.model !== "string" || !body.baseUrl.trim() || !body.model.trim()) {
      return c.json({ error: "INVALID_SCORER", message: "baseUrl 与 model 必填。" }, 400);
    }
    /*
     * 标定曲线跟着配置一起存：原来配置在 .skoob/deai-scorer.json、标定在
     * calibration/*.json，换了模型忘了换标定不会报错，只会给出一个刻度错了
     * 的 AIGC 值——比不给数还糟。传了 calibration 就换，没传就保留原来的。
     */
    const prev = await readDeaiScorer();
    const ok = await saveDeaiScorer({
      baseUrl: body.baseUrl.trim().replace(/\/+$/u, ""),
      model: body.model.trim(),
      // apiKey 三态：没传保留、空串清掉、有值替换。
      ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey } : {}),
      ...(typeof body.topLogprobs === "number" ? { topLogprobs: body.topLogprobs } : {}),
      calibration: body.calibration !== undefined ? body.calibration : prev?.calibration ?? null,
      calibrationLabel: typeof body.calibrationLabel === "string"
        ? body.calibrationLabel
        : prev?.calibrationLabel ?? "",
    });
    if (!ok) return c.json({ error: "SAVE_FAILED", message: "打分模型配置没存进库。" }, 503);
    return c.json({ ok: true });
  });

  /**
   * 文风检查密钥（JEV / api.typesafe.ai）——平台级，管理端「天工检测」页读写。
   *
   * 与打分模型分开两个端点：两个上游互相独立，配一个不该要求另一个先配好
   * （打分模型的 PUT 强制要 baseUrl+model，合在一起就会出现「想配文风检查
   * 必须先编一个打分模型地址」这种荒唐事）。
   */
  app.get("/api/v1/deai/style-check", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED", message: "文风检查密钥是平台级配置，仅管理员可查看。" }, 403);
    // 只说有没有，不回明文。
    return c.json({ hasApiKey: Boolean(await readDeaiStyleApiKey().catch(() => undefined)) });
  });

  app.put("/api/v1/deai/style-check", async (c) => {
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "文风检查密钥是平台级配置，仅管理员可改。" }, 403);
    }
    const body = await c.req.json<{ apiKey?: string }>().catch(invalidJson);
    if (!body || typeof body.apiKey !== "string") {
      return c.json({ error: "INVALID_STYLE_KEY", message: "apiKey 必填（传空串表示清除）。" }, 400);
    }
    const result = await saveDeaiStyleApiKey(body.apiKey.trim());
    if (result === "no_secret_key") {
      return c.json({
        error: "SECRET_KEY_MISSING",
        message: "服务端未配置 SKOOB_SECRET_KEY，密钥无法加密落库——先配好它再保存，否则密钥会被丢弃。",
      }, 503);
    }
    return c.json({ ok: true, cleared: result === "cleared" });
  });

  /* ── 朱雀检测（腾讯 EdgeOne 网关）：配置 + 探活 + 检测 ──
   *
   * 朱雀结果是**独立的外部检测通道**：自己的置信度、三类占比与逐段标注，
   * 不参与天工三路融合（两个刻度不互相折算）。配置与打分模型/文风检查
   * 同一张 deai_scorer 单例表的独立字段，互不要求先配谁。
   */
  app.get("/api/v1/deai/zhuque-config", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED", message: "朱雀检测是平台级配置，仅管理员可查看。" }, 403);
    const row = await readDeaiZhuqueConfig().catch(() => null);
    return c.json({
      // 空串 = 用内置默认网关；前端展示时回落到默认值。
      gatewayUrl: row?.gatewayUrl ?? "",
      // 只说有没有，不回明文——密钥密封在库里，出接口就是泄露。
      hasApiKey: Boolean(row?.apiKey),
    });
  });

  app.put("/api/v1/deai/zhuque-config", async (c) => {
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "朱雀检测是平台级配置，仅管理员可改。" }, 403);
    }
    const body = await c.req.json<{ gatewayUrl?: string; apiKey?: string }>().catch(invalidJson);
    if (!body || typeof body.gatewayUrl !== "string") {
      return c.json({ error: "INVALID_ZHUQUE_CONFIG", message: "gatewayUrl 必填（传空串表示用内置默认网关）。" }, 400);
    }
    const ok = await saveDeaiZhuqueConfig({
      gatewayUrl: body.gatewayUrl,
      ...(typeof body.apiKey === "string" ? { apiKey: body.apiKey.trim() } : {}),
    });
    if (!ok) return c.json({ error: "SAVE_FAILED", message: "朱雀检测配置没存进库。" }, 503);
    return c.json({ ok: true });
  });

  /** 朱雀探活：配置页点一下就知道网关和密钥通不通。 */
  app.post("/api/v1/deai/zhuque/probe", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED", message: "仅管理员可测试朱雀检测。" }, 403);
    const row = await readDeaiZhuqueConfig().catch(() => null);
    if (!row?.apiKey) return c.json({ ok: false, reason: "未配置朱雀 API Key，请在平台管理端的天工检测中粘贴密钥。" }, 503);
    const { probeZhuque } = await import("@skoob/core");
    return c.json(await probeZhuque({ gatewayUrl: row.gatewayUrl, apiKey: row.apiKey }));
  });

  /**
   * 朱雀检测：整章正文送腾讯网关，回整体判定 + 逐段标注。
   *
   *   入：{ content, source?, sourceLabel? }
   *   出：{ softmaxConfidence, ratioConfidence, labelsRatio, segments, usage, ... }
   *
   * 与 /verdict 同款纪律：同一文本直接复用 7 天内结果（网关按 token 计费，
   * 免费额度每月 50 万，重复点不该重复烧）；检测成功即自动留档一条记录。
   */
  app.post("/api/v1/deai/zhuque", async (c) => {
    const input = await readContent(c, "检测");
    if (input instanceof Response) return input;
    const { content, body } = input;
    const row = await readDeaiZhuqueConfig().catch(() => null);
    if (!row?.apiKey) {
      return c.json({
        error: "ZHUQUE_NOT_CONFIGURED",
        message: "朱雀检测暂未开放：平台还没配置腾讯朱雀的 API Key，请稍后再试。",
      }, 503);
    }

    const cacheKey = zhuqueCacheKey(content);
    const hit = await readVerdictCache(cacheKey).catch(() => null);
    if (hit) {
      await recordDetection(c, body, content, undefined, hit, "zhuque");
      return c.json({ ...hit, cached: true });
    }

    const { classifyZhuqueText } = await import("@skoob/core");
    try {
      const result = await classifyZhuqueText(content, { gatewayUrl: row.gatewayUrl, apiKey: row.apiKey });
      // 原始 label 0/1/2 → 语义档位；position [start, length] → [start, end]。
      // 越界段截到正文长度内——position 是未承诺契约，只作高亮参考。
      const total = Array.from(content).length;
      const segments = result.segments.map((s, index) => {
        const start = Math.min(s.position[0], total);
        const end = Math.min(start + s.position[1], total);
        return {
          index, start, end, text: s.text, order: s.order, conf: s.conf,
          tone: s.label === 0 ? "human" : s.label === 1 ? "ai" : "suspect" as "human" | "ai" | "suspect",
        };
      });
      const payload = {
        engine: "zhuque" as const,
        reportVersion: "zhuque-v1",
        contentSha256: createHash("sha256").update(content).digest("hex"),
        softmaxConfidence: result.softmaxConfidence,
        ratioConfidence: result.ratioConfidence,
        labelsRatio: result.labelsRatio,
        segments,
        usage: result.usage,
      };
      // 只缓存成功结果；网关抖动不能被固定成 7 天的结论。
      await writeVerdictCache(cacheKey, payload).catch((error: unknown) => {
        console.warn("[deai] 朱雀检测缓存写入失败（检测照常返回）:", error instanceof Error ? error.message : error);
      });
      await recordDetection(c, body, content, undefined, payload, "zhuque");
      return c.json(payload);
    } catch (error) {
      const { ZhuqueUnavailableError } = await import("@skoob/core");
      if (error instanceof ZhuqueUnavailableError) {
        return c.json({ error: "ZHUQUE_UNAVAILABLE", message: error.message, hint: (error as { hint?: string }).hint }, 502);
      }
      throw error;
    }
  });

  /** 打分模型探活：配置页点一下就知道这台后端能不能做 teacher forcing。 */
  app.post("/api/v1/deai/perplexity/probe", async (c) => {
    if (!(await isAdminRequest(c))) return c.json({ error: "ADMIN_REQUIRED", message: "仅管理员可测试平台打分模型。" }, 403);
    const scorer = await loadScorerConfig(options.projectRoot);
    if (!scorer) return c.json({ ok: false, reason: "未配置打分模型，请在平台管理端的天工检测中填写服务地址与模型。" }, 503);
    const { probeScorer } = await import("@skoob/core");
    return c.json({ ...(await probeScorer(scorer.config)), model: scorer.config.model });
  });

  /**
   * 对外结论：全文覆盖与实验风险分。
   *
   *   入：{ content, language?, layers?: ("surface"|"perplexity"|"judge")[] }
   *   出：{ verdict: AigcVerdict, detection, perplexity, judge }
   *
   * 三路信号并行跑，任一路失败不影响其它路——失败原因写进 verdict.signals[].note，
   * 融合时缺席的路不参与。审校师用「天工AI检测」模型路由（modelOverrides["deai-scorer"]），
   * 没配路由就退回项目默认 LLM；两者都没有则审校师这一路 skipped。
   * 审校师**按段打分**：分段与困惑度同一条切分线，每段给出自己的 AI 概率与档位
   * （报告的占比条就是按这些段拼的）；超过 6 段的长文按字数均摊成 ≤6 组打分控成本。
   */
  app.post("/api/v1/deai/verdict", async (c) => {
    const input = await readContent(c, "检测");
    if (input instanceof Response) return input;
    const { content, language, body } = input;
    const layers = new Set(
      Array.isArray(body.layers) && body.layers.length > 0
        ? body.layers.filter((l): l is string => typeof l === "string")
        : ["surface", "perplexity", "judge"],
    );

    // 同一用户 + 文本 + 检测配置复用结果，重复检测不再重复调用模型。
    const { DETECTION_SEGMENTATION_VERSION: segmentationVersion } = await import("@skoob/core");
    const scorer = layers.has("perplexity") ? await loadScorerConfig(options.projectRoot) : null;
    const judgeModel = layers.has("judge") ? (await resolveJudgeChat(options.projectRoot).catch(() => null))?.model ?? null : null;
    const cacheKey = `${(await identityOf(c)).userId ?? "system"}:${verdictCacheKey({
      content, language, layers: [...layers], judgeModel,
      scorerFingerprint: scorer ? createHash("sha256").update(JSON.stringify([scorer.config.baseUrl, scorer.config.model, scorer.calibration])).digest("hex") : null,
      hasStyleKey: layers.has("judge") ? Boolean(await readDeaiStyleApiKey().catch(() => undefined)) : false,
      segmentationVersion,
    })}`;
    const hit = await readVerdictCache(cacheKey).catch(() => null);
    if (hit) {
      await recordDetection(c, body, content, language, hit);
      return c.json({ ...hit, cached: true });
    }

    const detection = detectDeAi(content, { language });
    const signals: AigcSignal[] = [];

    // 表层 = max(100 - 人味分, 文学腔指纹概率)。指纹是抓「写得好的 AI 正文」的那一路：
    // 强指纹 ≥2 项越界时人类误伤只有 2.3%，所以它能把表层信号推过 SURFACE_FLOOR 参与融合。
    const fpNote = detection.fingerprint.measurable && detection.fingerprint.strongOutOfBand > 0
      ? `文学腔强指纹 ${detection.fingerprint.strongOutOfBand} 项越界（${detection.fingerprint.metrics.filter((m) => m.excess > 0 && STRONG_FINGERPRINTS.has(m.id)).map((m) => `${m.label} ${m.value}`).join("、")}）。`
      : null;
    signals.push(layers.has("surface")
      ? makeSignal("surface", detection.surfaceAiProbability, "ok",
        detection.stylometry.measurable ? fpNote : "文本太短，文体指标不可测，只剩规则命中。")
      : makeSignal("surface", null, "skipped", "本次请求未启用。"));

    /*
     * 分段只有一份：困惑度与审校师往同一组 SegmentResult 里各填各的字段，
     * 跑完统一落对外结论（verdictProbability / verdictBand）。这样「未知」只可能
     * 出现在两路都没给出分数的段，正常会员检测（审校师在场）每段必有档位。
     */
    const { splitDetectionText, bandOf, DETECTION_SEGMENTATION_VERSION } = await import("@skoob/core");
    const allSegments = splitDetectionText(content).map(blankSegment);
    const emptyCoverage: DocumentCoverage = {
      status: "unverified", totalChars: Array.from(content).length, analyzedChars: 0, ratio: 0,
      inputTokens: 0, scoredTokens: 0, expectedScoredTokens: 0,
      segmentationVersion: DETECTION_SEGMENTATION_VERSION, calibrationSha256: null,
    };

    const [ppl, judge, styleCheck] = await Promise.all([
      layers.has("perplexity")
        ? perplexitySignal(content, options.projectRoot, allSegments)
        : Promise.resolve({
          signal: makeSignal("perplexity", null, "skipped", "本次请求未启用。"),
          verdict: null, segments: allSegments, coverage: emptyCoverage,
        }),
      layers.has("judge")
        ? judgeSegmentedSignal(content, language, options.projectRoot, allSegments)
        : Promise.resolve({
          signal: makeSignal("judge", null, "skipped", "本次请求未启用。"), verdict: null,
        }),
      // Whole-chapter writing checks are part of the existing review action.
      // 密钥是平台配置（deai_scorer 单例，管理端「天工检测」页维护），不是本机环境变量：
      // 多实例要读到同一份，运营改完立即生效，且密封存库不落明文。
      layers.has("judge")
        ? readDeaiStyleApiKey().catch(() => undefined)
          .then(apiKey => diagnoseJevStyle(content, { apiKey, signal: c.req.raw.signal }))
        : Promise.resolve(null),
    ]);
    if (!layers.has("perplexity")) {
      for (const segment of allSegments) segment.note ??= "本次请求未启用。";
    }
    // 每段对外结论：困惑度概率在先用困惑度，否则用审校师；两路都没有才真的是没有。
    for (const segment of allSegments) {
      segment.verdictProbability = segment.aiProbability ?? segment.judgeProbability;
      segment.verdictBand = segment.band
        ?? (segment.judgeProbability !== null ? bandOf(segment.judgeProbability).band : null);
      segment.bandSource = segment.band ? "perplexity" : segment.judgeProbability !== null ? "judge" : null;
    }
    signals.push(ppl.signal, judge.signal);

    const fusedVerdict = fuseAigc(signals);
    const verdict = styleCheck?.status === "failed"
      ? { ...fusedVerdict, warnings: [...fusedVerdict.warnings, "部分文风检查暂未完成，以下为已完成的检测结果。"] }
      : fusedVerdict;
    /*
     * 整章文风结论单独出一节（payload.styleCheck），不并进 detection。
     *
     * detection.issues 是**逐句命中**的列表：每条带 matchedText 和 position，
     * 前端按 span 高亮、报告按句子列出。文风检查给的是「这一章有没有这个毛病」，
     * 没有句子级证据；并进去会有两个后果：前端把整章刷成高亮，
     * 以及一条「可能存在」的判断拿到和确凿规则命中同等的权重——
     * 它会把 totalIssues/mediumSeverity 推高、把 passed 打成 false，
     * 于是新旧留档报告的数字不再可比。刻度不一样的东西不放进同一个计数器。
     */
    const payload = {
      verdict,
      detection,
      perplexity: ppl.verdict
        ? {
          aiProbability: ppl.verdict.aiProbability,
          features: ppl.verdict.features,
          calibrationModelId: ppl.verdict.calibrationModelId,
          warnings: perplexityWarnings(ppl.verdict),
        }
        : null,
      judge: judge.verdict,
      styleCheck,
      coverage: ppl.coverage,
      segments: allSegments,
      reportVersion: "full-text-v3",
      contentSha256: createHash("sha256").update(content).digest("hex"),
      quality: "experimental",
      ratios: segmentRatios(allSegments, Array.from(content).length),
    };

    // 只缓存完整结果：请求的每一层都正常出分、文风检查未失败。一次偶发故障（审校超时等）
    // 不能被固定成 7 天的结论。
    const requested = signals.filter((signal) => layers.has(signal.id));
    if (requested.every((signal) => signal.status === "ok") && styleCheck?.status !== "failed") {
      await writeVerdictCache(cacheKey, payload).catch((error: unknown) => {
        console.warn("[deai] 检测缓存写入失败（检测照常返回）:", error instanceof Error ? error.message : error);
      });
    }
    await recordDetection(c, body, content, language, payload);
    return c.json(payload);
  });

  /* ── 检测记录：账号维度的回看/详情/删除（迁移 051） ── */

  app.get("/api/v1/deai/records", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先授权登录后再使用。" }, 401);
    const limit = Number(c.req.query("limit") ?? "200");
    const offset = Number(c.req.query("offset") ?? "0");
    const records = await listDeaiRecords(
      userId,
      Number.isFinite(limit) ? limit : 200,
      Number.isFinite(offset) ? offset : 0,
    );
    return c.json({ records });
  });

  app.get("/api/v1/deai/records/:id", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先授权登录后再使用。" }, 401);
    const record = await getDeaiRecord(userId, c.req.param("id"));
    if (!record) return c.json({ error: "NOT_FOUND", message: "记录不存在。" }, 404);
    return c.json({ record });
  });

  app.delete("/api/v1/deai/records/:id", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先授权登录后再使用。" }, 401);
    const deleted = await deleteDeaiRecord(userId, c.req.param("id"));
    if (!deleted) return c.json({ error: "NOT_FOUND", message: "记录不存在。" }, 404);
    return c.json({ ok: true });
  });

  return app;
}

/* ══════════════════════════════════════════════════════════════════
   困惑度层
   ══════════════════════════════════════════════════════════════════ */

interface ScorerBundle {
  config: import("@skoob/core").ScorerConfig;
  calibration: import("@skoob/core").PerplexityCalibration | null;
}

type CoveredVerdict = PerplexityVerdict & { coverage: import("@skoob/core").ScoringCoverage | null };
interface SegmentResult {
  index: number; start: number; end: number; text: string;
  status: "complete" | "unverified" | "failed" | "skipped";
  coverage: import("@skoob/core").ScoringCoverage | null;
  features: import("@skoob/core").PerplexityFeatures | null;
  aiProbability: number | null;
  band: "human" | "suspect" | "ai" | null;
  note: string | null;
  /** 审校师（按段/组）给出的 AI 概率；未跑、失败为 null。 */
  judgeProbability: number | null;
  /** 对外分段结论：困惑度概率优先，否则审校师；两路都没给才是 null。 */
  verdictProbability: number | null;
  verdictBand: "human" | "suspect" | "ai" | null;
  /** verdictProbability 来自哪一路（报告里标「困惑度/审校师」）。 */
  bandSource: "perplexity" | "judge" | null;
}

/** 一条只有切分信息、所有结论字段为空的段（/verdict 先建好，两路信号各自往里填）。 */
function blankSegment(segment: { index: number; start: number; end: number; text: string }): SegmentResult {
  return {
    ...segment, status: "skipped", coverage: null, features: null, aiProbability: null, band: null,
    note: null, judgeProbability: null, verdictProbability: null, verdictBand: null, bandSource: null,
  };
}
interface DocumentCoverage {
  status: "complete" | "partial" | "unverified";
  totalChars: number; analyzedChars: number; ratio: number;
  inputTokens: number; scoredTokens: number; expectedScoredTokens: number;
  segmentationVersion: string;
  calibrationSha256: string | null;
}

async function runPerplexity(content: string, scorer: ScorerBundle): Promise<CoveredVerdict> {
  const { scoreText, computePerplexityFeatures, scorePerplexity, DETECTION_SEGMENTATION_VERSION } = await import("@skoob/core");
  const result = await scoreText(content, scorer.config);
  const features = computePerplexityFeatures(result.tokens);
  const binding = result.coverage ? { modelRevision: result.coverage.modelRevision,
    featureVersion: result.coverage.featureVersion, contextWindow: result.coverage.contextWindow,
    stride: result.coverage.stride, segmentationVersion: DETECTION_SEGMENTATION_VERSION } : null;
  return { ...scorePerplexity(features, scorer.calibration, scorer.config.model, binding), coverage: result.coverage };
}

function perplexityWarnings(verdict: PerplexityVerdict): string[] {
  return [verdict.calibrationWarning, verdict.lowConfidence ? "当前统计或独立评估依据不足，不能作为生成来源证明。" : null]
    .filter((w): w is string => Boolean(w));
}

function segmentRatios(segments: ReadonlyArray<SegmentResult>, total: number) {
  const counts = { human: 0, suspect: 0, ai: 0, unknown: total };
  for (const segment of segments) {
    // 对外占比只认每段最终结论（verdictBand）；困惑度单跑时它就等于困惑度档位。
    if (segment.verdictBand) {
      counts[segment.verdictBand] += segment.end - segment.start;
      counts.unknown -= segment.end - segment.start;
    }
  }
  return Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, total > 0 ? value / total : 0]));
}

async function perplexitySignal(content: string, projectRoot: string, segments?: ReadonlyArray<SegmentResult>): Promise<{
  signal: AigcSignal; verdict: CoveredVerdict | null; segments: SegmentResult[]; coverage: DocumentCoverage;
}> {
  const { splitDetectionText, DETECTION_SEGMENTATION_VERSION, bandOf } = await import("@skoob/core");
  const scorer = await loadScorerConfig(projectRoot);
  const owned = segments
    ? [...segments]
    : splitDetectionText(content).map(blankSegment);
  const coverage: DocumentCoverage = { status: "unverified", totalChars: Array.from(content).length,
    analyzedChars: 0, ratio: 0, inputTokens: 0, scoredTokens: 0, expectedScoredTokens: 0,
    segmentationVersion: DETECTION_SEGMENTATION_VERSION,
    calibrationSha256: scorer?.calibration ? createHash("sha256").update(JSON.stringify(scorer.calibration)).digest("hex") : null };
  const verdicts: CoveredVerdict[] = [];
  // Model concurrency stays bounded: one request per segment, never Promise.all over a chapter.
  for (const result of owned) {
    result.status = scorer ? "failed" : "skipped";
    result.note = scorer ? null : "未配置打分模型。";
    if (scorer) {
      try {
        const verdict = await runPerplexity(result.text, scorer);
        verdicts.push(verdict);
        result.coverage = verdict.coverage;
        result.features = verdict.features;
        result.status = verdict.coverage ? "complete" : "unverified";
        result.aiProbability = verdict.aiProbability;
        result.band = verdict.aiProbability === null ? null : bandOf(verdict.aiProbability).band;
        result.note = verdict.coverage ? perplexityWarnings(verdict).join(" ") || null : "打分服务未返回全文覆盖证据，无法验证是否截断。";
        if (verdict.coverage) {
          coverage.analyzedChars += result.end - result.start;
          coverage.inputTokens += verdict.coverage.inputTokens;
          coverage.scoredTokens += verdict.coverage.scoredTokens;
          coverage.expectedScoredTokens += verdict.coverage.expectedScoredTokens;
        }
      } catch (error) { result.note = `打分模型不可用：${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`; }
    }
    // 单独跑困惑度端点时没有审校师来兜底，对外结论就是困惑度自己的（有才算）。
    if (!segments) {
      result.verdictProbability = result.aiProbability;
      result.verdictBand = result.band;
      result.bandSource = result.band ? "perplexity" : null;
    }
  }
  coverage.ratio = coverage.totalChars > 0 ? coverage.analyzedChars / coverage.totalChars : 0;
  coverage.status = coverage.ratio === 1 ? "complete" : coverage.analyzedChars > 0 ? "partial" : "unverified";
  const failed = owned.filter(s => s.status === "failed");
  const qualified = owned.length > 0 && owned.every(s => s.status === "complete" && s.aiProbability !== null);
  const value = qualified ? owned.reduce((sum, s) => sum + s.aiProbability! * (s.end - s.start), 0) / coverage.totalChars : null;
  const status = !scorer ? "skipped" : failed.length ? "failed" : value === null ? "uncalibrated" : "ok";
  const note = !scorer ? "平台尚未配置困惑度打分服务，本次未执行困惑度检测。请管理员在「天工检测」连接支持原文逐 token 打分的服务。"
    : failed.length ? `${failed.length}/${owned.length} 段失败；${failed[0]?.note}`
    : coverage.ratio !== 1 ? "全文覆盖未验证，不输出概率。" : value === null ? verdicts[0]?.calibrationWarning ?? "缺少独立标定，完整特征已提取，分类未知。" : "按全文字符加权的分段风险，仅供复核。";
  // Legacy feature block only describes one segment; avoid presenting its token count as the document count.
  return { signal: makeSignal("perplexity", value, status, note), verdict: owned.length === 1 ? verdicts[0] ?? null : null, segments: owned, coverage };
}

/* ══════════════════════════════════════════════════════════════════
   AI 特征审校师
   ══════════════════════════════════════════════════════════════════ */

/**
 * 审校师用哪台模型：
 *
 *   1. `modelOverrides["deai-scorer"]`（设置页「天工AI检测」路由）——字符串就是模型 id，
 *      走项目默认端点；对象则可带自己的 baseUrl / apiKeyEnv；
 *   2. 没配路由 → 项目默认 LLM；
 *   3. 都没有 → null，审校师这一路 skipped。
 *
 * 与 pipeline/runner.ts 的 resolveOverride 同语义，这里不建缓存（检测是低频调用）。
 */
async function resolveJudgeChat(
  projectRoot: string,
): Promise<{ chat: (prompt: string) => Promise<string>; model: string; viaRoute: boolean } | null> {
  const { loadProjectConfig, createLLMClient, chatCompletion, resolveOverrideConfig, effectiveModelConfig, resolveUserModels, withLlmCallScope } = await import("@skoob/core");
  const cfg = await loadProjectConfig(projectRoot, { consumer: "studio", requireApiKey: false }).catch(() => null);
  if (!cfg?.llm?.baseUrl) return null;
  // Settings persist per-user routes in the database, not in skoob.json.
  // Put user endpoints first so a dedicated judge also uses its own key and API format.
  const userConfig = await effectiveModelConfig();
  const selection = await resolveUserModels();
  const service = selection?.serviceKey;
  const serviceApiKeys = await currentUserServiceKeys();
  if (!service || !serviceApiKeys[service]) return null;
  const base = { ...cfg.llm, service, model: selection.defaultModel ?? cfg.llm.model,
    apiKey: serviceApiKeys[service], services: [...userConfig.services, ...(cfg.llm.services ?? [])] };
  const override = (userConfig.overrides["deai-scorer"] ?? cfg.modelOverrides?.["deai-scorer"]) as string | AgentLLMOverride | undefined;
  // 模型路由与密钥均来自当前用户；不借用平台属主或部署密钥。
  const resolved = resolveOverrideConfig(base, override, { serviceApiKeys });
  const model = resolved.model;
  const judgeConfig = resolved.config ?? base;
  const judgeService = resolved.service ?? service;
  if (!serviceApiKeys[judgeService] || (resolved.service && !resolved.config)) return null;
  judgeConfig.apiKey = serviceApiKeys[judgeService];
  // Relay endpoints do not expose the provider identity. DeepSeek V4/4.1 defaults
  // to thinking, which can consume the JSON budget before returning any verdict.
  const client = createLLMClient({ ...judgeConfig,
    ...(/^deepseek-(?:flash|v4(?:[.-]1)?-flash|v4-pro)$/u.test(model)
      ? { extra: { ...judgeConfig.extra, thinking: { type: "disabled" } } } : {}),
  } as never);
  return {
    model,
    viaRoute: Boolean(override),
    chat: async (prompt) => {
      // 判读使用低温，证据结构由提示词约定。
      const r = await withLlmCallScope({ node: "tiangong.judge" }, () => chatCompletion(client, model, [{ role: "user", content: prompt }], {
        temperature: 0.1,
        responseFormat: { type: "json_object" },
      }));
      return r.content;
    },
  };
}

/** 审校师一次最多打多少组：控成本也控时长；组按段边界切，字数尽量均摊。 */
const JUDGE_MAX_GROUPS = 6;

/** 把段均摊进 ≤maxGroups 个组（保持顺序，边界落在段边界上；按段数均摊，1 段即 1 组）。 */
export function partitionSegmentsForJudge<T>(segments: ReadonlyArray<T>, maxGroups: number): T[][] {
  const groupCount = Math.min(maxGroups, segments.length);
  if (groupCount <= 0) return [];
  const base = Math.floor(segments.length / groupCount);
  const remainder = segments.length % groupCount;
  const groups: T[][] = [];
  let offset = 0;
  for (let group = 0; group < groupCount; group += 1) {
    const size = base + (group < remainder ? 1 : 0);
    groups.push(segments.slice(offset, offset + size));
    offset += size;
  }
  return groups;
}

async function judgeSegmentedSignal(
  content: string,
  language: Language | undefined,
  projectRoot: string,
  segments: ReadonlyArray<SegmentResult>,
): Promise<{ signal: AigcSignal; verdict: JudgeVerdict | null }> {
  const resolved = await resolveJudgeChat(projectRoot);
  if (!resolved) {
    return {
      signal: makeSignal("judge", null, "skipped",
        "未配置 LLM。到「设置 → 模型路由 → 天工AI检测」指定一台 chat 模型作审校师。"),
      verdict: null,
    };
  }
  const { judgeAiFeatures } = await import("@skoob/core");
  const groups = partitionSegmentsForJudge(segments, JUDGE_MAX_GROUPS);
  const totalChars = groups.reduce((sum, g) => sum + g.reduce((a, s) => a + s.end - s.start, 0), 0);
  const judged: Array<{ chars: number; verdict: JudgeVerdict }> = [];
  let firstError: string | null = null;
  // 段间顺序请求，不并发轰炸审校师模型（与困惑度层同一纪律）。
  for (const group of groups) {
    const text = group.map((s) => s.text).join("");
    const chars = group.reduce((a, s) => a + s.end - s.start, 0);
    let parsed: JudgeVerdict | null = null;
    let lastError: unknown = null;
    // 模型偶尔没按 JSON 回：重试一次，别让一组抖动连累整篇没有分段结论。
    for (let attempt = 0; attempt < 2 && parsed === null; attempt += 1) {
      try {
        parsed = await judgeAiFeatures(text, resolved.chat, { language, model: resolved.model });
      } catch (error) { lastError = error; }
    }
    if (parsed === null) {
      firstError ??= (lastError instanceof Error ? lastError.message : String(lastError)).slice(0, 160);
      for (const segment of group) {
        segment.note = [segment.note, "审校师本组未返回结论。"].filter(Boolean).join(" ");
      }
      continue;
    }
    for (const segment of group) segment.judgeProbability = parsed.aiProbability;
    judged.push({ chars, verdict: parsed });
  }
  if (judged.length === 0) {
    return {
      signal: makeSignal("judge", null, "failed",
        `审校师（${resolved.model}）本次未给出结论：${firstError ?? "未知原因"}`),
      verdict: null,
    };
  }
  const judgedChars = judged.reduce((sum, g) => sum + g.chars, 0);
  const value = judged.reduce((sum, g) => sum + g.verdict.aiProbability * g.chars, 0) / judgedChars;
  const confidenceRank = { low: 0, medium: 1, high: 2 } as const;
  const confidence = judged.reduce(
    (worst, g) => confidenceRank[g.verdict.confidence] < confidenceRank[worst] ? g.verdict.confidence : worst,
    "high" as JudgeVerdict["confidence"],
  );
  const densityJudged = judged.filter((g) => g.verdict.patternDensityPerK !== null);
  const densityChars = densityJudged.reduce((sum, g) => sum + g.chars, 0);
  const merged: JudgeVerdict = {
    aiProbability: Math.round(value * 1000) / 1000,
    confidence,
    summary: judged.map((g) => g.verdict.summary).filter(Boolean).join("／").slice(0, 400),
    evidence: judged.flatMap((g) => g.verdict.evidence).slice(0, 24),
    patternDensityPerK: densityChars > 0
      ? Math.round(densityJudged.reduce((sum, g) => sum + g.verdict.patternDensityPerK! * g.chars, 0)
        / densityChars * 100) / 100
      : null,
    sampledChars: judged.reduce((sum, g) => sum + g.verdict.sampledChars, 0),
    model: resolved.model,
  };
  const notes = [
    resolved.viaRoute ? null : "未单独配置审校师路由，用的是写书默认模型；写书与审校同一台模型时判读会偏宽。",
    judged.length < groups.length ? `${groups.length - judged.length}/${groups.length} 组未取得审校师分数，这些段没有分段结论。` : null,
    merged.confidence === "low" ? "审校师自评置信度低。" : null,
    // 首尾空白会让 sampledChars 比 totalChars 少一两个字，那不算采样；明显少了才提示。
    merged.sampledChars < totalChars * 0.95 ? `长文按组送审，实际送审 ${merged.sampledChars} 字（首/中/尾采样）。` : null,
  ].filter(Boolean).join(" ");
  return { signal: makeSignal("judge", value, "ok", notes || null), verdict: merged };
}

/* ══════════════════════════════════════════════════════════════════
   打分模型配置
   ══════════════════════════════════════════════════════════════════ */

/**
 * 打分模型配置（deai_scorer 单例表，见迁移 035）。
 *
 * 标定曲线跟配置存在同一行。它由 `pnpm --filter @skoob/core calibrate:ppl`
 * 产出，跑完用 `npm run deai:calibration -- <file>` 灌进去。
 * 缺标定不影响特征输出，只是不给 AI 概率——宁可不给数，也不给一个瞎编的。
 *
 * projectRoot 保留在签名里：调用方还在传，这一层不再用它。
 */
async function loadScorerConfig(_projectRoot: string): Promise<ScorerBundle | null> {
  const row = await readDeaiScorer().catch(() => null);
  if (!row) return null;
  return {
    config: {
      baseUrl: row.baseUrl,
      model: row.model,
      ...(row.apiKey ? { apiKey: row.apiKey } : {}),
      ...(typeof row.topLogprobs === "number" ? { topLogprobs: row.topLogprobs } : {}),
    },
    calibration: (row.calibration ?? null) as import("@skoob/core").PerplexityCalibration | null,
  };
}

/**
 * 检测成功即入库一条（迁移 051）——同一段文本测三次就是三条（命中缓存也照常留档）。
 * 记录是增量能力：库挂了检测照常返回，只是这条没留档，与「DB 不可用不阻塞主链路」一致。
 *
 * 朱雀记录（迁移 107）：主数值 = ratio_confidence（AI+疑似占比），档位沿用同一组
 * 三档刻度（<0.5 人工 / <0.99 疑似 / ≥0.99 AI），result 里带 engine 标记。
 */
async function recordDetection(
  c: Context,
  body: Record<string, unknown>,
  content: string,
  language: Language | undefined,
  payload: Record<string, unknown> | { readonly verdict: { readonly aigcValue: number; readonly band: string } },
  engine: DeAiRecordEngine = "tian",
): Promise<void> {
  const identity = await identityOf(c);
  if (!identity.loggedIn || !identity.userId) return;
  const verdict = (payload as { verdict?: { aigcValue?: number; band?: string } }).verdict;
  const aigcValue = engine === "zhuque"
    ? (payload as { ratioConfidence?: number }).ratioConfidence ?? null
    : verdict?.aigcValue as never;
  const band = engine === "zhuque"
    ? (aigcValue !== null ? bandOf(aigcValue).band : null)
    : verdict?.band as never;
  try {
    await saveDeaiRecord({
      userId: identity.userId,
      source: readSource(body),
      sourceLabel: readSourceLabel(body),
      content,
      language: language ?? null,
      aigcValue,
      band,
      engine,
      result: payload as unknown as Record<string, unknown>,
    });
  } catch (error) {
    console.warn("[deai] 检测记录入库失败（检测照常返回）:", error instanceof Error ? error.message : error);
  }
}
