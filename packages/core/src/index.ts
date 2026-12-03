export * from "./creative-styles/creative-styles.js";
export * from "./creative-styles/builtin-creative-styles.js";
export { canonicalRelationType, governRelationObservations, RELATION_GOVERNANCE_VERSION, type RelationObservation, type GovernedRelation } from "./tianwang/relation-governance.js";
export { computePlotWeights, clampPlotWeight, canAnalyzeEntityProfile, PLOT_WEIGHT_VERSION, ENTITY_PROFILE_MODEL_MIN_WEIGHT, type EntityStats, type WeightedEntity } from "./tianwang/plot-weight.js";
// Models
export {
  KnowledgeGraphNodeSchema,
  KnowledgeGraphEdgeSchema,
  KnowledgeGraphProjectionSchema,
  KnowledgeGraphSimulationProjectionSchema,
  type KnowledgeGraphNode,
  type KnowledgeGraphEdge,
  type KnowledgeGraphProjection,
  type KnowledgeGraphSimulationProjection,
} from "./knowledge-graph/model.js";
export {
  Neo4jKnowledgeGraphStore,
  type Neo4jKnowledgeGraphStoreOptions,
  type KnowledgeGraphNeighbor,
} from "./knowledge-graph/neo4j-store.js";
export { type BookConfig, type Platform, type Genre, type BookStatus, type FanficMode, type ChapterReviewMode, type RevisionGate, type BookStyle, BookConfigSchema, PlatformSchema, GenreSchema, BookStatusSchema, FanficModeSchema, BookStyleSchema, normalizePlatformId, normalizePlatformOrOther, resolveChapterReviewMode, resolveRevisionGate, defaultBookStyle } from "./models/book.js";
export { type ChapterMeta, type ChapterStatus, ChapterMetaSchema, ChapterStatusSchema } from "./models/chapter.js";
export { type ProjectConfig, type LLMConfig, type NotifyChannel, type DetectionConfig, type QualityGates, type FoundationConfig, type WritingConfig, type AgentLLMOverride, type ResearchSearchConfig, type TianmoConfig, type TianmoSourceConfig, type TianmoSourceCandidateConfig, type TianmoScheduleConfig, ProjectConfigSchema, LLMConfigSchema, AgentLLMOverrideSchema, DetectionConfigSchema, QualityGatesSchema, FoundationConfigSchema, WritingConfigSchema, ResearchSearchConfigSchema, TianmoConfigSchema, TianmoSourceConfigSchema, TianmoSourceCandidateSchema, TianmoScheduleConfigSchema } from "./models/project.js";
export { type CurrentState, type ParticleLedger, type PendingHooks, type PendingHook, type LedgerEntry } from "./models/state.js";
export { type GenreProfile, type ParsedGenreProfile, GenreProfileSchema, parseGenreProfile } from "./models/genre-profile.js";
export { type BookRules, type ParsedBookRules, BookRulesSchema, parseBookRules, tryParseBookRulesFrontmatter } from "./models/book-rules.js";
export { type DetectionHistoryEntry, type DetectionStats } from "./models/detection.js";
export { type StyleProfile } from "./models/style-profile.js";
export { type LengthCountingMode, type LengthNormalizeMode, type LengthSpec, type LengthTelemetry, type LengthWarning, LengthCountingModeSchema, LengthNormalizeModeSchema, LengthSpecSchema, LengthTelemetrySchema, LengthWarningSchema } from "./models/length-governance.js";
export {
  type RuntimeStateLanguage,
  type StateManifest,
  type HookStatus,
  type HookRecord,
  type HooksState,
  type ChapterSummaryRow,
  type ChapterSummariesState,
  type CurrentStateFact,
  type CurrentStateState,
  type CurrentStatePatch,
  type HookOps,
  type NewHookCandidate,
  type RuntimeStateDelta,
  RuntimeStateLanguageSchema,
  StateManifestSchema,
  HookStatusSchema,
  HookRecordSchema,
  HooksStateSchema,
  ChapterSummaryRowSchema,
  ChapterSummariesStateSchema,
  CurrentStateFactSchema,
  CurrentStateStateSchema,
  CurrentStatePatchSchema,
  HookOpsSchema,
  NewHookCandidateSchema,
  RuntimeStateDeltaSchema,
} from "./models/runtime-state.js";
export {
  type PlayActionKind,
  type PlayActionIntentInput,
  type PlayActionIntent,
  type PlayEntityType,
  type PlayEntityInput,
  type PlayEntity,
  type PlayVisibility,
  type PlayEdgeInput,
  type PlayEdge,
  type PlayStateSlotKind,
  type PlayStateSlotInput,
  type PlayStateSlot,
  type PlayEvidenceStatus,
  type PlayEvidenceTransitionInput,
  type PlayEvidenceTransition,
  type PlayEventInput,
  type PlayEvent,
  type PlayMutationInput,
  type PlayMutation,
  PlayActionKindSchema,
  PlayActionIntentSchema,
  PlayEntityTypeSchema,
  PlayEntitySchema,
  PlayVisibilitySchema,
  PlayEdgeSchema,
  PlayStateSlotKindSchema,
  PlayStateSlotSchema,
  PlayEvidenceStatusSchema,
  PlayEvidenceTransitionSchema,
  PlayEventSchema,
  PlayMutationSchema,
} from "./models/play.js";
export {
  PlayActionInterpreterAgent,
  PlayWorldMutatorAgent,
  PlaySceneRendererAgent,
  PlaySceneReconcilerAgent,
  type PlayActionInterpreterInput,
  type PlayWorldMutatorInput,
  type PlaySceneRenderInput,
  type PlaySceneReconcileInput,
  type PlaySceneRender,
} from "./play/play-agents.js";
export {
  openPlayGraph, openPlayGraphFor, closePlayGraph, type PlayGraphDB,
} from "./play/play-db-factory.js";
export {
  setPlayGraphPersistence, getPlayGraphPersistence, __resetPlayGraphPersistence,
  type PlayGraphPersistence,
} from "./play/play-graph-persistence.js";
export { PlayFileDB, type PlayGraphSnapshot } from "./play/play-file-db.js";
export {
  applyPlayMutation,
  type PlayReducerDB,
  type ApplyPlayMutationInput,
  type ApplyPlayMutationResult,
} from "./play/play-reducer.js";
export {
  PlayRunner,
  type PlayActionInterpreterLike,
  type PlayWorldMutatorLike,
  type PlaySceneRendererLike,
  type PlayRunnerOptions,
  type PlayStepResult,
} from "./play/play-runner.js";
export { PlayStore, type PlayTranscriptTurn, type PlayWorld, type PlayWorldInput, type PlayRunSummary } from "./play/play-store.js";
export {
  buildPlayEntityImagePrompt,
  buildPlaySceneImagePrompt,
  readPlayImageManifest,
  setPlayImageEntry,
  playImageFileName,
  generatePlayImage,
  readPlayImageSettings,
  writePlayImageSettings,
  DEFAULT_PLAY_IMAGE_SETTINGS,
  type PlayImageEntry,
  type PlayImageManifest,
  type PlayImageSettings,
} from "./play/play-image.js";
export {
  type ChapterMemo,
  type ChapterIntent,
  type ContextSource,
  type ContextPackage,
  type RuleLayerScope,
  type RuleLayer,
  type OverrideEdge,
  type ActiveOverride,
  type RuleStackSections,
  type RuleStack,
  type ChapterTrace,
  ChapterMemoSchema,
  ChapterIntentSchema,
  ContextSourceSchema,
  ContextPackageSchema,
  RuleLayerScopeSchema,
  RuleLayerSchema,
  OverrideEdgeSchema,
  ActiveOverrideSchema,
  RuleStackSectionsSchema,
  RuleStackSchema,
  ChapterTraceSchema,
} from "./models/input-governance.js";
export {
  BUILTIN_CAPABILITY_SKILLS,
  BUILTIN_PROMPTS,
  BUILTIN_PROMPT_PACKS,
  CapabilitySkillManifestSchema,
  PromptPackManifestSchema,
  PromptPackPromptNotFoundError,
  SkillContextNeedSchema,
  SkillContextRetrievalSchema,
  SkillContextTierSchema,
  buildSkillContextPlan,
  contextNeedById,
  contextNeedPurpose,
  createSkillRegistry,
  getBuiltinPrompt,
  listBuiltinPromptPacks,
  listBuiltinPrompts,
  loadConfiguredCapabilitySkills,
  parseSkillManifest,
  loadPromptPackPrompt,
  promptOverridePath,
  type BuiltinPrompt,
  type CapabilitySkillManifest,
  type CreateSkillRegistryOptions,
  type ExternalSkillDiagnostic,
  type LoadedPromptPackPrompt,
  type LoadExternalCapabilitySkillsResult,
  type LoadPromptPackPromptInput,
  type PromptPackManifest,
  type PromptSource,
  type SkillContextPlan,
  type SkillContextPlanInput,
  type SkillContextNeed,
  type SkillContextRetrieval,
  type SkillContextTier,
  type SkillRegistry,
  type SkillResolutionInput,
  type SkillResolutionResult,
} from "./skills/index.js";
export { PlannerAgent, type PlanChapterInput, type PlanChapterOutput } from "./agents/planner.js";
export {
  ComposerAgent,
  composeGovernedChapter,
  type ChapterContextRetriever,
  type ComposeChapterInput,
  type ComposeChapterOutput,
} from "./agents/composer.js";
export {
  PLANNER_MEMO_SYSTEM_PROMPT,
  PLANNER_MEMO_USER_TEMPLATE,
  buildPlannerUserMessage,
  buildGoldenOpeningGuidance,
  type PlannerUserMessageInput,
} from "./agents/planner-prompts.js";
export {
  gatherPlanningMaterials,
  type PlanningMaterials,
} from "./utils/planning-materials.js";
export {
  retrieveMemorySelection,
  setMemoryRuntimePorts,
  getMemoryRuntimePorts,
} from "./utils/memory-retrieval.js";
export {
  buildProxyFetchInit,
  fetchWithProxy,
  resolveProxyUrl,
} from "./utils/proxy-fetch.js";
export { assertSafeBookId, deriveBookIdFromTitle, isSafeBookId } from "./utils/book-id.js";
export { safeChildPath } from "./utils/path-safety.js";
export { BackgroundQueue } from "./utils/background-queue.js";
export { toPosixPath } from "./utils/posix-path.js";
export {
  AutomationModeSchema,
  type AutomationMode,
  normalizeAutomationMode,
} from "./interaction/modes.js";
export {
  InteractionIntentTypeSchema,
  type InteractionIntentType,
  InteractionRequestSchema,
  type InteractionRequest,
} from "./interaction/intents.js";
export {
  ActionSourceSchema,
  ActionPayloadSchema,
  CreateBookActionPayloadSchema,
  GenerateCoverActionPayloadSchema,
  InteractiveFilmCreateActionPayloadSchema,
  PlayStartActionPayloadSchema,
  RequestedIntentSchema,
  SkillIdSchema,
  ShortRunActionPayloadSchema,
  type ActionSource,
  type ActionPayload,
  type RequestedIntent,
  normalizeActionSource,
  normalizeActionPayload,
  normalizeSkillIdList,
  normalizeRequestedIntent,
  normalizePlayMode,
  isExplicitWriteChapterCommand,
  isUsablePlayInitialScene,
  isWriteNextInstruction,
} from "./interaction/action-envelope.js";
export {
  ExecutionStatusSchema,
  ExecutionStateSchema,
  InteractionEventSchema,
  type ExecutionStatus,
  type ExecutionState,
  type InteractionEvent,
  isTerminalExecutionStatus,
} from "./interaction/events.js";
export {
  BookCreationDraftSchema,
  DraftRoundSchema,
  PendingDecisionSchema,
  InteractionMessageSchema,
  InteractionSessionSchema,
  type BookCreationDraft,
  type DraftRound,
  type PendingDecision,
  type InteractionMessage,
  type InteractionSession,
  bindActiveBook,
  clearCreationDraft,
  clearPendingDecision,
  updateAutomationMode,
  updateCreationDraft,
  appendInteractionMessage,
  appendInteractionEvent,
  BookSessionSchema,
  SessionKindSchema,
  PlayModeSchema,
  GlobalSessionSchema,
  type BookSession,
  type SessionKind,
  type PlayMode,
  type GlobalSession,
  createBookSession,
  appendBookSessionMessage,
} from "./interaction/session.js";
export {
  resolveProjectSessionPath,
  createProjectSession,
  loadProjectSession,
  persistProjectSession,
  resolveSessionActiveBook,
  loadGlobalSession,
  persistGlobalSession,
} from "./interaction/project-session-store.js";
export {
  loadBookSession,
  persistBookSession,
  listBookSessions,
  renameBookSession,
  deleteBookSession,
  migrateBookSession,
  createAndPersistBookSession,
  SessionAlreadyMigratedError,
} from "./interaction/book-session-store.js";
export {
  appendManualSessionMessages,
  appendTranscriptEvent,
  readTranscriptEvents,
  nextTranscriptSeq,
} from "./interaction/session-transcript.js";
export {
  cleanRestoredAgentMessages,
  committedMessageEvents,
  deriveBookSessionFromTranscript,
  restoreAgentMessagesFromTranscript,
  restoreAgentMessagesFromTranscriptEvents,
} from "./interaction/session-transcript-restore.js";
export {
  MessageEventSchema,
  RequestCommittedEventSchema,
  RequestFailedEventSchema,
  RequestStartedEventSchema,
  SessionCreatedEventSchema,
  SessionMetadataUpdatedEventSchema,
  TranscriptEventSchema,
} from "./interaction/session-transcript-schema.js";
export type {
  TranscriptEvent,
  MessageEvent,
  RequestCommittedEvent,
  RequestFailedEvent,
  RequestStartedEvent,
  SessionCreatedEvent,
  SessionMetadataUpdatedEvent,
} from "./interaction/session-transcript-schema.js";
export { routeInteractionRequest } from "./interaction/request-router.js";
export {
  processProjectInteractionRequest,
} from "./interaction/project-control.js";
export { createInteractionToolsFromDeps } from "./interaction/project-tools.js";
export { EmptyNovelExportError, buildExportArtifact, writeExportArtifact, buildShortStoryExport } from "./interaction/export-artifact.js";
export {
  normalizeTruthFileName,
  classifyTruthAuthority,
  type TruthAuthority,
} from "./interaction/truth-authority.js";
export {
  executeEditTransaction,
  planEditTransaction,
  type EditRequest,
  type EditExecutionDeps,
  type ExecutedEditTransaction,
  type PlannedEditTransaction,
} from "./interaction/edit-controller.js";
export {
  runInteractionRequest,
  type InteractionRuntimeTools,
  type InteractionRuntimeResult,
} from "./interaction/runtime.js";
export {
  parseDraftDirectives,
  createDirectiveStreamFilter,
  type ParsedDraftResponse,
} from "./interaction/draft-directive-parser.js";

