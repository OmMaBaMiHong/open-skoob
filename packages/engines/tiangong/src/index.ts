/**
 * 去 AI 味引擎 — 通过 AIGC 检测
 *
 * 提供完整的去 AI 味能力：
 * - 56 条检测规则
 * - 112 条词汇替换（3 层级）
 * - 自动评分（0-100）
 * - 自动改写
 */

export { DE_AI_RULES, VOCABULARY_REPLACEMENTS } from "./rules.js";
export type { DeAiRule, VocabularyReplacement, DeAiSeverity, DeAiCategory } from "./rules.js";

export { detectDeAi, quickDetect } from "./detector.js";
export type { DeAiDetectionResult, DeAiIssue, VocabularyIssue, DetectOptions } from "./detector.js";

export { analyzeStylometry, HUMAN_BAND } from "./stylometry.js";
export type { StylometryResult, StyleMetric, StyleDeviation } from "./stylometry.js";

export {
  computePerplexityFeatures, scorePerplexity,
  CALIBRATION_FEATURES, PERPLEXITY_WINDOW, MIN_TOKENS_FOR_VERDICT,
  MIN_CALIBRATION_SAMPLES_PER_CLASS,
} from "./perplexity.js";
export type {
  TokenScore, PerplexityFeatures, PerplexityCalibration, PerplexityVerdict, CalibrationFeature,
} from "./perplexity.js";

export { scoreText, validateScoringCoverage, scoreTokens, probeScorer, parseTokenScores, ScorerUnavailableError } from "./perplexity-scorer.js";
export type { ScorerConfig, ScoringCoverage, TextScores } from "./perplexity-scorer.js";

export { fitCalibration, featureSeparability, rocAuc } from "./calibrate.js";
export type { LabeledSample, FitOptions } from "./calibrate.js";

export {
  analyzeFingerprint, formatFingerprintReport, fingerprintAiProbability, FINGERPRINT_BAND, STRONG_FINGERPRINTS,
} from "./fingerprint.js";
export type { FingerprintResult, FingerprintMetric } from "./fingerprint.js";
export {
  rewriteFingerprint, needsFingerprintRewrite, buildFingerprintRewritePrompt, FINGERPRINT_GATE_THRESHOLD,
} from "./fingerprint-rewrite.js";
export type { FingerprintRewriteResult, FingerprintRewriteOptions } from "./fingerprint-rewrite.js";

export {
  judgeAiFeatures, buildJudgePrompt, parseJudgeResponse, sampleForJudge, JUDGE_MAX_CHARS,
} from "./judge.js";
export type { JudgeVerdict, JudgeEvidence, JudgeOptions } from "./judge.js";

export {
  fuseAigc, bandOf, makeSignal, AIGC_BANDS, SIGNAL_WEIGHTS, SIGNAL_LABELS,
} from "./verdict.js";
export type {
  AigcVerdict, AigcBand, AigcBandSpec, AigcSignal, AigcSignalId, AigcSignalStatus,
} from "./verdict.js";

export { rewriteDeAi, rewriteDeAiBatch } from "./rewriter.js";
export type { RewriteResult, RewriteChange, RewriteOptions } from "./rewriter.js";

export { splitDetectionText, DETECTION_SEGMENTATION_VERSION } from "./segments.js";
export type { DetectionSegment } from "./segments.js";
export { diagnoseJevStyle, JEV_STYLE_MODEL, JEV_STYLE_VERSION, JEV_STYLE_QUESTIONS,
  type JevStyleReport, type JevStyleFinding } from "./jev-style.js";

export {
  classifyZhuqueText, parseZhuqueResponse, probeZhuque, ZhuqueUnavailableError, ZHUQUE_DEFAULT_GATEWAY,
} from "./zhuque.js";
export type {
  ZhuqueConfig, ZhuqueClassifyResponse, ZhuqueSegment, ZhuqueRawLabel,
} from "./zhuque.js";
