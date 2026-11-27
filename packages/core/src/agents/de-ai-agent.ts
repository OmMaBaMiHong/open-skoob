/**
 * 去 AI 味智能体 — 专家团中的去 AI 味专家
 *
 * 能力：
 * 1. 检测文本中的 AI 生成痕迹
 * 2. 评分（0-100）
 * 3. 自动改写
 * 4. 风格一致性检查
 */

import { BaseAgent, type AgentContext } from "./base.js";
import { detectDeAi, quickDetect, type DeAiDetectionResult } from "@skoob/tiangong";
import { rewriteDeAi, type RewriteResult } from "@skoob/tiangong";
import { analyzeStyle } from "./style-analyzer.js";
import type { StyleProfile } from "../models/style-profile.js";

// ============================================================================
// 类型定义
// ============================================================================

export interface DeAiDetectInput {
  readonly content: string;
  readonly language?: "zh" | "en" | "auto";
  readonly includeVocabulary?: boolean;
}

export interface DeAiDetectOutput {
  readonly result: DeAiDetectionResult;
  readonly report: DeAiReport;
}

export interface DeAiReport {
  readonly score: number;
  readonly passed: boolean;
  readonly summary: string;
  readonly topIssues: ReadonlyArray<{
    readonly category: string;
    readonly name: string;
    readonly count: number;
    readonly severity: string;
  }>;
  readonly recommendations: ReadonlyArray<string>;
}

export interface DeAiRewriteInput {
  readonly content: string;
  readonly language?: "zh" | "en";
  readonly aggressive?: boolean;
}

export interface DeAiRewriteOutput {
  readonly result: RewriteResult;
  readonly report: DeAiReport;
}

export interface StyleConsistencyInput {
  readonly content: string;
  readonly referenceText: string;
  readonly language?: "zh" | "en";
}

export interface StyleConsistencyOutput {
  readonly matchScore: number;
  readonly details: Record<string, number>;
  readonly suggestions: ReadonlyArray<string>;
}

// ============================================================================
// 去 AI 味智能体
// ============================================================================

export class DeAiAgent extends BaseAgent {
  get name(): string {
    return "de-ai";
  }

  /**
   * 检测文本中的 AI 生成痕迹
   */
  detect(input: DeAiDetectInput): DeAiDetectOutput {
    const result = detectDeAi(input.content, {
      language: input.language,
      includeVocabulary: input.includeVocabulary,
    });

    const report = this.buildReport(result);

    return { result, report };
  }

  /**
   * 快速检测 — 只返回是否通过
   */
  quickDetect(content: string, threshold: number = 70): boolean {
    return quickDetect(content, threshold);
  }

  /**
   * 自动改写 AI 味文本
   */
  async rewrite(input: DeAiRewriteInput): Promise<DeAiRewriteOutput> {
    const detectionResult = detectDeAi(input.content, {
      language: input.language,
    });

    const result = await rewriteDeAi(
      input.content,
      detectionResult,
      async (prompt: string) => {
        const response = await this.chat([
          { role: "user", content: prompt },
        ], {
          temperature: 0.7,
        });
        return response.content;
      },
      {
        language: input.language,
        aggressive: input.aggressive,
      },
    );

    const report = this.buildReport({
      ...detectionResult,
      score: result.newScore,
      passed: result.newScore >= 70,
    });

    return { result, report };
  }