export {
  SHORT_FICTION_DEFAULT_CHAPTERS,
  SHORT_FICTION_MIN_CHAPTERS,
  SHORT_FICTION_MAX_CHAPTERS,
  SHORT_FICTION_DEFAULT_CHARS_PER_CHAPTER,
  SHORT_FICTION_MIN_CHARS_PER_CHAPTER,
  SHORT_FICTION_MAX_CHARS_PER_CHAPTER,
  SHORT_FICTION_EN_DEFAULT_WORDS_PER_CHAPTER,
  SHORT_FICTION_EN_MIN_WORDS_PER_CHAPTER,
  SHORT_FICTION_EN_MAX_WORDS_PER_CHAPTER,
  ShortFictionOutlineAgent,
  ShortFictionOutlineReviewerAgent,
  ShortFictionOutlineReviserAgent,
  ShortFictionWriterAgent,
  ShortFictionDraftReviewerAgent,
  ShortFictionDraftReviserAgent,
  ShortFictionPackagingAgent,
  ShortFictionCastAgent,
  parseShortFictionBatchDraft,
  validateShortFictionDraftForFinal,
  renderShortFictionDraftMarkdown,
  type ShortFictionOutline,
  type ShortFictionBatchDraft,
  type ShortFictionChapter,
  type ShortFictionSalesPackage,
  type ShortFictionReference,
  type ShortFictionLanguage,
} from "./agents/short-fiction.js";
export {
  generateShortFictionCover,
  runShortFictionProduction,
  extractResponsesImageBase64,
  resolveCoverApiKey,
  // 按提示词生成一张图（三家生图 API 统一入口）。封面生成复用它。
  generateImageFromPrompt,
  resolveCoverGenerationRequest,
  type ShortFictionCoverRequest,
  type ImageGenerationOptions,
  type ShortFictionCoverOptions,
  type ShortFictionCoverResult,
  type ShortFictionRunOptions,
  type ShortFictionRunResult,
  type ShortFictionRunRuntimes,
} from "./pipeline/short-fiction-runner.js";

