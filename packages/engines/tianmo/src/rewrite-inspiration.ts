import { tryParseModelJson } from "@skoob/core";
/**
 * 灵感定向改写(InspirationRewriter)——小说工厂用户自定义方向任务的核心契合保证。
 *
 * 现状问题:任务指定类别(仙侠)+ 书名(红尘魔道),但自动抽选的种子灵感是素材方向
 * (都市/悬疑/玄幻)——不契合。这里在 run 时把种子灵感按任务方向定向改写:
 * 保留素材冲突骨架 → 重定向题材/世界观到目标流派 → 契合书名 → 用户提示词最高优先。
 *
 * 同一套体系:目标流派从流派库(genres)取;改写产物(书名/简介)与天魔双层产出对齐。
 */

import { chatCompletion, type LLMClient } from "@skoob/core";

export interface RewriteInspirationInput {
  /** 原灵感(种子 premise 或用户自填)。 */
  readonly originalPremise: string;
  /** 目标流派(流派库类别,如"仙侠")。 */
  readonly targetGenre: string;
  /** 任务书名(如"红尘魔道");未定则生成契合书名。 */
  readonly targetTitle?: string;
  /** 用户提示词(最高优先)。 */
  readonly userPrompt?: string;
  /** 流派库定义(可选约束,如世界观/节奏)。 */
  readonly genreDefinition?: string;
}

export interface RewriteInspirationOutput {
  /** 定向后的灵感(契合目标类别/书名)。 */
  readonly premise: string;
  /** 契合书名(用户未定则生成)。 */
  readonly title: string;
  /** 简介(200 字内)。 */
  readonly synopsis: string;
}

export interface InspirationRewriterOptions {
  readonly client: LLMClient;
  readonly model: string;
  readonly requestId?: string;
  readonly signal?: AbortSignal;
}

export class InspirationRewriter {
  private readonly client: LLMClient;
  private readonly model: string;
  private readonly requestId?: string;
  private readonly signal?: AbortSignal;

  constructor(options: InspirationRewriterOptions) {
    this.client = options.client;
    this.model = options.model;
    this.requestId = options.requestId;
    this.signal = options.signal;
  }

  async rewrite(request: RewriteInspirationInput): Promise<RewriteInspirationOutput> {
    const userBlock = request.userPrompt?.trim()
      ? `\n\n作者指定方向(最高优先,必须遵循):\n${request.userPrompt.trim()}`
      : "";
    const genreBlock = request.genreDefinition?.trim()
      ? `\n\n目标流派定义(约束):\n${request.genreDefinition.trim()}`
      : "";
    const titleBlock = request.targetTitle?.trim()
      ? `\n\n书名已定:《${request.targetTitle.trim()}》——灵感/世界观/简介必须与书名主题契合(如"红尘魔道"= 红尘凡俗 × 魔道之途)。`
      : "";

    const response = await chatCompletion(
      this.client,
      this.model,
      [
        {
          role: "system",
          content: [
            "你是小说灵感定向改写器。输入是已匿名化的剧情灵感(素材冲突迁移后的种子)和任务方向(流派/书名/作者提示词)。",
            "任务:把灵感定向改写到目标流派方向——保留原灵感的冲突骨架/人物关系/核心事件(素材价值不丢),但重定向题材/世界观/力量体系到目标流派(仙侠:修炼境界/宗门/法宝/因果;都市:都市异能/职场/商战;玄幻:斗气/血脉/异界等)。",
            "书名已定时,世界观与简介必须契合书名主题。作者指定方向(提示词)最高优先,无条件遵循。",
            "只返回严格 JSON:{\"premise\":\"定向后的灵感(剧情摘要)\",\"title\":\"契合书名(未定时生成)\",\"synopsis\":\"简介(200 字内,可直接当小说简介)\"}。",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            originalPremise: request.originalPremise,
            targetGenre: request.targetGenre,
            ...(request.targetTitle ? { targetTitle: request.targetTitle } : {}),
            ...(request.userPrompt ? { userPrompt: request.userPrompt } : {}),
          }) + userBlock + genreBlock + titleBlock,
        },
      ],
      {
        temperature: 0.6,
        requestId: this.requestId,
        signal: this.signal,
      },
    );
    const raw = (response.content ?? "").trim();
    // 统一的模型 JSON 解析（思考块、围栏、前后说明、窄修复）。
    const parsed = tryParseModelJson<Record<string, unknown>>(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`InspirationRewriter produced invalid JSON: ${raw.slice(0, 200)}`);
    }
    const premise = typeof parsed.premise === "string" && parsed.premise.trim() ? parsed.premise.trim() : request.originalPremise;
    const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : (request.targetTitle?.trim() ?? "");
    const synopsis = typeof parsed.synopsis === "string" && parsed.synopsis.trim() ? parsed.synopsis.trim() : "";
    if (!title && !synopsis) {
      throw new Error("InspirationRewriter produced empty title/synopsis.");
    }
    return { premise, title, synopsis };
  }
}