  /**
   * 风格一致性检查
   */
  checkStyleConsistency(input: StyleConsistencyInput): StyleConsistencyOutput {
    const language = input.language ?? this.detectLanguage(input.content);
    const contentProfile = analyzeStyle(input.content, undefined, language);
    const referenceProfile = analyzeStyle(input.referenceText, undefined, language);

    const details: Record<string, number> = {};
    const suggestions: string[] = [];

    // 句长匹配度
    const sentenceDiff = Math.abs(contentProfile.avgSentenceLength - referenceProfile.avgSentenceLength);
    details.sentenceLength = Math.max(0, 100 - sentenceDiff * 5);
    if (details.sentenceLength < 70) {
      suggestions.push(
        language === "zh"
          ? `句长偏差较大：当前 ${contentProfile.avgSentenceLength} 字，参考 ${referenceProfile.avgSentenceLength} 字`
          : `Sentence length deviation: current ${contentProfile.avgSentenceLength}, reference ${referenceProfile.avgSentenceLength}`,
      );
    }

    // 段落匹配度
    const paraDiff = Math.abs(contentProfile.avgParagraphLength - referenceProfile.avgParagraphLength);
    details.paragraphLength = Math.max(0, 100 - paraDiff * 2);
    if (details.paragraphLength < 70) {
      suggestions.push(
        language === "zh"
          ? `段落长度偏差较大：当前 ${contentProfile.avgParagraphLength} 字，参考 ${referenceProfile.avgParagraphLength} 字`
          : `Paragraph length deviation: current ${contentProfile.avgParagraphLength}, reference ${referenceProfile.avgParagraphLength}`,
      );
    }

    // 词汇多样性匹配度
    const vocabDiff = Math.abs(contentProfile.vocabularyDiversity - referenceProfile.vocabularyDiversity);
    details.vocabulary = Math.max(0, 100 - vocabDiff * 200);
    if (details.vocabulary < 70) {
      suggestions.push(
        language === "zh"
          ? `词汇多样性偏差较大：当前 ${Math.round(contentProfile.vocabularyDiversity * 100)}%，参考 ${Math.round(referenceProfile.vocabularyDiversity * 100)}%`
          : `Vocabulary diversity deviation: current ${Math.round(contentProfile.vocabularyDiversity * 100)}%, reference ${Math.round(referenceProfile.vocabularyDiversity * 100)}%`,
      );
    }

    const matchScore = Math.round(
      (details.sentenceLength + details.paragraphLength + details.vocabulary) / 3,
    );

    return { matchScore, details, suggestions };
  }

  /**
   * 构建检测报告
   */
  private buildReport(result: DeAiDetectionResult): DeAiReport {
    // 按类别汇总问题
    const categoryCounts: Record<string, { count: number; severity: string }> = {};
    for (const issue of result.issues) {
      if (!categoryCounts[issue.category]) {
        categoryCounts[issue.category] = { count: 0, severity: issue.severity };
      }
      categoryCounts[issue.category]!.count++;
    }

    const topIssues = Object.entries(categoryCounts)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 5)
      .map(([category, data]) => ({
        category,
        name: category,
        count: data.count,
        severity: data.severity,
      }));

    // 生成建议
    const recommendations: string[] = [];
    if (result.summary.highSeverity > 0) {
      recommendations.push(`有 ${result.summary.highSeverity} 个高严重性问题需要立即修复`);
    }
    if (result.summary.tier1Violations > 0) {
      recommendations.push(`有 ${result.summary.tier1Violations} 个高频 AI 标记词需要替换`);
    }
    if (result.score < 70) {
      recommendations.push("建议进行全面改写，而非局部修改");
    }
    if (result.score >= 70 && result.score < 85) {
      recommendations.push("文本基本合格，但仍有优化空间");
    }
    if (result.score >= 85) {
      recommendations.push("文本质量良好，AI 痕迹较少");
    }

    const summary = result.passed
      ? `检测通过，分数 ${result.score}/100`
      : `检测未通过，分数 ${result.score}/100，需要改写`;

    return {
      score: result.score,
      passed: result.passed,
      summary,
      topIssues,
      recommendations,
    };
  }

  /**
   * 检测语言
   */
  private detectLanguage(content: string): "zh" | "en" {
    const chineseChars = (content.match(/[\u4e00-\u9fa5]/g) ?? []).length;
    const totalChars = content.length;
    return chineseChars / Math.max(totalChars, 1) > 0.1 ? "zh" : "en";
  }
}

// ============================================================================
// 工厂函数
// ============================================================================

export function createDeAiAgent(ctx: AgentContext): DeAiAgent {
  return new DeAiAgent(ctx);
}