// Agent (pi-agent integration)
export * from "./character-card/index.js";
export * from "./agent/index.js";

// LLM
export { applyExplicitOutputLimit, assertRequiredModelParameters, responsesThinkingPayload, thinkingPayload, estimateLLMMessagesTokens, estimatePiContextTokens, assertWithinContextWindow, clampTemperatureForModel, createLLMClient, chatCompletion, createStreamMonitor, PartialResponseError, EmptyLLMResponseError, PROVIDER_TRANSIENT_RETRY_COUNT, type LLMClient, type LLMResponse, type LLMMessage, type StreamProgress, type OnStreamProgress } from "./llm/provider.js";
export {
  llmUsageFromNativeTokens,
  llmUsageFromPiUsage,
  resolveOfficialPricingModel,
  workflowUsageFromLLMUsage,
  type LLMNotBilledCost,
  type LLMPricedCost,
  type LLMUnpricedCost,
  type LLMUsage,
  type LLMUsageAuthority,
  type LLMUsageCost,
} from "./llm/usage-cost.js";
export {
  SERVICE_PRESETS,
  SERVICE_TO_PI_PROVIDER,
  resolveServicePreset,
  resolveServiceBaseUrl,
  resolveServiceProviderFamily,
  resolveServicePiProvider,
  resolveServiceModelsBaseUrl,
  guessServiceFromBaseUrl,
  listModelsForService,
  listServicesWithModelCount,
  type ServicePreset,
  type ModelInfo,
} from "./llm/service-presets.js";
export { resolveServiceModel, type ResolvedModel } from "./llm/service-resolver.js";
/*
 * 存量服务的模型能力卡。
 *
 * 导出它是给**种子脚本**用的：模型窗口/输出上限要搬进 llm_provider 表，
 * 而 getAllEndpoints() 只返回收敛后的两家（gaotk / custom），拿不到这些卡。
 */
export { LEGACY_ENDPOINTS, getLegacyEndpoint } from "./llm/providers/legacy-cards.js";
export { isModelThinkingEnabled, setModelThinkingEnabled, setThinkingNodeOverrides, thinkingNodeOverrides, resolveThinkingEnabled, withRequestThinkingOverride, requestThinkingOverride, withMechanicalThinkingPolicy, isBuiltinMechanicalNode } from "./llm/thinking-policy.js";
export { BUILTIN_CAPABILITY_RULES, customCapabilityRules, parseCapabilityRules, resolveRequestCapabilities, setCustomCapabilityRules, type CapabilityRule, type RequestCapabilities } from "./llm/model-capabilities.js";
export { createVisibleThinkingReader } from "./llm/visible-thinking.js";
export { setLlmCallSink, withLlmCallScope, currentLlmCallScope, recordLlmCall, callerSite, type LlmCallRecord, type LlmCallScope, type LlmCallSink } from "./llm/call-log.js";
export { observeExecutionSpan, recordExecutionSpan } from './utils/execution-span.js';
export { getServiceApiKey, envVarNameForService } from "./llm/secrets.js";
// 「这次调用该用哪个模型」——按人，库优先、skoob.json 回落。
export {
  effectiveModelConfig, resolveModelForPurpose,
  type EffectiveModelConfig, type ModelOverrideValue as UserModelOverrideValue,
} from "./llm/model-config.js";
// 模型决定路由：保存那一刻对着上游真实清单校验，配不通的组合存不进去。
export { checkModelRoute, type ModelRouteCheck } from "./llm/model-routing.js";
export {
  setCredentialResolver, hasCredentialResolver, resolveUserApiKey, resolveUserCredentialReference, resolveUserCredentialConnection, resolveUserModels, resolveUserServiceBaseUrl, currentUserId,
  type CredentialResolver, type UserModelSelection, type CredentialReference, type CredentialConnectionSnapshot,
} from "./llm/credential-port.js";
export { resolveOverrideConfig, overrideClientCacheKey, serviceKeyOf, type ResolvedOverride, type ResolveOverrideOptions } from "./llm/override-resolver.js";
export {
  COVER_PROVIDER_PRESETS,
  coverSecretKey,
  resolveCoverProviderPreset,
  type CoverProviderId,
  type CoverProviderPreset,
} from "./llm/cover-providers.js";
export { getAllEndpoints, getEndpoint, type SkoobEndpoint, type SkoobModel, type EndpointGroup } from "./llm/providers/index.js";
export { probeModelsFromUpstream, type ProbedModel } from "./llm/providers/probe.js";

// Agents
export { BaseAgent, type AgentContext } from "./agents/base.js";
export type { SearchResult, WebResearchPage, WebResearchPort, WebResearchSearchReceipt } from "./utils/web-search.js";
export { ArchitectAgent, type ArchitectOutput } from "./agents/architect.js";
export { WriterAgent, type WriteChapterOutput, type TokenUsage } from "./agents/writer.js";
export { prepareWritingPreflight, findRepeatedNarration, type WritingPreflightInput, type WritingHistoryChapter } from "./utils/writing-preflight.js";
export { LengthNormalizerAgent, type NormalizeLengthInput, type NormalizeLengthOutput } from "./agents/length-normalizer.js";
export { ContinuityAuditor, type AuditResult, type AuditIssue, DIMENSION_LABELS } from "./agents/continuity.js";
export {
  REVIEW_EVIDENCE_SPECIALISTS, ReviewEvidencePayloadSchema, ReviewEvidencePayloadJsonSchema,
  createReviewEvidenceSnapshot, validateReviewEvidencePayload, collectReviewEvidence, reviewEvidenceRefs,
  type ReviewEvidenceSpecialist, type ReviewEvidenceExecution, type ReviewEvidenceSource,
  type ReviewEvidenceSnapshot, type ReviewEvidencePayload, type ReviewEvidenceReview,
  type ReviewEvidenceRequest, type ReviewEvidencePort, type ValidatedReviewEvidence,
  type ReviewEvidenceReport, type ReviewEvidenceRef,
} from "./agents/review-evidence.js";
export { ReviserAgent, DEFAULT_REVISE_MODE, type ReviseOutput, type ReviseMode } from "./agents/reviser.js";
export { PolisherAgent, type PolishChapterInput, type PolishChapterOutput } from "./agents/polisher.js";
export {
  BookMarketProfileBuilder,
  BookMarketProfileLLMExtractor,
  BookMarketProfileSchema,
  type BookMarketProfile,
  type BookMarketProfileEvidence,
  type BookMarketProfileExtractor,
  type BookMarketProfileLLMExtractorContext,
  type ExtractedBookMarketProfile,
} from "./radar/book-market-profile.js";
export {
  BookMarketRadarAnalyzer,
  BookMarketRadarLLMAgent,
  BookMarketRadarResultSchema,
  type BookMarketRadarAgent,
  type BookMarketRadarDraft,
  type BookMarketRadarLLMAgentContext,
  type BookMarketRadarResult,
  type BookMarketRecommendation,
} from "./radar/analyzer.js";
export { FanqieRadarSource, QidianRadarSource, TextRadarSource, type RadarSource, type PlatformRankings, type RankingEntry } from "./agents/radar-source.js";
export { readGenreProfile, readBookRules, listAvailableGenres, getBuiltinGenresDir } from "./agents/rules-reader.js";
export { analyzeAITells, type AITellResult, type AITellIssue } from "./agents/ai-tells.js";
export { analyzeSensitiveWords, type SensitiveWordResult, type SensitiveWordMatch } from "./agents/sensitive-words.js";
export { detectAIContent, type DetectionResult } from "./agents/detector.js";
export { analyzeStyle } from "./agents/style-analyzer.js";
export { analyzeDetectionInsights } from "./agents/detection-insights.js";
export { validatePostWrite, detectParagraphLengthDrift, detectParagraphShapeWarnings, detectDuplicateTitle, type PostWriteViolation } from "./agents/post-write-validator.js";
export { parseWriterOutput, parseCreativeOutput, type ParsedWriterOutput, type CreativeOutput } from "./agents/writer-parser.js";
export { buildSettlerSystemPrompt, buildSettlerUserPrompt } from "./agents/settler-prompts.js";
export { parseSettlementOutput, type SettlementOutput } from "./agents/settler-parser.js";
export { parseSettlerDeltaOutput, type SettlerDeltaOutput } from "./agents/settler-delta-parser.js";
export { FanficCanonImporter, type FanficCanonOutput } from "./agents/fanfic-canon-importer.js";
export { getFanficDimensionConfig, FANFIC_DIMENSIONS, type FanficDimensionConfig } from "./agents/fanfic-dimensions.js";
export { buildFanficCanonSection, buildCharacterVoiceProfiles, buildFanficModeInstructions } from "./agents/fanfic-prompt-sections.js";
export * from "./prompts/index.js";

