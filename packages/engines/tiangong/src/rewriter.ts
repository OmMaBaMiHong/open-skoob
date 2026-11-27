/**
 * 去 AI 味改写器 — 自动改写 AI 生成痕迹
 */

import type { DeAiDetectionResult, DeAiIssue, VocabularyIssue } from "./detector.js";

export interface RewriteOptions {
  readonly language?: "zh" | "en";
  readonly preserveMeaning?: boolean;
  readonly aggressive?: boolean;
}

export interface RewriteResult {
  readonly original: string;
  readonly rewritten: string;
  readonly changes: ReadonlyArray<RewriteChange>;
  readonly newScore: number;
  readonly improvement: number;
}

export interface RewriteChange {
  readonly type: "rule" | "vocabulary" | "structure";
  readonly original: string;
  readonly replacement: string;
  readonly reason: string;
  readonly position: { start: number; end: number };
}

export async function rewriteDeAi(
  content: string,
  detectionResult: DeAiDetectionResult,
  llmCall: (prompt: string) => Promise<string>,
  options: RewriteOptions = {},
): Promise<RewriteResult> {
  const language = options.language ?? detectLanguage(content);
  const aggressive = options.aggressive ?? false;

  let rewritten = content;
  const changes: RewriteChange[] = [];

  // 1. Vocabulary replacements (deterministic)
  const vocabResult = applyVocabularyReplacements(rewritten, detectionResult.vocabularyIssues, aggressive);
  rewritten = vocabResult.text;
  changes.push(...vocabResult.changes);

  // 2. Rule fixes (requires LLM)
  if (detectionResult.issues.length > 0) {
    const ruleResult = await fixRuleIssues(rewritten, detectionResult.issues, llmCall, language);
    rewritten = ruleResult.text;
    changes.push(...ruleResult.changes);
  }

  // 3. Re-detect
  const { detectDeAi } = await import("./detector.js");
  const newResult = detectDeAi(rewritten);
  const improvement = newResult.score - detectionResult.score;

  return {
    original: content,
    rewritten,
    changes,
    newScore: newResult.score,
    improvement,
  };
}

function applyVocabularyReplacements(
  text: string,
  vocabIssues: ReadonlyArray<VocabularyIssue>,
  aggressive: boolean,
): { text: string; changes: RewriteChange[] } {
  const changes: RewriteChange[] = [];
  let result = text;

  const sorted = [...vocabIssues].sort((a, b) => a.tier - b.tier);

  for (const issue of sorted) {
    if (issue.tier === 1 || aggressive) {
      const regex = new RegExp(issue.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), "gi");
      const matches = result.matchAll(regex);
      for (const match of [...matches].reverse()) {
        if (match.index !== undefined) {
          changes.push({
            type: "vocabulary",
            original: match[0],
            replacement: issue.to,
            reason: issue.reason,
            position: { start: match.index, end: match.index + match[0].length },
          });
        }
      }
      result = result.replace(regex, issue.to);
    }
  }

  return { text: result, changes };
}

async function fixRuleIssues(
  text: string,
  issues: ReadonlyArray<DeAiIssue>,
  llmCall: (prompt: string) => Promise<string>,
  language: "zh" | "en",
): Promise<{ text: string; changes: RewriteChange[] }> {
  const changes: RewriteChange[] = [];
  let result = text;

  const groupedIssues = groupIssuesByCategory(issues);

  for (const [category, categoryIssues] of Object.entries(groupedIssues)) {
    const prompt = buildRewritePrompt(result, categoryIssues, language);
    const rewritten = await llmCall(prompt);

    if (rewritten !== result) {
      changes.push({
        type: "rule",
        original: result,
        replacement: rewritten,
        reason: `修复 ${category} 类问题`,
        position: { start: 0, end: result.length },
      });
      result = rewritten;
    }
  }

  return { text: result, changes };
}

function groupIssuesByCategory(
  issues: ReadonlyArray<DeAiIssue>,
): Record<string, DeAiIssue[]> {
  const grouped: Record<string, DeAiIssue[]> = {};
  for (const issue of issues) {
    if (!grouped[issue.category]) {
      grouped[issue.category] = [];
    }
    grouped[issue.category]!.push(issue);
  }
  return grouped;
}

function buildRewritePrompt(
  text: string,
  issues: ReadonlyArray<DeAiIssue>,
  language: "zh" | "en",
): string {
  if (language === "zh") {
    return `请改写以下文本，去除 AI 生成痕迹。

需要修复的问题：
${issues.map((i, idx) => `${idx + 1}. [${i.severity}] ${i.description}\n   位置："${i.matchedText}"\n   建议：${i.suggestion}`).join("\n")}

原文：
${text}

要求：
1. 保持原意不变
2. 修复上述所有问题
3. 使用更自然的表达
4. 增加句式变化
5. 删除公式化表达

改写后：`;
  }

  return `Rewrite the following text to remove AI-generated patterns.

Issues to fix:
${issues.map((i, idx) => `${idx + 1}. [${i.severity}] ${i.description}\n   Found: "${i.matchedText}"\n   Suggestion: ${i.suggestion}`).join("\n")}

Original:
${text}

Requirements:
1. Preserve the original meaning
2. Fix all issues listed above
3. Use more natural expressions
4. Add sentence variety
5. Remove formulaic expressions

Rewritten:`;
}

function detectLanguage(content: string): "zh" | "en" {
  const chineseChars = (content.match(/[\u4e00-\u9fa5]/g) ?? []).length;
  const totalChars = content.length;
  return chineseChars / Math.max(totalChars, 1) > 0.1 ? "zh" : "en";
}

export async function rewriteDeAiBatch(
  content: string,
  llmCall: (prompt: string) => Promise<string>,
  options: RewriteOptions = {},
): Promise<RewriteResult> {
  const { detectDeAi } = await import("./detector.js");
  const detectionResult = detectDeAi(content);

  if (detectionResult.passed) {
    return {
      original: content,
      rewritten: content,
      changes: [],
      newScore: detectionResult.score,
      improvement: 0,
    };
  }

  const paragraphs = content.split(/\n\s*\n/);
  if (paragraphs.length <= 1) {
    return rewriteDeAi(content, detectionResult, llmCall, options);
  }

  const results: RewriteResult[] = [];
  for (const paragraph of paragraphs) {
    if (paragraph.trim().length === 0) continue;
    const paraResult = detectDeAi(paragraph);
    if (!paraResult.passed) {
      const rewritten = await rewriteDeAi(paragraph, paraResult, llmCall, options);
      results.push(rewritten);
    }
  }

  const allChanges: RewriteChange[] = [];
  let rewrittenText = content;
  let totalImprovement = 0;

  for (const result of results) {
    allChanges.push(...result.changes);
    totalImprovement += result.improvement;
    if (result.rewritten !== result.original) {
      rewrittenText = rewrittenText.replace(result.original, result.rewritten);
    }
  }

  const finalResult = detectDeAi(rewrittenText);

  return {
    original: content,
    rewritten: rewrittenText,
    changes: allChanges,
    newScore: finalResult.score,
    improvement: totalImprovement,
  };
}