// Utils
export { isBookFoundationComplete } from "./utils/outline-paths.js";
export { filterHooks, filterSummaries, filterSubplots, filterEmotionalArcs, filterCharacterMatrix } from "./utils/context-filter.js";
export { extractPOVFromOutline, filterMatrixByPOV, filterHooksByPOV } from "./utils/pov-filter.js";
export { ConsolidatorAgent } from "./agents/consolidator.js";
export { MemoryDB, memoryLocation, splitMemoryPath, type Fact, type StoredSummary } from "./state/memory-db.js";
export { StateValidatorAgent } from "./agents/state-validator.js";
export { loadRuntimeStateSnapshot, buildRuntimeStateArtifacts, saveRuntimeStateSnapshot, loadNarrativeMemorySeed, loadCurrentStateFacts, loadSnapshotCurrentStateFacts, type RuntimeStateArtifacts, type NarrativeMemorySeed } from "./state/runtime-state-store.js";
export { splitChapters, type SplitChapter } from "./utils/chapter-splitter.js";
export { recognizeChapters, recognizeChapterHeadings, type RecognizeResult, type RecognizedChapter, type ChapterHeading, type ChapterHeadingResult } from "./utils/chapter-recognizer.js";
export * from "./translation/index.js";
export { countChapterLength, resolveLengthCountingMode, formatLengthCount, buildLengthSpec, defaultChapterLength, DEFAULT_CHAPTER_LENGTH_ZH, DEFAULT_CHAPTER_LENGTH_EN, isOutsideSoftRange, isOutsideHardRange, chooseNormalizeMode, type LengthLanguage } from "./utils/length-metrics.js";
export { createLogger, createStderrSink, createJsonLineSink, nullSink, type Logger, type LogSink, type LogLevel, type LogEntry } from "./utils/logger.js";
export { inferLanguage, type WritingLanguage } from "./utils/language.js";
export { parseModelJson, tryParseModelJson, extractModelJsonText, escapeControlCharsInJsonStrings } from "./utils/model-json.js";
export { loadProjectConfig, GLOBAL_CONFIG_DIR, GLOBAL_ENV_PATH, isApiKeyOptionalForEndpoint } from "./utils/config-loader.js";
export { resolveEffectiveLLMConfig, NOOP_MODEL_ID, type EffectiveLLMConfigResult, type EffectiveLLMDiagnostics, type LLMConfigCliOverrides, type LLMConfigMode, type LLMConsumer, type LLMValueSource } from "./utils/effective-llm-config.js";
export { loadLLMEnvLayers, mergeEnvMaps, studioIgnoredEnv, cliOverlayEnv, legacyEnv, type LLMEnvLayers, type LLMEnvMap } from "./utils/llm-env.js";
export type { ContextCompressionCallback, ContextCompressionCategory, ContextCompressionEvent, ContextCompressionPhase } from "./models/context-compression.js";
export { computeAnalytics, type AnalyticsData, type TokenStats } from "./utils/analytics.js";
export {
  evaluateBookQuality,
  computeChapterEvalScore,
  type BookEval,
  type ChapterEval,
  type EvaluateBookQualityOptions,
} from "./utils/book-eval.js";
export {
  collectStaleHookDebt,
  evaluateHookAdmission,
  classifyHookDisposition,
  type HookAdmissionCandidate,
  type HookAdmissionDecision,
  type HookDisposition,
} from "./utils/hook-governance.js";
export { arbitrateRuntimeStateDeltaHooks, type HookArbiterDecision } from "./utils/hook-arbiter.js";
export { analyzeHookHealth } from "./utils/hook-health.js";

// Pipeline
export { runInteractiveFilmCreation, createStoryboardAssetsManifest, projectFileExists, type InteractiveFilmCreationRunOptions, type InteractiveFilmCreationRunResult, type StoryboardAssetsManifest, type StoryboardImageAsset, type StoryboardImageAssetVariant } from "./pipeline/script-storyboard-runner.js";
export { InteractiveFilmCreationAgent, renderInteractiveFilmSpec, type InteractiveFilmCreationInput } from "./agents/script-storyboard.js";
export { PipelineRunner, type PipelineConfig } from "./pipeline/runner.js";
export { detectChapter, detectAndRewrite, loadDetectionHistory, type DetectChapterResult, type DetectAndRewriteResult } from "./pipeline/detection-runner.js";
// State
export { BookWriteLockError, StateManager } from "./state/manager.js";
// 跨机器写锁的端口：本机文件锁挡不住第二个实例，实现由宿主注入。
export {
  setBookLockBackend, hasBookLockBackend,
  type BookLockBackend, type BookLockLease,
} from "./state/book-lock-port.js";
export { syncChapterWordCounts, type ChapterWordCountChange, type ChapterWordSyncDeps, type ChapterWordSyncResult } from "./state/chapter-word-sync.js";
export { deleteLatestChapter, type ChapterDeleteDeps, type DeleteLatestChapterOptions, type DeleteLatestChapterResult } from "./state/chapter-delete.js";
export { bootstrapStructuredStateFromMarkdown } from "./state/state-bootstrap.js";
export { renderCurrentStateProjection, renderHooksProjection, renderChapterSummariesProjection } from "./state/state-projections.js";
export { applyRuntimeStateDelta, type RuntimeStateSnapshot } from "./state/state-reducer.js";
export { validateRuntimeState, type RuntimeStateValidationIssue } from "./state/state-validator.js";

// Notify
export { dispatchNotification, dispatchWebhookEvent, type NotifyMessage } from "./notify/dispatcher.js";
export type { NotifyFormat } from "./notify/format.js";
export type { TelegramConfig } from "./notify/telegram.js";
export type { FeishuConfig } from "./notify/feishu.js";
export type { WechatWorkConfig } from "./notify/wechat-work.js";
export type { WebhookConfig, WebhookEvent, WebhookPayload } from "./notify/webhook.js";

export async function sendTelegram(
  config: import("./notify/telegram.js").TelegramConfig,
  message: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/telegram.js");
  await transport.sendTelegram(config, message, format);
}

export async function sendFeishu(
  config: import("./notify/feishu.js").FeishuConfig,
  title: string,
  text: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/feishu.js");
  await transport.sendFeishu(config, title, text, format);
}

export async function sendWechatWork(
  config: import("./notify/wechat-work.js").WechatWorkConfig,
  text: string,
  format?: import("./notify/format.js").NotifyFormat,
): Promise<void> {
  const transport = await import("./notify/wechat-work.js");
  await transport.sendWechatWork(config, text, format);
}

export async function sendWebhook(
  config: import("./notify/webhook.js").WebhookConfig,
  payload: import("./notify/webhook.js").WebhookPayload,
): Promise<void> {
  const transport = await import("./notify/webhook.js");
  await transport.sendWebhook(config, payload);
}

// ── Interactive Film (story graph) ──
export {
  StoryGraphSchema,
  StoryNodeSchema,
  ChoiceSchema,
  VariableSchema,
  EndingSchema,
  ConditionSchema,
  EffectSchema,
  type StoryGraph,
  type StoryNode,
  type Choice,
  type Variable,
  type Ending,
  type Condition,
  type Effect,
  type VarValue,
  type NodeType,
} from "./interactive-film/graph-schema.js";
export {
  evaluateCondition,
  applyEffects,
  visibleChoices,
  initVarState,
  type VarState,
} from "./interactive-film/evaluator.js";
export {
  validateStoryGraph,
  reviewStoryGraph,
  type ValidationReport,
  type ValidationIssue,
} from "./interactive-film/validation.js";
export {
  loadStoryGraph,
  saveStoryGraph,
  storyGraphPath,
} from "./interactive-film/graph-store.js";
export {
  generateStoryGraph,
  buildStoryGraphFromLLMText,
  extractJson,
  type GenerateStoryGraphInput,
} from "./interactive-film/generate.js";
export {
  WorldAnchorSchema,
  CharacterSchema,
  VoiceProfileSchema,
  type WorldAnchor,
  type Character,
  type VoiceProfile,
} from "./interactive-film/graph-schema.js";
export {
  StoryGraphDeltaSchema,
  applyStoryGraphDelta,
  type StoryGraphDelta,
} from "./interactive-film/delta.js";
export {
  applyGraphDelta,
  loadAuthoringState,
  revertToSnapshot,
  authoringStatePath,
  type AuthoringState,
} from "./interactive-film/authoring-store.js";
export {
  buildWorldAnchorDelta,
  buildAddVariableDelta,
  buildDefineEndingDelta,
  buildRemoveNodeDelta,
  buildConnectChoiceDelta,
  buildUpsertCharactersDelta,
} from "./interactive-film/authoring-tools.js";
export { writeCharacterFacts, readCharacterVoices } from "./interactive-film/memory-link.js";
export {
  buildFillNodeDeltaFromLLMText,
  buildStructureDeltaFromLLMText,
} from "./interactive-film/authoring-generate.js";
export { summarizeStoryGraph, buildFilmAuthoringContext } from "./interactive-film/film-context.js";
export {
  generateNodeImage,
  defaultNodeImageDeps,
  type NodeImageDeps,
} from "./interactive-film/node-image.js";
export {
  enumerateRuntimePaths,
  type RuntimePath,
} from "./interactive-film/paths.js";
export {
  emotionScore,
  nodeEmotion,
  analyzeEmotionalArcs,
  analyzePathDistribution,
} from "./interactive-film/emotion.js";
export { exportInk } from "./interactive-film/export-ink.js";
export { buildPlayableHtml } from "./interactive-film/export-html.js";

// Durable workflow runtime shared by the three Skoob engines.
export { ArtifactStore } from "./workflow/artifact-store.js";
// 工作流事件只有 Postgres 一份实现；SQLite 那份是第二套语义，已删。
export { WorkflowVersionConflictError } from "./workflow/event-store-shared.js";
export { PgWorkflowEventStore, syncWorkflowProjectionFromEvents, workflowSnapshotView } from "./workflow/pg-event-store.js";
export type { PgWorkflowEventStoreOptions, WorkflowPlanMetadata, WorkflowSnapshotOptions } from "./workflow/pg-event-store.js";
export {
  WorkflowHarness,
  hasPendingStepEffects,
  WorkflowBusyError,
  type WorkflowHarnessOptions,
  type WorkflowRunOptions,
} from "./workflow/harness.js";
export {
  projectWorkflow,
  readWorkflowPlan,
  slimStepOutputForStorage,
  slimWorkflowSnapshot,
} from "./workflow/projection.js";
export {
  AUTOMATIC_RETRY_LIMIT, automaticRetryDelaySeconds, countAutomaticWorkflowResumes, classifyWorkflowError, isTransientWorkflowError, isWorkflowAutomaticallyRunnable,
  type WorkflowErrorClass,
} from "./workflow/retry-policy.js";
export { guardedStreamSimple, withFatalResponsesNotRetried } from "./agent/runtime/model-stream.js";
export type {
  ArtifactRef,
  ArtifactWriteRequest,
  PersistedWorkflowEvent,
  WorkflowArtifactWriter,
  WorkflowEventInput,
  WorkflowEventType,
  WorkflowGeneration,
  WorkflowMode,
  WorkflowPlan,
  WorkflowReview,
  WorkflowSnapshot,
  WorkflowStatus,
  WorkflowStepContext,
  WorkflowStepExecutor,
  WorkflowStepPlan,
  WorkflowStepResult,
  WorkflowStepSnapshot,
  WorkflowStepStatus,
  WorkflowUsage,
} from "./workflow/contracts.js";
export { mergeWorkflowUsage, normalizeWorkflowUsage } from "./workflow/usage.js";

export {
  buildCreationLoopPlan,
  CREATION_LOOP_STEP_TYPES,
  TITLE_CANDIDATE_COUNT,
  type CreationApprovalPolicy,
  type CreationLoopStartInput,
  type CreationLoopStepType,
} from "./creation-loop/model.js";
export {
  ADVANCE_STOP_STATUSES,
  AdvanceIterationLimitError,
  CreationLoopAbortError,
  CreationLoopService,
  createCreationLoopExecutors,
  defaultAdvanceGuard,
  type AdvanceGuard,
  type CreationLoopGatePolicy,
  type CreationLoopReviewOptions,
  type CreationLoopAdvanceOptions,
  type CreationLoopStepExecution,
  type CreationLoopStepHandler,
  type CreationLoopStepHandlers,
} from "./creation-loop/service.js";
export {
  CREATION_STRATEGIES,
  getCreationStrategyInfo,
  isCreationStrategy,
  normalizeCreationStrategy,
  usesOrchestration,
  usesSimulation,
  type CreationStrategy,
  type CreationStrategyInfo,
} from "./creation-loop/creation-strategies.js";
export {
  createCyclePlanHandler,
  type CyclePlanOutput,
  type CyclePlanPort,
} from "./creation-loop/cycle-plan-adapter.js";
export {
  createChapterWriteHandler,
  type ChapterWritePort,
} from "./creation-loop/chapter-write-adapter.js";
export {
  createIntentHandler,
  setIntentReviser,
  type IntentReviser,
} from "./creation-loop/intent-adapter.js";
export {
  createFoundationHandlers,
  type CharacterFoundationOutput,
  type CreationFoundationPort,
  type CreationFoundationRequest,
  type CreationGraphProjectionInput,
  type FoundationGeneration,
  type FoundationRole,
  type OutlineFoundationOutput,
  type TitleSynopsisFoundationOutput,
  type WorldviewFoundationOutput,
} from "./creation-loop/foundation-adapter.js";
export {
  CreationFoundationAgent,
  type CreationFoundationAgentContext,
} from "./agents/creation-foundation.js";
/*
 * 资产平台（Postgres）**不从根 barrel 导出**：它依赖 pg，把驱动拉进根导入会让
 * 每个 import "@skoob/core" 的地方都付这份代价（实测触发 index-notify-lazy 超时）。
 * 走子路径 `@skoob/core/db`，只有真正用它的模块才加载。
 */

export {
  AgentSync,
  AgentCardSchema,
  agentProfileExtra,
  type AgentCardOutcome,
  parseAgentCards,
  renderAgentContent,
  renderSimulationPersona,
  toSimulationConfig,
  normalizeAgentRecord,
  DERIVE_WEIGHT_THRESHOLD,
  EVOLVE_WEIGHT_THRESHOLD,
  DERIVE_MAX_PER_ENTITY,
  type AgentCard,
  type SimulationAgentConfig,
  type AgentSyncDeps,
  type AgentGraphSync,
  type AgentSyncExecution,
  type AgentProfileChange,
  resolveBookProfileUid,
  type ExtractedEntity,
  type SyncAfterStepOptions,
  type SyncResult,
  AGENT_TYPE_IDS,
} from "./agents/agent-sync.js";
export {
  packForGenre,
  proseStrategyGuidance,
  pacingStrategyGuidance,
  simulationDialogueGuidance,
  type StrategyPackId,
  type StrategySection,
} from "./agents/strategy-packs.js";
export {
  registerAgentSync,
  getAgentSync,
  unregisterAgentSync,
} from "./creation-loop/agent-sync-registry.js";
export {
  CreationCycleAgent,
} from "./agents/creation-cycle.js";

export {
  StoryEvidenceRefSchema,
  TianwangAssetRelationDraftSchema,
  TianwangChapterCardBatchDraftSchema,
  TianwangChapterCardDraftSchema,
  TianwangChapterCardSchema,
  TianwangDeconstructionAgent,
  TianwangDeconstructionResultSchema,
  TianwangDeconstructor,
  TianwangDomainAssetSchema,
  TianwangDomainAssetDraftSchema,
  TianwangDomainAssetTypeSchema,
  TianwangLicenseSchema,
  TianwangLongAssetAnalysisDraftSchema,
  TianwangNarrativeUnitSchema,
  TianwangNarrativeUnitDraftSchema,
  TianwangReverseConclusionDraftSchema,
  TianwangReverseConclusionSchema,
  TianwangReverseConclusionTypeSchema,
  TianwangSourceSchema,
  TianwangSourceSeedDraftSchema,
  materializeTianwangChapterCardBatch,
  isTianwangAnalysisAccountError,
  OpeningProfileSchema,
  NOVEL_GENRES,
  type OpeningProfile,
  type StoryEvidenceRef,
  type TianwangAnalyzer,
  type TianwangChapterCard,
  type TianwangChapterCardBatchDraft,
  type TianwangDeconstructionResult,
  type TianwangDomainAsset,
  type TianwangDomainAssetType,
  type TianwangLicense,
  type TianwangNarrativeUnit,
  type TianwangReverseConclusion,
  type TianwangSource,
} from "./tianwang/deconstructor.js";
export {
  TianwangAssetAnalysisSchema,
  TianwangAssetRelationSchema,
  TianwangCompleteAssetBundleSchema,
  TianwangForeshadowSchema,
  TianwangOpeningAnalysisSchema,
  TianwangStyleProfileSchema,
  TianwangWorldviewProfileSchema,
  createTianwangCompleteAssetBundle,
  flattenTianwangDomainAssets,
  materializeTianwangAssetAnalysis,
  tianwangDomainAssets,
  type TianwangAssetAnalysis,
  type TianwangAssetRelation,
  type TianwangCompleteAssetBundle,
} from "./tianwang/assets.js";
export {
  TianwangAssetGraphSchema,
  buildTianwangAssetGraph,
  tianwangAssetGraphRevision,
  type TianwangAssetGraph,
} from "./tianwang/asset-graph.js";
export {
  TianwangSourceSeedSchema,
  createTianwangSourceSeed,
  type TianwangSourceSeed,
} from "./tianwang/source-seed.js";
export {
  NovelTemplateStageSchema,
  TianwangSkillPublisher,
  type NovelTemplateStage,
  type TianwangSkillPublication,
} from "./tianwang/distiller.js";
export {
  TianwangNovelSkillTools,
  type NovelSourcePort,
  type NovelGraphPort,
  type NovelGraphAsset,
  type NovelGraphNeighborhood,
  type NovelRagHit,
  type NovelGraphLookup,
  type NovelNameMatch,
} from "./tianwang/novel-skill.js";
export { createTianwangNovelSkillAgentTools } from "./tianwang/novel-skill-tools.js";
export {
  BookTemplateDataSchema,
  BookTemplateStyleSchema,
  BookTemplateWorldviewSchema,
  BookTemplateVolumeSchema,
  BookTemplateCycleSchema,
  BookTemplateSettingSchema,
  UnifiedBookSkillSchema,
  UnifiedBookSkillSummarySchema,
  createUnifiedBookSkill,
  novelSourceRefOf,
  renderUnifiedBookSkillFiles,
  finalizeBookTemplate,
  publishUnifiedBookSkill,
  buildBookDataFromDeconstructed,
  type BookTemplateData,
  type BookTemplateStyle,
  type BookTemplateWorldview,
  type BookTemplateVolume,
  type BookTemplateCycle,
  type BookTemplateSetting,
  type BookTemplateLicense,
  type BookTemplateAgent,
  type BookTemplateIndex,
  type UnifiedBookSkill,
  type UnifiedBookSkillSummary,
  type BookTemplateGraphPort,
  type FinalizeBookTemplateResult,
} from "./tianwang/template.js";
// 拆书专家团：六师的职责/规则/边界 + 可执行门禁（判据来自回读事实，不采信步骤自述）。
export {
  DECONSTRUCTION_MASTERS,
  DECONSTRUCTION_MASTER_IDS,
  DECONSTRUCTION_STAGE_IDS,
  DECONSTRUCTION_GATES,
  NOVEL_ENTITY_TYPES,
  NOVEL_RELATION_TYPES,
  relationTypeNames,
  relationTypePromptDoc,
  normalizeRelationType,
  normalizeEntityType,
  ENTITY_TYPE_NAMES,
  getDeconstructionMaster,
  masterForStage,
  isKnownRelationType,
  runMasterGates,
  auditDeconstruction,
  describeFailure,
  type DeconstructionMaster,
  type DeconstructionMasterId,
  type DeconstructionStage,
  type DeconstructionExecution, type DeconstructionExecutionOrigin, type DeconstructionExecutionStatus,
  type DeconstructionFacts,
  type DeconstructionGate,
  type GateResult,
  type AuditReport,
} from "./tianwang/masters.js";
// 拆书受控词表：代码常量降级为种子，启动幂等入库，运行时只认库。
export {
  currentVocabulary,
  refreshVocabulary,
  seedVocabulary,
  setVocabulary,
  builtinVocabulary,
  RELATION_TYPE_NAME_RE,
  ENTITY_TYPE_NAME_RE,
  VOCABULARY_TABLE,
  NAME_SHAPE,
  learnVocabularyType,
  controlledNameFromCode,
  displayLabelFor,
  listBookDiscoveries,
  applyCleanupDecision,
  type DisplayLabel,
  type VocabularyDiscovery,
  type CleanupDecision,
  type DeconstructionVocabulary,
  type VocabularyType,
  type VocabularyKind,
} from "./tianwang/vocabulary.js";
// 拆书编排器：按七师顺序驱动、图谱前置、每关回读跑门禁、不合格当场停。
export {
  runDeconstruction,
  type RunDeconstructionInput,
  type DeconstructionRunResult,
  type DeconstructionStatePort,
  type DeconstructionEvent,
  type MasterContext,
  type MasterHandler,
  type AdvanceableStage,
} from "./tianwang/deconstruction-pipeline.js";
// 索引绑定与证据加载：原 workflow.ts 的私有辅助，新老流程共用，抽出来以便删掉老流程。
export {
  novelIndexBindingDigest,
  loadBoundIndex,
  loadNovelIndex,
  loadVerifiedEvidence,
  requiredChapter,
  type IndexBinding,
} from "./tianwang/index-binding.js";
// 循环边界判定：可插拔策略（不同流派的循环逻辑不一样，用一套权重套所有书必然错一半）。
export {
  createGenericCycleStrategy, segmentCycles,
  getCycleStrategy, registerCycleStrategy, listCycleStrategies,
  GENERIC_WEIGHTS, DEFAULT_MIN_CYCLE, DEFAULT_MAX_CYCLE, resolveCycleBudget,
  type CycleBoundaryStrategy, type CycleStrategyInput, type CycleSpan,
  type ChapterSignal, type BoundaryScore,
} from "./tianwang/cycle-strategy.js";
// 三级收口：循环 → 大卷 → 全书。拆书是自下而上收，与写书自上而下写正好相反。
export {
  groupIntoVolumes, formatChapterRange, entitiesToEvolve,
  DEFAULT_MIN_CYCLES_PER_VOLUME, DEFAULT_MAX_CYCLES_PER_VOLUME,
  type CycleSummary, type VolumeSummary, type VolumeSpan, type VolumeGroupingInput,
} from "./tianwang/cycle-hierarchy.js";
// 知识库问答：拆书的终点。图谱优先取精确事实，RAG 只补原文佐证——
// 「出现在多少章」「发展过程」这类问题相似度检索答不了，必须走结构化。
export {
  askKnowledgeBase, assembleContext, resolveEntities, buildCharacterDossier,
  type CharacterDossierView,
  planDeterministically, extractChapterNumbers, extractEntityHints,
  KB_QA_SYSTEM_PROMPT,
  type QaFacet, type QaPlan, type QaAnswer, type QaContext, type QaCitation,
  type KbQaPorts, type KbQaOptions, type KbGraphPort, type KbSemanticPort, type KbLlmPort,
  type EntityRef, type EntityDossier, type TimelineEntry, type RelationEdge,
  type ChapterCard, type CycleCard, type ArcCard, type OutlineCard,
  type ForeshadowCard, type StructureView,
} from "./tianwang/kb-qa.js";
// 实体净化：别名归并。去重（MERGE by name）本来就对，缺的是别名——
// 「朱慈」「朱慈烺」「太子」不并起来，主角在图谱里就是四份碎片。
export {
  planAliasMerges, pickCanonical, mergeProfileFields, recallAliasGroups,
  type AliasCandidate, type AliasGroupProposal, type AliasMergePlan,
  type AliasRejection, type AliasPlanResult,
} from "./tianwang/entity-alias.js";
// 章卡字段登记表：契约单一来源。提示词、落库、回读从此生成，不再八处手写。
export {
  CHAPTER_CARD_FIELDS, chapterCardPromptDoc, chapterCardExampleJson,
  chapterCardFieldKeys, chapterCardPersistence, chapterCardReadColumns,
  type ChapterCardField, type CardFieldPersist,
} from "./tianwang/card-contract.js";
export { tianwangDeconstructionVolumes } from "./tianwang/deconstructor.js";
// 拆书提示词的 Skill MD 装配层：角色与规则住 MD，字段契约由登记表注入。
export {
  loadDeconstructionSkill, renderDeconstructionPrompt, DECONSTRUCTION_STEPS,
  type DeconstructionStep, type DeconstructionSkillDiagnostic,
} from "./tianwang/deconstruction-skills.js";
// 小说知识库 × Agent 工具：拆书/问答/档案注册进聊天工具循环（融合层地基）。
export {
  createNovelKbTools, buildExpertConsultPrompt,
  type NovelKbToolDeps, type ExpertConsultMode,
} from "./agent/novel-kb-tools.js";
export {
  CREATION_STEP_LABELS_ZH,
  CREATION_STEP_LABELS_EN,
  creationStepLabel,
} from "./creation-loop/step-labels.js";
export {
  registerSimulationHooks,
  getSimulationHooks,
  unregisterSimulationHooks,
} from "./creation-loop/simulation-hooks-registry.js";
export type {
  SimulationHooks,
  PreOutlineSimulation,
  PreVolumeSimulation,
  PostStepSimulation,
  PreChapterSimulation,
} from "./creation-loop/simulation-hooks.js";
export {
  SimulationDisabledError,
} from "./creation-loop/simulation-hooks.js";
export {
  TianwangContinuationSimulationSchema,
  TianwangNovelReferenceRequestSchema,
  planTianwangNovelReference,
  type TianwangContinuationSimulation,
  type TianwangContinuationSimulationPort,
  type TianwangNovelReferenceArtifact,
  type TianwangNovelReferenceRequest,
} from "./tianwang/novel-reference.js";
export {
  TianwangOriginalSourceSchema,
  TianwangSourceEncodingSchema,
  TianwangUploadStatusSchema,
  TianwangSourceRecordSchema,
  type TianwangCanonicalChapter,
  type TianwangIngestedSource,
  type TianwangOriginalSource,
  type TianwangSourceEncoding,
  type TianwangSourceRecord,
  type TianwangUpload,
  type TianwangUploadPart,
  type TianwangUploadStatus,
} from "./tianwang/source-library/model.js";
/*
 * 母本目录（catalog.ts）已删。
 *
 * 它是「扫 .skoob/tianwang/sources/ 的目录、逐个读 source.json」——登记在
 * 磁盘、内容也在磁盘，而对象存储里只有一半。现在登记在 PG：
 * `@skoob/core/db` 的 listSources / readSourceRow / markSourceDeconstructed。
 */
export {
  createGutendexSourceProvider,
  rankTianwangSourceCandidates,
  type GutendexSourceProviderOptions,
  type TianwangDeclaredEncoding,
  type TianwangProviderFetch,
  type TianwangSourceAvailability,
  type TianwangSourceCandidate,
  type TianwangSourceProvider,
  type TianwangSourceRightsBasis,
  type TianwangSourceSearchInput,
} from "./tianwang/source-library/provider.js";
export {
  type TianwangUploadStorePort,
  type CreateTianwangUploadInput,
} from "./tianwang/source-library/upload-store.js";
export {
  acquireAndIngestTianwangSource,
  acquireTianwangSource,
  type AcquireAndIngestTianwangSourceInput,
  type AcquireTianwangSourceInput,
  type TianwangAcquiredAndIngestedSource,
  type TianwangAcquiredSource,
  type TianwangFetch,
} from "./tianwang/source-library/acquisition.js";
export {
  ingestTianwangSource,
  type TianwangSourceWriter,
  type IngestTianwangSourceInput,
} from "./tianwang/source-library/ingest.js";
export {
  assertTianwangSourceUrl,
  type TianwangHostResolver,
  type TianwangHttpPolicyOptions,
} from "./tianwang/source-library/http-policy.js";
export {
  assertNoTianwangSurfaceCopy,
  evidenceNodesForChapter,
  resolveEvidenceNodeIds,
  validateTianwangDeconstruction,
  validateTianwangNarrativeCoverage,
  validateTianwangNarrativeRangeCoverage,
} from "./tianwang/validator.js";

export {
  RawTrendItemSchema,
  SourceHealthSchema,
  TrendSnapshotSchema,
  type RawTrendItem,
  type SourceHealth,
  type TrendSnapshot,
  type TrendFetchContext,
} from "./models/trend-snapshot.js";
export {
  approveSimulationSeed,
  createTianmoEntityAnalysis,
  SimulationSeedSchema,
  TianyanEntityReviewSchema,
  TianmoDetectedEntitySchema,
  TianmoEntityAnalysisSchema,
  TianmoEntityEvidenceSchema,
  TianmoEntityResolutionSchema,
  TransformationReportSchema,
  validateTianyanEntityReview,
  type SimilarityRisk,
  type SimulationSeed,
  type TianyanEntityReview,
  type TianmoDetectedEntity,
  type TianmoEntityAnalysis,
  type TianmoEntityEvidence,
  type TianmoEntityResolution,
  type TransformationReport,
  SeedActorSchema,
  type SeedActor,
} from "./models/simulation-seed.js";

/* ── 去 AI 味引擎（天工 TIANGONG，独立包 @skoob/tiangong） ── */
export * from "@skoob/tiangong";

/**
 * 书的持久化端口 —— 宿主（studio）在启动时接上 PG + 对象存储。
 * 不接就是进程内内存：用例开箱可用，且不会偷偷往磁盘写。
 */
export {
  setBookPersistence, getBookPersistence, hasBookPersistence,
  __resetBookPersistence, onBookFileChanged, type BookFileChange,
} from "./state/book-persistence.js";
// 书内文件的 fs 门面：形状还是 fs，底下是 PG + 对象存储。
export { bookFs, createBookFs, splitBookPath, splitPath, readFile, writeFile, writeFileBinary, readFileBinary, mkdir, readdir, rm, unlink, rename, stat, access, appendFile, cp, type BookFs, type PathSplit } from "./state/book-fs.js";
export {
  type BookPersistence, type BookChapterRecord,
} from "./state/book-persistence.js";

// 剧场 → 影游凝练（纯映射，取数据在调用方）。
export {
  distillTheaterToStoryGraph,
  type DistillInput, type TheaterScene, type TheaterGate, type TheaterAgent,
} from "./interactive-film/distill.js";
export * from "./agent/general/contracts.js";
export { normalizeGeneralInput, upgradeLegacyInput } from "./agent/general/input.js";
export { GeneralAttachmentService, type GeneralAttachment } from "./agent/general/attachments.js";
export { GeneralArtifactService } from "./agent/general/artifacts.js";
export { createGeneralWorkspaceTools, GeneralWorkspaceSchemas, type GeneralWorkspaceTool, type GeneralWorkspaceInput } from "./agent/general/workspace-tools.js";
export { createGeneralServicePreviewTools, GeneralServicePreviewSchemas, type GeneralServicePreviewTool, type GeneralServicePreviewInput } from "./agent/general/service-preview-tools.js";
export { createGeneralSkillReadTools, createGeneralSkillValidationTool, type GeneralSkillPackageRef } from "./agent/general/skill-tools.js";
export { validateSkillPackage, parseSkillPackageManifest, SkillPackageSchema, type SkillPackageInput, type SkillPackageValidation } from "./skills/skill-package.js";
export { createGeneralImageTools, type GeneralImageProvider } from "./agent/general/image-tools.js";
export { inspectGeneralImage, prepareGeneralImage } from "./agent/general/image-codec.js";
export { inspectBrainstormCover, composeBrainstormPoster } from "./media/brainstorm-poster.js";
export { prepareBrainstormPreview } from "./media/brainstorm-preview.js";
export { DocumentError, parseDocument, type ParsedDocument } from "./agent/general/document-parser.js";
export { runGeneralDeconstruction, DeconstructInputSchema, sourceArtifactRefs,
  type DeconstructInput, type GeneralSourceDocument, type GeneralDeconstructionPorts, type DeconstructionTaskRef } from "./agent/general/workflow-adapter.js";
export { buildGeneralPrompt } from "./agent/general/prompt.js";
export { decideToolPolicy, type GeneralToolEffect, type ToolPolicyInput } from "./agent/general/policy.js";
export { createAttachmentTools, createGeneralQuestionTool, generalTextResult, type GeneralCapability } from "./agent/general/tools.js";
export { runGeneralAgentSession, type GeneralRuntimeConfig, type GeneralTurnContext } from "./agent/general/runtime.js";
export { createGeneralContextTransform, type GeneralContextBudget, type GeneralContextCompaction, type GeneralContextSummaryRequest } from "./agent/interaction/general-context.js";
export { generalToolOutcome, generalExecutionMessages, generalWaitingStatus, generalHasArtifactDelivery, generalUserActionFailure } from "./agent/interaction/execution-outcome.js";
export { generalToolDisplay } from "./agent/interaction/tool-display.js";
export { CREATION_TEMPLATE_FILES, CREATION_TEMPLATE_LABELS, CREATION_TEMPLATE_PREFIX, defaultCreationTemplate, readCreationTemplate, readPlatformTemplateOverride, pickSharedSynopsisTemplate } from "./creation-loop/platform-templates.js";
export type { CreationTemplateId } from "./creation-loop/platform-templates.js";
// 写书 agent 的提示词 Skill：意图卡候选书名等由宿主（studio）直接渲染。
export { renderWritingAgentPrompt, renderAgentCardContract, type WritingAgentStep } from "./agents/prompt-skills.js";
export { parseStepSkillSource, getCreationStepSkillMarkdown, getModeSkill } from "./creation-loop/skill-assembly.js";

export * from "./creation-loop/prompt-library.js";

export { CycleBriefSchema, VolumeBriefSchema } from "./tianwang/summary-contract.js";

export { withCostContext, currentCostContext, setCostRecorder, recordCostAttempt, captureGatewayRequestId, type CostContext, type CostRecorder, type CostAttempt, type CostResult } from "./llm/cost-context.js";
export * from "./tianwang/relation-categories.js";
export * from "./tianwang/relation-lexicon.js";

export { unwrapAgentProfile } from "./agents/agent-profile-record.js";
export { digestSimulation, speechesFromActions, packUtterances, parseTranscript, renderDigest, type SimulationDigest, type SimulationDigestLlm, type SimulationDigestOptions, type SimulationUtterance, type DigestItems } from "./creation-loop/simulation-digest.js";
export { overlayFoundationTruth, readFoundationTruth, writeFoundationTruth, isFoundationStepType, foundationTruthPath } from "./creation-loop/foundation-truth.js";
export { stepTypeOwningFile, stepOwningOutputFile, stepOutputWriteDenial, setTruthFileWriteGuard, assertTruthFileWritable } from "./creation-loop/step-output-files.js";

export { chapterFileName, chapterFilePath, chapterTitleSlug, isSafeRelativePath, assertSafeRelativePath } from "./utils/chapter-file.js";
export * from "./tianwang/source-locator.js";
export * from "./creation-loop/source-reference.js";
export { pinSelectedNovelSources, type SelectedNovelSource } from "./creation-loop/source-template-selection.js";
export { materializeCreationFoundation, type CreationFoundationMaterializationInput } from "./creation-loop/foundation-materialize.js";
export { createChapterCheckpoints, planChapterFinalization, applyChapterFinalization, isChapterCommitConflict, type ChapterCheckpoints } from "./creation-loop/chapter-checkpoints.js";

export * from "./agent/delegation/contracts.js";
export * from "./agent/delegation/memory-contracts.js";
export * from "./agent/delegation/session-contracts.js";
export * from "./agent/delegation/native-protocol.js";

export { createExecutionLeasePump, runToolReceiptLifecycle } from "./agent/runtime/durable-lifecycle.js";
export { createRuntimeAgent, executeRuntimeAgent, runRuntimeSession, waitForRuntimeOperation,
  type PreparedRuntimeSession, type RuntimeDomainTurn } from "./agent/runtime/loop.js";
export { createExecutorContextTransform } from "./agent/runtime/executor-assembly.js";
export { continuedAssistantText, runtimeSystemUpdate } from "./agent/runtime/transcript.js";
export { PostgresRuntimeStateStore, MemoryRuntimeStateStore, type RuntimeStateStore } from "./agent/runtime/state-store.js";

export { createNativeModelHost } from "./agent/runtime/model-host.js";
export type { NativeModelHost, NativeModelCallResult, NativeModelBudget, NativeModelBudgetOutcome, NativeModelHostOptions } from "./agent/runtime/model-host.js";

export { resolveNativeRequestOptions, type NativeParentDefaults } from "./agent/runtime/request-options.js";

// 智能体记忆沉淀（仿真收口器 + 角色卡记忆摘要）：docs/product-positioning.md 第三/四节。
export {
  readWorldConsensus,
  recordSimulationMemory,
  distillSimulationRun,
  mergeRunIntoDigest,
  readAgentMemoryDigest,
  renderAgentMemoryDigest,
  digestHeadline,
  digestFromCard,
  agentCardWithMemory,
  agentJourney,
  textSimilarity,
  type AgentJourneyView,
  type AgentMemoryDigest,
  type RecordSimulationMemoryInput,
  type SimulationMemoryResult,
  type EvolveAgentPort,
  type EvolveAvatarPort,
  scoreChapter as scoreDirectorChapter,
  renderDirectorHandbook,
  readDirectorHandbook,
  updateDirectorHandbook,
  type DirectorHandbook,
} from "./agent-memory/index.js";
// 编剧室（多人共创 3b）：轮值主笔、提案、闸门默许通过 / 表决。
export * from "./cocreation/index.js";
export { type AgentRewriteResult, type AgentSkill, renderAgentRewriteInstruction, parseAgentRewrite, mergeRewrittenCard } from "./agents/agent-sync.js";
export { renderSimulationUndercurrent } from "./creation-loop/tianyan-input.js";
// 境界天梯：docs/plans/2026-10-01-remix-and-realm-ladder-design.md 第二节。
export * from "./realm/index.js";

export { canonProfileKey, canonProfileAt, chapterBoundProfile } from "./agent-memory/canon-profile.js";
export { UserMemory } from "./agent-memory/user-memory.js";
export { SoulEngine, type SoulHost, type SoulIdentity } from "./agent-memory/soul.js";
export { readAgentExperience, retainAgentExperience } from "./agent-memory/experience.js";
export {
  defaultSoulEmotion,
  decaySoulEmotion,
  applyEmotionEvent,
  renderSoulEmotionCue,
  consolidateLivingSoulDream,
  withoutUnscopedDream,
  evaluateOocSignal,
  SoulEmotionEventKindSchema,
  SoulEmotionStateSchema,
  SoulDreamingStateSchema,
  type SoulEmotionEventKind,
  type SoulEmotionState,
  type SoulDreamingState,
} from "./agent-memory/soul-living-state.js";
export { SoulBlockConflictError } from "./agent-memory/soul-blocks.js";
export { createSoulSequenceProvider, resolveSoulSequence, type SoulSequenceProvider } from "./agent-memory/soul-sequences.js";
export { mergePersonaWorkAssessment, personaEvidenceHash, projectPersonaWorkEvidence } from "./agent-memory/persona-growth.js";
export { createUserMemoryTools } from "./agent/general/user-memory-tools.js";
export { createRelationshipMemoryTools, relationshipMemoryView } from "./agent/general/relationship-memory-tools.js";
export { createRelationshipTrendTool } from "./agent/general/relationship-trend.js";
export { installGoutoujunshiPackage, readGoutoujunshiPackage } from "./skills/goutoujunshi.js";
export {
  NOVEL_EXPERT_ROLES,
  DECONSTRUCTION_EXPERT_ROLES,
  CHARACTER_DEFAULT_SKILL_IDS,
  DETERMINISTIC_DECONSTRUCTION_MASTER_IDS,
  NOVEL_STEP_TO_EXPERT_ROLE,
  DECONSTRUCTION_STAGE_TO_EXPERT_ROLE,
  type BuiltinExpertRoleSpec,
} from "./creation-experts/rosters.js";
export {
  CREATION_EXPERT_SKILL_LIBRARY,
  creationExpertSkillFiles,
  installCreationExpertSkillLibrary,
  type CreationExpertSkillSpec,
} from "./creation-experts/skill-catalog.js";

export { runCreationStepSession, type CreationStepSessionOptions } from "./creation-loop/step-session.js";
export type { CreationLoopStepRunner } from "./creation-loop/service.js";
export { ProfileReadCache, profileReadCache, invalidateProfileReads, profileDataSourceNamespace, type ProfileCacheScope, type ProfileCacheChange, type ProfileProjection } from './agents/profile-read-cache.js';
export { createProfileRedisCache } from './agents/profile-redis-cache.js';
// Shared Agent media projection for character, production, knowledge, and MCP readers.
export { readAgentMediaLibrary, type AgentMediaLibrary, type AgentMediaView } from "./agent-media/read.js";
export { saveAgentMediaOriginal, recoverAgentMediaOriginal, AgentMediaIndexError, type SaveAgentMediaOriginalInput } from "./agent-media/write.js";
export * from "./agent-media/image-contracts.js";
// Shared media/execution identity contracts used by the Agent media library and voice templates.
export * from "./production/execution-contracts.js";
export * from "./production/image-contracts.js";
export * from "./production/media-contracts.js";
export * from "./production/media-view.js";
export * from "./production/video-catalog.js";
export * from "./production/voice-templates.js";
export * from "./production/source-contracts.js";
export { SkillTaxonomySchema, SkillDirectoryFilterSchema, SkillPresentationSchema, storedSkillPresentation } from "./skills/classification.js";
export * from "./agents/profile-read.js";
export * from "./agent/work-team.js";
