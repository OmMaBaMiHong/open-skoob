import { collectImageModelCatalog } from "./llm/image-model-catalog.js";
import { isRentalVideoService } from "@skoob/core/llm/rental-video-service";
import { readCurrentCharacterProfileForGraph } from "./agent-profile-read.js";
import { observeAgentImageExecution, reconcileAgentImageExecutions } from "./agent-media-jobs.js";
import { createProductionImageProvider } from "./production-image-provider.js";
import { createBookAgentSync } from './book-agent-sync.js';
import { projectCreationGraphOutput } from './creation-graph-projection.js';
import { createProfileRedisCache, profileDataSourceNamespace, invalidateProfileReads, countChapterLength, resolveLengthCountingMode, observeExecutionSpan } from '@skoob/core';
import { startProfileCacheInvalidation } from '@skoob/core/db';
import { projectBookInteraction, retryCreationPendingEffects } from './creation-pending-effects.js';
import { readBookProductionReferences, selectedProductionSources, productionReferenceContext } from "./book-production-references.js";
import { runCreationStepSession, requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";
import { NativeRunnerClient } from "./general-agent/native-runner-client.js";
import { studioProcessRole, runsBackgroundWork, runsPlatformWork } from "./process-role.js";
import { registerDataSourceRoutes } from "./data-source-routes.js";
import { normalizeSimulationMaterial, type SimulationMaterial } from '@skoob/engine-contracts';
import { createGeneralSkillReadTools } from "@skoob/core";
import { deleteCreatedWork, CREATED_WORK_GRAPH_DELETE } from "./created-work-deletion.js";
import { deconstructionCompletedSql, deleteChapterDraft, listChapters, upsertChapter, type ServiceEntry } from "@skoob/core/db";
import { createTianwangNovelSkillAgentTools } from "@skoob/core";
import { executionModel, withExecutionModel, executionModelRequest } from "./execution-model.js";
import { resolveGeneralModel } from "./general-agent/model-selection.js";
import { loadRawConfig, loadUserModelConfigView, normalizeServiceConfig, serviceConfigKey, isTextChatModelId,  isCustomServiceId, filterTextChatModels, modelListCache, rawServiceModelCache, modelListByService, clearUserModelListCache, resolveConfiguredServiceBaseUrl, resolveConfiguredServiceEntry, resolveAgentLLM, resolveCreationLLM, type ServiceConfigEntry } from "./llm/model-resolver.js";
import { BookStatusSchema, type BookStatus } from "@skoob/core";

import { WorkflowHarness, getBookPersistence, needsRoomGate, bookWriters, setTruthFileWriteGuard, stepOutputWriteDenial, type BookConfig, parseGenreProfile } from "@skoob/core";
import { recordSimulationMemory, readWorldConsensus, renderSimulationUndercurrent, renderAgentMemoryDigest, digestFromCard, digestHeadline, agentCardWithMemory, withLlmCallScope, scoreDirectorChapter, renderDirectorHandbook, readDirectorHandbook, updateDirectorHandbook, recordChapterBreakthroughs, readBookRealmLadders, mainLadder, readCharacterRealm } from "@skoob/core";
import { setCostRecorder, setLlmCallSink, setSourceReferencePort, setIntentReviser, materializeCreationFoundation, NOOP_MODEL_ID, getModeSkill } from "@skoob/core";
import { seedVocabulary, refreshVocabulary, parseModelJson, executeEditTransaction, BookWriteLockError } from "@skoob/core";
import { createDeconstructionVocabularyRoutes } from "./deconstruction-vocabulary-routes.js";
import { costRecorder } from "@skoob/core/db";
import type { AgentInteractionBinding } from "@skoob/core/general-agent";
import { registerAdminCostRoutes } from "./admin-cost-routes.js";
import { registerLlmCallLogRoutes } from "./llm-call-log-routes.js";
import { registerMemoryEvalRoutes } from "./memory-eval-routes.js";
import { registerProductionVoiceTemplateRoutes } from "./production-voice-template-routes.js";
import { registerCreativeStyleRoutes } from "./creative-style-routes.js";
import { localH3BaseUrl, localH3Catalog, localH3DefaultBaseUrl, rentalSshEndpoint, rentalVideoForm, testLocalH3Connection } from "./production-h3-candidate.js";
import { registerProductionVideoCatalogRoutes } from "./production-video-catalog.js";
import { registerAgentMediaRoutes } from "./agent-media-routes.js";
import { createMemoryDecisionPort } from "./memory-decision-port.js";
import { setMemoryRuntimePorts } from "@skoob/core";
import { loadCreationTemplateSkills } from "./creation-template-skills.js";
import { createTemplateResourceRoutes } from "./template-resource-routes.js";
import { isTemplateResourceId, parseTemplateResourceId, loadTemplateResourceContext, withSelectedTemplateResources, captureTemplateResourceContexts, captureBookTemplateResourceContexts, type TemplateResourceContext } from "./template-resource-context.js";
import { mountSourceInheritance, ensureSourceStyleGuide, normalizeInheritScope, defaultInheritScope, inheritanceMounts, readNovelSourceSkill } from "./source-style-guide.js";
import { distillStyleAsset, generateDeconstructionStyleAsset, isStyleAssetId, readStyleAssetContent, STYLE_ASSET_SUBTYPE } from "./style-asset.js";
import { configureNovelSources, novelSkillService, readNovelSourceCreationContexts, renderNovelSourceCreationContexts, renderSourceReference, readNovelSourceSelections, findPublishedNovelSources, resolveNovelSourceSkillId } from "./novel-source-service.js";
import { migrateNovelSkillsToLocators } from "./novel-source-migration.js";
import { governBookRelations } from "./deconstruction-relation-projection.js";
import { CloudTemplates, isCloudBook } from "./cloud-templates.js";
import { createCloudSourceReferencePort } from "./cloud-source-reference.js";
import { buildAdaptationLLM } from "./tianmo-adaptation-llm.js";
import { registerFreePlanRoutes } from "./free-plan-routes.js";
import { registerDeconReuseRoutes } from "./decon-reuse-routes.js";
import { registerBookDetailRoute } from "./book-detail-route.js";
import { registerBookUnlockRoutes } from "./book-unlock-routes.js";
import { createDeconShareRoutes } from "./decon-share-routes.js";
import { libraryWorkTemplateRoutes, publishLibraryTextWork } from "./library-work-templates.js";
import { registerAdaptationRoutes } from "./tianmo-adaptation-routes.js";
import { resolvePromptReferences, saveBookPromptReferences, withPromptContext } from "@skoob/core";
import { assertPromptWorkflowOwner, bindWorkflowPromptReferences, selectedPromptReferences } from "./general-agent/prompt-references.js";
import { pickSharedSynopsisTemplate, renderWritingAgentPrompt, TITLE_CANDIDATE_COUNT } from "@skoob/core";
import { createCreationTemplateRoutes } from "./creation-template-routes.js";
import { readBookSourceTemplates, recordBookSourceTemplates, resolveBookTemplateIds, resolveBookChatSources, TEMPLATE_MODE_IDS, normalizeCreationSourceTemplateIds } from "./book-source-template.js";
import { createCreationActivity } from "./creation-activity.js";
import { clientSyncRoutes } from "./client-sync-store.js";
import { desktopDownloadsRoutes } from "./desktop-downloads-route.js";
import { registerClientDownload } from "./client-download.js";
import { reportLoopEventToCloud, startClientSyncRetries } from "./client-sync-uplink.js";
import { currentChapterThinking, currentIntentThinking, thinkingFragments, type ChapterThinkingChunk, type IntentThinkingChunk } from "./chapter-thinking.js";
import { createCreationPreview } from "./creation-preview.js";
import { backgroundQueue } from "./background-queue.js";
import { resolveCreationStrategy, guardSimulationTools, isSimulationMutation } from "./creation-policy.js";
import { isStudioTaskAlive, trackStudioTask, requestStudioTaskCancel } from "./task-store.js";
import { registerAgentJobs } from "./agent-jobs.js";
import { GeneralAgentService } from "./general-agent/service.js";
import { StudioTaskScheduler } from "./task-scheduler.js";
import { createPiSoulRoutes } from "./general-agent/pi-soul-routes.js";
import { createSoulBotMemoryTools } from "./general-agent/soul-memory-tools.js";
import { GeneralWorkTeams } from "./general-agent/work-teams.js";
import { createExpertReportTools } from "./general-agent/expert-report-tools.js";
import { GeneralNovelWorkflowTools } from "./general-agent/workflow-tools.js";
import { continueConfirmedNovelIntent, creationIdentity, GeneralCreationTools, GeneralShortCreationTools, type GeneralShortCreationRequest } from "./general-agent/creation-tools.js";
import { creationNavigationCapability } from "./general-agent/navigation-tools.js";
import { createNovelReferenceRecommendationTool } from "./general-agent/novel-reference-recommendations.js";
import { authorizeGeneralCreation } from "./general-agent/creation-access.js";
import { featureRequirement, featureAccessAllowed } from "./feature-registry.js";
import { loadMembershipSnapshot } from "./membership.js";
import { GeneralExpertTeamTools, authorizeExpertTeam } from "./general-agent/expert-team-tools.js";
import { createChapterReviewTools } from "./general-agent/review-tools.js";
import { DelegationService } from "./agent-delegation/service.js";
import { createGeneralDelegationCapability, observeDelegatedTask, acknowledgeDelegatedTask } from "./agent-delegation/general.js";
import { createBookDelegationTool, acknowledgeBookDelegation } from "./agent-delegation/book.js";
import { MemoryMaintenanceWorker } from "./memory-maintenance-worker.js";
import { createReviewEvidencePort } from "./agent-delegation/review-evidence.js";
import type { ReviewEvidenceExecution, ReviewEvidencePort } from "@skoob/core";
import { DELEGATION_INSTRUCTION, delegationEnabled, nativeModelFromSelected, createDelegationTool } from "./agent-delegation/tools.js";
import { AgentSubtaskStore, SkillLoader } from "@skoob/core/db";
import { createGeneralImageProvider } from "./general-agent/image-service.js";
import { selectedCreativeStyleGuidance } from "./general-agent/creative-style-context.js";
import { syncBuiltinCreativeStyles } from "@skoob/core/db";
import { recognizeGeneralPage } from "./general-agent/vision-service.js";
import { GeneralRunnerClient } from "./general-agent/runner-client.js";
import { GeneralWorkspaceService } from "./general-agent/workspace-service.js";
import { GeneralSkillTrialService } from "./general-agent/skill-trials.js";
import { GeneralSkillAuthoringService } from "./general-agent/skill-authoring.js";
import { GeneralPreviewService, createGeneralPreviewRoutes } from "./general-agent/preview-service.js";
import { GeneralRunningPreviewService } from "./general-agent/running-preview-service.js";
import { readGeneralSkillWorkspace } from "./general-agent/skill-workspace.js";
import { createGeneralImageTools, type GeneralImageProvider } from "@skoob/core";
import { createGeneralAgentRoutes } from "./general-agent/routes.js";
import { loadComposerTemplateContext } from "./general-agent/composer-template-context.js";
import { continueCanonicalBookSession, legacyMessageId, promoteLegacyBookSession, promoteIdleLegacyBookSession, prepareLegacyBookConversation, projectCanonicalBookSession, cancelCanonicalBookSession, recoverCanonicalLegacyJob, appendLegacyBookSessionMessages, syncCanonicalBookHistory } from "./general-agent/legacy-session.js";
import { createSourceInteraction } from "./general-agent/source-interaction.js";
import { createGeneralSimulationCapability, type GeneralSimulationInput } from "./general-agent/simulation-tools.js";
import { GeneralAgentError, GeneralAgentStore, claimGeneralCreationExecution, readUser, readSourceRow } from "@skoob/core/db";
import { BoundedSseWriter } from "./sse-writer.js";
import { sharedWorkbenchEventHub } from "./workbench-event-hub.js";
import { BookEventRelay } from "./book-event-relay.js";
import { workbenchCursor } from "@skoob/core/db";
import { assertAssetAccessForUser, assetAccessGate, graphAccessGate, agentAccessGate, visibleTemplateIds, assertGraphAccessForUser, assertAgentAccessForUser, resolveBookGraphReference, ownsBookGraphForUser, bindCloudAgentReader } from "./resource-access.js";
import { listPublicBookTemplates, publicUploadedTemplateGroup } from "./public-uploaded-templates.js";
import { apiCacheDefaults, createCatalogResponseCache, invalidateCatalogResponseCache } from "./catalog-response-cache.js";
import { requireFeature, featureAllowedForRequest, featureAllowedInContext } from "./auth-context.js";
import { labelGatewayModels } from "./gateway-model-labels.js";
import { Hono } from "hono";
import { uploadStore } from "./tianwang-source-routes.js";
import { saveModelConfigChecked, ModelRouteRejected } from "./model-config-write.js";
import { TianmoServiceCheckpointSchema, TianmoFictionalizer, TianmoFictionalizerLLMAgent, readLatestTrendSnapshot, InspirationRewriter } from "@skoob/tianmo";
import { HTTPException } from "hono/http-exception";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { serve } from "@hono/node-server";
import { createHash, randomUUID } from "node:crypto";
import { setupTianmoBrainstormConsumer } from "./tianmo-brainstorm.js";
import {
  StateManager,
  setBookLockBackend,
  generateImageFromPrompt,
  resolveCoverGenerationRequest,
  effectiveModelConfig,
  PipelineRunner,
  createLLMClient,
  createLogger,
  createInteractionToolsFromDeps,
  computeAnalytics,
  loadProjectConfig,
  loadProjectSession,
  processProjectInteractionRequest,
  resolveSessionActiveBook,
  listBookSessions,
  loadBookSession,
  appendManualSessionMessages,
  appendTranscriptEvent,
  nextTranscriptSeq,
  createAndPersistBookSession,
  renameBookSession,
  deleteBookSession,
  migrateBookSession,
  SessionAlreadyMigratedError,
  abortAgentSession,
  runAgentSession,
  resolveServicePreset,
  resolveServiceProviderFamily,
  resolveServiceModelsBaseUrl,
  guessServiceFromBaseUrl,
  resolveServiceModel,
  resolveRequestCapabilities,
  listModelsForService,
  isApiKeyOptionalForEndpoint,
  getAllEndpoints,
  probeModelsFromUpstream,
  fetchWithProxy,
  chatCompletion,
  buildExportArtifact, EmptyNovelExportError,
  buildShortStoryExport,
  evaluateBookQuality,
  ConsolidatorAgent,
  DetectionConfigSchema,
  ResearchSearchConfigSchema,
  GLOBAL_ENV_PATH,
  COVER_PROVIDER_PRESETS,
  openPlayGraphFor,
  setPlayGraphPersistence,
  setBookPersistence,
  PlayStore,
  buildPlayEntityImagePrompt,
  buildPlaySceneImagePrompt,
  generatePlayImage,
  readPlayImageManifest,
  readPlayImageSettings,
  writePlayImageSettings,
  type PlayImageSettings,
  coverSecretKey,
  resolveCoverProviderPreset,
  SessionKindSchema,
  isExplicitWriteChapterCommand,
  isUsablePlayInitialScene,
  isWriteNextInstruction,
  normalizeActionSource as normalizeCoreActionSource,
  normalizeActionPayload as normalizeCoreActionPayload,
  normalizePlayMode as normalizeCorePlayMode,
  normalizeRequestedIntent as normalizeCoreRequestedIntent,
  normalizeSkillIdList as normalizeCoreSkillIdList,
  inferLanguage,
  createSkillRegistry,
  loadConfiguredCapabilitySkills,
  CapabilitySkillManifestSchema,
  SkillDirectoryFilterSchema,
  storedSkillPresentation,
  parseSkillManifest,
  CreationCycleAgent,
  CreationFoundationAgent,
  getBuiltinPrompt,
  listBuiltinPromptPacks,
  listBuiltinPrompts,
  loadPromptPackPrompt,
  promptOverridePath,
  toPosixPath,
  type ActionPayload,
  type ActionSource,
  type BuiltinPrompt,
  type CapabilitySkillManifest,
  createGenerateCoverTool,
  createInteractiveFilmCreationTool,
  createPlayStartTool,
  createShortFictionRunTool,
  createTranslationCreateTool,
  createDraftStructureTool,
  createConnectChoiceTool,
  createRemoveNodeTool,
  loadTranslationManifest,
  filmLLMDepsFromClient,
  loadStoryGraph,
  // 短篇小说：管线复用 + 卡司提取 + 仿真投影 + 推演轮次常量。
  runShortFictionProduction,
  ShortFictionCastAgent,
  toSimulationConfig,
  SHORT_CREATION_ROUNDS,
  type ShortFictionBatchDraft,
  type ShortFictionSalesPackage,
  type NodeImageDeps,
  type ResolvedModel,
  type PipelineConfig,
  type PlayMode,
  type ProjectConfig,
  type LogSink,
  type LogEntry,
  type RequestedIntent,
  type SessionKind,
  type AgentSessionAttachment,
  type CreationFoundationPort,
  normalizeCreationStrategy,
  usesOrchestration,
  usesSimulation,
  type CharacterKind,
  type ChapterMeta,
  type WorldviewFoundationOutput,
  type TitleSynopsisFoundationOutput,
  type OutlineFoundationOutput,
  type CharacterFoundationOutput,
  type WorkflowSnapshot,
  type WorkflowSnapshotOptions,
  workflowSnapshotView,
  creationStepLabel,
  registerSimulationHooks,
  registerAgentSync,
  normalizeAgentRecord,
  agentProfileExtra,
  SimulationDisabledError,
  AgentSync,
  type AgentGraphSync,
  resolveBookProfileUid,
  digestSimulation,
  speechesFromActions,
  type SimulationUtterance,
  relationLexicon, relationLexiconEntries, RELATION_GOVERNANCE_VERSION, chapterFilePath, chapterFileName,
} from "@skoob/core";
import { createTianwangRetrieval, queryGraphRAG, renderGraphRagHits, ingestChunks, type GraphRagDeps } from "@skoob/tianwang";
import { createNovelPipelineTools } from "./novel-pipeline-tools.js";
import { createWebResearchPort, createWebSearchTools } from "./web-search-tools.js";
import { getTianmoSettings } from "./tianmo-settings.js";

// pi-agent-core 0.84.1:Agent 流式循环需要默认 streamFn。skoob 用自己的 LLM 网关
// (chatCompletion 非流式一次产完)实现——单条 assistant 消息事件流;模型/密钥
// 按书确认时选的模型动态解析(与 foundation/cycle 同路径),缺省项目默认。
import { MemoryDB, loadNarrativeMemorySeed, loadCurrentStateFacts, getMemoryRuntimePorts } from "@skoob/core";
import type { Fact } from "@skoob/core";
import { createFactSuppressionLedger, createKeyedSerializer, syncFactsFromAuthority } from "./fact-conflict-watch.js";
import { branchSourceCastIntoBook, inheritSourceRealmLadder, linkPrototype } from "./remix-branches.js";
import { adoptBook, createCreationLoopRuntime, creationLoopId, advanceInBackground, readAutoRun, recoverStoryProjections, writeConfirmedOutputsToStory, claimReview, releaseReview, registerBookTemplateEngine, registerLoopSimulationHooksInstaller, type CreationCyclePort } from "./creation-loop-routes.js";
import { backupManuscript } from "./manuscript-backup.js";
import { createTianyanEngine, Neo4jService, simulationProfilesDirectory, type TianyanEngine } from "@skoob/tianyan";
import { TIANYAN_ROUNDS, STAGE_PLATFORMS, STAGE_PLATFORM_OPTIONS, STAGE_ROUNDS, serializeAlgorithmConfig } from "@skoob/tianyan";
import { getDirectionById, pickRandomDirections } from "@skoob/tianyan";
import {  classifyAgentType, agentTypeLabel, AGENT_TYPE_DEFS } from "@skoob/tianyan";
import { renderCreationStepOutput } from "@skoob/tianyan";
import { buildOntologyMessage, buildSimConfigMessage, buildWorldviewAggregateMessage } from "@skoob/tianyan";
import { registerSettingsLibrary, registerPlatformLibrary, registerDeconstructionAssets, linkKnowledgeGraph } from "@skoob/tianyan";
import { persistDeconstructionRecord } from "./deconstruction-record.js";
import { getRuntimeContext } from "./runtime-context.js";
import { readCoverKey, coverUrl, coverFilePath, pgBookLockBackend, listCatalog, catalogCounts, isCatalogEnabled, markDeconstruction, getReadyBook, recordUsage, query, queryStrict, listReuseGrantsByUser, listHotboardSubscriptions, listLatestSuccessfulTianmoRuns, listBookListPage } from "@skoob/core/db";
import { registerAsset, putAssetContent, getCachedAssets, getCachedContent, loadAssetCache } from "@skoob/core/db";
import { BUILTIN_CAPABILITY_SKILLS, DECONSTRUCTION_STAGE_TO_EXPERT_ROLE, installCreationExpertSkillLibrary, installGoutoujunshiPackage, NOVEL_STEP_TO_EXPERT_ROLE } from "@skoob/core";
import { SkillAssetIdsSchema, skillCatalogGroup, type SkillCatalogGroup } from "@skoob/engine-contracts";
// 每人自己的偏好与自动创作任务（替代 .skoob 下三个全局 json）。
import {
  listUserCredentials,
  readPreference, mergePreference, listPreferences, readUserModelConfig,
  listFactoryTasks, readFactoryTask, createFactoryTask, updateFactoryTask,
  editFactoryTask, deleteFactoryTask, type FactoryTaskPatch,
} from "@skoob/core/db";
// 天衍仿真运行：按人取「最近一次推演」，不再扫全盘按 mtime 挑（那会跨用户）。
import {
  beginTianyanRun, saveTianyanRun, latestTianyanRun, canReadTianyanRun,
} from "@skoob/core/db";
// 短篇小说：元数据进 PG（short_story 表），正文在数据目录 shorts/<story_id>/。
import {
  createShortStory, updateShortStoryProgress, finishShortStory,
  listShortStories, listShortStoryCards, getShortStory, deleteShortStory,
} from "@skoob/core/db";
// 会话归属门禁：按 id 直连的会话路由也要验主人，不能只靠列表按人过滤。
import { canReadAgentSession, associateBookWithBrainstormCard } from "@skoob/core/db";
// 拆书状态机：模板户口从开工就有，每一关推进一次，判失败必须说清在哪一关。
import {
  beginDeconstruction, seedDeconstructionMasters, seedBuiltinExpertTeams, isDeconstructionStateEnabled,
  backfillBookExpertTeamAssets,
} from "@skoob/core/db";
import { registerTranslationAndStoryGraphRoutes } from "./translation-story-routes.js";
import { registerSimulationTheaterRoutes } from "./simulation-theater/routes.js";
import { GeneralTheaterService } from "./general-agent/theater.js";
import { registerTianmoScanRoutes } from "./tianmo-scan-routes.js";
import { registerTianmoModelEvalRoutes } from "./tianmo-model-eval-routes.js";
import { predefinedBountyBooks, seedPredefinedBounties } from "./predefined-book-bounty.js";
import { registerTemplateCardRoutes } from "./template-card-routes.js";
import { registerAgentTemplateReadRoutes } from "./agent-template-routes.js";
import { registerPersonaDirectory, loadPersonaContext } from "./persona-directory.js";
import { listTemplateBounties, registerTemplateBountyRoutes } from "./template-bounty.js";
import { registerRewardCampaignRoutes, REWARD_CAMPAIGNS_PATH } from "./reward-campaigns.js";
import { rewardStrategyOf } from "./template-reward-strategy.js";
import { readTemplateResource } from "./template-resource-store.js";
// 互动影游：列表与创建（读图/校验/导出在 translation-story-routes.ts）。
import { registerInteractiveFilmRoutes } from "./interactive-film-routes.js";
import { createKbService } from "./kb-service.js";
import { listDeconstructionStates } from "./deconstruction-view.js";
import { ASSET_LICENSE_TAG_VALUES, genreDisplayTags } from "./deconstruction-labels.js";
import { createNovelKbTools } from "@skoob/core";
import { PgWorkflowEventStore } from "@skoob/core";
import {
  canWrite, forkAsset, isAssetRegistryEnabled, requirePool, assertDatabaseReady,
  readPlayGraph, writePlayGraph, listResumableDeconstructions,
} from "@skoob/core/db";
// 智能体名册（PG）：画像的唯一真相源。agent_cards.json 已于 Phase 1.5 停写。
import { upsertAgent, bindAgentToBook, listBookCast, listAgents, getAgent, agentUid, readBook, readBookChapterCatalogMode, writeBookChapterCatalogMode, readBookCreationThinking, writeBookCreationThinking } from "@skoob/core/db";
import type { AgentRecord } from "@skoob/core/db";
import { projectAgentRecordToGraph } from "./agent-profile-projection.js";
import { createBookGraphCallbacks, type BookGraphCallbackOptions } from "./book-graph-callbacks.js";
import type { CharacterCard } from "@skoob/core";

/**
 * PG 名册记录 → `CharacterCard` 形状。
 *
 * 天衍引擎的模板匹配与画像 RAG 索引都吃这个形状（原来由 SQLite 的
 * `AgentCardStore` 提供）。Phase 2.5 换成 PG 之后，只需在边界上投影一次，
 * 引擎与 RAG 那边的代码不用动。
 */
function toCharacterCard(a: AgentRecord): CharacterCard {
  return {
    id: a.uid,
    name: a.name,
    kind: a.kind as CharacterCard["kind"],
    persona: a.persona,
    bio: a.bio,
    ...(a.agentType ? { agentType: a.agentType } : {}),
    plotParticipation: a.plotWeight,
    tags: a.flowTags,
    origin: a.origin,
    status: a.status === "archived" ? "draft" : a.status,
    ...(a.parentUid ? { parentId: a.parentUid } : {}),
    ...(a.fromTemplate ? { fromTemplate: a.fromTemplate } : {}),
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}
// 聊天消息（Phase 2）：一条消息一行，替代「每轮写进本书每一个会话」。
import { ensureChatSession, appendChatMessage, appendChatMessages } from "@skoob/core/db";
import { createTianyanRoutes } from "./tianyan-routes.js";
import { createUserRoutes, resolveSub2apiUrl, syncAuthUser } from "./user-routes.js";
import { registerCredentialRoutes, resolveSelectedGatewayKey } from "./credential-routes.js";
import { registerAdminPlatformRoutes } from "./admin-platform-routes.js";
import { registerCoverRoutes } from "./cover-routes.js";
import { registerCoverStudioRoutes, createAutomaticBrainstormCover } from "./cover-studio-routes.js";
import {
  installCredentialResolver, currentUserSecrets, currentUserServiceKeys,
  saveCurrentUserSecret, deleteCurrentUserSecret, currentUserCredentialSummaries,
  type SecretsView,
} from "./credential-adapter.js";
import { createContentCatalogRoutes } from "./content-catalog.js";
import { createTianwangLibraryRoutes } from "./tianwang-library.js";
import { registerBookMemberRoutes } from "./book-member-routes.js";
import { createWritersRoom, registerWritersRoomRoutes, type WritersRoom } from "./writers-room.js";
import { createBookBranches, registerBookBranchRoutes } from "./book-branches.js";
import { createBookConsensus, registerBookConsensusRoutes } from "./book-consensus.js";
import { createUserAgentRoutes, loadUserAgentForInjection, buildUserAgentContextBlock, bookAvatarSimConfigs, avatarAsCard } from "./user-agent.js";
import { createOfficialPersonaRoutes, resolveOfficialPersona } from "./official-personas.js";
import { createModelThinkingRoutes, startModelThinkingSettingSync } from "./model-thinking-settings.js";
import { createSimulationSettingsRoutes, startSimulationSettingSync } from "./simulation-settings.js";
import { chapterChunksMatchBody, startBookContentSync, type BookContentSync } from "./book-content-sync.js";
import { BookContentProjectionStore } from "@skoob/core/db";
import { getPlatformConfig as readPlatformKv, setPlatformConfig as writePlatformKv } from "@skoob/core/db";
import { platformOwnerId } from "./platform-identity.js";
import { resolveCurrentUserLLM } from "./user-llm.js";
import { createDeAiRoutes } from "./deai-routes.js";
import { extractForeshadows, harvestOutlinePaths, mergeArtifactsIntoTrajectory, carryOverBoard } from "@skoob/tianyan";
import {
  buildTianyanConfigFiles,
  parseActivationConfig,
  parseAgentConfigs,
  parseProjectConfig,
} from "./tianyan-config-files.js";
import { effectiveAlgorithmConfig, parseAlgorithmConfig, simulationEnabled } from "@skoob/tianyan";
import { getPlatformConfig } from "@skoob/tianyan";
import { createStudioLlmGateway } from "./studio-llm-gateway.js";
// 书稿读写统一走 core 的 fs 门面：books/<id>/… 进真相源（PG + 对象存储），其余路径照走本机 fs。
// 以前这里直接用 node:fs，编排生成的章节写进了服务器本地盘，修订/编辑写进对象存储，两份各说各话（2026-09-24）。
import { access, appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "@skoob/core";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm as rmWorkingTree, readFile as readFileRaw } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { isSafeBookId } from "./safety.js";
import { ApiError } from "./errors.js";
import { attachmentDisposition, safeFileName } from "./download-zip.js";
import { relayModelError } from "./relay-model-error.js";
import { buildStudioBookConfig, latestBookIntentReceipt, normalizeBookCreationMode, studioBookLengthPatch } from "./book-create.js";
import {
  deleteStudioTaskSnapshot,
  loadStudioTaskSnapshot,
  saveStudioTaskSnapshot,
  type StudioTaskSnapshot,
} from "./task-store.js";
import { TIANWANG_CATALOG } from "../data/tianwang-catalog.js";
import { createEngineRoutes } from "./engine-routes.js";
import { createMcpRoutes } from "./mcp-routes.js";
import { createCloudMotherInstaller, createTemplateContributionRoutes } from "./template-contributions.js";
import { CLOUD_MOTHER_LOCAL_PREFIX, readInstalledCloudMother } from "./template-contribution-reference.js";
import { createStudioTianmoRuntime, type StudioTianmoRuntime } from "./tianmo-runtime.js";
import { createStudioHotboardRuntime, type StudioHotboardRuntime } from "./hotboard-runtime.js";
import { createStudioTianwangRuntime, type StudioTianwangRuntime } from "./tianwang-runtime.js";
import { tianwangSourceWriter } from "./tianwang-source-io.js";
import { resolveChatNovelSource } from "./chat-novel-source.js";
import { listSources, readBookFileSnapshot, renameBook, canSpectateBook, canWriteBook, bookRole, bookOwnerId, isBookOwner, listBookAvatars, listRoutePurposes, listLlmProviders,
  listSubscribed, listCapabilities, subscribeCapability, unsubscribeCapability, subscribeBuiltins,
  upsertCapability, syncBuiltinCapability, deleteCapability, publishCapability, unpublishCapability, readCapabilityFile,
  archiveCapabilityContent, findCapabilityBySlug } from "@skoob/core/db";
import { createBookPersistence } from "./book-persistence-adapter.js";
import { distillBookToStoryGraph } from "./theater-distill.js";
import type { Context, MiddlewareHandler } from "hono";
import { isMemberRequest, isAdminRequest, platformAdminOnly, identityOf, identityMiddleware, currentIdentity, runAsUser, sseIdentityOf, installSub2apiResolver, installLoginHook, isPlatformTokenAdmin, hasAnyPlatformSkoobPermission } from "./auth-context.js";
import { resolveCloudOrigin, resolveStudioDataRoot } from "./runtime-env.js";
import { createLocalLoginBootstrap, isLocalRuntime, stopLocalRuntime, syncModelSelectionFromCloud } from "./local-runtime.js";
import { syncGatewayKeys } from "./gateway-sync.js";
import { cloudOrigin, localCloudProxy, registerCloudOriginRoute } from "./local-cloud-proxy.js";
import { createBookContinuationRoutes } from "./book-continuation.js";
import { assertBookExecutionWritable, readBookExecutionTransfer } from "@skoob/core/db";
import { createBookCloudBackupRoutes } from "./book-cloud-backup.js";

// -- Studio server language (read per request from the project config's `language`) --

type StudioLanguage = "zh" | "en";

/**
 * 持久化到 book.json 的长篇编排/流水线状态(刷新可恢复,不丢任务)。
 *
 * 统一架构:建书意图(草稿)生成时建书并落 `pending`(意图确认界面,状态在书);
 * 确认动作(流水线+工作流 start+advance)后跟随 workflow snapshot
 * (starting/running/awaiting_review/paused/completed/error);流水线失败落
 * `error`(不降级直出),可重试;取消落 `rejected`(草稿保留,用户自己删)。
 * `pending` 之外的非终态禁止再起新流水线(幂等防双发)。
 */
/** Neo4j 配置解析:环境变量(优先) → 项目 skoob.json(随项目提交,启动即完好) → 默认值。 */
function resolveNeo4jConfig(currentConfig: { neo4j?: { uri?: string; user?: string; password?: string } }): { uri: string; user: string; password: string } {
  const rawUri = process.env.SKOOB_NEO4J_URI ?? process.env.NEO4J_URI ?? currentConfig.neo4j?.uri ?? "bolt://127.0.0.1:7687";
  return {
    // localhost 可能解析成 IPv6 ::1,而 Neo4j 常只听 IPv4 127.0.0.1;统一规范避免连接失败。
    uri: rawUri.replace(/^bolt:\/\/localhost(?=:|\/|$)/, "bolt://127.0.0.1"),
    user: process.env.SKOOB_NEO4J_USER ?? process.env.NEO4J_USER ?? currentConfig.neo4j?.user ?? "neo4j",
    password: process.env.SKOOB_NEO4J_PASSWORD ?? process.env.NEO4J_PASSWORD ?? currentConfig.neo4j?.password ?? "",
  };
}

interface PersistedCreationLoop {
  readonly loopId: string;
  readonly thinking?: boolean;
  readonly status: "pending" | "starting" | "running" | "awaiting_review" | "paused" | "completed" | "error" | "rejected" | "cancelled" | "stopped";
  /** 天衍流水线阶段:running=推演中,done=已完成,error=失败。 */
  readonly pipelineState?: "running" | "done" | "error";
  /** 确认时选的策略:fast=快速直出(免费);simulate=长篇小说·世界模拟引擎(会员)。 */
  readonly strategy?: "fast" | "simulate";
  /** 仅暂存未完成的确认启动模型；越过首个确认门后清除，不绑定整本书。 */
  readonly service?: string;
  readonly model?: string;
  /** 仅在已确认任务尚未越过首个确认门时暂存；完成启动后清除。 */
  readonly initializationModelPending?: boolean;
  readonly sessionId?: string;
  /** 意图/确认指令(失败重试时复用)。 */
  readonly instruction?: string;
  readonly promptRefs?: ReturnType<typeof selectedPromptReferences>;
  readonly approvalPolicy?: "review" | "auto";
  readonly error?: string;
  readonly updatedAt: number;
}

function normalizePersistedLoopStatus(status: string): PersistedCreationLoop["status"] {
  switch (status) {
    case "succeeded":
      return "completed";
    case "failed":
      return "error";
    case "queued":
      return "starting";
    default:
      return status === "pending"
        || status === "starting"
        || status === "running"
        || status === "awaiting_review"
        || status === "paused"
        || status === "completed"
        || status === "stopped"
        || status === "error"
        || status === "rejected"
        || status === "cancelled"
        || status === "stopped"
        ? (status as PersistedCreationLoop["status"])
        : "running";
  }
}

/** 非终态(意图待确认/流水线/循环仍在进行):再次确认必须幂等复用,禁止双发。 */
function isNonTerminalCreationLoop(status: PersistedCreationLoop["status"] | undefined): boolean {
  return status === "pending"
    || status === "starting"
    || status === "running"
    || status === "awaiting_review"
    || status === "paused";
}

/**
 * 会员判断 —— **按请求**，不按进程。
 *
 * 原来它读 `.skoob/client-auth.json`：整个后端只有一个「当前登录用户」，
 * 两个浏览器打同一个后端就共享同一个身份。现在身份从请求头来
 * （Authorization + X-Skoob-User），会员状态查 app_user。
 *
 * 会员锁只挡「编排」档位：fast（普通长篇，免费）不校验。
 */
async function isMemberUser(c: Context): Promise<boolean> {
  return isMemberRequest(c);
}

/** 天衍流水线失败写回会话的错误 exec(展示层;状态仍以 book.json 为准)。 */
function creationLoopFailedExec(message: string): CollectedToolExec {
  return {
    id: `creation-loop-failed-${Date.now()}`,
    tool: "creation_loop_failed",
    agent: "creation-loop",
    label: "天衍流水线",
    status: "error",
    error: message,
    startedAt: Date.now(),
    completedAt: Date.now(),
  };
}

/** 七步步骤产出写回会话的 exec(渲染层;状态仍以 book.json 为准)。 */
/**
 * 步骤产出 → 书内落盘文件路径(前端文件标签 → 右侧核心文件区展开)。
 * 对应基础产物投影与 persistCycleChapter 保存的文件。
 */
function stepOutputFilesFor(stepId: string, output: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
  const base = stepId.split("-")[0] ?? stepId;
  const files: string[] = [];
  const readString = (value: unknown): string =>
    typeof value === "string" && value.trim() ? value.trim() : "";
  if (base === "worldview") {
    if (readString(output.storyFrame)) files.push("outline/story_frame.md");
    if (readString(output.bookRules)) files.push("book_rules.md");
  } else if (base === "title_synopsis") {
    if (readString(output.title) || readString(output.synopsis)) files.push("synopsis.md");
  } else if (base === "outline") {
    if (readString(output.volumeMap)) files.push("outline/volume_map.md");
    if (readString(output.pendingHooks)) files.push("pending_hooks.md");
  } else if (base === "character" && Array.isArray(output.roles)) {
    for (const role of output.roles) {
      if (!role || typeof role !== "object") continue;
      const record = role as Readonly<Record<string, unknown>>;
      const name = readString(record.name);
      const content = readString(record.content);
      if (!name || !content) continue;
      const tier = readString(record.tier);
      const dir = tier === "minor" ? "次要角色" : "主要角色";
      files.push(`roles/${dir}/${name}.md`);
    }
  } else if (base === "chapter_plan") {
    files.push("outline/cycle_plan.md");
  } else if (base === "chapter_write") {
    const chapterNumber = /^chapter_write-(\d+)$/.exec(stepId)?.[1] ?? readString(output.chapterNumber);
    const title = readString(output.title) || (chapterNumber ? `第${chapterNumber}章` : "");
    if (chapterNumber && title) {
        files.push(chapterFilePath(Number(chapterNumber), title));
    }
  }
  return files;
}

function creationStepOutputExec(stepId: string, result?: string, files?: ReadonlyArray<string>): CollectedToolExec {
  // 七步中文名唯一真相源(core creationStepLabel——服务端消息默认中文)。
  const base = stepId.split("-")[0] ?? stepId;
  return {
    id: `creation-step-output-${stepId}-${Date.now()}`,
    tool: "creation_step_output",
    agent: "creation-loop",
    label: creationStepLabel(base),
    status: "completed",
    startedAt: Date.now(),
    completedAt: Date.now(),
    // 产出内容塞进 result(前端仅在「查看内容」折叠里可选展开,默认不刷正文)。
    ...(result ? { result } : {}),
    // 产出消息卡:标记可确认 + 书内落盘文件路径(核心文件区)。
    // files 必须与 stepId/reviewable 合并进同一个 args——之前这里单独 spread
    // {args:{files}} 再被下一行 args 覆盖,files 丢了,前端永远看不到文件链接。
    args: {
      stepId,
      reviewable: true,
      ...(files && files.length > 0 ? { files } : {}),
    },
  };
}

/** 把步骤产出(output)渲染为可读文本(字符串字段 + 结构化字段 JSON)。 */

function normalizeStudioLanguage(value: unknown): StudioLanguage {
  return value === "en" ? "en" : "zh";
}

function pick(lang: StudioLanguage, zh: string, en: string): string {
  return lang === "en" ? en : zh;
}

// -- Pipeline stage definitions per agent type --

interface BilingualLabel {
  readonly zh: string;
  readonly en: string;
}

const PIPELINE_STAGES: Record<string, ReadonlyArray<BilingualLabel>> = {
  writer: [
    { zh: "准备章节输入", en: "Prepare chapter input" },
    { zh: "撰写章节草稿", en: "Write chapter draft" },
    { zh: "落盘最终章节", en: "Save final chapter" },
    { zh: "生成最终真相文件", en: "Generate final truth files" },
    { zh: "校验真相文件变更", en: "Validate truth file changes" },
    { zh: "同步记忆索引", en: "Sync memory index" },
    { zh: "更新章节索引与快照", en: "Update chapter index and snapshot" },
  ],
  architect: [
    { zh: "生成基础设定", en: "Generate foundation" },
    { zh: "保存书籍配置", en: "Save book config" },
    { zh: "写入基础设定文件", en: "Write foundation files" },
    { zh: "初始化控制文档", en: "Initialize control documents" },
    { zh: "创建初始快照", en: "Create initial snapshot" },
  ],
  reviser: [
    { zh: "加载修订上下文", en: "Load revision context" },
    { zh: "修订章节", en: "Revise chapter" },
    { zh: "落盘修订结果", en: "Save revision result" },
    { zh: "更新索引与快照", en: "Update index and snapshot" },
  ],
  auditor: [{ zh: "审计章节", en: "Audit chapter" }],
};

function pipelineStages(agent: string, lang: StudioLanguage = "zh"): string[] | undefined {
  return PIPELINE_STAGES[agent]?.map((stage) => pick(lang, stage.zh, stage.en));
}


const AGENT_LABELS: Record<string, BilingualLabel> = {
  architect: { zh: "建书", en: "Book setup" },
  writer: { zh: "写作", en: "Writing" },
  auditor: { zh: "审计", en: "Audit" },
  reviser: { zh: "修订", en: "Revision" },
  exporter: { zh: "导出", en: "Export" },
};
const TOOL_LABELS: Record<string, BilingualLabel> = {
  read: { zh: "读取文件", en: "Read file" },
  edit: { zh: "编辑文件", en: "Edit file" },
  grep: { zh: "搜索", en: "Search" },
  ls: { zh: "列目录", en: "List directory" },
  propose_action: { zh: "确认动作", en: "Confirm action" },
  short_fiction_run: { zh: "短篇生产", en: "Short fiction" },
  interactive_film_create: { zh: "互动影游", en: "Interactive film" },
  translation_create: { zh: "翻译项目", en: "Translation" },
  generate_cover: { zh: "生成封面", en: "Cover generation" },
  play_edit: { zh: "编辑互动世界", en: "Edit interactive world" },
  play_start: { zh: "启动互动世界", en: "Start interactive world" },
  play_revise: { zh: "重做互动回合", en: "Redo interactive turn" },
  play_step: { zh: "推进互动世界", en: "Advance interactive world" },
};

function resolveToolLabel(tool: string, agent?: string, lang: StudioLanguage = "zh"): string {
  if (tool === "sub_agent" && agent) {
    const label = AGENT_LABELS[agent];
    return label ? pick(lang, label.zh, label.en) : agent;
  }
  const label = TOOL_LABELS[tool];
  return label ? pick(lang, label.zh, label.en) : tool;
}

function formatTaskElapsed(ms: number, lang: StudioLanguage): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return pick(lang, `${seconds} 秒`, `${seconds}s`);
  return pick(lang, `${minutes} 分 ${seconds} 秒`, `${minutes}m ${seconds}s`);
}

/**
 * 把正在后台运行的生产任务状态渲染成一段系统提示词附录，注入聊天 agent 的上下文。
 * 没有这段信息时，用户在任务运行期间问"在写吗"，agent 会答"没有任务在运行"。
 */
function buildRunningTaskContextBlock(task: StudioTaskSnapshot, lang: StudioLanguage): string {
  const exec = task.execution;
  const elapsed = formatTaskElapsed(Date.now() - exec.startedAt, lang);
  const status = exec.status === "processing"
    ? pick(lang, "处理中", "processing")
    : pick(lang, "运行中", "running");
  const logsTail = (exec.logs ?? []).slice(-3);
  const logsBlock = logsTail.length > 0
    ? `\n${pick(lang, "- 最近日志：", "- Recent logs:")}\n${logsTail.map((line) => `  - ${line}`).join("\n")}`
    : "";
  return pick(
    lang,
    [
      "## 后台任务状态",
      "本会话有一个正在后台运行的生产任务：",
      `- 任务：${exec.label}（${exec.tool}）`,
      `- 状态：${status}`,
      `- 已运行：${elapsed}${logsBlock}`,
      "该任务在后台独立运行，本轮对话不会打断它。用户询问任务进展时，基于以上信息如实回答。不要再次发起同类生产任务，也不要声称没有任务在运行。生产类工具已临时不可用，任务结束后恢复。",
    ].join("\n"),
    [
      "## Background task status",
      "A production task is currently running in the background of this session:",
      `- Task: ${exec.label} (${exec.tool})`,
      `- Status: ${status}`,
      `- Elapsed: ${elapsed}${logsBlock}`,
      "The task runs independently in the background; this chat turn does not interrupt it. When the user asks about its progress, answer truthfully from the information above. Do not start another production task of the same kind, and do not claim that no task is running. Production tools are temporarily unavailable and will be restored when the task finishes.",
    ].join("\n"),
  );
}

function summarizeResult(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 2000);
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    if (typeof r.content === "string") return r.content.slice(0, 2000);
    if (typeof r.text === "string") return r.text.slice(0, 2000);
  }
  return String(result).slice(0, 2000);
}

function compareServiceListItems(
  left: { readonly service: string },
  right: { readonly service: string },
): number {
  const priority = ["kkaiapi", "openrouter", "newapi", "siliconcloud"];
  const leftPriority = priority.indexOf(left.service);
  const rightPriority = priority.indexOf(right.service);
  if (leftPriority !== -1 || rightPriority !== -1) {
    return (leftPriority === -1 ? 999 : leftPriority) - (rightPriority === -1 ? 999 : rightPriority);
  }
  return 0;
}







function isHeaderSafeApiKey(value: string): boolean {
  if (!value) return true;
  return /^[\x21-\x7E]+$/.test(value);
}

const SERVICE_MODELS_PROBE_TIMEOUT_MS = 4_000;
const SERVICE_CHAT_PROBE_TIMEOUT_MS = 8_000;
// Hard ceiling for the whole /doctor connectivity probe (models + chat fallback
// loop) so the diagnostics page never spins on a slow/rate-limited upstream.
const DOCTOR_LLM_PROBE_BUDGET_MS = 9_000;
const MAX_DISCOVERED_MODELS_TO_PING = 2;
const MAX_GENERIC_FALLBACK_MODELS_TO_PING = 2;

function normalizeApiBookId(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new ApiError(400, "INVALID_BOOK_ID", `${fieldName} must be a string`);
  }
  const bookId = value.trim();
  if (!bookId) {
    throw new ApiError(400, "INVALID_BOOK_ID", `${fieldName} cannot be blank`);
  }
  if (!isSafeBookId(bookId)) {
    throw new ApiError(400, "INVALID_BOOK_ID", `Invalid ${fieldName}: "${bookId}"`);
  }
  return bookId;
}

function nonTextModelMessage(modelId: string, lang: StudioLanguage = "zh"): string {
  return pick(
    lang,
    `模型 ${modelId} 不适合文本聊天/写作。请在模型选择器中改用文本模型，例如 gemini-2.5-flash、gemini-2.5-pro 或对应服务的 chat 模型。`,
    `Model ${modelId} is not suitable for text chat/writing. Pick a text model in the model selector, e.g. gemini-2.5-flash, gemini-2.5-pro, or the service's chat model.`,
  );
}

function extractToolError(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 500);
  if (result && typeof result === "object") {
    const r = result as Record<string, unknown>;
    if (typeof r.content === "string") return r.content.slice(0, 500);
    if (r.content && Array.isArray(r.content)) {
      const textPart = r.content.find((c: any) => c.type === "text");
      if (textPart) return (textPart as any).text?.slice(0, 500) ?? "";
    }
  }
  return String(result).slice(0, 500);
}

export function resolveProjectImageFile(root: string, rawPath: string): { readonly resolved: string; readonly contentType: string } {
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawPath).replace(/^\/+/u, "");
  } catch {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }

  if (
    !relPath
    || relPath.includes("\0")
    || isAbsolute(relPath)
    || relPath.split(/[\\/]+/u).includes("..")
  ) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }
  if (!relPath.startsWith("shorts/") && !relPath.startsWith("covers/") && !relPath.startsWith("interactive-films/")) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Only generated shorts/, covers/, interactive-films/ images can be previewed");
  }

  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  const contentTypes: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
  };
  const contentType = contentTypes[ext];
  if (!contentType) {
    throw new ApiError(415, "UNSUPPORTED_PROJECT_FILE_TYPE", "Unsupported project file type");
  }

  const resolved = resolve(root, relPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ApiError(400, "INVALID_PROJECT_FILE_PATH", "Invalid project file path");
  }
  return { resolved, contentType };
}

function normalizeProjectGeneratedPath(root: string, rawPath: string, code: string): { readonly relPath: string; readonly resolved: string } {
  let relPath: string;
  try {
    relPath = decodeURIComponent(rawPath).replace(/^\/+/u, "");
  } catch {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  if (
    !relPath
    || relPath.includes("\0")
    || isAbsolute(relPath)
    || relPath.split(/[\\/]+/u).includes("..")
  ) {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  const allowedRoots = ["dramas/", "storyboards/", "interactive-films/", "shorts/", "covers/"];
  if (!allowedRoots.some((prefix) => relPath.startsWith(prefix))) {
    throw new ApiError(400, code, "Only generated writing artifacts can be opened");
  }

  const resolved = resolve(root, relPath);
  const rel = relative(root, resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new ApiError(400, code, "Invalid project artifact path");
  }

  return { relPath, resolved };
}

function resolveProjectTextArtifactFile(root: string, rawPath: string): { readonly relPath: string; readonly resolved: string; readonly contentType: string } {
  const file = normalizeProjectGeneratedPath(root, rawPath, "INVALID_PROJECT_ARTIFACT_PATH");
  const ext = file.relPath.split(".").pop()?.toLowerCase() ?? "";
  const contentTypes: Record<string, string> = {
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    json: "application/json; charset=utf-8",
  };
  const contentType = contentTypes[ext];
  if (!contentType) {
    throw new ApiError(415, "UNSUPPORTED_PROJECT_ARTIFACT_TYPE", "Unsupported project artifact type");
  }
  return { ...file, contentType };
}

function isLikelyFailedToolResult(exec: CollectedToolExec): boolean {
  if (exec.status === "error") return true;
  const text = `${exec.error ?? ""}\n${exec.result ?? ""}`.toLowerCase();
  return /\bfailed\b|\berror\b|失败|异常|出错/.test(text);
}

function hasSuccessfulSubAgentExec(
  execs: ReadonlyArray<CollectedToolExec>,
  agent: string,
): boolean {
  return execs.some((exec) =>
    exec.tool === "sub_agent"
    && exec.agent === agent
    && exec.status === "completed"
    && !isLikelyFailedToolResult(exec)
  );
}

function hasSuccessfulToolExec(
  execs: ReadonlyArray<CollectedToolExec>,
  tool: string,
): boolean {
  return execs.some((exec) =>
    exec.tool === tool
    && exec.status === "completed"
    && !isLikelyFailedToolResult(exec)
  );
}

function hasSuccessfulToolResult(execs: ReadonlyArray<CollectedToolExec>): boolean {
  return execs.some((exec) => exec.status === "completed" && !isLikelyFailedToolResult(exec));
}

function normalizeStudioSessionKind(value: unknown, fallback: SessionKind): SessionKind {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = SessionKindSchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(400, "INVALID_SESSION_KIND", `Invalid sessionKind: ${String(value)}`);
  }
  return parsed.data;
}

function normalizeStudioActionSource(value: unknown): ActionSource {
  try {
    return normalizeCoreActionSource(value);
  } catch {
    throw new ApiError(400, "INVALID_ACTION_SOURCE", `Invalid actionSource: ${String(value)}`);
  }
}

function normalizeStudioRequestedIntent(value: unknown): RequestedIntent | undefined {
  try {
    return normalizeCoreRequestedIntent(value);
  } catch {
    throw new ApiError(400, "INVALID_REQUESTED_INTENT", `Invalid requestedIntent: ${String(value)}`);
  }
}

function normalizeStudioActionPayload(value: unknown): ActionPayload | undefined {
  try {
    return normalizeCoreActionPayload(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_ACTION_PAYLOAD", `Invalid actionPayload: ${message}`);
  }
}

function normalizeStudioSkillIdList(value: unknown, field: string): string[] {
  try {
    return normalizeCoreSkillIdList(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_SKILL_ID", `Invalid ${field}: ${message}`);
  }
}

function normalizeStudioSkillId(value: unknown, field = "skillId"): string {
  const [id] = normalizeStudioSkillIdList([value], field);
  if (!id) throw new ApiError(400, "INVALID_SKILL_ID", `Invalid ${field}: empty`);
  return id;
}

type StudioAgentAttachmentPayload = {
  readonly id?: string;
  readonly filename?: string;
  readonly mediaType?: string;
  readonly size?: number;
  readonly dataUrl?: string;
};

const MAX_AGENT_ATTACHMENTS = 8;
const MAX_AGENT_ATTACHMENT_BYTES = 80 * 1024 * 1024;
const MAX_AGENT_ATTACHMENT_TEXT_CHARS = 120_000;

/** 天王拆书授权取值(Agent 工具入参校验)。 */
const TIANWANG_LICENSE_VALUES = ["owned", "licensed", "public-domain"] as const;

export function safeUploadFileName(value: string): string {
  const trimmed = value.trim().replace(/[/\\\0]/g, "_").replace(/\s+/g, " ");
  const safe = trimmed.replace(/[^\p{L}\p{N}._ -]+/gu, "_").slice(0, 120).trim();
  return safe || "upload";
}

function isTextAttachment(filename: string, mimeType: string): boolean {
  const lower = filename.toLowerCase();
  return mimeType.startsWith("text/")
    || [
      ".txt",
      ".md",
      ".markdown",
      ".json",
      ".csv",
      ".tsv",
      ".yaml",
      ".yml",
      ".log",
    ].some((suffix) => lower.endsWith(suffix));
}

export function parseDataUrl(dataUrl: string): { mimeType: string; buffer: Buffer } {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(dataUrl);
  if (!match) {
    throw new ApiError(400, "INVALID_ATTACHMENT_DATA_URL", "Attachment must be a base64 data URL");
  }
  const mimeType = match[1]?.trim() || "application/octet-stream";
  return { mimeType, buffer: Buffer.from(match[2] ?? "", "base64") };
}

/**
 * 运行时产物目录（仿真产物等）。
 *
 * 默认还是 `projectRoot/.skoob`，配了 `SKOOB_DATA_DIR` 就整个搬出去——
 * 因为 projectRoot 是代码目录：容器里它可能是只读的，写进去还会把用户数据
 * 混进 git 工作区。详见 runtime-env.ts 的说明。
 *
 * 注意**上传件不走这里**：`storedPath` 是「相对 root」的对外契约，读取端用
 * `resolve(root, relPath)` 拼回来，挪了基准会静默指错地方。要挪得连同读取端
 * 一起改，那是一次独立的契约变更。
 */
const dataDir = (root: string): string =>
  resolveStudioDataRoot({ projectRoot: root, env: process.env });

async function normalizeAgentAttachments(
  root: string,
  sessionId: string,
  value: unknown,
): Promise<AgentSessionAttachment[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ApiError(400, "INVALID_ATTACHMENTS", "attachments must be an array");
  }
  if (value.length > MAX_AGENT_ATTACHMENTS) {
    throw new ApiError(413, "TOO_MANY_ATTACHMENTS", `At most ${MAX_AGENT_ATTACHMENTS} files can be attached to one message`);
  }

  // 上传件走门面（uploads/ 段 → 对象存储 + PG 登记；本地 dev 没配 S3 落盘，
  // 与旧行为一致）。storedPath 记项目内相对键，读回也走门面。
  const uploadDir = join(root, "uploads", safeUploadFileName(sessionId));
  const out: AgentSessionAttachment[] = [];
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ApiError(400, "INVALID_ATTACHMENT", "Each attachment must be an object");
    }
    const payload = raw as StudioAgentAttachmentPayload;
    const filename = safeUploadFileName(payload.filename || `upload-${index + 1}`);
    if (!payload.dataUrl) {
      throw new ApiError(400, "INVALID_ATTACHMENT", `Attachment ${filename} is missing dataUrl`);
    }
    const parsed = parseDataUrl(payload.dataUrl);
    const mimeType = payload.mediaType?.trim() || parsed.mimeType;
    if (parsed.buffer.byteLength > MAX_AGENT_ATTACHMENT_BYTES) {
      throw new ApiError(413, "ATTACHMENT_TOO_LARGE", `${filename} exceeds ${MAX_AGENT_ATTACHMENT_BYTES} bytes`);
    }
    const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
    await mkdirManaged(uploadDir, { recursive: true });
    const storedName = `${Date.now()}-${index + 1}-${filename}`;
    const storedPath = join(uploadDir, storedName);
    await writeManaged(storedPath, parsed.buffer);
    const relPath = toPosixPath(relative(root, storedPath));

    if (mimeType.startsWith("image/")) {
      out.push({
        id: payload.id || `${Date.now()}-${index}`,
        filename,
        mimeType,
        size: parsed.buffer.byteLength,
        storedPath: relPath,
        image: {
          data: parsed.buffer.toString("base64"),
          mimeType,
        },
      });
      continue;
    }

    if (isTextAttachment(filename, mimeType)) {
      const text = parsed.buffer.toString("utf-8");
      if (text.length <= MAX_AGENT_ATTACHMENT_TEXT_CHARS) {
        out.push({
          id: payload.id || `${Date.now()}-${index}`,
          filename,
          mimeType,
          size: parsed.buffer.byteLength,
          storedPath: relPath,
          text,
        });
        continue;
      }
      // 长篇 TXT(如拆书原件)不注入提示词,只落盘供 Agent 工具按文件名读取。
      out.push({
        id: payload.id || `${Date.now()}-${index}`,
        filename,
        mimeType,
        size: parsed.buffer.byteLength,
        storedPath: relPath,
      });
      continue;
    }

    out.push({
      id: payload.id || `${Date.now()}-${index}`,
      filename,
      mimeType,
      size: parsed.buffer.byteLength,
      storedPath: relPath,
    });
  }
  return out;
}


function toStudioSkill(skill: CapabilitySkillManifest, root: string, editableAssetIds: ReadonlySet<string>, summary = false) {
  /*
   * 只有作者能编辑；订阅和内置可用性不授予修改权限。
   */
  const isProjectFile = editableAssetIds.has(skill.assetId ?? "");
  return {
    id: skill.id,
    catalogGroup: skillCatalogGroup(skill),
    creationDomains: skill.creationDomains, applicationScenes: skill.applicationScenes, outputModalities: skill.outputModalities, presentation: skill.presentation,
    coverUrl: (skill as CapabilitySkillManifest & { coverUrl?: string | null }).coverUrl,
    coverSource: "current_asset" as const,
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    triggers: skill.triggers,
    sessionKinds: skill.sessionKinds,
    promptPacks: skill.promptPacks,
    toolHints: skill.toolHints,
    contextNeeds: skill.contextNeeds.map(need => need.id),
    ...(summary ? {} : { body: skill.body }),
    source: isProjectFile ? "project" : skill.source,
    editable: isProjectFile,
    // path 字段去掉了：技能没有文件路径可言。
  };
}

function normalizeSkillPayload(value: unknown, idOverride?: string): CapabilitySkillManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "INVALID_SKILL_PAYLOAD", "Skill payload must be an object");
  }
  const data = value as Record<string, unknown>;
  const id = normalizeStudioSkillId(idOverride ?? data.id, "id");
  const textOr = (field: string, fallback: string): string => {
    const raw = data[field];
    return typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  };
  const stringList = (field: string): string[] => (
    Array.isArray(data[field])
      ? data[field]
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
      : []
  );
  try {
    return CapabilitySkillManifestSchema.parse({
      id,
      catalogGroup: data.catalogGroup,
      creationDomains: data.creationDomains, applicationScenes: data.applicationScenes, outputModalities: data.outputModalities, presentation: data.presentation,
      name: textOr("name", id),
      description: textOr("description", "Project runtime skill."),
      whenToUse: textOr("whenToUse", "Use when explicitly selected by the user."),
      triggers: stringList("triggers"),
      sessionKinds: stringList("sessionKinds"),
      promptPacks: stringList("promptPacks"),
      toolHints: stringList("toolHints"),
      contextNeeds: Array.isArray(data.contextNeeds) ? data.contextNeeds : [],
      body: typeof data.body === "string" ? data.body : "",
      source: "project",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ApiError(400, "INVALID_SKILL_PAYLOAD", message);
  }
}

function serializeProjectSkill(skill: CapabilitySkillManifest): string {
  const frontmatter = {
    id: skill.id,
    catalogGroup: skillCatalogGroup(skill),
    creationDomains: skill.creationDomains, applicationScenes: skill.applicationScenes, outputModalities: skill.outputModalities, presentation: skill.presentation ? storedSkillPresentation(skill.presentation) : undefined,
    name: skill.name,
    description: skill.description,
    whenToUse: skill.whenToUse,
    triggers: skill.triggers,
    sessionKinds: skill.sessionKinds,
    promptPacks: skill.promptPacks,
    toolHints: skill.toolHints,
    contextNeeds: skill.contextNeeds,
  };
  return [
    "---",
    ...Object.entries(frontmatter).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    "---",
    skill.body.trim(),
    "",
  ].join("\n");
}

/** 首页与实际加载共用资产权限目录；索引响应不包含正文，也不合并未入库的常量。 */
async function loadStudioSkills(_root: string, userId?: string | null, summary = false, filter: import("@skoob/core/db").SkillDirectoryFilter = {}) {
  const catalog = await new SkillLoader(requirePool()).catalog(userId ?? "", filter);
  if (summary) return { skills: catalog.map(cap => ({ ...cap.declaration, body: undefined, id: cap.id, assetId: cap.assetId, version: cap.version, name: cap.title,
    description: cap.description, whenToUse: cap.declaration?.whenToUse ?? cap.description, catalogGroup: cap.catalogGroup,
    creationDomains: cap.creationDomains, applicationScenes: cap.applicationScenes, outputModalities: cap.outputModalities, presentation: cap.presentation, coverUrl: cap.coverUrl, coverSource: cap.coverSource,
    contextNeeds: cap.declaration?.contextNeeds.map(need => need.id),
    source: cap.source === "builtin" ? "builtin" : cap.creatorUserId === userId ? "project" : "external", editable: cap.creatorUserId === userId,
    subtype: cap.subtype ?? "", enabled: cap.enabled ?? true, creatorName: cap.creatorName ?? undefined })), diagnostics: [], source: "db" as const };
  const skills: Array<CapabilitySkillManifest & { coverUrl?: string | null }> = [];
  const diagnostics: Array<{ path: string; message: string }> = [];
  const files = catalog.length ? await queryStrict<{ assetId: string; content: string }>(
    `SELECT asset_id::text AS "assetId", content FROM asset_content WHERE asset_id=ANY($1::bigint[]) AND path='SKILL.md'`,
    [catalog.map(cap => cap.assetId)],
  ) : [];
  const contentByAsset = new Map(files.map(file => [file.assetId, file.content]));
  for (const cap of catalog) {
    const md = contentByAsset.get(cap.assetId);
    if (!md) {
      diagnostics.push({ path: `db:${cap.assetId}`, message: "技能资产缺少 SKILL.md，不能加载" });
      continue;
    }
    try {
      skills.push({ ...parseSkillManifest(md, "db"), id: cap.id, assetId: cap.assetId, version: Number(cap.version), catalogGroup: cap.catalogGroup,
        creationDomains: cap.creationDomains, applicationScenes: cap.applicationScenes, outputModalities: cap.outputModalities, presentation: cap.presentation, coverUrl: cap.coverUrl,
        source: cap.source === "builtin" ? "builtin" : cap.creatorUserId === userId ? "project" : "external" });
    } catch (error) {
      diagnostics.push({
        path: `db:${cap.id}`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const editableAssetIds = new Set(catalog.filter(item => item.creatorUserId === userId).map(item => item.assetId));
  return {
    skills: skills.map(skill => ({ ...toStudioSkill(skill, _root, editableAssetIds, summary),
      assetId: skill.assetId, version: skill.version })),
    diagnostics,
    source: "db" as const,
  };
}

/** 能力资产下载安装后的确定性 project skill id。 */
function capabilitySkillId(kind: "genre" | "template", id: string): string {
  return `${kind}-${normalizeStudioSkillId(id, "capabilityId")}`;
}

/** 图谱 Skill 记录 → 本地 SKILL.md 内容(下载安装复用项目技能序列化)。 */
function serializeGraphSkill(record: {
  readonly catalogGroup?: SkillCatalogGroup;
  readonly creationDomains?: CapabilitySkillManifest["creationDomains"];
  readonly applicationScenes?: CapabilitySkillManifest["applicationScenes"];
  readonly outputModalities?: CapabilitySkillManifest["outputModalities"];
  readonly presentation?: CapabilitySkillManifest["presentation"];
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly whenToUse: string;
  readonly triggers: ReadonlyArray<string>;
  readonly sessionKinds: ReadonlyArray<string>;
  readonly promptPacks: ReadonlyArray<string>;
  readonly toolHints: ReadonlyArray<string>;
  readonly body: string;
}): string {
  const frontmatter = {
    id: record.id,
    creationDomains: record.creationDomains, applicationScenes: record.applicationScenes, outputModalities: record.outputModalities,
    name: record.name,
    description: record.description,
    whenToUse: record.whenToUse,
    triggers: record.triggers,
    sessionKinds: record.sessionKinds,
    promptPacks: record.promptPacks,
    toolHints: record.toolHints,
    contextNeeds: [] as unknown[],
  };
  return [
    "---",
    ...Object.entries(frontmatter).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    "---",
    record.body.trim(),
    "",
  ].join("\n");
}

/** 智能体模板 payload 校验(天王 Tab 新建/编辑——manual 模板为 Markdown 内容)。 */
function normalizeAgentTemplatePayload(value: Record<string, unknown>, idOverride?: string): {
  id: string;
  domain: string;
  name: string;
  zhName: string;
  form: "entity" | "category" | "rule";
  keywords: string[];
  content: string;
} {
  const id = normalizeStudioSkillId(idOverride ?? value.id, "templateId");
  const textOr = (field: string, fallback: string): string => (
    typeof value[field] === "string" && value[field].trim() ? (value[field] as string).trim() : fallback
  );
  const name = textOr("name", id);
  const formRaw = textOr("form", "entity");
  const form: "entity" | "category" | "rule" = formRaw === "category" || formRaw === "rule" ? formRaw : "entity";
  return {
    id,
    domain: textOr("domain", "concept"),
    name,
    zhName: textOr("zhName", name),
    form,
    keywords: Array.isArray(value.keywords)
      ? value.keywords.filter((k): k is string => typeof k === "string" && k.trim().length > 0).map((k) => k.trim())
      : [],
    content: typeof value.content === "string" ? value.content : "",
  };
}

/** 斜杠工具请求(工具 id 列表——只在 Agent 工具表内存在的才生效)。 */
function parseToolRequests(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const toolId = (item as { toolId?: unknown }).toolId;
    if (typeof toolId === "string" && toolId.trim()) out.push(toolId.trim());
  }
  return [...new Set(out)];
}

/** 斜杠能力引用(天王引擎流派/模板——server 从图谱解析内容注入本轮上下文)。 */
/**
 * 脑洞卡封面生成（竖版小说封面，对标书城榜单的封面条目）：
 * 完整脑洞与后台策略 → 封面美术方案 → 图片 → 独立书名排版。
 * 以属主身份生图（生图模型路由读属主配置），落 covers/brainstorm/，
 * 走 /cards/:cardId/image 匿名直链。召唤链路与消费管线共用。
 */
export async function generateBrainstormCover(
  root: string,
  ownerId: string | null,
  input: { cardId: string; title: string; genre: string; strategyId?: string | null; synopsis?: string | null },
): Promise<string> {
  const { strategyById } = await import("./brainstorm-strategies.js");
  const strategy = input.strategyId ? await strategyById(input.strategyId) : undefined;
  return createAutomaticBrainstormCover(root, { ...input, synopsis: input.synopsis ?? undefined, boundStyleId: strategy?.coverStyleId ?? undefined });
}

function parseCapabilityRefs(value: unknown): Array<{ kind: "genre" | "template" | "persona" | "user-agent" | "book-team" | "book-agent" | "cloud-template" | "prompt-template" | "prompt-template-once" | "template-resource"; id: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ kind: "genre" | "template" | "persona" | "user-agent" | "book-team" | "book-agent" | "cloud-template" | "prompt-template" | "prompt-template-once" | "template-resource"; id: string }> = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as { kind?: unknown; id?: unknown };
    if ((record.kind === "prompt-template" || record.kind === "prompt-template-once")
      && (typeof record.id !== "string" || !record.id.trim() || record.id.trim().length > 256)) {
      throw new ApiError(400, "INVALID_PROMPT_REFERENCE", "模板引用无效");
    }
    if (
      (record.kind !== "genre" && record.kind !== "template" && record.kind !== "persona" && record.kind !== "user-agent"
        && record.kind !== "book-team" && record.kind !== "book-agent" && record.kind !== "cloud-template"
        && record.kind !== "prompt-template" && record.kind !== "prompt-template-once" && record.kind !== "template-resource")
      || typeof record.id !== "string" || !record.id.trim()
    ) continue;
    if (record.kind === "template-resource") parseTemplateResourceId(record.id.trim());
    out.push({ kind: record.kind, id: record.id.trim() });
  }
  return out;
}

/** 斜杠工具 → Agent 执行指引(素材询问顺序 + 执行工具名)。 */
const TOOL_DIRECTIVES: Readonly<Record<string, { readonly label: string; readonly guide: string }>> = {
  tianwang_deconstruct_source: {
    label: "天王拆母本",
    guide: "拆书:先向用户要书名;用户在聊天中上传了 TXT 就调用 tianwang_deconstruct_source 并传 fileName;没上传时只能找已登记的同名母本或英文公版书，中文网文要请用户先上传 TXT。",
  },
  tianwang_library_use: {
    label: "引用线上天王模板",
    guide: "引用线上流派模板或智能体用于创作:从指令/上下文取 assetId(genre:<id>/agent:<name>),调用 tianwang_library_use;查拆过的书的内容用选中母本后的 query_novel_index / read_novel_asset。",
  },
  tianyan_director_event: {
    label: "天衍导演事件",
    guide: "提交一条剧情事件注入下一步仿真推演:先向用户要具体事件内容(涉及人物/冲突/后果),再调用 tianyan_director_event 工具提交。",
  },
  novel_simulate: {
    label: "天衍局部推演",
    guide: "对当前书做几轮仿真推演:先询问用户想推演的方向(如反派下一步行动/当前冲突演化),再调用 novel_simulate 工具执行。",
  },
  tianmo_inspiration: {
    label: "天魔灵感生成",
    guide: "根据用户方向与流派生成灵感(候选书名/简介/剧情种子):先询问方向与流派,再调用 tianmo_inspiration 工具执行。",
  },
};

function buildToolDirective(toolIds: ReadonlyArray<string>): string {
  const lines: string[] = [];
  for (const toolId of toolIds) {
    const directive = TOOL_DIRECTIVES[toolId];
    if (!directive) continue;
    lines.push(`- ${directive.label}: ${directive.guide}`);
  }
  if (lines.length === 0) return "";
  return ["[工具请求] 用户通过斜杠菜单引用了以下工具,请逐一引导执行:", ...lines].join("\n");
}

async function toStudioPromptPackPrompt(root: string, prompt: BuiltinPrompt) {
  const loaded = await loadPromptPackPrompt({ promptId: prompt.id, projectRoot: root });
  const overridePath = promptOverridePath(root, prompt.id);
  return {
    id: prompt.id,
    packId: prompt.packId,
    title: prompt.title,
    defaultContent: prompt.content,
    content: loaded.content,
    source: loaded.source,
    overridden: loaded.source === "project",
    // Windows 上 relative() 产生反斜杠，这个 path 会被前端展示/断言为 posix 相对路径
    path: loaded.source === "project" ? toPosixPath(relative(root, overridePath)) : undefined,
  };
}

function normalizeStudioPromptId(value: unknown): string {
  const promptId = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!promptId || !getBuiltinPrompt(promptId)) {
    throw new ApiError(404, "PROMPT_PACK_PROMPT_NOT_FOUND", `Prompt pack prompt not found: ${String(value)}`);
  }
  return promptId;
}

function normalizeStudioPlayMode(value: unknown): PlayMode | undefined {
  try {
    return normalizeCorePlayMode(value);
  } catch {
    throw new ApiError(400, "INVALID_PLAY_MODE", `Invalid playMode: ${String(value)}`);
  }
}

// 判断"这次请求要不要把写下一章当成确认式生产任务执行"。
// 命中的三种来源（显式 write_next intent / free-text 明确写章命令 / 其它来源的
// 写作指令启发式）全部走确认式任务分支：有 taskId、AbortController、磁盘快照，
// 可中止、可在刷新后恢复。没有书或不在书籍会话时交给聊天 agent 处理。
function isWriteNextProductionRequest(args: {
  readonly instruction: string;
  readonly agentBookId: string | null | undefined;
  readonly sessionKind: SessionKind;
  readonly actionSource: ActionSource;
  readonly requestedIntent?: RequestedIntent;
}): boolean {
  if (!args.agentBookId || args.sessionKind !== "book") return false;
  if (args.requestedIntent === "write_next") return true;
  if (args.requestedIntent === "write_cycle") return true;
  if (args.actionSource === "free-text") return isExplicitWriteChapterCommand(args.instruction);
  return isWriteNextInstruction(args.instruction);
}

type ExternalChatEditResult = {
  readonly responseText: string;
  readonly activeBookId?: string;
};

const CHAT_EDIT_WARNING = "[warning] Chat external edit requires review before continuation.";
const CHAT_EDIT_TEXT_EXTENSIONS = /\.(md|txt|json|ya?ml)$/i;
const CHAT_EDIT_ALLOWED_ROOTS = new Set(["books", "shorts", "covers", "genres"]);

function parseReplacementInstruction(instruction: string): { oldText: string; newText: string } | null {
  const inFileQuoted = instruction.match(/(?:里|里的|中|中的|里面)\s*[「“"]([\s\S]+?)[」”"]\s*(?:改成|替换成|换成)\s*[「“"]([\s\S]+?)[」”"]/);
  if (inFileQuoted?.[1] && inFileQuoted[2] !== undefined) {
    return { oldText: inFileQuoted[1], newText: inFileQuoted[2] };
  }
  const quoted = instruction.match(/(?:把|将)\s*[「“"]([\s\S]+?)[」”"]\s*(?:改成|替换成|换成)\s*[「“"]([\s\S]+?)[」”"]/);
  if (quoted?.[1] && quoted[2] !== undefined) {
    return { oldText: quoted[1], newText: quoted[2] };
  }
  const plain = instruction.match(/(?:把|将)\s+([^\s，。；;]+)\s*(?:改成|替换成|换成)\s+([^\n，。；;]+)/);
  if (plain?.[1] && plain[2] !== undefined) {
    return { oldText: plain[1], newText: plain[2].trim() };
  }
  return null;
}

function isExplicitExternalChatEditInstruction(instruction: string): boolean {
  const trimmed = instruction.trim();
  if (!trimmed) return false;
  if (/[?？]\s*$/.test(trimmed)) return false;
  if (/^(?:请问|能否|能不能|可以|可不可以|是否|是不是|怎么|怎样|为什么|如果|假如|要不要|建议|讨论)\b/u.test(trimmed)) {
    return false;
  }

  const imperative = trimmed.replace(/^(?:请|麻烦|帮我|直接|现在)\s*/u, "");
  return /^(?:第\s*\d{1,4}\s*章\s*)?(?:把|将)\s*/u.test(imperative);
}

function parseChapterNumberForEdit(instruction: string): number | null {
  const match = instruction.match(/第\s*(\d{1,4})\s*章/);
  if (!match?.[1]) return null;
  const chapterNumber = Number.parseInt(match[1], 10);
  return Number.isInteger(chapterNumber) && chapterNumber > 0 ? chapterNumber : null;
}

function parseExplicitEditPath(instruction: string): string | null {
  const match = instruction.match(/(?:把|将)\s+([^「“"\s，。；;]+?\.[A-Za-z0-9]+)\s*(?:里|里的|中|中的|里面)/);
  return match?.[1]?.trim() ?? null;
}

function countContentUnits(content: string): number {
  const stripped = content
    .replace(/^#{1,6}\s+.*$/gm, "")
    .trim();
  if (!stripped) return 0;
  if (/[\u3400-\u9fff]/.test(stripped)) {
    return stripped.replace(/\s/g, "").length;
  }
  return stripped.split(/\s+/).filter(Boolean).length;
}

function resolveExternalChatEditPath(root: string, requestedPath: string): { path: string; rel: string } {
  if (isAbsolute(requestedPath)) {
    throw new ApiError(400, "UNSUPPORTED_CHAT_EDIT_TARGET", "Chat external edits only support project-relative content paths.");
  }
  const projectRoot = resolve(root);
  const resolved = resolve(projectRoot, requestedPath);
  const rel = relative(projectRoot, resolved).replace(/\\/g, "/");
  if (!rel || rel.startsWith("../") || rel === "..") {
    throw new ApiError(400, "UNSUPPORTED_CHAT_EDIT_TARGET", "Chat external edit path escapes the project root.");
  }
  const first = rel.split("/")[0] ?? "";
  if (!CHAT_EDIT_ALLOWED_ROOTS.has(first)) {
    throw new ApiError(400, "UNSUPPORTED_CHAT_EDIT_TARGET", "Chat external edits cannot modify source code, config, or arbitrary project files.");
  }
  if (rel.includes("/.skoob/") || rel.endsWith("/.skoob") || rel.includes("/secrets") || rel.endsWith(".env")) {
    throw new ApiError(400, "UNSUPPORTED_CHAT_EDIT_TARGET", "Chat external edits cannot modify secrets or runtime internals.");
  }
  if (!CHAT_EDIT_TEXT_EXTENSIONS.test(rel)) {
    throw new ApiError(400, "UNSUPPORTED_CHAT_EDIT_TARGET", "Chat external edits only support text content files.");
  }
  return { path: resolved, rel };
}

async function findChapterFile(root: string, bookId: string, chapterNumber: number): Promise<string | null> {
  const chaptersDir = join(root, "books", bookId, "chapters");
  const padded = String(chapterNumber).padStart(4, "0");
  const files = await readdir(chaptersDir).catch(() => []);
  const match = files.find((file) => file.startsWith(`${padded}_`) && file.endsWith(".md"));
  return match ? join(chaptersDir, match) : null;
}

function parseBookChapterFromRelativePath(rel: string): { bookId: string; chapterNumber: number } | null {
  const match = rel.match(/^books\/([^/]+)\/chapters\/(\d{4})_[^/]+\.md$/);
  if (!match?.[1] || !match[2]) return null;
  const chapterNumber = Number.parseInt(match[2], 10);
  return Number.isInteger(chapterNumber) ? { bookId: match[1], chapterNumber } : null;
}

async function syncExternalChapterEdit(params: {
  readonly state: StateManager;
  readonly root: string;
  readonly bookId: string;
  readonly chapterNumber: number;
  readonly content: string;
}): Promise<void> {
  const now = new Date().toISOString();
  const index = [...(await params.state.loadChapterIndex(params.bookId))];
  const updated = index.map((chapter) => chapter.number === params.chapterNumber
    ? {
        ...chapter,
        status: "audit-failed" as const,
        wordCount: countContentUnits(params.content),
        updatedAt: now,
        auditIssues: [
          ...chapter.auditIssues.filter((issue) => issue !== CHAT_EDIT_WARNING),
          CHAT_EDIT_WARNING,
        ],
      }
    : chapter);
  if (updated.length > 0) {
    await params.state.saveChapterIndex(params.bookId, updated);
  }

  const runtimeDir = join(params.root, "books", params.bookId, "story", "runtime");
  const padded = String(params.chapterNumber).padStart(4, "0");
  const runtimeFiles = await readdir(runtimeDir).catch(() => []);
  await Promise.all(
    runtimeFiles
      .filter((file) => file.startsWith(`chapter-${padded}.`))
      .map((file) => rm(join(runtimeDir, file), { force: true })),
  );
}

async function tryHandleExternalChatEdit(params: {
  readonly root: string;
  readonly state: StateManager;
  readonly instruction: string;
  readonly activeBookId: string | null;
}): Promise<ExternalChatEditResult | null> {
  const replacement = parseReplacementInstruction(params.instruction);
  if (!replacement) return null;
  if (!isExplicitExternalChatEditInstruction(params.instruction)) return null;

  const explicitPath = parseExplicitEditPath(params.instruction);
  if (explicitPath) {
    const target = resolveExternalChatEditPath(params.root, explicitPath);
    const content = await readFile(target.path, "utf-8").catch((error) => {
      throw new ApiError(404, "CHAT_EDIT_TARGET_NOT_FOUND", error instanceof Error ? error.message : String(error));
    });
    const first = content.indexOf(replacement.oldText);
    if (first === -1) {
      throw new ApiError(400, "EDIT_TARGET_NOT_FOUND", "要替换的原文没有在目标文件中找到。");
    }
    if (content.indexOf(replacement.oldText, first + replacement.oldText.length) !== -1) {
      throw new ApiError(400, "EDIT_TARGET_AMBIGUOUS", "要替换的原文出现多次，请给出更具体的一段。");
    }
    const updated = content.slice(0, first) + replacement.newText + content.slice(first + replacement.oldText.length);
    await writeFile(target.path, updated, "utf-8");

    const chapterTarget = parseBookChapterFromRelativePath(target.rel);
    if (chapterTarget) {
      await syncExternalChapterEdit({
        state: params.state,
        root: params.root,
        bookId: chapterTarget.bookId,
        chapterNumber: chapterTarget.chapterNumber,
        content: updated,
      });
    }

    return {
      activeBookId: chapterTarget?.bookId ?? params.activeBookId ?? undefined,
      responseText: `已直接编辑 ${target.rel}${chapterTarget ? "，并标记为需要复核" : ""}。`,
    };
  }

  if (!params.activeBookId) return null;
  const chapterNumber = parseChapterNumberForEdit(params.instruction);
  if (!replacement || !chapterNumber) return null;

  const chapterPath = await findChapterFile(params.root, params.activeBookId, chapterNumber);
  if (!chapterPath) {
    throw new ApiError(404, "CHAPTER_NOT_FOUND", `Chapter ${chapterNumber} not found in ${params.activeBookId}`);
  }
  if (!CHAT_EDIT_TEXT_EXTENSIONS.test(chapterPath)) {
    throw new ApiError(400, "UNSUPPORTED_EDIT_TARGET", "Chat external edits only support text files.");
  }

  const content = await readFile(chapterPath, "utf-8");
  const first = content.indexOf(replacement.oldText);
  if (first === -1) {
    throw new ApiError(400, "EDIT_TARGET_NOT_FOUND", "要替换的原文没有在目标章节中找到。");
  }
  if (content.indexOf(replacement.oldText, first + replacement.oldText.length) !== -1) {
    throw new ApiError(400, "EDIT_TARGET_AMBIGUOUS", "要替换的原文出现多次，请给出更具体的一段。");
  }

  const updated = content.slice(0, first) + replacement.newText + content.slice(first + replacement.oldText.length);
  await writeFile(chapterPath, updated, "utf-8");
  await syncExternalChapterEdit({
    state: params.state,
    root: params.root,
    bookId: params.activeBookId,
    chapterNumber,
    content: updated,
  });

  return {
    activeBookId: params.activeBookId,
    responseText: `已直接编辑 ${params.activeBookId} 第 ${chapterNumber} 章，并标记为需要复核。`,
  };
}

function validateAgentActionExecution(args: {
  readonly instruction: string;
  readonly agentBookId: string | null | undefined;
  readonly requestedIntent?: RequestedIntent;
  readonly collectedToolExecs: ReadonlyArray<CollectedToolExec>;
  readonly language?: StudioLanguage;
}): string | undefined {
  const lang = args.language ?? "zh";
  const failedExec = args.collectedToolExecs.find(isLikelyFailedToolResult);
  if (failedExec) {
    const detail = failedExec.error ?? failedExec.result ?? pick(lang, "未知错误", "unknown error");
    return pick(
      lang,
      `${failedExec.label} 执行失败：${detail}`,
      `${failedExec.label} failed: ${detail}`,
    );
  }


  if (
    !args.agentBookId
    && args.requestedIntent === "create_book"
    && !hasSuccessfulSubAgentExec(args.collectedToolExecs, "architect")
  ) {
    return pick(
      lang,
      "已确认建书，但模型没有实际调用建书工具。请重试；如果仍失败，请检查模型是否支持工具调用。",
      "Book creation was confirmed, but the model never called the book setup tool. Retry; if it keeps failing, check whether the model supports tool calls.",
    );
  }

  if (args.requestedIntent === "short_run" && !hasSuccessfulToolExec(args.collectedToolExecs, "short_fiction_run")) {
    return pick(
      lang,
      "已确认生成短篇，但模型没有实际调用短篇生产工具。请重试；如果仍失败，请检查模型是否支持工具调用。",
      "Short fiction was confirmed, but the model never called the short fiction tool. Retry; if it keeps failing, check whether the model supports tool calls.",
    );
  }

  if (args.requestedIntent === "play_start" && !hasSuccessfulToolExec(args.collectedToolExecs, "play_start")) {
    return pick(
      lang,
      "已确认启动互动世界，但模型没有实际调用互动世界工具。请重试；如果仍失败，请检查模型是否支持工具调用。",
      "Starting the interactive world was confirmed, but the model never called the interactive world tool. Retry; if it keeps failing, check whether the model supports tool calls.",
    );
  }

  if (args.requestedIntent === "generate_cover" && !hasSuccessfulToolExec(args.collectedToolExecs, "generate_cover")) {
    return pick(
      lang,
      "已确认生成封面，但模型没有实际调用封面工具。请重试；如果仍失败，请检查模型是否支持工具调用。",
      "Cover generation was confirmed, but the model never called the cover tool. Retry; if it keeps failing, check whether the model supports tool calls.",
    );
  }

  return undefined;
}

type AgentFailureKind = "busy" | "llm" | "internal" | "unknown";

function classifyAgentFailure(message: string): AgentFailureKind {
  const text = message.trim();
  if (!text) return "unknown";
  if (/BookWriteLockError|locked by an active (?:Skoob|Skoob) write|BOOK_BUSY/i.test(text)) {
    return "busy";
  }
  if (
    /API\s*返回|上游|upstream|Bad Gateway|temporarily unavailable|rate limit|quota|API Key|unauthorized|forbidden|无法连接到 API|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|LLM returned empty response|Provider finish_reason|reasoning_content/i.test(text)
  ) {
    return "llm";
  }
  if (
    /PlannerParseError|Architect output missing|required sections|missing YAML frontmatter|frontmatter delimiters|parseMemo|Book creation artifact is incomplete|Short-hit draft is incomplete|工具执行失败|执行失败|sub_agent|tool execution|RUNTIME_STATE_DELTA|JSON parse|解析失败/i.test(text)
  ) {
    return "internal";
  }
  return "unknown";
}

function formatAgentFailure(
  message: string,
  lang: StudioLanguage = "zh",
): { readonly code: string; readonly message: string; readonly status: 409 | 500 | 502 } {
  const kind = classifyAgentFailure(message);
  if (kind === "busy") {
    return { code: "BOOK_BUSY", message, status: 409 };
  }
  if (kind === "llm") {
    return { code: "AGENT_LLM_ERROR", message, status: 502 };
  }
  if (kind === "internal") {
    return {
      code: "AGENT_INTERNAL_ERROR",
      message: pick(lang, `Skoob 内部流程错误：${message}`, `Skoob internal pipeline error: ${message}`),
      status: 500,
    };
  }
  return { code: "AGENT_ERROR", message, status: 500 };
}

function formatAgentActionFailure(
  message: string,
  lang: StudioLanguage,
): { readonly code: string; readonly message: string; readonly status: 409 | 502 } {
  const failure = formatAgentFailure(message, lang);
  return failure.code === "BOOK_BUSY"
    ? { code: failure.code, message: failure.message, status: 409 }
    : { code: "AGENT_ACTION_FAILED", message, status: 502 };
}

interface CollectedToolExec {
  id: string;
  tool: string;
  agent?: string;
  label: string;
  status: "running" | "completed" | "error";
  args?: Record<string, unknown>;
  result?: string;
  details?: unknown;
  error?: string;
  stages?: Array<{ label: string; status: "pending" | "completed" }>;
  logs?: string[];
  startedAt: number;
  completedAt?: number;
}

/** 模型收尾为空时，按已完成的工具结果给作者一句汇报（目前只覆盖章节修订）。 */
function summarizeToolExecsForUser(execs: ReadonlyArray<CollectedToolExec>, language: StudioLanguage): string {
  const lines: string[] = [];
  for (const exec of execs) {
    if (exec.status !== "completed") continue;
    const details = exec.details as Record<string, unknown> | undefined;
    if (details?.kind === "chapter_revision") {
      const chapter = details.chapterNumber ?? "?";
      if (details.applied === false) {
        lines.push(pick(language, `第 ${chapter} 章修订未采用，原文保留：${String(details.skippedReason ?? details.status ?? "")}`, `Chapter ${chapter} revision was not applied; the original is kept: ${String(details.skippedReason ?? details.status ?? "")}`));
        continue;
      }
      const fixed = Array.isArray(details.fixedIssues) ? details.fixedIssues.map(String) : [];
      lines.push(
        pick(language, `第 ${chapter} 章已修订（${String(details.mode ?? "")}），改后 ${String(details.wordCount ?? "?")} 字，已进入待审阅。`, `Chapter ${chapter} revised (${String(details.mode ?? "")}), now ${String(details.wordCount ?? "?")} characters, ready for review.`),
        ...(typeof details.title === "string" && details.title ? [pick(language, `新章名：${details.title}`, `New title: ${details.title}`)] : []),
        ...(fixed.length ? [pick(language, "本次改动：", "Changes:"), ...fixed.map((line) => (line.startsWith("-") ? line : `- ${line}`))] : []),
      );
      continue;
    }
    // 其余工具保持原行为（空回复）：它们各有自己的卡片/页面承载结果。
  }
  return lines.join("\n");
}

class ConfirmedActionExecutionError extends Error {
  readonly exec: CollectedToolExec;

  constructor(message: string, exec: CollectedToolExec, cause?: unknown) {
    super(message);
    this.name = "ConfirmedActionExecutionError";
    this.exec = exec;
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause;
    }
  }
}

function suppressManualTextForTool(exec: CollectedToolExec): boolean {
  return exec.tool === "play_start"
    || exec.tool === "play_step"
    || exec.tool === "play_revise"
    || exec.tool === "interactive_film_create"
    // 结构化渲染的消息不推 markdown 文本(否则卡片 + 平铺正文双显示):
    // 智能体画像 → AgentProfilesGrid 卡片网格;对话流 → SimulationTimeline 时间线;
    // 步骤产出 → 确认卡内代码块(exec.result),消息 content 留空。
    || exec.tool === "tianyan_profiles"
    || exec.tool === "tianyan_dialogue"
    || exec.tool === "creation_step_output";
}

function manualToolAssistantMessage(
  responseText: string,
  exec: CollectedToolExec | undefined,
  provider: string,
  model: string,
  thinking?: string,
): any {
  return {
    role: "assistant",
    content: [{ type: "text", text: exec ? suppressManualTextForTool(exec) ? "" : responseText : responseText }],
    ...(thinking ? { thinking } : {}),
    api: "anthropic-messages",
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function manualToolAppendOptions(sessionKind: SessionKind, exec: CollectedToolExec): {
  readonly sessionKind: SessionKind;
  readonly legacyDisplay: { readonly toolExecutions: readonly CollectedToolExec[] };
} {
  return {
    sessionKind,
    legacyDisplay: { toolExecutions: [exec] },
  };
}

function isConfirmedProductionAction(args: {
  readonly actionSource: ActionSource;
  readonly requestedIntent?: RequestedIntent;
}): boolean {
  return (args.actionSource === "button" || args.actionSource === "slash")
    && (
      args.requestedIntent === "create_book"
    || args.requestedIntent === "short_run"
    || args.requestedIntent === "interactive_film_create"
    || args.requestedIntent === "translation_create"
    || args.requestedIntent === "play_start"
    || args.requestedIntent === "generate_cover"
    || args.requestedIntent === "draft_structure"
    || args.requestedIntent === "connect_choice"
    || args.requestedIntent === "remove_node"
    );
}

function requirePayloadText(value: string | undefined, message: string): string {
  const text = value?.trim();
  if (!text) {
    throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", message);
  }
  return text;
}

function toolResultText(result: unknown, lang: StudioLanguage = "zh"): string {
  const text = extractToolError(result).trim();
  return text || pick(lang, "已完成。", "Done.");
}





async function executeConfirmedProductionAction(args: {
  readonly pipeline: PipelineRunner;
  readonly root: string;
  readonly sessionId: string;
  readonly bookId: string | null;
  readonly streamSessionId: string;
  readonly instruction: string;
  readonly requestedIntent: RequestedIntent;
  readonly actionPayload?: ActionPayload;
  readonly playMode?: PlayMode;
  readonly language?: StudioLanguage;
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly onTaskChange: (exec: CollectedToolExec) => Promise<void>;
  readonly promptRefs?: ReturnType<typeof selectedPromptReferences>;
}): Promise<CollectedToolExec> {
  const lang = args.language ?? "zh";
  const id = args.taskId;
  const actionPayload = args.actionPayload;
  let tool: ReturnType<typeof createShortFictionRunTool>
    | ReturnType<typeof createGenerateCoverTool>
    | ReturnType<typeof createInteractiveFilmCreationTool>
    | ReturnType<typeof createTranslationCreateTool>
    | ReturnType<typeof createPlayStartTool>
    | ReturnType<typeof createDraftStructureTool>
    | ReturnType<typeof createConnectChoiceTool>
    | ReturnType<typeof createRemoveNodeTool>;
  let params: Record<string, unknown>;
  let agent: string | undefined;

  if (args.requestedIntent === "create_book") {
    // 建书只有一个出口：创作流程（上面的确认分支已接管并返回）。走到这里说明确认卡缺字段。
    throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "建书确认卡缺少书名，请重新生成确认卡。", "The book creation confirmation is missing a title. Regenerate the confirmation card."));
  } else if (args.requestedIntent === "short_run") {
    const payload = actionPayload?.shortRun;
    const direction = payload?.direction?.trim() || args.instruction.trim();
    if (!direction) throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认短篇缺少方向，请重新生成确认卡。", "The short fiction confirmation is missing a direction. Regenerate the confirmation card."));
    tool = createShortFictionRunTool(args.pipeline, args.root, { actionPayload, language: lang });
    params = {
      direction,
      ...(payload?.reference ? { reference: payload.reference } : {}),
      ...(payload?.storyId ? { storyId: payload.storyId } : {}),
      ...(payload?.chapters ? { chapters: payload.chapters } : {}),
      ...(payload?.charsPerChapter ? { charsPerChapter: payload.charsPerChapter } : {}),
      ...(payload?.cover !== undefined ? { cover: payload.cover } : {}),
    };
  } else if (args.requestedIntent === "generate_cover") {
    const payload = actionPayload?.generateCover;
    const title = requirePayloadText(payload?.title, pick(lang, "确认生成封面缺少标题，请重新生成确认卡。", "The cover generation confirmation is missing a title. Regenerate the confirmation card."));
    tool = createGenerateCoverTool(args.root, { actionPayload });
    params = {
      title,
      ...(payload?.intro ? { intro: payload.intro } : {}),
      ...(payload?.sellingPoints ? { sellingPoints: payload.sellingPoints } : {}),
      ...(payload?.coverPrompt ? { coverPrompt: payload.coverPrompt } : {}),
      ...(payload?.outputDir ? { outputDir: payload.outputDir } : {}),
    };
  } else if (args.requestedIntent === "interactive_film_create") {
    const payload = actionPayload?.interactiveFilmCreate;
    const title = requirePayloadText(payload?.title, pick(lang, "确认创建互动影游缺少标题，请重新生成确认卡。", "The interactive film confirmation is missing a title. Regenerate the confirmation card."));
    tool = createInteractiveFilmCreationTool(args.pipeline, args.root, { actionPayload, language: lang });
    params = {
      title,
      instruction: args.instruction,
      ...(payload?.sourceKind ? { sourceKind: payload.sourceKind } : {}),
      ...(payload?.sourceText ? { sourceText: payload.sourceText } : {}),
      ...(payload?.sourcePath ? { sourcePath: payload.sourcePath } : {}),
      ...(payload?.requirements ? { requirements: payload.requirements } : {}),
      ...(payload?.targetAudience ? { targetAudience: payload.targetAudience } : {}),
      ...(payload?.episodeCount ? { episodeCount: payload.episodeCount } : {}),
      ...(payload?.episodeDuration ? { episodeDuration: payload.episodeDuration } : {}),
      ...(payload?.referenceMode ? { referenceMode: payload.referenceMode } : {}),
      ...(payload?.projectId ? { projectId: payload.projectId } : {}),
      ...(payload?.outDir ? { outDir: payload.outDir } : {}),
    };
  } else if (args.requestedIntent === "translation_create") {
    const payload = actionPayload?.translationCreate;
    const filePath = requirePayloadText(payload?.filePath, pick(lang, "确认创建翻译项目缺少文件路径，请重新生成确认卡。", "The translation confirmation is missing a file path. Regenerate the confirmation card."));
    const sourceLanguage = requirePayloadText(payload?.sourceLanguage, pick(lang, "确认创建翻译项目缺少源语言，请重新生成确认卡。", "The translation confirmation is missing a source language. Regenerate the confirmation card."));
    const targetLanguage = requirePayloadText(payload?.targetLanguage, pick(lang, "确认创建翻译项目缺少目标语言，请重新生成确认卡。", "The translation confirmation is missing a target language. Regenerate the confirmation card."));
    tool = createTranslationCreateTool(args.root, { actionPayload });
    params = {
      filePath,
      sourceLanguage,
      targetLanguage,
      ...(payload?.title ? { title: payload.title } : {}),
      ...(payload?.segmentMaxChars ? { segmentMaxChars: payload.segmentMaxChars } : {}),
    };
  } else if (args.requestedIntent === "play_start") {
    const payload = actionPayload?.playStart;
    const title = requirePayloadText(payload?.title, pick(lang, "确认启动互动世界缺少标题，请重新生成确认卡。", "The interactive world start confirmation is missing a title. Regenerate the confirmation card."));
    const fallbackScene = [payload?.premise, args.instruction].filter((part): part is string => typeof part === "string" && part.trim().length > 0).join("\n\n");
    const initialScene = isUsablePlayInitialScene(payload?.initialScene)
      ? payload?.initialScene?.trim()
      : fallbackScene.trim();
    const confirmedActionPayload: ActionPayload | undefined = actionPayload
      ? {
        ...actionPayload,
        playStart: {
          ...payload,
          title,
          ...(initialScene ? { initialScene } : {}),
        },
      }
      : undefined;
    tool = createPlayStartTool(args.pipeline, args.root, args.sessionId, args.playMode, { actionPayload: confirmedActionPayload });
    params = {
      title,
      ...(payload?.premise ? { premise: payload.premise } : {}),
      ...(payload?.worldContract ? { worldContract: payload.worldContract } : {}),
      ...(payload?.visualContract ? { visualContract: payload.visualContract } : {}),
      ...(payload?.mode ? { mode: payload.mode } : {}),
      ...(initialScene ? { initialScene } : {}),
      ...(payload?.suggestedActions ? { suggestedActions: payload.suggestedActions } : {}),
    };
  } else if (args.requestedIntent === "draft_structure") {
    const payload = actionPayload?.draftStructure;
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    const agentCtx = args.pipeline.createAgentContext("film-authoring", projectId);
    const deps = filmLLMDepsFromClient(agentCtx.client, agentCtx.model);
    tool = createDraftStructureTool(args.root, projectId, deps, lang);
    params = {
      instruction: payload?.instruction?.trim() || args.instruction,
    };
  } else if (args.requestedIntent === "connect_choice") {
    const payload = actionPayload?.connectChoice;
    if (!payload?.node) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认连接选择缺少节点数据，请重新生成确认卡。", "The connect-choice confirmation is missing node data. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createConnectChoiceTool(args.root, projectId);
    params = {
      node: payload.node,
    };
  } else if (args.requestedIntent === "remove_node") {
    const payload = actionPayload?.removeNode;
    if (!payload?.nodeId) {
      throw new ApiError(400, "CONFIRMED_ACTION_PAYLOAD_INCOMPLETE", pick(lang, "确认删除节点缺少 nodeId，请重新生成确认卡。", "The remove-node confirmation is missing a nodeId. Regenerate the confirmation card."));
    }
    const projectId = payload?.projectId ?? args.bookId;
    if (!projectId) throw new ApiError(400, "INVALID_ID", "interactive-film action requires a project id (bookId)");
    tool = createRemoveNodeTool(args.root, projectId);
    params = {
      nodeId: payload.nodeId,
    };
  } else {
    throw new ApiError(400, "UNSUPPORTED_CONFIRMED_ACTION", `Unsupported confirmed action: ${args.requestedIntent}`);
  }

  if (args.promptRefs?.length) params.promptRefs = args.promptRefs;
  const exec: CollectedToolExec = {
    id,
    tool: tool.name,
    agent,
    label: resolveToolLabel(tool.name, agent, lang),
    status: "running",
    args: params,
    stages: agent ? pipelineStages(agent, lang)?.map(label => ({ label, status: "pending" as const })) : undefined,
    startedAt: Date.now(),
  };

  await args.onTaskChange(exec);

  // background: true 标明这是后台生产任务的工具启动（聊天轮工具不带）。
  // free-text 命中写章启发式时前端在发送时无法预知这轮会按任务执行，
  // 收到这个标记后把该轮从聊天轮重分类为任务轮。
  broadcast("tool:start", {
    sessionId: args.streamSessionId,
    id,
    tool: tool.name,
    args: params,
    stages: exec.stages?.map(stage => stage.label),
    background: true,
  });

  try {
    const result = await withPromptContext({ bookId: args.bookId ?? undefined, refs: args.promptRefs }, () => tool.execute(
      id,
      params as never,
      args.signal,
      (partialResult: unknown) => {
        const progress = toolResultText(partialResult, lang);
        if (progress) exec.logs = [...(exec.logs ?? []), progress].slice(-80);
        void args.onTaskChange(exec).catch(() => undefined);
      },
    ));
    // 工具可以在结果里带 isError=true 表示"执行完成但结果需要人工处理"
    //（如写章完成但审稿未通过）：任务卡按错误态展示，请求仍按成功返回结果文本。
    const resultIsError = Boolean((result as { isError?: boolean } | null | undefined)?.isError);
    exec.status = resultIsError ? "error" : "completed";
    exec.completedAt = Date.now();
    exec.result = toolResultText(result, lang);
    exec.details = (result as { details?: unknown } | undefined)?.details;
    exec.stages = exec.stages?.map(stage => ({ ...stage, status: "completed" as const }));
    await args.onTaskChange(exec);
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: tool.name,
      result,
      details: exec.details,
      isError: resultIsError,
    });
    return exec;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = { content: [{ type: "text", text: message }] };
    exec.status = "error";
    exec.completedAt = Date.now();
    exec.error = message;
    await args.onTaskChange(exec);
    broadcast("tool:end", {
      sessionId: args.streamSessionId,
      id,
      tool: tool.name,
      result,
      isError: true,
    });
    throw new ConfirmedActionExecutionError(message, exec, error);
  }
}

interface StudioBookListSummary {
  readonly id: string;
  readonly title: string;
  readonly genre: string;
  readonly status: string;
  readonly chaptersWritten: number;
  readonly [key: string]: unknown;
}

// --- Event bus for SSE ---

type EventHandler = (event: string, data: unknown) => void;

/**
 * SSE 订阅者，**带主人**。
 *
 * 从前这里是 `Set<EventHandler>`：谁连上都收到全部 114 种广播——
 * 张三写书，李四的浏览器就拿到张三的 bookId、章节标题、流水线日志。
 * 那不是性能问题，是越权。
 *
 * 现在按「事件是谁引发的」路由：请求身份走 AsyncLocalStorage，
 * 后台流程用 runAsUser 包上主人（见 auth-context）。
 */
interface Subscriber {
  readonly userId: string | null;
  readonly handler: EventHandler;
  /**
   * 正在围观哪本书（已校验过资格）。null = 只看自己的事件。
   *
   * 记在订阅上而不是查库：每条事件都去查一次「他能不能看这本书」，一场
   * 群聊几十条 delta 就是几十次查询 × 每个围观者。资格在**连接建立时**
   * 校验一次，断线重连自然会再校验一次。
   */
  readonly watching: string | null;
  /**
   * 对正在看的那本书有写权限（发起人 / 共创者）。共创者之间互相能看到对方触发的
   * 创作进度（带 bookId 的事件）；围观者只拿群聊。同样在连接建立时算一次。
   */
  readonly coWriter?: boolean;
  readonly connectionId?: string;
  readonly sessionId?: string;
  /** 谁在看——给围观者列表用。 */
  readonly displayName: string;
}
const subscribers = new Set<Subscriber>();

/**
 * 可以让**同一本书的围观者**一起收到的事件。
 *
 * 这是对「只推给引发者」那条规则的一处**明确放宽**，所以名单要短、要具体：
 * 只有剧场里那条看得见的流（谁在说话、说了什么、新一轮开演）。
 *
 * 不进这个名单的典型：log / llm:progress / write:* —— 它们带着别人的
 * 提示词、报错、章节内容，围观者不该看到。加东西进来之前先问一句：
 * 这条事件的 payload 会不会出现在剧场画面之外。
 */
const SPECTATABLE_EVENTS: ReadonlySet<string> = new Set([
  "theater:message",
  "theater:speaking",
  "theater:delta",
  "theater:speaking-end",
  "chat:round",
]);

/**
 * 与具体某个人无关、所有人都该收到的事件。
 *
 * 只放**不含任何用户数据**的信号：连接保活、服务端能力变化。
 * 加东西进来之前先问一句：这条事件的 payload 里有没有别人的书名、
 * 章节、日志？有就不能进。
 */
const PUBLIC_EVENTS: ReadonlySet<string> = new Set(["ping"]);
const bookCreateStatus = new Map<string, { status: "creating" | "error"; error?: string }>();

// 内存缓存：service -> 模型列表；挡住对真实 LLM /models 的重复探测。
// 永久缓存（2026-10-07 老板定案：模型目录不做时间过期）——只有 ?refresh=1
// 覆盖写，服务配置/密钥变更或删除时按用户与服务清理（见 model-resolver.ts）。
const userModelCacheKey = (service: string) => JSON.stringify([currentIdentity().userId, service]);

/** 保存模型配置时用的探测：只查缓存，不打网络。 */
function cachedModelProbe(service: string): Promise<ReadonlyArray<{ readonly id: string }>> {
  const hit = modelListByService.get(userModelCacheKey(service));
  if (!hit) return Promise.resolve([]);
  return Promise.resolve(hit.models);
}

type LLMConfigSource = "env" | "studio";

interface EnvConfigSummary {
  detected: boolean;
  provider: string | null;
  service?: string | null;
  baseUrl: string | null;
  model: string | null;
  hasApiKey: boolean;
}

interface EnvConfigValues extends EnvConfigSummary {
  apiKey: string | null;
}

interface EnvConfigStatus {
  project: EnvConfigSummary;
  global: EnvConfigSummary;
  effectiveSource: "project" | "global" | null;
  runtimeUsesEnv: false;
}

interface ServiceProbeResult {
  ok: boolean;
  models: Array<{ id: string; name: string }>;
  selectedModel?: string;
  apiFormat?: "chat" | "responses";
  stream?: boolean;
  baseUrl?: string;
  modelsSource?: "api" | "fallback";
  error?: string;
}

// 工厂任务日志：SSE 是实时推送（换浏览器/刷新即丢），生产过程要素
// (七步步骤/LLM 进度/创作流式增量/错误)按书留一份**内存环形缓冲**（每书最近
// 300 条），页面刷新后仍能回看本次进程内的历史。**绝不落盘、绝不进对象存储**：
// 曾写进书文件门面，59MB 的日志每次追加都整文件重传 + 多存一份哈希副本，
// 两天在七牛写出 200GB（2026-10-07 事故）。日志是排障数据不是书稿，重启即弃。
const RUN_LOG_BUFFER_LIMIT = 300;
const runLogBuffers = new Map<string, Array<{ event: string; data: unknown; ts: number }>>();

function appendRunLogBuffer(bookId: string, entry: { event: string; data: unknown; ts: number }): void {
  let buffer = runLogBuffers.get(bookId);
  if (!buffer) {
    buffer = [];
    runLogBuffers.set(bookId, buffer);
  }
  buffer.push(entry);
  if (buffer.length > RUN_LOG_BUFFER_LIMIT) buffer.splice(0, buffer.length - RUN_LOG_BUFFER_LIMIT);
}

// 模块级项目根(createStudioServer 启动时设置;broadcast 在模块级,事件归属需要它)。
let studioRoot: string | null = null;

async function appendRunLog(bookId: string, entry: { event: string; data: unknown; ts: number }): Promise<void> {
  appendRunLogBuffer(bookId, entry);
}

// 当前活跃的工厂任务上下文(executeFactoryBuild 运行时设置):log/llm:progress
// 事件本身不带 bookId,靠它归属到正在跑的书;creation-loop 事件自带 loopId。
let currentFactoryBookId: string | null = null;
let currentFactoryLoopId: string | null = null;

function broadcast(event: string, data: unknown): void {
  const isTextDelta = event === "creation-loop:text" && (data as { phase?: unknown })?.phase === "delta";
  if (!isTextDelta && (event.startsWith("creation-loop") || event.startsWith("tianyan"))) {
    console.log(`[sse] ${event} subscribers=${subscribers.size}${(data as { loopId?: string })?.loopId ? ` loop=${(data as { loopId?: string }).loopId}` : ""}`);
  }
  // 持久化到书内日志(工厂任务生产过程要素):creation-loop 事件按自带 bookId;
  // log/llm:progress 无 bookId → 归到当前活跃工厂任务。
  // 高频正文流式 delta 不写控制台与 runLogBuffers，避免几秒内挤掉生命周期与报错日志。
  if (!isTextDelta && (event === "log" || event.startsWith("creation-loop") || event === "llm:progress")) {
    const d = data as Record<string, unknown>;
    const bookId = typeof d.bookId === "string" && d.bookId
      ? d.bookId
      : currentFactoryBookId && (event.startsWith("creation-loop") || (typeof d.loopId === "string" && d.loopId === currentFactoryLoopId) || event === "log" || event === "llm:progress")
        ? currentFactoryBookId
        : null;
    if (bookId) {
      void appendRunLog(bookId, { event, data, ts: Date.now() });
    }
  }
  /*
   * 路由：只推给引发这条事件的人。
   *
   * 拿不到身份的事件**谁也不推**（PUBLIC_EVENTS 除外）。宁可少推一条让
   * 界面等下一次轮询，也不能把别人的书名和日志推到这个人屏幕上——
   * 「拿不到主人就广播给所有人」正是要修掉的那个行为。
   */
  const audience = currentIdentity().userId;
  const isPublic = PUBLIC_EVENTS.has(event);

  if (!isPublic && !audience) {
    if (process.env.SKOOB_DEBUG_SSE) {
      console.warn(`[sse] 事件无归属，未推送：${event}`);
    }
    return;
  }
  deliverLocally(event, data, audience);
  // 多实例：带书 id 的低频事件转给其他实例（book-event-relay）。
  bookEventRelay?.publish(event, data, audience);
}

/** 本进程上的订阅者里，谁该收到这条事件（本地广播与跨实例中继共用）。 */
function deliverLocally(event: string, data: unknown, audience: string | null): void {
  if (event === "chapter:thinking-sync") {
    const {bookId, connectionId} = data as {bookId: string; connectionId: string};
    const current = currentChapterThinking(bookId);
    if (current && audience) {
      for (const part of thinkingFragments(current)) {
        bookEventRelay?.publish("chapter:thinking", {...part, connectionId}, audience);
      }
    }
    return;
  }
  if (event === "intent:thinking-sync") {
    const { sessionId, connectionId } = data as { sessionId: string; connectionId: string };
    const current = audience && currentIntentThinking(audience, sessionId);
    if (current) {
      for (const part of thinkingFragments(current)) {
        bookEventRelay?.publish("intent:thinking", { ...part, connectionId }, audience);
      }
    }
    return;
  }
  const isPublic = PUBLIC_EVENTS.has(event);
  /*
   * 围观：剧场那条流额外推给「正在看这本书」的人。
   *
   * 资格在连接建立时就校验过（见 /api/v1/events 的 watching），这里只比
   * bookId，不再查库——一场群聊几十条 delta，每条都查一次库是白花的钱。
   */
  const spectateBook = SPECTATABLE_EVENTS.has(event)
    ? (data as { bookId?: unknown } | null)?.bookId
    : undefined;
  const spectatable = typeof spectateBook === "string" && spectateBook.length > 0 ? spectateBook : null;
  // 共创：带 bookId 的事件（创作循环进度、编剧室变化、正文阶段）也推给正在看这本书的其他写作者。
  const eventBook = (data as { bookId?: unknown } | null)?.bookId;
  const coWriterBook = typeof eventBook === "string" && eventBook.length > 0 ? eventBook : null;
  for (const sub of subscribers) {
    const mine = audience !== null && sub.userId === audience;
    const watching = spectatable !== null && sub.watching === spectatable;
    const coWriting = coWriterBook !== null && sub.coWriter === true && sub.watching === coWriterBook;
    if (event === "chapter:thinking") {
      const {connectionId} = data as ChapterThinkingChunk & {connectionId?: string};
      if (connectionId && sub.connectionId !== connectionId) continue;
      if (!coWriting) continue;
    }
    if (event === "intent:thinking") {
      const { sessionId, connectionId } = data as IntentThinkingChunk & { connectionId?: string };
      if (!mine || sub.sessionId !== sessionId || (connectionId && sub.connectionId !== connectionId)) continue;
    }
    if (isPublic || mine || watching || coWriting) sub.handler(event, data);
  }
}

/** 跨实例中继：正式启动服务时才开（startStudioServer），测试里建 app 不开。 */
let bookEventRelay: BookEventRelay | null = null;

/**
 * 把七步编排状态持久化到 book.json(刷新可恢复:面板/轮询/锁定态不丢)。
 * 写失败只告警不阻塞主流程(与 tianyanGraphId 持久化同策略)。
 */
/**
 * 现在有谁在看这本书。
 *
 * 数据来自**活着的 SSE 连接**，不是一张表：连接断了人就走了，不需要心跳、
 * 不需要 TTL 清理，也不会出现「表里说他在，其实浏览器早关了」。
 *
 * ⚠️ 只覆盖**这个进程**上的连接。多实例部署时，两个人可能连在不同实例上，
 * 彼此看不见对方，剧场流也不会互相推——那要一条跨实例的事件总线
 * （PG LISTEN/NOTIFY 或 Redis），现在还没有。单实例下行为是完整的。
 */
function spectatorsOf(bookId: string): ReadonlyArray<{ userId: string; name: string }> {
  const seen = new Map<string, string>();
  for (const sub of subscribers) {
    if (sub.watching !== bookId || !sub.userId) continue;
    // 一个人开两个标签页算一个人。
    if (!seen.has(sub.userId)) seen.set(sub.userId, sub.displayName);
  }
  return [...seen].map(([userId, name]) => ({ userId, name }));
}

/** 进场/离场都要让同一本书的其他人看到。 */
function broadcastSpectators(bookId: string): void {
  const list = spectatorsOf(bookId);
  const payload = { bookId, spectators: list };
  for (const sub of subscribers) {
    if (sub.watching === bookId) sub.handler("theater:spectators", payload);
  }
}

function createLoopStatusPersister(bookConfigState: StateManager) {
  // book.json 写入串行化(按书):status 持久化 / graphId 持久化 / 步骤产出等
  // 多处并发 read-modify-write 同一文件会交错 writeFile 把 book.json 写坏
  // (JSON.parse 失败 → GET /books/:id 404 "Book not found")。
  const writeQueues = new Map<string, Promise<void>>();

  async function updateBookConfig(
    bookId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    const key = `book:${bookId}`;
    const previous = writeQueues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const bookCfg = await bookConfigState.loadBookConfig(bookId);
      // 合并流程状态，保留策略与创作指令；服务/模型只在首个确认门前临时保留。
      const patchLoop = (patch as { creationLoop?: Record<string, unknown> }).creationLoop;
      const currentLoop = (bookCfg as { creationLoop?: Record<string, unknown> }).creationLoop;
      const nextLoop = { ...(currentLoop ?? {}), ...(patchLoop ?? {}) };
      if (nextLoop.initializationModelPending !== true
        || typeof nextLoop.service !== "string" || !nextLoop.service.trim()
        || typeof nextLoop.model !== "string" || !nextLoop.model.trim()) {
        delete nextLoop.initializationModelPending;
        delete nextLoop.service;
        delete nextLoop.model;
      }
      // saveBookConfig 而不是 saveBookConfigAt：后者只物化本地副本，
      // 用它等于把 creationLoop/graphId 这些**运行期状态**写进磁盘却不落库，
      // 换台机器全丢。creationLoop/tianyanGraphId 不在 core 的 BookConfig
      // 静态类型里，所以这里断言一次。
      await bookConfigState.saveBookConfig(bookId, {
        ...bookCfg,
        ...patch,
        ...((currentLoop || patchLoop) ? { creationLoop: nextLoop } : {}),
      } as Parameters<typeof bookConfigState.saveBookConfig>[1]);
    });
    writeQueues.set(key, next);
    try {
      await next;
    } finally {
      if (writeQueues.get(key) === next) writeQueues.delete(key);
    }
  }

  return {
    async persistCreationLoop(
      bookId: string,
      patch: Partial<Omit<PersistedCreationLoop, "updatedAt">>,
    ): Promise<void> {
      try {
        await updateBookConfig(bookId, {
          creationLoop: {
            ...(patch as Partial<PersistedCreationLoop>),
            updatedAt: Date.now(),
          },
        });
        console.log(`[creation-loop] status persisted: ${bookId} status=${patch.status ?? ""} pipeline=${patch.pipelineState ?? ""}`);
      } catch (statusError) {
        console.warn(`[creation-loop] status persist skipped for ${bookId}: ${(statusError as Error).message}`);
      }
    },
    /** 通用顶层字段持久化(与 status 同一串行队列,防并发写坏 book.json)。 */
    async persistBookField(bookId: string, patch: { tianyanGraphId?: string; storyDirection?: string; authorInstruction?: string; templateIds?: string[]; tianyanSimDir?: string; creationMode?: string; inheritScope?: string; sourceInheritance?: unknown }): Promise<void> {
      try {
        await updateBookConfig(bookId, patch);
      } catch (bookError) {
        console.warn(`[creation-loop] book field persist skipped for ${bookId}: ${(bookError as Error).message}`);
      }
    },
    /**
     * 和 persistBookField 同一条串行写队列，但**写失败要抛**。
     *
     * persistBookField 是后台副作用（graphId/simDir 之类），写丢了不该阻塞创作；
     * 而模式切换是用户当面点的操作，静默失败等于骗他——他看到切换成功，
     * 刷新回来又变回去了。
     */
    async updateBookFieldStrict(bookId: string, patch: Record<string, unknown>): Promise<void> {
      await updateBookConfig(bookId, patch);
    },
  };
}

/**
 * 包装广播:creation-loop:* 事件发生时同步把最新状态落盘 book.json。
 * 事件里没有的状态(如 completed/error)按事件类型补全。
 */
function createLoopStatusBroadcast(
  emit: (event: string, data: unknown) => void,
  persist: (bookId: string, patch: Partial<Omit<PersistedCreationLoop, "updatedAt">>) => Promise<void>,
  onStepOutput?: (bookId: string, stepId: string, output: Readonly<Record<string, unknown>>, receiptId: string) => void,
  deps?: { readonly root: string; readonly getCachedConfig: () => { llm: { provider: string; model: string } }; readonly appendSessionMessages?: typeof appendManualSessionMessages; readonly readSyncDirectory?: (loopId: string) => Promise<WorkflowSnapshot> },
): (event: string, data: unknown) => void {
  // 已写回过会话的步骤产物去重(同一 awaiting_review 步骤可能多次广播)。
  const writtenSteps = new Set<string>();
  // 七步步骤 → 六师(后端权威映射——前端按真实执行师显示,不再前端自行推导)。
  const craftByStep: Readonly<Record<string, string>> = {
    intent: "planner",
    worldview: "planner",
    title_synopsis: "planner",
    outline: "planner",
    character: "composer",
    chapter_plan: "planner",
    chapter_write: "writer",
  };
  const craftForStep = (stepId: string): string | undefined => {
    const base = stepId.split("-")[0] ?? stepId;
    return craftByStep[base];
  };
  return (event: string, data: unknown): void => {
    // craft 版 emit 后必须继续走下方 persist/步骤产出写回(不能 return——
    // 否则所有带 craft 的 creation-loop 事件都跳过状态持久化与产出写回,
    // 刷新后书状态不更新、会话里也永远没有可确认的步骤产出消息)。
    let publicData = data;
    if (event.startsWith("creation-loop:") && data && typeof data === "object") {
      const payload = data as { snapshot?: WorkflowSnapshot | null; progress?: WorkflowSnapshot };
      const stepId = (payload.progress ?? payload.snapshot)?.currentStepId;
      const craft = stepId ? craftForStep(stepId) : undefined;
      if (payload.progress) {
        // Clients with a directory can apply a start transition. Other clients reconcile via GET.
        const { progress, ...eventData } = payload;
        publicData = { ...eventData, version: progress.version, ...(craft ? { craft } : {}),
          progress: { ...progress, steps: progress.steps.filter(row => row.status === "running" && row.id === stepId)
            .map(row => ({ ...row, output: null, artifacts: [] })) } };
      } else if (payload.snapshot?.steps || craft) publicData = {
        ...payload,
        ...(payload.snapshot?.steps ? { snapshot: workflowSnapshotView(payload.snapshot, { view: "workbench" }) } : {}),
        ...(craft ? { craft } : {}),
      };
    }
    emit(event, publicData);
    if (!event.startsWith("creation-loop:")) return;
    const eventData = data as {
      readonly progress?: WorkflowSnapshot;
      readonly bookId?: string;
      readonly loopId?: string;
      readonly status?: string;
      readonly error?: string;
      readonly snapshot?: {
        readonly status?: string;
        readonly steps?: ReadonlyArray<{ readonly id: string; readonly type: string; readonly attempt: number; readonly status: string; readonly output?: Readonly<Record<string, unknown>> | null }>;
      } | null;
    };
    const payload = eventData.progress ? { ...eventData, snapshot: eventData.progress } : eventData;
    if (!payload.bookId || !payload.loopId) return;
    const snapshotStatus = payload.snapshot?.status;
    const rawStatus = event === "creation-loop:completed"
      ? "completed"
      : event === "creation-loop:error"
        ? "error"
        : (payload.status ?? snapshotStatus);
    if (!rawStatus) return;
    // 客户端云端同步（统一上报组件）：所有 creation-loop:* 事件都流经这里，一处挂钩全步骤覆盖。
    void reportLoopEventToCloud(payload, eventData.progress ? deps?.readSyncDirectory : undefined);
    void persist(payload.bookId, {
      loopId: payload.loopId,
      status: normalizePersistedLoopStatus(rawStatus),
      // 只有 error 事件才写 error;其余事件(advanced/started/completed)显式清空——
      // 否则重试成功后书状态仍挂着上次的「大纲前仿真失败」,前端把 awaiting_review
      // 误读成错误态、不显示确认/取消卡。
      ...(event === "creation-loop:error"
        ? { error: payload.error ?? "七步编排失败" }
        : { error: undefined }),
    });
    // 编排失败(advance/步骤失败):错误消息作为会话消息流最新一条(面板最下方,
    // Agent 操作习惯——不做顶部提示条)+ 带 exec 供前端渲染「重试」按钮
    // (重试 = loop_advance——resume 后重新执行中断的步骤)。
    // 同时广播 agent:complete 解锁前端 streaming 锁(否则输入框永远锁住)。
    if (event === "creation-loop:error") {
      const errorText = typeof payload.error === "string" && payload.error.trim()
        ? payload.error.trim()
        : "七步编排失败";
      void (async () => {
        try {
          const sessions = await listBookSessions(deps?.root ?? "", payload.bookId!);
          await Promise.all(sessions.map(async (session) => {
            try {
              const errorExec: CollectedToolExec = {
                id: `novel-loop-error-${Date.now()}`,
                tool: "novel_loop_error",
                agent: "creation-loop",
                label: "本次推进异常",
                status: "error",
                error: errorText,
                startedAt: Date.now(),
                completedAt: Date.now(),
                result: errorText,
                args: {},
              };
              // 1) 错误消息写入消息流末尾(面板滚动最下方,最新一条)。
              const cachedCfg = deps?.getCachedConfig();
              await (deps?.appendSessionMessages ?? appendManualSessionMessages)(deps?.root ?? "", session.sessionId, [
                manualToolAssistantMessage(
                  `本次推进遇到异常：${errorText}\n\n已保存的正文和进度会保留。请以下方最新任务状态为准；若仍停在失败状态，可点击「重试」接续当前步骤。`,
                  errorExec,
                  cachedCfg?.llm.provider ?? "",
                  cachedCfg?.llm.model ?? "",
                ),
              ], "", manualToolAppendOptions(session.sessionKind ?? "book", errorExec));
              // 2) agent:complete 按会话配对(前端 sessionMatchesEvent 过滤——
              // 不带 sessionId 不生效)——解锁该会话的 streaming 锁。
              emit("agent:complete", {
                instruction: "编排失败",
                activeBookId: payload.bookId,
                sessionId: session.sessionId,
                sessionKind: session.sessionKind ?? "book",
              });
            } catch {
              // 单会话写失败不影响主流程。
            }
          }));
        } catch {
          // 会话写入失败不影响错误广播。
        }
      })();
    }
    // 步骤产出写回会话(渲染层):任何 LLM 输出都要在会话里可见。
    if (onStepOutput && payload.snapshot?.steps) {
      for (const step of payload.snapshot.steps) {
        // 工厂 run 用 autoReview 自动确认(步骤不等确认即推进,不会停在 awaiting_review),
        // 因此触发条件放宽:任何有产出的步骤都写回会话(去重防重复)——聊天面板可见七步进展。
        if (!step.output || Object.keys(step.output).length === 0) continue;
        // intent 步产出 = 建书意图卡内容,已在聊天会话里以意图卡展示,
        // 不重复写回(否则同一意图内容显示两次)。
        if (step.type === "intent") continue;
        const key = `${payload.loopId}:${step.id}:${step.attempt}`;
        if (writtenSteps.has(key)) continue;
        writtenSteps.add(key);
        // 传完整步骤 id(如 chapter_write-2):前端确认按钮按它精确匹配当前
        // awaiting_review 步骤——只传 type(chapter_write)会让章节循环的多轮
        // 正文产出卡全部显示确认按钮,点错步骤确认失败。
        onStepOutput(payload.bookId, step.id, step.output, `creation-step-output-${key}`);
      }
    }
  };
}

function deriveBookIdFromTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 30);
}

async function completeBookExists(bookDir: string): Promise<boolean> {
  try {
    await access(join(bookDir, "book.json"));
    await access(join(bookDir, "story", "story_bible.md"));
    return true;
  } catch {
    return false;
  }
}

interface DirtyBookDirectory {
  readonly id: string;
  readonly path: string;
  readonly reason: string;
}

/**
 * Scans every subdirectory under `<root>/books` and reports directories that
 * cannot be loaded as a book: either `book.json` is missing, or it exists but
 * fails to parse (corrupt). Healthy books are skipped.
 */
async function scanDirtyBookDirectories(
  state: StateManager,
  root: string,
): Promise<ReadonlyArray<DirtyBookDirectory>> {
  const booksRoot = join(root, "books");
  let entries: string[];
  try {
    const dirents = await readdir(booksRoot, { withFileTypes: true });
    entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const dirty: DirtyBookDirectory[] = [];
  for (const id of entries) {
    if (!isSafeBookId(id)) continue;
    const bookDir = join(booksRoot, id);
    const bookJsonPath = join(bookDir, "book.json");
    try {
      await access(bookJsonPath);
    } catch {
      dirty.push({ id, path: bookDir, reason: "缺少 book.json" });
      continue;
    }
    try {
      await state.loadBookConfig(id);
    } catch (error) {
      dirty.push({
        id,
        path: bookDir,
        reason: error instanceof Error ? `book.json 损坏：${error.message}` : "book.json 损坏",
      });
    }
  }
  return dirty;
}

function resolveArchitectBookIdFromArgs(args?: Record<string, unknown>): string | null {
  if (!args || args.agent !== "architect" || args.revise === true) return null;
  if (typeof args.bookId === "string" && args.bookId.trim()) return args.bookId.trim();
  if (typeof args.title === "string" && args.title.trim()) {
    return deriveBookIdFromTitle(args.title) || null;
  }
  return null;
}

function resolveCreatedBookIdFromToolExecs(execs: ReadonlyArray<CollectedToolExec>): string | null {
  for (let i = execs.length - 1; i >= 0; i -= 1) {
    const exec = execs[i];
    if (exec.tool !== "sub_agent" || exec.agent !== "architect" || exec.status !== "completed") continue;

    const details = exec.details as { kind?: unknown; bookId?: unknown } | undefined;
    if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
      return details.bookId.trim();
    }
  }
  return null;
}

function resolveCreatedBookIdFromDetails(details: Readonly<Record<string, unknown>> | undefined): string | null {
  if (details?.kind === "book_created" && typeof details.bookId === "string" && details.bookId.trim()) {
    return details.bookId.trim();
  }
  return null;
}

async function loadStudioBookListSummary(
  state: StateManager,
  bookId: string,
): Promise<StudioBookListSummary> {
  const book = await state.loadBookConfig(bookId);
  const nextChapter = await state.getNextChapterNumber(bookId);
  return { ...book, chaptersWritten: nextChapter - 1 };
}

function normalizeConfigSource(value: unknown): LLMConfigSource {
  return value === "studio" ? "studio" : "env";
}

function mergeServiceConfig(existing: readonly ServiceEntry[], updates: ServiceConfigEntry[]): ServiceEntry[] {
  const merged = new Map<string, ServiceEntry>(existing.map((entry) => [serviceConfigKey(entry), entry]));
  for (const update of updates) {
    const key = serviceConfigKey(update);
    if (!isRentalVideoService(key)) {
      merged.set(key, update);
      continue;
    }
    const registered = merged.get(key);
    if (!registered?.runtimeProfilePath && !registered?.sshEndpoint) continue;
    merged.set(key, {
      ...registered,
      name: update.name ?? registered.name,
      baseUrl: localH3BaseUrl(update.baseUrl ?? registered.baseUrl ?? localH3DefaultBaseUrl),
    });
  }
  return [...merged.values()];
}

/**
 * 生图配置 → `{service, model}`。
 *
 * 预置的那几家（kkaiapi 等）按 preset 校正模型；**自建端点原样接受**——
 * 生成那条路早就支持 `custom:*` 了，这里却只认预置，于是用户明明配好了
 * agnes 生图，设置页显示「未配置」。两处对同一件事的判断必须一致。
 */
function normalizeCoverConfig(raw: unknown): { service: string; model: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const service = typeof record.service === "string" ? record.service.trim() : "";
  if (!service) return undefined;
  const requestedModel = typeof record.model === "string" ? record.model.trim() : "";

  const preset = resolveCoverProviderPreset(service);
  if (!preset) {
    // 自建端点：模型清单我们不知道，用户写什么就是什么。没写模型才算没配。
    return isCustomServiceId(service) && requestedModel ? { service, model: requestedModel } : undefined;
  }
  const model = requestedModel && preset.models.includes(requestedModel)
    ? requestedModel
    : preset.defaultModel;
  return { service: preset.service, model };
}

async function saveRawConfig(root: string, config: Record<string, unknown>): Promise<void> {
  await writeFile(join(root, "skoob.json"), JSON.stringify(config, null, 2), "utf-8");
}

type ChapterReviewMode = "auto" | "manual";

function normalizeChapterReviewMode(mode: unknown): ChapterReviewMode {
  return mode === "manual" ? "manual" : "auto";
}

function readProjectChapterReviewMode(config: Record<string, unknown>): ChapterReviewMode {
  const writing = config.writing && typeof config.writing === "object" && !Array.isArray(config.writing)
    ? config.writing as Record<string, unknown>
    : {};
  return normalizeChapterReviewMode(writing.reviewMode);
}

function readBookChapterReviewMode(rawBook: Record<string, unknown>): ChapterReviewMode | undefined {
  const writing = rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing)
    ? rawBook.writing as Record<string, unknown>
    : undefined;
  if (!writing || writing.reviewMode !== "manual" && writing.reviewMode !== "auto") return undefined;
  return writing.reviewMode;
}

async function loadRawBookConfig(state: StateManager, bookId: string): Promise<Record<string, unknown>> {
  // 书配置的真相在 StateManager 的存储（生产=PG book 表，测试=同一持久层单例）。
  const stored = await state.readBookConfigAt(state.bookDir(bookId)).catch(() => null);
  return (stored as Record<string, unknown>) ?? {};
}


function unquoteEnvValue(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toEnvConfigSummary(values: EnvConfigValues): EnvConfigSummary {
  return {
    detected: values.detected,
    provider: values.provider,
    service: values.service ?? null,
    baseUrl: values.baseUrl,
    model: values.model,
    hasApiKey: values.hasApiKey,
  };
}

async function readEnvConfigValues(path: string): Promise<EnvConfigValues> {
  try {
    const raw = await readFile(path, "utf-8");
    const values = new Map<string, string>();

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match) continue;
      const [, key, value] = match;
      values.set(key, unquoteEnvValue(value));
    }

    const provider = values.get("SKOOB_LLM_PROVIDER") ?? null;
    const service = values.get("SKOOB_LLM_SERVICE") ?? null;
    const baseUrl = values.get("SKOOB_LLM_BASE_URL") ?? null;
    const model = values.get("SKOOB_LLM_MODEL") ?? null;
    const apiKey = values.get("SKOOB_LLM_API_KEY") ?? "";
    const detected = Boolean(provider || service || baseUrl || model || apiKey);

    return {
      detected,
      provider,
      service,
      baseUrl,
      model,
      hasApiKey: apiKey.length > 0,
      apiKey: apiKey.length > 0 ? apiKey : null,
    };
  } catch {
    return {
      detected: false,
      provider: null,
      service: null,
      baseUrl: null,
      model: null,
      hasApiKey: false,
      apiKey: null,
    };
  }
}

async function readEnvConfigStatus(root: string): Promise<EnvConfigStatus> {
  const project = await readEnvConfigValues(join(root, ".env"));
  const global = await readEnvConfigValues(GLOBAL_ENV_PATH);
  return {
    project: toEnvConfigSummary(project),
    global: toEnvConfigSummary(global),
    effectiveSource: project.detected ? "project" : global.detected ? "global" : null,
    runtimeUsesEnv: false,
  };
}

async function readEffectiveEnvConfigValues(root: string): Promise<{ source: "project" | "global"; values: EnvConfigValues } | null> {
  const project = await readEnvConfigValues(join(root, ".env"));
  if (project.detected) return { source: "project", values: project };
  const global = await readEnvConfigValues(GLOBAL_ENV_PATH);
  if (global.detected) return { source: "global", values: global };
  return null;
}

function buildProbePlans(
  preferredApiFormat: "chat" | "responses" | undefined,
  preferredStream: boolean | undefined,
): Array<{ apiFormat: "chat" | "responses"; stream: boolean }> {
  const candidates: Array<{ apiFormat: "chat" | "responses"; stream: boolean }> = [];
  const seen = new Set<string>();
  const push = (apiFormat: "chat" | "responses", stream: boolean) => {
    const key = `${apiFormat}:${stream ? "1" : "0"}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ apiFormat, stream });
  };

  if (preferredApiFormat) {
    push(preferredApiFormat, preferredStream ?? false);
    if (preferredStream) push(preferredApiFormat, false);
    return candidates;
  }

  push("chat", false);
  push("responses", false);
  return candidates;
}

function buildModelCandidates(args: {
  preferredModel?: string;
  configModel?: string;
  envModel?: string | null;
  discoveredModels: Array<{ id: string; name: string }>;
  includeGenericFallbacks?: boolean;
}): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (value: string | null | undefined) => {
    if (!value || value.trim().length === 0) return;
    const id = value.trim();
    if (seen.has(id)) return;
    seen.add(id);
    candidates.push(id);
  };

  push(args.preferredModel);
  push(args.configModel);
  push(args.envModel ?? undefined);
  for (const model of args.discoveredModels.slice(0, MAX_DISCOVERED_MODELS_TO_PING)) push(model.id);
  if (args.includeGenericFallbacks === false) return candidates;
  for (const fallback of [
    "gpt-5.4",
    "gpt-4o",
    "claude-sonnet-4-6",
    "MiniMax-M2.7",
    "kimi-k2.5",
  ].slice(0, MAX_GENERIC_FALLBACK_MODELS_TO_PING)) {
    push(fallback);
  }
  return candidates;
}

function yamlScalar(value: unknown): string {
  return JSON.stringify(String(value ?? ""));
}

function radarTimestampForFilename(value: string | undefined): string {
  const date = value ? new Date(value) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  return safeDate.toISOString().replace(/[:.]/g, "-");
}

function radarHistoryDir(root: string, bookId?: string): string {
  // 扫描历史按人隔离（受管段 radar/）：原来全机一个目录，A 能翻 B 的扫描记录。
  const user = currentIdentity().userId || "local";
  return bookId
    ? join(root, "radar", user, "books", bookId)
    : join(root, "radar", user);
}

async function saveRadarScan(root: string, result: unknown, bookId?: string): Promise<string> {
  const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
  const radarDir = radarHistoryDir(root, bookId);
  await mkdirManaged(radarDir, { recursive: true });
  const timestamp = typeof result === "object" && result !== null && "timestamp" in result
    ? String((result as { timestamp?: unknown }).timestamp ?? "")
    : "";
  const fileName = `scan-${radarTimestampForFilename(timestamp)}.json`;
  const filePath = join(radarDir, fileName);
  await writeManaged(filePath, JSON.stringify(result, null, 2));
  return filePath;
}

async function loadRadarHistory(root: string, bookId?: string): Promise<Array<{
  readonly file: string;
  readonly timestamp: string;
  readonly marketSummary: string;
  readonly summaryPreview: string;
  readonly result: unknown;
}>> {
  const { readdir: readdirManaged, readFile: readManaged } = await import("@skoob/core");
  const radarDir = radarHistoryDir(root, bookId);
  let files: string[] = [];
  try {
    files = await readdirManaged(radarDir);
  } catch {
    return [];
  }

  const scans = await Promise.all(
    files
      .filter((file) => /^scan-.+\.json$/.test(file))
      .map(async (file) => {
        try {
          const raw = await readManaged(join(radarDir, file), "utf-8");
          const result = JSON.parse(raw) as { timestamp?: unknown; marketSummary?: unknown };
          const timestamp = typeof result.timestamp === "string"
            ? result.timestamp
            : file.replace(/^scan-/, "").replace(/\.json$/, "");
          const marketSummary = typeof result.marketSummary === "string" ? result.marketSummary : "";
          return {
            file,
            timestamp,
            marketSummary,
            summaryPreview: marketSummary.slice(0, 100),
            result,
          };
        } catch {
          return null;
        }
      }),
  );

  return scans
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.file.localeCompare(a.file));
}

function fallbackTextModelsForEndpoint(
  endpoint: ReturnType<typeof getAllEndpoints>[number] | undefined,
  preset: ReturnType<typeof resolveServicePreset> | undefined,
): Array<{ id: string; name: string }> {
  const endpointModels = endpoint?.models
    .filter((model) => model.enabled !== false)
    .filter((model) => isTextChatModelId(model.id))
    .map((model) => ({ id: model.id, name: model.id }))
    ?? [];
  if (endpointModels.length > 0) return endpointModels;
  return preset?.knownModels?.map((id) => ({ id, name: id })) ?? [];
}

function shouldTrustStaticModelsWhenLiveListUnavailable(endpoint: ReturnType<typeof getAllEndpoints>[number] | undefined): boolean {
  return endpoint?.group === "aggregator";
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string, lang: StudioLanguage = "zh"): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(pick(lang, `${label} 超时（${timeoutMs}ms）`, `${label} timed out (${timeoutMs}ms)`))),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function formatServiceProbeError(args: {
  readonly service: string;
  readonly label?: string;
  readonly baseUrl: string;
  readonly model?: string;
  readonly apiFormat?: "chat" | "responses";
  readonly stream?: boolean;
  readonly error: string;
  readonly language?: StudioLanguage;
}): string {
  const lang = args.language ?? "zh";
  const rawDetail = args.error
    .replace(/\n\s*\(baseUrl:[\s\S]*?\)$/m, "")
    .trim();
  const upstreamDetail = rawDetail.includes("上游详情：")
    ? rawDetail
    : "";
  const protocol = args.apiFormat === "responses" ? "Responses" : "Chat / Completions";
  const streamSuffix = typeof args.stream === "boolean"
    ? pick(lang, `，${args.stream ? "流式" : "非流式"}`, `, ${args.stream ? "streaming" : "non-streaming"}`)
    : "";
  const context = [
    pick(lang, `服务商：${args.label ?? args.service}`, `Service: ${args.label ?? args.service}`),
    pick(lang, `测试模型：${args.model ?? "未确定"}`, `Test model: ${args.model ?? "undetermined"}`),
    pick(lang, `协议：${protocol}${streamSuffix}`, `Protocol: ${protocol}${streamSuffix}`),
    pick(lang, `Base URL：${args.baseUrl}`, `Base URL: ${args.baseUrl}`),
  ].join("\n");
  const upstreamPrefix = (detail: string): string =>
    pick(lang, `\n上游返回：${detail}`, `\nUpstream response: ${detail}`);

  if (args.service === "google") {
    return [
      pick(lang, "Google Gemini 测试连接失败。", "Google Gemini connection test failed."),
      context,
      "",
      pick(lang, "请优先检查：", "Check these first:"),
      pick(
        lang,
        "1. API Key 是否来自 Google AI Studio 的 Gemini API key，而不是 OAuth、Vertex AI 或其它 Google 服务凭据。",
        "1. The API Key is a Gemini API key from Google AI Studio, not an OAuth, Vertex AI, or other Google service credential.",
      ),
      pick(
        lang,
        "2. 该 key 所属项目是否已启用 Gemini API，并且没有被限制到其它 API、来源或服务。",
        "2. The key's project has the Gemini API enabled and is not restricted to other APIs, origins, or services.",
      ),
      pick(
        lang,
        "3. 当前地区/账号是否允许访问 Gemini API。",
        "3. Your region/account is allowed to access the Gemini API.",
      ),
      pick(
        lang,
        "4. 如果 key 曾经泄露，请在 AI Studio 重新生成后再保存。",
        "4. If the key was ever leaked, regenerate it in AI Studio before saving.",
      ),
      upstreamDetail ? upstreamPrefix(upstreamDetail) : "",
    ].filter(Boolean).join("\n");
  }

  if (args.service === "moonshot" || args.service === "kimiCodingPlan" || args.service === "kimicode") {
    return [
      pick(lang, `${args.label ?? args.service} 测试连接失败。`, `${args.label ?? args.service} connection test failed.`),
      context,
      "",
      pick(
        lang,
        "请优先检查模型是否可用，以及 kimi-k2.x 这类模型是否需要 temperature=1。",
        "Check first whether the model is available, and whether models like kimi-k2.x require temperature=1.",
      ),
      rawDetail ? upstreamPrefix(rawDetail) : "",
    ].filter(Boolean).join("\n");
  }

  return [
    pick(lang, `${args.label ?? args.service} 测试连接失败。`, `${args.label ?? args.service} connection test failed.`),
    context,
    "",
    pick(
      lang,
      "请检查 API Key、模型可用性、账号额度，以及协议类型是否匹配该服务商。",
      "Check the API Key, model availability, account quota, and whether the protocol type matches this service.",
    ),
    rawDetail ? upstreamPrefix(rawDetail) : "",
  ].filter(Boolean).join("\n");
}


async function fetchModelsFromServiceBaseUrl(
  serviceId: string,
  baseUrl: string,
  apiKey: string,
  proxyUrl?: string,
  lang: StudioLanguage = "zh",
): Promise<{ models: Array<{ id: string; name: string }>; error?: string; authFailed?: boolean; status?: number; code?: string }> {
  const endpoint = isCustomServiceId(serviceId)
    ? undefined
    : getAllEndpoints().find((ep) => ep.id === serviceId);
  const modelsBaseUrl = isCustomServiceId(serviceId)
    ? baseUrl
    : endpoint?.modelsBaseUrl ?? (endpoint ? baseUrl : resolveServiceModelsBaseUrl(serviceId) ?? baseUrl);
  const modelsUrl = modelsBaseUrl.replace(/\/$/, "") + "/models";
  try {
    const res = await fetchWithProxy(modelsUrl, {
      headers: buildBearerAuthHeaders(apiKey, lang),
      signal: AbortSignal.timeout(SERVICE_MODELS_PROBE_TIMEOUT_MS),
    }, proxyUrl);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const error = relayModelError(res.status, body, lang);
      return {
        models: [],
        status: res.status,
        code: error.code,
        error: error.message,
        authFailed: res.status === 401 || res.status === 403,
      };
    }
    const json = await res.json() as { data?: Array<{ id: string }> };
    if (!Array.isArray(json?.data) || !json.data.every(model => typeof model?.id === "string")) {
      return { models: [], error: pick(lang, "上游模型目录缺少有效的 data 列表", "Invalid upstream model catalog: expected a data array of model IDs") };
    }
    return {
      models: json.data.map((m) => ({ id: m.id, name: m.id })),
    };
  } catch (error) {
    return {
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function buildBearerAuthHeaders(apiKey: string | undefined, lang: StudioLanguage = "zh"): Record<string, string> {
  const trimmed = apiKey?.trim() ?? "";
  if (!trimmed) return {};
  if (!/^[\x20-\x7e]+$/.test(trimmed)) {
    throw new Error(pick(
      lang,
      "API Key 只能包含英文、数字和常见 ASCII 符号，请检查是否误粘贴了中文说明。",
      "API Key may only contain ASCII letters, digits, and common symbols. Check whether you pasted explanatory text by mistake.",
    ));
  }
  return { Authorization: `Bearer ${trimmed}` };
}

async function probeServiceCapabilities(args: {
  root: string;
  service: string;
  apiKey: string;
  baseUrl: string;
  preferredApiFormat?: "chat" | "responses";
  preferredStream?: boolean;
  preferredModel?: string;
  proxyUrl?: string;
  language?: StudioLanguage;
}): Promise<ServiceProbeResult> {
  const lang = args.language ?? "zh";
  const rawConfig = await loadRawConfig(args.root).catch(() => ({} as Record<string, unknown>));
  const llm = (rawConfig.llm as Record<string, unknown> | undefined) ?? {};
  const envConfig = await readEnvConfigStatus(args.root);
  const envModel = envConfig.effectiveSource === "project"
    ? envConfig.project.model
    : envConfig.effectiveSource === "global"
      ? envConfig.global.model
      : null;

  const baseService = isCustomServiceId(args.service) ? "custom" : args.service;
  const modelsResponse = await fetchModelsFromServiceBaseUrl(baseService, args.baseUrl, args.apiKey, args.proxyUrl, lang);
  if (modelsResponse.authFailed) {
    return {
      ok: false,
      models: [],
      error: modelsResponse.error ?? pick(
        lang,
        "API Key 无效或无权访问模型列表。",
        "API Key is invalid or has no access to the model list.",
      ),
    };
  }
  // A gateway catalog is scoped to this exact Key. Never substitute the static
  // Free catalog or probe another model when this Key cannot list its models.
  if (baseService === "gaotk" && modelsResponse.models.length === 0) {
    return { ok: false, models: [], error: modelsResponse.error ?? pick(lang,
      "中转站未返回当前 Key 可用的模型。", "The relay returned no models for the selected Key.") };
  }
  const discoveredModels = modelsResponse.models;
  const endpoint = getAllEndpoints().find((ep) => ep.id === baseService);
  const preset = resolveServicePreset(baseService);
  const discoveredFirstModel =
    discoveredModels.find((model) => isTextChatModelId(model.id))?.id
    ?? discoveredModels[0]?.id;
  if (discoveredModels.length > 0) {
    if (!discoveredFirstModel || !isTextChatModelId(discoveredFirstModel)) {
      return {
        ok: false,
        models: discoveredModels,
        error: pick(
          lang,
          "模型列表可访问，但没有发现可用于文本对话的模型。",
          "The model list is reachable, but no model usable for text chat was found.",
        ),
      };
    }
    return {
      ok: true,
      models: discoveredModels,
      selectedModel: discoveredFirstModel,
      apiFormat: args.preferredApiFormat ?? "chat",
      stream: args.preferredStream ?? false,
      baseUrl: args.baseUrl,
      modelsSource: "api",
    };
  }
  if (shouldTrustStaticModelsWhenLiveListUnavailable(endpoint)) {
    const models = fallbackTextModelsForEndpoint(endpoint, preset);
    const selectedModel =
      endpoint?.checkModel && models.some((model) => model.id === endpoint.checkModel)
        ? endpoint.checkModel
        : models[0]?.id;
    if (selectedModel) {
      return {
        ok: true,
        models,
        selectedModel,
        apiFormat: args.preferredApiFormat ?? "chat",
        stream: args.preferredStream ?? false,
        baseUrl: args.baseUrl,
        modelsSource: "fallback",
      };
    }
  }
  // Prefer live /models results; if unavailable, probe with the service's own check model before global defaults.
  const serviceFirstModel =
    endpoint?.checkModel
    ?? preset?.knownModels?.[0]
    ?? endpoint?.models.find((model) => model.enabled !== false)?.id;
  const useDynamicLocalModels = baseService === "ollama";
  const useEndpointCheckModel = !useDynamicLocalModels
    && !isCustomServiceId(args.service)
    && discoveredModels.length === 0
    && Boolean(endpoint?.checkModel);
  const configService = typeof llm.service === "string" ? llm.service : undefined;
  const configModel = !useEndpointCheckModel && configService === args.service
    ? typeof llm.defaultModel === "string"
      ? llm.defaultModel
      : typeof llm.model === "string"
        ? llm.model
        : undefined
    : undefined;
  const useCustomFallbacks = false;
  const modelCandidates = buildModelCandidates({
    preferredModel: args.preferredModel ?? serviceFirstModel,
    configModel,
    envModel: useCustomFallbacks ? envModel : undefined,
    discoveredModels: useEndpointCheckModel ? [] : discoveredModels,
    includeGenericFallbacks: useCustomFallbacks,
  });

  if (modelCandidates.length === 0) {
    return {
      ok: false,
      models: [],
      error: pick(
        lang,
        "无法自动确定模型，请先填写可用模型或提供支持 /models 的服务端点。",
        "Could not determine a model automatically. Fill in an available model first, or provide a service endpoint that supports /models.",
      ),
    };
  }

  let lastError = modelsResponse.error ?? pick(lang, "自动探测失败", "Automatic probing failed");

  for (const model of modelCandidates) {
    for (const plan of buildProbePlans(args.preferredApiFormat, args.preferredStream)) {
      const client = createLLMClient({
        provider: resolveServiceProviderFamily(baseService) ?? "openai",
        service: baseService,
        configSource: "studio",
        baseUrl: args.baseUrl,
        apiKey: args.apiKey.trim(),
        model,
        temperature: 0.7,
        maxTokens: 16,
        thinkingBudget: 0,
        proxyUrl: args.proxyUrl,
        apiFormat: plan.apiFormat,
        stream: plan.stream,
      } as ProjectConfig["llm"]);

      try {
        await withTimeout(
          // A connectivity probe wants a fast pass/fail — never the transient
          // retry+backoff, which would multiply the time when the upstream is
          // rate-limiting (and make the diagnostics page hang).
          chatCompletion(client, model, [{ role: "user", content: "Reply with OK only." }], { maxTokens: 16, retry: false }),
          SERVICE_CHAT_PROBE_TIMEOUT_MS,
          "service connection test",
          lang,
        );
        const models = discoveredModels.length > 0
          ? discoveredModels
          : fallbackTextModelsForEndpoint(endpoint, preset);
        return {
          ok: true,
          models: models.length > 0 ? models : [{ id: model, name: model }],
          selectedModel: model,
          apiFormat: plan.apiFormat,
          stream: plan.stream,
          baseUrl: args.baseUrl,
          modelsSource: discoveredModels.length > 0 ? "api" : "fallback",
        };
      } catch (error) {
        lastError = formatServiceProbeError({
          service: baseService,
          label: endpoint?.label ?? preset?.label,
          baseUrl: args.baseUrl,
          model,
          apiFormat: plan.apiFormat,
          stream: plan.stream,
          error: error instanceof Error ? error.message : String(error),
          language: lang,
        });
      }
    }
  }

  return {
    ok: false,
    models: discoveredModels,
    error: lastError,
  };
}

/** agent_type → 智能体 kind(势力代表→organization,其余默认 character)。 */
function kindFromAgentType(agentType: string): CharacterKind {
  if (agentType.includes("势力") || agentType.includes("组织")) return "organization";
  return "character";
}

// --- 天王模板解析(二创) ---

/** 解析后的模板配置:二创模式 + 母本模板(二级智能体/设定摘要/动态检索)。 */
export interface ResolvedTemplateConfig {
  readonly mode: string | null;
  readonly templates: ReadonlyArray<{
    readonly skillId: string;
    readonly title: string;
    readonly secondaryAgents: ReadonlyArray<{ readonly name: string; readonly persona: string; readonly isProtagonist: boolean }>;
    readonly worldview: string;
  }>;
}

/**
 * 天衍流水线的用户配置输入,全部从磁盘重建。
 *
 * 为什么要重建而不是顺手传下去:流水线是**延后**执行的——意图卡确认只建书骨架,
 * 真正的 runInitialPipeline 在世界观确认后的另一个请求里跑,拿不到当时的闭包。
 * 这五项都在意图卡阶段落了盘(story/tianyan/* + book.json),所以按 bookId 重读即可。
 * 漏掉任何一项,用户在 ③④ 页配的东西就会被静默丢弃——推演照跑,但配置没生效。
 */
interface TianyanPipelineInputs {
  readonly coreProtagonists: ReadonlyArray<{ name: string; weight: number }>;
  readonly behaviorOverrides: ReadonlyArray<Record<string, unknown>>;
  readonly algorithmConfig: ReturnType<typeof parseAlgorithmConfig>;
  readonly activationConfig: ReturnType<typeof parseActivationConfig> | null;
  readonly templateConfig: ResolvedTemplateConfig | undefined;
  readonly direction: string | undefined;
}

async function loadTianyanPipelineInputs(
  bookId: string,
  state: { bookDir: (id: string) => string; loadBookConfig: (id: string) => Promise<unknown> },
  loadSelectedTemplates: (ids: readonly string[], owner: string | null, snapshots?: readonly TemplateResourceContext[]) => Promise<ReadonlyArray<Pick<CapabilitySkillManifest, "id" | "name" | "body">>>,
  ownerId: string | null,
): Promise<TianyanPipelineInputs> {
  const tianyanDir = join(state.bookDir(bookId), "story", "tianyan");
  const read = (name: string) => readFile(join(tianyanDir, name), "utf-8").catch(() => "");

  // 群像文核心主角名单(①声明的叙事模式/主角)→ 分类器优先归主角型,权重按声明。
  const projectMd = await read("project_config.md");
  const coreProtagonists = projectMd
    ? parseProjectConfig(projectMd).protagonists.map((p) => ({ name: p.name, weight: p.weight }))
    : [];

  // ③配置页编辑的行为参数覆盖:按名字合并,优先级最高。
  const overridesRaw = await read("agent_overrides.json");
  let behaviorOverrides: Array<Record<string, unknown>> = [];
  if (overridesRaw) {
    try {
      const parsed = JSON.parse(overridesRaw) as unknown;
      behaviorOverrides = Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
    } catch {
      // 文件写坏了就当没配——不让一份坏 JSON 卡住整条流水线。
    }
  }

  // ③算法配置:平台推荐权重 + 金融修炼算法。缺失时用平台注册表 + 金融默认。
  // 书级覆盖平台级（后台仿真配置）；都没有时用平台注册表 + 金融默认。
  const algoRaw = await read("algorithm_configs.json");
  const algorithmConfig = effectiveAlgorithmConfig(algoRaw);

  // ④初始激活编排:初始帖/热点/方向/灵感 → 注入仿真。四项全空视为没配。
  const activationRaw = await read("activation.md");
  let activationConfig: ReturnType<typeof parseActivationConfig> | null = null;
  if (activationRaw) {
    const parsed = parseActivationConfig(activationRaw);
    if (parsed.narrativeGuidance || parsed.narrativeDirection || parsed.hotTopics.length || parsed.activationPosts.length) {
      activationConfig = parsed;
    }
  }

  const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as
    { templateIds?: ReadonlyArray<string>; storyDirection?: string; templateResourceSnapshots?: readonly TemplateResourceContext[] } | null;
  const templateConfig = await loadTemplateConfig(cfg?.templateIds ?? [], loadSelectedTemplates, ownerId, cfg?.templateResourceSnapshots);

  return {
    coreProtagonists, behaviorOverrides, algorithmConfig, activationConfig, templateConfig,
    direction: cfg?.storyDirection,
  };
}

/** 仿真只消费书级拆书成果与模式规则；人物由本书已确认档案产生，母本具体资料按需查询。 */
async function loadTemplateConfig(
  templateIds: ReadonlyArray<string>,
  loadSelectedTemplates?: (ids: readonly string[], owner: string | null, snapshots?: readonly TemplateResourceContext[]) => Promise<ReadonlyArray<Pick<CapabilitySkillManifest, "id" | "name" | "body">>>,
  ownerId: string | null = currentIdentity().userId,
  snapshots: readonly TemplateResourceContext[] = [],
): Promise<ResolvedTemplateConfig | undefined> {
  const sourceIds = templateIds.filter((id) => id.startsWith("novel-source-"));
  const cloudIds = templateIds.filter((id) => id.startsWith("cloud:"));
  if (sourceIds.length === 0 && cloudIds.length === 0) return undefined;
  const mode = templateIds.find((id) => (TEMPLATE_MODE_IDS as readonly string[]).includes(id)) ?? null;
  const contexts = sourceIds.length > 0 ? await readNovelSourceCreationContexts(sourceIds) : [];
  const cloudSkills = cloudIds.length > 0 && loadSelectedTemplates
    ? await loadSelectedTemplates(cloudIds, ownerId, snapshots)
    : [];
  const policy = mode ? getModeSkill(mode) : undefined;
  return {
    mode,
    templates: [
      ...contexts.map((context) => ({
        skillId: context.skillId,
        title: context.title,
        secondaryAgents: [],
        worldview: [policy, renderNovelSourceCreationContexts([context])].filter(Boolean).join("\n\n"),
      })),
      ...cloudSkills.map((skill) => ({
        skillId: skill.id,
        title: skill.name,
        secondaryAgents: [] as const,
        worldview: [policy, skill.body].filter(Boolean).join("\n\n"),
      })),
    ],
  };
}

// --- Server factory ---

/** 未登录也必须可达的 API 前缀：登录 / 状态查询 / OAuth 回调都在这里。 */
const PUBLIC_API_PREFIXES: ReadonlyArray<string> = [
  "/api/v1/account/",
  "/api/v1/open/",
  "/api/v1/tianmo/model-eval/",
];

/**
 * 创作首页的「匿名可浏览」精确白名单：产品流程是首页直接可看，
 * 点到真正创作/涉付费的动作才拦登录。只放行 **GET** 且**精确路径**——
 * 前缀匹配会把同路径的写操作（PUT /project 是平台配置）一起漏出去。
 *   /project  —— 应用配置/语言（写是 admin 的 PUT，不在此列）
 *   /books    —— 书列表（匿名身份过滤后是空列表，天然安全）
 *   /genres   —— 流派墙浏览（公开+本人，匿名即公开）
 */
const PUBLIC_GET_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/project",
  // 云源唯一开关的只读端点：目录缓存键要在登录前就拿到它。
  "/api/v1/cloud-origin",
  "/api/v1/books",
  "/api/v1/genres",
  "/api/v1/genres/cards",
  // 平台公告：顶栏公告条面向全员（含未登录）；路由内未登录只回 announcement 类型。
  "/api/v1/notifications",
  "/api/v1/announcements",
  REWARD_CAMPAIGNS_PATH,
  // 创作首页的展示内容：智能体原型/模板/技能栏/书模板/图谱智能体
  // （全部是公开浏览数据；匿名能力列表走 capability-store 的公开+已过审过滤）。
  "/api/v1/agent-prototypes",
  "/api/v1/personas",
  "/api/v1/agent-categories",
  "/api/v1/agent-templates",
  "/api/v1/tianwang/catalog",
  "/api/v1/tianwang-library/templates",
  "/api/v1/template-resources",
  "/api/v1/skills",
  "/api/v1/tianyan/agents",
  // 知识图谱页：全库骨架只读视图（作者-书-流派-设定），与创作首页同一闸门策略；
  // 书内明细（graph/data）仍按各自闸门走。
  "/api/v1/knowledge-graph/overview",
  // 天魔脑洞：热点新闻列表匿名可看（平台市场数据）；AI 生成/改写（POST）仍拦登录。
  "/api/v1/tianmo/hotboard/boards",
  "/api/v1/tianmo/hotboard/aggregate",
  "/api/v1/tianmo/hotboard/search",
  "/api/v1/tianmo/brainstorm/cards",
  // 天魔扫榜：平台/榜单清单与热榜同矩阵（采集信息所有人可见）；报告生成仍拦会员。
  "/api/v1/tianmo/scan/platforms",
]);

/** 引擎云 API（engine-cloud-api.ts）自带 Bearer key 校验，带 Authorization 头时不走登录闸。 */
/** 匿名 POST 精确白名单：埋点与仅评分的公开预览；具体方案仍需会员。 */
const PUBLIC_POST_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/tianmo/brainstorm/events",
  "/api/v1/tianmo/funnel/events",
  "/api/v1/tianmo/inspiration/assessment",
]);

const ENGINE_CLOUD_API_PATHS: ReadonlySet<string> = new Set([
  "/api/v1/tianwang/retrieve",
  "/api/v1/tianwang/novel-skill/query",
  "/api/v1/tianwang/novel-skill/list",
  "/api/v1/tianwang/graph-rag",
  "/api/v1/tianyan/pipeline/initial",
  "/api/v1/tianyan/pipeline/plan-cycle",
  "/api/v1/tianyan/graph/enhance",
  "/api/v1/tianmo/hotboard/boards",
  "/api/v1/tianmo/hotboard/search",
  "/api/v1/tianmo/brainstorm/cards",
]);

function resolveAuthRequiredFromEnv(): boolean {
  const raw = (process.env.SKOOB_AUTH_REQUIRED ?? "").trim().toLowerCase();
  if (process.env.NODE_ENV === "test" && process.env.VITEST && (raw === "0" || raw === "false" || raw === "off")) return false;
  if (raw === "1" || raw === "true" || raw === "on") return true;
  // 默认开；测试进程（vitest）下关，否则几百个用例都要先登录。
  return !(process.env.NODE_ENV === "test" && process.env.VITEST);
}

const nativeRunnerServices = new WeakMap<Hono,NativeRunnerClient>();
const generalAgentServices = new WeakMap<Hono, GeneralAgentService>();
const expertTeamsByApp = new WeakMap<Hono, GeneralWorkTeams>();
/** 编剧室扫描器（异议 / 表决窗口到期定案）：建 app 时创建，启动服务时才 start。 */
const writersRooms = new WeakMap<Hono, WritersRoom>();
const delegationServices = new WeakMap<Hono, DelegationService>();
const clientSyncRetryStops = new WeakMap<Hono, () => void>();
const memoryMaintenance = new WeakMap<Hono, { worker: MemoryMaintenanceWorker | null; close(): Promise<void> }>();
const generalPreviewServices = new WeakMap<Hono, GeneralPreviewService>();
/**
 * 图谱读接口的兜底引擎槽：startStudioServer 装配好后注入 standalone 引擎工厂
 * （不解析模型网关）。createStudioServer 挂载天衍路由时传给 tianyan-routes，
 * 引擎工厂因模型配置缺失抛错时，图谱数据/节点档案用它兜底，不再整页空。
 */
let tianyanReadFallbackEngine: (() => Promise<TianyanEngine>) | null = null;

export function createStudioServer(initialConfig: ProjectConfig, root: string, overrides: {

  readonly nodeImageGenerator?: NodeImageDeps;
  readonly tianmoRuntime?: StudioTianmoRuntime;
  readonly hotboardRuntime?: StudioHotboardRuntime;
  readonly tianwangRuntime?: StudioTianwangRuntime;
  /** 测试注入:世界模拟引擎流水线走 fake,避免连 Neo4j/真实 LLM。 */
  readonly tianyanEngine?: TianyanEngine;
  /** 全局智能体库(公共资源层):startStudioServer 层单例,注入/回写/页面共用。 */
  /**
   * 登录拦截：true 时除账号相关端点外，/api/v1/* 一律要求请求带上有效身份
   * （Authorization: Bearer <token> + X-Skoob-User: <userId>），否则 401
   * LOGIN_REQUIRED。**按请求判定**，后端不持久化登录态。
   * 默认：env SKOOB_AUTH_REQUIRED（"0"/"false" 关、"1"/"true" 开）；未设置时开，但 vitest 下关。
   */
  readonly authRequired?: boolean;
} = {}) {
  // 模块级项目根:供模块级 broadcast/appendRunLog 持久化书内运行日志用。
  studioRoot = root;
  // 全局智能体库:优先外部注入(startStudioServer 层),缺省自建(测试等场景)。

  const app = new Hono();
  const delegationService = new DelegationService(new AgentSubtaskStore(requirePool()), dataDir(root));
  delegationServices.set(app, delegationService);
  const localTemplate = async (owner: string, slug: string) => {
    if (slug.startsWith(CLOUD_MOTHER_LOCAL_PREFIX)) {
      const skillId=await readInstalledCloudMother(owner,slug);
      const raw=skillId && await readCapabilityFile(skillId,"novel-skill.json");
      if(!raw || !skillId) throw new ApiError(404,"SKILL_UNAVAILABLE","本地母本包的 Skill 不可用。");
      const {name}=JSON.parse(raw) as {name:string};
      return {title:name.replace(/\s*Skill$/u,""),graphId:slug,skillId};
    }
    const book = await getReadyBook(slug);
    const graphId = book?.graphId ?? slug;
    await assertGraphAccessForUser(graphId, owner, true);
    const skillId = await resolveNovelSourceSkillId(slug, graphId);
    if (!skillId && !book) throw new ApiError(404, "NOT_READY", "这本书尚未拆完。");
    return {
      title: book?.title ?? slug,
      graphId,
      skillId,
    };
  };
  const cloudTemplates = new CloudTemplates({ local: {
    mother: createCloudMotherInstaller({root,graph:async()=>(await getTianyanEngine()).neo4j}),
    bookCopies: async owner => (await queryStrict<{ slug: string; pending:boolean; execution_transfer: { bookId: string; status: string; error?:string } }>(
      "SELECT slug,execution_transfer - 'baseline' - 'executionBaseline' AS execution_transfer,cloud_sync_pending IS NOT NULL AS pending FROM book WHERE owner_user_id=$1 AND execution_transfer->>'direction'='incoming'", [owner]
    )).map(b => ({ id:b.slug, cloudId:b.execution_transfer.bookId, ready:b.execution_transfer.status === "ready",pending:b.pending,error:b.execution_transfer.error })),
    context: async (owner, slug) => {
      const book = await localTemplate(owner, slug);
      if (!overrides.tianwangRuntime) throw new ApiError(503, "RUNTIME_UNAVAILABLE", "拆书资料服务暂不可用。");
      return { title: book.title, categories: await overrides.tianwangRuntime.listAssetCategories(slug) };
    },
    assets: async (owner, slug, kind, offset = 0) => {
      await assertGraphAccessForUser(slug, owner, true);
      if (!overrides.tianwangRuntime) throw new ApiError(503, "RUNTIME_UNAVAILABLE", "拆书资料服务暂不可用。");
      return kind ? { ...await overrides.tianwangRuntime.readAssetPage(slug, kind, offset) }
        : { categories: await overrides.tianwangRuntime.listAssetCategories(slug) };
    },
    reference: async (owner, slug, request) => {
      const { skillId } = await localTemplate(owner, slug);
      if (!skillId) throw new ApiError(404, "SKILL_UNAVAILABLE", "这本书没有可用的母本拆书 Skill。");
      const mode = request.templateIds.find(id => Boolean(getModeSkill(id)));
      return { skillId, text: await renderSourceReference({ ...request, templateIds: [skillId, ...(mode ? [mode] : [])] }) };
    },
  } });
  bindCloudAgentReader(cloudTemplates);
  const loadSelectedCreationTemplates = (ids: readonly string[], owner = currentIdentity().userId, snapshots: readonly TemplateResourceContext[] = []) =>
    loadCreationTemplateSkills(ids, owner, (userId, id) => cloudTemplates.creationSkill(userId, id), snapshots);
  const state = new StateManager(root);
  const {
    persistCreationLoop,
    persistBookField,
    updateBookFieldStrict,
  } = createLoopStatusPersister(state);

  const pinBookTemplateResources = async (bookId: string, ids: readonly string[] | undefined, ownerId?: string | null, inheritScope?: unknown) => {
    // 身份以书属主为准（七步后台启动等场景没有请求上下文）；书行可能尚未
    // 落库（确认卡改名后骨架稍后创建，测试夹具则只写内存 map）——查无行时
    // 回退当前身份，属主校验由 capture 在有行时执行。
    const book = await readBook(bookId).catch(() => null);
    const scope = normalizeInheritScope(inheritScope);
    if (!ids && !scope) return;
    const owner = ownerId ?? book?.ownerUserId ?? currentIdentity().userId;
    const selectedIds = ids ? await normalizeCreationSourceTemplateIds(ids) : undefined;
    const snapshots = selectedIds
      ? await captureBookTemplateResourceContexts(bookId, selectedIds, owner)
      : undefined;
    // Bind the new book to real numeric mother/Skill assets before an intent is confirmed.
    if (selectedIds) await recordBookSourceTemplates(bookId, selectedIds, owner);
    await updateBookFieldStrict(bookId, {
      ...(selectedIds ? { templateIds: selectedIds, templateResourceSnapshots: snapshots } : {}),
      ...(scope ? { inheritScope: scope } : {}),
    });
    return selectedIds;
  };

  /** 母本继承挂载 + 回执落库（各建书入口共用）。失败不抛——回执里如实记录，前端据此透出与重试。 */
  const persistSourceInheritance = async (bookId: string, templateIds: readonly string[], preserveExisting = false) => {
    // 继承范围：确认卡写入的 inheritScope 优先，缺省按模式推导（档位语义见 source-style-guide.ts）。
    const inheritCfg = await state.loadBookConfig(bookId).catch(() => null) as { inheritScope?: unknown; styleAssetIds?: unknown } | null;
    const graph = await getTianyanEngine(bookId).then((engine) => engine.neo4j).catch(() => null);
    // 风格资产：书配置里的显式选择，解析成内容随挂载写入 style_guide.md（读不到的如实缺席，不静默丢弃）。
    const styleIds = Array.isArray(inheritCfg?.styleAssetIds)
      ? inheritCfg.styleAssetIds.filter((id): id is string => typeof id === "string" && isStyleAssetId(id))
      : [];
    const owner = (await readBook(bookId).catch(() => null))?.ownerUserId ?? currentIdentity().userId;
    const styleAssets = [];
    for (const id of styleIds) {
      const content = await readStyleAssetContent(id, owner).catch(() => null);
      if (content) styleAssets.push(content);
    }
    const report = await mountSourceInheritance(bookId, templateIds, {
      projectRoot: root, preserveExisting, graph, explicitScope: inheritCfg?.inheritScope,
      ...(styleAssets.length ? { styleAssets } : {}),
    }).catch((error: unknown) => {
      console.warn(`[source-style] ${bookId}: ${error instanceof Error ? error.message : String(error)}`);
      const scope = normalizeInheritScope(inheritCfg?.inheritScope) ?? defaultInheritScope(templateIds);
      const absent = (reason: string) => ({ status: "absent" as const, reason });
      return { scope, styleGuide: absent("挂载执行失败"), examples: absent("挂载执行失败"), finale: absent("挂载执行失败") };
    });
    await persistBookField(bookId, { sourceInheritance: report }).catch((error: unknown) =>
      console.warn(`[source-style] ${bookId} 回执落库失败：${error instanceof Error ? error.message : String(error)}`));
    return report;
  };

  const prepareCreationTemplates = async (bookId: string, templateIds: readonly string[], preserveExisting = false) => {
    const book = await readBook(bookId).catch(() => null);
    const ownerId = book?.ownerUserId ?? currentIdentity().userId;
    const references = await readBookProductionReferences(bookId);
    const sources = ownerId ? await selectedProductionSources(ownerId, templateIds, references) : [];
    const effectiveIds = await resolveBookTemplateIds(bookId, [...templateIds, ...sources.map(source => source.skillId)]);
    await pinBookTemplateResources(bookId, effectiveIds, ownerId);
    const report = await persistSourceInheritance(bookId, effectiveIds, preserveExisting);
    // 档位分流：只借写法/不借时，角色分身与境界天梯不挂（文风与例证由 mountSourceInheritance 按档处理）。
    const mounts = inheritanceMounts(report.scope, effectiveIds);
    if (mounts.cast) {
      // 同人 / 续作：母本主要角色分身进新书名册（挂在母本主身下面，带着原作记忆）。失败不拦建书。
      await branchSourceCastIntoBook(bookId, effectiveIds, upsertAgents)
        .catch((error: unknown) => console.warn(`[remix] ${bookId} 母本角色分身失败：${error instanceof Error ? error.message : String(error)}`));
    }
    if (mounts.realmLadder) {
      await inheritSourceRealmLadder(bookId, effectiveIds)
        .catch((error: unknown) => console.warn(`[remix] ${bookId} 母本境界天梯继承失败：${error instanceof Error ? error.message : String(error)}`));
    }
    const cfg = await state.loadBookConfig(bookId) as { templateResourceSnapshots?: readonly TemplateResourceContext[] };
    await loadSelectedCreationTemplates(effectiveIds, ownerId, cfg.templateResourceSnapshots);
    return effectiveIds;
  };

  /**
   * 长篇统一架构:建书意图(propose_action/create_book 草稿)生成时即建书,
   * 落 `pending` 状态(意图确认界面)。状态唯一在书(/books/:id creationLoop);
   * 会话只展示,不承载状态。
   *
   * 工作流 start 不在此时:策略(fast/simulate)在确认时才提交,
   * 而天衍流水线产物(simDir/graphId)必须在 start 前注入步骤 input,所以
   * 确认动作统一负责 流水线 → start → advance → 意图确认 → 世界观。
   *
   * @returns 首次意图生成时返回 { bookId, loopId };书已存在且非终态时
   * 返回 null(幂等复用)。
   */
  const persistOwnedBookPromptRefs = async (bookId: string, refs: ReturnType<typeof selectedPromptReferences>) => {
    if (!refs.length) return;
    // 共创：发起人与共创者共同拥有这本书，都能写。
    if (!await canWriteBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可访问");
    await saveBookPromptReferences(bookId, refs);
  };
  const createPendingBookWorkflow = async (input: {
    readonly bookId: string;
    readonly title: string;
    readonly genre?: string;
    readonly platform?: string;
    readonly targetChapters?: number;
    readonly chapterWordCount?: number;
    readonly language?: string;
    readonly instruction: string;
    readonly strategy?: "fast" | "simulate";
    readonly promptRefs?: ReturnType<typeof selectedPromptReferences>;
    readonly templateIds?: readonly string[];
    /** 继承范围（确认卡/意图卡写入）：full 全盘 / style-only 只借写法 / none 不借。 */
    readonly inheritScope?: unknown;
  }): Promise<{ bookId: string; loopId: string } | null> => {
    const { bookId } = input;
    const ownedBook = await readBook(bookId);
    if (ownedBook && !await canWriteBook(bookId, currentIdentity().userId)) {
      throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可访问");
    }
    if (input.promptRefs?.length) await resolvePromptReferences(input.promptRefs);
    // 幂等:书已存在且有未终态流程时直接复用(防双发/防覆盖)。
    {
      const existing = (await state.loadBookConfig(bookId).catch(() => undefined)) as { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
      // 幂等复用:书已有 loopId 且是「进行中/待确认」或「失败(error)」时,复用现有 loopId。
      // error 是终态但 workflow 事件流仍在(某步失败)——重试应复用旧 loopId,绝不能新建
      // 新 loopId(否则 book.json 指向新流,而真实事件流停在旧流,rejectStep/status 读到空流)。
      if (
        existing?.creationLoop?.loopId
        && (isNonTerminalCreationLoop(existing.creationLoop.status) || existing.creationLoop.status === "error")
      ) {
        console.log(`[creation-loop] pending workflow already exists: ${existing.creationLoop.loopId} for ${bookId}`);
        if (existing.creationLoop.status === "pending" && (input.templateIds !== undefined || input.inheritScope !== undefined)) {
          await pinBookTemplateResources(bookId, input.templateIds, undefined, input.inheritScope);
        }
        return null;
      }
    }

    // 落盘书骨架(book.json + chapters/index.json)。
    try {
      const now = new Date().toISOString();
      const existingBook = await state.loadBookConfig(bookId).catch(() => null);
      if (!existingBook) {
        const draft = buildStudioBookConfig({
          title: input.title,
          genre: input.genre ?? "其他",
          platform: input.platform,
          targetChapters: input.targetChapters ?? 500,
          chapterWordCount: input.chapterWordCount ?? 2_000,
          ...(input.language ? { language: input.language } : {}),
        }, now);
        // 建书即落库：作品库、跨机器恢复都靠它。saveBookConfigAt 只写本地。
        await state.saveBookConfig(bookId, draft as never);
        await mkdir(join(state.bookDir(bookId), "chapters"), { recursive: true });
        await state.saveChapterIndex(bookId, []);
        await state.snapshotState(bookId, 0);
        console.log(`[creation-loop] book skeleton created: ${bookId}`);
      }
    } catch (bookError) {
      console.warn(`[creation-loop] book skeleton creation skipped: ${(bookError as Error).message}`);
    }

    if (input.templateIds !== undefined || input.inheritScope !== undefined) {
      await pinBookTemplateResources(bookId, input.templateIds, undefined, input.inheritScope);
    }
    if (input.promptRefs?.length) await persistOwnedBookPromptRefs(bookId, input.promptRefs);
    const loopId = creationLoopId(bookId);
    // 意图待确认态(pending)落盘:刷新页面立即可见意图确认界面,不丢失。
    await persistCreationLoop(bookId, {
      loopId,
      status: "pending",
      ...(input.strategy ? { strategy: input.strategy } : {}),
      instruction: input.instruction,
      ...(input.promptRefs?.length ? { promptRefs: input.promptRefs } : {}),
      error: undefined,
    });
    return { bookId, loopId };
  };
  let cachedConfig = initialConfig;
  const activeConfirmedTasks = new Map<string, AbortController>();
  // 确认式生产任务的单任务名额（sessionId → taskId）。原来的检查是"await 读快照
  // → 之后才 set controller"的 check-then-act：两个并发确认请求都能通过检查，
  // 双任务同时启动、快照互相覆盖。这里在任何 await 之前同步占位，占位失败的
  // 请求直接 409；任务结束（成功/失败）后在 finally 释放。
  // 值记 taskId：controller 注册与首次快照持久化之间有多个 await 间隙，删除/
  // 中止在这个窗口内从磁盘读不到快照，必须先经内存 sessionId → taskId →
  // controller 找到刚启动的任务。
  const reservedProductionSessions = new Map<string, string>();
  // 已删除会话的 sessionId：删除会话时中止其生产任务，任务随后的错误持久化
  // 不能把快照文件重新写回来（给已删除的会话"还魂"）。同名会话重新创建时移除标记。
  const deletedSessionIds = new Set<string>();

  /*
   * 已删除会话不再追加消息。
   *
   * 原因原来是文件系统的：appendFile 会把删掉的 transcript 文件重新建出来，
   * 给已删除的会话「还魂」。切库之后这条不成立了——agent_session_event 有
   * 外键，会话删了插不进去。
   *
   * 但守卫留着，理由变了：**别让收尾写入报一串外键错误**。任务成功/失败的
   * 收尾追加常常正好落在删除之后，那时插入必然失败，日志里会刷出一片
   * 「violates foreign key constraint」——那不是问题，只是噪音。
   */
  async function appendSessionMessagesUnlessDeleted(
    projectRoot: Parameters<typeof appendManualSessionMessages>[0],
    sessionId: Parameters<typeof appendManualSessionMessages>[1],
    messages: Parameters<typeof appendManualSessionMessages>[2],
    input: Parameters<typeof appendManualSessionMessages>[3],
    options: Parameters<typeof appendManualSessionMessages>[4],
    skipBroadcast?: boolean,
  ) {
    if (deletedSessionIds.has(sessionId)) return;
    const identity = currentIdentity();
    const attributedMessages = messages.map(message => message.role === "user" ? { ...message,
      ...(identity.userId ? { senderId: identity.userId } : {}),
      senderName: identity.user?.displayName || identity.user?.username || "导演",
    } : message);
    await appendLegacyBookSessionMessages(generalAgentService.store, projectRoot, sessionId, attributedMessages, input, options);
    if (skipBroadcast) return;
    // 流式追加:广播 session:message 事件并带新消息——前端增量追加(不重取),
    // 产生什么行为立即推给用户。
    broadcast("session:message", {
      sessionId,
      messages: attributedMessages.map((message, index) => toFrontendSessionMessage(
        message as unknown as Readonly<Record<string, unknown>>,
        options?.legacyDisplay?.toolExecutions?.[index],
      )),
    });
  }

  const persistConfirmedTask = async (
    sessionId: string,
    requestedIntent: RequestedIntent,
    exec: CollectedToolExec,
  ): Promise<void> => {
    if (deletedSessionIds.has(sessionId)) return;
    const snapshot: StudioTaskSnapshot = {
      version: 1,
      sessionId,
      requestedIntent,
      updatedAt: Date.now(),
      execution: {
        ...exec,
        ...(exec.stages ? { stages: exec.stages.map((stage) => ({ ...stage })) } : {}),
        ...(exec.logs ? { logs: [...exec.logs] } : {}),
      },
    };
    await saveStudioTaskSnapshot(root, snapshot);
  };

  const loadReconciledTaskSnapshot = async (sessionId: string): Promise<StudioTaskSnapshot | null> => {
    const task = await loadStudioTaskSnapshot(root, sessionId);
    if (!task) return null;
    const running = task.execution.status === "running" || task.execution.status === "processing";
    if (!running || activeConfirmedTasks.has(task.execution.id) || await isStudioTaskAlive(sessionId)) return task;
    // running 快照但本进程没有对应的 AbortController，只可能是任务运行期间
    // server 进程退出过（正常流程里 controller 先于首次持久化进入 Map、晚于
    // 终态持久化删除）。任务本体已随旧进程消失，这里把快照改写为终态并保存，
    // 否则前端每次刷新都会恢复出一个永远运行中的任务卡，停止按钮也无法终结它。
    const lang = await currentProjectLanguage();
    const completedAt = Date.now();
    const reconciled: StudioTaskSnapshot = {
      ...task,
      updatedAt: completedAt,
      execution: {
        ...task.execution,
        status: "error",
        error: pick(
          lang,
          "任务已中断：Studio 服务在任务运行期间重启，任务未能继续。请重新发起。",
          "Task interrupted: the Studio server restarted while this task was running. Please start it again.",
        ),
        completedAt,
      },
    };
    await saveStudioTaskSnapshot(root, reconciled);
    return reconciled;
  };

  // 判断"该会话是否真有生产任务在跑"的唯一入口：
  // 对账后的快照是 running/processing，且本进程还持有对应的 AbortController。
  const findActiveRunningTask = async (sessionId: string): Promise<StudioTaskSnapshot | null> => {
    const task = await loadReconciledTaskSnapshot(sessionId);
    if (!task) return null;
    const running = task.execution.status === "running" || task.execution.status === "processing";
    return running ? task : null;
  };

  // 找该会话正在运行的任务控制器：优先查内存（预留表 sessionId → taskId →
  // controller），磁盘快照只作回退。controller 注册与首次快照持久化之间有多个
  // await 间隙，窗口内删除/中止只靠磁盘快照会漏掉刚启动的任务。
  const findRunningTaskController = async (sessionId: string): Promise<AbortController | undefined> => {
    const reservedTaskId = reservedProductionSessions.get(sessionId);
    const reserved = reservedTaskId ? activeConfirmedTasks.get(reservedTaskId) : undefined;
    if (reserved) return reserved;
    const task = await loadReconciledTaskSnapshot(sessionId);
    return task ? activeConfirmedTasks.get(task.execution.id) : undefined;
  };

  /**
   * 跨源 —— 前端独立部署之后这是必需的。
   *
   * 裸 `cors()` 回的是 `Access-Control-Allow-Origin: *`，而**通配符与
   * credentials 不能共存**：浏览器会拒绝携带 cookie 的跨源请求，
   * 于是前端登录态永远是"未登录"，SSE 也认不出会话。
   *
   * 所以回显具体 origin + 允许凭证。白名单默认放开本机常用前端端口，
   * 线上用 `SKOOB_ALLOWED_ORIGINS`（逗号分隔）显式声明。
   */
  const allowedOrigins = (() => {
    const configured = process.env.SKOOB_ALLOWED_ORIGINS?.trim();
    if (configured) return configured.split(",").map((o) => o.trim()).filter(Boolean);
    // 本机开发：studio-v2(9002) 与旧前端(4577/4579)、运营平台前端(81)、管理后台前端(5666，固定)。
    return ["9002", "9003", "4577", "4579", "5173", "81", "5666"].flatMap((port) => [
      `http://localhost:${port}`, `http://127.0.0.1:${port}`,
    ]);
  })();
  app.use("/*", cors({
    origin: (origin) => (origin && allowedOrigins.includes(origin) ? origin : null),
    credentials: true,
    /*
     * `X-Skoob-User` 必须在这里。它是自定义头，会触发 CORS 预检；不放行
     * 预检就失败，浏览器连请求都发不出去，前端只看到一句 "Failed to fetch"，
     * 看起来像后端挂了。身份改成走请求头之后，漏了这一条等于整个前端都登不上。
     */
    allowHeaders: ["Content-Type", "Authorization", "X-Skoob-User", "X-Content-Sha256", "Idempotency-Key",
      "X-Upload-Id", "X-File-Name", "X-File-Encoding", "Last-Event-ID", "X-Skoob-Refresh", "If-None-Match", "MCP-Protocol-Version"],
    exposeHeaders: ["Retry-After", "Content-Disposition"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  }));

  /*
   * 登录拦截。
   *
   * 身份随请求头来（Authorization + X-Skoob-User），后端不持有登录态。这道闸拦的是
   * 匿名请求：未登录时不该能改模型配置、白嫖 AI 检测与改写。
   *
   * 放行：账号端点（登录本身要能用）、CORS 预检、引擎云 API（自带 Bearer key 校验）。
   */
  // 身份先于一切:解析一次,挂进异步链路,请求里跑的回调都能看见是谁在说话。
  /** 编剧室（多人共创）：建好后在下方赋值；中间件在请求时才取它。 */
  let writersRoomOf: WritersRoom | null = null;
  /** 全员确认卡（删书 / 移除成员 / 公开发布定价）。执行器在各自路由处注册。 */
  const bookConsensus = createBookConsensus({ broadcast, runAsUser: (userId, fn) => runAsUser(userId, fn) });
  // 本地客户端：平台数据（扫榜/脑洞/评测/原型/流派/公告/朱雀）转发云端，见 local-cloud-proxy.ts
  if (isLocalRuntime()) app.use("/api/v1/*", localCloudProxy());
  // 云源唯一开关的只读端点：前端目录缓存键带它，换云源后旧列表自然失效。
  registerCloudOriginRoute(app);
  // 奖励任务列表：客户端形态经 proxy 直读云端（R1），云端形态读本机台账。
  app.get("/api/v1/platform/reward-tasks", async c => c.json({ tasks: await predefinedBountyBooks() }));
  app.use("/api/v1/*", apiCacheDefaults);
  app.use("/api/v1/*", identityMiddleware);
  registerDataSourceRoutes(app, root);
  app.use("/api/v1/*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (!["POST", "PUT", "PATCH"].includes(c.req.method)) return next();
    const match = path.match(/^\/api\/v1\/books\/([^/]+)\/creation-loop\/(?:resume|regenerate|advance|review|auto-run)$/);
    if (match) {
      // 编剧室：多写作者的书只有当值主笔能触发生成（钱也记在主笔身上）。
      await writersRoomOf?.assertCanDrive(decodeURIComponent(match[1]!), currentIdentity().userId);
    }
    return next();
  });
  app.use("/api/v1/*", async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (c.req.method !== "POST" || !(path === "/api/v1/agent" || /\/books\/[^/]+\/creation-loop(?:\/|$)/.test(path))) return next();
    return executionModelRequest(c, next);
  });
  app.use("/api/v1/*", async (c, next) => {
    if (isSimulationMutation(new URL(c.req.url).pathname, c.req.method)) {
      const bookMatch = new URL(c.req.url).pathname.match(/^\/api\/v1\/books\/([^/]+)\/creation-loop\//);
      const book = (bookMatch ? await state.loadBookConfig(decodeURIComponent(bookMatch[1]!)) : null) as { creationLoop?: Partial<PersistedCreationLoop> } | null;
      if (book?.creationLoop?.strategy !== "fast") {
        const denied = await requireFeature(c, "novel.simulate");
        if (denied) return denied;
      }
    }
    return next();
  });
  // core 问「这次调用该用谁的 key」时,答案从上面那个身份来。
  installCredentialResolver();
  setCostRecorder(costRecorder);
  /*
   * 写锁上到 PG。本机文件锁只在一台机器一个进程内有效——起第二个实例，
   * 两边就能同时写同一本书。这一层是「加机器」的前提。
   * 没配数据库时 acquire 会抛，端口那边不吞错：宁可这次写作失败，
   * 也不要在没有锁的情况下继续写。
   */
  if (isCatalogEnabled()) setBookLockBackend(pgBookLockBackend);

  const authRequired = overrides.authRequired ?? resolveAuthRequiredFromEnv();
  if (authRequired) {
    app.use("/api/v1/*", async (c, next) => {
      if (c.req.method === "OPTIONS") return next();
      const path = new URL(c.req.url).pathname;
      if (PUBLIC_API_PREFIXES.some((prefix) => path.startsWith(prefix))) return next();
      // 公开模板封面的永久直链（/covers/file/asset/:id）：路由内按 public+approved
      // 校验，只出平台模板的图；私有书封不在其中，照旧要求登录。
      if (c.req.method === "GET" && path.startsWith("/api/v1/covers/file/")) return next();
      // 脑洞卡配图直链（/cards/:cardId/image）：路由内校验文件名格式，只出 covers/brainstorm/。
      if (c.req.method === "GET" && path.startsWith("/api/v1/tianmo/brainstorm/cards/") && path.endsWith("/image")) return next();
      if (c.req.method === "GET" && /^\/api\/v1\/tianmo\/brainstorm\/cards\/bs-[A-Za-z0-9_-]+$/u.test(path)) return next();
      if (c.req.method === "GET" && (/^\/api\/v1\/tianwang-library\/templates\/[^/]+$/u.test(path)
        || /^\/api\/v1\/genres\/[^/]+(?:\/cluster)?$/u.test(path)
        || /^\/api\/v1\/tianyan\/graph\/(data\/[^/]+|node\/[^/]+\/[^/]+)$/u.test(path))) return next();
      if (c.req.method === "GET" && /^\/api\/v1\/share\/(?:decon|book)\/[0-9a-f]{32}\/(?:presentation\/(?:graph|characters|dossier)|dossier|assets\/[^/]+)$/u.test(path)) return next();
      if (c.req.method === "GET" && /^\/api\/v1\/share\/graph\/[0-9a-f]{32}(?:\/dossier)?$/u.test(path)) return next();
      // 拆书/作品分享：token 即授权的免登录只读视图（/share/decon、/share/book 页面的数据源）。
      // token 限定 32 位 hex，路由内校验归属，拿不到就 404。
      if (c.req.method === "GET" && /^\/api\/v1\/share\/(?:decon(?:\/assets\/[^/]+)?|book)\/[0-9a-f]{32}$/u.test(path)) return next();
      if (c.req.method === "GET" && /^\/api\/v1\/share\/work\/short\/[0-9a-f]{32}$/u.test(path)) return next();
      if (c.req.method === "GET" && /^\/api\/v1\/library\/work-templates(?:\/[1-9]\d*)?$/u.test(path)) return next();
      if (c.req.method === "GET" && path === "/api/v1/cover-studio/catalog") return next();
      if (c.req.method === "GET" && /^\/api\/v1\/template-resources\/[1-9]\d*(?:\/export)?$/u.test(path)) return next();
      if (c.req.method === "GET" && PUBLIC_GET_PATHS.has(path)) return next();
      // 分身原型详情：公开浏览数据（与列表同一闸门策略），正文点开才读。
      if (c.req.method === "GET" && /^\/api\/v1\/agent-prototypes\/[^/]+$/u.test(path)) return next();
      if ((c.req.method === "GET" && /^\/api\/v1\/(?:deconstructions\/[^/]+\/assets(?:\/[^/]+)?|tianwang\/books\/[^/]+\/use)$/u.test(path))
        || (c.req.method === "POST" && /^\/api\/v1\/tianwang\/books\/[^/]+\/reference$/u.test(path))) return next();
      if (c.req.method === "POST" && PUBLIC_POST_PATHS.has(path)) return next();
      if (ENGINE_CLOUD_API_PATHS.has(path) && (c.req.header("authorization") ?? "").startsWith("Bearer ")) return next();
      /*
       * 登录闸门按**请求**判定。
       *
       * 原来读进程级身份（由 .skoob/client-auth.json 而来）：一个后端只有一个
       * 「当前登录用户」，两个浏览器打同一个后端就共享同一个身份。
       * 现在身份来自请求头（Authorization + X-Skoob-User）。
       *
       * SSE 例外：浏览器原生 EventSource 设不了自定义头，身份只能走 query。
       * 闸门这里也得认那条路——否则 SSE 在进到路由之前就被 401 挡掉，
       * 前端表现为「连上就断」（readyState=2），排查时完全看不出和身份有关。
       */
      const identity = path === "/api/v1/events"
        ? await sseIdentityOf(c)
        : await identityOf(c);
      if (!identity.loggedIn) {
        // 运营平台（ruoyi）签发的凭证也算已登录：后台管理页直调业务接口用。
        // 平台侧已验身份；这里只答「是否登录」，属主/管理员语义仍由各自接口判断。
        if (await isPlatformTokenAdmin(c) || await hasAnyPlatformSkoobPermission(c)) return next();
        return c.json({ error: { code: "LOGIN_REQUIRED", message: "请先授权登录后再使用。" } }, 401);
      }
      return next();
    });
  }

  app.use("/api/v1/*", cloudTemplates.middleware());
  app.use("/api/v1/*", createCatalogResponseCache());

  // 临时诊断:记录所有 API 请求(定位前端疯狂请求的端点)。
  app.use("/*", async (c, next) => {
    const start = Date.now();
    await next();
    const url = c.req.url;
    if (url.includes("/api/")) {
      const short = new URL(url).pathname;
      if (!short.includes("/api/v1/events")) {
        console.log(`[req] ${c.req.method} ${short} ${Date.now() - start}ms`);
      }
    }
  });

  // Structured error handler — ApiError returns typed JSON, others return 500
  app.onError((error, c) => {
    if (error instanceof GeneralAgentError) return c.json({ error: { code: error.code, message: error.message } }, error.httpStatus as 400);
    if (error instanceof ApiError) {
      // details 带上：前端据此给出「复制一份到我的名下」这类可执行的下一步，
      // 而不是只能弹一句错误文案。
      return c.json({
        error: {
          code: error.code,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        },
      }, error.status as 400);
    }
    // HTTPException(如 creation-loop review 的 409/400)保持其状态码,不走 500。
    if (error instanceof HTTPException) {
      return c.json({ error: { code: "HTTP", message: error.message } }, error.status);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("LLM API key not set") || message.includes("SKOOB_LLM_API_KEY not set")) {
      return c.json({ error: { code: "LLM_CONFIG_ERROR", message } }, 400);
    }
    console.error(`[studio] Unexpected server error: ${error instanceof Error ? error.message : String(error)}`);
    return c.json(
      { error: { code: "INTERNAL_ERROR", message: "Unexpected server error." } },
      500,
    );
  });

  // BookId validation middleware — blocks path traversal on all book routes
  /**
   * 书的归属校验 —— **挂在中间件上，不是逐条路由**。
   *
   * ── 为什么必须在这一层 ──
   *
   * `/books/:id` 这一族有 43 条路由，其中 42 条原来没有任何归属校验：
   * 列表按人过滤了，但直接按 id 请求一律放行——而 bookId 就是书名派生的、
   * 猜得到。于是别人能读你的全文（GET /books/:id）、导出整本（/export）、
   * 改你的正文（PUT /chapters/:num），甚至删掉你的书（DELETE /books/:id）。
   *
   * 逐条去加靠不住：43 条已经漏了 42 条，以后每加一条新路由都得记得加，
   * 而漏掉的那条不会报错、只会安静地把别人的东西给出去。放在中间件上，
   * 新路由天然被覆盖。
   *
   * ── 放行规则（2026-10-02 起按书角色，见 bookRole）──
   *
   * 1. 发起人 → 全部放行。
   * 2. 共创者（book_member.role=co_creator，与发起人共同拥有这本书）→ 读写都放行，
   *    **只有删书**仍留给发起人（全员一致确认卡上线前，不可逆操作不交给单个共创者）。
   * 3. 只读 + 能围观（围观成员 / 化身绑定）→ 放行；写语义的请求一律 403——
   *    「围观」不该等于「全权」。
   *
   * 无主、未知或归属查询失败时不放行，不能借历史兼容绕过平台隔离。
   */
  let bookWorkspaceRuntime: ReturnType<typeof createBookContinuationRoutes> | undefined;
  const assertBookAccess: MiddlewareHandler = async (c, next) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) {
      throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book ID: "${bookId}"`);
    }
    const { userId } = await identityOf(c);
    const role = await bookRole(bookId, userId).catch(() => null);
    if (role !== "owner") {
      const mutating = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
      const deletingBook = c.req.method === "DELETE" && /\/api\/v1\/books\/[^/]+\/?$/u.test(c.req.path);
      const allowed = role === "co_creator"
        ? !deletingBook
        : !mutating && await canSpectateBook(bookId, userId).catch(() => false);
      if (!allowed) {
        throw new ApiError(403, "NOT_YOUR_BOOK", deletingBook && role === "co_creator" ? "删书需要发起人操作。" : "这不是你的书。");
      }
    }
    if (!["GET", "HEAD", "OPTIONS", "DELETE"].includes(c.req.method)
      && !c.req.path.includes("/consensus/")
      && (await queryStrict("SELECT id FROM book_deletion WHERE slug=$1", [bookId])).length) {
      throw new ApiError(409, "BOOK_DELETING", "作品正在删除，请重试删除。");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method) && !c.req.path.includes("/workspace/")) {
      await bookWorkspaceRuntime?.prepareWrite(bookId,await identityOf(c));
      await assertBookExecutionWritable(bookId,true);
    }
    await next();
  };

  // Hono also matches the book path itself when the trailing wildcard is empty.
  app.use("/api/v1/books/:id/*", assertBookAccess);

  // Logger sink that broadcasts to SSE
  const sseSink: LogSink = {
    write(entry: LogEntry): void {
      broadcast("log", { level: entry.level, tag: entry.tag, message: entry.message });
    },
  };

  // Logger sink that prints to server terminal
  const consoleSink: LogSink = {
    write(entry: LogEntry): void {
      const prefix = `[${entry.tag}]`;
      if (entry.level === "warn") console.warn(prefix, entry.message);
      else if (entry.level === "error") console.error(prefix, entry.message);
      else console.log(prefix, entry.message);
    },
  };

  async function loadCurrentProjectConfig(
    options?: { readonly requireApiKey?: boolean },
  ): Promise<ProjectConfig> {
    const freshConfig = await loadProjectConfig(root, { ...options, consumer: "studio" });
    cachedConfig = freshConfig;
    return freshConfig;
  }

  // Read the project language fresh from skoob.json on every call, so a language
  // switch takes effect on the next request instead of being frozen at startup.
  // A missing/corrupt skoob.json means "no project language configured" -> zh.
  async function currentProjectLanguage(): Promise<StudioLanguage> {
    const raw = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    return normalizeStudioLanguage(raw.language);
  }

  const tianwangRetrieval = createTianwangRetrieval(process.env);
  const memoryWorker = tianwangRetrieval.memory
    ? new MemoryMaintenanceWorker(delegationService.memory, tianwangRetrieval.memory) : null;
  let memoryClose: Promise<void> | undefined;
  memoryMaintenance.set(app, { worker: memoryWorker, close: () => memoryClose ??= (async () => {
    clientSyncRetryStops.get(app)?.();
    bookWorkspaceRuntime?.stop();
    await memoryWorker?.stop();
    await tianwangRetrieval.close();
  })() });
  // 检索块的向量/全文索引：启动时确保存在（线上曾有两万多块却从没建过索引，混合检索全部报错）。
  if (!process.env.VITEST) {
    void tianwangRetrieval.ensureSchema().catch((error: unknown) =>
      console.warn(`[retrieval] 检索索引建立失败：${error instanceof Error ? error.message : String(error)}`));
  }

  // 统一 RAG 查询（graph-rag）：图谱向量+全文+RRF+重排，命中块回查图谱节点。
  // 写书（章纲前/正文前/仿真）、拆书（RAG 预检索）、作者聊天问答、智能体工具
  // 全部走 queryGraphRAG（一个图谱、一套查询）。
  const graphRagDeps: GraphRagDeps | null = tianwangRetrieval.chunkStore && tianwangRetrieval.embedder
    ? {
        chunkStore: tianwangRetrieval.chunkStore,
        embedder: tianwangRetrieval.embedder,
        reranker: tianwangRetrieval.reranker ?? undefined,
        graphLookup: async (bookId, chunk) => {
          try {
            const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
            if (!cfg?.tianyanGraphId) return null;
            const engine = await getTianyanEngine(bookId);
            return await engine.graphBuilder.lookupGraphRagNode(cfg.tianyanGraphId, {
              chapterNumber: chunk.chapterNumber,
              nodeUuid: chunk.nodeUuid,
            });
          } catch {
            return null;
          }
        },
      }
    : null;

  async function buildPipelineConfig(
    overrides?: Partial<Pick<PipelineConfig, "client" | "model">> & {
      readonly currentConfig?: ProjectConfig;
      readonly sessionIdForSSE?: string;
      // 确认式生产任务的 execution id。给任务构建 pipeline 时传入，该 pipeline
      // 广播的 log / llm:progress / context:compression 事件都会带上 executionId，
      // 前端据此把事件精确附加到任务卡；同会话聊天轮构建的 pipeline 不传，
      // 事件维持只带 sessionId，走"最近一张运行中卡"的回退。
      readonly executionIdForSSE?: string;
      readonly bookIdForSettings?: string;
    },
  ): Promise<PipelineConfig> {
    const currentConfig = overrides?.currentConfig ?? await loadCurrentProjectConfig();
    const sseExecutionTag = overrides?.executionIdForSSE
      ? { executionId: overrides.executionIdForSSE }
      : {};
    const scopedSseSink: LogSink = overrides?.sessionIdForSSE
      ? {
          write(entry) {
            broadcast("log", {
              sessionId: overrides.sessionIdForSSE,
              ...sseExecutionTag,
              level: entry.level,
              tag: entry.tag,
              message: entry.message,
            });
          },
        }
      : sseSink;
    const logger = createLogger({ tag: "studio", sinks: [scopedSseSink, consoleSink] });
    // 本条流水线是否正处于思考流中（thinking:start 已发、还没收到正文/done）。
    let thinkingActive = false;
    // 模型路由指向别家服务商时要用那家的 key；runner 同步构造 agent 上下文，这里先把 secrets 读好。
    const serviceApiKeys = await currentUserServiceKeys().catch(() => ({}));
    const pipelineConfig: PipelineConfig = {
      client: overrides?.client ?? createLLMClient(currentConfig.llm),
      model: overrides?.model ?? currentConfig.llm.model,
      projectRoot: root,
      defaultLLMConfig: currentConfig.llm,
      serviceApiKeys,
      webResearch: createWebResearchPort(),
      /*
       * 模型路由：**这个人自己的**覆盖项目默认。
       *
       * skoob.json 里那份是平台默认；他在设置页配过就该按他的来。
       * 合并而不是替换：他只改了 image，别的用途仍走平台默认。
       */
      modelOverrides: {
        ...(currentConfig.modelOverrides ?? {}),
        ...(await effectiveModelConfig().catch(() => null))?.overrides,
      },
      logger,
      onStreamProgress: (progress) => {
        const ids = {
          ...(overrides?.sessionIdForSSE ? { sessionId: overrides.sessionIdForSSE } : {}),
          ...sseExecutionTag,
        };
        // 思考（reasoning）增量：单独走 thinking:* 广播给前端日志流实时展示；
        // 不并入 llm:progress，也不进 run log（思考原文不留存）。
        if (progress.phase === "reasoning" && progress.reasoningDelta) {
          if (!thinkingActive) {
            thinkingActive = true;
            broadcast("thinking:start", ids);
          }
          broadcast("thinking:delta", { ...ids, text: progress.reasoningDelta });
          return;
        }
        if (thinkingActive) {
          thinkingActive = false;
          broadcast("thinking:end", ids);
        }
        broadcast("llm:progress", {
          ...ids,
          status: progress.status,
          elapsedMs: progress.elapsedMs,
          totalChars: progress.totalChars,
          chineseChars: progress.chineseChars,
        });
      },
    };
    return pipelineConfig;
  }

  /** 最近一次够新的采集快照。队列已迁 PG —— 只用到「读成功的运行」这一个能力。 */
  function latestTianmoSnapshot() {
    return readLatestTrendSnapshot(
      { listLatestSuccessfulRuns: (limit: number) => listLatestSuccessfulTianmoRuns(limit) } as never,
      { maxAgeMs: 172_800_000 },
    );
  }

  app.route("/", clientSyncRoutes());
  app.route("/", createMcpRoutes({ request: request => app.fetch(request), allowedOrigins }));
app.route("/", desktopDownloadsRoutes());
registerClientDownload(app);
app.route("/", createTemplateContributionRoutes({ root, graph: async () => (await getTianyanEngine()).neo4j }));
  registerTemplateBountyRoutes(app, { graph: async () => (await getTianyanEngine()).neo4j });
  registerRewardCampaignRoutes(app);
  // 作品上传云端备份：本地模式打包发往云端；云端收包落库（见 book-cloud-backup.ts）
  app.route("/", createBookCloudBackupRoutes({
    graph: async () => (await getTianyanEngine()).neo4j,
    cloudOrigin: () => isLocalRuntime() ? cloudOrigin() : null,
    isOwner: (bookId, userId) => isBookOwner(bookId, userId),
  }));
  app.route("/", createTemplateResourceRoutes({ graph: async () => (await getTianyanEngine()).neo4j }));
  app.route("/", createEngineRoutes({
    projectRoot: root,
    tianmoRuntime: overrides.tianmoRuntime,
    hotboardRuntime: overrides.hotboardRuntime,
    tianwangRuntime: overrides.tianwangRuntime,
  }));
  // 导演事件提交(作者在创作中注入剧情事件——进入下一步仿真的智能体观察)。
  app.post("/api/v1/books/:id/director-event", async (c) => {
    const bookId = c.req.param("id");
    const body = (await c.req.json<Record<string, unknown>>().catch(() => ({}))) as { event_text?: unknown };
    const eventText = typeof body.event_text === "string" ? body.event_text.trim() : "";
    if (!eventText) {
      return c.json({ error: { code: "INVALID_INPUT", message: "event_text is required" } }, 400);
    }
    try {
      // delivery: live = 正在跑的仿真下一轮生效；next = 排进下一场仿真。
      const delivery = await theaterOperations.directorEvent(bookId, eventText);
      return c.json({ code: 0, message: "success", delivery });
    } catch (error) {
      return c.json({ error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) } }, 500);
    }
  });

  /*
   * 身份校验要知道「去哪验」：与账号路由同一套地址解析（env 优先，其次 skoob.json）。
   *
   * 不注入的话 auth-context 只看环境变量，本地用 skoob.json 连 8382 的场景就会
   * 以为没接官网、从而退回「只信请求头」的宽松模式——那样等于没修。
   */
  installSub2apiResolver(() => resolveSub2apiUrl(() => loadCurrentProjectConfig()));
  if (isLocalRuntime()) {
    installLoginHook(createLocalLoginBootstrap({
      sub2apiUrl: () => resolveSub2apiUrl(() => loadCurrentProjectConfig()),
      syncUser: user => syncAuthUser(user, undefined, "oauth"),
      syncKeys: input => syncGatewayKeys(input),
      syncModel: async ({ userId, accessToken }) => {
        const origin = cloudOrigin();
        if (!origin) return; // 本地模式没有云端可同步，模型选择留在本机。
        const { readUserModelConfig, saveUserModelConfig } = await import("@skoob/core/db");
        await syncModelSelectionFromCloud({ userId, accessToken, origin, read: readUserModelConfig, save: saveUserModelConfig });
      },
    }));
  }

  // 用户/账号对接(官网 sub2api——登录/注册/授权/会员状态,数据在官网)。
  registerFreePlanRoutes(app);
  // 拆解师复用分账：查库 offers / 看样 / 购买（扣款走中转站）/ 拆解师档案与榜单。
  registerDeconReuseRoutes(app);
  // 付费解锁（私密书图谱/母本，平台统一定价归库）+ 站内通知（铃铛）。
  registerBookUnlockRoutes(app);
  // 拆书分享：owner 开关（unlisted+token）+ 匿名只读视图。
  app.route("/", createDeconShareRoutes({ tianwangRuntime: overrides.tianwangRuntime }));
  app.route("/", createUserRoutes({
    projectRoot: root,
    // 账号/登录路由**不强制模型 key**：oauth/start 只为读 sub2api 的
    // clientId，而模型 key 恰恰要登录之后才能配——强制就是死锁，
    // 全新部署（或换浏览器）的人连登录页都进不去。
    loadProjectConfig: () => loadCurrentProjectConfig({ requireApiKey: false }),
  }));

  /*
   * 封面：上传 / 生成 / 删除。书与模板资产同一套。
   *
   * 生成走注入的闭包，因为它要用**当前这个人**的生图配置——那套解析在这边
   * （cover 配置 + 生图模型路由），路由层不该重来一遍。
   */
  registerCoverStudioRoutes(app, root);
  const generateAgentImage = async ({ prompt, size }: { prompt: string; size: string }) => {
    const request = await resolveCoverGenerationRequest({ root });
    const image = await generateImageFromPrompt(request, prompt, size);
    return { buffer: image.buffer, contentType: image.extension === "png" ? "image/png" : "image/jpeg",
      execution: { model: request.model, protocol: request.api } };
  };
  const productionImageProvider=createProductionImageProvider(root);
  registerAgentMediaRoutes(app, { imageProvider: productionImageProvider });
  registerProductionVideoCatalogRoutes(app);
  registerCoverRoutes(app, {
    generateBook: async input => {
      const { loadCoverConfig } = await import("./cover-strategies.js");
      const { generateConfiguredCover } = await import("./cover-generation.js");
      const config = await loadCoverConfig();
      if (!config) throw new Error("请先在平台管理 → 天工封面发布封面策略");
      const result = await generateConfiguredCover(root, input, { config });
      return { buffer: result.poster, contentType: "image/png" };
    },
    generate: generateAgentImage,
  });

  // 模型与密钥:每个用户自己的那份(BYOK + 会员代开)。
  // 取代 .skoob/secrets.json(明文、全局)与 skoob.json 的全局模型配置。
  registerCredentialRoutes(app, {
    sub2apiUrl: () => resolveSub2apiUrl(() => loadCurrentProjectConfig()),
    isMember: (ctx) => isMemberUser(ctx),
    modelProbe: cachedModelProbe,
  });

  const selectedGatewayKey = async (c: Context, service: string, keyId: string) => {
    if (service !== "gaotk") throw new ApiError(400, "INVALID_SERVICE", "授权 Key 仅适用于 OpenSkoob 中转站。");
    return resolveSelectedGatewayKey(c, keyId, await resolveSub2apiUrl(() => loadCurrentProjectConfig()));
  };

  // 管理平台（若依）：用户/作品/拆书管理接口，platformAdminOnly 门禁。
  registerAdminPlatformRoutes(app, { root, getEngine: getTianyanEngine, broadcast });
  registerAdminCostRoutes(app);
  registerLlmCallLogRoutes(app);

  // 记忆 v2 运行时接线（docs/memory-system.md）：写章主链路混合检索口 + 记忆决策口。
  // 决策走「属主模型配置」，失败显式记账走保守路径；未注册端口的部署行为=旧版（PG 关键词单轮）。
  setMemoryRuntimePorts({
    memoryIndex: tianwangRetrieval.memory ?? null,
    decisionPort: createMemoryDecisionPort({ projectRoot: root, ownerUserId: () => platformOwnerId() }),
  });
  registerMemoryEvalRoutes(app, { root, resolveBookDir: slug => state.bookDir(slug) });

  // 官方内容目录(模板/Skill)——目录可见,下载需会员。
  app.route("/", createContentCatalogRoutes({ projectRoot: root }));

  // --- Creation Loop(七步创作编排 harness)---
  // 融合式:create_book 卡片确认后若选择七步编排,由 confirm 端点直接启动;
  // 已知步骤直接调用原业务能力；正文的工具与格式恢复沿用同一个 Pi 执行器。
  // 业务生成、真实格式修复和provider传输重试分别记账，不用调度模型发送开始/结束指令。
  // foundation 懒加载:请求时再建 agent(避免启动即连 LLM / 要求 API key)
  // 统一 key 解析:与天衍 gateway / 聊天主路径一致,用 skoob.json 的 service 全名
  // (如 "custom:Env LLM")取 secrets key,而不是 normalize 后的 "custom"(会 401)。
  // 知识档案与仿真运行分离：这里只建图与同步已有卡片，不启动推演或 NER。
  const ensureKnowledgeGraph = async (bookId: string): Promise<void> => {
    const cfg = await state.loadBookConfig(bookId) as {title?:string;genre?:string;tianyanGraphId?:string};
    if (cfg.tianyanGraphId) return;
    const engine = await getTianyanEngine(bookId);
    const graphId = await engine.graphBuilder.createGraph(`novel-${bookId}`, {graphId:bookId,bookId});
    await engine.graphBuilder.createRootNode(graphId,{name:cfg.title ?? bookId,attributes:{genre:cfg.genre ?? ""}});
    for (const card of await listBookCast(bookId)) {
      await engine.graphBuilder.writeAgentProfileToGraph(graphId, {uid:card.uid,name:card.name,persona:card.persona,bio:card.bio,
        tier:card.tier,agentType:card.agentType,plotWeight:card.plotWeight,appearance:card.appearance,
        goal:card.goal,conflict:card.conflict,abilities:card.abilities,relationships:card.relationships,growth:card.growth,
        profileExtra:card.profileExtra,fieldStates:card.fieldStates,sourceAssetRefs:card.sourceAssetRefs,sourceRevision:card.sourceRevision});
    }
    invalidateProfileReads({ bookId, projection: 'graph' });
    await persistBookField(bookId,{tianyanGraphId:graphId});
  };
  const creationFoundation: CreationFoundationPort = (() => {
    // 每次执行读取当前用户全局默认模型，书籍不保存独立绑定。
    const load = async (bookId?: unknown, preview?: ReturnType<typeof createCreationPreview>, planTemplateIds: readonly string[] = []) => {
      /*
       * templateIds 以**库里的关系**为准（book_source_template，迁移 091），
       * plan 里的只作兜底。
       *
       * plan 是不可变事件：早期意图卡由模型填 templateIds，它会按书名编出
       * `novel-source-<书名>` 这种永远解析不到的 id，烧进 plan 之后每次重试
       * 都从同一份 plan 重新取，用户点多少次「重新生成」都是同一个错
       * （2026-09-20《我在魔门当人材》就是这么卡死的）。
       * 关系优先之后，给那本书补一行正确关系，重试就能自己走通。
       */
      const templateIds = typeof bookId === "string" && bookId
        ? await resolveBookTemplateIds(bookId, planTemplateIds)
        : [...planTemplateIds];
      const resolved = await resolveCreationLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }));
      if (typeof bookId === "string" && bookId) {
        await ensureKnowledgeGraph(bookId).catch(error => console.warn(`[knowledge-graph] ${bookId}: ${error instanceof Error ? error.message : String(error)}`));
      }
      console.log(`[creation-loop] foundation client: model=${resolved.model.id}`);
      const bookConfig = typeof bookId === "string" && bookId ? await state.loadBookConfig(bookId) as { templateResourceSnapshots?: TemplateResourceContext[] } | null : null;
      return new CreationFoundationAgent({
        client: resolved.client,
        model: resolved.model.id,
        projectRoot: root,
        skills: createSkillRegistry({ skills: await loadSelectedCreationTemplates(templateIds, currentIdentity().userId, bookConfig?.templateResourceSnapshots) }),
        referenceContext: async () => {
          const ids = await readBookProductionReferences(String(bookId));
          const sources = await readNovelSourceSelections(templateIds);
          return productionReferenceContext(currentIdentity().userId!, ids.filter(id => !sources.some(source => source.graphId === id)), generalExpertTeams, true);
        },
        onStageText: preview?.onStageText,
        onThinkingText: preview?.onThinkingText,
        readGenerationDraft: preview?.readDraft,
        onOutlineProgress: (done, total) => {
          broadcast("creation-loop:outline-progress", { bookId, done, total });
        },
      });
    };
    return {
      async generateWorldview(request) {
        const preview = createCreationPreview(String(request.input.bookId), request.execution?.stepId ?? "worldview", request.requestId, broadcast, request);
        try { return await (await load(request.input.bookId, preview, Array.isArray(request.input.templateIds) ? request.input.templateIds as string[] : [])).generateWorldview(request); }
        finally { await preview.flush(); }
      },
      async generateTitleSynopsis(request) {
        const preview = createCreationPreview(String(request.input.bookId), request.execution?.stepId ?? "title_synopsis", request.requestId, broadcast, request);
        try { return await (await load(request.input.bookId, preview, Array.isArray(request.input.templateIds) ? request.input.templateIds as string[] : [])).generateTitleSynopsis(request); }
        finally { await preview.flush(); }
      },
      async generateOutline(request) {
        const preview = createCreationPreview(String(request.input.bookId), request.execution?.stepId ?? "outline", request.requestId, broadcast, request);
        try { return await (await load(request.input.bookId, preview, Array.isArray(request.input.templateIds) ? request.input.templateIds as string[] : [])).generateOutline(request); }
        finally { await preview.flush(); }
      },
      async generateCharacters(request) {
        const preview = createCreationPreview(String(request.input.bookId), request.execution?.stepId ?? "character", request.requestId, broadcast, request);
        try { return await (await load(request.input.bookId, preview, Array.isArray(request.input.templateIds) ? request.input.templateIds as string[] : [])).generateCharacters(request); }
        finally { await preview.flush(); }
      },
      async deriveCharacterCards(input) {
        return (await load(input.bookId)).deriveCharacterCards(input);
      },
    };
  })();

  // 统一智能体组件（AgentSync）：所有智能体的提取/生成/进化/派生/落卡/图谱同步
  // 收敛于此（core 的 agent-sync.ts）。编排各步骤产出后经 postStepSimulation /
  // chapter_write 落盘后调用 syncAfterStep。缓存池在组件内（读走缓存、写盘同步）。
  const agentSync = new AgentSync({
    projectRoot: root,
    // 与编排共用当前用户默认模型。
    resolveLLM: async (bookId?: string) => {
      const resolved = await resolveCreationLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }));
      return { client: resolved.client as never, model: resolved.model.id };
    },
    // 图谱同步回调（core 不依赖 tianyan——这里注入）：
    // 智能体卡质量事件:不达标/打回/放弃都要留痕——半成品卡进图谱等于污染知识库
onQuality: (e) => {
  const tag = e.kind === "repaired" ? "已修正" : e.kind === "give-up" ? "放弃" : "打回重做";
  console.warn(
    `[agent-sync] 智能体卡${tag}: ${e.bookId}/${e.name} (第 ${e.attempt} 次) `
    + `缺失=[${e.missing.join(",")}] ${e.reason}`,
  );
},
    onProgress: event => {
      if (event.stepType === "outline") broadcast("creation-loop:outline-progress", event);
    },
    graph: createBookAgentSync({
      load:async bookId=>{
        const cfg=await state.loadBookConfig(bookId) as {tianyanGraphId?:string}|null;
        const graphId=cfg?.tianyanGraphId;
        return {graphId,graph:graphId?(await getTianyanEngine(bookId)).graphBuilder:undefined};
      },
      linkPrototype,
      onSaved:({bookId,uid,identityMs,pgMs,graphMs})=>console.log(`[agent-sync] profile saved book=${bookId} uid=${uid} identityMs=${Math.round(identityMs)} pgMs=${Math.round(pgMs)} graphMs=${Math.round(graphMs)}`),
    }),
  });
  // 注册全局 AgentSync 单例（adapter 经 agent-sync-registry 查询——不随 workflow input 序列化）。
  registerAgentSync(agentSync);

  // ── 智能体档案体检 / 补全 ────────────────────────────────────────────────
  // 统一标准之前落盘的智能体只有 persona/bio，没有目标/冲突/能力——召唤它、
  // 拿它跑仿真都只能得到半成品。这两条路由让前端「智能体」页能看见残缺、
  // 一键补全，而不是让用户对着一堆空字段猜。
  app.get("/api/v1/books/:bookId/agents/defects", async (c) => {
    const bookId = c.req.param("bookId");
    try {
      const { cards, defects } = await agentSync.loadWithDefects(bookId);
      return c.json({ complete: cards.length, defects });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, 500);
    }
  });

  app.post("/api/v1/books/:bookId/agents/repair", async (c) => {
    const bookId = c.req.param("bookId");
    const body = await c.req.json().catch(() => ({})) as { limit?: number };
    try {
      const result = await agentSync.repairDefects(
        bookId,
        typeof body.limit === "number" ? { limit: body.limit } : {},
      );
      return c.json(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, 500);
    }
  });

  // ── 母本继承：档位设置 + 重新继承 ─────────────────────────────────────────
  // 挂载失败不再静默：回执落 book 配置（sourceInheritance），前端据此提示与重试。
  // 重新继承只重写带自动标记的文件，作者手写的指南/例证永远不碰。
  app.put("/api/v1/books/:bookId/inherit-scope", async (c) => {
    const bookId = c.req.param("bookId");
    const body = await c.req.json().catch(() => ({})) as { inheritScope?: unknown };
    const scope = normalizeInheritScope(body.inheritScope);
    if (!scope) return c.json({ error: "INVALID_SCOPE", message: "继承范围只能是 full / style-only / none。" }, 400);
    const book = await readBook(bookId);
    if (!book || !await canWriteBook(bookId, currentIdentity().userId)) {
      return c.json({ error: "BOOK_NOT_FOUND", message: "作品不存在或不可访问" }, 404);
    }
    await updateBookFieldStrict(bookId, { inheritScope: scope });
    const templates = (await readBookSourceTemplates(bookId)).map((t) => t.templateSlug);
    const report = templates.length
      ? await persistSourceInheritance(bookId, templates)
      : null;
    return c.json({ inheritScope: scope, report });
  });

  app.post("/api/v1/books/:bookId/source-inheritance/regenerate", async (c) => {
    const bookId = c.req.param("bookId");
    const book = await readBook(bookId);
    if (!book || !await canWriteBook(bookId, currentIdentity().userId)) {
      return c.json({ error: "BOOK_NOT_FOUND", message: "作品不存在或不可访问" }, 404);
    }
    const templates = (await readBookSourceTemplates(bookId)).map((t) => t.templateSlug);
    const styleCfg = await state.loadBookConfig(bookId).catch(() => null) as { styleAssetIds?: unknown } | null;
    const hasStyles = Array.isArray(styleCfg?.styleAssetIds) && styleCfg.styleAssetIds.length > 0;
    if (!templates.length && !hasStyles) return c.json({ error: "NO_SOURCE", message: "这本书没有挂母本或风格资产，无需继承。" }, 400);
    const body = await c.req.json().catch(() => ({})) as { scope?: unknown };
    if (body.scope !== undefined) {
      const scope = normalizeInheritScope(body.scope);
      if (!scope) return c.json({ error: "INVALID_SCOPE", message: "继承范围只能是 full / style-only / none。" }, 400);
      await updateBookFieldStrict(bookId, { inheritScope: scope });
    }
    const report = await persistSourceInheritance(bookId, templates);
    if (report.styleGuide.status === "absent") {
      return c.json({ error: "INHERIT_FAILED", message: report.styleGuide.reason ?? "母本继承失败", report }, 502);
    }
    return c.json({ report });
  });

  /** 书的文风资产：显式选择哪些风格挂进 style_guide.md。写入即重挂载，回执同继承。 */
  app.put("/api/v1/books/:bookId/style-assets", async (c) => {
    const bookId = c.req.param("bookId");
    const book = await readBook(bookId);
    if (!book || !await canWriteBook(bookId, currentIdentity().userId)) {
      return c.json({ error: "BOOK_NOT_FOUND", message: "作品不存在或不可访问" }, 404);
    }
    const body = await c.req.json().catch(() => ({})) as { styleAssetIds?: unknown };
    if (!Array.isArray(body.styleAssetIds)) return c.json({ error: "INVALID_STYLE_ASSETS", message: "styleAssetIds 必须是资产 slug 数组。" }, 400);
    const ids = [...new Set(body.styleAssetIds.filter((id): id is string => typeof id === "string" && isStyleAssetId(id)))].slice(0, 8);
    // 逐个核可用性（读不到内容的如实报，不让选择落成静默空挂）。
    const missing: string[] = [];
    const owner = book.ownerUserId ?? currentIdentity().userId;
    for (const id of ids) {
      if (!await readStyleAssetContent(id, owner).catch(() => null)) missing.push(id);
    }
    if (missing.length) {
      return c.json({ error: "STYLE_ASSET_UNAVAILABLE", message: `这些风格资产不存在或无权使用：${missing.join("、")}` }, 400);
    }
    await updateBookFieldStrict(bookId, { styleAssetIds: ids });
    const templates = (await readBookSourceTemplates(bookId)).map((t) => t.templateSlug);
    const report = await persistSourceInheritance(bookId, templates);
    return c.json({ styleAssetIds: ids, report });
  });

  // P5 流派模板兜底:从流派库(genres/*.md)生成"流派世界简报"(seed_document 等价物)——
  // 无完整设定(一句话/意图卡)时,用流派世界简报补世界,保证仿真有内容(对标 MiroShark 模板)。
  const buildGenreSeedDocument = async (genreId: string, instruction: string): Promise<string> => {
    try {
      const { readGenreProfile } = await import("@skoob/core");
      const parsed = await readGenreProfile(root, genreId);
      const p = parsed.profile;
      const body = (parsed.body ?? "").slice(0, 1500);
      return [
        `# ${p.name} · 世界简报(流派模板)`,
        `## 力量体系`,
        p.powerScaling ? "有等级/境界升级体系(修炼/觉醒/成长线)。" : "无等级体系,重日常/关系/经营。",
        `## 节奏`,
        p.pacingRule || "常规推进",
        `## 章节类型`,
        (p.chapterTypes ?? []).join("、") || "常规",
        `## 爽点`,
        (p.satisfactionTypes ?? []).join("、") || "常规",
        `## 创作指南`,
        body,
        `\n\n## 用户创作方向\n${instruction}`,
      ].filter(Boolean).join("\n");
    } catch {
      return instruction; // 流派读取失败退回原始灵感
    }
  };

  // ── 智能体字段读取(唯一口径)───────────────────────────────────────────
  // 落盘卡一律按规范字段名读：type / plot_weight。历史记录（agent_type /
  // plot_participation）和图谱污染（tier 装了类型值）由 normalizeAgentRecord
  // 统一归一，调用方不再各自写 `?? card.agent_type` 这类兜底。
  const cardType = (c: Record<string, unknown>): string => normalizeAgentRecord(c).type ?? "";
  const cardWeight = (c: Record<string, unknown>): number => normalizeAgentRecord(c).plot_weight ?? 50;

  // ── 统一智能体工具(唯一入口)─────────────────────────────────────────────
  // 任何链路(世界观/大纲/角色/正文/图谱)产出的实体都走这里,统一按
  /**
   * PG 名册 → 旧的「卡」形状。
   *
   * 好几处仿真入口下游都按 `card.name / plot_weight / tier` 做筛选与排序
   * （按章纲名单挑本轮出场、核心常驻兜底…）。停写 agent_cards.json 之后，
   * 与其把那些筛选逻辑逐个改写，不如在这里把名册投影成同样的字段形状 ——
   * 改动面最小，下游一行不用动。
   */
  const bookAgentCards = async (bookId: string): Promise<Array<Record<string, unknown>>> => {
    const bound = await listBookCast(bookId).catch(() => []);
    const records = bound.length > 0
      ? bound
      : await listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []);
    return records.map((a) => ({
      name: a.name,
      type: a.agentType,
      tier: a.tier,
      plot_weight: a.plotWeight,
      ...(a.profileExtra ?? {}),
      uid: a.uid,
      fieldStates: a.fieldStates, sourceAssetRefs: a.sourceAssetRefs, sourceRevision: a.sourceRevision,
      persona: a.persona,
      bio: a.bio,
      appearance: a.appearance,
      goal: a.goal,
      conflict: a.conflict,
      abilities: a.abilities,
      relationships: a.relationships,
      growth: a.growth,
      flow_tags: [...a.flowTags],
    }));
  };

  /**
   * 智能体落库 —— classifyAgentType 归类 + 写 PG 名册 + 同步 agent_configs.md + 写图谱。
   *
   * **Phase 1.5：不再维护 agent_cards.json。** 原来这里要先把 JSON 读出来、按名字
   * 去重、逐字段比长短做「增强」、再整个写回 —— 那套合并逻辑现在由数据库承担
   * （`upsertAgent` 的 `COALESCE(NULLIF(...))`：传空不覆盖，传值才更新），
   * 冲突键是 `(origin, name)`，去重也不用自己做了。
   *
   * 角色(roles)与智能体合二为一；所有类型都进名册（主角/反派/势力/配角/媒体/
   * 能力者/舆情主体/背景器物），不乱搞靠的是「结构化实体」而不是质量门槛。
   */
  const agentAssetMetadata = (value: Readonly<Record<string, unknown>>) => ({
    profileExtra: agentProfileExtra(value),
    ...(value.fieldStates && typeof value.fieldStates === "object" && !Array.isArray(value.fieldStates) ? { fieldStates: value.fieldStates as Record<string, unknown> } : {}),
    ...(Array.isArray(value.sourceAssetRefs) ? { sourceAssetRefs: value.sourceAssetRefs } : {}),
    ...(typeof value.sourceRevision === "string" ? { sourceRevision: value.sourceRevision } : {}),
  });

  const upsertAgents = async (
    bookId: string,
    agents: ReadonlyArray<{ [key: string]: unknown; name: string; type?: string; role?: string; description?: string; persona?: string; tier?: string; content?: string; appearance?: string; bio?: string; goal?: string; conflict?: string; abilities?: string; relationships?: string; growth?: string; plot_weight?: number; flow_tags?: ReadonlyArray<string> }>,
    source: string,
  ): Promise<void> => {
    const seeds = (agents ?? []).filter((a) => typeof a?.name === "string" && a.name.trim());
    if (seeds.length === 0) return;

    // 名册即将变更：后端响应缓存（专家团目录/成员等资产类是永久缓存）立即失效，
    // 下一次 GET 重新查库。这是后台流程（创作确认/拆书同步/派生）唯一的失效通道。
    invalidateCatalogResponseCache();

    const written: Array<Awaited<ReturnType<typeof upsertAgent>>> = [];
    for (const a of seeds) {
      const name = a.name.trim();
      // 门禁:名字不合法(太短/太长/纯标点乱码)的不生成。
      if (!name) continue;
      // 显式 role(主角/反派/势力)优先,否则走统一分类配置 classifyAgentType。
      const roleDef = a.role ? AGENT_TYPE_DEFS.find((d) => d.typeId === a.role) : undefined;
      const classified = roleDef
        ? { agentType: roleDef.typeId, plotParticipation: roleDef.plotWeight }
        : classifyAgentType({ name, type: a.type });
      const weight = typeof a.plot_weight === "number" ? a.plot_weight : classified.plotParticipation;
      const persona = a.persona ?? a.description ?? "";
      const bio = a.bio ?? a.description ?? a.content ?? "";
      const tier = a.tier ?? (weight >= 80 ? "major" : "minor");

      try {
        const rec = await upsertAgent({
          name,
          origin: `book:${bookId}`,
          agentType: a.role?.trim() || a.type?.trim() || classified.agentType,
          ...(typeof a.kind === "string" ? { kind: a.kind } : a.type && !AGENT_TYPE_DEFS.some(d => d.typeId === a.type) ? { kind: a.type } : {}),
          ...agentAssetMetadata(a),
          tier,
          plotWeight: weight,
          // 人设为空时给一句兜底：名册里一张完全空白的卡对仿真没有用
          persona,
          bio,
          appearance: a.appearance ?? "",
          goal: a.goal ?? "",
          conflict: a.conflict ?? "",
          abilities: a.abilities ?? "",
          relationships: a.relationships ?? "",
          growth: a.growth ?? "",
          flowTags: a.flow_tags ? [...a.flow_tags] : [],
          // 二创父子关联：改写自母本原型的实体随卡持久化（profile_extra.prototype），
          // 图谱投影与写作名册都能看到它对应母本哪个原型。
          ...(a.profileExtra && typeof a.profileExtra === "object" && Object.keys(a.profileExtra).length > 0
            ? { profileExtra: { ...a.profileExtra } as Record<string, unknown> }
            : {}),
          fromTemplate: source,
        });
        await bindAgentToBook({ uid: rec.uid, bookId, role: "cast" });
        written.push(rec);
      } catch (error) {
        console.warn(`[creation-loop] agent upsert skipped (${name}): ${(error as Error).message}`);
      }
    }
    if (written.length === 0) return;

    await syncAgentConfigsMd(bookId);
    console.log(`[creation-loop] agents upserted (${source}): ${bookId} ${written.length} 个`);

    // 下面写图谱时要用的字段，从刚写回来的记录取（不再从 JSON 卡里取）。
    const added = written.map((w) => ({
      ...(w.profileExtra ?? {}),
      ...w, type: w.agentType, plot_weight: w.plotWeight, flow_tags: w.flowTags,
    })) as Array<Record<string, unknown>>;

    // 写图谱(Entity 节点 SET persona/bio——对齐 MiroFish:节点=智能体数据)。
    void (async () => {
      try {
        const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
        if (!cfg?.tianyanGraphId) return;
        const engine = await getTianyanEngine(bookId);
        for (const card of added) {
          const n = String(card.name ?? "");
          if (!n) continue;
          await engine.graphBuilder.writeAgentProfileToGraph(cfg.tianyanGraphId, {
            uid: String(card.uid), name: n,
            persona: typeof card.persona === "string" ? card.persona : undefined,
            bio: typeof card.bio === "string" ? card.bio : undefined,
            // tier = major/minor 层级;类型走 agentType,两者别再混用。
            tier: typeof card.tier === "string" ? card.tier : undefined,
            agentType: typeof card.type === "string" ? card.type : undefined,
            plotWeight: typeof card.plot_weight === "number" ? card.plot_weight : undefined,
            ...(Array.isArray(card.flow_tags) ? { flowTags: card.flow_tags.map(String) } : {}),
            appearance: typeof card.appearance === "string" ? card.appearance : undefined,
            goal: typeof card.goal === "string" ? card.goal : undefined,
            conflict: typeof card.conflict === "string" ? card.conflict : undefined,
            abilities: typeof card.abilities === "string" ? card.abilities : undefined,
            relationships: typeof card.relationships === "string" ? card.relationships : undefined,
            growth: typeof card.growth === "string" ? card.growth : undefined,
            ...agentAssetMetadata(card),
          });
          invalidateProfileReads({ bookId, projection: 'graph' });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[creation-loop] agents graph write skipped: ${message}`);
      }
    })();
  };


  const seedNewAgentsFromGraph = async (
    bookId: string,
    graphId: string,
    source: "chapter" | "outline" | "character" = "chapter",
  ): Promise<void> => {
    const engine = await getTianyanEngine();
    const raw = await engine.graphBuilder.getGraphData(graphId);
    const nodes = Array.isArray((raw as { nodes?: unknown }).nodes) ? (raw as { nodes: unknown[] }).nodes : [];
    const seeds = nodes
      .map((n) => n as Record<string, unknown>)
      .filter((n) => {
        const labels = Array.isArray(n.labels) ? n.labels.map(String) : [];
        const isEntity = labels.includes("Entity") || n.type === "Entity" || n.kind === "entity";
        const isCharacter = labels.includes("Character") || n.type === "Character" || n.kind === "character";
        return isEntity || isCharacter;
      })
      .map((n) => {
        const labels = Array.isArray(n.labels) ? n.labels.map(String) : [];
        const type = labels.find((l) => l !== "Entity" && l !== "Book" && l !== "Graph")
          ?? (labels.includes("Character") ? "Character" : labels.includes("Organization") ? "Organization" : undefined);
        return { name: String(n.name ?? "").trim(), type };
      })
      .filter((s) => s.name.length >= 2 && s.name.length <= 30 && !s.name.startsWith("novel-"));
    if (seeds.length === 0) return;
    await upsertAgents(bookId, seeds, source);
  };

  // 七步编排正文落盘:新 executor 生成的正文 → books/<bookId>/chapters/(含 index)。
  // 格式与旧 writer.saveChapter 对齐(0001_标题.md + ChapterMeta)。
  const persistCycleChapter = async (params: {
    readonly bookId: string;
    readonly chapterNumber: number;
    readonly content: string;
    readonly assertActive?: () => Promise<void>;
  }): Promise<void> => {
    const { bookId, chapterNumber, content } = params;
    await params.assertActive?.();
    const write = async () => {
      const bookDir = state.bookDir(bookId);
      const chaptersDir = join(bookDir, "chapters");
      await mkdir(chaptersDir, { recursive: true });
      const firstLine = content.split(/\r?\n/)[0]?.trim() ?? "";
      // 标题提取:仅接受 markdown 标题行(# 第X章 标题),非标题行(正文开头/空行)回退 `第N章`。
      const titleMatch = firstLine.match(/^#\s*(?:第[0-9一二三四五六七八九十百千]+章\s*)?(.+)$/);
      const title = titleMatch?.[1]?.trim() || `第${chapterNumber}章`;
      const paddedNum = String(chapterNumber).padStart(4, "0");
      const filename = chapterFileName(chapterNumber, title);
      const existing = await readdir(chaptersDir).catch(() => [] as string[]);
      await Promise.all(
        existing
          .filter((f) => f.startsWith(`${paddedNum}_`) && f.endsWith(".md") && f !== filename)
          .map(async (f) => { await params.assertActive?.(); await rm(join(chaptersDir, f), { force: true }); }),
      );
      await params.assertActive?.();
      const targetPath = join(chaptersDir, filename);
      const alreadyWritten = existing.includes(filename) ? await readFile(targetPath, "utf-8").catch(() => null) : null;
      if (alreadyWritten !== content) {
        await writeFile(targetPath, content, "utf-8");
      }
      await params.assertActive?.();
      const [existingRow] = await listChapters(bookId, chapterNumber);
      const existingEntry = existingRow?.meta as Partial<ChapterMeta> | undefined;
      const now = new Date().toISOString();
      const wordCount = countChapterLength(content, resolveLengthCountingMode(await currentProjectLanguage()));
      const entry: ChapterMeta = {
        number: chapterNumber,
        title,
        fileName: filename,
        status: "approved",
        wordCount,
        createdAt: existingEntry?.createdAt ?? now,
        updatedAt: now,
        auditIssues: [],
        lengthWarnings: [],
        ...(existingEntry?.summary ? { summary: existingEntry.summary } : {}),
        ...(existingEntry?.hook ? { hook: existingEntry.hook } : {}),
      };
      await params.assertActive?.();
      await upsertChapter(bookId, {
        number: chapterNumber,
        title,
        status: "approved",
        wordCount,
        objectPath: `chapters/${filename}`,
        contentSha256: createHash("sha256").update(content, "utf-8").digest("hex"),
        meta: entry as unknown as Record<string, unknown>,
      });
      await params.assertActive?.();
    };
    // 草稿行机制(2026-10-29 老板裁决):直写正文与索引,不做计划校验;
    // 整章落盘成功即删草稿行——终态在章节文件与 book_chapter,行里不留副本。
    await write();
    await deleteChapterDraft(bookId, chapterNumber).catch(() => undefined);
    console.log(`[creation-loop] cycle chapter persisted: ${bookId} #${chapterNumber}`);
    /*
     * 每写完一章就备份一次书稿。
     *
     * manuscript-backup 的文档写的就是「触发点是章节完成：那是书稿真正增长
     * 的时刻，也是最该有还原点的时刻」，可实际上它只在整个循环 succeeded
     * 时被调过一次 —— 对一本 500 章的书，等于跑完 500 章才有第一个还原点，
     * 中途换机器/误删就全没了。实测：对象存储里一本自己写的书都没有。
     *
     * 频繁触发不会刷屏：snapshotManuscript 按内容哈希去重，没变就不传
     * （它本来就是为这种触发频率设计的）。失败只吞掉，写书永远优先。
     */
    void backupManuscript(root, bookId).catch(() => undefined);
  };
  // 同次响应的变化已由程序保存，这里只维护供后续章召回的派生索引。
  // facts 从权威 story/state/current_state.json 增量同步，
  // 按三元组 diff：不变 NOOP / 改值与移除打 validUntil 戳 / 新增插入，只对新增与改值做冲突判定
  // （冗余跳过、判过时打戳、矛盾记账）；不物理删除。同一本书按提交顺序串行，连写两章不乱序覆盖。
  const narrativeSyncSerializer = createKeyedSerializer();
  const factSuppressionLedger = createFactSuppressionLedger();
  const syncNarrativeMemoryForBook = (bookId: string, chapterNumber?: number): Promise<void> =>
    narrativeSyncSerializer.run(bookId, async () => {
      try {
        const bookDir = state.bookDir(bookId);
        const memorySeed = await loadNarrativeMemorySeed(bookDir);
        const memoryDb = new MemoryDB(bookDir);
        try {
          await memoryDb.replaceSummaries(memorySeed.summaries);
          await memoryDb.replaceHooks(memorySeed.hooks);
          if (chapterNumber && chapterNumber > 0) {
            const incomingFacts = await loadCurrentStateFacts(bookDir, chapterNumber);
            const conflictLlmEnabled = (await readPlatformKv("memory.fact_conflict_llm_enabled").catch(() => null))?.trim() === "true";
            await syncFactsFromAuthority({
              bookId,
              chapterNumber,
              db: memoryDb,
              incoming: incomingFacts as Fact[],
              // 默认零额外模型调用（纯三元组 diff 失效打戳）；仅平台显式开启 memory.fact_conflict_llm_enabled=true 时启用语义冲突裁决。
              decisionPort: conflictLlmEnabled ? getMemoryRuntimePorts().decisionPort : null,
              actorUserId: await bookOwnerId(bookId).catch(() => null),
              ledger: factSuppressionLedger,
            });
          }
        } finally {
          memoryDb.close();
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[creation-loop] narrative memory sync skipped: ${message}`);
      }
    });
  // 会员/七步新体系:卷与循环 + 正文 LLM(消费 active_chapter 章纲,不经旧 pipeline)。
  const creationCycleAgent: CreationCyclePort = (() => {
    // 与 foundation 共用当前用户默认模型；更改配置后下一步即生效。
    const load = async (bookId: unknown, request: {signal: AbortSignal; requestId?: string; retryProviderRequest?: boolean; parentExecution?: ReviewEvidenceExecution}, preview?: ReturnType<typeof createCreationPreview>, onExecutionProgress?: ReturnType<typeof createCreationActivity>["report"]) => observeExecutionSpan('creation.prepare-runtime', { bookId: String(bookId ?? '') }, async () => {
      const resolved = await resolveCreationLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }));
      if (typeof bookId === "string" && bookId) {
        await ensureKnowledgeGraph(bookId).catch(error => console.warn(`[knowledge-graph] ${bookId}: ${error instanceof Error ? error.message : String(error)}`));
      }
      let reviewEvidencePort: ReviewEvidencePort | undefined;
      const ownerId = currentIdentity().userId;
      // Enable only after the same-draft quality gate; this does not alter the writer or its selected model.
      if (process.env.SKOOB_AGENT_CREATION_REVIEW_VERSION === "1" && ownerId && typeof bookId === "string" && request.parentExecution) {
        try {
          if (!resolved.client.service) throw new Error("SUBTASK_MODEL_BINDING_MISSING");
          reviewEvidencePort = createReviewEvidencePort({ ownerId, bookId, service: delegationService,
            selected: { service: resolved.client.service, model: nativeModelFromSelected(resolved.model), apiKey: resolved.apiKey },
            parentDefaults: resolved.client.defaults,
            assertActive: async execution => {
              request.signal.throwIfAborted();
              const owner = await readUser(ownerId);
              if (!owner || owner.status !== "active") throw new Error("SUBTASK_PARENT_UNAVAILABLE");
              await assertPromptWorkflowOwner({ ownerId, bookId, loopId: execution.workflowId });
              const snapshot = await creationLoopRuntime.service.status(execution.workflowId, { view: "interaction" });
              const step = snapshot.steps.find(step => step.id === execution.stepId);
              if (snapshot.status !== "running" || snapshot.currentStepId !== execution.stepId
                || step?.status !== "running" || step.attempt !== execution.attempt) throw new Error("SUBTASK_PARENT_UNAVAILABLE");
            },
          });
        } catch (error) {
          const missing = [error instanceof Error ? error.message : "SUBTASK_MODEL_UNAVAILABLE"];
          reviewEvidencePort = { collect: async () => ({ reviews: [
            { specialist: "character-timeline", status: "failed", missing },
            { specialist: "hooks-outline", status: "failed", missing },
          ] }) };
        }
      }
      return new CreationCycleAgent({client:resolved.client, model:resolved.model.id, projectRoot:root,
        signal:request.signal, requestId:request.requestId, retryProviderRequest:request.retryProviderRequest, onThinkingText:preview?.onThinkingText, onStageText:preview?.onStageText, readGenerationDraft:preview?.readDraft, onExecutionProgress,
        webResearch: createWebResearchPort()},
        { createRetriever: tianwangRetrieval.createRetriever,
          referenceTools: generalExpertTeams.capabilities({ ownerId: currentIdentity().userId! }, { capabilityRefs: (await readBookProductionReferences(String(bookId))).map(id => ({kind:"book-team" as const,id})) }).map(capability => capability.tool),
          ...(reviewEvidencePort ? { reviewEvidencePort } : {}) });
    });
    return {
      async generateCyclePlan(request) {
        // 物化落盘(源逻辑增强):卷与循环(第一章)推演前,把已确认的世界观/书名简介/
        // 大纲/角色物化到书内源文件(synopsis.md / outline/story_frame.md /
        // outline/volume_map.md / roles/主要角色|次要角色)。这里补 materialize,
        // 让核心文件区恢复完整显示。
        // 幂等:materialize 内部同 digest 跳过,不重复落盘。失败不阻塞卷推演。
        const bookId = String(request.input.bookId ?? "");
        const catalogMode = bookId ? await readBookChapterCatalogMode(bookId) : request.catalogMode;
        if (bookId && !request.worldview.restoredFromFiles && !request.outline.restoredFromFiles) {
          try {
            const cfg = await state.loadBookConfig(bookId).catch(() => null) as {
              creationLoop?: { loopId?: string }; genre?: string; targetChapters?: number; chapterWordCount?: number; language?: string; platform?: string;
            } | null;
            // 创作流程自己的一步：只写文件、不调模型（不再借 PipelineRunner）。
            await materializeCreationFoundation(state, {
              loopId: cfg?.creationLoop?.loopId ?? String(request.input.loopId ?? ""),
              bookId,
              platform: (request.input.platform as "qidian" | "tomato" | "feilu" | "other" | undefined) ?? (cfg?.platform as "qidian" | "tomato" | "feilu" | "other" | undefined) ?? "qidian",
              language: (request.input.language as "zh" | "en" | undefined) ?? (cfg?.language as "zh" | "en" | undefined) ?? "zh",
              inspiration: String(request.input.inspiration ?? ""),
              genreId: String(request.input.genreId ?? cfg?.genre ?? "其他"),
              targetChapters: Number(request.input.targetChapters ?? cfg?.targetChapters ?? 500),
              chapterWordCount: Number(request.input.chapterWordCount ?? cfg?.chapterWordCount ?? 2000),
              worldview: request.worldview as unknown as WorldviewFoundationOutput,
              titleSynopsis: request.titleSynopsis as unknown as TitleSynopsisFoundationOutput,
              outline: request.outline as unknown as OutlineFoundationOutput,
              characters: request.character as unknown as CharacterFoundationOutput,
            });
            console.log(`[creation-loop] cycle materialize persisted: ${bookId}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[creation-loop] cycle materialize skipped: ${message}`);
          }
        }
        const preview = createCreationPreview(bookId, `chapter_plan-${request.activeChapterNum}`, request.requestId, broadcast, {
          signal: request.signal, execution: request.execution,
        });
        // 编剧室：其他共创者对这个单元的提案并进修改意见，主笔生成时看得到。
        const roomProposals = writersRoomOf ? await writersRoomOf.proposalsFor(bookId, `chapter_plan-${request.activeChapterNum}`).catch(() => "") : "";
        const planRequest: typeof request = {
          ...request,
          catalogMode,
          ...(roomProposals ? { reviewFeedback: [request.reviewFeedback, roomProposals].filter(Boolean).join("\n\n") } : {}),
          onChapterPlan: async batch => {
            const chapters = batch.chapters.map(ch => ({ number: ch.chapter_num, title: ch.title, summary: ch.summary, hook: ch.ending_hook }));
            await seedCreationChapterPlan(bookId, chapters);
            broadcast("creation-loop:catalog", { bookId, chapters: chapters.map(ch => ({ ...ch, status: "planned", wordCount: 0 })) });
          },
        };
        try { return await (await load(bookId, planRequest, preview)).generateCyclePlan(planRequest); }
        finally { await preview.flush(); }
      },
      async writeChapter(request) {
        // 作者指令(聊天框注入的编排上下文):从 book.json 读,注入正文生成 prompt,
        // 让用户在编排体系里的临时要求(第一人称/风格/方向)真正影响正文。
        const bookId = String(request.input.bookId ?? "");
        let authorInstruction: string | undefined;
        if (bookId) {
          try {
            const cfg = await state.loadBookConfig(bookId) as { authorInstruction?: string };
            authorInstruction = cfg.authorInstruction?.trim() || undefined;
          } catch {
            // 无书配置:不注入。
          }
          // 编剧室：其他共创者对这一章的提案，与作者指令一起交给当值主笔的生成。
          const roomProposals = writersRoomOf ? await writersRoomOf.proposalsFor(bookId, `chapter_write-${request.input.chapterNumber}`).catch(() => "") : "";
          if (roomProposals) authorInstruction = [authorInstruction, roomProposals].filter(Boolean).join("\n\n");
        }
        const preview = createCreationPreview(bookId, `chapter_write-${request.input.chapterNumber}`, request.requestId, broadcast, { signal: request.signal, execution: request.parentExecution });
        const activity = createCreationActivity(bookId, `chapter_write-${request.input.chapterNumber}`, request.requestId, broadcast);
        const recordFailure = async (error: unknown): Promise<void> => {
          const workflowId = request.parentExecution?.workflowId;
          const paused = request.signal?.aborted && error === request.signal.reason && workflowId
            && await creationLoopRuntime.service.status(workflowId, { view: "interaction" }).then(snapshot => snapshot.status === "paused", () => false);
          if (!paused) activity.fail(error instanceof Error ? error.message : String(error));
          await activity.flush();
        };
        const agent = await load(bookId, request, preview, activity.report);
        // 治理链真实师广播:正文执行阶段(writer→length-normalizer→auditor→settler)
        // 经 onGovernanceStage 回调推送——前端按后端真实执行师显示(不再用步骤→师映射)。
        const onGovernanceStage = (stage: string): void => {
          broadcast("craft:active", { bookId, stage, chapterNumber: Number(request.input.chapterNumber ?? 0) });
        };
        const result = await agent.writeChapter({
          ...request,
          input: { ...request.input, onGovernanceStage, ...(authorInstruction ? { authorInstruction } : {}) },
        }).catch(async error => {
          await recordFailure(error);
          throw error;
        }).finally(() => preview.flush());
        // 七步编排正文落盘:新 executor 只写 artifact,正文须落 books/<bookId>/chapters/
        // (书页/书架/图谱增强都从书内章节目录读)。落盘失败进入恢复，不能标记本章完成。
        if (bookId && typeof result.content === "string" && result.content.trim()) {
          const chapterNumber = Number(request.input.chapterNumber);
          if (Number.isInteger(chapterNumber) && chapterNumber > 0) {
            await persistCycleChapter({
              bookId,
              chapterNumber,
              content: result.content,
              assertActive: request.assertActive,
            }).catch(async (error) => {
              await recordFailure(error);
              throw error;
            });
            // 结算师:正文落盘后同步叙事记忆索引(章摘要/伏笔/事实累积——跨章记忆)。
            // 结算师在 agent.writeChapter 内已写完权威 state；同步按书串行、不阻塞返回。
            void syncNarrativeMemoryForBook(bookId, chapterNumber);
            // 导演手册：拿这一章正文对照推演出来的行动线——写进去的记采纳，久未使用的记未采纳。
            void updateDirectorHandbook(bookId, (handbook) => scoreDirectorChapter(handbook, chapterNumber, result.content))
              .catch((error: unknown) => console.warn(`[director] ${bookId} 第${chapterNumber}章采纳判定失败：${error instanceof Error ? error.message : String(error)}`));
            // 境界天梯：识别本章角色突破，更新角色当前境界与突破记录（零 LLM）。
            void recordChapterBreakthroughs(bookId, chapterNumber, result.content)
              .then((hits) => { if (hits.length) console.log(`[realm] ${bookId} 第${chapterNumber}章突破：${hits.map((h) => `${h.name}→${h.tier}`).join("、")}`); })
              .catch((error: unknown) => console.warn(`[realm] ${bookId} 第${chapterNumber}章突破识别失败：${error instanceof Error ? error.message : String(error)}`));
          }
        }
        return {...result,reportProgress:activity.report,flushProgress:activity.flush};
      },
    };
  })();
  // pipeline 按 bookId 懒构建
  // 包装广播:creation-loop:* 事件同步落盘 book.json(刷新可恢复循环状态),
  // 并把步骤产出写回会话(渲染层:任何 LLM 输出都要在会话里可见)。
  const loopStatusBroadcast = createLoopStatusBroadcast(
    broadcast,
    persistCreationLoop,
    (bookId, stepId, output, receiptId) => {
      const rendered = renderCreationStepOutput(output, stepId);
      if (!rendered) return;
      // 落盘兜底:步骤产出确认时同步写 story 文件(与 writeConfirmedOutputsToStory
      // 互补——autoReview/任何路径确认的步骤都落盘,不依赖确认分支调用)。
      void persistStepOutputToStory(root, bookId, stepId, output).catch((error) => {
        console.warn(`[creation-loop] step output story persist skipped: ${error instanceof Error ? error.message : String(error)}`);
      });
      void (async () => {
        try {
          // 步骤产出消息写回该书的全部会话(book + book-create)——前端当前
          // 显示哪个会话都能看到步骤产出与确认按钮。历史:只写「book 会话」,
          // 但建书流程前端显示 book-create 会话(确认建书后保持上下文连续),
          // 后续步骤消息写到 book 会话 → 页面看不到确认按钮,流程卡死在
          // awaiting_review(「确认产出」按钮依赖消息卡的 pendingReviewStepId)。
          const sessions = await listBookSessions(root, bookId);
          if (sessions.length === 0) return;
          // 产出内容进 exec.result——确认卡内代码块渲染(与消息 content 同文本,
          // 消息 content 被 suppress 不再平铺,只有确认卡一处展示)。
          const exec = { ...creationStepOutputExec(stepId, rendered, stepOutputFilesFor(stepId, output)), id: receiptId };
          const appendOptions = (sessionKind: SessionKind) => manualToolAppendOptions(sessionKind, exec);
          await Promise.all(sessions.map(async (session) => {
            try {
              // 内存去重只覆盖当前进程；重启后复用已有会话回执，避免重播旧步骤。
              // 新的重写 attempt 有自己的 receiptId，照常显示新的产出。
              const saved = await generalAgentService.store.pool.query<{ present: boolean }>(
                `SELECT EXISTS (SELECT 1 FROM agent_session_event WHERE session_id=$1 AND type='message'
                  AND payload->'legacyDisplay'->'toolExecutions' @> $2::jsonb) AS present`,
                [session.sessionId, JSON.stringify([{ id: receiptId }])]);
              if (saved.rows[0]?.present) return;
              await appendSessionMessagesUnlessDeleted(root, session.sessionId, [
                manualToolAssistantMessage(
                  rendered,
                  exec,
                  cachedConfig.llm.provider,
                  cachedConfig.llm.model,
                ),
              ], "", appendOptions(session.sessionKind ?? "book"));
            } catch {
              // 单会话写失败不影响其他会话。
            }
          }));
        } catch (error) {
          console.warn(`[creation-loop] step output persist skipped: ${(error as Error).message}`);
        }
      })();
    },
    {
      root,
      readSyncDirectory: id => creationLoopRuntime.service.status(id, { view: "state" }),
      getCachedConfig: () => cachedConfig,
      appendSessionMessages: appendSessionMessagesUnlessDeleted,
    },
  );
  /**
   * 单步产出落盘(落盘兜底):把已确认步骤的产出写入书内 story 文件
   * (synopsis.md / volume_map.md / book_rules.md 等)——与 writeConfirmedOutputsToStory
   * 同构,但按单步 output 执行,任何确认路径(autoReview/resume)都能触发。
   */
  const persistStepOutputToStory = async (
    projectRoot: string,
    bookId: string,
    stepId: string,
    output: Readonly<Record<string, unknown>>,
  ): Promise<void> => {
    const storyDir = join(projectRoot, "books", bookId, "story");
    const outlineDir = join(storyDir, "outline");
    await mkdir(outlineDir, { recursive: true }).catch(() => undefined);
    const readString = (value: unknown, fallback = ""): string =>
      typeof value === "string" && value.trim() ? value : fallback;
    const base = stepId.split("-")[0] ?? stepId;
    const writes: Array<Promise<void>> = [];
    if (base === "worldview") {
      const storyFrame = readString(output.storyFrame);
      const bookRules = readString(output.bookRules);
      if (storyFrame) writes.push(writeFile(join(outlineDir, "story_frame.md"), storyFrame, "utf-8"));
      if (bookRules) writes.push(writeFile(join(storyDir, "book_rules.md"), bookRules.trimEnd() + "\n", "utf-8"));
    } else if (base === "title_synopsis") {
      const title = readString(output.title);
      const synopsis = readString(output.synopsis);
      if (title || synopsis) {
        writes.push(writeFile(
          join(storyDir, "synopsis.md"),
          title ? `# ${title}${synopsis ? "\n\n" + synopsis : "\n"}` : synopsis,
          "utf-8",
        ));
      }
    } else if (base === "outline") {
      const volumeMap = readString(output.volumeMap);
      const pendingHooks = readString(output.pendingHooks);
      // 伏笔池建书期由大纲播种，写章开始后归章结算按章演化（基础设定以书稿
      // 真相源为准）。落盘兜底重放已确认步骤产出时不得再覆盖——2026-10-27
      // 《打更人：许府庶女》曾因此被旧大纲产出的 5 行裸列表盖掉连载中的伏笔池
      // 表，冻结的章结算计划从此每次重试都 Chapter commit conflict。
      const writtenChapters = await state.loadChapterIndex(bookId).catch(() => []);
      if (pendingHooks && writtenChapters.length > 0) {
        console.warn(`[creation-loop] outline bootstrap skipped pending_hooks.md: book ${bookId} already has ${writtenChapters.length} written chapters`);
      }
      if (pendingHooks && writtenChapters.length === 0) writes.push(writeFile(join(storyDir, "pending_hooks.md"), pendingHooks, "utf-8"));
      if (volumeMap) {
        writes.push(writeFile(join(outlineDir, "volume_map.md"), volumeMap, "utf-8"));
        const {volumeMap: _prose, roles: _roles, ...outlineIndex} = output;
        writes.push(writeFile(join(outlineDir,"outline_index.json"),JSON.stringify(outlineIndex,null,2),"utf-8"));
        // 卷图大纲即时入模板(正向大纲,非逆向):每卷挂 Volume 节点——写书随写随完善模板。
        void (async () => {
          try {
            const cfg = await state.loadBookConfig(bookId).catch(() => null) as { tianyanGraphId?: string } | null;
            if (!cfg?.tianyanGraphId) return;
            const volumes = (Array.isArray(output.bigCycles) ? output.bigCycles : []).map((value, i) => {
              const cycle = value as {title?:string;goal?:string};
              return {volumeNum:i+1,title:cycle.title ?? `卷${i+1}`,summary:cycle.goal ?? ""};
            });
            const engine = await getTianyanEngine();
            await engine.graphBuilder.upsertVolumeNodes(cfg.tianyanGraphId, volumes);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[creation-loop] volume nodes skipped: ${message}`);
          }
        })();
      }
      if (pendingHooks) writes.push(writeFile(join(storyDir, "pending_hooks.md"), pendingHooks, "utf-8"));
    } else if (base === "character" && Array.isArray(output.roles)) {
      await mkdir(join(storyDir, "roles", "主要角色"), { recursive: true }).catch(() => undefined);
      await mkdir(join(storyDir, "roles", "次要角色"), { recursive: true }).catch(() => undefined);
      for (const role of output.roles) {
        if (!role || typeof role !== "object") continue;
        const record = role as Readonly<Record<string, unknown>>;
        const name = typeof record.name === "string" ? record.name.trim() : "";
        const content = typeof record.content === "string" ? record.content : "";
        const tier = typeof record.tier === "string" ? record.tier : "";
        if (!name || !content) continue;
        const dir = tier === "minor" ? "次要角色" : "主要角色";
        writes.push(writeFile(join(storyDir, "roles", dir, `${name}.md`), content, "utf-8"));
      }
    }
    await Promise.all(writes);
  };

  /** 英文流派文件的中文别名(默认中文展示——英文 frontmatter 流派补中文 zh_name)。 */
  const GENRE_ZH_ALIASES: Readonly<Record<string, string>> = {
    "tower-climber": "登塔流",
    cozy: "治愈日常",
    cultivation: "英文修行",
    "dungeon-core": "地城核心流",
    isekai: "异世界穿越",
    litrpg: "游戏化升级流",
    progression: "成长进化流",
    romantasy: "浪漫奇幻",
    "sci-fi": "科幻",
    "system-apocalypse": "系统末世",
  };

  // 流派库入图谱:启动时导入 genres/*.md(内置 + 项目自定义)→ Genre 节点
  // (内容 + file_path——智能问答知识库;文件是真相源,图谱仅索引)。
  void (async () => {
    try {
      // 启动期无请求身份：getTianyanEngine 解析 gaotk key 需要「当前用户」，
      // 不包身份会在第一步就抛 API key not found，整块（流派导入/题材标签
      // 回填/图谱补挂）全部跳过（线上卡面永远 research-only 的最终根因）。
      // 统一以平台属主身份执行（天魔后台同款机制）。
      await runAsUser(await platformOwnerId(), async () => {
      // 内置流派目录：开发环境在 <root>/packages/core/genres；生产统一镜像里
      // root=/data（数据卷），内置产物在 /app/packages/core/genres——按「目录里
      // 真有流派 md」挑第一个命中的，挑不到才放弃。这里选不出来会导致
      // names.length===0，整块流派导入+题材标签回填静默跳过（线上复现过：
      // 卡面永远 research-only）。
      const builtinGenresDirCandidates = [
        join(root, "packages", "core", "genres"),
        "/app/packages/core/genres",
      ];
      let builtinGenresDir = builtinGenresDirCandidates[0]!;
      for (const candidate of builtinGenresDirCandidates) {
        const hasGenreFiles = await readdir(candidate)
          .then(entries => entries.some(name => name.endsWith(".md")))
          .catch(() => false);
        if (hasGenreFiles) { builtinGenresDir = candidate; break; }
      }
      const projectGenresDir = join(root, "genres");
      const names = await readdir(builtinGenresDir).catch(() => []);
      // builtinGenresDir 是平台源码文件（packages/core/genres）：必须真磁盘读。
      // core 的 readFile 门面按路径段路由，`genres/<slug>` 是工作区段——配了
      // 对象存储（本地 MinIO/线上）会被劫持去 MinIO 找平台源码，找不到就合成
      // 假 ENOENT，内置流派镜像与户口回填全部静默空转（2026-10-29 实锤修复）。
      // projectGenresDir 是用户产物树，继续走门面（读写同一个对象键，行为正确）。
      const importDir = async (genresDir: string, readRaw = false): Promise<void> => {
        const entries = await readdir(genresDir).catch(() => []);
        for (const name of entries.filter((n) => n.endsWith(".md"))) {
          const content = await (readRaw ? readFileRaw : readFile)(join(genresDir, name), "utf-8").catch(() => "");
          if (!content.trim()) continue;
          const genreName = name.replace(/\.md$/, "");
          // frontmatter 的中文流派名(zh_name)——书的中文 genre 关联流派用;
          // 英文 frontmatter 的流派用中文别名兜底(默认中文展示)。
          const frontName = content.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? "";
          const zhName = /[\u4e00-\u9fff]/u.test(frontName) ? frontName : (GENRE_ZH_ALIASES[genreName] ?? frontName);
          await mirrorGenreToGraph(genreName, zhName, content.trim(), join(genresDir, name));
        }
      };
      if (names.length > 0) {
        const engine = await getTianyanEngine();
        await importDir(builtinGenresDir, true);
        await importDir(projectGenresDir);
        // 流派户口副标题回填（2026-10-29 用户裁决）：md「原始流派参数」块的 summary
        // 是每个流派真实能力描述的事实源，genre_catalog.description 只补空值、不覆盖
        // 人工运营文案（如悬赏征集句），补过即幂等；/genres 走常驻缓存，补了要失效。
        const filled = await backfillGenreCatalogDescriptions(builtinGenresDir);
        if (filled > 0) {
          invalidateCatalogResponseCache();
          console.log(`[tianyan] genre catalog descriptions backfilled: ${filled}`);
        }
        console.log(`[tianyan] genre library imported to graph: ${names.length} builtin files (+ project genres)`);
        // 统一设定入库(方案 A+B):内置分类模板 + 14 大域种族 + 流派分节设定
        // + 已拆书资产 → Setting/AgentTemplate 节点。MERGE 幂等;拆书/新增流派
        // 后再次运行(或下次建书)原地补全——新增接入点统一锚定此处。
        await registerSettingsLibrary(engine.graphBuilder, root, builtinGenresDir);
        console.log("[tianyan] settings library registered (templates/races/genre sections/deconstructed assets)");
        // 官方内容平台库(模板沉淀):official-content 流派模板 → 官网流派 +
        // 内置设定/分类模板升级 source=platform(守卫用户数据)。线上开
        // SKOOB_SEED_PLATFORM_LIBRARY=1,本地开发关(内置保持本地直用)。
        if (process.env.SKOOB_SEED_PLATFORM_LIBRARY === "1") {
          try {
            const seeded = await registerPlatformLibrary({
              graphBuilder: engine.graphBuilder,
              ...(process.env.SKOOB_CONTENT_DIR ? { contentRoot: process.env.SKOOB_CONTENT_DIR } : {}),
            });
            console.log(
              `[tianyan] platform library seeded: ${seeded.genres} genre templates, ${seeded.settings} settings, ${seeded.templates} templates upgraded to platform`,
            );
          } catch (error) {
            console.warn(`[tianyan] platform library seed failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        // 图谱关联补全(Ontology v2):把三个孤立星群串起来——
        // SourceBook→Genre/Setting, AgentTemplate→Setting, Skill→SourceBook, Graph→Genre。
        try {
          const links = await linkKnowledgeGraph(engine.graphBuilder);
          console.log(
            `[tianyan] knowledge graph linked: ${links.bookGenres} book-genre, ${links.bookSettings} book-setting, ${links.templateCategories} template-category, ${links.skillBooks} skill-book, ${links.graphGenres} graph-genre`,
          );
        } catch (linkError) {
          console.warn(`[tianyan] knowledge graph link skipped: ${linkError instanceof Error ? linkError.message : String(linkError)}`);
        }
        // 历史 chunk 自愈:早期入库的 chunk 缺 BELONGS_TO 边(建边逻辑后补),
        // 启动时幂等回填——RAG 命中的节点聚合(全库图谱搜索)依赖这些边。
        try {
          if (tianwangRetrieval.chunkStore) {
            const linked = await tianwangRetrieval.chunkStore.backfillChapterLinks();
            if (linked > 0) console.log(`[tianwang] chunk chapter links backfilled: ${linked}`);
          }
        } catch (error) {
          console.warn(`[tianwang] chunk link backfill failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // 存量书题材标签回填（幂等）：转 ready 时会落库（persistDeconstructionGenreTags），
        // 但那之前拆完的书 asset.tags 里只有版权枚举——/create 卡片因此露英文。
        // 题材还在图谱里，按 slug 批量拉一次刷进标签，部署一次老卡即修。
        try {
          const bookTagRows = await query<{ slug: string; tags: string[] | null }>(
            "SELECT slug,tags FROM asset WHERE type='book'", []);
          const genreRows = await engine.neo4j.executeRead<{
            slug: string; genre?: unknown; genreLabel?: unknown; subGenre?: unknown;
          }>(
            `MATCH (g:Graph) WHERE g.graph_id IN $slugs
             RETURN g.graph_id AS slug, g.genre AS genre, g.genre_label AS genreLabel, g.sub_genre AS subGenre`,
            { slugs: bookTagRows.map(row => row.slug) },
          );
          const tagsBySlug = new Map(bookTagRows.map(row => [row.slug, row.tags ?? []]));
          let patched = 0;
          for (const row of genreRows) {
            const existing = tagsBySlug.get(String(row.slug));
            if (!existing) continue;
            const genreTags = genreDisplayTags(row.genre, row.genreLabel, row.subGenre);
            const kept = existing.filter(tag => !ASSET_LICENSE_TAG_VALUES.has(tag) && !genreTags.includes(tag));
            const next = [...kept, ...genreTags];
            if (next.length === existing.length && next.every((tag, i) => tag === existing[i])) continue;
            await query("UPDATE asset SET tags=$1 WHERE type='book' AND slug=$2", [next, String(row.slug)]);
            patched += 1;
          }
          if (patched > 0) console.log(`[tianwang] genre tags backfilled: ${patched} books`);
        } catch (error) {
          console.warn(`[tianwang] genre tag backfill skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
        // 存量书补挂:已建书的图节点关联流派设定/剧情方向/母本模板
        // (USES_SETTING/USES_TEMPLATE——知识库「通过书查设定」对存量书同样成立)。
        // 幂等 MERGE;新书在意图卡确认/世界观确认/工厂建书时自动关联。
        try {
          const bookIds = await state.listBooks();
          let linked = 0;
          for (const bookId of bookIds) {
            const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as {
              tianyanGraphId?: string;
              genre?: string;
              storyDirection?: string;
              templateIds?: string[];
            } | null;
            if (!cfg?.tianyanGraphId) continue;
            if (cfg.genre) {
              await engine.graphBuilder.linkGenre(cfg.tianyanGraphId, cfg.genre);
              await engine.graphBuilder.linkBookGenreSettings(cfg.tianyanGraphId, cfg.genre);
              linked += 1;
            }
            if (cfg.storyDirection) {
              await engine.graphBuilder.markBookSetting(cfg.tianyanGraphId, `story-direction:${cfg.storyDirection}`);
            }
            for (const skillId of (cfg.templateIds ?? []).filter((t) => t.startsWith("novel-source-"))) {
              await engine.graphBuilder.markBookTemplate(cfg.tianyanGraphId, skillId);
            }
          }
          if (linked > 0) console.log(`[tianyan] ${linked} books linked to settings (USES_SETTING)`);
        } catch (linkError) {
          console.warn(`[tianyan] book settings link skipped: ${(linkError as Error).message}`);
        }
      }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] genre import skipped: ${message}`);
    }
  })();

  // 技能统一入图谱(Skill 节点——平台化技能库):启动时把内置/项目/拆书技能
  // 全部 MERGE 到图谱,图谱成为全部技能的单一存储;图谱不可用时跳过。
  void (async () => {
    try {
      const registry = createSkillRegistry();
      for (const skill of registry.listSkills()) {
        await mirrorSkillToGraph(skill);
      }
      console.log(`[skills] ${registry.listSkills().length} skills mirrored to graph`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[skills] graph mirror skipped: ${message}`);
    }
  })();


  async function validateCreationModelSelection(service?: string, model?: string): Promise<void> {
    if (service === undefined && model === undefined) return;
    if (!service?.trim() || !model?.trim()) throw new GeneralAgentError("MODEL_SELECTION_MISSING", "请选择完整的模型服务和模型。");
    const { userId } = currentIdentity();
    if (!userId) throw new GeneralAgentError("LOGIN_REQUIRED", "请先登录。");
    // Validate the selected service against the current database; do not change defaults.
    await resolveAgentLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }), service, model, true);
  }

  /** 书内正文底料(世界观+大纲+卷纲)——供 NER/仿真 seedText 读源文件(索引不嵌正文)。 */
  const buildBookSeedText = async (bookId: string, cap = 4000): Promise<string> => {
    try {
      const storyDir = join(state.bookDir(bookId), "story");
      const read = (p: string) => readFile(join(storyDir, p), "utf-8").catch(() => "");
      const parts = [
        await read("outline/story_frame.md"),
        await read("outline/volume_map.md"),
        await read("outline/cycle_plan.md"),
      ].filter((s) => s.trim());
      // 境界天梯与角色当前境界：仿真里角色知道谁强谁弱、差几级（越级要有代价）。
      const realm = await simulationRealmText(bookId).catch(() => "");
      // 导演手册（这本书历次推演的经验：被采纳的方向、死路）放在末尾，预留位置不被前面挤掉。
      const handbook = renderDirectorHandbook(await readDirectorHandbook(bookId).catch(() => null) ?? { version: 1, updatedAt: "", deadEnds: [], adopted: [], ignored: [], pending: [], scoredChapters: [] });
      const tail = [realm, handbook].filter(Boolean).join("\n\n");
      const room = Math.max(0, cap - (tail ? tail.length + 2 : 0));
      return [parts.join("\n\n").slice(0, room).trim(), tail].filter(Boolean).join("\n\n");
    } catch {
      return "";
    }
  };


  /**
   * 章节目录入索引（每批小循环展开后调用）：新章号追加为 planned；
   * 已在索引里但**还没写正文**（planned）的条目刷新标题/摘要/钩子——作者改了这一批目录要能看到；
   * 已写正文的章节一律不动。
   */
  const seedCreationChapterPlan = async (bookId: string, chapters: ReadonlyArray<{ number: number; title: string; summary: string; hook: string }>) => {
    const index = await state.loadChapterIndex(bookId);
    const byNumber = new Map(chapters.map(chapter => [chapter.number, chapter]));
    const now = new Date().toISOString();
    let refreshed = 0;
    const kept = index.map(entry => {
      const plan = byNumber.get(entry.number);
      if (!plan || entry.status !== "planned") return entry;
      const next = { ...entry, title: plan.title || entry.title, ...(plan.summary ? { summary: plan.summary } : {}), ...(plan.hook ? { hook: plan.hook } : {}) };
      if (next.title === entry.title && next.summary === entry.summary && next.hook === entry.hook) return entry;
      refreshed += 1;
      return { ...next, updatedAt: now };
    });
    const existing = new Set(index.map(entry => entry.number));
    const additions = chapters.filter(chapter => !existing.has(chapter.number));
    if (additions.length === 0 && refreshed === 0) return;
    await state.saveChapterIndex(bookId, [...kept, ...additions.map(chapter => ({
      number: chapter.number, title: chapter.title, status: "planned" as const, wordCount: 0,
      createdAt: now, updatedAt: now, auditIssues: [], lengthWarnings: [],
      ...(chapter.summary ? { summary: chapter.summary } : {}), ...(chapter.hook ? { hook: chapter.hook } : {}),
    }))].sort((a, b) => a.number - b.number));
    console.log(`[creation-loop] chapter plan seeded: ${bookId} +${additions.length} planned, ${refreshed} refreshed`);
  };

  // 单章 RAG 入库:底座唯一入库函数 ingestChunks(切块+向量化+建边)。由真相源变更同步调用（book-content-sync）。
  const ingestChapterRag = async (bookId: string, chapter: { number: number; title: string; content: string }) => {
    const chunkStore = tianwangRetrieval.chunkStore;
    if (!chunkStore) return;
    const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string; creationLoop?: Partial<PersistedCreationLoop> } | null;
    const graphId = cfg?.tianyanGraphId ?? bookId;
    const engine = cfg?.tianyanGraphId && cfg.creationLoop?.strategy !== "fast"
      ? await getTianyanEngine(bookId).catch(() => null) : null;
    await ingestChunks(
      {
        chunkStore,
        replaceChapter: true,
        embedder: tianwangRetrieval.embedder,
        ...(engine ? { extractEntities: (text: string) => engine.graphBuilder.extractChunkEntities(graphId, text) } : {}),
      },
      { bookId, graphId, chapterNumber: chapter.number, title: chapter.title, text: chapter.content },
    );
  };

  /*
   * 派生索引同步：书稿真相源一变（生成、修订、编辑、改名），图谱章节引用、角色档案与 RAG 正文块
   * 都从真相源刷新（见 book-content-sync）。只在书库启用时挂——没有真相源的环境（单测）不同步。
   */
  let bookContentSync: BookContentSync | null = null;
  if (isCatalogEnabled()) {
    bookContentSync = startBookContentSync({
      journal: new BookContentProjectionStore(requirePool()),
      reconcileMs: process.env.VITEST ? 0 : undefined,
      replacesChapterChunks: true,
      runAsBookOwner: async (bookId, run) => {
        const owner = await bookOwnerId(bookId);
        if (!owner) throw new Error("BOOK_SYNC_OWNER_UNAVAILABLE");
        return runAsUser(owner, run);
      },
      graphIdOf: async (bookId) => ((await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null)?.tianyanGraphId ?? null,
      chapterTitleOf: async (bookId, chapterNumber) => (await state.loadChapterIndex(bookId).catch(() => [])).find((ch) => ch.number === chapterNumber)?.title ?? null,
      setChapter: async (graphId, chapter) => (await getTianyanEngine()).graphBuilder.setChapter(graphId, chapter),
      clearChapterSource: async (graphId, chapterNumber) => (await getTianyanEngine()).graphBuilder.clearChapterSource(graphId, chapterNumber),
      writeRoleProfile: async (graphId, role) => (await getTianyanEngine()).graphBuilder.writeRoleProfileToGraph(graphId, role),
      deleteChapterChunks: async (bookId, chapterNumber) => { await tianwangRetrieval.chunkStore?.deleteChapterChunks(bookId, chapterNumber); },
      ingestChapter: tianwangRetrieval.chunkStore ? ingestChapterRag : undefined,
      repairChapterChunks: async (bookId, chapter) => {
        await tianwangRetrieval.chunkStore?.repairChapterChunks(bookId, chapter.number, chapter.title, chapter.graphId ?? bookId);
      },
      chunksUpToDate: async (bookId, chapterNumber, _rawText, bodySha) => {
        const store = tianwangRetrieval.chunkStore;
        if (!store) return true; // 没有 RAG 就没什么可重建
        // Legacy placeholder hashes rebuild once; retained old paragraphs do not prove full coverage.
        return chapterChunksMatchBody(await store.chapterChunks(bookId, chapterNumber), bodySha);
      },
    });
    // Durable reconciliation runs on startup and periodically; notifications only accelerate it.

  }

  /*
   * 关系词库：融合词林/知网/亲属称谓/网文词表生成的原词 → 类别表，灌进独立的向量索引，
   * 拆书时词库精确查不到的新说法按近邻定类。版本没变不重灌。
   */
  // 关系重建只需要图库，不依赖模型配置（天衍引擎要模型网关，没配模型时拿不到）。
  let relationGraph: Neo4jService | undefined;
  const relationGraphPort = async (): Promise<Neo4jService> =>
    relationGraph ??= new Neo4jService(resolveNeo4jConfig(await loadCurrentProjectConfig({ requireApiKey: false })));
  // 母本查询全进程只装配这一次：聊天工具、写书流水线、建书、云 API 共用。
  configureNovelSources({
    searchRag: (collectionKey, query, limit) => tianwangRetrieval.searchCollection(collectionKey, query, limit),
    getGraph: relationGraphPort,
  });
  registerProductionVoiceTemplateRoutes(app);
  registerCreativeStyleRoutes(app);
  // 写书流水线（卷与循环 / 细纲 / 正文）取母本素材也走同一个查询端。
  const bookSourceReference = createCloudSourceReferencePort({
    resolveOwner: async (request) => {
      // 母本是发起人选定、按发起人授权读的；共创者（共同拥有）触发写作时同样按发起人的授权取。
      if (!await canWriteBook(request.bookId, currentIdentity().userId)) return null;
      return (await bookOwnerId(request.bookId)) ?? null;
    },
    readReference: (owner, ref, request) => cloudTemplates.sourceReference(owner, ref, request),
    renderLocal: renderSourceReference,
  });
  setSourceReferencePort(async request => {
    const templateIds = await resolveBookTemplateIds(request.bookId, request.templateIds);
    const text = await bookSourceReference({ ...request, templateIds });
    if (templateIds.some(id => id.startsWith("novel-source-") || id.startsWith("cloud:")) && !text.trim()) {
      throw new Error("作品已绑定母本，但当前阶段素材为空，请重试本步骤。");
    }
    const refs = await readBookProductionReferences(request.bookId);
    const index = await productionReferenceContext(currentIdentity().userId!, refs, generalExpertTeams);
    return [text, index].filter(Boolean).join("\n\n");
  });
  const regovernRelations = async (graphId: string): Promise<Awaited<ReturnType<typeof governBookRelations>>> => {
    const graph = await relationGraphPort();
    const [meta] = await graph.executeRead<{ revision: string | null }>(
      `MATCH (g:Graph {graph_id:$graphId})
       RETURN coalesce(g.relation_observations_revision, g.relations_source_revision, g.writing_source_revision) AS revision`, { graphId });
    // 治理之前拆的书没有版本号：从现有边反推（老边没有 source_revision，按旧数据全部带上）。
    return governBookRelations({
      graph, graphId, sourceRevision: meta?.revision ?? "legacy", relations: [],
      lexiconSearch: (query, limit) => tianwangRetrieval.searchRelationLexicon(query, limit),
    });
  };
  if (isCatalogEnabled() && !process.env.VITEST && runsPlatformWork()) {
    // v2：v4 按端点类型纠正了有向类别的方向，已拆完的书再重建一次。
    const relationMarker = "deconstruction.relation_categories_v2";
    setTimeout(() => {
      void (async () => {
        const lexicon = relationLexicon();
        // 向量只管「词库精确查不到」的新说法，不必全量：动作动词兜底表（两万多）和长亲属称谓
        // 几乎总是精确命中，灌进去只会给线上图库（1.5GB 上限）添内存压力。
        const vectorTerms = relationLexiconEntries()
          .filter(({ word, source }) => !source.startsWith("hownet-action") && !(source === "kinship" && [...word].length > 2))
          .map(({ word, category, source }) => ({ word, category, source }));
        const written = await tianwangRetrieval.syncRelationLexicon(vectorTerms, lexicon.version);
        if (written) console.log(`[relation-lexicon] ${written} 个词条已灌入向量索引（${lexicon.version}）`);
        /*
         * 一次性：已拆完的书按固定类别从原始观察重建关系边（不调模型）。
         * 逐本串行；最近半小时还在写关系的书跳过（可能正在跑设定师，它会自己按新逻辑重建）。
         */
        if (await readPlatformKv(relationMarker).catch(() => "pending")) return;
        const graphs = await (await relationGraphPort()).executeRead<{ graphId: string }>(
          // 只处理拆书图（设定师盖过 extracted_at 或治理过的），不碰写书侧的书图。
          `MATCH (g:Graph) WHERE (g.extracted_at IS NOT NULL OR g.relations_governance_version IS NOT NULL)
             AND coalesce(g.relations_governance_version, '') <> $version
             AND coalesce(g.relations_updated_at, datetime('1970-01-01T00:00:00Z')) < datetime() - duration('PT30M')
           RETURN g.graph_id AS graphId`, { version: RELATION_GOVERNANCE_VERSION });
        let failures = 0;
        for (const [index, { graphId }] of graphs.entries()) {
          // 书与书之间歇一歇：线上图库只有 1.5GB，连着重建几本大书曾把它压到无响应（2026-09-24）。
          if (index > 0) await new Promise((resolve) => setTimeout(resolve, 20_000));
          try {
            const result = await regovernRelations(graphId);
            console.log(`[relation-lexicon] ${graphId} 关系边已按固定类别重建：${JSON.stringify(result)}`);
          } catch (error) {
            failures += 1;
            console.warn(`[relation-lexicon] ${graphId} 重建失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (failures === 0) await writePlatformKv(relationMarker, new Date().toISOString());
      })().catch((error) => console.warn(`[relation-lexicon] 启动同步失败：${error instanceof Error ? error.message : String(error)}`));
    }, 45_000).unref?.();
  }

  /** 管理员：按固定类别重建一本书的关系边（从已保存的原始观察，不调模型）。 */
  app.post("/api/v1/admin/relations/regovern", async (c) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    const body = await c.req.json().catch(() => ({})) as { graphId?: unknown };
    if (typeof body.graphId !== "string" || !body.graphId.trim()) return c.json({ error: "GRAPH_ID_REQUIRED", message: "缺少 graphId" }, 400);
    return c.json({ graphId: body.graphId, ...(await regovernRelations(body.graphId.trim())) });
  });

  /*
   * 小说 Skill 迁移：v2（内嵌 summary 快照 + 磁盘路径）→ v3（只存链接），
   * 索引目录登记到书的记录上。幂等，每次启动核一遍；已迁移的只读几 KB 就跳过。
   */
  const runNovelSourceMigration = async () => {
    const result = await migrateNovelSkillsToLocators(root);
    console.log(`[novel-source] 迁移：${result.skills} 个 Skill，改写 ${result.rewritten}，登记目录 ${result.located}`
      + (result.failures.length ? `，失败 ${result.failures.length}：${result.failures.join("；")}` : ""));
    return result;
  };
  if (isCatalogEnabled() && !process.env.VITEST && runsPlatformWork()) {
    setTimeout(() => {
      void runNovelSourceMigration().catch((error: unknown) =>
        console.warn(`[novel-source] 迁移失败：${error instanceof Error ? error.message : String(error)}`));
    }, 5_000).unref?.();
  }
  app.post("/api/v1/admin/novel-sources/migrate", async (c) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    return c.json(await runNovelSourceMigration());
  });

  /*
   * 一次性补写：上线前用母本建的书没有母本写法指南（style_guide.md），逐本补上。
   * 只读 PG + 从已索引 Graph 节点出发的图谱查询；作者自己写的指南不覆盖。
   */
  // 测试进程里不跑：单测建的 app 连的是本机真库，会替真实数据打上完成标记。
  if (isCatalogEnabled() && !process.env.VITEST && runsPlatformWork()) {
    const styleMarker = "writing.source_style_guide_v1";
    setTimeout(() => {
      void (async () => {
        if (await readPlatformKv(styleMarker).catch(() => "pending")) return;
        const rows = await query<{ book_asset_id: string }>("SELECT DISTINCT book_asset_id::text FROM book_source_template", []);
        const slugs = rows.length
          ? await query<{ slug: string }>("SELECT slug FROM asset WHERE id = ANY($1::bigint[]) AND type = 'book'", [rows.map((r) => r.book_asset_id)])
          : [];
        let failures = 0;
        for (const { slug } of slugs) {
          try {
            const templates = (await readBookSourceTemplates(slug)).map((t) => t.templateSlug);
            const graph = await getTianyanEngine(slug).then((engine) => engine.neo4j).catch(() => null);
            const wrote = await ensureSourceStyleGuide(slug, templates, { projectRoot: root, graph });
            console.log(`[source-style] ${slug}: ${wrote.status}${wrote.reason ? ` (${wrote.reason})` : ""}`);
          } catch (error) {
            failures += 1;
            console.warn(`[source-style] ${slug}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (failures === 0) await writePlatformKv(styleMarker, new Date().toISOString());
      })().catch((error) => console.warn(`[source-style] backfill failed: ${error instanceof Error ? error.message : String(error)}`));
    }, 90_000).unref?.();
  }

  /*
   * 管理员：把书的章节与角色卡从真相源重同步到图谱引用与 RAG 正文块。
   * 改造前写入的书，图谱里还是旧全文、RAG 是旧块——上线后跑一次。
   * 指定 bookId 同步等结果返回；不指定则后台逐本跑全部书，立即返回数量。
   */
  app.get("/api/v1/admin/book-sync/status", async (c) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    if (!bookContentSync) return c.json({ error: "SYNC_DISABLED" }, 409);
    const bookId = c.req.query("bookId")?.trim();
    if (!bookId) return c.json({ error: "BOOK_ID_REQUIRED" }, 400);
    return c.json({ bookId, projections: await bookContentSync.status(bookId) });
  });
  app.post("/api/v1/admin/book-sync/resync", async (c) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    if (!bookContentSync) return c.json({ error: "SYNC_DISABLED", message: "未接真相源（书库未启用）" }, 409);
    const body = await c.req.json().catch(() => ({})) as { bookId?: unknown };
    if (typeof body.bookId === "string" && body.bookId.trim()) {
      return c.json({ bookId: body.bookId, ...(await bookContentSync.resyncBook(body.bookId.trim())) });
    }
    const ids = (await query<{ id: string }>("SELECT slug AS id FROM book ORDER BY updated_at DESC", [])).map((row) => row.id);
    const sync = bookContentSync;
    void (async () => {
      for (const id of ids) {
        const result = await sync.resyncBook(id).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
        console.log(`[book-sync] resync ${id}: ${JSON.stringify(result)}`);
      }
      console.log(`[book-sync] resync all done: ${ids.length} books`);
    })();
    return c.json({ queued: ids.length });
  });

  const storyWritesFor = (bookId?: string) => ({
    loadBookConfig: (bid: string) => state.loadBookConfig(bid),
    getTianyanEngine: () => getTianyanEngine(bookId), upsertAgents, seedChapterPlan: seedCreationChapterPlan,
  });
  app.get("/api/v1/books/:id/creation-loop/catalog-mode", async c => {
    const bookId = c.req.param("id");
    if (!await canSpectateBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可访问");
    return c.json({ mode: await readBookChapterCatalogMode(bookId) });
  });
  app.put("/api/v1/books/:id/creation-loop/catalog-mode", async c => {
    const bookId = c.req.param("id");
    if (!await canWriteBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
    const body = await c.req.json<{ mode?: unknown }>().catch(() => null);
    const mode = body?.mode;
    if (mode !== "cycle" && mode !== "full") throw new ApiError(400, "INVALID_CATALOG_MODE", "请选择目录生成方式");
    if (!await writeBookChapterCatalogMode(bookId, mode)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
    return c.json({ mode });
  });
  app.get("/api/v1/books/:id/creation-loop/thinking", async c => {
    const bookId = c.req.param("id");
    if (!await canSpectateBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可访问");
    return c.json({ thinking: await readBookCreationThinking(bookId) ?? null });
  });
  app.put("/api/v1/books/:id/creation-loop/thinking", async c => {
    const bookId = c.req.param("id");
    if (!await canWriteBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
    const body = await c.req.json<{ thinking?: unknown }>().catch(() => null);
    const thinking = body?.thinking;
    if (typeof thinking !== "boolean") throw new ApiError(400, "INVALID_THINKING_SETTING", "请选择开启或关闭模型思考");
    if (!await writeBookCreationThinking(bookId, thinking)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
    return c.json({ thinking });
  });
  const creationLoopRuntime = createCreationLoopRuntime({
    projectRoot: root,
    foundation: creationFoundation,
    runStep: async ({ type, execution, handler, generation, readPlan }) => {
      const bookId = String(execution.input.bookId ?? "");
      const ownerId = (bookId ? await bookOwnerId(bookId).catch(() => null) : null) ?? currentIdentity().userId ?? undefined;
      const roleKey = NOVEL_STEP_TO_EXPERT_ROLE[type] ?? "planner";
      const expertBot = ownerId && workTeams
        ? await workTeams.ensureExpertBotContext(ownerId, "novel", roleKey, {
            ...(bookId ? { contextRef: { kind: "book", bookId } } : {}),
            query: `${type} ${execution.reviewFeedback ?? ""}`.trim(),
            taskId: `${execution.context.workflowId}:${execution.context.stepId}`,
            // chapter_write already loads the authoritative chapter Skill + book style directly.
            ...(type === "chapter_write" ? { includeMethodGuides: false } : {}),
          }).catch(() => null)
        : null;
      const botMemory = ownerId && expertBot && generalAgentService?.soul
        ? createSoulBotMemoryTools(
            generalAgentService.soul,
            { id: `${execution.context.workflowId}:${execution.context.stepId}`, ownerId, sessionId: execution.context.workflowId } as never,
            { namespace: "agent", uid: expertBot.uid },
            async () => { execution.context.signal.throwIfAborted(); await execution.context.assertActive?.(); },
            bookId ? { kind: "book", bookId } : undefined,
          )
        : null;
      const enrichedExpertBot = expertBot && botMemory
        ? { ...expertBot, prompt: [expertBot.prompt, botMemory.instruction].filter(Boolean).join("\n\n") }
        : expertBot;
      const resolved = type === "chapter_write" ? null : await resolveCreationLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }));
      const stepResult = !resolved
        ? await handler({...execution,expertBotPrompt:enrichedExpertBot?.prompt,
            input:{...execution.input,creationGenerationRevision:generation===`${execution.context.workflowId}:initial`?undefined:generation}})
        : await runCreationStepSession({ execution, handler, generation, readPlan,
            ...(enrichedExpertBot ? { expertBot: enrichedExpertBot } : {}),
            ...(botMemory ? { extraTools: botMemory.capabilities.map(item => item.tool) } : {}),
            context: { client: resolved.client, model: resolved.model.id, projectRoot: root,
              webResearch: createWebResearchPort() } });
      if (ownerId && workTeams && expertBot && (stepResult.usage?.tokens ?? 0) > 0) {
        void workTeams.recordExpertBotLearning(ownerId, "novel", roleKey, {
          taskId: `${execution.context.workflowId}:${execution.context.stepId}:${generation}`,
          agentUid:expertBot.uid,
          title: `写书步骤 ${type}（作品 ${bookId || "未命名"}）`,
          summary: `完成 ${type} 步骤（generation=${generation}），产出 ${stepResult.artifacts.length} 项产物。`,
          ...(execution.reviewFeedback ? { authorFeedback: execution.reviewFeedback } : {}),
          ...(bookId ? { contextRef: { kind: "book", bookId } } : {}),
        }).catch(() => undefined);
      }
      return stepResult;
    },
    // 会员/七步新体系:卷与循环 + 正文走新 executor(消费 active_chapter 章纲)。
    cycleAgent: creationCycleAgent,
    broadcast: loopStatusBroadcast,
    persistRequestThinking: async (bookId, thinking) => {
      if (!await canWriteBook(bookId, currentIdentity().userId)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
      if (!await writeBookCreationThinking(bookId, thinking)) throw new ApiError(404, "BOOK_NOT_FOUND", "作品不存在或不可编辑");
    },
    // 确认落盘依赖(SSE 分支 + resume 端点共用——story 文件写入 + 图谱副作用)。
    storyDeps: storyWritesFor(),
    // 恢复推进前注册仿真 hooks(内存注册表——服务重启后丢失)。
    onResume: (bookId, loopId) => {
      registerSimulationHooks(bookId, {
        preOutlineSimulation,
        preVolumeSimulation,
        postStepSimulation,
        preChapterSimulation,
      });
      void loopId;
    },
    // 确认建书、审阅推进与失败重试只校验临时模型，不写默认。
    onAdopt: (bookId, loop) => persistCreationLoop(bookId, loop),
    onPinModel: (_bookId, service, model) => validateCreationModelSelection(service, model),
    resolveExecutionModel: async () => {
      const userId = currentIdentity().userId;
      const selected = executionModel(userId);
      if (selected) return selected;
      const mine = userId ? await readUserModelConfig(userId) : null;
      return mine?.serviceKey && mine.defaultModel ? { service: mine.serviceKey, model: mine.defaultModel } : null;
    },
    /*
     * GET 快照时若 workflow 不在事件库里,按 book.json 的状态重建。
     *
     * ensureLoopWorkflow 定义在本函数更下面(const),这里只是把它包进一个
     * 请求期才会被调用的闭包——服务构造完才会有请求,不存在 TDZ。
     */
    recoverWorkflow: (bookId, loopId, view = "workbench") => ensureLoopWorkflow(bookId, loopId, view),
    /*
     * 步骤确认后的副作用。目前只有一条：世界观确认 → 跑延后的天衍流水线。
     *
     * 挂在 service.review 上，因为那是**两条确认路径唯一的交汇点**：
     * 人点确认走 SSE 的 loop_review 分支，全自动走
     * advance({autoReview:true}) 内部的自动确认——后者既不经过 HTTP 处理器，
     * 也不经过 advanceInBackground 的广播。挂错任何一处，全自动模式就会
     * 跑完整本书却一次流水线都没跑过（实测如此）。
     */
    onStepConfirmed: ({ bookId: knownBookId, stepType, loopId, output }) => {
      if (stepType !== "worldview") return;
      void (async () => {
        const bookId = knownBookId || (await requirePool().query<{ book_id: string | null }>(
          "SELECT book_id FROM workflow_streams WHERE workflow_id=$1", [loopId])).rows[0]?.book_id;
        if (!bookId) return;
        // 全自动没有「当前请求的会话」，取这本书的会话来落工具卡与消息。
        const sessions = await listBookSessions(root, bookId).catch(() => []);
        const sessionId = sessions[0]?.sessionId;
        if (!sessionId) {
          console.warn(`[creation-loop] 世界观已确认但这本书没有会话，跳过延后流水线：${bookId}`);
          return;
        }
        await runDeferredTianyanPipeline({ bookId, loopId, sessionId, worldviewOutput: output });
      })().catch(error => console.warn("[creation-loop] 世界观确认后处理失败", error));
    },
    // 创作主响应已附结构化档案与关系；只做投影，不再后台抽取整篇文本。
    foundationEnhanceGraph: async (input) => {
      const engine = await getTianyanEngine();
      await projectCreationGraphOutput(engine.graphBuilder, input);
    },
  });
  /*
   * 聊天写守卫（2026-10-04）：write_truth_file 不许碰任务流步骤的产出文件。
   * 《幕后》事故——智能体用 write_truth_file 改世界观档案，工作台展示的是步骤
   * 产出快照，用户永远看不到。对齐意图卡单稿制：改步骤产出的唯一路径是
   * novel_pipeline_regenerate 重跑该步，新稿落库即覆盖、旧稿作废。
   * 无任务流的书（拆书/导入/旧书）不拦，照常可写。
   */
  setTruthFileWriteGuard(async (bookId, fileName) => {
    const cfg = await state.loadBookConfig(bookId).catch(() => null) as { creationLoop?: { loopId?: string } } | null;
    const loopId = cfg?.creationLoop?.loopId;
    if (!loopId) return;
    const snapshot = await creationLoopRuntime.service.status(loopId, { view: "state" }).catch(() => null) as { steps?: ReadonlyArray<{ id: string; type: string; status?: string }> } | null;
    const steps = snapshot?.steps ?? [];
    if (!steps.length) return;
    const denial = stepOutputWriteDenial(steps, fileName);
    if (denial) throw new Error(denial);
  });
  bookWorkspaceRuntime=createBookContinuationRoutes({
    cloudOrigin: () => isLocalRuntime() ? cloudOrigin() : null,
    graph: ownerId => runAsUser(ownerId, async () => (await getTianyanEngine()).neo4j),
    pause: creationLoopRuntime.pauseForTransfer,
    runtime: { projectRoot:root, dataDir:dataDir(root), profilesDir:simulationProfilesDirectory() },
  });
  app.route("/",bookWorkspaceRuntime);
  app.route("/", creationLoopRuntime.app);
  // 仿真 hooks 重挂器:regenerate/reject 等不经 controls.resume 的推进入口,
  // 在 advanceInBackground 里统一补挂(注册表内存态,发版重启后丢失)。
  registerLoopSimulationHooksInstaller((bid) => {
    registerSimulationHooks(bid, { preOutlineSimulation, preVolumeSimulation, postStepSimulation, preChapterSimulation });
  });
  if (!process.env.VITEST && runsBackgroundWork()) clientSyncRetryStops.set(app,startClientSyncRetries(loopId=>creationLoopRuntime.service.status(loopId, { view: "state" })));
  const tianwangRuntimeForCreation = overrides.tianwangRuntime;
  tianwangRuntimeForCreation?.setCreationLoopRunner?.(async (loopId, bookId) => {
    const owner = await bookOwnerId(bookId);
    if (!owner) throw new Error("作品属主不存在，无法恢复任务");
    const saved = await tianwangRuntimeForCreation.readExecutionModel(loopId);
    const executionOwner = saved?.ownerId ?? owner;
    if (executionOwner !== owner && !await canWriteBook(bookId, executionOwner)) {
      throw new Error("原执行账号已没有作品编辑权限，请由当前作者接续");
    }
    return runAsUser(executionOwner, () => {
      const advance = async () => {
        registerSimulationHooks(bookId, { preOutlineSimulation, preVolumeSimulation, postStepSimulation, preChapterSimulation });
        const storyDeps = storyWritesFor(bookId);
        await recoverStoryProjections(root, bookId, loopId, creationLoopRuntime.service, storyDeps);
        return creationLoopRuntime.service.advance(loopId, {
          progressOnly: true,
          autoReview: () => readAutoRun(executionOwner, bookId),
          onSnapshot: async (progress, transition) => {
            await writeConfirmedOutputsToStory(root, bookId, progress, storyDeps, false);
            loopStatusBroadcast("creation-loop:advanced", { bookId, loopId, progress, transition, currentStepId: progress.currentStepId, status: progress.status });
          },
        });
      };
      return saved && !executionModel(executionOwner) ? withExecutionModel(executionOwner, saved, advance) : advance();
    });
  });


  // --- Tianyan Engine(Phase 5 Task 2,第二批:完整仿真引擎)---
  // 天衍引擎已融合进 studio server(:5001 退役);
  // LLM/Neo4j 用 studio 现有配置懒加载(Task 2 Step 3,避免启动即连)。
  /*
   * 仿真的**临时工作区**：每个平台一个 SQLite、画像中间产物、逐轮日志。
   * 这些是引擎跑起来要用的东西，跑完就没用了，所以放系统临时目录，
   * 不再留在仓库的 `.skoob/tianyan-runs/`——那里既没有归属也不该进版本库。
   *
   * 要留的东西（谁跑的、轨迹、导演事件、世界导引）进 tianyan_run 表。
   */
  const tianyanRunsRoot = join(tmpdir(), "skoob-tianyan-runs");
  void mkdir(tianyanRunsRoot, { recursive: true }).catch(() => undefined);

  /**
   * 把一次仿真的**该留的东西**收进库。
   *
   * 临时工作区里那堆文件（每个平台一个 SQLite、逐轮日志、画像中间产物）跑完
   * 就没用了，不进库；轨迹、进度、导演事件、世界导引是业务事实，进 tianyan_run。
   *
   * 收不上来不抛：仿真已经跑完了，账本可以补，不能反过来让创作步骤失败。
   */
  const creationSimulationDir = (bookId: string, stage: string): string => {
    const ownerBook = createHash("sha256").update(JSON.stringify([currentIdentity().userId, bookId])).digest("hex");
    return join(dataDir(root), "tianyan-creation", ownerBook, stage);
  };

  /**
   * 仿真收口器（沉淀层唯一入口，docs/product-positioning.md）：一场成功的仿真 →
   * 角色记忆摘要进卡 + 记忆 v2 证据链。后台跑，不阻塞创作步骤；失败只告警。
   */

  /**
   * 章前仿真的连续性：第 N 章开局带上第 N-1 章的认知板 FACT/FAIL（按角色名对应）与最后若干条对话。
   * 只在本章目录还是新的时候带（没有板、没有检查点）——重试时本章自己的断点优先。
   */
  const CHAPTER_CONTINUATION_LINES = 40;
  const continueFromPreviousChapter = (previousDir: string, currentDir: string, agentConfigs: ReadonlyArray<Record<string, unknown>>): string[] => {
    if (!previousDir || !existsSync(previousDir)) return [];
    if (existsSync(join(currentDir, "shared_board.jsonl")) || existsSync(join(currentDir, "checkpoint.bin"))) return [];
    try {
      const idByName = new Map(agentConfigs.map((cfg) => [String(cfg.name ?? ""), Number(cfg.agent_id ?? 0)] as const));
      carryOverBoard(previousDir, currentDir, idByName);
      const trajectoryPath = join(previousDir, "trajectory.json");
      if (!existsSync(trajectoryPath)) return [];
      const traj = JSON.parse(readFileSync(trajectoryPath, "utf-8")) as { actions?: ReadonlyArray<Record<string, unknown>> };
      return (traj.actions ?? [])
        .filter((action) => String(action.action_type ?? "") !== "do_nothing" && String((action.action_args as Record<string, unknown> | undefined)?.content ?? "").trim())
        .slice(-CHAPTER_CONTINUATION_LINES)
        .map((action) => `[上一章][${String(action.agent_name ?? "?")}] 说: ${String((action.action_args as Record<string, unknown>).content).trim().slice(0, 200)}`);
    } catch (error) {
      console.warn(`[creation-loop] 上一章仿真状态读取失败，本章冷启动：${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  };

  /** 仿真角色进场的自身记忆：当前境界 + 历次推演沉淀的来历与手段（system 稳定段）。 */
  const simAgentMemory = (record: { readonly profileExtra?: unknown } | Readonly<Record<string, unknown>>): string => {
    const loose = record as Record<string, unknown>;
    // 名册记录在 profileExtra 里；投影卡片把 profileExtra 摊平了，realm 在顶层。
    const realm = readCharacterRealm(loose.profileExtra) ?? readCharacterRealm({ realm: loose.realm });
    return [
      realm ? `# 你的当前境界\n${realm.ladder}·${realm.current}（第${realm.sinceChapter}章起）。按境界天梯行事：比你高的不能轻易战胜，越级必须付出代价。` : "",
      renderAgentMemoryDigest(digestFromCard(loose)),
    ].filter(Boolean).join("\n\n");
  };

  /** 世界指导里的境界天梯（级名）+ 角色当前境界名册：所有仿真角色都知道谁强谁弱。 */
  const simulationRealmText = async (bookId: string): Promise<string> => {
    const ladder = mainLadder(await readBookRealmLadders(bookId));
    if (!ladder) return "";
    const cast = await listBookCast(bookId).catch(() => []);
    const realms = cast.flatMap((agent) => {
      const realm = readCharacterRealm(agent.profileExtra);
      return realm ? [`${agent.name}·${realm.current}`] : [];
    }).slice(0, 30);
    return [`## 境界天梯：${ladder.name}`, ladder.tiers.map((tier) => tier.name).join(" → "), ...(realms.length ? [`当前境界：${realms.join("、")}`] : [])].join("\n");
  };

  /** 阶段仿真的认知板与私信（写作适配器只读书级目录，读不到阶段目录）——附在交给写作的摘要后。 */
  const withUndercurrent = (simDir: string): string[] => {
    try {
      const block = renderSimulationUndercurrent(simDir);
      return block ? ["", block] : [];
    } catch {
      return [];
    }
  };

  const sinkSimulationMemory = (input: { readonly runId: string; readonly bookId: string; readonly stage: string; readonly simDir: string; readonly chapter?: number }): void => {
    const trajectoryPath = join(input.simDir, "trajectory.json");
    if (!existsSync(trajectoryPath)) return;
    let trajectory: Record<string, unknown>;
    try { trajectory = JSON.parse(readFileSync(trajectoryPath, "utf-8")) as Record<string, unknown>; } catch { return; }
    sinkTrajectory({ ...input, trajectory });
  };

  /**
   * 仿真前情（2026-10-09 老板定调：仿真前后必须串起来）：本书历次推演沉淀的世界定论
   * 拼进仿真引导——上一场"谁与谁结仇、冲突升级到哪"这一场必须知道，否则每场都从零
   * 掷骰子。与 sinkSimulationMemory 的写入端（WORLD_KEY）同库同 key。失败按无前情继续。
   */
  const precedentBlockOf = (consensus: string): string =>
    consensus.trim() ? `${consensus.trim()}\n（以上是此前推演沉淀的定论，本次推演必须与之连贯，不得无端推翻已定事实。）` : "";

  /**
   * 增量仿真（2026-10-09 老板定调：用记忆换轮数）。审计实锤仿真占总花费约 66%、
   * 轮数是一阶因子（大纲默认 48 轮 × 全体参演 = 一次数百次模型调用）。前情环落地后，
   * 本书已有推演定论时，历史结论从记忆召回，本次只推演**新增冲突/新登场/局势变化**，
   * 轮数缩到 1/4（下限 2）。首场（无定论）照常全量——第一次必须把底子打厚。
   * 用户在书级显式配的轮数是用户意志，不再二次缩减；SKOOB_SIM_INCREMENTAL=0 一键回旧行为。
   */
  const INCREMENTAL_ROUNDS_RATIO = 0.25;
  const INCREMENTAL_ROUNDS_FLOOR = 2;
  const INCREMENTAL_MIN_PRECEDENT_LINES = 6;

  const resolveIncrementalSimRounds = (bookId: string, stage: string, simCfg: { rounds: number; roundsExplicit?: boolean }, consensus: string): { rounds: number; incremental: boolean; precedentLines: number } => {
    const base = simCfg.rounds;
    if (process.env.SKOOB_SIM_INCREMENTAL === "0") return { rounds: base, incremental: false, precedentLines: 0 };
    if (simCfg.roundsExplicit) return { rounds: base, incremental: false, precedentLines: 0 };
    if (base <= INCREMENTAL_ROUNDS_FLOOR) return { rounds: base, incremental: false, precedentLines: 0 };
    const precedentLines = consensus.split("\n").filter(line => line.trim().startsWith("- ")).length;
    if (precedentLines < INCREMENTAL_MIN_PRECEDENT_LINES) return { rounds: base, incremental: false, precedentLines };
    const rounds = Math.max(INCREMENTAL_ROUNDS_FLOOR, Math.floor(base * INCREMENTAL_ROUNDS_RATIO));
    console.log(`[sim-incremental] book=${bookId} stage=${stage} rounds ${base}->${rounds} (precedent=${precedentLines} lines, 历史结论走记忆召回)`);
    return { rounds, incremental: true, precedentLines };
  };

  /** 增量场次的引导补语：与前置定论块配套，明确"只推演新增"。 */
  const incrementalGuidanceNote = "（本场为增量推演：此前推演的定论已给出，不要重演已定事实；只推演本次新增的冲突、新登场角色与局势变化，并把新结论说清楚。）";

  /** 收口器入口（仿真轨迹 / 剧场群聊拼成的轨迹共用）：沉淀 + 进化，失败只告警。 */
  const sinkTrajectory = (input: { readonly runId: string; readonly bookId: string; readonly stage: string; readonly trajectory: Record<string, unknown>; readonly chapter?: number }): void => {
    const { trajectory } = input;
    void recordSimulationMemory({
      bookId: input.bookId, runId: input.runId, stage: input.stage, trajectory,
      llm: { chatJson: async (messages, options) => (await creationGateway()).chatJson(messages, options) },
      ...(input.chapter ? { chapter: input.chapter } : {}),
      // 记忆 → 大模型改写画像 + 提炼技能。走 AgentSync：快照（写正文读）、图谱、名册（仿真/召唤读）三处一致。
      // 身份与执行模型沿用本次创作步骤的上下文（AsyncLocalStorage 随 promise 链传下来），账记在 sim.agent-evolve。
      evolve: (name, memory) => withLlmCallScope({ stage: "sim.agent-evolve", bookId: input.bookId }, () => agentSync.evolveFromMemory(input.bookId, name, memory)),
      // 个人智能体同样进化：大模型只给出补充，收口器存成 evolvedProfile，不覆盖用户手写的画像。
      evolveAvatar: (avatar, memory) => withLlmCallScope({ stage: "sim.agent-evolve", bookId: input.bookId }, () => agentSync.rewriteCard(input.bookId, avatarAsCard(avatar), { memory })),
    })
      .then((result) => console.log(`[agent-memory] book=${input.bookId} run=${input.runId} stage=${input.stage} agents=${result.agents} memory=${result.memoryItems} evolved=${result.evolved ?? 0}${result.skipped ? ` skipped=${result.skipped}` : ""}`))
      .catch((error: unknown) => console.warn(`[agent-memory] ${input.runId} 沉淀失败：${error instanceof Error ? error.message : String(error)}`));
  };

  const recordTianyanRun = async (input: {
    readonly runId: string;
    readonly bookId: string;
    readonly stage: string;
    readonly simDir: string;
    readonly ok: boolean;
    readonly chapter?: number;
  }): Promise<void> => {
    if (liveSimulations.get(input.bookId)?.simDir === input.simDir) liveSimulations.delete(input.bookId);
    if (input.ok) sinkSimulationMemory(input);
    try {
      const readJson = (name: string): Record<string, unknown> | undefined => {
        const p = join(input.simDir, name);
        if (!existsSync(p)) return undefined;
        try { return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>; } catch { return undefined; }
      };
      const events = (() => {
        for (const name of ["director_events_history.json", "director_events.json"]) {
          const p = join(input.simDir, name);
          if (!existsSync(p)) continue;
          try {
            const parsed = JSON.parse(readFileSync(p, "utf-8")) as unknown;
            if (Array.isArray(parsed)) return parsed;
          } catch { /* 坏 JSON 跳过 */ }
        }
        return undefined;
      })();
      const guidancePath = join(input.simDir, "world-guidance.md");
      await saveTianyanRun({
        runId: input.runId,
        status: input.ok ? "completed" : readJson("run_state.json")?.runner_status === "cancelled" ? "cancelled" : "failed",
        ...(readJson("trajectory.json") ? { trajectory: readJson("trajectory.json")! } : {}),
        ...(readJson("run_state.json") ? { runState: readJson("run_state.json")! } : {}),
        ...(events ? { directorEvents: events } : {}),
        ...(existsSync(guidancePath) ? { guidance: readFileSync(guidancePath, "utf-8") } : {}),
      });
    } catch (error) {
      console.warn(`[tianyan] 运行 ${input.runId} 收档失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };
  let tianyanEngine: TianyanEngine | null = null;
  // 书写完 → 自动成 Skill：任何推进路径都能拿到图谱写入口（不再依赖调用方传 storyDeps）。
  registerBookTemplateEngine((bookId) => getTianyanEngine(bookId));
  let tianyanEngineKey = "default";
  /**
   * 天衍引擎(懒加载)。LLM 模型:优先用书流程确认时前端选的模型
   * 当前用户全局默认模型，与七步创作保持一致。
   * 缓存键含 (service, model):用户切换模型后流水线跟随,不再固定项目默认。
   * 用函数声明而非 const:同作用域内更早位置(如流派库入图谱)可直接调用,
   * 不受 TDZ 限制。
   */
  /**
   * 本地技能 → 图谱 Skill 节点镜像(平台化统一存储)。全部内部捕获:
   * 图谱未配置/不可用/引擎加载失败时静默,本地文件仍是真相源。
   * createApp 内函数声明,闭包访问 getTianyanEngine。
   */
  async function mirrorSkillToGraph(skill: CapabilitySkillManifest): Promise<void> {
    try {
      const engine = await getTianyanEngine();
      await engine.graphBuilder.upsertSkill({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        triggers: skill.triggers,
        sessionKinds: skill.sessionKinds,
        promptPacks: skill.promptPacks,
        toolHints: skill.toolHints,
        body: skill.body,
        source: skill.source,
      });
    } catch {
      // 图谱不可用时本地技能照常工作;下次同步/变更时补镜像。
    }
  }

  async function removeSkillFromGraph(id: string): Promise<void> {
    try {
      const engine = await getTianyanEngine();
      await engine.graphBuilder.removeSkill(id);
    } catch {
      // 图谱不可用时忽略。
    }
  }

  /** 流派文件 → 图谱 Genre 节点镜像(题材页 CRUD 时同步——文件是真相源,图谱仅索引)。 */
  /**
   * 流派户口副标题回填：解析目录内每个流派 md 的「原始流派参数」summary，
   * 写进 genre_catalog.description 的空值行。/genres 与加号「天王流派」面板的
   * 副标题读这张表；迁移 140 只回填过一次 asset.summary（大多为空），此后
   * md 再改也进不了表——这里把 md 恢复为事实源。单表按 slug 更新，幂等。
   * 读的是平台源码文件，必须真磁盘（门面会把 genres/ 段路由去对象存储）。
   */
  async function backfillGenreCatalogDescriptions(genresDir: string): Promise<number> {
    try {
      const entries = await readdir(genresDir).catch(() => [] as string[]);
      let filled = 0;
      for (const name of entries.filter(n => n.endsWith(".md"))) {
        const raw = await readFileRaw(join(genresDir, name), "utf-8").catch(() => "");
        if (!raw.trim()) continue;
        let summary: string | undefined;
        try { summary = parseGenreProfile(raw).profile.summary; } catch { continue; }
        if (!summary?.trim()) continue;
        const slug = name.replace(/\.md$/, "");
        const updated = await query<{ slug: string }>(
          `UPDATE genre_catalog SET description=$1, updated_at=now()
           WHERE slug=$2 AND (description IS NULL OR description='')
           RETURNING slug`,
          [summary.trim(), slug],
        );
        filled += updated.length;
      }
      return filled;
    } catch (error) {
      console.warn(`[tianyan] genre catalog description backfill skipped: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
  }

  async function mirrorGenreToGraph(genreId: string, zhName: string, content: string, filePath: string): Promise<void> {
    try {
      const engine = await getTianyanEngine();
      await engine.graphBuilder.setGenre({ name: genreId, content, filePath, zhName });
    } catch {
      // 图谱不可用时本地流派照常工作;下次启动导入时补镜像。
    }
  }

  async function removeGenreFromGraph(genreId: string): Promise<void> {
    try {
      const engine = await getTianyanEngine();
      await engine.graphBuilder.removeGenre(genreId);
    } catch {
      // 图谱不可用时忽略。
    }
  }

  async function creationGateway() {
    const config = await loadCurrentProjectConfig({ requireApiKey: false });
    const selected = await resolveCreationLLM(root, config);
    const diagnosticOwner = createHash("sha256").update(currentIdentity().userId ?? "anonymous").digest("hex");
    return createStudioLlmGateway({ projectRoot: root, config: { ...config.llm, model: selected.model.id, service: selected.client.service ?? config.llm.service, baseUrl: selected.client._piModel?.baseUrl ?? config.llm.baseUrl }, client: selected.client, diagnosticDir: join(dataDir(root), "llm-diagnostics", diagnosticOwner) });
  }

  /**
   * 仿真统一出口：各仿真节点只负责收集发言，交给 core digestSimulation 分批提炼成
   * 推演精华再注入下游提示词——不原样全塞（撑爆上下文），也不截取前几条（浪费仿真）。
   */
  async function digestSimulationSpeech(stage: string, title: string, speaking: ReadonlyArray<SimulationUtterance>, options: { signal?: AbortSignal } = {}) {
    const gateway = await creationGateway();
    const digest = await digestSimulation(speaking, { stage, title, llm: gateway, ...options });
    const s = digest.stats;
    console.log(`[sim-digest] ${stage}: ${s.utterances} utterances ${s.inputChars} chars -> ${s.outputChars} chars (${s.passthrough ? "passthrough" : `${s.batches} batches, ${s.failedBatches} failed, ${s.reduceLevels} merge levels`})`);
    return digest;
  }

  async function getTianyanEngine(bookId?: string): Promise<TianyanEngine> {
    if (overrides.tianyanEngine) return overrides.tianyanEngine;
    const currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
    const gateway = await creationGateway();
    // Resolve against the database before reusing an engine, including changed
    // credentials and deleted custom services. Only the digest is retained.
    const engineKey = createHash("sha256").update(JSON.stringify([currentIdentity().userId, gateway.model, gateway.client])).digest("hex");
    if (tianyanEngine && tianyanEngineKey === engineKey) return tianyanEngine;
    const { uri: neo4jUri, user: neo4jUser, password: neo4jPassword } = resolveNeo4jConfig(currentConfig);
    console.log(`[tianyan] neo4j ${neo4jUri} user=${neo4jUser} passwordSet=${neo4jPassword.length > 0} (env SKOOB_NEO4J_URI=${process.env.SKOOB_NEO4J_URI ?? "-"} NEO4J_URI=${process.env.NEO4J_URI ?? "-"})`);
    tianyanEngine = createTianyanEngine({
      llm: gateway,
      neo4j: { uri: neo4jUri, user: neo4jUser, password: neo4jPassword },
      runsRoot: tianyanRunsRoot,
      /*
       * ⑤ 智能体库注入：画像生成时按实体名匹配模板改写。
       *
       * Phase 2.5：从 SQLite（`character-cards.db`）换成 PG 名册的适配器。
       * 引擎那边的 `AgentCardLookup` 允许同步或异步实现，所以只是换个实现，
       * 引擎代码不用改。字段名投影成 CharacterCard 的形状。
       */
      characterCardStore: {
        get: async (uid: string) => {
          const rec = await getAgent(uid).catch(() => null);
          return rec ? toCharacterCard(rec) : null;
        },
        findByName: async (name: string) => {
          const list = await listAgents({ q: name, limit: 20 }).catch(() => []);
          // q 是模糊搜，这里要的是同名卡 —— 精确过滤一遍
          return list.filter((a) => a.name === name).map(toCharacterCard);
        },
      },
      // ⑤ 画像库 RAG 语义检索:生成智能体画像时按分类(entityKind/agentType)+语义匹配相似画像卡。
      agentPortraitSearch: async (query, filters, limit) => {
        try {
          return await tianwangRetrieval.searchCollection("collection:agent-portraits", query, limit ?? 5, filters);
        } catch {
          return [];
        }
      },
    });
    tianyanEngineKey = engineKey;
    return tianyanEngine;
  }
  app.route("/", createTianyanRoutes({
    getEngine: getTianyanEngine,
    runsRoot: tianyanRunsRoot,
    // 知识图谱概览等纯展示端点：只连图库，不碰模型配置——
    // 本地模型服务没配好时图谱照样能看（引擎工厂会先解析模型，缺配置即抛）。
    getNeo4j: relationGraphPort,
    // 图谱数据/节点档案：引擎工厂因模型配置缺失抛错时，换 standalone 引擎
    // （不解析模型网关，拆书流水线同款）再读一次，拆书图谱总览不再整页空。
    getFallbackEngine: async () => {
      if (!tianyanReadFallbackEngine) throw new Error("图谱兜底引擎尚未装配");
      return tianyanReadFallbackEngine();
    },
  }));

  // ── 天王模板线上图谱库(浏览公开 / 使用会员 / 上传得积分) ──────────
  // 需求:docs/requirements/tianwang-template-sync.md
  // 同一套代码部署线上(skoob.ai-ni.com)即线上库;客户端前端通过
  // SKOOB_TIANWANG_ORIGIN 指向线上;本地开发为空=本地模式(图谱资产可能为空,正常)。
  app.route("/", createTianwangLibraryRoutes({
    getEngine: getTianyanEngine,
    projectRoot: root,
    // 全库图谱 RAG 检索(向量+全文+重排底座首次 HTTP 化)。
    retrieval: tianwangRetrieval,
  }));
  // 用户创作智能体(每注册用户一个:@入口参与聊天引导 + 并入天衍仿真对话)。
  app.route("/", createUserAgentRoutes({ projectRoot: root }));
  app.route("/", createOfficialPersonaRoutes());
  // 模型思考平台开关(默认关;后台「模型策略」页)。
  app.route("/", createModelThinkingRoutes());
  app.route("/", createSimulationSettingsRoutes());
  app.route("/", createCreationTemplateRoutes());
  app.route("/", createDeconstructionVocabularyRoutes());

  // ── 去 AI 味(检测与改写均为会员手动工具;对外 API 的内核) ──
  app.route("/", createDeAiRoutes({ projectRoot: root }));

  // ── 统一设定目录(查询接入点) ────────────────────────────────────
  // 全项目设定模板统一存图谱(Setting/AgentTemplate 节点——单一事实源),
  // 前端配置页/其他消费方统一经此查询:分类模板/种族/实体与关系类型/
  // 智能体剧情分类/能力表/剧情方向/章尾钩子/事件/平台/轮次/审计维度/
  // 资产类型/提示词引用(file_path)。图谱未就绪返回空数组(调用方 fallback)。
  app.get("/api/v1/settings/catalog", async (c) => {
    try {
      const engine = await getTianyanEngine();
      const [settings, templates] = await Promise.all([
        engine.graphBuilder.loadSettings({}),
        engine.graphBuilder.loadAgentTemplate({}),
      ]);
      return c.json({ settings, templates });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] settings catalog failed: ${message}`);
      return c.json({ settings: [], templates: [], error: message }, 500);
    }
  });

  // --- Books ---

  // 天衍推演配置概要(供天衍引擎页查看):每本书的本体/项目/智能体/激活配置 truth 文件
  // + 结构化解析(项目/智能体/激活,供配置页可视编辑回读)
  // + 最近一次推演的 trajectory 概要(轮次/agent 数/行为参数/气运市场价格曲线)。
  // ── 智能体库(全局智能体资产,公共资源层) ──────────────────────
  /**
   * 智能体管理列表 —— **Phase 1.7：改读 PG 名册**。
   *
   * 原来读的是 `.skoob/character-cards.db`，那里只有天魔采集的 7 张公共卡；
   * 天衍为每本书生成的 139 张画像根本不在里面，管理页因此几乎是空的。
   * 现在读 `agent` 表 —— 全部智能体在同一处，还能按书、按分类、按名字搜。
   *
   * 响应字段保持 CharacterCard 的形状（前端不用改），`id` 用 uid。
   */
  app.get("/api/v1/character-cards", async (c) => {
    const kind = c.req.query("kind");
    const origin = c.req.query("origin");
    const status = c.req.query("status");
    const bookId = c.req.query("bookId");
    const q = c.req.query("q");
    const limitRaw = Number(c.req.query("limit"));
    try {
      const records = await listAgents({
        ...(kind ? { kind: kind as CharacterKind } : {}),
        ...(origin ? { origin } : {}),
        ...(status === "draft" || status === "active" ? { status } : {}),
        ...(bookId ? { bookId } : {}),
        ...(q ? { q } : {}),
        limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 500,
      });
      const cards = records.map((a) => ({
        id: a.uid,
        name: a.name,
        kind: a.kind,
        ...(a.profileExtra ?? {}),
        profileExtra: a.profileExtra,
        fieldStates: a.fieldStates, sourceAssetRefs: a.sourceAssetRefs, sourceRevision: a.sourceRevision,
        persona: a.persona,
        bio: a.bio,
        agentType: a.agentType,
        plotParticipation: a.plotWeight,
        tags: a.flowTags,
        origin: a.origin,
        status: a.status === "archived" ? "draft" : a.status,
        ...(a.parentUid ? { parentId: a.parentUid } : {}),
        ...(a.fromTemplate ? { fromTemplate: a.fromTemplate } : {}),
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
      }));
      return c.json({ cards });
    } catch (error) {
      console.error(`[agents] 列表读取失败：${(error as Error).message}`);
      return c.json({ cards: [] });
    }
  });

  app.put("/api/v1/character-cards/:id", async (c) => {
    const id = c.req.param("id");

    /*
     * Phase 1.7：id 现在是 PG 的 uid（列表接口返回的就是它）。
     * 老的 SQLite id 仍然接受 —— 管理页可能还开着上一版的列表。
     */
    const fromPg = await getAgent(id).catch(() => null);
    if (fromPg) {
      // 名册按人隔离：有主的档案只有主人能改（无主=存量，放行）。
      const { userId } = await identityOf(c);
      if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
      if (fromPg.ownerUserId && fromPg.ownerUserId !== userId) {
        return c.json({ error: "NOT_YOUR_AGENT", message: "这不是你的智能体档案。" }, 403);
      }
      // 书里的角色卡不写 owner_user_id（归属靠 origin=book:<id>）：按那本书的角色判断，
      // 否则任何登录用户都能改别人书里的角色。
      const bookOrigin = fromPg.origin.startsWith("book:") ? fromPg.origin.slice("book:".length) : null;
      if (!fromPg.ownerUserId && bookOrigin && !await canWriteBook(bookOrigin, userId).catch(() => false)) {
        return c.json({ error: "NOT_YOUR_AGENT", message: "这不是你的智能体档案。" }, 403);
      }
      const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
      const profile = body.profileExtra && typeof body.profileExtra === "object" && !Array.isArray(body.profileExtra)
        ? body.profileExtra as Record<string, unknown> : {};
      const binding = Object.hasOwn(body, "skillAssetIds") ? body.skillAssetIds : profile.skillAssetIds;
      const skills = new SkillLoader(requirePool());
      if (binding !== undefined) {
        const parsed = SkillAssetIdsSchema.safeParse(binding);
        if (!parsed.success) return c.json({ error: "INVALID_SKILL_IDS", message: parsed.error.issues[0]?.message }, 400);
        try {
          await skills.assertAgentWriteable(userId, fromPg.uid);
          await skills.validateSkillAssetIds(userId, parsed.data);
        } catch (error) {
          if (error instanceof GeneralAgentError) return c.json({ error: error.code, message: error.message }, error.httpStatus as 400);
          throw error;
        }
      }
      let updated = await upsertAgent({
        uid: fromPg.uid,
        name: fromPg.name,
        origin: fromPg.origin,
        ...agentAssetMetadata(body),
        ...(typeof body.kind === "string" ? { kind: body.kind } : {}),
        ...(typeof body.persona === "string" ? { persona: body.persona } : {}),
        ...(typeof body.bio === "string" ? { bio: body.bio } : {}),
        ...(typeof body.agentType === "string" ? { agentType: body.agentType } : {}),
        ...(typeof body.plotParticipation === "number" ? { plotWeight: body.plotParticipation } : {}),
        ...(Array.isArray(body.tags) ? { flowTags: body.tags.map(String) } : {}),
        ...(body.status === "active" || body.status === "draft" ? { status: body.status } : {}),
      });
      if (binding !== undefined) {
        try { await skills.setAgentSkillAssetIds(userId, fromPg.uid, binding); }
        catch (error) {
          if (error instanceof GeneralAgentError) return c.json({ error: error.code, message: error.message }, error.httpStatus as 400);
          throw error;
        }
        updated = (await getAgent(fromPg.uid))!;
      }
      invalidateCatalogResponseCache();
      return c.json({
        card: {
          id: updated.uid, name: updated.name, kind: updated.kind,
          profileExtra: updated.profileExtra, fieldStates: updated.fieldStates, sourceAssetRefs: updated.sourceAssetRefs, sourceRevision: updated.sourceRevision,
          persona: updated.persona, bio: updated.bio, agentType: updated.agentType,
          plotParticipation: updated.plotWeight, tags: updated.flowTags,
          origin: updated.origin, status: updated.status,
          createdAt: updated.createdAt, updatedAt: updated.updatedAt,
        },
      });
    }

    // Phase 2.5：SQLite 回退删掉 —— 列表接口只返回 PG 的 uid，
    // 走到这里说明这个 id 在名册里不存在。
    return c.json({ error: "Card not found" }, 404);
  });

  // ── 小说工厂自动化(工厂控制器:灵感 → 建书 → 天衍 → 七步 → 成书) ──

  /** 执行一次工厂建书(建书 + 天衍流水线 + 七步启动)——factory/build 与任务 run 共用。 */
  const executeFactoryBuild = async (input: {
    title: string; genre: string; instruction: string;
    templateIds?: string[]; language?: string; platform?: string;
    promptRefs?: ReturnType<typeof selectedPromptReferences>;
  }): Promise<{ bookId: string; loopId: string; tianyanSimDir?: string }> => {
    const title = input.title.trim();
    const instruction = input.instruction.trim() || title;
    const genre = input.genre.trim() || "其他";
    const templateIds = input.templateIds ?? [];
    const bookId = deriveBookIdFromTitle(title);

    const created = await createPendingBookWorkflow({
      bookId, title, genre,
      platform: input.platform ?? "qidian",
      language: (input.language as "zh" | "en" | undefined) ?? "zh",
      instruction,
      promptRefs: input.promptRefs,
    });
    if (!created) throw new Error("book already has an active workflow");
    const loopId = created.loopId;
    // 日志归属:本任务运行期间,全局 log/llm:progress 事件归到这本书。
    currentFactoryBookId = bookId;
    currentFactoryLoopId = loopId;

    let tianyanSimDir: string | undefined;
    let tianyanGraphId: string | undefined;
    try {
      const templateConfig = await loadTemplateConfig(templateIds, loadSelectedCreationTemplates, currentIdentity().userId);
      const engine = await getTianyanEngine(bookId);
      const graphId = await engine.graphBuilder.createGraph(`novel-${bookId}`, { graphId: bookId, bookId });
      await engine.graphBuilder.createRootNode(graphId, { name: title, attributes: { genre, seed: instruction.slice(0, 500) } });
      await persistBookField(bookId, { tianyanGraphId: graphId });
      tianyanGraphId = graphId;
      // 书 → 所用设定:流派全部设定挂 USES_SETTING(工厂路径同意图卡路径)。
      await engine.graphBuilder.linkGenre(graphId, genre);
      await engine.graphBuilder.linkBookGenreSettings(graphId, genre);
      // P3 阶梯:建书仿真轮次按输入丰富度(一句话轻推演/完整描述重推演)。
      // P5 流派模板兜底:输入薄(一句话)时,用流派世界简报补世界(保证仿真有内容)。
      const effectiveSeed = instruction.trim().length < 80
        ? await buildGenreSeedDocument(genre, instruction)
        : instruction;
      const pipeline = await engine.creation.runInitialPipeline({
        bookId, seedText: effectiveSeed, requirement: instruction, existingGraphId: graphId,
        rounds: 0, // E:建书只建本体/图谱/画像,不跑仿真轮次(智能体齐后延后仿真), platforms: ["twitter"],
        ...(input.language ? { language: input.language as "zh" | "en" } : {}),
        ...(templateConfig ? { templateConfig } : {}),
        // 画像逐条推送:生成一个推一个(聊天面板实时可见,不等全部完成)。
        onProfileBatch: (batch) => pushProfileMessage(bookId, (batch ?? []).map((b) => b as Record<string, unknown>)),
        // simDir 创建即持久化:后续步骤(补跑检查)复用,不并行重复流水线。
        onSimDirReady: (dir) => void persistBookField(bookId, { tianyanSimDir: dir }).catch(() => undefined),
      });
      tianyanSimDir = pipeline.simDir;
      try {
        // 天衍画像走**统一入口** upsertAgents:与世界观/大纲/正文同一套标准、
        // 同一份存储(agent_cards.json + 图谱),不再单独写一套薄记录。
        //
        // 关键是读 pipeline.profiles 而不是 trajectory.agent_configs:后者是仿真
        // 投影,只有 name/description/user_char,把模板辛苦生成的 appearance/goal/
        // conflict/abilities/relationships/growth 全丢了——建书时最先跑的就是这条
        // 链路,它写下的半成品档案会成为这本书智能体的既定事实。
        const profiles = Array.isArray(pipeline.profiles)
          ? (pipeline.profiles as Array<Record<string, unknown>>) : [];
        const rawAgents = profiles;
        const storyDir = join(state.bookDir(bookId), "story", "tianyan");
        await mkdir(storyDir, { recursive: true });
        const s = (v: unknown): string | undefined =>
          typeof v === "string" && v.trim() ? v.trim() : undefined;
        await upsertAgents(bookId, profiles.flatMap((p) => {
          const name = s(p.name);
          if (!name) return [];
          return [{
            name,
            ...(s(p.persona) ? { persona: s(p.persona)! } : {}),
            ...(s(p.bio) ? { bio: s(p.bio)! } : {}),
            ...(s(p.agent_type) ? { role: s(p.agent_type)! } : {}),
            ...(typeof p.plot_participation === "number" ? { plot_weight: p.plot_participation } : {}),
            ...(s(p.appearance) ? { appearance: s(p.appearance)! } : {}),
            ...(s(p.goal) ? { goal: s(p.goal)! } : {}),
            ...(s(p.conflict) ? { conflict: s(p.conflict)! } : {}),
            ...(s(p.relationships) ? { relationships: s(p.relationships)! } : {}),
            ...(s(p.growth) ? { growth: s(p.growth)! } : {}),
            ...(s(p.abilities) ? { abilities: s(p.abilities)! } : {}),
            ...(Array.isArray(p.flow_tags) && p.flow_tags.length > 0
              ? { flow_tags: p.flow_tags.map(String) } : {}),
          }];
        }), "天衍建书画像");
        // 推演摘要落盘(书内持久化):与 create_book 路径同款,供核心文件区展示。
        const actions = Array.isArray(pipeline.trajectory.actions) ? pipeline.trajectory.actions : [];
        const speakingActions = actions
          .filter((a) => a && typeof a === "object" && typeof (a as Record<string, unknown>).action_type === "string"
            && (a as Record<string, unknown>).action_type !== "do_nothing")
          .slice(0, 30);
        const turningPoints = Array.isArray(pipeline.trajectory.turning_points) ? pipeline.trajectory.turning_points : [];
        const simLines = [
          "# 仿真推演摘要(书内持久化)",
          "",
          `> 最近一次天衍推演(simulationId: ${String(pipeline.simulationId ?? "")})。重启后可从此恢复剧情推演参考。`,
          "",
          `- 智能体数: ${rawAgents.length}`,
          `- 行为事件: ${actions.length}`,
          `- 转折点: ${turningPoints.length}`,
          "",
          "## 关键行为(前 30)",
          "",
          ...speakingActions.map((a) => {
            const rec = a as Record<string, unknown>;
            return `- [轮${String(rec.round ?? "?")}] ${String(rec.agent_name ?? rec.agent_id ?? "?")} ${String(rec.action_type ?? "")}: ${String((rec.action_args as Record<string, unknown> | undefined)?.content ?? "").slice(0, 80)}`;
          }),
        ].join("\n");
        await writeFile(join(storyDir, "simulation.md"), simLines, "utf-8");
        // 意图卡落盘(书内持久化):书名/题材/灵感/执行深度——七步起点,核心文件区展示。
        await writeFile(join(storyDir, "intent.md"), [
          "# 灵感意图卡",
          "",
          `- 书名: ${title}`,
          `- 题材: ${genre}`,
          `- 灵感: ${instruction}`,
          "- 执行深度: 全流程(天衍+七步编排)",
        ].join("\n"), "utf-8");
        // 智能体配置落盘(书内持久化):天衍智能体清单,核心文件区可查看。
        await writeFile(join(storyDir, "agent_configs.md"), [
          "# 智能体配置(天衍推演)",
          "",
          ...rawAgents.map((ac) => [
            `## ${String(ac.name ?? "未知")}`,
            `- 类型: ${cardType(ac)}`,
            `- 描述: ${String(ac.description ?? "")}`,
            `- 人设: ${String(ac.user_char ?? "")}`,
            `- 剧情参与: ${cardWeight(ac)}`,
          ].join("\n")),
        ].join("\n"), "utf-8");
      } catch {
        // 智能体/推演摘要落盘失败不阻塞。
      }
      await persistBookField(bookId, { templateIds });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[factory] tianyan pipeline failed: ${message}`);
      throw new Error(`tianyan pipeline failed: ${message}`);
    }

    // 仿真 hooks 注册表(按 bookId):步骤执行时 adapter 从注册表读 hooks——
    // 不随 workflow plan 序列化(函数序列化即丢,步骤仿真 0 轮)。
    registerSimulationHooks(bookId, {
      preOutlineSimulation,
      preVolumeSimulation,
      postStepSimulation,
      preChapterSimulation,
    });

    // 同上：母本模板先落成关系再启动。
    await pinBookTemplateResources(bookId, templateIds);
    await recordBookSourceTemplates(bookId, templateIds, currentIdentity().userId);
    await persistSourceInheritance(bookId, templateIds).catch((error: unknown) =>
      console.warn(`[source-style] ${bookId}: ${error instanceof Error ? error.message : String(error)}`));
    await creationLoopRuntime.service.start({
      loopId, bookId,
      platform: (input.platform as "qidian" | "tomato" | "feilu" | "other" | undefined) ?? "qidian",
      language: (input.language as "zh" | "en" | undefined) ?? "zh",
      inspiration: instruction, genreId: genre, style: "克制、具象",
      templateIds, promptRefs: input.promptRefs, targetChapters: 500, chapterWordCount: 2_000,
      approvalPolicy: "review", strategy: "simulate", intentCard: { title, instruction },
      titleCandidates: generateTitleCandidates,
      preOutlineSimulation,
      preVolumeSimulation,
      postStepSimulation,
      preChapterSimulation,
      ...(tianyanSimDir ? { tianyanSimDir } : {}),
      ...(tianyanGraphId ? { tianyanGraphId } : {}),
    });
    advanceInBackground(bookId, loopId, creationLoopRuntime.service, loopStatusBroadcast, root, undefined, undefined, storyWritesFor(bookId));
    currentFactoryBookId = null;
    currentFactoryLoopId = null;
    return { bookId, loopId, tianyanSimDir };
  };

  // 意图卡三选一:LLM 生成 3 个候选书名(基于一句话灵感 + 流派)。
  // 工厂与聊天建书共用;生成失败返回空数组(意图卡退单书名,不阻塞)。
  const generateTitleCandidates = async (instruction: string, genre: string): Promise<string[]> => {
    try {
      const gateway = await creationGateway();
      const res = await chatCompletion(gateway.client, gateway.model, [
        // 提示词住 Skill MD（agents/skills/写书-意图卡书名-Skill.md），候选个数由 TITLE_CANDIDATE_COUNT 注入。
        { role: "system", content: `${renderWritingAgentPrompt("intent-title", { inject: { CANDIDATE_COUNT: String(TITLE_CANDIDATE_COUNT) } })}\n\n以下为共用的命名与文案风格参考：\n${await pickSharedSynopsisTemplate()}` },
        { role: "user", content: `流派:${genre || "不限"}\n灵感:${instruction}\n返回 ${TITLE_CANDIDATE_COUNT} 个候选书名:` },
      ], { retry: false });
      const parsed = parseModelJson<unknown>(String(res.content ?? ""));
      if (Array.isArray(parsed)) return parsed.map((t) => String(t).trim()).filter(Boolean);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] title candidates LLM failed: ${message}`);
    }
    return [];
  };

  /*
   * 意图卡按作者意见改写（「重新生成意图卡」）。提示词住 Skill MD（写书-意图卡改写-Skill.md）。
   * 以前意图卡这一步不看意见、原样重写初版——重新生成几次都一字不变。
   * 失败原样抛：作者明确要改，不能又悄悄给回旧卡。
   */
  setIntentReviser(async ({ previous, feedback, genreId, signal }) => {
    const gateway = await creationGateway();
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: renderWritingAgentPrompt("intent-revise") },
      { role: "user", content: [
        `流派：${genreId || "不限"}`,
        `上一版书名：${previous.title}`,
        previous.coreConflict ? `上一版核心冲突：${previous.coreConflict}` : "",
        `上一版意图卡：\n${previous.instruction}`,
        `作者的修改意见（优先级最高）：\n${feedback}`,
      ].filter(Boolean).join("\n\n") },
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await chatCompletion(gateway.client, gateway.model, messages, { temperature: 0.4, signal, retry: true });
      try {
        const parsed = parseModelJson<{ title?: unknown; instruction?: unknown; coreConflict?: unknown }>(String(res.content ?? ""));
        const instruction = typeof parsed.instruction === "string" ? parsed.instruction.trim() : "";
        if (!instruction) throw new Error("缺少 instruction（改写后的意图卡正文）");
        return {
          title: typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : previous.title,
          instruction,
          ...(typeof parsed.coreConflict === "string" && parsed.coreConflict.trim() ? { coreConflict: parsed.coreConflict.trim() } : {}),
        };
      } catch (error) {
        if (attempt === 1) throw new Error(`意图卡改写失败：${error instanceof Error ? error.message : String(error)}`);
        messages.push({ role: "assistant", content: String(res.content ?? "") },
          { role: "user", content: `输出格式不对（${error instanceof Error ? error.message : String(error)}），按要求只返回 JSON 对象。` });
      }
    }
    throw new Error("意图卡改写失败");
  });

  // 延后流水线产物在 service.start 之后产生(input.tianyanSimDir 恒为空):
  // 各步仿真 hook 从 book.json 动态读 simDir(世界观确认后流水线持久化 tianyanSimDir)。
  const simDirForBook = async (bookId: string): Promise<string> => {
    try {
      const cfg = await state.loadBookConfig(bookId) as { tianyanSimDir?: string } | null;
      return cfg?.tianyanSimDir ?? "";
    } catch {
      return "";
    }
  };

  // 书级导演事件 pending 文件路径(作者提交的待注入事件)。
  const directorPendingPath = (bookId: string): string =>
    join(state.bookDir(bookId), "story", "tianyan", "director_events_pending.json");

  /** 提交一条导演事件(端点 + Agent 工具同源——追加进 pending,仿真前注入)。 */
  /**
   * 正在跑的创作仿真（bookId → 仿真目录）。
   *
   * 引擎每轮开始都会读一遍仿真目录里的 director_events.json——所以只要知道
   * 正在跑的那一场在哪，导演事件写进去，**下一轮就生效**，不用等下一场。
   * 跑完（recordTianyanRun）就撤；仿真异常没走到记账时靠时限兜底，
   * 过期的不再当成"正在跑"，事件退回排队，不会写进一个已经停了的目录。
   */
  const liveSimulations = new Map<string, { readonly simDir: string; readonly since: number }>();
  const LIVE_SIMULATION_TTL_MS = 60 * 60 * 1000;
  const liveSimulationDir = (bookId: string): string | null => {
    const live = liveSimulations.get(bookId);
    if (!live) return null;
    if (Date.now() - live.since > LIVE_SIMULATION_TTL_MS) { liveSimulations.delete(bookId); return null; }
    return live.simDir;
  };

  /** 投放一条导演事件：有正在跑的仿真就下一轮生效（live），否则排进下一场（next）。 */
  const appendDirectorEvent = async (bookId: string, eventText: string): Promise<"live" | "next"> => {
    const liveDir = liveSimulationDir(bookId);
    if (liveDir) {
      try {
        const engine = await getTianyanEngine(bookId);
        engine.director.addEvent(liveDir, eventText, 0);
        return "live";
      } catch (error) {
        console.warn(`[creation-loop] director event live delivery failed, queued instead: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const pendingPath = directorPendingPath(bookId);
    let pending: ReadonlyArray<Record<string, unknown>> = [];
    // pending 文件在书目录下，属于书稿：经门面读写真相源（不是本地盘）。
    try {
      pending = JSON.parse(await readFile(pendingPath, "utf-8")) as ReadonlyArray<Record<string, unknown>>;
    } catch {
      pending = [];
    }
    await mkdir(dirname(pendingPath), { recursive: true });
    await writeFile(pendingPath, JSON.stringify([...pending, { event_text: eventText, submitted_at: new Date().toISOString() }], null, 2), "utf-8");
    return "next";
  };

  /** 读 pending 导演事件 → 注入目标仿真 simDir 的 director_events.json(消费后清空)。 */
  const injectDirectorEvents = async (bookId: string, simDir: string): Promise<void> => {
    // 每个创作仿真开跑前都经过这里：顺手登记"这本书正在跑这一场"。
    liveSimulations.set(bookId, { simDir, since: Date.now() });
    try {
      const pendingPath = directorPendingPath(bookId);
      const pendingRaw = await readFile(pendingPath, "utf-8").catch(() => null);
      if (pendingRaw === null) return;
      const pending = JSON.parse(pendingRaw) as ReadonlyArray<{ event_text?: unknown }>;
      const events = pending
        .filter((e) => typeof e?.event_text === "string" && e.event_text.trim())
        .map((e, index) => ({
          id: `director-${Date.now()}-${index}`,
          event_text: String(e.event_text).trim(),
          submitted_at_round: 0,
          injected_at_round: null,
          timestamp: new Date().toISOString(),
        }));
      if (events.length === 0) return;
      const targetPath = join(simDir, "director_events.json");
      let existing: ReadonlyArray<unknown> = [];
      if (existsSync(targetPath)) {
        try {
          existing = JSON.parse(readFileSync(targetPath, "utf-8")) as ReadonlyArray<unknown>;
        } catch {
          existing = [];
        }
      }
      writeFileSync(targetPath, JSON.stringify([...existing, ...events], null, 2), "utf-8");
      // 消费后清空 pending(注入即完成——事件进入对应仿真的历史)。仿真目录是本机工作区，pending 在真相源。
      await writeFile(pendingPath, "[]", "utf-8");
      console.log(`[creation-loop] director events injected: ${bookId} +${events.length} -> ${simDir}`);
    } catch (error) {
      console.warn(`[creation-loop] director event inject skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  /**
   * 七步编排阶段仿真配置(配置化):书级 algorithm_configs.json 的 stages 覆盖
   * → 缺省回退 rounds-config STAGE_PLATFORMS / STAGE_ROUNDS。
   * 返回 { platform, rounds, enabled }——平台经 getPlatformConfig 校验,
   * 非法值回退默认(避免配置写坏导致仿真崩)。roundsExplicit=用户在书级显式配了
   * 轮数——那是用户意志，增量仿真不再二次缩减。
   */
  const stageSimulationConfig = (config: ReturnType<typeof effectiveAlgorithmConfig>, stage: string) => {
    const fallbackPlatform = STAGE_PLATFORMS[stage as keyof typeof STAGE_PLATFORMS] ?? "twitter";
    const fallbackRounds = STAGE_ROUNDS[stage as keyof typeof STAGE_ROUNDS] ?? 1;
    const entry = config?.stages?.find(s => s.stage === stage);
    const roundsExplicit = Number.isInteger(entry?.rounds) && (entry?.rounds ?? 0) >= 0;
    return {
      platform: entry?.platform && getPlatformConfig(entry.platform) ? entry.platform : fallbackPlatform,
      rounds: roundsExplicit ? entry!.rounds! : fallbackRounds,
      roundsExplicit,
      enabled: simulationEnabled(config, stage),
      ...(config?.cast ? { cast: config.cast } : {}),
    };
  };
  const stagedSimConfigFor = async (bookId: string, stage: string) => {
    const raw = await readFile(join(state.bookDir(bookId), "story", "tianyan", "algorithm_configs.json"), "utf-8").catch(() => "");
    return stageSimulationConfig(effectiveAlgorithmConfig(raw), stage);
  };

  // 仿真设置卡(仿真实况面板 ⚙)：面向用户的旋钮子集——总开关(全部仿真阶段)、
  // 各阶段轮次/平台、参演名单 cast。写入书级 algorithm_configs.json（与天衍页
  // 全量编辑同一真相源），执行链 stagedSimConfigFor/仿真回调即时生效。
  const SIM_SETTINGS_STAGES = ["worldview", "outline", "chapterPlan", "volume", "chapterWrite", "simulate"] as const;
  app.get("/api/v1/tianyan/books/:bookId/simulation-settings", async (c) => {
    const bookId = c.req.param("bookId");
    if (await bookOwnerId(bookId) !== undefined && !await canWriteBook(bookId, (await identityOf(c)).userId))
      throw new ApiError(403, "NOT_YOUR_BOOK", "这不是你的书。");
    const raw = await readFile(join(state.bookDir(bookId), "story", "tianyan", "algorithm_configs.json"), "utf-8").catch(() => "");
    const config = effectiveAlgorithmConfig(raw);
    const enabled = simulationEnabled(config);
    const stages: Record<string, { platform: string; rounds: number; enabled: boolean }> = {};
    for (const stage of SIM_SETTINGS_STAGES) stages[stage] = stageSimulationConfig(config, stage);
    const roster = (await bookAgentCards(bookId).catch(() => [] as Array<Record<string, unknown>>))
      .map((card) => ({ name: String(card.name ?? ""), weight: cardWeight(card) }))
      .filter((entry) => entry.name);
    return c.json({ enabled, stages, cast: config?.cast ?? [], roster });
  });
  app.put("/api/v1/tianyan/books/:bookId/simulation-settings", async (c) => {
    const bookId = c.req.param("bookId");
    if (await bookOwnerId(bookId) !== undefined && !await canWriteBook(bookId, (await identityOf(c)).userId))
      throw new ApiError(403, "NOT_YOUR_BOOK", "这不是你的书。");
    const body = await c.req.json().catch(() => null) as {
      stage?: unknown; enabled?: unknown; rounds?: unknown; platform?: unknown; cast?: unknown;
    } | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_BODY", message: "请求体必须是配置对象。" }, 400);
    if (body.stage !== undefined && !(SIM_SETTINGS_STAGES as readonly unknown[]).includes(body.stage))
      return c.json({ error: "INVALID_BODY", message: "stage 必须是有效的仿真阶段。" }, 400);
    const targetStage = typeof body.stage === "string" ? body.stage : "chapterWrite";
    if (body.enabled !== undefined && typeof body.enabled !== "boolean")
      return c.json({ error: "INVALID_BODY", message: "enabled 必须是布尔值。" }, 400);
    if (body.rounds !== undefined && (!Number.isInteger(body.rounds) || (body.rounds as number) < 2 || (body.rounds as number) > 24))
      return c.json({ error: "INVALID_BODY", message: "rounds 必须是 2–24 的整数。" }, 400);
    if (body.platform !== undefined && (typeof body.platform !== "string" || !(STAGE_PLATFORM_OPTIONS as readonly string[]).includes(body.platform)))
      return c.json({ error: "INVALID_BODY", message: `platform 必须是 ${STAGE_PLATFORM_OPTIONS.join("/")}。` }, 400);
    if (body.cast !== undefined && (!Array.isArray(body.cast) || body.cast.some(n => typeof n !== "string" || !n.trim())))
      return c.json({ error: "INVALID_BODY", message: "cast 必须是智能体名数组。" }, 400);
    const file = join(state.bookDir(bookId), "story", "tianyan", "algorithm_configs.json");
    const config = { ...parseAlgorithmConfig(await readFile(file, "utf-8").catch(() => "")) ?? { platforms: [] as never[] } } as {
      platforms: unknown[]; stages?: Array<{ stage: string; platform?: string; rounds?: number; enabled?: boolean }>;
      market?: unknown; cast?: string[]; enabled?: boolean;
    };
    const stages = new Map<string, { stage: string; platform?: string; rounds?: number; enabled?: boolean }>(
      (config.stages ?? []).map((s) => [s.stage, { ...s }]),
    );
    // 总开关：全部仿真阶段同步开/关（关闭=后续写文跳过仿真，已有数据不动）。
    if (typeof body.enabled === "boolean") {
      config.enabled = body.enabled;
      for (const stage of SIM_SETTINGS_STAGES) {
        const entry = stages.get(stage) ?? { stage };
        entry.enabled = body.enabled;
        stages.set(stage, entry);
      }
    }
    // 未指定阶段的旧客户端仍然配置正文预演。
    if (Number.isInteger(body.rounds)) {
      const entry = stages.get(targetStage) ?? { stage: targetStage };
      entry.rounds = body.rounds as number;
      stages.set(targetStage, entry);
    }
    if (typeof body.platform === "string") {
      const entry = stages.get(targetStage) ?? { stage: targetStage };
      entry.platform = body.platform;
      stages.set(targetStage, entry);
    }
    // 参演名单：空数组 = 回到全员下场。
    if (Array.isArray(body.cast)) {
      const cast = [...new Set(body.cast.map(n => String(n).trim()).filter(Boolean))];
      config.cast = cast;
    }
    config.stages = [...stages.values()];
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, serializeAlgorithmConfig(config as never), "utf-8");
    return c.json({ ok: true });
  });

  /**
   * 延后流水线兜底:书缺 tianyanSimDir(延后流水线被服务重启中断/首跑失败)时
   * 补跑本体/图谱/画像并持久化 simDir——步骤仿真(pre*Simulation)以此为基础。
   * 世界模拟引擎必达:补跑失败抛错(步骤中断,用户可见错误)。
   */
  const ensureTianyanSimDir = async (bookId: string, seedText: string): Promise<string> => {
    const existing = await simDirForBook(bookId);
    if (existing) {
      /*
       * simDir 存在但**画像还没落库**(补跑中断在画像落盘前——旧代码只写 simDir;
       * 或建书流水线仍在画像生成中——simDir 已提前持久化):
       * 从已有 sim 产物(profiles)恢复画像落盘,不必重跑流水线。
       *
       * ⚠️ 判据从「agent_cards.json 在不在」换成「PG 名册里有没有」(Phase 1.5)。
       * 停写 JSON 之后那个文件恒不存在，再拿它当判据的话每次都会触发恢复流程
       * (最长轮询 10 分钟)。
       */
      const alreadyHasCast = await listBookCast(bookId)
        .then((cast) => cast.length > 0)
        .catch(() => false);
      if (!alreadyHasCast) {
        const simId = basename(existing); // simDir = .skoob/tianyan-runs/<simId>;simulation_id 与 simDir 同名
        // 流水线还在画像生成(profiles 未落盘):轮询等待就绪(30s × 20 = 最多 10 分钟),
        // 避免恢复分支读到空 profiles 或触发并行重跑流水线。
        const simProfilesDir = join(simulationProfilesDirectory(), simId);
        let profilesReady = false;
        for (let waited = 0; waited < 20; waited++) {
          if (existsSync(join(simProfilesDir, "twitter_profiles.json"))
            || existsSync(join(simProfilesDir, "reddit_profiles.json"))) {
            profilesReady = true;
            break;
          }
          console.log(`[creation-loop] waiting for pipeline profiles (${bookId} simId=${simId} ${waited * 30}s)`);
          await new Promise((resolve) => setTimeout(resolve, 30_000));
        }
        if (profilesReady) {
          try {
            const engine = await getTianyanEngine(bookId);
            const cfg = await state.loadBookConfig(bookId).catch(() => null) as { tianyanGraphId?: string } | null;
            if (cfg?.tianyanGraphId) {
              await persistDeferredPipelineProfiles(bookId, cfg.tianyanGraphId, { simulationId: simId, simDir: existing }, engine);
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[creation-loop] profiles recovery skipped: ${bookId} — ${message}`);
          }
          return existing;
        }
        // profiles 等待超时:simDir 是死引用(创建它的流水线被服务重启中断,
        // 永远不会完成)——清掉引用,走下方补跑(新建 simDir,不再死等)。
        console.warn(`[creation-loop] pipeline died before profiles (${bookId} simId=${simId}) — re-running pipeline`);
        await persistBookField(bookId, { tianyanSimDir: "" }).catch(() => undefined);
      } else {
        return existing;
      }
    }
    const engine = await getTianyanEngine(bookId);
    const cfg = await state.loadBookConfig(bookId).catch(() => null) as { tianyanGraphId?: string; genre?: string } | null;
    const graphId = cfg?.tianyanGraphId;
    if (!graphId) {
      throw new Error(`[creation-loop] tianyanGraphId missing for book ${bookId} — cannot recover simulation base.`);
    }
    const pipeline = await engine.creation.runInitialPipeline({
      bookId,
      seedText,
      requirement: `补跑延后流水线(服务重启/失败恢复):本体/图谱/画像——基于已确认世界观。${seedText.slice(0, 300)}`,
      existingGraphId: graphId,
      rounds: 0,
      platforms: ["twitter"],
      ...((cfg?.genre ?? "") ? { genreId: cfg.genre } : {}),
      // 画像逐条推送:生成一个推一个(聊天面板实时可见,不等全部完成)。
      onProfileBatch: (batch) => pushProfileMessage(bookId, (batch ?? []).map((b) => b as Record<string, unknown>)),
      // simDir 创建即持久化:后续步骤(补跑检查)复用,不并行重复流水线。
      onSimDirReady: (dir) => void persistBookField(bookId, { tianyanSimDir: dir }).catch(() => undefined),
    });
    // 画像落盘(PG 名册 + 图谱 + 消息推送)——pre*Simulation 从 PG 名册读智能体。
    await persistDeferredPipelineProfiles(bookId, graphId, pipeline, engine);
    console.log(`[creation-loop] deferred pipeline re-run (recovery): ${bookId} simDir=${pipeline.simDir}`);
    return pipeline.simDir;
  };

  /** 步骤仿真的 seedText(读源文件:世界观+大纲+卷纲——索引不嵌正文)。 */
  const simulationSeedForBook = async (bookId: string): Promise<string> => {
    const seed = await buildBookSeedText(bookId);
    if (seed) return seed;
    return readFile(join(state.bookDir(bookId), "story", "outline", "story_frame.md"), "utf-8").catch(() => "").then((s) => s.trim());
  };

  /** 智能体画像汇总卡去重:一本书只推一条「已生成 N 个智能体画像」文件链接卡。 */
  const pushedProfileSummaries = new Set<string>();

  /**
   * 画像汇总卡:生成过程不逐批刷屏,完成后只推一条「文件链接 + 总数」卡片,
   * 右侧核心文件区(agent_configs.md)看全量。chat 面板只占一条消息。
   */
  const pushProfileSummary = async (bookId: string): Promise<void> => {
    if (pushedProfileSummaries.has(bookId)) return;
    try {
      // 汇总卡的总数要和前端「角色」列表一致 —— 都读 PG 名册（Phase 1.4）。
      const records = await listBookCast(bookId).catch(() => []);
      const fromDb = records.length > 0
        ? records
        : await listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []);
      if (fromDb.length === 0) return;
      const cards = fromDb.map((a) => ({
        name: a.name, type: a.agentType, tier: a.tier, bio: a.bio,
        ...(a.profileExtra ?? {}),
        profileExtra: a.profileExtra,
        fieldStates: a.fieldStates, sourceAssetRefs: a.sourceAssetRefs, sourceRevision: a.sourceRevision,
        persona: a.persona, plot_weight: a.plotWeight,
      })) as Array<Record<string, unknown>>;
      pushedProfileSummaries.add(bookId);
      const profilesExec: CollectedToolExec = {
        id: `tianyan-profiles-summary-${bookId}`,
        tool: "tianyan_profiles",
        agent: "tianyan",
        label: `智能体画像·共${cards.length}个`,
        status: "completed",
        startedAt: Date.now(),
        completedAt: Date.now(),
        // agents 供折叠网格预览(截断 50 避免卡片过重);total 供文案显示真实总数。
        args: { agents: cards.slice(0, 50), total: cards.length },
      };
      const sessions = await listBookSessions(root, bookId);
      await Promise.all(sessions.map(async (session) => {
        try {
          await appendSessionMessagesUnlessDeleted(root, session.sessionId, [
            manualToolAssistantMessage(
              "",
              profilesExec,
              cachedConfig.llm.provider,
              cachedConfig.llm.model,
            ),
          ], "", manualToolAppendOptions(session.sessionKind ?? "book", profilesExec));
        } catch {
          // 单会话写失败不影响其他会话。
        }
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] profile summary push skipped: ${message}`);
    }
  };

  /**
   * 延后流水线画像落盘(agent_cards + 图谱 + 消息推送)——延后流水线完成与
   * 补跑(ensureTianyanSimDir)共用。pre*Simulation 从 agent_cards 读智能体,
   * 缺失则仿真无素材——落盘是仿真的前提。
   */
  const persistDeferredPipelineProfiles = async (
    bookId: string,
    graphId: string,
    pipeline: { readonly simulationId: string; readonly simDir: string },
    engine: TianyanEngine,
  ): Promise<void> => {
    const simProfilesDir = join(simulationProfilesDirectory(), pipeline.simulationId);
    const profilesPath = [
      join(simProfilesDir, "reddit_profiles.json"),
      join(simProfilesDir, "twitter_profiles.json"),
    ].find((p) => existsSync(p));
    if (!profilesPath) {
      // simDir 仍持久化(仿真的运行基础),画像缺失不影响后续补跑重试。
      await persistBookField(bookId, { tianyanSimDir: pipeline.simDir }).catch(() => undefined);
      console.warn(`[creation-loop] deferred pipeline profiles missing: ${bookId} (${pipeline.simulationId})`);
      return;
    }
    try {
      const profiles = JSON.parse(readFileSync(profilesPath, "utf-8")) as Array<Record<string, unknown>>;
      if (Array.isArray(profiles) && profiles.length > 0) {
        /*
         * Phase 1.5：画像直接进 PG，不再经 agent_cards.json 中转。
         *
         * 原来这里要把 JSON 读出来、按名字判重、拼一张卡塞进数组、整个写回。
         * 去重与「已有的不覆盖」现在都由 `upsertAgent` 在 SQL 里做
         * （冲突键 (origin,name)，传空不覆盖已有值）。
         */
        // Phase 1.5：同样不再写 agent_cards.json，画像直接进 PG（见下）。
        console.log(`[creation-loop] deferred pipeline: ${profiles.length} profiles for ${bookId}`);

        /*
         * 写进 PG 名册。
         *
         * ⚠️ 这条路**不走 upsertAgents**（它有自己的一套画像字段），所以单独写一次。
         * 早期这里漏掉过，后果是走延后流水线生成的那批画像在 PG 里是缺的，
         * 而剧场与前端读的正是 PG。
         */
        const writtenProfiles = new Map<string, Awaited<ReturnType<typeof upsertAgent>>>();
        await (async () => {
          try {
            for (const p of profiles) {
              const name = String(p.name ?? "").trim();
              if (!name) continue;
              const rec = await upsertAgent({
                name,
                origin: `book:${bookId}`,
                agentType: String(p.agent_type ?? p.type ?? ""),
                ...(typeof p.kind === "string" ? { kind: p.kind } : typeof p.source_entity_type === "string" ? { kind: p.source_entity_type } : {}),
                ...agentAssetMetadata(p),
                plotWeight: Number(p.plot_participation ?? 50),
                persona: String(p.persona ?? ""),
                bio: String(p.bio ?? ""),
                abilities: typeof p.abilities === "string" ? p.abilities : "",
                appearance: typeof p.appearance === "string" ? p.appearance : "",
                goal: typeof p.goal === "string" ? p.goal : "",
                conflict: typeof p.conflict === "string" ? p.conflict : "",
                relationships: typeof p.relationships === "string" ? p.relationships : "",
                growth: typeof p.growth === "string" ? p.growth : "",
                flowTags: Array.isArray(p.flow_tags) ? p.flow_tags.map(String) : [],
                fromTemplate: "tianyan",
                graphId,
              });
              await bindAgentToBook({ uid: rec.uid, bookId, role: "cast" });
              writtenProfiles.set(name, rec);
            }
            console.log(`[agents] PG 名册同步（延后流水线）：${bookId} ${profiles.length} 张`);
          } catch (error) {
            console.warn(`[agents] PG 名册同步失败：${(error as Error).message}`);
            throw error;
          }
        })();
        // 智能体配置落盘(书内核心文件区入口)——聊天面板「智能体配置」文件标签跳转此文件。
        await syncAgentConfigsMd(bookId);
        // 画像汇总卡:只推一条「文件链接 + 总数」(不再逐批刷屏)。
        await pushProfileSummary(bookId);
        // 画像写图谱(实体节点 SET persona/bio——对齐 MiroFish:节点=智能体数据)。
        for (const p of profiles) {
          const name = String(p.name ?? "").trim();
          const record = writtenProfiles.get(name);
          if (!record) continue;
          await engine.graphBuilder.writeAgentProfileToGraph(graphId, projectAgentRecordToGraph(record));
          invalidateProfileReads({ bookId, projection: 'graph' });
        }
        // 画像消息推送由 onProfile 逐条完成(生成一个推一个——不黑盒);
        // 此处不再批量推送(避免与逐条重复)。
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] profiles persist failed: ${message}`);
      throw error;
    }
    // simDir 持久化到书:后续步骤(pre*Simulation/planCycle)动态读取。
    await persistBookField(bookId, { tianyanSimDir: pipeline.simDir }).catch(() => undefined);
    console.log(`[creation-loop] deferred pipeline done: ontology+graph+profiles for ${bookId} simDir=${pipeline.simDir}`);
  };

  /** 画像逐批回调:不再逐批刷屏,只累计——最终由 pushProfileSummary 统一推
   * 一条汇总卡(文件链接 + 总数)。此函数保留以兼容各处 onProfileBatch 签名。 */
  const pushProfileMessage = (_bookId: string, _profiles: ReadonlyArray<Record<string, unknown>>): void => {
    // 有意空操作:逐批推送会让 104 个画像刷出 5 张卡,把世界观/大纲/正文主线顶下去。
  };

  // 仿真轮次推送:各步骤仿真(wonderwall 跑轮次)中有实质发言的轮次 →
  // tianyan_round 时间线卡片推送到会话(智能体评论/回帖/发帖实时可见)。
  // 之前只在建书流水线(onRoundAction)推送过;pre*Simulation 跑仿真时
  // 没有回调,智能体互动数据全程黑盒——用户看不到任何仿真过程。
  /**
   * scope 里的 runId 是**分场依据**:同一个步骤会跑很多场仿真(重铸/逐章预演),
   * 只带 stage 的话前端只能把它们铺成一条流——第 3 章的预演跟第 1 章的混在一起,
   * 还会冒出两个「第 0 轮」。runId 一场一个,前端据此分场留痕,新一场不覆盖旧一场。
   */
  const pushSimulationRound = async (
    bookId: string,
    round: number,
    actions: ReadonlyArray<Record<string, unknown>>,
    /* runId 必给：一次 runSimulation 就是一场仿真，也是群聊的标识。
       可选的话就得为「没有 runId」编一个合成键，那种数据不该再产生。 */
    scope: { stage?: string; runId: string; chapter?: number },
  ): Promise<void> => {
    const stage = scope.stage;
    try {
      // 只推有实质行为的动作(发帖/评论有内容)——无操作不推,避免刷屏。
      const speakingActions = (Array.isArray(actions) ? actions : [])
        .filter((a) => {
          const type = typeof a?.action_type === "string" ? a.action_type : "";
          if (!type || type === "do_nothing" || type === "like_post" || type === "like_comment" || type === "dislike_post" || type === "follow") return false;
          const args = (a?.action_args ?? {}) as Record<string, unknown>;
          return typeof args.content === "string" && args.content.trim().length > 0;
        })
        .map((a) => ({
          agent_name: a.agent_name,
          agent_uid: a.agent_uid,
          material: a.material,
          action_type: a.action_type,
          action_args: a.action_args,
          round,
          platform: a.platform,
        }));
      if (speakingActions.length === 0) return;
      /*
       * 写进 PG 聊天表 —— **一条发言一行**（Phase 2.2 已收口）。
       *
       * 早先这里还会把整轮打包成一张 `tianyan_dialogue` 工具卡，写回本书
       * **每一个**会话，好让前端读哪个会话都能拿到 —— 这本书 60 个会话就存
       * 60 份，实测同一轮放大了 34.5 倍。前端已改读 PG，那份双写去掉了。
       *
       * `source_ref` 仍是幂等锚点：同一轮重放不会写出第二份。
       */
      const roundRef = `tianyan-dialogue:${bookId}:${scope.runId}:${round}`;
      await (async () => {
        try {
          // 一次 runSimulation = 一个群。runId 由调用方必给（见签名）。
          const uid = `round:${scope.runId}`;
          const title = typeof scope.chapter === "number"
            ? `第 ${scope.chapter} 章 · 场景预演`
            : stage === "worldview" ? "世界观推演"
            : stage === "outline" ? "全书大纲推演"
            : stage === "chapter_plan" ? "卷纲推演"
            : "仿真推演";
          const session = await ensureChatSession({
            bookId,
            uid,
            kind: "round",
            title,
            ...(stage ? { stage } : {}),
            ...(typeof scope.chapter === "number" ? { chapter: scope.chapter } : {}),
            runId: scope.runId,
          });
          const messages = [];
          for (const [i, a] of speakingActions.entries()) {
            const args = (a.action_args ?? {}) as Record<string, unknown>;
            const content = typeof args.content === "string" ? args.content.trim() : "";
            if (!content) continue;
            messages.push({
              sessionId: session.id,
              senderKind: "agent" as const,
              senderName: String(a.agent_name ?? "?"),
              senderRef: String(a.agent_name ?? ""),
              content,
              action: String(a.action_type ?? ""),
              round,
              meta: { material: normalizeSimulationMaterial(a.material ?? args.performance, {
                dialogue: content, character: { name: String(a.agent_name ?? '?'), ...(typeof a.agent_uid === 'string' ? { uid: a.agent_uid } : {}) },
                source: { bookId, runId: scope.runId, round, ...(stage ? { stage } : {}),
                  ...(scope.chapter !== undefined ? { chapter: scope.chapter } : {}), ...(typeof a.platform === 'string' ? { platform: a.platform } : {}) },
              }) },
              // 幂等锚点：同一轮重放不写第二份
              sourceRef: `${roundRef}:${String(a.platform ?? "unknown")}#${i}`,
            });
          }
          await appendChatMessages(messages);
          /*
           * 只推「这一场有新东西了」，不推内容本身 —— 前端按 session uid 去 PG
           * 增量拉。事件里带内容就等于又存了一份真相源在消息通道里。
           */
          broadcast("chat:round", { bookId, sessionUid: uid, round });
        } catch (error) {
          throw error;
        }
      })();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`仿真轮次保存失败: ${message}`);
    }
  };

  /**
   * workflow 缺失时重建(服务重启中断 service.start——book.json 残留 pending 死锁,
   * 推进/确认时 status 抛错「workflow not found」):从 book.json 参数重新 start
   * + intent 自动确认 + advance 到世界观待确认。仿真 hooks 一并重新注册。
   */
  /*
   * 世界观确认后跑天衍流水线（本体 / 建图 / 画像）。
   *
   * 两条确认路径共用：人点确认走 SSE 的 loop_review 分支，全自动走
   * service.advance({autoReview:true}) —— 后者根本不经过 HTTP 处理器。
   * 这段逻辑原来内联在 loop_review 里，于是全自动模式一次都没跑过：
   * 《墟海灯塔》全自动跑到 chapter_plan 才发现没有画像、没有实体，
   * 死等十分钟后靠补跑兜底。副作用要挂在「事情发生」的地方，
   * 不是挂在「某一种触发方式」上。
   */
  const deferredPipelineInFlight = new Set<string>();
  const runDeferredTianyanPipeline = async (input: {
    readonly bookId: string;
    readonly loopId: string;
    readonly sessionId: string;
    /**
     * 世界观步骤的产出，直接当种子用。
     *
     * 不要指望这时候能从盘上读到 story_frame.md：确认与落盘是两件事，
     * 文件要等 foundation 物化那一步才写出来，比世界观确认晚得多。
     * 全自动模式实测就是这样——等十秒也等不到，整段静默跳过。
     * 而产出本来就在快照里，绕开磁盘。
     */
    readonly worldviewOutput?: Readonly<Record<string, unknown>> | null;
  }): Promise<void> => {
    const { bookId, loopId, sessionId } = input;
    const bookConfig = await state.loadBookConfig(bookId) as { creationLoop?: Partial<PersistedCreationLoop> };
    if (bookConfig?.creationLoop?.strategy === "fast") return;
    // 两条路可能对同一次确认各触发一次——跑一遍就够。
    if (deferredPipelineInFlight.has(bookId)) return;
    deferredPipelineInFlight.add(bookId);
    try {
                      try {
                        const engine = await getTianyanEngine(bookId);
                        const cfg = (await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
                        const tianyanGraphId = cfg?.tianyanGraphId;
                        if (!tianyanGraphId) {
                          // 静默跳过是这段代码的老毛病，别再加一处。
                          console.warn(`[creation-loop] 世界观已确认但 book.json 里没有 tianyanGraphId，延后流水线跳过：${bookId}`);
                        }
                        if (tianyanGraphId) {
                          // 延后流水线完整执行:本体生成(LLM)→ setOntology → addText
                          // (NER 实体 + HAS_ENTITY 边)→ 智能体画像生成 → agent_cards 写回。
                          // seedText 读源文件(世界观+大纲+卷纲);缺失时回退 story_frame.md。
                          /*
                           * 等世界观落盘。
                           *
                           * 确认与落盘不是同一件事：广播说「worldview 已确认」的时候，
                           * writeConfirmedOutputsToStory 还在异步写 story_frame.md。
                           * 人点确认那条路是先 await 落盘再走到这儿，所以从来没暴露；
                           * 全自动路径由广播触发，赶在写完之前——seedText 为空，
                           * 整段**静默跳过**，流水线一次都不跑，然后每个 chapter_plan
                           * 白等十分钟再靠补跑兜底。实测《铁线蕨纪年》就是这样。
                           */
                          /* 先用步骤产出拼种子——它一定在，且比磁盘早。 */
                          const fromOutput = ((): string => {
                            const o = input.worldviewOutput;
                            if (!o) return "";
                            const pick = (k: string): string => {
                              const v = o[k];
                              return typeof v === "string" && v.trim() ? v.trim() : "";
                            };
                            const parts = [
                              pick("storyFrame") && `## 世界观\n${pick("storyFrame")}`,
                              pick("worldSettings") && `## 世界设定\n${pick("worldSettings")}`,
                              pick("powerSystem") && `## 力量体系\n${pick("powerSystem")}`,
                              pick("coreConflict") && `## 核心冲突\n${pick("coreConflict")}`,
                            ].filter(Boolean);
                            return parts.join("\n\n");
                          })();
                          const readSeed = async (): Promise<string> => {
                            const frame = await readFile(
                              join(state.bookDir(bookId), "story", "outline", "story_frame.md"),
                              "utf-8",
                            ).catch(() => "");
                            return (await buildBookSeedText(bookId).catch(() => ""))
                              || (frame.trim() ? `## 世界观\n${frame}` : "");
                          };
                          let seedText = fromOutput || await readSeed();
                          if (!seedText) {
                            // 产出里没有、盘上也没有：给落盘留一点时间（人点确认那条路
                            // 是先 await 落盘再走到这儿的，可能刚写完）。
                            for (let waited = 0; !seedText && waited < 10; waited += 1) {
                              await new Promise((resolve) => setTimeout(resolve, 1_000));
                              seedText = await readSeed();
                            }
                          }
                          if (!seedText) {
                            // 静默跳过正是上一版的病，写出来。
                            console.warn(`[creation-loop] 世界观已确认但拿不到任何世界观文本，延后流水线跳过：${bookId}`);
                          }
                          if (seedText) {
                            // 统一设定入库:新拆书/新流派文件在此补全(幂等)。
                            // 拆书产物在 .skoob/skills 落盘后,本流程把它们注册为
                            // Setting 节点——查询/派生锚定同一底层,无需重启。
                            try {
                              await registerSettingsLibrary(
                                engine.graphBuilder,
                                root,
                                join(root, "packages", "core", "genres"),
                              );
                            } catch (settingsError) {
                              console.warn(`[creation-loop] settings library register skipped: ${(settingsError as Error).message}`);
                            }
                            // 书 → 所用设定补挂:新拆书/新增流派设定注册后,把该流派
                            // 全部设定挂到书(USES_SETTING)——「通过书查设定」保持最新。
                            if (tianyanGraphId && (cfg as { genre?: string } | null)?.genre) {
                              await engine.graphBuilder.linkBookGenreSettings(
                                tianyanGraphId,
                                (cfg as { genre?: string } | null)!.genre!,
                              );
                            }
                            // ③④页配的东西(主角名单/行为覆盖/算法/激活编排/母本模板)
                            // 从盘上重建后原样传进来——流水线延后执行,拿不到意图卡当时的闭包,
                            // 不重读就等于用户配了个寂寞。
                            const inputs = await loadTianyanPipelineInputs(
                              bookId, state, loadSelectedCreationTemplates, currentIdentity().userId,
                            );
                            // 天衍推演工具卡:卡跟着**真正跑流水线的地方**走。
                            // (以前开在意图卡确认处,可流水线延后后那里什么都不跑,
                            //  卡就永远转圈——用户以为卡死了。)
                            const simToolId = `tianyan-sim-${Date.now()}`;
                            const simStages = [
                              "①聚合世界观", "②本体生成", "③建图", "④智能体生成",
                              "⑤仿真初始化", "⑥聚合落库",
                            ];
                            const stageIndexOf = (stage: string): number =>
                              stage === "aggregate" ? 0 :
                              stage === "ontology" ? 1 :
                              stage === "graph" || stage === "graph-done" ? 2 :
                              stage === "agents" ? 3 :
                              stage === "prepare" ? 4 : 5;
                            broadcast("tool:start", {
                              sessionId: sessionId,
                              id: simToolId,
                              tool: "tianyan_simulation",
                              args: { label: "天衍推演(本体/建图/画像)" },
                              stages: simStages,
                              background: true,
                            });
                            console.log(`[creation-loop] deferred pipeline: running initial pipeline (ontology+graph+profiles) for ${bookId}`);
                            const pipeline = await engine.creation.runInitialPipeline({
                              bookId,
                              seedText,
                              requirement: `以已确认世界观为本体底座建图(实体/关系/画像):${seedText.slice(0, 300)}`,
                              existingGraphId: tianyanGraphId,
                              rounds: 0, // 建书只建本体/图谱/画像,不跑仿真轮次(各步仿真由 pre* hooks 负责)
                              platforms: ["twitter"],
                              ...(inputs.direction ? { direction: inputs.direction } : {}),
                              ...(inputs.coreProtagonists.length > 0 ? { coreProtagonists: inputs.coreProtagonists } : {}),
                              ...(inputs.behaviorOverrides.length > 0 ? { behaviorOverrides: inputs.behaviorOverrides } : {}),
                              ...(inputs.algorithmConfig ? { algorithmConfig: inputs.algorithmConfig } : {}),
                              ...(inputs.activationConfig ? { activationConfig: inputs.activationConfig } : {}),
                              ...(inputs.templateConfig ? { templateConfig: inputs.templateConfig } : {}),
                              // 流派 id:派生智能体时读流派设定(境界体系/组织称谓按设定走)。
                              // 从书配置读 genre(中文流派名→loadGenre 中文匹配)。
                              ...(((cfg as { genre?: string } | null)?.genre ?? "") ? { genreId: (cfg as { genre?: string } | null)!.genre } : {}),
                              // 画像逐条推送:生成一个推一个(聊天面板实时可见,不等全部完成)。
                              onProfileBatch: (batch) => pushProfileMessage(bookId, (batch ?? []).map((b) => b as Record<string, unknown>)),
                              // simDir 创建即持久化:后续步骤(补跑检查)复用,不并行重复流水线。
                              onSimDirReady: (dir) => void persistBookField(bookId, { tianyanSimDir: dir }).catch(() => undefined),
                              // 前端图谱实时更新:graph-done 后广播 tianyan:graph(实体数据)
                              // + tianyan:pipeline-progress(阶段进度)。不广播则前端图谱区
                              // 永远空白(前端依赖 SSE 事件或刷新兜底,不轮询)。
                              onStage: (progress) => {
                                if (progress.stage === "graph-done" && progress.graphId) {
                                  void engine.graphBuilder.getGraphData(progress.graphId)
                                    .then((data) => {
                                      const nodes = Array.isArray((data as { nodes?: unknown }).nodes)
                                        ? (data as { nodes: unknown[] }).nodes : [];
                                      const edges = Array.isArray((data as { edges?: unknown }).edges)
                                        ? (data as { edges: unknown[] }).edges : [];
                                      broadcast("tianyan:graph", { graphId: progress.graphId, nodes, edges });
                                      // 建图规模留一条聊天消息:工具卡只亮阶段,不带数字;
                                      // 「0 节点」是最常见的静默失败,得让用户一眼看见。
                                      const graphExec: CollectedToolExec = {
                                        id: `tianyan-step-${Date.now()}-graph`,
                                        tool: "tianyan_step",
                                        agent: "tianyan",
                                        label: "天衍推演·③建图",
                                        status: "completed",
                                        startedAt: Date.now(),
                                        completedAt: Date.now(),
                                      };
                                      void appendSessionMessagesUnlessDeleted(root, sessionId, [
                                        manualToolAssistantMessage(
                                          `③建图完成：图谱 ${nodes.length} 节点 / ${edges.length} 边（实体与关系向量化索引就绪）`,
                                          graphExec,
                                          cachedConfig.llm.provider,
                                          cachedConfig.llm.model,
                                        ),
                                      ], "", manualToolAppendOptions("book-create", graphExec)).catch(() => undefined);
                                    })
                                    .catch(() => undefined);
                                }
                                broadcast("tianyan:pipeline-progress", {
                                  bookId: bookId,
                                  stage: progress.stage,
                                  ...(progress.graphId ? { graphId: progress.graphId } : {}),
                                });
                                broadcast("tool:progress", {
                                  sessionId: sessionId,
                                  id: simToolId,
                                  stageIndex: stageIndexOf(progress.stage),
                                });
                              },
                            });
                            broadcast("tool:end", {
                              sessionId: sessionId,
                              id: simToolId,
                              result: `天衍推演完成:本体 + 图谱 + 智能体画像已落库(graphId=${pipeline.graphId})。`,
                            });
                            // 画像落盘(agent_cards + 图谱 + 消息推送) + simDir 持久化——
                            // 延后流水线与补跑(ensureTianyanSimDir)共用同一实现。
                            await persistDeferredPipelineProfiles(bookId, tianyanGraphId, pipeline, engine);
                            // 本体/项目配置落盘(与 create_book 非延后路径一致):延后流水线
                            // 此前只落画像,漏了 ontology.md/project_config.md,导致天衍页
                            // ②本体/①项目配置空白。agent_configs.md 已由 syncAgentConfigsMd
                            // 落盘(含合并去重),这里跳过避免覆盖。
                            try {
                              const cfgFull = (await state.loadBookConfig(bookId).catch(() => null)) as {
                                title?: string; genre?: string; platform?: string;
                                targetChapters?: number; chapterWordCount?: number; language?: string;
                              } | null;
                              const deferredConfig = buildTianyanConfigFiles({
                                ontology: pipeline.ontology as unknown as Parameters<typeof buildTianyanConfigFiles>[0]["ontology"],
                                project: {
                                  title: cfgFull?.title ?? bookId,
                                  genre: cfgFull?.genre,
                                  platform: cfgFull?.platform,
                                  targetChapters: cfgFull?.targetChapters,
                                  chapterWordCount: cfgFull?.chapterWordCount,
                                  language: cfgFull?.language,
                                },
                                agents: Array.isArray(pipeline.trajectory.agent_configs)
                                  ? (pipeline.trajectory.agent_configs as Array<Record<string, unknown>>)
                                  : [],
                              });
                              const storyDirCfg = join(state.bookDir(bookId), "story");
                              for (const f of deferredConfig) {
                                if (f.file === "tianyan/agent_configs.md") continue;
                                const target = join(storyDirCfg, f.file);
                                await mkdir(dirname(target), { recursive: true });
                                await writeFile(target, f.content, "utf-8");
                              }
                              console.log(`[creation-loop] deferred config files written for ${bookId}`);
                            } catch (configErr) {
                              console.warn(`[creation-loop] deferred config files skipped: ${configErr instanceof Error ? configErr.message : String(configErr)}`);
                            }
                          }
                          // 世界观/角色结构化实体已由 upsertAgents 落卡(不再正则提取)。
                        }
                      } catch (error) {
                        // 流水线挂了不能只写日志:没有本体/图谱/画像,后面大纲/角色的
                        // NER 增强全部断链——书照样写完,但是一本没有底座的空壳。
                        // 落盘 + 广播,让用户看得见并能重试,不静默降级。
                        const message = error instanceof Error ? error.message : String(error);
                        console.error(`[creation-loop] deferred tianyan pipeline FAILED (no fallback): ${message}`);
                        await persistCreationLoop(bookId, {
                          pipelineState: "error",
                          error: `天衍推演失败：${message}`,
                        }).catch(() => undefined);
                        broadcast("creation-loop:error", {
                          bookId: bookId, loopId, error: `天衍推演失败：${message}`,
                        });
                      }
    } finally {
      deferredPipelineInFlight.delete(bookId);
    }
  };

  const ensureLoopWorkflow = async (bookId: string, loopId: string, view?: WorkflowSnapshotOptions["view"]): Promise<WorkflowSnapshot> => {
    const readStatus = () => view
      ? creationLoopRuntime.service.status(loopId, { view })
      : creationLoopRuntime.service.status(loopId);
    const simulationHooks = {
      preOutlineSimulation,
      preVolumeSimulation,
      postStepSimulation,
      preChapterSimulation,
    };
    const loadAuthorizedBook = async (requireConfirmedLoop: boolean) => {
      const ownerId = currentIdentity().userId;
      if (!ownerId || !await canWriteBook(bookId, ownerId)) {
        throw new ApiError(403, "NOT_YOUR_BOOK", "无权恢复这本书的创作任务。");
      }
      const cfg = (await state.loadBookConfig(bookId).catch(() => null) ?? {}) as Record<string, unknown>;
      const loop = (cfg.creationLoop ?? {}) as Record<string, unknown>;
      if (loop.loopId !== loopId || (requireConfirmedLoop && loop.status === "pending")) {
        throw new Error("创作任务尚未确认或任务标识不匹配。");
      }
      const isSimulate = loop.strategy === "simulate" || (requireConfirmedLoop && loop.strategy !== "fast");
      if (isSimulate && !await featureAllowedInContext("novel.simulate")) {
        throw new ApiError(403, "MEMBER_REQUIRED", "恢复仿真模拟需要会员权益，请在原账户中继续。");
      }
      return { ownerId, cfg, loop };
    };
    // Verify the persisted book-loop binding and authorize before reading a live snapshot.
    await loadAuthorizedBook(false);
    try {
      const snapshot = await readStatus();
      // 注册表是内存态；服务重启后丢失时，仅在属主和仿真权益确认后重新挂载。
      registerSimulationHooks(bookId, simulationHooks);
      return snapshot;
    } catch (error) {
      if (!(error instanceof Error) || !/Workflow.*not found/.test(error.message)) throw error;
    }
    // 缺失流只有已确认 loop 才能恢复；属主和 simulate 权益必须先于锁和 hooks。
    await loadAuthorizedBook(true);
    const initialization = await claimGeneralCreationExecution(loopId);
    if (!initialization) throw new ApiError(409, "CREATION_INITIALIZING", "创作初始化仍在执行，请稍后查询进度。");
    let canPersistRecoveryError = false;
    try {
      const authorization = await loadAuthorizedBook(true);
      // 获取跨进程锁后再查一次，防止另一请求刚完成初始化。
      try {
        const snapshot = await readStatus();
        registerSimulationHooks(bookId, simulationHooks);
        return snapshot;
      }
      catch (error) {
        if (!(error instanceof Error) || !/Workflow.*not found/.test(error.message)) throw error;
      }
      console.warn(`[creation-loop] workflow missing (${loopId}) — rebuilding from book config: ${bookId}`);
      const { ownerId, cfg, loop } = authorization;
      if (loop.status === "starting" && cfg.generalAgentOrigin) throw new Error("请在原任务中继续已确认的创作初始化。");
      canPersistRecoveryError = true;
      // 沿用正常创作的 resolveCreationLLM：当前请求选择优先，否则读取用户当前配置。
      // BackgroundQueue 会保留请求上下文；恢复不要求历史模型，也不复活旧书模型绑定。
      const hasPersistedApprovalPolicy = loop.approvalPolicy === "auto" || loop.approvalPolicy === "review";
      const savedAutoRun = hasPersistedApprovalPolicy ? false : await readAutoRun(ownerId, bookId);
      const approvalPolicy = loop.approvalPolicy === "auto" || savedAutoRun ? "auto" : "review";
      if (!hasPersistedApprovalPolicy) {
        console.warn(`[creation-loop] legacy approval policy missing (${loopId}); ${savedAutoRun ? "preserving the saved per-book auto-run preference" : "recovery uses review gate"}`);
      }
      const savedTemplateIds = Array.isArray(cfg.templateIds) ? cfg.templateIds.filter((id): id is string => typeof id === "string") : [];
      if (loop.strategy !== "fast" && !cfg.tianyanGraphId) {
        const engine = await getTianyanEngine(bookId);
        // 崩溃可能发生在保存 starting 后、建图前；只补缺失骨架，不覆盖已有图数据。
        await engine.neo4j.executeWrite(
          `MERGE (g:Graph {graph_id:$bookId})
           ON CREATE SET g.id=$bookId, g.book_id=$bookId, g.name=$name, g.created_at=datetime()
           MERGE (g)-[:HAS_ENTITY]->(r:Book {book_id:$bookId})
           ON CREATE SET r.name=$title, r.created_at=datetime()`,
          { bookId, name: `novel-${bookId}`, title: String(cfg.title ?? bookId) },
        );
        await updateBookFieldStrict(bookId, { tianyanGraphId: bookId });
        cfg.tianyanGraphId = bookId;
      }
      // 核心拆书资料由 foundation 的模板装配统一读取；不再额外加载整图。
      const templateIds = await prepareCreationTemplates(bookId, savedTemplateIds, true);
      initialization.signal.throwIfAborted();
      registerSimulationHooks(bookId, simulationHooks);
      const created = await creationLoopRuntime.service.start({
        loopId,
        bookId,
        thinking: requestThinkingOverride() ?? (typeof loop.thinking === "boolean" ? loop.thinking : undefined),
        platform: (cfg.platform as "qidian" | "tomato" | "feilu" | "other" | undefined) ?? "qidian",
        language: (cfg.language as "zh" | "en" | undefined) ?? "zh",
        inspiration: String(loop.instruction ?? ""),
        genreId: String(cfg.genre ?? "其他"),
        style: "克制、具象",
        templateIds,
        promptRefs: selectedPromptReferences(Array.isArray(loop.promptRefs) ? loop.promptRefs : []),
        targetChapters: Number(cfg.targetChapters ?? 500),
        chapterWordCount: Number(cfg.chapterWordCount ?? 2_000),
        approvalPolicy,
        // 落盘过的策略只有 fast / simulate 两种；读到别的一律按 simulate 重建。
        strategy: loop.strategy === "fast" ? "fast" : "simulate",
        intentCard: { title: String(cfg.title ?? bookId), instruction: String(loop.instruction ?? "") },
        ...((cfg.tianyanGraphId as string | undefined) ? { tianyanGraphId: cfg.tianyanGraphId as string } : {}),
        ...((cfg.tianyanSimDir as string | undefined) ? { tianyanSimDir: cfg.tianyanSimDir as string } : {}),
      });
      // 恢复与首次确认一样交给后台，GET 不等待模型或全自动长链。
      const refs = selectedPromptReferences(Array.isArray(loop.promptRefs) ? loop.promptRefs : []);
      void backgroundQueue.run(() => withPromptContext({ bookId, refs }, async () => {
        let advanced = await creationLoopRuntime.service.advance(loopId);
        if (advanced.currentStepId === "intent" && advanced.status === "awaiting_review") {
          advanced = await creationLoopRuntime.service.review(loopId, "intent", {
            decision: "confirm",
            ...(typeof cfg.title === "string" && cfg.title.trim() ? { feedback: cfg.title.trim() } : {}),
          });
          advanced = await creationLoopRuntime.service.advance(loopId, { autoReview: () => readAutoRun(ownerId, bookId) });
        }
        await persistCreationLoop(bookId, {
          status: normalizePersistedLoopStatus(advanced.status), pipelineState: "done", error: undefined,
          initializationModelPending: false, service: undefined, model: undefined,
        });
        loopStatusBroadcast("creation-loop:advanced", { bookId, loopId, snapshot: advanced, status: advanced.status, currentStepId: advanced.currentStepId });
      })).catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        await persistCreationLoop(bookId, { status: "error", error: message })
          .catch((persistError: unknown) => console.error("[creation-loop] recovery error persistence failed", persistError));
        broadcast("creation-loop:error", { bookId, loopId, error: message });
      });
      return created;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (canPersistRecoveryError && !(error instanceof ApiError && error.status === 403)) {
        await persistCreationLoop(bookId, { error: message }).catch(() => undefined);
      }
      throw error;
    } finally {
      await initialization.release();
    }
  };

  /** 智能体清单 → agent_configs.md(书内核心文件区入口):从 PG 名册生成,
   * 所有写卡路径(流水线/文本提取/图谱提取)共用——聊天面板文件标签跳转此文件。 */
  const syncAgentConfigsMd = async (bookId: string): Promise<void> => {
    try {
      // 读 PG 名册（Phase 1.4）：这份 md 是给人看的快照，源头必须和前端/仿真读的是同一处，
      // 否则「文件里写的」和「页面上显示的」会不一致。
      const records = await listBookCast(bookId).catch(() => []);
      const fromDb = records.length > 0
        ? records
        : await listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []);
      if (fromDb.length === 0) return;
      const cards: ReadonlyArray<Record<string, unknown>> = fromDb.map((a) => ({
        name: a.name, type: a.agentType, tier: a.tier, goal: a.goal,
        bio: a.bio, persona: a.persona, plot_weight: a.plotWeight, flow_tags: [...a.flowTags],
      }));
      // 智能体配置表格(中文字段别名)——每行一个智能体,详情进智能体。
      const cell = (v: unknown): string => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
      const typeLabelOf = (c: Record<string, unknown>): string => agentTypeLabel(cardType(c));
      const tierLabelOf = (c: Record<string, unknown>): string => String(c.tier ?? "") === "major" ? "主要" : String(c.tier ?? "") === "minor" ? "次要" : "";
      const tagsOf = (c: Record<string, unknown>): string => Array.isArray(c.flow_tags) ? c.flow_tags.map(String).join("、") : "";
      const rows = cards.map((c) => {
        const cols = [cell(c.name), typeLabelOf(c), tierLabelOf(c), cell(c.goal), cell(c.bio), cell(c.persona), cell(cardWeight(c)), tagsOf(c)];
        return `| ${cols.join(" | ")} |`;
      });
      await writeFile(join(state.bookDir(bookId), "story", "tianyan", "agent_configs.md"), [
        "# 智能体配置(天衍推演)",
        "",
        "| 名字 | 分类 | 档位 | 目标 | 简介 | 人设 | 剧情参与 | 流派标签 |",
        "|---|---|---|---|---|---|---|---|",
        ...rows,
        "",
        "> 详情(外貌/能力/背景/成长/关系)见各智能体文件(story/roles/)。",
      ].join("\n"), "utf-8");
      invalidateProfileReads({ bookId, projection: 'snapshot' });
    } catch {
      // 落盘失败不阻塞。
    }
  };

  // 仿真失败统一包装:把真实原因(如 runSimulation 的 message / 底层异常)带步骤
  // 上下文抛给上层——步骤中断 + novel_loop_error 推给用户(不能吞错返回空串,
  // 否则用户只看到「produced no material」而不知道真实原因)。
  const simFailError = (stepLabel: string, error: unknown): Error => {
    const raw = error instanceof Error ? error.message : String(error);
    const message = raw.replace(new RegExp(`^${stepLabel}失败[:：]?\\s*`), "");
    return new Error(`${stepLabel}失败: ${message}`);
  };

  // B 大纲前轻仿真:用世界观智能体(PG 名册)跑几轮 wonderwall → 冲突/事件素材摘要,
  // 注入大纲骨架 prompt(演化依据)。失败/无智能体返回空串(骨架仍按世界观核心冲突生成)。
  const preOutlineSimulation = async (input: {
    checkpointKey?: string;
    bookId: string;
    signal?: AbortSignal;
    simDir: string;
    genre: string;
    instruction: string;
  }): Promise<string> => {
    try {
      // 阶段仿真配置(平台/轮次/开关)——天衍页算法配置可覆盖。
      const simCfg = await stagedSimConfigFor(input.bookId, "outline");
      if (!simCfg.enabled) {
        throw new SimulationDisabledError(`大纲前仿真已停用(天衍页算法配置) for book ${input.bookId}`);
      }
      // 仿真读取本次执行的临时模型；未临时选择时读取用户数据库默认。
      const engine = await getTianyanEngine(input.bookId);
      // 图谱闭环(写入 + 读取注入)——大纲前仿真的发帖/回帖/互动沉淀为图谱记忆。
      const graphCallbacks = createGraphCallbacks(input.bookId, { signal: input.signal, participants: () => agentConfigs, runId: () => outlineRunId });
      // 延后流水线产物在 start 之后产生(input.tianyanSimDir 恒为空):
      // simDir 从 book.json 动态读取(世界观确认后流水线持久化 tianyanSimDir)。
      // simDir 兜底:书缺 simDir(延后流水线中断/失败)时补跑本体/图谱/画像——
      // 世界模拟引擎必达(仿真素材是下一步内容的前提)。补跑**必须先于**名册
      // 读取——否则 agent_cards 缺失时直接 return 空,补跑永远没机会执行。
      const effectiveSimDir = input.simDir || await ensureTianyanSimDir(input.bookId, await simulationSeedForBook(input.bookId));

      /*
       * 仿真的智能体名单 —— **真相源已切到 PG**（Phase 1.4）。
       *
       * 原来读 books/<id>/story/tianyan/agent_cards.json。切过来之后，
       * 通过 agent_book 挂进这本书的角色（跨书复用的、用户自己的化身）也会
       * 一起上场，而 JSON 里永远只有天衍为这本书生成的那批。
       *
       * 名单为空仍然照旧 return ""（= 这一步不跑仿真）。上面的 simDir 补跑
       * 必须先于这里，否则名册缺失时直接返回，补跑永远没机会执行。
       */
      const cast = await listBookCast(input.bookId).catch(() => []);
      const records = cast.length > 0
        ? cast
        : await listAgents({ origin: `book:${input.bookId}`, limit: 500 }).catch(() => []);
      if (records.length === 0) return "";
      /*
       * 名单太少就别跑仿真。
       *
       * 一两个智能体推不出东西：它们没有对手，只能自说自话。而这些话会
       * 原样写进剧场群聊、再喂给大纲与正文，看起来像「角色在互动」，
       * 其实是一个人在自言自语。实测《盐骨之城》就是这样：图谱里三十个
       * 角色，名册里一个，群里几乎全是读者化身在发言。
       *
       * 宁可这一步不跑，也不要拿这种素材往下走——它会一路污染大纲、
       * 正文和之后凝练出来的影游。
       */
      if (records.length < 2) {
        console.warn(`[creation-loop] 出场名单只有 ${records.length} 个智能体，跳过本步仿真（不足以推演，且会退化成引擎默认账号）：${input.bookId}`);
        return "";
      }
      const simConsensus = await readWorldConsensus(input.bookId).catch(() => "");
      const sim = resolveIncrementalSimRounds(input.bookId, "outline", simCfg, simConsensus);
      const guidance = [precedentBlockOf(simConsensus), ...(sim.incremental ? [incrementalGuidanceNote] : []), await buildBookSeedText(input.bookId, 3000)].filter(Boolean).join("\n\n");
      const agentConfigs = records.map((rec, index) => ({
        agent_id: index,
        agent_uid: rec.uid,
        name: rec.name || `Agent_${index}`,
        username: `agent_${index}`,
        description: rec.bio,
        user_char: [
          rec.persona,
          rec.goal ? `目标：${rec.goal}` : "",
          rec.conflict ? `冲突：${rec.conflict}` : "",
          rec.abilities ? `能力与资源：${rec.abilities}` : "",
          rec.relationships ? `关系：${rec.relationships}` : "",
        ].filter(Boolean).join("\n"),
        // 字段名是 wonderwall 仿真配置的格式（投影目标），取值走规范口径。
        agent_type: rec.agentType,
        plot_participation: rec.plotWeight,
        // 角色自己的记忆与手段（历次仿真沉淀）：进 system 稳定前缀，一场内不变。
        memory_digest: simAgentMemory(rec),
      }));
      // 本书在场的个人智能体（书主化身 + 绑定进来的化身）：和书中角色同等待遇，带记忆进场、场后同样沉淀。
      agentConfigs.push(...await bookAvatarSimConfigs(input.bookId, agentConfigs.length, agentConfigs.map(ac => ac.name)));
      const outlineSimDir = creationSimulationDir(input.bookId, "outline");
      // 重试保留完整轮次检查点；引擎按输入指纹恢复平台与记忆。
      mkdirSync(outlineSimDir, { recursive: true });
      // 导演事件注入(作者提交的剧情事件——进入本轮仿真观察)。
      await injectDirectorEvents(input.bookId, outlineSimDir);
      // 共享记忆池恢复：优先复用已从统一记忆中枢（book/main）读取的世界推演定论与前情，
      // 仅历史旧图谱无记录时回退读取 Neo4j Entity.memory。
      let sharedMemory: string[] = [];
      try {
        if (simConsensus.trim()) {
          sharedMemory = simConsensus.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-40);
        } else {
          const engine = await getTianyanEngine();
          const cfg = (await state.loadBookConfig(input.bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
          if (cfg?.tianyanGraphId) {
            sharedMemory = [...(await engine.graphBuilder.listAgentMemories(cfg.tianyanGraphId, 400))];
          }
        }
      } catch {
      }
      // simulationId 同时当 runId 用——一场仿真一个,前端据此分场留痕。
      const outlineRunId = `outline_${Date.now()}`;
      // 运行先登记（带主人），产物跑完再收档——没有归属的运行等于人人可读。
      await beginTianyanRun({ runId: outlineRunId, ownerUserId: currentIdentity().userId, bookId: input.bookId, stage: "outline" })
        .catch(() => undefined);
      const result = await engine.wonderwall.runSimulation({
        signal: input.signal,
        ...(sharedMemory.length > 0 ? { initialSharedMemory: sharedMemory } : {}),
        bookId: input.bookId,
        simulationId: outlineRunId,
        materialContext: { stage: "outline" },
        checkpointKey: input.checkpointKey,
        simulationDir: outlineSimDir,
        checkpointBookId: (await readBookExecutionTransfer(input.bookId))?.bookId ?? input.bookId,
        agentConfigs,
        simulationRequirement: `大纲前推演(基于世界观智能体):推演核心冲突走向,产出冲突演化/事件/势力动向素材,供大纲骨架设计参考。${String(input.instruction ?? "").slice(0, 300)}`,
        ...(guidance.trim() ? { simulationGuidance: guidance.trim().slice(0, 4000) } : {}),
        platforms: [simCfg.platform],
        roundsPerPlatform: sim.rounds,
        // 图谱闭环:每轮动作写图谱(SimEvent/关系/记忆) + 图谱状态注入 agent 观察。
        graphRecorder: graphCallbacks.graphRecorder,
        graphReader: graphCallbacks.graphReader,
        // 智能体互动实时推送:有实质发言的轮次 → tianyan_round 时间线卡片。
        onRoundActions: (round, actions) => pushSimulationRound(input.bookId, round, actions as ReadonlyArray<Record<string, unknown>>, { stage: "outline", runId: outlineRunId }),
      });
      await recordTianyanRun({ runId: outlineRunId, bookId: input.bookId, stage: "outline",
        simDir: outlineSimDir, ok: result.success });
      // 仿真执行失败:抛真实错误中断步骤(不是吞掉返回空)——错误经 workflow
      // 广播 novel_loop_error 推给用户(真实原因 + 重试按钮)。
      if (!result.success) {
        throw simFailError("大纲前仿真", result.message);
      }
      if (result.success) {
        // 行为素材从 events.jsonl 读(agent_decision 事件的 parsed_action——逐轮真实
        // 发言;trajectory.json 是聚合视图,部分运行无 actions 字段)。
        const eventsPath = join(outlineSimDir, "events.jsonl");
        if (existsSync(eventsPath)) {
          const lines = readFileSync(eventsPath, "utf-8").trim().split("\n");
          const speaking: Array<{ round: string; agent: string; content: string }> = [];
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const ev = JSON.parse(line) as {
                agent_name?: string;
                data?: { parsed_action?: { action_type?: string; action_args?: Record<string, unknown> } | null };
              };
              const pa = ev.data?.parsed_action;
              const content = String((pa?.action_args as Record<string, unknown> | undefined)?.content ?? "").trim();
              if (pa?.action_type && pa.action_type !== "do_nothing" && content) {
                speaking.push({ round: "?", agent: String(ev.agent_name ?? "?"), content });
              }
            } catch {
              // 单行解析失败跳过。
            }
          }
          if (speaking.length > 0) {
            const outlineDigest = await digestSimulationSpeech("outline", `大纲前推演(${sim.rounds}轮智能体仿真·推演精华)`, speaking, { signal: input.signal });
            const outlineSummary = [outlineDigest.markdown, ...withUndercurrent(outlineSimDir)].join("\n");
            // 仿真摘要落盘(大纲 review 时注入 preOutlineSummary——骨架后修正)。
            try {
              const summaryPath = join(outlineSimDir, "outline-sim-summary.md");
              await writeFile(summaryPath, outlineSummary, "utf-8");
            } catch {
            }
            // 仿真产物提取(伏笔 + 推演路径)——merge 进书级 trajectory.json,
            // 大纲/卷纲/正文 prompt 经 renderTianyanContext 自动消费。
            try {
              const gateway = await creationGateway();
              const spoken = speaking.map((s) => ({ agent: s.agent, content: s.content }));
              const [foreshadows, outlinePaths] = await Promise.all([
                extractForeshadows(gateway, spoken, TIANYAN_ROUNDS.staged.outline, outlineSummary),
                harvestOutlinePaths(gateway, spoken, outlineSummary),
              ]);
              if (foreshadows.length > 0 || outlinePaths.length > 0) {
                mergeArtifactsIntoTrajectory(effectiveSimDir, {
                  ...(foreshadows.length > 0 ? { foreshadows } : {}),
                  ...(outlinePaths.length > 0 ? { outlinePaths } : {}),
                });
                console.log(`[creation-loop] outline sim artifacts: ${foreshadows.length} foreshadows, ${outlinePaths.length} paths -> trajectory for ${input.bookId}`);
              }
            } catch (artifactError) {
              console.warn(`[creation-loop] outline sim artifact extraction skipped: ${artifactError instanceof Error ? artifactError.message : String(artifactError)}`);
            }
            return outlineSummary;
          }
        }
      }
    } catch (error) {
      if (error instanceof SimulationDisabledError) throw error;
      // 仿真异常不吞:抛给 workflow → 步骤中断 + 错误推给用户(真实原因)。
      console.error(`[creation-loop] outline pre-simulation FAILED: ${(error as Error).message}`);
      throw simFailError("大纲前仿真", error);
    }
    return "";
  };

  // B2 卷纲前仿真:骨架生成后——先从骨架文本提取新智能体(同步,骨架人物/势力进 agent_cards),
  // 再跑几轮 wonderwall → 素材摘要注入卷纲详纲 prompt(演化依据)。
  const preVolumeSimulation = async (input: {
    bookId: string;
    signal?: AbortSignal;
    simDir: string;
    genre: string;
    skeletonText: string;
  }): Promise<string> => {
    try {
      // 阶段仿真配置(平台/轮次/开关)——天衍页算法配置可覆盖。
      const simCfg = await stagedSimConfigFor(input.bookId, "chapterPlan");
      if (!simCfg.enabled) {
        throw new SimulationDisabledError(`卷纲前仿真已停用(天衍页算法配置) for book ${input.bookId}`);
      }
      // 0. simDir 兜底(延后流水线中断/失败时补跑本体/图谱/画像)——必须先于
      // 名册读取,否则名册为空时直接 return 空,补跑永远没机会执行。
      await ensureTianyanSimDir(input.bookId, await simulationSeedForBook(input.bookId));
      /*
       * 1. PG 名册 → wonderwall 轻仿真（Phase 1.4/1.5：原来读 agent_cards.json）。
       *    与大纲前仿真同一条读法：先按 agent_book 绑定查（含跨书复用与用户化身），
       *    空了再按 origin 兜一次。
       */
      const volCast = await listBookCast(input.bookId).catch(() => []);
      const volRecords = volCast.length > 0
        ? volCast
        : await listAgents({ origin: `book:${input.bookId}`, limit: 500 }).catch(() => []);
      if (volRecords.length === 0) return "";
      const simConsensus = await readWorldConsensus(input.bookId).catch(() => "");
      const sim = resolveIncrementalSimRounds(input.bookId, "chapterPlan", simCfg, simConsensus);
      const guidance = [precedentBlockOf(simConsensus), ...(sim.incremental ? [incrementalGuidanceNote] : []), await buildBookSeedText(input.bookId, 3000)].filter(Boolean).join("\n\n");
      const agentConfigs = volRecords.map((rec, index) => ({
        agent_id: index,
        agent_uid: rec.uid,
        name: rec.name || `Agent_${index}`,
        username: `agent_${index}`,
        description: rec.bio,
        user_char: [
          rec.persona,
          rec.goal ? `目标：${rec.goal}` : "",
          rec.conflict ? `冲突：${rec.conflict}` : "",
          rec.abilities ? `能力与资源：${rec.abilities}` : "",
          rec.relationships ? `关系：${rec.relationships}` : "",
        ].filter(Boolean).join("\n"),
        // 字段名是 wonderwall 仿真配置的格式（投影目标），取值走规范口径。
        agent_type: rec.agentType,
        plot_participation: rec.plotWeight,
        // 角色自己的记忆与手段（历次仿真沉淀）：进 system 稳定前缀，一场内不变。
        memory_digest: simAgentMemory(rec),
      }));
      // 本书在场的个人智能体（书主化身 + 绑定进来的化身）：和书中角色同等待遇，带记忆进场、场后同样沉淀。
      agentConfigs.push(...await bookAvatarSimConfigs(input.bookId, agentConfigs.length, agentConfigs.map(ac => ac.name)));
      // 同大纲前仿真:按书的钉定模型构建仿真引擎。
      const engine = await getTianyanEngine(input.bookId);
      // 图谱闭环(写入 + 读取注入)——卷纲前仿真对话流沉淀为图谱记忆。
      const graphCallbacks = createGraphCallbacks(input.bookId, { signal: input.signal, participants: agentConfigs, runId: () => volumeRunId });
      const effectiveSimDir = input.simDir || await simDirForBook(input.bookId);
      const volumeSimDir = creationSimulationDir(input.bookId, "volume");
      // 保留检查点，输入变化时由引擎归档旧运行。
      mkdirSync(volumeSimDir, { recursive: true });
      await injectDirectorEvents(input.bookId, volumeSimDir);
      const volumeRunId = `volume_${Date.now()}`;
      // 运行先登记（带主人），产物跑完再收档——没有归属的运行等于人人可读。
      await beginTianyanRun({ runId: volumeRunId, ownerUserId: currentIdentity().userId, bookId: input.bookId, stage: "chapter_plan" })
        .catch(() => undefined);
      const result = await engine.wonderwall.runSimulation({
        signal: input.signal,
        bookId: input.bookId,
        simulationId: volumeRunId,
        materialContext: { stage: "chapter_plan" },
        checkpointKey: createHash("sha256").update(input.skeletonText).digest("hex"),
        simulationDir: volumeSimDir,
        checkpointBookId: (await readBookExecutionTransfer(input.bookId))?.bookId ?? input.bookId,
        agentConfigs,
        simulationRequirement: `卷纲前推演(骨架人物/势力):推演卷与循环的冲突演化/势力动向/事件,供卷纲详纲设计参考。${String(input.genre ?? "")}`,
        ...(guidance.trim() ? { simulationGuidance: guidance.trim().slice(0, 4000) } : {}),
        platforms: [simCfg.platform],
        roundsPerPlatform: sim.rounds,
        // 图谱闭环:每轮动作写图谱(SimEvent/关系/记忆) + 图谱状态注入 agent 观察。
        graphRecorder: graphCallbacks.graphRecorder,
        graphReader: graphCallbacks.graphReader,
        // 智能体互动实时推送。
        onRoundActions: (round, actions) => pushSimulationRound(input.bookId, round, actions as ReadonlyArray<Record<string, unknown>>, { stage: "chapter_plan", runId: volumeRunId }),
      });
      await recordTianyanRun({ runId: volumeRunId, bookId: input.bookId, stage: "chapter_plan",
        simDir: volumeSimDir, ok: result.success });
      // 仿真执行失败:抛真实错误中断步骤(不吞)——novel_loop_error 推给用户。
      if (!result.success) {
        throw simFailError("卷纲前仿真", result.message);
      }
      if (result.success) {
        const trajPath = join(volumeSimDir, "trajectory.json");
        if (existsSync(trajPath)) {
          const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as {
            actions?: ReadonlyArray<Record<string, unknown>>;
            turning_points?: ReadonlyArray<Record<string, unknown>>;
          };
          const speaking = speechesFromActions(traj.actions);
          if (speaking.length > 0) {
            const digest = await digestSimulationSpeech("chapter_plan", `卷纲前推演(${sim.rounds}轮智能体仿真·推演精华)`, speaking, { signal: input.signal });
            return [digest.markdown, ...withUndercurrent(volumeSimDir)].join("\n");
          }
        }
      }
    } catch (error) {
      if (error instanceof SimulationDisabledError) throw error;
      console.error(`[creation-loop] volume pre-simulation FAILED: ${(error as Error).message}`);
      throw simFailError("卷纲前仿真", error);
    }
    return "";
  };

  // 文档 2.7 步骤产出后仿真:世界观(2轮验证基调)/角色(4轮角色互动)——读 agent_cards
  // (已同步提取的 A0/A3)→ wonderwall → 素材摘要落 simDir/<step>-sim-summary.md
  // (供卷前 planCycle / 正文预演参考)。
  const postStepSimulation = async (input: {
    bookId: string;
    signal?: AbortSignal;
    assertActive?: () => Promise<void>;
    checkpoints?: import("@skoob/core").AgentSyncExecution["checkpoints"];
    onAgentSyncResult?: (result: import("@skoob/core").SyncResult) => void;
    simDir: string;
    stepType: "worldview" | "character" | "chapter_plan";
    text?: string;
  }): Promise<string> => {
    try {
      input.signal?.throwIfAborted();
      await input.assertActive?.();
      // 0. simDir 兜底(延后流水线中断/失败时补跑本体/图谱/画像)——先于 agent_cards 读取。
      await ensureTianyanSimDir(input.bookId, await simulationSeedForBook(input.bookId));
      // chapter_plan 产出后:统一智能体组件随章纲一起处理——从章纲文本提取新实体
      // (new→生成 / existing→进化 / 可派生大类→派生),完整模板校验后落卡+图谱同步。
      // 失败只告警不阻塞——正文可继续写。
      if (input.stepType === "chapter_plan") {
        try {
          const result = await agentSync.syncAfterStep(input.bookId, {
            stepType: "chapter_plan",
            outputText: input.text ?? "",
            derive: true,
            signal: input.signal, assertActive:input.assertActive, checkpoints:input.checkpoints,
          });
          input.onAgentSyncResult?.(result);
        } catch (error) {
          input.signal?.throwIfAborted();
          await input.assertActive?.();
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[agent-sync] chapter_plan sync skipped (non-blocking): ${message}`);
          throw error;
        }
        return "";
      }
      // PG 名册 → wonderwall（Phase 1.4/1.5：原来读 agent_cards.json）。
      const wvCast = await listBookCast(input.bookId).catch(() => []);
      const wvRecords = wvCast.length > 0
        ? wvCast
        : await listAgents({ origin: `book:${input.bookId}`, limit: 500 }).catch(() => []);
      if (wvRecords.length === 0) return "";
      const simCfg = await stagedSimConfigFor(input.bookId, "worldview");
      const simConsensus = await readWorldConsensus(input.bookId).catch(() => "");
      const sim = resolveIncrementalSimRounds(input.bookId, "worldview", simCfg, simConsensus);
      const guidance = [precedentBlockOf(simConsensus), ...(sim.incremental ? [incrementalGuidanceNote] : []), await buildBookSeedText(input.bookId, 3000)].filter(Boolean).join("\n\n");
      const agentConfigs = wvRecords.map((rec, index) => ({
        agent_id: index,
        agent_uid: rec.uid,
        name: rec.name || `Agent_${index}`,
        username: `agent_${index}`,
        description: rec.bio,
        user_char: [
          rec.persona,
          rec.goal ? `目标：${rec.goal}` : "",
          rec.conflict ? `冲突：${rec.conflict}` : "",
          rec.abilities ? `能力与资源：${rec.abilities}` : "",
          rec.relationships ? `关系：${rec.relationships}` : "",
        ].filter(Boolean).join("\n"),
        // 字段名是 wonderwall 仿真配置的格式（投影目标），取值走规范口径。
        agent_type: rec.agentType,
        plot_participation: rec.plotWeight,
        // 角色自己的记忆与手段（历次仿真沉淀）：进 system 稳定前缀，一场内不变。
        memory_digest: simAgentMemory(rec),
      }));
      // 本书在场的个人智能体（书主化身 + 绑定进来的化身）：和书中角色同等待遇，带记忆进场、场后同样沉淀。
      agentConfigs.push(...await bookAvatarSimConfigs(input.bookId, agentConfigs.length, agentConfigs.map(ac => ac.name)));
      // 角色步骤:只生成智能体不需要仿真(迭代提取入图谱)——character 不再跑仿真;
      // 世界观仍 1 轮轻推演(验证基调)。
      const rounds = input.stepType === "worldview"
        ? (simCfg.enabled ? sim.rounds : 0)
        : 0;
      if (rounds === 0) return "";
      // 同大纲前仿真:按书的钉定模型构建仿真引擎。
      const engine = await getTianyanEngine(input.bookId);
      // 图谱闭环(写入 + 读取注入)——步骤后仿真对话流沉淀为图谱记忆。
      const graphCallbacks = createGraphCallbacks(input.bookId, { signal: input.signal, assertActive: input.assertActive, participants: agentConfigs, runId: () => stepRunId });
      const effectiveSimDir = input.simDir || await simDirForBook(input.bookId);
      const stepSimDir = creationSimulationDir(input.bookId, input.stepType);
      // 保留检查点，输入变化时由引擎归档旧运行。
      mkdirSync(stepSimDir, { recursive: true });
      const stepRunId = `${input.stepType}_${Date.now()}`;
      // 运行先登记（带主人），产物跑完再收档——没有归属的运行等于人人可读。
      await beginTianyanRun({ runId: stepRunId, ownerUserId: currentIdentity().userId, bookId: input.bookId, stage: input.stepType })
        .catch(() => undefined);
      const result = await engine.wonderwall.runSimulation({
        signal: input.signal,
        bookId: input.bookId,
        simulationId: stepRunId,
        materialContext: { stage: input.stepType },
        checkpointKey: createHash("sha256").update(input.text ?? "").digest("hex"),
        simulationDir: stepSimDir,
        checkpointBookId: (await readBookExecutionTransfer(input.bookId))?.bookId ?? input.bookId,
        agentConfigs,
        simulationRequirement: input.stepType === "worldview"
          ? `世界观基调验证:智能体基于世界观互动,验证基调/冲突成立性,产出基调/冲突/势力动向素材。`
          : `角色互动验证:智能体(角色/势力/概念)互动,验证角色关系/动机/冲突,产出角色互动素材。`,
        ...(guidance.trim() ? { simulationGuidance: guidance.trim().slice(0, 4000) } : {}),
        platforms: [simCfg.platform],
        roundsPerPlatform: rounds,
        // 图谱闭环:每轮动作写图谱(SimEvent/关系/记忆) + 图谱状态注入 agent 观察。
        graphRecorder: graphCallbacks.graphRecorder,
        graphReader: graphCallbacks.graphReader,
        // 智能体互动实时推送。
        onRoundActions: (round, actions) => pushSimulationRound(input.bookId, round, actions as ReadonlyArray<Record<string, unknown>>, { stage: input.stepType, runId: stepRunId }),
      });
      await recordTianyanRun({ runId: stepRunId, bookId: input.bookId, stage: input.stepType,
        simDir: stepSimDir, ok: result.success });
      // 仿真执行失败:抛真实错误中断步骤(不吞)——novel_loop_error 推给用户。
      if (!result.success) {
        throw simFailError(`${input.stepType === "worldview" ? "世界观后仿真" : "角色后仿真"}`, result.message);
      }
      if (result.success) {
        const trajPath = join(stepSimDir, "trajectory.json");
        if (existsSync(trajPath)) {
          const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as {
            actions?: ReadonlyArray<Record<string, unknown>>;
            turning_points?: ReadonlyArray<Record<string, unknown>>;
          };
          const speaking = speechesFromActions(traj.actions);
          if (speaking.length > 0) {
            const summary = [(await digestSimulationSpeech(input.stepType, `${input.stepType === "worldview" ? "世界观后推演" : "角色后推演"}(${rounds}轮智能体仿真·推演精华)`, speaking, { signal: input.signal })).markdown,
              ...withUndercurrent(stepSimDir)].join("\n");
            await writeFile(join(effectiveSimDir, `${input.stepType}-sim-summary.md`), summary, "utf-8");
            return summary;
          }
        }
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      await input.assertActive?.();
      if (error instanceof SimulationDisabledError) return "";
      console.error(`[creation-loop] post step simulation FAILED: ${(error as Error).message}`);
      throw simFailError(`${input.stepType === "worldview" ? "世界观后仿真" : "角色后仿真"}`, error);
    }
    return "";
  };

  // 任务4:智能体关系(图谱边)——查当前 agent 与相关实体的关系(OPPOSES/ALLIED_WITH 等),
  // 注入仿真——agent 感知"与谁对立/结盟/控制"(剧情关系驱动互动)。
  const loadAgentRelations = async (
    bookId: string,
    graphId: string,
    agents: ReadonlyArray<Record<string, unknown>>,
  ): Promise<Record<string, Array<{ other: string; rel: string }>> | undefined> => {
    const result: Record<string, Array<{ other: string; rel: string }>> = {};
    if (!graphId || agents.length === 0) return undefined;
    try {
      const engine = await getTianyanEngine(bookId);
      const uids = agents.map(agent => agent.agent_uid ?? agent.uid).filter((uid): uid is string => typeof uid === "string" && Boolean(uid));
      const relations = await engine.graphBuilder.getAgentRelations({ graphId, agentUids: uids });
      for (const relation of relations) (result[relation.uid] ??= []).push({ other: relation.target, rel: relation.relation });
      for (const agent of agents) {
        if (typeof agent.agent_uid === "string" || typeof agent.uid === "string") continue;
        const name = String(agent.name ?? "");
        if (!name) continue;
        result[name] = (await engine.graphBuilder.getNodeRelations(graphId, name)).map(relation => ({ other: relation.target, rel: relation.relation }));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] loadAgentRelations skipped: ${message}`);
      return undefined;
    }
    return result;
  };

  // 图谱回调(对齐 MiroFish ZEP 图谱记忆):写入(recordAgentActivity——事件+关系+状态)+
  // 读取(该 agent 的关系 + 最近事件 + 世界状态 → 注入仿真)。
  const createGraphCallbacks = (bookId: string, options?: BookGraphCallbackOptions) => {
    const readGraphId = async (): Promise<string> => {
      const cfg = await state.loadBookConfig(bookId) as { tianyanGraphId?: string } | null;
      return cfg?.tianyanGraphId ?? "";
    };
    return createBookGraphCallbacks({ readGraphId, getGraphBuilder: async () => (await getTianyanEngine(bookId)).graphBuilder }, options);
  };

  // 文档 2.7 正文行:每章前场景预演(3 轮)——当前章场景 + 智能体 → 预演素材,
  // 附入正文 tianyanContext(正文生成参考当前章场景演化)。
  const preChapterSimulation = async (input: {
    bookId: string;
    signal?: AbortSignal;
    /** 图谱 ID(正文仿真写图谱——活动/记忆/关系);流水线延后时可能缺失,缺省跳过图谱写入。 */
    chapterSimGraphId?: string;
    simDir: string;
    chapterNumber: number;
    cyclePlanText: string;
    /**
     * 谁在写这本书 —— 读者化身按身份加载,不再是全局唯一那一个。
     * 后台工厂/恢复推进这类没有请求身份的路径不传:那本就不该注入某个人的化身。
     */
    userId?: string | null;
  }): Promise<string> => {
    try {
      // 阶段仿真配置(平台/轮次/开关)——天衍页算法配置可覆盖。
      const simCfg = await stagedSimConfigFor(input.bookId, "chapterWrite");
      if (!simCfg.enabled) {
        throw new SimulationDisabledError(`正文预演仿真已停用(天衍页算法配置) for book ${input.bookId}`);
      }
      // PG 名册（Phase 1.5：原来读 agent_cards.json）。
      const cards = await bookAgentCards(input.bookId);
      if (cards.length === 0) return "";
      // 按需参与：只带章纲声明的本循环出场名单 + 核心常驻兜底（主角/主反派/高权重），
      // 不再全量——仿真聚焦当前剧情、省成本。名单解析失败/为空 → 回退全量保底。
      let selected = cards;
      try {
        const cycle = JSON.parse(input.cyclePlanText || "{}") as { agents?: ReadonlyArray<{ name?: string }> };
        const manifestNames = (cycle.agents ?? [])
          .map((a) => a?.name)
          .filter((n): n is string => typeof n === "string" && !!n.trim());
        if (manifestNames.length > 0) {
          const byName = new Map(cards.map((c) => [String(c.name ?? ""), c]));
          const core = cards.filter((c) => cardWeight(c) >= 80 || normalizeAgentRecord(c).tier === "major");
          const listed = manifestNames.map((n) => byName.get(n)).filter((c): c is Record<string, unknown> => !!c);
          const merged = new Map<string, Record<string, unknown>>();
          for (const c of [...core, ...listed]) merged.set(String(c.name ?? ""), c);
          if (merged.size > 0) selected = [...merged.values()];
        }
      } catch { /* 名单解析失败：回退全量 */ }
      const simConsensus = await readWorldConsensus(input.bookId).catch(() => "");
      const sim = resolveIncrementalSimRounds(input.bookId, "chapterWrite", simCfg, simConsensus);
      const guidance = [precedentBlockOf(simConsensus), ...(sim.incremental ? [incrementalGuidanceNote] : []), await buildBookSeedText(input.bookId, 3000)].filter(Boolean).join("\n\n");
      // 主角配角权重:activity_level 按剧情参与度(主角 95/反派 90——每轮参与多——
      // 保证主角配角互动轮次(你言我语循环)——配角(55)次之——背景(20)少参与。
      const agentConfigs = selected.map((card, index) => {
        const participation = cardWeight(card);
        const activity = participation >= 90 ? 1.0
          : participation >= 70 ? 0.8
            : participation >= 50 ? 0.6
              : 0.3;
        return {
          agent_id: index,
          agent_uid: card.uid,
          name: card.name ?? `Agent_${index}`,
          username: `agent_${index}`,
          description: card.bio ?? "",
          user_char: [
            card.persona,
            card.goal ? `目标：${card.goal}` : "",
            card.conflict ? `冲突：${card.conflict}` : "",
            card.abilities ? `能力与资源：${card.abilities}` : "",
            card.relationships ? `关系：${card.relationships}` : "",
          ].filter(Boolean).join("\n"),
          agent_type: cardType(card),
          plot_participation: participation,
          activity_level: activity,
          memory_digest: simAgentMemory(card),
        };
      });
      // 本书在场的个人智能体（书主化身 + 绑定进来的化身）：和书中角色同等待遇，带记忆进场、场后同样沉淀。
      agentConfigs.push(...await bookAvatarSimConfigs(input.bookId, agentConfigs.length, agentConfigs.map(ac => String(ac.name ?? ""))));
      // 同大纲前仿真:按书的钉定模型构建仿真引擎(下方另一处本就传 bookId)。
      const engine = await getTianyanEngine(input.bookId);
      // simDir 兜底:书缺 simDir(延后流水线中断/失败)时补跑本体/图谱/画像——
      // 世界模拟引擎必达(仿真素材是下一步内容的前提)。
      const effectiveSimDir = input.simDir || await ensureTianyanSimDir(input.bookId, await simulationSeedForBook(input.bookId));
      const chapterSimDir = creationSimulationDir(input.bookId, `chapter-${input.chapterNumber}`);
      mkdirSync(chapterSimDir, { recursive: true });
      await injectDirectorEvents(input.bookId, chapterSimDir);
      // 接着上一章演：带上上一章的认知板底账（FACT/FAIL）和最后几十条对话，不再每章冷启动重新认识世界。
      const continuation = continueFromPreviousChapter(
        input.chapterNumber > 1 ? creationSimulationDir(input.bookId, `chapter-${input.chapterNumber - 1}`) : "",
        chapterSimDir, agentConfigs,
      );
      // 正文仿真也挂图谱写入(活动/记忆/关系——正文可解锁);流水线延后时可能缺失。
      const chapterSimGraphId = input.chapterSimGraphId;
      // 每章一场,重试再来一场——chapter 一并带上,前端按「第 N 章预演」分场。
      const chapterRunId = `chapter_${input.chapterNumber}_${Date.now()}`;
      // 运行先登记（带主人），产物跑完再收档——没有归属的运行等于人人可读。
      await beginTianyanRun({ runId: chapterRunId, ownerUserId: currentIdentity().userId, bookId: input.bookId, stage: "chapter_write" })
        .catch(() => undefined);
      const chapterScope = { stage: "chapter_write", runId: chapterRunId, chapter: input.chapterNumber };
      const result = await engine.wonderwall.runSimulation({
        signal: input.signal,
        bookId: input.bookId,
        simulationId: chapterRunId,
        materialContext: { stage: "chapter_write", chapter: input.chapterNumber },
        checkpointKey: createHash("sha256").update(input.cyclePlanText).digest("hex"),
        simulationDir: chapterSimDir,
        checkpointBookId: (await readBookExecutionTransfer(input.bookId))?.bookId ?? input.bookId,
        agentConfigs,
        simulationRequirement: `第${input.chapterNumber}章场景预演:基于本章章纲推演角色互动/冲突/事件,供正文写作参考。${String(input.cyclePlanText ?? "").slice(0, 800)}`,
        ...(continuation.length > 0 ? { initialSharedMemory: continuation } : {}),
        ...(guidance.trim() ? { simulationGuidance: guidance.trim().slice(0, 4000) } : {}),
        platforms: [simCfg.platform],
        roundsPerPlatform: sim.rounds,
        ...(chapterSimGraphId ? {
          onRoundActions: async (round, actions) => {
            try {
              // 图谱写入(活动/记忆/关系——正文可解锁)。
              const graphRecorder = createGraphCallbacks(input.bookId, { signal: input.signal, participants: agentConfigs, runId: chapterRunId });
              for (const action of Array.isArray(actions) ? actions : []) {
                const agentName = String(action?.agent_name ?? "");
                const type = String(action?.action_type ?? "");
                if (!agentName || !type || type === "do_nothing") continue;
                const args = (action?.action_args ?? {}) as Record<string, unknown>;
                const content = typeof args.content === "string" ? args.content : "";
                const targets = Array.isArray(action?.targets)
                  ? (action.targets as string[])
                  : content ? [String(agentName)] : undefined;
                await graphRecorder.graphRecorder({
                  graphId: chapterSimGraphId,
                  agentName,
                  ...(typeof action.agent_uid === "string" ? { agentUid: action.agent_uid } : {}),
                  actionType: type,
                  content,
                  targets,
                  round,
                  ...(action.material ? { material: action.material as SimulationMaterial } : {}),
                }).catch(error => {
                  input.signal?.throwIfAborted();
                  if (error instanceof Error && error.name === "AbortError") throw error;
                  console.warn("[creation-loop] chapter graph projection pending", error);
                });
              }
              // 智能体互动实时推送到聊天面板。
              await pushSimulationRound(input.bookId, round, actions as ReadonlyArray<Record<string, unknown>>, chapterScope);
            } catch (error) {
              input.signal?.throwIfAborted();
              if (error instanceof Error && error.name === "AbortError") throw error;
              console.warn("[creation-loop] chapter graph callback unavailable", error);
            }
          },
        } : {
          // 无图谱 ID(流水线延后未跑)时也推送仿真轮次。
          onRoundActions: (round, actions) => pushSimulationRound(input.bookId, round, actions as ReadonlyArray<Record<string, unknown>>, chapterScope),
        }),
      });
      await recordTianyanRun({ runId: chapterRunId, bookId: input.bookId, stage: "chapter_write",
        simDir: chapterSimDir, ok: result.success, chapter: input.chapterNumber });
      // 仿真执行失败:抛真实错误中断步骤(不吞)——novel_loop_error 推给用户。
      if (!result.success) {
        throw simFailError(`第${input.chapterNumber}章预演仿真`, result.message);
      }
      if (result.success) {
        const trajPath = join(chapterSimDir, "trajectory.json");
        if (existsSync(trajPath)) {
          const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as {
            actions?: ReadonlyArray<Record<string, unknown>>;
            turning_points?: ReadonlyArray<Record<string, unknown>>;
          };
          const speaking = (traj.actions ?? []).filter((a) =>
            a && typeof a === "object" && String(a.action_type ?? "") !== "do_nothing"
              && String((a.action_args as Record<string, unknown> | undefined)?.content ?? "").trim());
          if (speaking.length > 0) {
            // 图谱记忆注入(人物关系 + per-agent 记忆点):正文 LLM 据此保持
            // 角色互动连续——上一章的冲突/结盟/重要行动不会失忆。
            const graphMemoryBlock = await (async (): Promise<string> => {
              try {
                const cfg = await state.loadBookConfig(input.bookId).catch(() => null) as { tianyanGraphId?: string } | null;
                if (!cfg?.tianyanGraphId) return "";
                const engine = await getTianyanEngine(input.bookId);
                const memories = await engine.graphBuilder.listAgentMemories(cfg.tianyanGraphId, 60);
                const relations = await loadAgentRelations(
                  input.bookId,
                  cfg.tianyanGraphId,
                  agentConfigs,
                );
                const lines: string[] = [];
                if (memories.length > 0) {
                  lines.push("## 人物互动记忆(图谱)", ...memories.slice(-24).map((m) => `- ${m}`));
                }
                if (relations && Object.keys(relations).length > 0) {
                  lines.push("## 人物关系(图谱)");
                  for (const [name, rels] of Object.entries(relations)) {
                    lines.push(`- ${name}: ${rels.map((r) => `${r.other}(${r.rel})`).join("、")}`);
                  }
                }
                return lines.join("\n");
              } catch {
                return "";
              }
            })();
            return [
              // 仿真发言一律提炼；正文与仿真原始记录照常保留。
              (await digestSimulationSpeech("chapter_write", `第${input.chapterNumber}章场景预演(${sim.rounds}轮智能体推演·推演精华)`, speechesFromActions(traj.actions), { signal: input.signal })).markdown,
              ...(graphMemoryBlock ? ["", graphMemoryBlock] : []),
              ...withUndercurrent(chapterSimDir),
            ].join("\n");
          }
        }
      }
    } catch (error) {
      if (error instanceof SimulationDisabledError) throw error;
      console.error(`[creation-loop] chapter pre-simulation FAILED: ${(error as Error).message}`);
      throw simFailError(`第${input.chapterNumber}章预演仿真`, error);
    }
    return "";
  };

  /*
   * 自动创作的开关与排程，**按人存**（user_preference 的 'factory' 域）。
   * 从前是 .skoob/factory-config.json 全局一份：张三开了排程，这台服务器
   * 就替所有人跑；李四打开设置页看到的也是张三的开关。
   */
  const readFactoryConfig = async (): Promise<Record<string, unknown>> => {
    const { userId } = currentIdentity();
    return userId ? readPreference(userId, "factory") : {};
  };

  app.get("/api/v1/factory/config", async (c) => {
    return c.json({ config: await readFactoryConfig() });
  });

  app.put("/api/v1/factory/config", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    return c.json({ config: await mergePreference(userId, "factory", body) });
  });

  // 工厂状态:流水线各环(采集/灵感/建书/天衍/七步/成书) + 当前活动书。
  app.get("/api/v1/factory/status", async (c) => {
    const config = readFactoryConfig();
    const bookIds = await state.listBooks().catch(() => []);
    const books = [];
    for (const id of bookIds.slice(0, 20)) {
      try {
        const cfg = (await state.loadBookConfig(id)) as {
          status?: string; creationLoop?: { status?: string; currentStepId?: string };
        } | undefined;
        books.push({
          bookId: id,
          status: cfg?.status ?? "unknown",
          loopStatus: cfg?.creationLoop?.status ?? null,
          currentStep: cfg?.creationLoop?.currentStepId ?? null,
        });
      } catch {
        // 单个书读取失败跳过。
      }
    }
    return c.json({
      config,
      stages: {
        collection: "configured", // 天魔源已配置
        books: books.length,
        activeBooks: books.filter((b) => b.loopStatus && b.loopStatus !== "succeeded" && b.loopStatus !== "error").length,
      },
      books,
    });
  });

  // 自动建书:灵感/参数 → 建书 → 天衍流水线 → 七步启动。
  app.post("/api/v1/factory/build", async (c) => {
    const body = await c.req.json<{
      title?: string; genre?: string; instruction?: string;
      templateIds?: string[]; language?: string; platform?: string;
    }>().catch(() => ({} as Record<string, unknown>));
    const title = String(body.title ?? "").trim();
    if (!title) return c.json({ error: "title required" }, 400);
    try {
      const result = await executeFactoryBuild({
        title,
        genre: String(body.genre ?? "其他"),
        instruction: String(body.instruction ?? title),
        templateIds: Array.isArray(body.templateIds) ? body.templateIds.map(String) : [],
        language: body.language as string | undefined,
        platform: body.platform as string | undefined,
      });
      return c.json({ ...result, status: "running" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, 500);
    }
  });

  // ── 工厂任务(一个任务 = 一个配置 = 跑一本书,可新增多个并行) ──

  /*
   * 小说工厂定时调度：按 schedule 频率自动建书。
   *
   * **遍历所有开了排程的人**，各跑各的。从前只读一份全局配置：一个人打开
   * 排程，这台服务器就替所有人跑，跑出来的书还都记在那一份文件里。
   *
   * 定时任务没有请求身份，所以这里不能走 currentIdentity()——主人来自
   * 偏好行本身（user_preference.user_id），任务也用它落库。
   */
  const factoryScheduler = runsPlatformWork() ? setInterval(() => {
    void (async () => {
      const owners = await listPreferences<{ schedule?: Record<string, unknown> }>("factory")
        .catch(() => []);
      for (const { userId, value } of owners) {
        const sc = value?.schedule;
        if (!sc || sc.enabled !== true) continue;
        const frequency = String(sc.frequency ?? "daily1");
        const lastRun = typeof sc.lastRunAt === "string" ? Date.parse(sc.lastRunAt) : 0;
        const intervalMs = frequency === "hourly" ? 3_600_000
          : frequency === "daily3" ? 28_800_000
          : frequency === "daily6" ? 14_400_000
          : 86_400_000; // daily1 默认一天一本
        if (Date.now() - lastRun < intervalMs) continue;

        const genre = String(sc.genre ?? "仙侠");
        const stopAt = sc.stopAt === "title" ? "title" : "full";
        const autoName = `自动-${genre}-${new Date().toISOString().slice(5, 10)}`;
        let task;
        try {
          task = await createFactoryTask({
            id: `task_${Date.now()}`, userId, name: autoName, genre, stopAt,
          });
          // 先记下这一轮已触发，再去跑：跑失败也不该让下个 5 分钟又触发一次。
          await mergePreference(userId, "factory", {
            schedule: { ...sc, lastRunAt: new Date().toISOString() },
          });
        } catch (error) {
          console.warn(`[factory] 排程建任务失败(user=${userId})：${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        /*
         * 异步执行(不阻塞调度循环)，并**以主人的身份跑**。
         *
         * runAsUser 把身份放进异步链路，于是这一段里取哪把 key、读谁的偏好、
         * SSE 事件推给谁，全都对得上。不包这一层的话事件没有归属，
         * 按新的路由规则会被丢弃——排程跑完了用户界面却毫无动静。
         */
        void runAsUser(userId, async () => {
          try {
            const instruction = autoName;
            if (stopAt === "title") {
              const bookId = deriveBookIdFromTitle(autoName);
              const created = await createPendingBookWorkflow({ bookId, title: autoName, genre, instruction });
              if (created) {
                const storyDir = join(state.bookDir(bookId), "story", "tianyan");
                await mkdir(storyDir, { recursive: true });
                await writeFile(join(storyDir, "intent.md"), ["# 灵感意图卡(自动调度)", "", `- 书名: ${autoName}`, `- 题材: ${genre}`, `- 执行深度: 书名简介`].join("\n"), "utf-8");
                await updateFactoryTask(userId, task.id, { bookId, status: "succeeded", currentStep: "title_ready" });
              } else {
                await updateFactoryTask(userId, task.id, { status: "failed", error: "book exists" });
              }
            } else {
              const result = await executeFactoryBuild({ title: autoName, genre, instruction });
              await updateFactoryTask(userId, task.id, { bookId: result.bookId, status: "succeeded" });
            }
          } catch (error) {
            await updateFactoryTask(userId, task.id, {
              status: "failed",
              error: error instanceof Error ? error.message : String(error),
            }).catch(() => undefined);
          }
        });
      }
    })();
  }, 300_000) : undefined; // 每 5 分钟检查一次
  process.once("SIGINT", () => clearInterval(factoryScheduler));
  process.once("SIGTERM", () => clearInterval(factoryScheduler));

  app.get("/api/v1/factory/tasks", async (c) => {
    const { userId } = await identityOf(c);
    return c.json({ tasks: userId ? await listFactoryTasks(userId) : [] });
  });

  app.get("/api/v1/factory/tasks/:id", async (c) => {
    const id = c.req.param("id");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const task = await readFactoryTask(userId, id);
    if (!task) return c.json({ error: "task not found" }, 404);
    // 生产概要:关联书的书内产物(天衍事件/七步步骤)。
    let production = null;
    const bookId = typeof task.bookId === "string" ? task.bookId : "";
    if (bookId) {
      try {
        const sim = await readFile(join(state.bookDir(bookId), "story", "tianyan", "simulation.md"), "utf-8").catch(() => "");
        const runLog = (runLogBuffers.get(bookId) ?? []).slice(-200);
        // 当前书图谱:book.json 的 tianyanGraphId → Neo4j 读节点/边(与聊天窗口同源)。
        let graph: { nodes: unknown[]; edges: unknown[] } = { nodes: [], edges: [] };
        try {
          const cfg = await state.loadBookConfig(bookId) as { tianyanGraphId?: string };
          const graphId = cfg.tianyanGraphId;
          if (graphId) {
            const engine = await getTianyanEngine(bookId);
            const raw = await engine.graphBuilder.getGraphData(graphId);
            graph = {
              nodes: Array.isArray((raw as { nodes?: unknown }).nodes) ? (raw as { nodes: unknown[] }).nodes : [],
              edges: Array.isArray((raw as { edges?: unknown }).edges) ? (raw as { edges: unknown[] }).edges : [],
            };
          }
        } catch {
          // 图谱读取失败不阻塞详情。
        }
        production = {
          simulation: sim.slice(0, 2000),
          runLog,
          graph,
        };
      } catch {
        production = null;
      }
    }
    // 灵感来源:按任务 seedId 从天魔库读种子详情(改写规则产物 + 来源素材引用)。
    let inspiration = null;
    const seedId = typeof task.seedId === "string" ? task.seedId : "";
    if (seedId) {
      try {
        {
          for (const run of await listLatestSuccessfulTianmoRuns(100)) {
            const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
            if (!parsed.success) continue;
            const seed = parsed.data.seeds.find((sd) => sd.id === seedId);
            if (seed) {
              inspiration = {
                id: seed.id,
                premise: seed.premise,
                genre: seed.genre,
                sourceClusterId: seed.sourceClusterId,
                sourceEventIds: seed.sourceEventIds ?? [],
                transformationReport: seed.transformationReport
                  ? {
                      quotesRemoved: seed.transformationReport.quotesRemoved,
                      similarityRisk: seed.transformationReport.similarityRisk,
                      industryShift: seed.transformationReport.industryShift,
                      locationShift: seed.transformationReport.locationShift,
                      timeShift: seed.transformationReport.timeShift,
                    }
                  : null,
              };
              break;
            }
          }
        }
      } catch {
        // 灵感详情缺失不影响任务详情。
      }
    }
    return c.json({ task, production, inspiration });
  });

  app.post("/api/v1/factory/tasks", async (c) => {
    const body = await c.req.json<{
      name?: string; genre?: string; templateIds?: string[]; seedId?: string; autoConfirm?: boolean; inspiration?: string; stopAt?: string;
    }>().catch(() => ({} as Record<string, unknown>));
    const name = String(body.name ?? "").trim();
    if (!name) return c.json({ error: "task name required" }, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);

    const created = await createFactoryTask({
      id: `task_${Date.now()}`,
      userId,
      name,
      genre: String(body.genre ?? "其他"),
      templateIds: Array.isArray(body.templateIds) ? body.templateIds.map(String) : [],
      // 用户自填灵感(故事简介/灵感文本)——可填可不填,填了优先用。
      inspiration: typeof body.inspiration === "string" ? body.inspiration.trim() : "",
      // 执行深度:title=只到书名简介 / full=天衍+七步全流程。
      stopAt: body.stopAt === "title" ? "title" : "full",
      autoConfirm: body.autoConfirm === true,
    });
    const task = typeof body.seedId === "string" && body.seedId
      ? (await updateFactoryTask(userId, created.id, { seedId: body.seedId })) ?? created
      : created;
    return c.json({ task });
  });

  app.post("/api/v1/factory/tasks/:id/run", async (c) => {
    const id = c.req.param("id");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    /*
     * 可变副本：下面这段流程一路改 task 的状态再落库。任务本身是不可变
     * 记录（FactoryTask），所以拷一份出来跑，每次状态变更落一次
     * updateFactoryTask —— 不再是「整张列表读出来改一条写回去」。
     */
    const stored = await readFactoryTask(userId, id);
    if (!stored) return c.json({ error: "task not found" }, 404);
    if (stored.status === "running") return c.json({ error: "task already running" }, 409);
    const task: Record<string, unknown> = { ...stored };
    const saveTask = (patch: FactoryTaskPatch): Promise<unknown> =>
      updateFactoryTask(userId, id, patch).catch(() => null);
    // 灵感源优先级:用户自填 inspiration > seedId(或自动按流派抽选) > 任务名。
    let instruction = String(task.name ?? "");
    if (typeof task.inspiration === "string" && task.inspiration.trim()) {
      instruction = task.inspiration.trim();
    } else {
    const seeds: Array<{ id: string; premise?: string; genre?: string }> = [];
    try {
      for (const run of await listLatestSuccessfulTianmoRuns(100)) {
        const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
        if (!parsed.success) continue;
        for (const seed of parsed.data.seeds) if (!seeds.some((x) => x.id === seed.id)) seeds.push(seed);
      }
    } catch {
      // 灵感读取失败用任务名。
    }
    const taskGenre = String(task.genre ?? "");
    const autoSeed = seeds.find((sd) => sd.id === task.seedId)
      ?? seeds.find((sd) => sd.genre && taskGenre && sd.genre.includes(taskGenre))
      ?? seeds[0];
    if (autoSeed) {
      // 自动抽选写回任务(详情可见选中的灵感)。
      if (task.seedId !== autoSeed.id) {
        task.seedId = autoSeed.id;
        task.updatedAt = new Date().toISOString();
      }
      if (autoSeed.premise) instruction = autoSeed.premise;
    }
    }
    // 灵感契合(在现有抽选基础上增强,不造新分支):
    // - 用户指定了类别(非空):把最终灵感按任务方向定向改写(类别/书名/提示词),
    //   保证仙侠任务不写成都市——保留素材冲突骨架,重定向题材到目标流派。
    // - 自动模式(无类别/无书名):种子自带 titleCandidates/synopsis(天魔双层产出)直接用。
    let finalTitle = String(task.name ?? "");
    let finalInstruction = instruction;
    const autoSeedPremise = instruction;
    const taskGenre = String(task.genre ?? "");
    const isAutoMode = !taskGenre.trim() && !String(task.name ?? "").trim();
    if (!isAutoMode && taskGenre.trim()) {
      try {
        const gateway = await creationGateway();
        const rewriter = new InspirationRewriter({
          client: gateway.client,
          model: gateway.model,
        });
        const rewritten = await rewriter.rewrite({
          originalPremise: autoSeedPremise,
          targetGenre: taskGenre.trim(),
          ...(String(task.name ?? "").trim() ? { targetTitle: String(task.name).trim() } : {}),
          ...(typeof task.inspiration === "string" && task.inspiration.trim() ? { userPrompt: task.inspiration.trim() } : {}),
        });
        finalInstruction = rewritten.premise;
        if (rewritten.title && !String(task.name ?? "").trim()) finalTitle = rewritten.title;
        task.inspirationRewrite = { title: rewritten.title, synopsis: rewritten.synopsis, from: autoSeedPremise.slice(0, 120) };
      } catch (error) {
        // 定向改写失败不阻塞(退回原灵感,保持现有 run 主干)。
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[factory] inspiration rewrite skipped: ${message}`);
      }
    } else {
      // 自动模式:若种子自带双层产物(书名/简介),直接取用(不再二次调 LLM)。
      {
        for (const run of await listLatestSuccessfulTianmoRuns(100)) {
          const parsed = TianmoServiceCheckpointSchema.safeParse(run.checkpoint);
          if (!parsed.success) continue;
          const seed = parsed.data.seeds.find((sd) => sd.id === task.seedId);
          if (seed && Array.isArray(seed.titleCandidates) && seed.titleCandidates.length > 0 && seed.synopsis) {
            finalTitle = seed.titleCandidates[0];
            task.inspirationRewrite = { title: seed.titleCandidates[0], synopsis: seed.synopsis, from: autoSeedPremise.slice(0, 120) };
            break;
          }
        }
      }
    }
    task.status = "running";
    await saveTask({ status: "running" });
    try {
      if (task.stopAt === "title") {
        // 只到书名简介:建书 + 意图卡书名/简介初稿落盘,停在意图卡(等作者后续手动继续)。
        const bookId = deriveBookIdFromTitle(String(task.name ?? ""));
        const created = await createPendingBookWorkflow({
          bookId, title: String(task.name ?? ""), genre: String(task.genre ?? "其他"),
          instruction,
        });
        if (!created) throw new Error("book already has an active workflow");
        const storyDir = join(state.bookDir(bookId), "story", "tianyan");
        await mkdir(storyDir, { recursive: true });
        await writeFile(join(storyDir, "intent.md"),
          ["# 灵感意图卡(自动生成)", "", `- 书名: ${String(task.name ?? "")}`, `- 题材: ${String(task.genre ?? "")}`, `- 灵感: ${instruction}`, `- 执行深度: 书名简介(待作者确认后继续)`].join("\n"),
          "utf-8");
        task.bookId = bookId;
        task.status = "succeeded";
        task.currentStep = "title_ready";
        await saveTask({ bookId, status: "succeeded", currentStep: "title_ready" });
        return c.json({ task });
      }
      const result = await executeFactoryBuild({
        title: finalTitle,
        genre: String(task.genre ?? "其他"),
        instruction: finalInstruction,
        templateIds: Array.isArray(task.templateIds) ? task.templateIds.map(String) : [],
      });
      task.status = "succeeded";
      task.bookId = result.bookId;
      task.loopId = result.loopId;
      await saveTask({ status: "succeeded", bookId: result.bookId, loopId: result.loopId });
      return c.json({ task });
    } catch (error) {
      task.status = "failed";
      task.error = error instanceof Error ? error.message : String(error);
      await saveTask({ status: "failed", error: String(task.error) });
      return c.json({ error: task.error }, 500);
    }
  });

  app.put("/api/v1/factory/tasks/:id", async (c) => {
    const id = c.req.param("id");
    const body = await c.req.json<{
      name?: string; genre?: string; templateIds?: string[]; inspiration?: string; stopAt?: string; seedId?: string;
    }>().catch(() => ({} as Record<string, unknown>));
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const existing = await readFactoryTask(userId, id);
    if (!existing) return c.json({ error: "task not found" }, 404);
    if (existing.status === "running") return c.json({ error: "cannot edit a running task" }, 409);

    const task = await editFactoryTask(userId, id, {
      ...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
      ...(typeof body.genre === "string" && body.genre.trim() ? { genre: body.genre.trim() } : {}),
      ...(Array.isArray(body.templateIds) ? { templateIds: body.templateIds.map(String) } : {}),
      ...(typeof body.inspiration === "string" ? { inspiration: body.inspiration.trim() } : {}),
      ...(typeof body.seedId === "string" ? { seedId: body.seedId || null } : {}),
      ...(body.stopAt === "title" || body.stopAt === "full" ? { stopAt: body.stopAt } : {}),
    });
    return c.json({ task });
  });

  app.delete("/api/v1/factory/tasks/:id", async (c) => {
    const id = c.req.param("id");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const removed = await deleteFactoryTask(userId, id);
    if (!removed) return c.json({ error: "task not found" }, 404);
    return c.json({ ok: true });
  });

  app.get("/api/v1/tianyan/book-configs", async (c) => {
    const bookIds = await state.listBooks();
    const books: Array<{
      bookId: string;
      ontology: string | null;
      project: string | null;
      agents: string | null;
      activation: string | null;
      projectData: ReturnType<typeof parseProjectConfig> | null;
      agentData: ReturnType<typeof parseAgentConfigs> | null;
      activationData: ReturnType<typeof parseActivationConfig> | null;
      agentOverrides: ReadonlyArray<Record<string, unknown>> | null;
      agentCards: ReadonlyArray<Record<string, unknown>> | null;
      authorInstruction: string | null;
      templateIds: ReadonlyArray<string>;
      algorithmConfig: ReturnType<typeof parseAlgorithmConfig> | null;
    }> = [];
    for (const id of bookIds) {
      const tianyanDir = join(state.bookDir(id), "story", "tianyan");
      const read = async (file: string): Promise<string | null> => {
        try {
          return await readFile(join(tianyanDir, file), "utf-8");
        } catch {
          return null;
        }
      };
      const [ontology, project, agents, activation, overridesRaw, algorithmRaw, agentCardsRaw] = await Promise.all([
        read("ontology.md"),
        read("project_config.md"),
        read("agent_configs.md"),
        read("activation.md"),
        read("agent_overrides.json"),
        read("algorithm_configs.json"),
        read("agent_cards.json"),
      ]);
      if (!ontology && !project && !agents && !activation && !overridesRaw && !algorithmRaw && !agentCardsRaw) continue;
      // 智能体书内持久化(可恢复):③ 智能体配置优先用它,不依赖 run 级 trajectory。
      let agentCards: ReadonlyArray<Record<string, unknown>> | null = null;
      if (agentCardsRaw) {
        try {
          const parsed = JSON.parse(agentCardsRaw) as unknown;
          agentCards = Array.isArray(parsed) ? parsed as ReadonlyArray<Record<string, unknown>> : null;
        } catch {
          agentCards = null;
        }
      }
      let agentOverrides: ReadonlyArray<Record<string, unknown>> | null = null;
      if (overridesRaw) {
        try {
          const parsed = JSON.parse(overridesRaw) as unknown;
          agentOverrides = Array.isArray(parsed) ? parsed as ReadonlyArray<Record<string, unknown>> : null;
        } catch {
          agentOverrides = null;
        }
      }
      // 建书指令/灵感(book.json authorInstruction)——④ 编排配置的灵感默认来源。
      let authorInstruction: string | null = null;
      let templateIds: ReadonlyArray<string> = [];
      try {
        const bookJson = ((await state.readBookConfigAt(state.bookDir(id)).catch(() => null)) ?? {}) as { authorInstruction?: unknown; templateIds?: unknown };
        if (typeof bookJson.authorInstruction === "string" && bookJson.authorInstruction.trim()) {
          authorInstruction = bookJson.authorInstruction.trim();
        }
        if (Array.isArray(bookJson.templateIds)) {
          templateIds = bookJson.templateIds.map(String);
        }
      } catch {
        authorInstruction = null;
      }
      books.push({
        bookId: id,
        ontology,
        project,
        agents,
        activation,
        authorInstruction,
        templateIds,
        projectData: project ? parseProjectConfig(project) : null,
        agentData: agents ? parseAgentConfigs(agents) : null,
        activationData: activation ? parseActivationConfig(activation) : null,
        agentOverrides,
        agentCards,
        algorithmConfig: algorithmRaw ? parseAlgorithmConfig(algorithmRaw) : null,
      });
    }
    /*
     * 最近一次推演概要 —— 按**这个人**取，不是按 mtime 扫全盘。
     *
     * 原来是把 `.skoob/tianyan-runs` 整个 readdir，比较每个 trajectory.json 的
     * mtime 挑最新的。那里没有归属概念：B 用户的仪表盘会显示 A 用户的推演结果，
     * 而代码看起来只是在「取最新」。
     */
    let trajectory: Record<string, unknown> | null = null;
    try {
      const { userId } = await identityOf(c);
      const latest = await latestTianyanRun({ userId });
      if (latest?.trajectory) {
        const raw = latest.trajectory;
        trajectory = {
          simulationId: String(raw.simulation_id ?? ""),
          agentCount: Array.isArray(raw.agent_configs) ? (raw.agent_configs as unknown[]).length : 0,
          totalRounds: (raw.total_rounds ?? raw.rounds_per_platform ?? 0) as number,
          totalActions: (raw.total_actions ?? 0) as number,
          fortuneMarket: raw.fortune_market ?? null,
          // 智能体行为参数(供智能体配置页展示:活跃/发帖/立场/影响力等)。
          agentConfigs: Array.isArray(raw.agent_configs) ? (raw.agent_configs as Array<Record<string, unknown>>) : [],
        };
      }
    } catch {
      // 概要读取失败不影响配置展示。
    }
    return c.json({ books, trajectory });
  });

  app.get("/api/v1/books", async (c) => {
    /*
     * 作品库列表：PG 上走两条 SQL 的一次读齐（列投影 + book_chapter 算进度 +
     * 表里的封面键），不碰全量 config、不碰对象存储——那是「点开这本书之后」
     * 才该做的重活。十几本书的列表必须毫秒级，重启后第一刷也一样。
     * 内存持久化（测试/用例态）没有 PG，落回旧的逐本汇总。
     */
    const fast = await listBookListPage(currentIdentity().userId).catch(() => { throw new ApiError(503, "BOOK_DIRECTORY_UNAVAILABLE", "作品列表暂不可用，请稍后重试。"); });
    if (fast) {
      // 短篇和长篇同列：都是用户写的小说，kind 字段区分，前端据此打标签、决定点进去去哪。
      const listOwnerId = currentIdentity().userId;
      const shorts = listOwnerId ? await listShortStoryCards(listOwnerId) : [];
      const books = [
        ...await Promise.all(fast.map(async (b) => ({
          id: b.id,
          title: b.title,
          genre: b.genre,
          status: b.status,
          chaptersWritten: b.chaptersWritten,
          targetChapters: b.targetChapters,
          chapterWordCount: b.chapterWordCount,
          platform: b.platform,
          language: b.language,
          createdAt: b.createdAt,
          updatedAt: b.updatedAt,
          tianyanGraphId: b.tianyanGraphId,
          creationMode: b.creationMode,
          creationLoop: b.creationLoop ?? undefined,
          // 我在这本书里的角色：发起人 / 共创者 / 围观者（书库据此标「共创」）。
          role: b.role,
          /*
           * 封面地址一起给：列表页要显示图，不该让它为每本书再打一次接口。
           * 地址是短期签名，不是永久公开——封面跟着书走，而书是按人隔离的。
           */
          coverUrl: b.coverKey ? await coverUrl(b.coverKey).catch(() => null) : null,
        }))),
        ...shorts.map((s) => ({
          id: String(s.id),
          title: s.title,
          kind: "short" as const,
          genre: "",
          status: s.status,
          chaptersWritten: s.status === "succeeded" ? s.chapterCount : 0,
          targetChapters: s.chapterCount,
          chapterWordCount: s.charsPerChapter,
          language: s.language,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          role: "owner" as const,
          coverUrl: null,
        })),
      ];
      return c.json({ books });
    }
    const bookIds = await state.listBooks();
    // Isolate each book's summary load: a single missing/corrupt book.json must
    // not 500 the whole library (P0-4). Failed books surface as error summaries
    // instead of taking down every other title.
    const books = await Promise.all(
      bookIds.map(async (id) => {
        try {
          return await loadStudioBookListSummary(state, id);
        } catch (error) {
          return {
            id,
            title: id,
            genre: "",
            status: "error",
            chaptersWritten: 0,
            error: error instanceof Error ? error.message : String(error),
          } satisfies StudioBookListSummary;
        }
      }),
    );
    /*
     * 封面地址一起给：列表页要显示图，不该让它为每本书再打一次接口
     * （一屏十几本就是十几个请求）。没设封面的回 null，前端回落到渐变。
     * 地址是短期签名，不是永久公开——封面跟着书走，而书是按人隔离的。
     */
    const withCovers = await Promise.all(books.map(async (b) => {
      const key = await readCoverKey({ kind: "book", id: b.id }).catch(() => "");
      return { ...b, coverUrl: key ? await coverUrl(key) : null };
    }));
    return c.json({ books: withCovers });
  });

  // ── 短篇小说详情 / 删除：元数据 PG，正文磁盘 shorts/<story_id>/final/ ──
  app.get("/api/v1/shorts/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, "INVALID_SHORT_ID", "短篇 id 不合法");
    const row = await getShortStory({ id });
    if (!row || row.ownerUserId !== currentIdentity().userId) throw new ApiError(404, "NOT_FOUND", "短篇不存在或不可访问");
    // 正文与封面走 book-fs 门面（shorts/ 是工作区段，可能不在本地磁盘）。
    const finalDir = join(root, "shorts", row.storyId, "final");
    const draft = row.status === "succeeded"
      ? await readJsonFile<{ storyTitle?: string; openingHook?: string; chapters?: ReadonlyArray<{ number: number; title: string; content: string; charCount: number }> }>(join(finalDir, "short-story.json")).catch(() => null)
      : null;
    let coverRelPath: string | undefined;
    // 封面由管线写进 final/（generateCoverArtifact 的 outputDir = baseDir/final）。
    for (const name of ["cover.png", "cover.jpg"]) {
      const relPath = join("shorts", row.storyId, "final", name);
      if (await access(join(root, relPath)).then(() => true).catch(() => false)) { coverRelPath = relPath; break; }
    }
    const coverFound = Boolean(coverRelPath);
    return c.json({
      short: {
        id: row.id, storyId: row.storyId, title: row.title || draft?.storyTitle || row.direction.slice(0, 40) || "未命名短篇",
        language: row.language, chapterCount: row.chapterCount, charsPerChapter: row.charsPerChapter,
        status: row.status, stage: row.stage, error: row.error, synopsis: row.synopsis,
        openingHook: draft?.openingHook ?? "",
        createdAt: row.createdAt, updatedAt: row.updatedAt,
        coverUrl: coverFound ? `/api/v1/project/files/${(coverRelPath as string).split("\\").join("/")}` : null,
      },
      chapters: draft?.chapters?.map(({ number, title, content }) => ({ number, title, content })) ?? [],
    });
  });

  app.get("/api/v1/shorts/:id/export", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, "INVALID_SHORT_ID", "短篇 id 不合法");
    const formatRaw = c.req.query("format") ?? "txt";
    if (formatRaw !== "txt" && formatRaw !== "md" && formatRaw !== "epub") {
      throw new ApiError(400, "INVALID_FORMAT", "format 只支持 txt、md 或 epub");
    }
    const row = await getShortStory({ id });
    if (!row || row.ownerUserId !== currentIdentity().userId) throw new ApiError(404, "NOT_FOUND", "短篇不存在或不可访问");
    const draft = row.status === "succeeded"
      ? await readJsonFile<{ storyTitle?: string; chapters?: ReadonlyArray<{ number: number; title: string; content: string }> }>(join(root, "shorts", row.storyId, "final", "short-story.json")).catch(() => null)
      : null;
    const chapters = draft?.chapters ?? [];
    if (!chapters.length) throw new ApiError(409, "SHORT_EMPTY", "还没有正文可导出。");
    const title = row.title || draft?.storyTitle || "未命名短篇";
    const artifact = await buildShortStoryExport({ title, language: row.language, chapters }, formatRaw);
    const fileName = `${safeFileName(title)}.${formatRaw}`;
    c.header("Content-Type", artifact.contentType);
    c.header("Content-Disposition", attachmentDisposition(fileName));
    return c.body(typeof artifact.payload === "string" ? artifact.payload : new Uint8Array(artifact.payload));
  });

  app.delete("/api/v1/shorts/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, "INVALID_SHORT_ID", "短篇 id 不合法");
    // 生成中的短篇先断后台执行，再删行——不让执行器把行写回来。
    const ownerId = currentIdentity().userId;
    if (!ownerId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录");
    const row = await getShortStory({ id });
    if (!row || row.ownerUserId !== ownerId) throw new ApiError(404, "NOT_FOUND", "短篇不存在或不可访问");
    shortCreationRuns.get(row.storyId)?.abort();
    const removed = await deleteShortStory({ id, ownerUserId: ownerId });
    if (!removed) throw new ApiError(404, "NOT_FOUND", "短篇不存在或不可访问");
    return c.json({ ok: true });
  });

  // RAG 智能问答（排面功能）：作者聊天问答——对任意书提问（设定/智能体/章节/风格/大纲），
  // 统一走 graph-rag（图谱向量+全文+RRF+重排+图谱关联回查）。
  /**
   * 切换这本书的创作模式。
   *
   * 只在引导 ↔ 剧场之间切。这两者是**同一条六步编排的两张皮**——都调
   * 同一个 workflow 的 status/review，产出、进度、已确认的步骤全是同一份，
   * 换模式只是换了个看它的方式，一个字节都不动。
   *
   * 影游不在其中：它根本不跑六步编排，产出是另一种东西（StoryGraph 分支图）。
   * 把一本已有正文的书变成影游是「凝练」——一次会产生新产物的转换，
   * 不是切换视图。规则放在服务端，不靠前端自觉。
   */
  app.put("/api/v1/books/:id/creation-mode", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) throw new ApiError(400, "INVALID_BOOK_ID", `Invalid book id: ${bookId}`);
    const body = await c.req.json<{ creationMode?: unknown }>().catch(() => ({} as { creationMode?: unknown }));
    const target = body.creationMode;
    if (target !== "guided" && target !== "conversation") {
      throw new ApiError(
        400, "MODE_NOT_SWITCHABLE",
        target === "film"
          ? "互动影游不是同一本书的另一种视图：它不跑六步编排，产出是分支图。要从这本书做影游，走「凝练」而不是切换模式。"
          : "创作模式只能在引导与剧场之间切换。",
      );
    }
    const book = await state.loadBookConfig(bookId).catch(() => null);
    if (!book) throw new ApiError(404, "BOOK_NOT_FOUND", `Book not found: ${bookId}`);
    const current = normalizeBookCreationMode((book as { creationMode?: unknown }).creationMode);
    if (current === "film") {
      throw new ApiError(400, "MODE_NOT_SWITCHABLE", "这本书是互动影游，不能切成引导或剧场。");
    }
    await updateBookFieldStrict(bookId, { creationMode: target });
    console.log(`[book] 创作模式切换：${bookId} ${current} → ${target}`);
    return c.json({ bookId, creationMode: target });
  });

  app.post("/api/v1/books/:id/rag/query", async (c) => {
    const id = decodeURIComponent(c.req.param("id"));
    if (!graphRagDeps) {
      return c.json({ hits: [], error: "RAG 不可用（需要 SKOOB_NEO4J_* 配置）" }, 503);
    }
    const body = (await c.req.json().catch(() => ({}))) as { query?: string; topK?: number; domain?: string };
    const query = (body.query ?? "").trim();
    if (!query) return c.json({ hits: [], error: "query 必填" }, 400);
    try {
      const hits = await queryGraphRAG(graphRagDeps, {
        bookId: id,
        query,
        topK: Math.min(Math.max(body.topK ?? 6, 1), 20),
        ...(body.domain ? { task: `领域:${body.domain}` } : {}),
      });
      return c.json({ hits });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ hits: [], error: message }, 500);
    }
  });

  registerBookDetailRoute(app, {
    root, state, listBookTruthFiles, loadBookTianyanSummary,
    workflowSnapshot: loopId => creationLoopRuntime.service.status(loopId, { view: "workbench" }),
  });

  /**
   * 作者指令注入:世界模拟引擎模式下,用户在聊天框的指令(第一人称/风格/方向)不触发
   * 独立直出,而是作为编排上下文的 authorInstruction 存到 book.json,后续 chapter_write
   * 生成正文时注入 prompt(与编排章纲/世界观/角色同源消费)。
   */
  /**
   * 意图(草稿)取消:书流程 pending → rejected。
   * 统一架构:长篇意图状态唯一在书(/books/:id creationLoop);
   * 取消后草稿保留在作品库,用户自己删。会话不写任何取消标记。
   */
  // --- Agent Prototypes (智能体角色原型：asset 行是内容锚点，agent_catalog 户口表管状态与征稿悬赏) ---

  registerTemplateCardRoutes(app);
  registerPersonaDirectory(app);

  // 分身原型详情：正文按 slug 点开才读（列表不带大文本）。
  app.get("/api/v1/agent-prototypes/:slug", async (c) => {
    const slug = c.req.param("slug");
    const [asset] = await queryStrict<{ id: string; slug: string; title: string }>(
      `SELECT id, slug, title FROM asset WHERE type IN ('agent','setting') AND slug=$1 AND visibility='public' AND review_status='approved'`, [slug]);
    if (!asset) return c.json({ error: "Prototype not found" }, 404);
    const [file] = await queryStrict<{ content: string }>(
      "SELECT content FROM asset_content WHERE asset_id=$1 AND path IN ('template.md','ARCHETYPE.md','SETTING.md') ORDER BY CASE WHEN path='template.md' THEN 0 ELSE 1 END,path LIMIT 1", [asset.id]);
    return c.json({ prototype: { id: asset.slug, name: asset.title, content: file?.content ?? "" } });
  });

  /**
   * 分类模板表 —— 智能体类型 / 流派大类的**定义源**（asset_category）。
   *
   * 前端硬编码的分类词典从这里取：新增/改分类=改库，不随发版。
   * ?kind=agent|genre 过滤；不传返回全部（按 kind, position 排序）。
   */
  app.get("/api/v1/agent-categories", async (c) => {
    const kind = c.req.query("kind");
    const rows = await query<{
      kind: string; slug: string; name: string; emoji: string;
      tone: string; behavior: string; weight: number; position: number;
    }>(
      `SELECT kind, slug, name, emoji, tone, behavior, weight, position
       FROM asset_category WHERE ($1::text IS NULL OR kind = $1)
       ORDER BY kind, position, slug`,
      [kind || null],
    );
    return c.json({ categories: rows });
  });

  // --- Genres ---



  /**
   * 天王书目 —— 数据库优先，回落静态书单。
   *
   * 书目搬进 Postgres（`book_catalog`）解决的是「拆书状态只反映本机」：
   * 此前状态靠扫本地 skills 目录算，别的用户拆过这本书，你这台永远显示未拆。
   * 数据库里的是**平台级**状态，谁拆的、悬赏多少都在里面。
   *
   * 未配数据库时回落到编译期常量 + 本机产物扫描（本地开发常态，行为不变）。
   */
  app.get("/api/v1/tianwang/catalog/books", async (c) => {
    if (!isCatalogEnabled()) return c.json({ enabled: false, books: [], counts: null });
    // 四种状态都要能筛：前端的「拆书中」页签依赖 in_progress，
    // 「重试」入口依赖 failed。原来白名单只放了 not_started / ready，
    // 另外两种被静默丢弃，筛选变成「返回全部」。
    const status = c.req.query("status");
    const KNOWN = ["not_started", "in_progress", "ready", "failed"] as const;
    const picked = KNOWN.find((s) => s === status);
    // 拆书过程按人看：这是「我在拆什么、拆到哪儿、花了多少」，不是公共书单。
    const { userId } = await identityOf(c);
    const [books, counts] = await Promise.all([
      listCatalog({
        uploadedBy: userId,
        ...(picked ? { status: picked } : {}),
        ...(c.req.query("q") ? { keyword: c.req.query("q")! } : {}),
        limit: Number(c.req.query("limit")) || 60,
        offset: Number(c.req.query("offset")) || 0,
      }),
      catalogCounts(userId),
    ]);
    return c.json({ enabled: true, books, counts });
  });

  /**
   * 使用一本已拆的书 —— 返回**真正能用起来**的东西。
   *
   * 此前前端点「使用」只是往输入框塞一句「参考《X》的风格」，后端什么都没收到，
   * 是假的。真实可用意味着三样都要给：
   *   skillId       挂进 requestedSkills，本轮就有 query_novel_index /
   *                 read_novel_asset / explore_novel_graph 四个工具可调
   *   graphId       专家团与资产的入口（HAS_ENTITY / HAS_ASSET）
   *   agents        这本书的专家团，直接可召唤
   * 少任何一个，「使用」都还是个说法。
   */
  app.get("/api/v1/tianwang/books/:slug/use", async (c) => {
    const slug = c.req.param("slug");
    const referenceOnly = c.req.query("purpose") === "reference";
    const reference = referenceOnly && /^[1-9]\d*$/.test(slug)
      ? await resolveBookGraphReference(slug, (await identityOf(c)).userId) : slug;
    const access = await graphAccessGate(c, reference, true);
    if (access) return access;
    if (referenceOnly) {
      const [source] = await findPublishedNovelSources((await identityOf(c)).userId!, { bookId: reference });
      if (!source) {
        // Cloud contributions contain graph assets, not the original book or its local Skill package.
        const [contribution] = await queryStrict<{ title: string; graph_id: string }>(
          "SELECT title,graph_id FROM book_catalog WHERE slug=$1 AND template_only AND deconstruction_status='ready'", [slug]);
        if (contribution) return c.json({ slug, title: contribution.title, graphId: contribution.graph_id,
          skillId: null, author: null, sourceBlobKey: null, agents: [] });
      }
      if (!source) {
        const title = await authorizeExpertTeam((await identityOf(c)).userId!, reference);
        return c.json({ slug: reference, title, graphId: reference, skillId: null,
          author: null, sourceBlobKey: null, agents: [] });
      }
      return c.json({ slug: source.sourceBookId, title: source.title, graphId: source.graphId, skillId: source.skillId,
        templateAssetId: source.templateAssetId, sourceBookAssetId: source.sourceBookAssetId,
        author: null, sourceBlobKey: null, agents: [] });
    }
    let book = isCatalogEnabled() ? await getReadyBook(slug) : null;
    if (!book) {
      /*
       * 平台内置样本兜底：无限恐怖这类「拆书产物在库、但 book_catalog 没有行」
       * 的书（ready 硬约束要求母本 blob 俱全，老样本正文已丢失，插不了行）。
       * 只要模板书和 novel-source 产物都在，就按 ready 对待——不能让角标说
       * 可用、点进来 404。
       */
      const assetRow = (await query<{ slug: string; title: string; author: string | null }>(
        `SELECT slug, title, author FROM asset
         WHERE type = 'book' AND slug = $1 AND (creator_user_id IS NULL OR creator_user_id='system')`, [slug],
      ))[0];
      if (assetRow && await resolveNovelSourceSkillId(slug)) {
        book = {
          slug: assetRow.slug, title: assetRow.title, author: assetRow.author,
          category: null, year: null, tags: [], shortDescription: "",
          deconstructionStatus: "ready", deconstructedBy: null,
          assetId: null, graphId: slug, sourceBlobKey: null,
          agentCount: 0, uploadedBy: null, bountyAmount: 0, popularity: 0,
        };
      }
    }
    if (!book || book.deconstructionStatus !== "ready") {
      return c.json({
        error: "NOT_READY",
        message: `《${book?.title ?? slug}》还没有被拆解，先拆书才能使用。`,
      }, 404);
    }
    const graphId = book.graphId ?? slug;
    // 这本书的拆书 Skill：挂上它，Agent 才有查询母本的工具。
    const [source] = await findPublishedNovelSources((await identityOf(c)).userId!, { bookId: graphId });

    // 专家团以名册为准（与聊天召唤 book-team 同一来源，按剧情权重排）；名册还没同步时才退回图谱。
    let agents: ReadonlyArray<unknown> = [];
    const roster = referenceOnly ? [] : await listBookCast(graphId).then((bound) => bound.length ? bound : listAgents({ origin: `book:${graphId}`, limit: 200 })).catch(() => []);
    if (roster.length > 0) {
      agents = [...roster].sort((a, b) => b.plotWeight - a.plotWeight).map((agent) => ({
        uid: agent.uid, name: agent.name, graphId, tier: agent.tier, agentType: agent.agentType, plotWeight: agent.plotWeight,
        flowTags: agent.flowTags, persona: agent.persona, bio: agent.bio, appearance: agent.appearance, goal: agent.goal,
        conflict: agent.conflict, abilities: agent.abilities, relationships: agent.relationships, growth: agent.growth, behavior: agent.behavior,
      }));
    } else if (!referenceOnly) {
      try {
        const engine = await getTianyanEngine();
        agents = await engine.graphBuilder.listAgentProfiles({ graphId, limit: 200 });
      } catch {
        // 图谱不可用：Skill 仍可挂，只是召唤不到专家团。
      }
    }

    // 记一次使用 —— 热度与创作者分成都从这里聚合。
    if (book.assetId && !referenceOnly) {
      void recordUsage({ assetId: book.assetId, context: "create_book" }).catch(() => undefined);
    }

    return c.json({
      slug, title: book.title, author: book.author,
      graphId,
      skillId: source?.skillId ?? null,
      sourceBlobKey: book.sourceBlobKey,
      agents,
      agentCount: Number((await queryStrict<{ count: string }>("SELECT count(*)::text AS count FROM agent WHERE origin=$1 AND status=\'active\'", [`book:${graphId}`]))[0]?.count) || book.agentCount || agents.length,
    });
  });

  app.post("/api/v1/tianwang/books/:slug/reference", async (c) => {
    const slug = c.req.param("slug");
    const access = await graphAccessGate(c, slug, true);
    if (access) return access;

    const invalid = (message: string) => c.json({ error: "INVALID_SOURCE_REFERENCE", message }, 400);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("母本参考参数无效。");
    const stage = body.stage;
    const queryText = typeof body.query === "string" ? body.query.trim() : "";
    const chapterStart = body.chapterStart;
    const chapterEnd = body.chapterEnd;
    const targetChapters = body.targetChapters;
    const modeId = body.modeId;
    const direction = body.direction;
    if (stage !== "volume" && stage !== "chapter") return invalid("stage 只能是 volume 或 chapter。");
    if (!queryText) return invalid("查询内容不能为空。");
    if (!Number.isSafeInteger(chapterStart) || Number(chapterStart) < 1
      || !Number.isSafeInteger(chapterEnd) || Number(chapterEnd) < 1
      || !Number.isSafeInteger(targetChapters) || Number(targetChapters) < 1
      || Number(chapterEnd) < Number(chapterStart)) {
      return invalid("章节进度与目标章节数必须是有效正整数，结束章节不得小于起始章节。");
    }
    if (direction !== undefined && typeof direction !== "string") return invalid("direction 必须是字符串。");
    if (modeId !== undefined && (typeof modeId !== "string" || !(TEMPLATE_MODE_IDS as readonly string[]).includes(modeId))) {
      return invalid("modeId 不是受支持的二创策略。");
    }

    let book = isCatalogEnabled() ? await getReadyBook(slug) : null;
    const skillId = await resolveNovelSourceSkillId(slug, book?.graphId ?? slug);
    if (!book) {
      const assetRow = (await query<{ slug: string; title: string; author: string | null }>(
        "SELECT slug, title, author FROM asset WHERE type = 'book' AND slug = $1 AND (creator_user_id IS NULL OR creator_user_id='system')", [slug],
      ))[0];
      if (assetRow && skillId) {
        book = {
          slug: assetRow.slug, title: assetRow.title, author: assetRow.author,
          category: null, year: null, tags: [], shortDescription: "",
          deconstructionStatus: "ready", deconstructedBy: null,
          assetId: null, graphId: slug, sourceBlobKey: null,
          agentCount: 0, uploadedBy: null, bountyAmount: 0, popularity: 0,
        };
      }
    }
    if (!book || book.deconstructionStatus !== "ready") {
      return c.json({ error: "NOT_READY", message: `《${book?.title ?? slug}》还没有可用的拆书成果。` }, 404);
    }
    if (!skillId || !skillId.startsWith("novel-source-")) {
      return c.json({ error: "SKILL_UNAVAILABLE", message: "这本书没有可用的母本拆书 Skill。" }, 404);
    }

    const request = {
      bookId: "",
      templateIds: [skillId, ...(typeof modeId === "string" ? [modeId] : [])],
      stage,
      query: queryText,
      chapterStart: Number(chapterStart),
      chapterEnd: Number(chapterEnd),
      targetChapters: Number(targetChapters),
      ...(typeof direction === "string" && direction.trim() ? { direction: direction.trim() } : {}),
    } as const;
    const text = await renderSourceReference(request);
    return c.json({ skillId, text });
  });

  /**
   * 天王书目 —— 完全从 asset 表读取（作者 type='author' + 书 type='book'）。
   *
   * 不再依赖编译期静态书单 TIANWANG_CATALOG：作者和书的元数据全部存在数据库，
   * 新增/修改模板不需要改代码重新部署。非预制书必须已公开并具备全书终态；
   * 私有专家团、拆书中的母本与孤儿登记留在各自书库，不进入模板目录。
   */
  app.get("/api/v1/tianwang/catalog", async (c) => {
    const started = performance.now();
    const { userId: catalogUserId } = await identityOf(c);
    // 从 asset 表读取作者和书（tags 透传前洗掉版权枚举水印——research-only/licensed
    // 是研究用旧值，不是题材分类，漏到卡面就是英文标签）。
    const [authorRows, bookRows, sources, grants, bounties] = await Promise.all([
      /*
       * 不加 `.catch(() => [])`：query() 本身就是「失败降级返回空数组」，
       * 再套一层空数组的 catch 会让 TS 把返回类型推成 never[]，
       * 后面往里 push 就报「不能赋给 never」。
       */
      query<{ id: string; slug: string; title: string; summary: string; author: string | null; tags: string[] }>(
        `SELECT id, slug, title, summary, author, tags FROM asset
         WHERE type = 'author' AND visibility = 'public' AND review_status = 'approved'
         ORDER BY id`,
        [],
      ),
      listPublicBookTemplates({ directory: true }).then(rows => rows.map(row => ({ ...row,
        tags: (row.tags ?? []).filter(tag => !ASSET_LICENSE_TAG_VALUES.has(tag)) }))),
      query<{ id: string; name: string; sourceBookId: string }>(
        `SELECT slug AS id,title AS name,substring(slug FROM '^novel-source-(.+)-[0-9a-f]{12}$') AS "sourceBookId"
         FROM asset WHERE type='skill' AND slug ~ '^novel-source-.+-[0-9a-f]{12}$'
           AND EXISTS (SELECT 1 FROM asset_content WHERE asset_id=asset.id AND path='novel-skill.json')
         ORDER BY asset.id`, []),
      catalogUserId ? queryStrict<{ asset_id: string }>(
        "SELECT asset_id::text FROM decon_reuse_grant WHERE user_id=$1", [catalogUserId]) : Promise.resolve([]),
      query<{ asset_id: string; claimed: boolean }>(
        "SELECT asset_id::text,(winner_source_id IS NOT NULL) AS claimed FROM predefined_book_bounty", []),
    ]);
    // 按作者名分组
    const booksByAuthor = new Map<string, typeof bookRows>();
    for (const b of bookRows) {
      const key = b.author ?? "未知作者";
      if (!booksByAuthor.has(key)) booksByAuthor.set(key, []);
      booksByAuthor.get(key)!.push(b);
    }
    const publicStatusBySlug = new Map(bookRows.map(book => [book.slug, book.deconstruction_status]));
    // 拆书 Skill 名形如「无限恐怖 Skill」，去掉后缀再比对书名。
    // 匹配键用 sourceBookId（真实拆解的 slug）而不是书名：同名书（如预制的
    // 滚开《巫师世界》与用户上传拆解的《巫师世界》）不能共用一个标题索引——
    // 预制那本没有拆解产物却被标 ready，点去二创就 404（线上 2026-09-28 复现）。
    const skillBySourceSlug = new Map(
      sources.flatMap(s => {
        const graphId = /^novel-source-(.+)-[0-9a-f]{12}$/u.exec(s.id)?.[1];
        return [...new Set([s.sourceBookId, graphId].filter((id): id is string => Boolean(id)))]
          .map(id => [id.replace(/_/g, "-").toLowerCase(), s] as const);
      }),
    );
    // 从 asset 表构建作者列表
    const authorsFromDb = await Promise.all(authorRows.map(async (a) => {
      const authorBooks = booksByAuthor.get(a.title) ?? [];
      return {
        name: a.title,
        slug: a.slug,
        category: a.tags?.[0] ?? "other",
        // 平台一级维度按组内书目聚合（分组通常同平台，如起点白金/番茄爆款）。
        platform: authorBooks.find(book => book.platform)?.platform ?? "",
        label: a.author ?? "",
        shortBio: a.summary ?? "",
        bookCount: authorBooks.length,
        books: await Promise.all(authorBooks.map(async (book) => {
          // 数据库状态优先（平台级、跨机可见），其次才是本机拆书产物扫描
          const base = {
            title: book.title,
            slug: book.slug,
            year: book.source_revision ?? "",
            category: a.tags?.[0] ?? "other",
            platform: book.platform ?? "",
            series: book.series ?? [],
            tags: book.tags ?? [],
            shortDescription: book.summary ?? "",
            assetId: String(book.id),
            // 封面跟模板同一条数据：直接返回库里的永久路径（不含域名，前端拼环境地址）
            coverUrl: book.cover_url ?? (book.cover_key ? coverFilePath(book.id) : null),
          };
          return { ...base, deconstructionStatus: book.deconstruction_status };
        })),
      };
    }));
    const publicUploads = await publicUploadedTemplateGroup(bookRows, authorRows, publicStatusBySlug);
    const authors = [...publicUploads, ...authorsFromDb];
    const assetById = new Map(bookRows.map(asset => [String(asset.id), asset]));
    const grantedIds = new Set(grants.map(grant => String(grant.asset_id)));
    const bountyIds = new Set(bounties.filter(task => !task.claimed).map(task => task.asset_id));
    const presetBooks = new Map(TIANWANG_CATALOG.authors.flatMap(author => author.books.map(book => [book.slug, { title: book.title, author: author.name }] as const)));
    c.header("Server-Timing", `directory;dur=${(performance.now() - started).toFixed(1)}`);
    return c.json({
      version: "database",
      totalBooks: bookRows.length,
      totalAuthors: authors.length,
      authors: authors.map(author => ({ ...author, books: author.books.map(book => {
        const asset = assetById.get(book.assetId ?? "");
        const graphId = asset?.graph_id ?? book.slug;
        const source = skillBySourceSlug.get(graphId.replace(/_/g, "-").toLowerCase());
        const preset = presetBooks.get(book.slug);
        const accessible = !asset || (Boolean(catalogUserId) && asset.creator_user_id === catalogUserId) || (asset.visibility === "public" && (Number(asset.unlock_price_yuan) === 0 || grantedIds.has(String(asset.id))));
        return { ...book, ownerId: asset?.creator_user_id ?? null, isOwner: Boolean(catalogUserId && asset?.creator_user_id === catalogUserId), visibility: asset?.visibility ?? "private", priceYuan: Number(asset?.unlock_price_yuan ?? 0),
          bountyYuan: asset && bountyIds.has(String(asset.id)) && (asset.creator_user_id === null || asset.creator_user_id === "system")
            && asset.visibility === "public" && preset?.title === asset.title && preset.author === asset.author ? rewardStrategyOf("book").bountyYuan : undefined,
          unlocked: accessible, graphId,
          ...(accessible && source ? { sourceId: source.id } : {}),
          canUse: book.deconstructionStatus === "ready" && (!book.slug.startsWith("contributed-") || Boolean(source)) };
      }) })),
    });
  });


  app.get("/api/v1/books/:id/create-status", async (c) => {
    const id = c.req.param("id");
    const status = bookCreateStatus.get(id);
    if (status) {
      return c.json(status);
    }
    // No in-memory entry. On success the entry is deleted, and a long architect
    // run (or a server restart) can also drop it — so a bare 404 is ambiguous
    // ("done" vs "never existed"). Check disk: if the foundation is fully
    // written, the book really is ready; report that truthfully.
    const { isBookFoundationComplete } = await import("@skoob/core");
    if (await isBookFoundationComplete(state.bookDir(id))) {
      return c.json({ status: "ready" });
    }
    return c.json({ status: "missing" }, 404);
  });

  // --- Chapters ---

  // --- Chapter Save ---

  /*
   * 作者手动编辑整章正文（工作台「编辑本章正文」）。
   * 走与智能体 replace_chapter_text 相同的编辑事务：加书写锁、写书稿存储（不是本地盘）、
   * 清掉本章运行时缓存、更新索引字数并标记待审阅。以前直接 fs.writeFile 本地文件，
   * 书稿不落盘之后写了等于没写，也不加锁、不更新索引。
   * 流程正在写这本书时拿不到锁，返回 409 让作者稍后再存，不会写坏正在生成的内容。
   */
  app.put("/api/v1/books/:id/chapters/:num", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const body = await c.req.json<{ content?: unknown }>().catch(() => ({} as { content?: unknown }));
    const content = typeof body.content === "string" ? body.content : "";
    if (!Number.isInteger(num) || num < 1) return c.json({ error: "INVALID_CHAPTER", message: "章节号不合法" }, 400);
    if (!content.trim()) return c.json({ error: "EMPTY_CONTENT", message: "正文不能为空" }, 400);
    let release: (() => Promise<void>) | undefined;
    try {
      release = await state.acquireBookLock(id);
    } catch (error) {
      if (error instanceof BookWriteLockError) return c.json({ error: "BOOK_BUSY", message: "这本书正在生成或修订中，稍后再保存。你的编辑内容还在编辑框里。" }, 409);
      throw error;
    }
    try {
      const execution = await executeEditTransaction(
        {
          bookDir: (bookId) => state.bookDir(bookId),
          loadChapterIndex: (bookId) => state.loadChapterIndex(bookId),
          saveChapterIndex: (bookId, index) => state.saveChapterIndex(bookId, index),
        },
        { kind: "chapter-replace", bookId: id, chapterNumber: num, fullText: content },
      );
      const entry = (await state.loadChapterIndex(id)).find((ch) => ch.number === num);
      return c.json({ ok: true, chapterNumber: num, wordCount: entry?.wordCount ?? null, status: entry?.status ?? null, summary: execution.summary });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return c.json({ error: /not found/i.test(message) ? "CHAPTER_NOT_FOUND" : "SAVE_FAILED", message }, /not found/i.test(message) ? 404 : 500);
    } finally {
      await release?.();
    }
  });


  // --- Truth files ---

  // Flat-file whitelist — the pre-Phase-5 story root files plus dev's legacy
  // editor targets (author_intent / current_focus / volume_outline).
  //
  // Phase 5 cleanup #3 moved the authoritative YAML frontmatter + outline prose
  // into story/outline/ and character sheets into story/roles/. `story_bible.md`
  // and `book_rules.md` now exist only as compat pointer shims — we still allow
  // reading them so legacy books keep rendering, but the server-side writer
  // (write_truth_file) no longer accepts them as edit targets.
  const TRUTH_FLAT_FILES = [
    "author_intent.md", "current_focus.md",
    "story_bible.md", "book_rules.md", "volume_outline.md", "current_state.md",
    "particle_ledger.md", "pending_hooks.md", "chapter_summaries.md",
    "subplot_board.md", "emotional_arcs.md", "character_matrix.md",
    "style_guide.md", "parent_canon.md", "fanfic_canon.md",
    "synopsis.md", // 书名与简介(七步②产出)——之前漏白名单,点开被拒。
  ];

  // Authoritative Phase 5 paths — prose outline + role sheets live under
  // dedicated subdirectories of story/. The full path (relative to story/) is
  // matched literally here. `节奏原则.md` / `rhythm_principles.md` is optional
  // after Phase 5 consolidation (rhythm lives in volume_map's closing paragraph);
  // the entries stay whitelisted for legacy books and manual overrides.
  const TRUTH_OUTLINE_FILES = [
    "outline/story_frame.md",
    "outline/volume_map.md",
    "outline/cycle_plan.md",
    "outline/节奏原则.md",
    "outline/rhythm_principles.md",
  ];

  // Pointer shims that the runtime no longer treats as authoritative. The
  // GET handler tags them with `legacy: true` so the UI can surface that the
  // edits won't land where the user expects.
  const RUNTIME_DIAGNOSTIC_FILE_RE = /^runtime\/chapter-\d{4}\.(?:intent\.md|plan\.md|context\.json|rule-stack\.yaml|trace\.json)$/;

  /** 列出书 story/ 下的 truth 文件(核心文件区 + 天衍配置)。供 /books/:id 聚合返回。 */
  async function listBookTruthFiles(bookDir: string): Promise<Array<{ name: string; size: number; preview: string; legacy?: true; readonly?: true; readonlyReason?: string }>> {
    const storyDir = join(bookDir, "story");
    // 列举与读取都走门面（持久层），与 GET truth/:file 同一扇门。
    const { bookFs: managedFs } = await import("@skoob/core");
    async function listDir(subdir: string): Promise<string[]> {
      try {
        const entries = await managedFs.readdir(join(storyDir, subdir));
        return entries.filter((f) => f.endsWith(".md") || f.endsWith(".json") || f.endsWith(".yaml"));
      } catch {
        return [];
      }
    }
    async function describe(relPath: string): Promise<{ name: string; size: number; preview: string; readonly?: true; readonlyReason?: string } | null> {
      try {
        const content = await managedFs.readFile(join(storyDir, relPath), "utf-8");
        const isRuntimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(relPath);
        const entry: { name: string; size: number; preview: string; readonly?: true; readonlyReason?: string } =
          isRuntimeDiagnostic
              ? { name: relPath, size: content.length, preview: content.slice(0, 200), readonly: true, readonlyReason: "runtime-diagnostic" }
              : { name: relPath, size: content.length, preview: content.slice(0, 200) };
        return entry;
      } catch {
        return null;
      }
    }
    const flatFiles = (await listDir(".")).filter((f) => !f.startsWith("outline") && !f.startsWith("roles"));
    const outlineFiles = (await listDir("outline")).map((f) => `outline/${f}`);
    const majorRolesZh = (await listDir("roles/主要角色")).map((f) => `roles/主要角色/${f}`);
    const minorRolesZh = (await listDir("roles/次要角色")).map((f) => `roles/次要角色/${f}`);
    const majorRolesEn = (await listDir("roles/major")).map((f) => `roles/major/${f}`);
    const minorRolesEn = (await listDir("roles/minor")).map((f) => `roles/minor/${f}`);
    const runtimeFiles = (await listDir("runtime")).map((f) => `runtime/${f}`).filter((f) => RUNTIME_DIAGNOSTIC_FILE_RE.test(f));
    const tianyanFiles = (await listDir("tianyan")).map((f) => `tianyan/${f}`);
    const all = [
      ...flatFiles, ...outlineFiles, ...tianyanFiles,
      ...majorRolesZh, ...minorRolesZh, ...majorRolesEn, ...minorRolesEn, ...runtimeFiles,
    ];
    const described = await Promise.all(all.map(describe));
    return described.filter((x): x is NonNullable<typeof x> => x !== null);
  }

  /** 天衍配置概要(本体/项目/智能体文件 + 最近推演指标),随 /books/:id 聚合返回。 */
  async function loadBookTianyanSummary(
    bookDir: string,
    bookId: string,
    viewerUserId: string | null,
  ): Promise<{
    graphId?: string;
    ontology: string | null;
    project: string | null;
    agents: string | null;
    latestRun: Record<string, unknown> | null;
  } | null> {
    const tianyanDir = join(bookDir, "story", "tianyan");
    const read = async (file: string): Promise<string | null> => {
      try {
        return await readFile(join(tianyanDir, file), "utf-8");
      } catch {
        return null;
      }
    };
    const [ontology, project, agents] = await Promise.all([read("ontology.md"), read("project_config.md"), read("agent_configs.md")]);
    if (!ontology && !project && !agents) return null;
    // 同上：按人取，不扫全盘。这一处还带 bookId，落到「这本书最近一次推演」。
    let latestRun: Record<string, unknown> | null = null;
    try {
      const latest = await latestTianyanRun({ userId: viewerUserId, bookId });
      if (latest?.trajectory) {
        const raw = latest.trajectory;
        latestRun = {
          simulationId: String(raw.simulation_id ?? ""),
          agentCount: Array.isArray(raw.agent_configs) ? (raw.agent_configs as unknown[]).length : 0,
          totalRounds: (raw.total_rounds ?? raw.rounds_per_platform ?? 0) as number,
          totalActions: (raw.total_actions ?? 0) as number,
          fortuneMarket: raw.fortune_market ?? null,
        };
      }
    } catch {
      // 概要读取失败不影响配置展示。
    }
    return { ontology, project, agents, latestRun };
  }

  /**
   * Validate a requested truth-file path:
   *   1. Must be one of the declared flat files, an outline/* allow-listed
   *      entry, a runtime chapter trace file, or a roles/**\/*.md file under
   *      主要角色/ | 次要角色/.
   *   2. Must resolve to a path inside bookDir/story/ (no `..`, no absolute
   *      paths, no traversal via the tier-name segment).
   */
  function resolveTruthFilePath(bookDir: string, file: string): string | null {
    // Reject absolute paths, traversal, null bytes outright.
    if (!file || file.includes("\0") || isAbsolute(file) || file.includes("..")) {
      return null;
    }

    // Phase hotfix 3: accept both Chinese and English locale role dirs so
    // English-layout books (roles/major, roles/minor) are reachable through
    // Studio. The runtime reader (utils/outline-paths.ts:75) already scans
    // both — Studio used to drop English books to read-only.
    const allowed =
      TRUTH_FLAT_FILES.includes(file)
      || TRUTH_OUTLINE_FILES.includes(file)
      || RUNTIME_DIAGNOSTIC_FILE_RE.test(file)
      || /^roles\/(主要角色|次要角色|major|minor)\/[^/]+\.md$/.test(file)
      // 天衍配置 truth 文件(本体/项目/智能体/激活/行为覆盖):可查看 + 可编辑保存。
      || /^tianyan\/[^/]+\.(md|json)$/.test(file);

    if (!allowed) return null;

    const storyDir = resolve(bookDir, "story");
    const resolved = resolve(storyDir, file);
    const relativePath = relative(storyDir, resolved);
    if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
      return null;
    }
    return resolved;
  }

  async function fileExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  // Use `:file{.+}` wildcard so nested paths (outline/..., roles/.../...) match.
  app.get("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const file = c.req.param("file");
    const id = c.req.param("id");

    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }

    // Phase 5: new-layout books keep the authoritative prose under outline/.
    // A legacy book may only have story_bible.md / book_rules.md on disk —
    // we still serve those for read-only display, but flag them so the UI
    const { tryParseBookRulesFrontmatter } = await import("@skoob/core");

    try {
      // 走门面读：真相在 PG + 对象存储，本机 books/ 只是物化缓存——
      // 原来 raw readFile 读缓存，冷容器/换机器上读到的是空。
      const { bookFs } = await import("@skoob/core");
      const content = await bookFs.readFile(resolved);
      // Files like outline/story_frame.md carry a YAML frontmatter block of
      // structured fields (protagonist / genreLock / prohibitions / ...). Parse
      // it here so the UI can render those as friendly cards instead of dumping
      // raw YAML at the reader. `content` stays raw so the editor round-trips it
      // unchanged; `body` is the prose with the frontmatter stripped.
      const parsed = tryParseBookRulesFrontmatter(content);
      const structured = parsed ? { frontmatter: parsed.rules, body: parsed.body } : {};
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content,
        ...structured,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    } catch {
      const runtimeDiagnostic = RUNTIME_DIAGNOSTIC_FILE_RE.test(file);
      return c.json({
        file,
        content: null,
        ...(runtimeDiagnostic ? { readonly: true, readonlyReason: "runtime-diagnostic" } : {}),
      });
    }
  });

  // --- Analytics ---

  app.get("/api/v1/books/:id/analytics", async (c) => {
    const id = c.req.param("id");
    try {
      const chapters = await state.loadChapterIndex(id);
      return c.json(computeAnalytics(id, chapters));
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });

  // --- Actions ---

  /**
   * 保存模型配置。校验在 model-config-write 那一层，这里只把拒绝翻成 HTTP。
   *
   * 所有写 user_model_config 的路由都走它——分散到各处迟早漏一条，
   * 而漏掉的那条就是「deepseek + agnes-2.5-pro」这种打不通组合的入口。
   */
  const saveModels = async (
    c: Context,
    userId: string,
    patch: Parameters<typeof saveModelConfigChecked>[1],
    credential?: Parameters<typeof saveModelConfigChecked>[3],
    probe = cachedModelProbe,
  ): Promise<{ ok: true; result: Awaited<ReturnType<typeof saveModelConfigChecked>> } | { ok: false; response: Response }> => {
    try {
      return { ok: true, result: await saveModelConfigChecked(userId, patch, probe, credential) };
    } catch (error) {
      if (error instanceof ModelRouteRejected) {
        return {
          ok: false,
          response: c.json({
            error: "MODEL_NOT_ON_SERVICE",
            message: error.message,
            available: error.available,
          }, 400),
        };
      }
      throw error;
    }
  };


  /*
   * 写下一章（剧场「下一章」按钮）。写章节只有一个出口：创作流程——
   * 和工作台、对话里说「写下一章」是同一条路（确认门、母本素材、审稿都在上面）。
   */
  app.post("/api/v1/books/:id/write-next", async (c) => {
    const id = c.req.param("id");
    await writersRoomOf?.assertCanDrive(id, currentIdentity().userId);
    const cfg = await state.loadBookConfig(id).catch(() => null) as { creationLoop?: { loopId?: string } } | null;
    const loopId = cfg?.creationLoop?.loopId;
    if (!loopId) {
      return c.json({ error: "NOT_ON_CREATION_LOOP", message: "这本书还没接入创作流程：在工作台打开它，点「接续」后再写章节。" }, 409);
    }
    const snapshot = await ensureLoopWorkflow(id, loopId, "interaction");
    if (snapshot.status === "awaiting_review") {
      return c.json({ status: "awaiting_review", bookId: id, message: `「${snapshot.currentStepId}」在等你确认，确认后才会继续写。` });
    }
    if (snapshot.status === "running") return c.json({ status: "writing", bookId: id, message: "正在写，稍等。" });
    if (snapshot.status === "succeeded") return c.json({ status: "done", bookId: id, message: "全书已经写完。" });
    advanceInBackground(id, loopId, creationLoopRuntime.service, loopStatusBroadcast, root, snapshot, false, storyWritesFor(id));
    return c.json({ status: "writing", bookId: id, message: "已按创作流程继续写，写完停在确认门。" });
  });


  app.get("/api/v1/books/:id/eval", async (c) => {
    const id = c.req.param("id");
    const chapters = c.req.query("chapters");
    try {
      return c.json(await evaluateBookQuality({ state, bookId: id, chapters }));
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/consolidate", async (c) => {
    const id = c.req.param("id");
    try {
      const pipelineConfig = await buildPipelineConfig();
      const consolidator = new ConsolidatorAgent({
        client: pipelineConfig.client,
        model: pipelineConfig.model,
        projectRoot: root,
      });
      const result = await consolidator.consolidate(state.bookDir(id));
      broadcast("consolidate:complete", { bookId: id, ...result });
      return c.json(result);
    } catch (e) {
      broadcast("consolidate:error", { bookId: id, error: String(e) });
      return c.json({ error: String(e) }, 500);
    }
  });





  app.post("/api/v1/books/:id/chapters/:num/approve", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);

    try {
      const index = await state.loadChapterIndex(id);
      const updated = index.map((ch) =>
        ch.number === num ? { ...ch, status: "approved" as const } : ch,
      );
      await state.saveChapterIndex(id, updated);
      return c.json({ ok: true, chapterNumber: num, status: "approved" });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  app.post("/api/v1/books/:id/chapters/:num/reject", async (c) => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);

    try {
      const index = await state.loadChapterIndex(id);
      const target = index.find((ch) => ch.number === num);
      if (!target) {
        return c.json({ error: `Chapter ${num} not found` }, 404);
      }

      const rollbackTarget = num - 1;
      const discarded = await state.rollbackToChapter(id, rollbackTarget);
      return c.json({
        ok: true,
        chapterNumber: num,
        status: "rejected",
        rolledBackTo: rollbackTarget,
        discarded,
      });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  const workbenchEvents = sharedWorkbenchEventHub();

  // --- SSE ---

  app.get("/api/v1/events", async (c) => {
    /*
     * 订阅要记名：之后只把**这个人自己**引发的事件推给他。
     * 匿名连接只能收到 PUBLIC_EVENTS（目前就一个 ping），不再是全量广播。
     */
    const identity = await sseIdentityOf(c);
    const userId = identity.userId;
    /*
     * 围观：连接时声明「我在看哪本书」，这里校验一次资格。
     *
     * 校验放在建连接的时候，不是每条事件——一场群聊几十条 delta，
     * 每条查一次库纯属白花钱。资格变了（化身被关掉）下次重连就生效。
     */
    const requested = (c.req.query("book") ?? "").trim();
    const watching = requested && isSafeBookId(requested) && await canSpectateBook(requested, userId)
      ? requested
      : null;
    // 能写这本书的人（发起人 / 共创者）拿全量事件；围观者只拿群聊轮次。
    const ownsWatching = watching ? await canWriteBook(watching, userId) : false;
    const sessionId = c.req.query("sessionId");
    const displayName = identity.user?.username || identity.user?.email || "观众";

    return streamSSE(c, async (stream) => {
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => { finish = resolve; });
      let stopped = false;
      let unwatch: (() => void) | undefined;
      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let authRefresh: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (stopped) return;
        stopped = true;
        unwatch?.();
        if (keepAlive) clearInterval(keepAlive);
        if (authRefresh) clearInterval(authRefresh);
        subscribers.delete(sub);
        if (watching) broadcastSpectators(watching);
        finish();
      };
      const writer = new BoundedSseWriter((frame) => stream.writeSSE(frame), () => {
        cleanup();
        stream.abort();
      });
      const sub: Subscriber = {
        connectionId: randomUUID(), userId, watching, displayName, coWriter: ownsWatching, sessionId,
        handler: (event, data) => {
          // Book-scoped durable events arrive from the outbox, including events
          // committed on another instance. Keep legacy conversation deltas live.
          if (watching && (event === "chat:round" || event === "creation-loop:advanced" || event === "creation-loop:catalog")) return;
          writer.send({ event, data: JSON.stringify(data) });
        },
      };
      stream.onAbort(() => writer.close());
      subscribers.add(sub);
      if (watching) broadcastSpectators(watching);
      writer.send({ event: "ping", data: "{}" });
      try {
        if (sessionId && userId) {
          const current = currentIntentThinking(userId, sessionId);
          if (current) {
            for (const part of thinkingFragments(current)) {
              writer.send({ event: "intent:thinking", data: JSON.stringify(part) });
            }
          } else {
            bookEventRelay?.publish("intent:thinking-sync", { sessionId, connectionId: sub.connectionId }, userId);
          }
        }
        if (watching && ownsWatching) {
          const current = currentChapterThinking(watching);
          if (current) {
            for (const part of thinkingFragments(current)) {
              if (stopped) break;
              writer.send({ event: "chapter:thinking", data: JSON.stringify(part) });
            }
          } else {
            bookEventRelay?.publish("chapter:thinking-sync", {bookId: watching, connectionId: sub.connectionId}, userId);
          }
        }
        if (watching) {
          const raw = c.req.header("Last-Event-ID") ?? c.req.query("after");
          let cursor = raw && /^\d+$/.test(raw) ? Number(raw) : null;
          let pumping = false;
          let again = false;
          const pump = async () => {
            if (stopped) return;
            if (pumping) { again = true; return; }
            pumping = true;
            try {
              do {
                again = false;
                const latest = await workbenchCursor(requirePool(), watching);
                if (cursor === null || !Number.isSafeInteger(cursor) || cursor > latest) {
                  cursor = latest;
                  writer.send({ id: String(cursor), event: "stream:resync", data: JSON.stringify({ bookId: watching }) });
                }
                const events = await workbenchEvents.read(watching, cursor);
                if ((events[0] && events[0].sequence > cursor+1) || (!events.length && cursor < latest)) {
                  cursor = latest;
                  writer.send({id:String(cursor),event:"stream:resync",data:JSON.stringify({bookId:watching})});
                  continue;
                }
                for (const event of events) {
                  if (!ownsWatching && event.event !== "chat:round") { cursor = event.sequence; continue; }
                  let data = JSON.stringify(event.data);
                  // Large artifacts are read through the snapshot API; they
                  // must not force an endless slow-reader reconnect loop.
                  if (Buffer.byteLength(data) > 128 * 1024) data = JSON.stringify({ bookId: watching, loopId: event.data.loopId });
                  writer.send({ id: String(event.sequence), event: event.event, data });
                  cursor = event.sequence;
                }
                if (events.length === 100) again = true;
              } while (again && !stopped);
            } catch { writer.close(); }
            finally { pumping = false; }
          };
          unwatch = await workbenchEvents.watch(watching, () => { void pump(); });
          if (stopped) unwatch();
          else await pump();
        }
        if (sessionId && !stopped) {
          const task = await runAsUser(userId!, () => loadReconciledTaskSnapshot(sessionId));
          if (task) writer.send({ event: "task:snapshot", data: JSON.stringify(task) });
        }
        if (!stopped) {
          keepAlive = setInterval(() => writer.send({ event: "ping", data: "{}" }), 30_000);
          // 受限令牌吊销后，活连接也在 30 秒内停止接收事件。
          authRefresh = setInterval(() => {
            void sseIdentityOf(c, true).then((fresh) => {
              if (!fresh.loggedIn) writer.close();
            }).catch(() => writer.close());
          }, 30_000);
          await ended;
        }
      } finally { writer.close(); }
    });
  });

  /**
   * 这本书的观众。
   *
   * 两份名单是两件事，别合并：
   *   - `spectators` 是**此刻连着**的人（来自活的 SSE 连接）；
   *   - `cast` 是化身在这本书里的人（来自 agent_book），不管现在在不在线。
   * 合成一份的话，「谁在看」和「谁能看」就分不清了。
   */
  app.get("/api/v1/books/:id/spectators", async (c) => {
    const bookId = c.req.param("id");
    const { userId } = await identityOf(c);
    if (!(await canSpectateBook(bookId, userId))) {
      return c.json({ error: "FORBIDDEN", message: "这本书不对你开放。" }, 403);
    }
    const avatars = await listBookAvatars(bookId).catch(() => []);
    return c.json({
      spectators: spectatorsOf(bookId),
      cast: avatars.map((a) => ({ userId: a.userId, name: a.name, handle: a.handle })),
    });
  });

  // --- Model discovery ---

  app.get("/api/v1/services", async (c) => {
    const secrets = await currentUserSecrets();
    const endpoints = getAllEndpoints().filter((ep) => ep.id !== "custom");

    // Fast: only check connection status from secrets, no external API calls.
    const services: Array<{ service: string; label: string; group?: string; connected: boolean; kind?: ServiceConfigEntry["kind"] }> = endpoints.map((ep) => ({
      service: ep.id,
      label: ep.label,
      group: ep.group,
      connected: Boolean(secrets.services[ep.id]?.apiKey),
    })).sort(compareServiceListItems);

    // Add this user’s configured services. Include every entry except those
    // already represented by a built-in endpoint, so custom entries like
    // deepseek / Env LLM / Local LLM all surface in the model-routing list.
    try {
      const config = await loadUserModelConfigView(root);
      const builtinKeys = new Set(endpoints.map((ep) => ep.id));
      for (const svc of normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services)) {
        const key = serviceConfigKey(svc);
        if (builtinKeys.has(key)) continue; // already listed as a built-in endpoint
        services.push({
          service: key,
          label: svc.service === "custom" ? (svc.name ?? "Custom") : (svc.name ?? svc.service),
          group: svc.kind === "video" ? "custom" : undefined,
          connected: (svc.kind === "video" && !svc.sshEndpoint) || Boolean(secrets.services[key]?.apiKey),
          kind: svc.kind,
        });
      }
    } catch { /* no config file */ }

    return c.json({ services });
  });

  app.get("/api/v1/services/config", async (c) => {
    const config = await loadUserModelConfigView(root);
    const llm = (config.llm as Record<string, unknown> | undefined) ?? {};
    const services = normalizeServiceConfig(llm.services).map(service => service.kind === "video"
      ? { ...service, baseUrl: service.baseUrl ?? localH3DefaultBaseUrl }
      : service);
    const envConfig = await readEnvConfigStatus(root);
    return c.json({
      services,
      service: typeof llm.service === "string" ? llm.service : null,
      defaultModel: llm.defaultModel ?? null,
      configSource: "studio" satisfies LLMConfigSource,
      storedConfigSource: normalizeConfigSource(llm.configSource),
      envConfig,
    });
  });

  app.post("/api/v1/services/config/import-env", platformAdminOnly, async (c) => {
    const env = await readEffectiveEnvConfigValues(root);
    if (!env || !env.values.apiKey) {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "未检测到可导入的 LLM 环境变量配置，或缺少 SKOOB_LLM_API_KEY。",
          "No importable LLM environment variable configuration was detected, or SKOOB_LLM_API_KEY is missing.",
        ),
      }, 400);
    }

    const config = await loadRawConfig(root);
    config.llm = config.llm ?? {};
    const llm = config.llm as Record<string, unknown>;
    const existingServices = normalizeServiceConfig(llm.services);
    const explicitService = env.values.service?.trim();
    const guessedService = env.values.baseUrl ? guessServiceFromBaseUrl(env.values.baseUrl) : null;
    const service = explicitService || guessedService || "custom";

    const entry: ServiceConfigEntry = service === "custom"
      ? {
          service: "custom",
          name: "Env LLM",
          ...(env.values.baseUrl ? { baseUrl: env.values.baseUrl } : {}),
        }
      : { service };
    const serviceKey = serviceConfigKey(entry);

    /*
     * 导入进**这个人**的配置，不写 skoob.json。
     *
     * configSource 例外：它是「这台服务从哪儿读配置」的部署级开关，不是个人
     * 选择，仍留在文件里。
     */
    llm.configSource = "studio";
    await saveRawConfig(root, config);

    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const mine = await readUserModelConfig(userId);
    const imported = await saveModels(c, userId, {
      serviceKey,
      // 只并自己加的 custom:*；平台预置的那几家不必抄进每个人的行里。
      services: mergeServiceConfig(
        mine.services,
        [entry],
      ).filter((e) => isCustomServiceId(serviceConfigKey(e)) || isRentalVideoService(e.service)),
      ...(env.values.model ? { defaultModel: env.values.model } : {}),
    });
    if (!imported.ok) return imported.response;
    await saveCurrentUserSecret(serviceKey, env.values.apiKey, { label: serviceKey });
    getRuntimeContext(root).invalidate("models");

    return c.json({
      ok: true,
      source: env.source,
      service: serviceKey,
      defaultModel: env.values.model ?? null,
    });
  });

  /**
   * 保存模型配置 —— **写库，不写 skoob.json**。
   *
   * skoob.json 里那份从此只读，作为平台默认（新用户还没配时看到的东西）；
   * 谁保存的就存进谁的 user_model_config。从前写文件是全局一份：
   * A 改一次默认模型，B 正在跑的创作跟着换。
   */
  app.put("/api/v1/services/config", async (c) => {
    const body = await c.req.json<{ services?: unknown; defaultModel?: string; configSource?: LLMConfigSource; service?: string; gatewayKeyId?: string; rentalVideo?: unknown }>();
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);

    if (body.rentalVideo !== undefined) {
      const parsed = rentalVideoForm.safeParse(body.rentalVideo);
      if (!parsed.success) return c.json({ error: { message: "请填写服务名、SSH 地址、ComfyUI 内部地址和正确的远端路径。" } }, 400);
      const { sshCredential, ...form } = parsed.data;
      const entry = { ...form, sshEndpoint: rentalSshEndpoint(form.sshEndpoint), baseUrl: localH3BaseUrl(form.baseUrl) };
      if (!sshCredential && !(await currentUserSecrets()).services[entry.service]?.apiKey) {
        return c.json({ error: { message: "请输入 SSH 密码或私钥。" } }, 400);
      }
      const saved = await saveModels(c, userId, { upsertService: entry }, sshCredential ? {
        userId, serviceKey: entry.service, apiKey: sshCredential, label: entry.name,
      } : undefined);
      if (!saved.ok) return saved.response;
      getRuntimeContext(root).invalidate("models");
      return c.json({ ok: true, service: entry.service });
    }

    if (body.configSource === "env") {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "Studio 运行时不支持切换到 env；env 只在 CLI/daemon/部署运行时作为覆盖层使用。",
          "The Studio runtime does not support switching to env; env only acts as an override layer in the CLI/daemon/deployment runtimes.",
        ),
      }, 400);
    }
    /*
     * configSource 是**部署级**开关（这台服务从哪儿读配置），不是个人设置——
     * 它仍写 skoob.json。按人存的只有「用哪家、哪个模型、我自己的端点」。
     */
    if (body.configSource !== undefined) {
      const raw = await loadRawConfig(root);
      raw.llm = raw.llm ?? {};
      (raw.llm as Record<string, unknown>).configSource = normalizeConfigSource(body.configSource);
      await saveRawConfig(root, raw);
    }

    /*
     * 只合并本次提交的服务条目，保留该用户其他服务。
     * 内置服务的个人协议、流式和温度也存库；平台目录不受影响。
     */
    const mine = await readUserModelConfig(userId);
    const incoming = body.services !== undefined
      ? mergeServiceConfig(mine.services, normalizeServiceConfig(body.services))
      : undefined;

    const gatewayKey = body.gatewayKeyId !== undefined
      ? await selectedGatewayKey(c, body.service ?? "", body.gatewayKeyId) : undefined;
    const gatewayModels = gatewayKey ? await loadGatewayModelMenu(gatewayKey.apiKey, true, false) : undefined;
    if (gatewayKey && (!body.defaultModel || !gatewayModels?.some(model => model.id === body.defaultModel))) {
      return c.json({ error: "MODEL_NOT_ON_SERVICE", message: "所选模型不在当前 Key 的可用列表中，请重新选择后保存。" }, 400);
    }

    const saved = await saveModels(c, userId, {
      ...(body.service !== undefined ? { serviceKey: body.service } : {}),
      ...(body.defaultModel !== undefined ? { defaultModel: body.defaultModel } : {}),
      ...(incoming !== undefined ? { services: incoming } : {}),
    }, gatewayKey ? {
      userId, serviceKey: "gaotk", apiKey: gatewayKey.apiKey,
      label: gatewayKey.name, source: "platform", upstreamId: gatewayKey.id,
      expiresAt: gatewayKey.expiresAt, issuedByUs: false,
    } : undefined, gatewayModels ? async () => gatewayModels : cachedModelProbe);
    if (!saved.ok) return saved.response;
    if (gatewayModels) {
      modelListByService.set(userModelCacheKey("gaotk"), { models: gatewayModels.map(({ id }) => ({ id })), at: Date.now() });
    } else if (incoming !== undefined) {
      for (const entry of normalizeServiceConfig(body.services)) {
        clearUserModelListCache(userId, serviceConfigKey(entry));
      }
    }
    getRuntimeContext(root).invalidate("models");
    // cleared 非空 = 换服务商时顺手清掉了对不上的旧模型，前端要如实告诉用户。
    return c.json({
      ok: true,
      config: { ...saved.result.config, services: saved.result.config.services.map(({ runtimeProfilePath: _profile, ...entry }) => entry) },
      ...(gatewayKey ? { gatewayKeyId: gatewayKey.id } : {}),
      ...(saved.result.cleared.length > 0 ? { cleared: saved.result.cleared } : {}),
    });
  });

  /**
   * 这个人的生图配置：`overrides.image`。
   *
   * 回落 skoob.json 的 `llm.cover` 只为读**迁移之前**的老数据——写一律进库。
   */
  const coverConfigOf = async (c: Context): Promise<unknown> => {
    const { userId } = await identityOf(c);
    const mine = userId ? await readUserModelConfig(userId) : null;
    const image = mine?.overrides?.image;
    if (image) return image;
    const config = await loadRawConfig(root);
    return (config.llm as Record<string, unknown> | undefined)?.cover;
  };

  app.get("/api/v1/cover/config", async (c) => {
    /*
     * 生图配置存在**用户自己的模型路由**里（overrides.image），不在 skoob.json。
     *
     * 生图和「这一步用哪个模型」本来就是同一个问题，分两处配的结果是：用户在
     * 模型路由里配好了 agnes 生图，封面设置页却显示「未配置」——两处各说各的。
     */
    const cover = normalizeCoverConfig(await coverConfigOf(c));
    const secrets = await currentUserSecrets();
    const keyFor = (service: string): boolean =>
      Boolean(secrets.services[coverSecretKey(service)]?.apiKey || secrets.services[service]?.apiKey);
    // "Configured" = a cover service is selected AND has a key, OR a cover
    // endpoint is provided via env (the CLI/power-user path). This is the gate
    // for the Play auto-illustration toggles.
    const envConfigured = Boolean(
      (process.env.SKOOB_COVER_BASE_URL || process.env.SKOOB_COVER_ENDPOINT)
      && (process.env.SKOOB_COVER_API_KEY || keyFor("kkaiapi")),
    );
    const configured = Boolean(cover?.service && keyFor(cover.service)) || envConfigured;
    return c.json({
      service: cover?.service ?? null,
      model: cover?.model ?? null,
      configured,
      providers: COVER_PROVIDER_PRESETS.map((provider) => ({
        service: provider.service,
        label: provider.label,
        baseUrl: provider.baseUrl,
        defaultModel: provider.defaultModel,
        models: provider.models,
        connected: keyFor(provider.service),
      })),
    });
  });

  app.put("/api/v1/cover/config", async (c) => {
    const body = await c.req.json<{ service?: string; model?: string }>();
    const preset = resolveCoverProviderPreset(body.service);
    if (!preset) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const model = typeof body.model === "string" && preset.models.includes(body.model)
      ? body.model
      : preset.defaultModel;

    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);

    /*
     * 写进这个人的模型路由（overrides.image），不写 skoob.json。
     *
     * 文件那份是全局一份：A 换一次生图服务，B 正在跑的插画跟着换，账也记不到
     * 人头上。合并而不是替换，别把他配的其他用途冲掉。
     */
    const mine = await readUserModelConfig(userId);
    const saved = await saveModels(c, userId, {
      overrides: {
        ...mine.overrides,
        image: { model, service: preset.service },
      },
    });
    if (!saved.ok) return saved.response;
    getRuntimeContext(root).invalidate("models");
    return c.json({ ok: true, service: preset.service, model });
  });

  app.get("/api/v1/cover/secret/:service", async (c) => {
    const service = c.req.param("service");
    if (!resolveCoverProviderPreset(service)) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const secrets = await currentUserSecrets();
    const apiKey = secrets.services[coverSecretKey(service)]?.apiKey ?? "";
    /*
     * 明文只进不出（credential-store 的硬规矩）：页面只确认「配没配」和尾号。
     * 原来这里把整把 key 回给前端预填输入框，token 被偷的人顺手就能拖走
     * 受害者的全套生图 key。
     */
    return c.json({
      configured: apiKey.length > 0,
      hint: apiKey ? `…${apiKey.slice(-4)}` : "",
    });
  });

  app.put("/api/v1/cover/secret/:service", async (c) => {
    const service = c.req.param("service");
    if (!resolveCoverProviderPreset(service)) {
      return c.json({ error: "Unsupported cover service" }, 400);
    }
    const body = await c.req.json<{ apiKey?: string }>();
    const trimmedKey = body.apiKey?.trim() ?? "";
    if (trimmedKey && !isHeaderSafeApiKey(trimmedKey)) {
      return c.json({
        error: pick(
          await currentProjectLanguage(),
          "API Key 包含不能放入 HTTP Authorization header 的字符，请只粘贴原始密钥。",
          "API Key contains characters that cannot go into an HTTP Authorization header. Paste only the raw key.",
        ),
      }, 400);
    }

    const key = coverSecretKey(service);
    if (trimmedKey) await saveCurrentUserSecret(key, trimmedKey, { label: `封面 · ${service}` });
    else await deleteCurrentUserSecret(key);
    clearUserModelListCache(currentIdentity().userId, key);
    return c.json({ ok: true, service });
  });

  app.delete("/api/v1/services/:service", async (c) => {
    const service = c.req.param("service");
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);

    const { removeUserService } = await import("@skoob/core/db");
    await removeUserService(userId, service);
    clearUserModelListCache(userId, service);
    getRuntimeContext(root).invalidate("models");
    /*
     * 同步清项目配置文件里的残留指向：匿名/没存过个人默认的身份会回落到
     * skoob.json 的 llm.service——指着被删的服务就永远解析失败
     * （MODEL_SERVICE_REMOVED）。DB 层 removeUserService 已清，这里补文件层。
     */
    try {
      const raw = await loadRawConfig(root);
      const llm = (raw.llm ?? {}) as Record<string, unknown>;
      if (llm.service === service) {
        delete llm.service;
        delete llm.model;
        await saveRawConfig(root, { ...raw, llm });
      }
    } catch {
      // 配置文件读不了/写不了不拦删服务——指向残留只影响未配置身份的兜底。
    }
    return c.json({ ok: true, service });
  });

  app.post("/api/v1/services/:service/test", async (c) => {
    const service = c.req.param("service");
    const { apiKey, baseUrl, apiFormat, stream, gatewayKeyId, rentalVideo } = await c.req.json<{
      apiKey: string;
      baseUrl?: string;
      apiFormat?: "chat" | "responses";
      stream?: boolean;
      gatewayKeyId?: string;
      rentalVideo?: unknown;
    }>();

    if (isRentalVideoService(service)) {
      const userId = currentIdentity().userId;
      if (!userId) return c.json({ ok: false, error: "请先登录。" }, 401);
      try {
        const draft = rentalVideo === undefined ? undefined : rentalVideoForm.safeParse(rentalVideo);
        if (draft && (!draft.success || draft.data.service !== service)) {
          return c.json({ ok: false, error: "请填写服务名、SSH 地址、ComfyUI 内部地址和正确的远端路径。" }, 400);
        }
        const { baseUrl: detectedUrl, ...model } = await testLocalH3Connection(userId, service, baseUrl, draft?.data);
        return c.json({ ok: true, modelCount: 1, models: [model], detected: { baseUrl: detectedUrl } });
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        return c.json({ ok: false, error: error.message }, error.status as 400);
      }
    }

    const language = await currentProjectLanguage();
    const resolvedBaseUrl = await resolveConfiguredServiceBaseUrl(root, service, baseUrl);
    if (!resolvedBaseUrl) {
      return c.json({
        ok: false,
        error: pick(language, `未知服务商: ${service}`, `Unknown service: ${service}`),
      }, 400);
    }

    const baseService = isCustomServiceId(service) ? "custom" : service;
    const apiKeyOptional = isApiKeyOptionalForEndpoint({
      provider: resolveServiceProviderFamily(baseService) ?? "openai",
      baseUrl: resolvedBaseUrl,
    });
    /*
     * 留空 = 用已存的那把。
     *
     * 详情页不再回明文（那是一条导出通道），所以用户改协议、改 baseUrl 后
     * 点「测试连接」时输入框本来就是空的。不在这里回落，就得逼他把 key
     * 重新粘一遍——而他很可能已经找不到原文了。
     */
    const configuredApiKey = (await currentUserSecrets()).services[service]?.apiKey || "";
    const probeKey = gatewayKeyId !== undefined
      ? (await selectedGatewayKey(c, service, gatewayKeyId)).apiKey
      : apiKey?.trim() || configuredApiKey;
    if (!probeKey && !apiKeyOptional) {
      return c.json({
        ok: false,
        error: pick(language, "API Key 不能为空", "API Key must not be empty"),
      }, 400);
    }

    const rawConfig = await loadRawConfig(root).catch(() => ({} as Record<string, unknown>));
    const llm = (rawConfig.llm as Record<string, unknown> | undefined) ?? {};
    const probe = await probeServiceCapabilities({
      root,
      service,
      apiKey: probeKey,
      baseUrl: resolvedBaseUrl,
      preferredApiFormat: apiFormat,
      preferredStream: stream,
      proxyUrl: typeof llm.proxyUrl === "string" ? llm.proxyUrl : undefined,
      language,
    });

    // B12: 升级响应 shape 为 { probe, chat, ... }，同时保留老字段供 UI 过渡期兼容
    const connectionFailed = pick(language, "连接失败", "Connection failed");
    const probeStatus = {
      ok: probe.ok,
      models: probe.models?.length ?? 0,
      ...(probe.ok ? {} : { error: probe.error ?? connectionFailed }),
    };

    if (!probe.ok) {
      return c.json({
        ok: false,
        error: probe.error ?? connectionFailed,
        probe: probeStatus,
        chat: null,
      }, 400);
    }

    const isOfficialGatewaySync = service === "gaotk" && probe.modelsSource === "api"
      && resolvedBaseUrl.replace(/\/+$/, "") === resolveServiceModelsBaseUrl(service)?.replace(/\/+$/, "");
    let catalogSynced = isOfficialGatewaySync;
    let models = probe.models;
    if (isOfficialGatewaySync) {
      models = await cacheGatewayModelMenu(probeKey, probe.models, true, probeKey === configuredApiKey);
    } else if (!isRentalVideoService(service) && probe.modelsSource === "api" && probeKey) {
      const configuredEntry = await resolveConfiguredServiceEntry(root, service);
      const configuredBaseUrl = await resolveConfiguredServiceBaseUrl(root, service, configuredEntry?.baseUrl);
      const cacheKey = `${userModelCacheKey(service)}::${resolvedBaseUrl ?? ""}::${createHash("sha256").update(probeKey).digest("hex")}`;
      rawServiceModelCache.set(cacheKey, { models: probe.models.map((m) => ({ id: m.id, name: m.name || m.id })), at: Date.now() });
      const textModels = filterTextChatModels(probe.models).map((m) => ({
        id: m.id,
        name: m.name || m.id,
      }));
      for (const id of await configuredStaticModelIds(root, service)) {
        if (!isTextChatModelId(id) || textModels.some((m) => m.id === id)) continue;
        textModels.push({ id, name: id });
      }
      modelListCache.set(cacheKey, { models: textModels, at: Date.now() });
      if (
        probeKey === configuredApiKey
        && (!configuredBaseUrl || (resolvedBaseUrl ?? "").replace(/\/+$/, "") === configuredBaseUrl.replace(/\/+$/, ""))
      ) {
        modelListByService.set(userModelCacheKey(service), { models: textModels.map((m) => ({ id: m.id })), at: Date.now() });
        catalogSynced = true;
      }
      models = textModels;
    }
    return c.json({
      ok: true,
      ...(catalogSynced ? { catalogSynced: true } : {}),
      modelCount: models.length,
      models: modelMenuWithCapabilities(service, models, { baseUrl: probe.baseUrl, apiFormat: probe.apiFormat }),
      selectedModel: probe.selectedModel,
      detected: {
        apiFormat: probe.apiFormat,
        stream: probe.stream,
        baseUrl: probe.baseUrl,
        modelsSource: probe.modelsSource,
      },
      // B12 新字段：两步验证状态
      probe: probeStatus,
      chat: null,  // probeServiceCapabilities 本身只做 probe，chat hello 在 Studio 的 follow-up 调用里单独触发
    });
  });

  app.put("/api/v1/services/:service/secret", async (c) => {
    const service = c.req.param("service");
    const { apiKey } = await c.req.json<{ apiKey: string }>();
    const trimmedKey = apiKey?.trim() ?? "";
    if (trimmedKey) {
      if (!isHeaderSafeApiKey(trimmedKey)) {
        return c.json({
          ok: false,
          error: pick(
            await currentProjectLanguage(),
            "API Key 只能包含可放进 HTTP Authorization header 的非空白 ASCII 字符；请不要粘贴连接失败提示或诊断文本。",
            "API Key may only contain non-whitespace ASCII characters that fit in an HTTP Authorization header; do not paste connection failure hints or diagnostic text.",
          ),
        }, 400);
      }
      await saveCurrentUserSecret(service, trimmedKey, { label: service });
    } else {
      await deleteCurrentUserSecret(service);
    }
    clearUserModelListCache(currentIdentity().userId, service);
    return c.json({ ok: true });
  });

  /*
   * 只回「配没配」和后四位。**不回明文**——从前这个端点直接把 key 吐给前端，
   * 那等于给每个能打到这个接口的人开了一条导出通道。忘了就删了重填。
   */
  app.get("/api/v1/services/:service/secret", async (c) => {
    const service = c.req.param("service");
    const mine = await currentUserCredentialSummaries();
    const hit = mine.find((cred) => cred.serviceKey === service);
    return c.json({ configured: Boolean(hit), last4: isRentalVideoService(service) ? "" : hit?.last4 ?? "", upstreamId: hit?.upstreamId ?? null });
  });

  function modelMenuWithCapabilities<T extends { readonly id: string }>(service: string, models: ReadonlyArray<T>, options: { baseUrl?: string; apiFormat?: "chat" | "responses" } = {}) {
    const endpoint = getAllEndpoints().find(candidate => candidate.id === (isCustomServiceId(service) ? "custom" : service));
    const api = options.apiFormat === "responses" ? "openai-responses" : options.apiFormat === "chat" ? "openai-completions" : endpoint?.api;
    return models.map(model => ({ ...model, thinkingAlwaysOn: resolveRequestCapabilities({
      service, model: model.id, api, baseUrl: options.baseUrl ?? endpoint?.baseUrl, thinkingFormat: endpoint?.compat?.thinkingFormat,
    }).capabilities.thinkingAlwaysOn === true }));
  }

  app.get("/api/v1/services/models", async (c) => {
    const refresh = c.req.query("refresh") === "1";
    const secrets = await currentUserSecrets();
    const endpoints = getAllEndpoints()
      .filter((ep) => ep.id !== "custom" && Boolean(secrets.services[ep.id]?.apiKey));

    const groups = await Promise.all(endpoints.map(async (ep) => ({
      service: ep.id,
      label: ep.label,
      models: ep.id === "gaotk"
        ? await loadGatewayModelMenu(secrets.services[ep.id].apiKey, refresh)
        : modelMenuWithCapabilities(ep.id, ep.models
        .filter((m) => m.enabled !== false)
        .filter((m) => isTextChatModelId(m.id))
        .map((m) => ({
          id: m.id,
          name: m.id,
          ...(typeof m.maxOutput === "number" ? { maxOutput: m.maxOutput } : {}),
          ...(m.contextWindowTokens > 0 ? { contextWindow: m.contextWindowTokens } : {}),
        }))),
    })));

    // 合并 custom 服务(Env LLM 等)的模型,避免前端 groupedModels 只看到
    // 内置端点而选中非默认服务(意图卡请求因此错发到 deepseek)。
    const customGroups = await collectCustomModelGroups(root, secrets, refresh);
    return c.json({ groups: [...groups, ...customGroups] });
  });

/**
 * 读取 skoob.json 中某个服务条目显式声明的静态模型 id 列表。
 *
 * 服务 id 口径与 collectCustomModelGroups 一致:custom 服务为 `custom:<name>`,
 * 其余为服务名本身。读不到配置或该服务没配 models 时返回空数组。
 */
async function configuredStaticModelIds(root: string, serviceId: string): Promise<ReadonlyArray<string>> {
  let config: Record<string, unknown> = {};
  try {
    config = await loadUserModelConfigView(root);
  } catch {
    return [];
  }
  const entries = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services);
  const match = entries.find((entry) => (
    entry.service === "custom" ? `custom:${entry.name ?? "Custom"}` : entry.service
  ) === serviceId);
  return match?.models ?? [];
}

/** 专家团会员闸的属主豁免：创作作品与自拆资产共用图谱的整本归属规则。 */
async function ownsTeamGraph(graphOrSlug: string): Promise<boolean> {
  return ownsBookGraphForUser(graphOrSlug, currentIdentity().userId);
}

/** 智能体模板资产（template 引用 = asset type='agent'）召唤豁免：自己的资产免费。 */
async function ownsAgentAsset(assetId: string): Promise<boolean> {
  const userId = currentIdentity().userId;
  if (!userId) return false;
  const rows = await queryStrict<{ creator_user_id: string | null }>(
    "SELECT creator_user_id FROM asset WHERE type='agent' AND (slug=$1 OR id::text=$1 OR graph_id=$1)", [assetId]);
  return rows.some((row) => row.creator_user_id === userId);
}

/** 单智能体（book-agent 引用）召唤豁免：自己名册上的智能体免费。 */
async function ownsRosterAgent(uid: string): Promise<boolean> {
  const userId = currentIdentity().userId;
  if (!userId) return false;
  const rows = await queryStrict<{ owner_user_id: string | null }>(
    "SELECT owner_user_id FROM agent WHERE uid=$1", [uid]);
  return rows[0]?.owner_user_id === userId;
}

/** 收集 custom 服务(Env LLM 等)的模型组,供 /services/models 与 /services/models/custom 共用。 */
async function collectCustomModelGroups(root: string, secrets: SecretsView, refresh = false) {
  let config: Record<string, unknown> = {};
  try {
    config = await loadUserModelConfigView(root);
  } catch {
    // no config file
  }

  const customs = normalizeServiceConfig((config.llm as Record<string, unknown> | undefined)?.services)
    .filter((s) => s.service === "custom")
    .map((s) => ({
      id: `custom:${s.name ?? "Custom"}`,
      baseUrl: s.baseUrl ?? "",
      label: s.name ?? "Custom",
      apiFormat: s.apiFormat,
      // skoob.json 为该服务显式声明的模型 id（探测失败时的静态兜底）。
      staticModels: s.models ?? [],
    }))
    .filter((s) => s.baseUrl && Boolean(secrets.services[s.id]?.apiKey));

  // Read the project's configured default model once, so that a custom
  // service whose upstream /models probe fails (e.g. the endpoint is
  // unreachable) can still surface a selectable model to the UI.
  const llmConfig = (config.llm as Record<string, unknown> | undefined) ?? {};
  const fallbackModelId =
    typeof llmConfig.defaultModel === "string" ? llmConfig.defaultModel.trim() : "";

  return Promise.all(customs.map(async (s) => {
    const apiKey = secrets.services[s.id].apiKey;
    const cacheKey = `${userModelCacheKey(s.id)}::${s.baseUrl}::${createHash("sha256").update(apiKey).digest("hex")}`;
    const cached = !refresh ? modelListCache.get(cacheKey) : undefined;
    if (cached) {
      return {
        service: s.id,
        label: s.label,
        models: modelMenuWithCapabilities(s.id, cached.models, { baseUrl: s.baseUrl, apiFormat: s.apiFormat }),
      };
    }

    const upstream = await probeModelsFromUpstream(s.baseUrl, apiKey, 10_000);
    if (upstream.length > 0) {
      rawServiceModelCache.set(cacheKey, { models: upstream.map((m) => ({ id: m.id, name: m.name || m.id })), at: Date.now() });
    }
    const models = filterTextChatModels(upstream);

    // 静态兜底:skoob.json 里显式声明的 models 与探测结果取并集。
    // 探测能通时以探测结果为准(带 contextWindow 等元数据),这里只补探测没给出的;
    // 探测被鉴权/限流/网络阻断时(agnes 这类网关的常态),它就是模型菜单的唯一来源,
    // 让用户看到该服务真实可用的多个模型,而不是退化成只剩一个 defaultModel。
    for (const id of s.staticModels) {
      if (!isTextChatModelId(id)) continue;
      if (models.some((m) => m.id === id)) continue;
      models.push({ id, name: id, contextWindow: 0 });
    }

    // Fallback: if probing yields nothing and a valid text-chat default model
    // is configured (and it isn't already present), surface it so the composer
    // keeps a selectable model instead of going empty.
    if (
      models.length === 0
      && fallbackModelId.length > 0
      && isTextChatModelId(fallbackModelId)
      && !models.some((m) => m.id === fallbackModelId)
    ) {
      models.push({ id: fallbackModelId, name: fallbackModelId, contextWindow: 0 });
    }

    if (models.length > 0) {
      modelListCache.set(cacheKey, { models, at: Date.now() });
      modelListByService.set(userModelCacheKey(s.id), { models: models.map((m) => ({ id: m.id })), at: Date.now() });
    }

    return {
      service: s.id,
      label: s.label,
      models: modelMenuWithCapabilities(s.id, models, { baseUrl: s.baseUrl, apiFormat: s.apiFormat }),
    };
  }));
}

  app.get("/api/v1/services/models/custom", async (c) => {
    const secrets = await currentUserSecrets();
    const groups = await collectCustomModelGroups(root, secrets, c.req.query("refresh") === "1");
    return c.json({ groups });
  });

  app.get("/api/v1/services/image-models", async (c) => {
    const language = await currentProjectLanguage();
    return c.json(await collectImageModelCatalog(root, c.req.query("refresh") === "1", {
      userModelCacheKey, gatewayModelCacheKey,
      probe: (service, url, key) => fetchModelsFromServiceBaseUrl(service, url, key, undefined, language),
    }));
  });

  app.get("/api/v1/services/:service/models", async (c) => {
    const service = c.req.param("service");
    if (isRentalVideoService(service)) {
      const userId = currentIdentity().userId;
      if (!userId) return c.json({ models: [] });
      const catalog = await localH3Catalog(userId, service);
      return c.json({ models: catalog.models.map(model => ({ id: model.id, name: model.label })) });
    }
    const refresh = c.req.query("refresh") === "1";
    const secrets = await currentUserSecrets();
    const gatewayKeyId = c.req.query("gatewayKeyId");
    const configuredApiKey = secrets.services[service]?.apiKey || "";
    const apiKey = gatewayKeyId !== undefined
      ? (await selectedGatewayKey(c, service, gatewayKeyId)).apiKey
      : c.req.query("apiKey") || configuredApiKey;

    if (service === "gaotk") return c.json({ models: await loadGatewayModelMenu(apiKey, refresh, apiKey === configuredApiKey) });

    const configuredEntry = await resolveConfiguredServiceEntry(root, service);
    const resolvedBaseUrl = await resolveConfiguredServiceBaseUrl(root, service, configuredEntry?.baseUrl);
    const baseService = isCustomServiceId(service) ? "custom" : service;
    const apiKeyOptional = isApiKeyOptionalForEndpoint({
      provider: resolveServiceProviderFamily(baseService) ?? "openai",
      baseUrl: resolvedBaseUrl,
    });

    // No key = no models, except local/self-hosted endpoints such as Ollama / OpenCode Zen 免费.
    if (!apiKey && !apiKeyOptional) return c.json({ models: [] });

    // Cache by service + resolved baseUrl + apiKey fingerprint; permanent until ?refresh=1
    // or the service config is saved/deleted (which clears modelListCache).
    const cacheKey = `${userModelCacheKey(service)}::${resolvedBaseUrl ?? ""}::${createHash("sha256").update(apiKey).digest("hex")}`;
    if (!refresh) {
      const cached = modelListCache.get(cacheKey);
      if (cached) {
        return c.json({ models: modelMenuWithCapabilities(service, cached.models, { baseUrl: resolvedBaseUrl, apiFormat: configuredEntry?.apiFormat }) });
      }
    }

    // B13: 走 listModelsForService 走 live probe + bank 交叉，返回带元数据的 models
    const enriched = await listModelsForService(
      isCustomServiceId(service) ? "custom" : service,
      apiKey,
      isCustomServiceId(service) ? resolvedBaseUrl ?? undefined : undefined,
    );
    const models = filterTextChatModels(enriched).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.maxOutput !== undefined ? { maxOutput: m.maxOutput } : {}),
      ...(m.contextWindow > 0 ? { contextWindow: m.contextWindow } : {}),
    }));
    // 与 collectCustomModelGroups 同一套语义:补上 skoob.json 为该服务显式声明的
    // 静态模型,保证设置页模型菜单与聊天输入框的模型列表口径一致(探测失败时
    // 两边都不会只剩一个默认模型)。
    for (const id of await configuredStaticModelIds(root, service)) {
      if (!isTextChatModelId(id)) continue;
      if (models.some((m) => m.id === id)) continue;
      models.push({ id, name: id });
    }
    modelListCache.set(cacheKey, { models, at: Date.now() });
    // 同时按服务商记一份：保存配置时要用它校验模型属不属于这家。
    modelListByService.set(userModelCacheKey(service), { models: models.map((m) => ({ id: m.id })), at: Date.now() });
    return c.json({ models: modelMenuWithCapabilities(service, models, { baseUrl: resolvedBaseUrl, apiFormat: configuredEntry?.apiFormat }) });
  });

  /** 设置页与工作台共用用户分组目录；按用户与密钥指纹缓存，新增渠道可刷新。 */
  function gatewayModelCacheKey(apiKey: string) {
    return `${userModelCacheKey("gaotk")}::gateway::${createHash("sha256").update(apiKey).digest("hex")}`;
  }

  async function loadGatewayModelMenu(apiKey: string, refresh = false, updateServiceCache = true) {
    if (!apiKey) return [];
    const serviceKey = userModelCacheKey("gaotk");
    const cacheKey = gatewayModelCacheKey(apiKey);
    const cached = modelListCache.get(cacheKey);
    if (!refresh && cached) return modelMenuWithCapabilities("gaotk", cached.models);
    const probe = await fetchModelsFromServiceBaseUrl("gaotk", resolveServiceModelsBaseUrl("gaotk")!, apiKey, undefined, await currentProjectLanguage());
    if (probe.error) {
      modelListCache.delete(cacheKey);
      if (updateServiceCache) modelListByService.delete(serviceKey);
      throw new ApiError(probe.status ?? 502, probe.code ?? "RELAY_UNAVAILABLE", probe.error);
    }
    return modelMenuWithCapabilities("gaotk", await cacheGatewayModelMenu(apiKey, probe.models, refresh, updateServiceCache));
  }

  async function cacheGatewayModelMenu(apiKey: string, discovered: ServiceProbeResult["models"], refresh: boolean, updateServiceCache: boolean) {
    const cacheKey = gatewayModelCacheKey(apiKey);
    rawServiceModelCache.set(cacheKey, { models: discovered.map(model => ({ id: model.id, name: model.name || model.id })), at: Date.now() });
    const bank = getAllEndpoints().find(ep => ep.id === "gaotk");
    const models = await labelGatewayModels(filterTextChatModels(discovered.map(model => {
      const card = bank?.models.find(card => card.id === model.id);
      return { ...model, contextWindow: card?.contextWindowTokens ?? 0, ...(card ? { maxOutput: card.maxOutput } : {}) };
    })), refresh);
    if (models.length > 0) modelListCache.set(cacheKey, { models, at: Date.now() });
    else modelListCache.delete(cacheKey);
    if (updateServiceCache) modelListByService.set(userModelCacheKey("gaotk"), { models: models.map(({ id }) => ({ id })), at: Date.now() });
    return models;
  }

  // --- Project info ---

  app.get("/api/v1/project", async (c) => {
    let currentConfig: ProjectConfig;
    let raw: Record<string, unknown>;
    try {
      currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
      // Check if language was explicitly set in skoob.json (not just the schema default)
      raw = JSON.parse(await readFile(join(root, "skoob.json"), "utf-8")) as Record<string, unknown>;
    } catch (error) {
      throw new ApiError(
        500,
        "PROJECT_CONFIG_INVALID",
        `Failed to load skoob.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const languageExplicit = "language" in raw && raw.language !== "";

    return c.json({
      name: currentConfig.name,
      language: currentConfig.language,
      languageExplicit,
      model: currentConfig.llm.model,
      provider: currentConfig.llm.provider,
      baseUrl: currentConfig.llm.baseUrl,
      stream: currentConfig.llm.stream,
      temperature: currentConfig.llm.temperature,
    });
  });

  app.get("/api/v1/skills", async (c) => {
    const { userId } = await identityOf(c);
    const filter = SkillDirectoryFilterSchema.safeParse({ domain: c.req.query("domain"), scene: c.req.query("scene"), output: c.req.query("output") });
    if (!filter.success) throw new ApiError(400, "INVALID_SKILL_CLASSIFICATION", "技能创作类型、业务场景或适用输出无效");
    return c.json(await loadStudioSkills(root, userId, c.req.query("summary") === "1", filter.data));
  });

  app.get("/api/v1/prompt-packs", async (c) => {
    const prompts = await Promise.all(
      listBuiltinPrompts().map((prompt) => toStudioPromptPackPrompt(root, prompt)),
    );
    return c.json({
      packs: listBuiltinPromptPacks(),
      prompts,
    });
  });

  app.put("/api/v1/prompt-packs/:promptId", async (c) => {
    // 覆盖文件是全机一份：一个用户改，所有用户的提示词都跟着变。收 admin。
    if (!(await isAdminRequest(c))) {
      throw new ApiError(403, "ADMIN_REQUIRED", "提示词覆盖是平台级配置，仅管理员可改。");
    }
    const promptId = normalizeStudioPromptId(c.req.param("promptId"));
    const payload = await c.req.json().catch(() => {
      throw new ApiError(400, "INVALID_PROMPT_PACK_PAYLOAD", "Prompt pack payload must be JSON");
    });
    const content = payload && typeof payload === "object" && "content" in payload
      ? (payload as { readonly content?: unknown }).content
      : undefined;
    if (typeof content !== "string") {
      throw new ApiError(400, "INVALID_PROMPT_PACK_PAYLOAD", "content must be a string");
    }

    const file = promptOverridePath(root, promptId);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, "utf-8");
    const prompt = listBuiltinPrompts().find((item) => item.id === promptId);
    return c.json({ prompt: await toStudioPromptPackPrompt(root, prompt!) });
  });

  app.delete("/api/v1/prompt-packs/:promptId", async (c) => {
    if (!(await isAdminRequest(c))) {
      throw new ApiError(403, "ADMIN_REQUIRED", "提示词覆盖是平台级配置，仅管理员可改。");
    }
    const promptId = normalizeStudioPromptId(c.req.param("promptId"));
    const file = promptOverridePath(root, promptId);
    await rm(file, { force: true });
    const prompt = listBuiltinPrompts().find((item) => item.id === promptId);
    return c.json({ prompt: await toStudioPromptPackPrompt(root, prompt!) });
  });

  /**
   * 当前登录用户 id（与上传/发布链路同一个来源：请求头）。
   * 未登录返回 undefined —— 归属校验会放行（没有身份就没有「别人的东西」）。
   */
  const currentUserId = (): string | undefined => currentIdentity().userId ?? undefined;

  /**
   * 归属守卫 —— 别人的东西不能直接改，只能复制一份到自己名下。
   *
   * 此前 skills / agent-templates / genres 的写接口**没有任何归属校验**，
   * 谁都能改内置资产和别人发布的资产。这不只是产品问题，是安全洞。
   *
   * 资产库未启用（本地开发）时放行：单机模式没有「别人」，也就没有归属问题。
   */
  const assertCanWrite = async (
    c: { req: { header(name: string): string | undefined } },
    type: "genre" | "agent" | "setting",
    slug: string,
  ): Promise<void> => {
    if (!isAssetRegistryEnabled()) return;
    const userId = currentUserId();
    const verdict = await canWrite({ type, slug, ...(userId ? { userId } : {}) });
    if (!verdict.allowed) {
      throw new ApiError(
        403, "ASSET_FORBIDDEN", verdict.reason,
        verdict.suggestFork ? { suggestFork: true, slug, type } : undefined,
      );
    }
  };

  /**
   * 复制一份到自己名下 —— 归属守卫指向的那条出路。
   *
   * 这是「别人的东西不能直接改」能成立的前提：拒绝之后必须有一个能走的下一步，
   * 否则用户就是被卡死。复制出来的是**他自己的资产**，可以自由改、再发布、
   * 再被别人复制，谱系靠 forked_from 串起来。
   *
   * 书不给复制：同一本书拆两遍会把图谱分裂成两张互不相干的图，要改走勘误。
   */
  app.post("/api/v1/assets/fork", async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      type?: "genre" | "agent" | "setting"; slug?: string; newSlug?: string;
    };
    if (!body.type || !body.slug) {
      throw new ApiError(400, "INVALID_PAYLOAD", "需要 type 与 slug");
    }
    if (!isAssetRegistryEnabled()) {
      // 单机模式没有「别人」，复制没有意义——直接改本地文件即可。
      return c.json({ ok: false, message: "未启用资产库，本地资产可直接编辑。" });
    }
    const userId = currentUserId();
    if (!userId) throw new ApiError(401, "LOGIN_REQUIRED", "复制资产需要先登录。");
    const result = await forkAsset({
      type: body.type, slug: body.slug, userId,
      ...(body.newSlug ? { newSlug: body.newSlug } : {}),
    });
    if (!result.asset) throw new ApiError(400, "FORK_FAILED", result.error ?? "复制失败");
    return c.json({ ok: true, asset: result.asset });
  });

  /**
   * 技能落库 —— 文件之外的那一半。
   *
   * ── 为什么写文件之后还要入库 ──
   *
   * 读路径已经走库了（按订阅发给各人），写路径只写文件的话，用户新建的技能
   * 永远进不了自己的订阅列表——建完就消失，看起来像没保存成功。流派上刚踩过
   * 同一个坑。
   *
   * ── 为什么顺手订阅给他自己 ──
   *
   * 自己写的技能当然要能用。不自动订阅的话，他得先建、再去能力市场找到它、
   * 再点一次订阅——中间那两步没有任何意义。
   *
   * 文件仍然写：本机跑 CLI / 单机模式还靠它，而且它是这份内容的另一个副本。
   */
  const persistSkillToDb = async (
    c: Context,
    skill: Pick<CapabilitySkillManifest, "id" | "name" | "description" | "catalogGroup" | "creationDomains" | "applicationScenes" | "outputModalities" | "presentation">,
    markdown: string,
  ): Promise<void> => {
    const { userId } = await identityOf(c);
    const assetId = await upsertCapability({
      type: "skill",
      id: skill.id,
      title: skill.name,
      summary: skill.description ?? "",
      catalogGroup: skill.catalogGroup,
      creationDomains: skill.creationDomains, applicationScenes: skill.applicationScenes, outputModalities: skill.outputModalities, presentation: skill.presentation,
      creatorUserId: userId,
      // 自己写的先是私有的——公开要过审，那是另一条路。
      visibility: userId ? "private" : "public",
      files: [{ path: "SKILL.md", content: markdown }],
    });
    if (!assetId) {
      console.warn(`[skill] ${skill.id} 文件已写，但没登记进 asset —— 列表里会看不到它`);
      return;
    }
    // 自己写的技能自动订阅：不然建完还要去市场里再点一次，那两步没有意义。
    if (userId) {
      await subscribeCapability({ userId, assetId, source: "user" }).catch((error: unknown) => {
        console.warn(`[skill] ${skill.id} 已入库但订阅失败：${String(error)}`);
      });
    }
  };

  app.post("/api/v1/skills", async (c) => {
    const payload = await c.req.json().catch(() => {
      throw new ApiError(400, "INVALID_SKILL_PAYLOAD", "Skill payload must be JSON");
    });
    const skill = normalizeSkillPayload(payload);
    // 新建同名时也要校验：同 id 若已属内置或他人，这就是覆盖别人的东西。
    await assertCanWrite(c, "setting", skill.id);
    // 只写库。技能内容在 asset_content，订阅关系决定谁能用。
    await persistSkillToDb(c, skill, serializeProjectSkill(skill));
    void mirrorSkillToGraph(skill);
    return c.json({ skill: toStudioSkill(skill, root, new Set([skill.id])) });
  });

  app.put("/api/v1/skills/:skillId", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    await assertCanWrite(c, "setting", id);
    const payload = await c.req.json().catch(() => {
      throw new ApiError(400, "INVALID_SKILL_PAYLOAD", "Skill payload must be JSON");
    });
    const skill = normalizeSkillPayload(payload, id);
    await persistSkillToDb(c, skill, serializeProjectSkill(skill));
    void mirrorSkillToGraph(skill);
    return c.json({ skill: toStudioSkill(skill, root, new Set([skill.id])) });
  });

  app.delete("/api/v1/skills/:skillId", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    await assertCanWrite(c, "setting", id);

    /*
     * 库里那份也要删——只删文件的话，它仍在订阅列表里，读路径照样把它发出去，
     * 用户会以为删除没生效。
     *
     * 只删**自己造的**：平台内置的技能不属于任何人，个人删除应该是退订，
     * 不是把它从平台上抹掉。
     */
    const { userId: skillOwner } = await identityOf(c);
    if (skillOwner) {
      const mine = (await listCapabilities({ type: "skill", userId: skillOwner }))
        .find((cap) => cap.id === id && cap.creatorUserId === skillOwner);
      if (mine) await deleteCapability(mine.assetId);
      else {
        // 内置技能：个人删除 = 退订，平台那份留着给别人。
        const platform = (await listCapabilities({ type: "skill", userId: skillOwner }))
          .find((cap) => cap.id === id);
        if (platform) await unsubscribeCapability(skillOwner, platform.assetId);
      }
    }
    void removeSkillFromGraph(id);
    return c.json({ ok: true });
  });

  // --- 能力资产(图谱 Genre/AgentTemplate/NovelTemplate)——斜杠菜单与天王技能库 ---

  // 图谱能力资产清单(下载安装状态 = 对应 project skill 是否存在)。
  app.get("/api/v1/capabilities", async (c) => {
    const engine = await getTianyanEngine();
    /*
     * 「已安装」= **这个人订阅了它**，不再是「本地有没有这个文件」。
     * 技能进库之后没有本地文件；而文件那个判据在多用户下本来就是错的
     * ——一个人装了所有人都显示已安装。
     */
    const { userId: capViewer } = await identityOf(c);
    const [genres, templates, subscribed, novelTemplates] = await Promise.all([
      engine.graphBuilder.listGenres(),
      engine.graphBuilder.loadAgentTemplate({}),
      capViewer ? listSubscribed({ userId: capViewer, type: "skill" }) : Promise.resolve([]),
      novelSkillService().listNovelSkills(capViewer)
        .then(skills => skills.map(skill => ({ id: skill.skillId, name: skill.name, sourceBookId: skill.sourceBookId }))),
    ]);
    const projectSkillIds = new Set(subscribed.map((cap) => cap.id));
    const [genreIds, templateIds, skillIds] = await Promise.all([visibleTemplateIds("genre", capViewer), visibleTemplateIds("agent", capViewer), visibleTemplateIds("skill", capViewer)]);
    return c.json({
      genres: genres.filter((g) => genreIds.has(g.id)).map((genre) => ({
        id: genre.id,
        zhName: genre.zhName,
        // 本地流派库(有 file_path=本地 md 源)→ 直接引用;平台流派(仅图谱)→ 下载安装。
        local: Boolean(genre.filePath),
        installed: projectSkillIds.has(capabilitySkillId("genre", genre.id)),
      })),
      templates: templates.filter((t) => templateIds.has(t.id)).map((template) => ({
        id: template.id,
        zhName: template.zhName || template.name,
        name: template.name,
        domain: template.domain,
        // 内置/拆书/派生模板在本地代码或拆书产物里 → 直接引用;平台模板 → 下载安装。
        local: template.source !== "platform",
        installed: projectSkillIds.has(capabilitySkillId("template", template.id)),
      })),
      novelTemplates: novelTemplates.filter((t) => skillIds.has(t.id)).map((template) => ({
        id: template.id,
        name: template.name,
        sourceBookId: template.sourceBookId,
        local: true,
        installed: true, // 拆书技能发布时已落在 .skoob/skills,本地即已装
      })),
    });
  });

  // 能力资产下载安装:图谱内容 → 本地 project skill(确定性 id,可在聊天中引用)。
  app.post("/api/v1/capabilities/:kind/:id/install", async (c) => {
    const kind = c.req.param("kind");
    if (kind !== "genre" && kind !== "template") {
      throw new ApiError(400, "INVALID_CAPABILITY_KIND", `Capability kind must be genre or template: ${kind}`);
    }
    const rawId = c.req.param("id");
    const access = await assetAccessGate(c, kind === "genre" ? "genre" : "agent", rawId, true);
    if (access) return access;
    const engine = await getTianyanEngine();
    let manifest: CapabilitySkillManifest;
    if (kind === "genre") {
      const genre = await engine.graphBuilder.loadGenreById(rawId);
      if (!genre) throw new ApiError(404, "CAPABILITY_NOT_FOUND", `Genre not found: ${rawId}`);
      const id = capabilitySkillId("genre", rawId);
      // 副标题=这个流派本身是什么（2026-10-29 用户裁决：禁模板）。真实定义句
      // 从流派 md 内容解析（badge 徽章 + summary 一句话定位），与天王流派面板同源。
      let genreSummary = "", genreBadge = "";
      try {
        const profile = parseGenreProfile(genre.content);
        genreSummary = profile.profile.summary ?? "";
        genreBadge = profile.profile.badge ?? "";
      } catch { /* 图谱内容解析不出就退回通用句 */ }
      const description = genreSummary || `流派设定:${genre.zhName}`;
      manifest = CapabilitySkillManifestSchema.parse({
        id,
        name: genre.zhName,
        description,
        whenToUse: genreBadge ? `${genreBadge} · ${description}` : description,
        triggers: [genre.zhName],
        sessionKinds: ["category:novel", "step:worldbuilding", "capability:genre"],
        promptPacks: [],
        toolHints: [],
        contextNeeds: [],
        body: `# ${genre.zhName} 流派设定\n\n${genre.content}`,
        source: "project",
      });
    } else {
      const templates = await engine.graphBuilder.loadAgentTemplate({ id: rawId });
      const template = templates[0];
      if (!template) throw new ApiError(404, "CAPABILITY_NOT_FOUND", `Agent template not found: ${rawId}`);
      const id = capabilitySkillId("template", rawId);
      manifest = CapabilitySkillManifestSchema.parse({
        id,
        name: template.zhName || template.name,
        description: `智能体分类模板:${template.zhName || template.name}(平台能力库下载)`,
        whenToUse: `需要${template.zhName || template.name}类型角色的行为、目标与关系模板时引用。`,
        triggers: [template.zhName, template.name, ...template.keywords],
        sessionKinds: ["category:novel", "step:character", "capability:template"],
        promptPacks: [],
        toolHints: [],
        contextNeeds: [],
        body: `# ${template.zhName || template.name} 分类模板\n\n${template.content}`,
        source: "project",
      });
    }
    /*
     * 「安装」能力资产 = 登记进库 + 订阅给这个人。
     * 原来是写 `.skoob/skills/<id>/SKILL.md`——所有用户共用一个目录。
     */
    const { userId: installer } = await identityOf(c);
    const assetId = await upsertCapability({
      type: "skill",
      id: manifest.id,
      title: manifest.name,
      summary: manifest.description,
      creatorUserId: null,      // 平台能力，不记到装它的人头上
      visibility: "public",
      files: [{ path: "SKILL.md", content: serializeProjectSkill(manifest) }],
    });
    if (assetId && installer) {
      await subscribeCapability({ userId: installer, assetId, source: "user" });
    }
    void mirrorSkillToGraph(manifest);
    return c.json({ skill: toStudioSkill(manifest, root, new Set([manifest.id])) });
  });

  // --- 智能体模板管理(天王引擎「智能体模板」Tab:查看/编辑/新增/删除) ---
  // 内置模板 source=builtin(启动注册,内容来自代码);手动新增/编辑 source=manual(用户数据,
  // 图谱持久,启动内置注册不覆盖)。模板与流派/设定无父子关联,独立 Tab 管理。

  /**
   * 智能体模板的归属登记 —— 与技能的 persistSkillToDb 同一套思路。
   *
   * 模板本体在图谱，但归属（谁创建的）住在 asset 表：canWrite 只认 asset 的
   * creator_user_id。只写图谱不登记的话，创建者本人的「编辑/删除」就永远
   * 过不了归属守卫——这是「能新增不能修改」的根子。
   * 自己建的先是私有（自用）；要给全平台用是另一条发布链路，这里不管。
   */
  const persistAgentTemplateOwnership = async (
    c: Context,
    template: { readonly id: string; readonly name: string; readonly zhName: string; readonly content: string },
  ): Promise<void> => {
    const { userId } = await identityOf(c);
    if (!userId) return;   // 未登录（单机模式）：没有归属可言，图谱照常用
    await upsertCapability({
      type: "agent",
      id: template.id,
      title: template.zhName || template.name,
      summary: template.content.slice(0, 200),
      creatorUserId: userId,
      visibility: userId ? "private" : "public",
      files: [{ path: "template.md", content: template.content }],
    });
  };

  registerAgentTemplateReadRoutes(app, relationGraphPort);

  app.post("/api/v1/agent-templates", async (c) => {
    const payload = await c.req.json<Record<string, unknown>>().catch(() => {
      throw new ApiError(400, "INVALID_TEMPLATE_PAYLOAD", "Template payload must be JSON");
    });
    const template = normalizeAgentTemplatePayload(payload);
    await assertCanWrite(c, "agent", template.id);
    const engine = await getTianyanEngine();
    await engine.graphBuilder.upsertAgentTemplate(template);
    await persistAgentTemplateOwnership(c, template);
    return c.json({ template });
  });

  app.put("/api/v1/agent-templates/:id", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("id"), "templateId");
    await assertCanWrite(c, "agent", id);
    const payload = await c.req.json<Record<string, unknown>>().catch(() => {
      throw new ApiError(400, "INVALID_TEMPLATE_PAYLOAD", "Template payload must be JSON");
    });
    const template = normalizeAgentTemplatePayload(payload, id);
    const engine = await getTianyanEngine();
    await engine.graphBuilder.upsertAgentTemplate(template);
    await persistAgentTemplateOwnership(c, template);
    return c.json({ template });
  });

  app.delete("/api/v1/agent-templates/:id", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("id"), "templateId");
    await assertCanWrite(c, "agent", id);
    const engine = await getTianyanEngine();
    const removed = await engine.graphBuilder.removeAgentTemplate(id);
    if (!removed) throw new ApiError(404, "TEMPLATE_NOT_FOUND", `Manual agent template not found: ${id}`);
    // 图谱删了，归属登记（以及它带出的内容/订阅）也要清，别留孤儿。
    const cap = await findCapabilityBySlug("agent", id);
    if (cap) await deleteCapability(cap.assetId);
    return c.json({ ok: true, id });
  });

  // --- 设定模板库(天王引擎「设定模板」:全局设定资产,14 大域+拆书+派生) ---

  app.get("/api/v1/settings-library", async (c) => {
    const engine = await getTianyanEngine();
    return c.json({ settings: await engine.graphBuilder.loadSettings({}) });
  });

  // --- 全局智能体资产(天王引擎「智能体资产」:跨书生成的画像卡片——固定资产) ---

  app.get("/api/v1/agent-assets", async (c) => {
    const engine = await getTianyanEngine();
    return c.json({ agents: await engine.graphBuilder.listAgentAssets() });
  });

  // --- Skill 图谱统一存储(平台化技能库)——下载/上传/状态 ---

  // 图谱技能库清单(Skill 节点 + 本地已装标记;builtin 视为随客户端内置)。
  /* ── 能力订阅：技能 / 流派 / 智能体统一走这几条 ── */

  /**
   * 能力市场：平台上看得到的 + 我订阅了哪些。
   *
   * 两份一起给，前端才画得出「已订阅 / 未订阅」的开关；分两次拉的话，
   * 中间那一下会先把所有项都画成未订阅，闪一下再跳回去。
   */
  app.get("/api/v1/capabilities/:type", async (c) => {
    const type = c.req.param("type");
    if (!["skill", "genre", "agent", "setting", "team"].includes(type)) {
      return c.json({ error: "INVALID_TYPE", message: `不支持的能力类型：${type}` }, 400);
    }
    const { userId } = await identityOf(c);
    const [all, mine] = await Promise.all([
      listCapabilities({ type: type as never, userId }),
      userId ? listSubscribed({ userId, type: type as never, includeDisabled: true }) : Promise.resolve([]),
    ]);
    const byId = new Map(mine.map((m) => [m.assetId, m]));
    return c.json({
      capabilities: all.map((a) => ({
        ...a,
        subscribed: byId.has(a.assetId),
        enabled: byId.get(a.assetId)?.enabled ?? false,
        source: byId.get(a.assetId)?.source ?? null,
      })),
    });
  });

  /**
   * 发布一个能力：私有草稿 → 公开候选（待审）。
   *
   * ── 草稿不落文件服务器，发布才落 ──
   *
   * 草稿会改很多遍，每存一次就传一次对象存储纯属浪费；而且草稿只有作者要读，
   * 库里那份（asset_content）就够了。发布意味着「这一版要给别人用」，那时才
   * 值得落一份到文件服务器——它是分发用的副本，也是库出问题时还能取回内容的
   * 那一份。
   *
   * 没配对象存储也能发布：内容仍在库里，只是少了那份副本。这是**可选组件**，
   * 不该拦住核心流程。
   */
  /** 这个资产是不是一本多写作者的书（asset.type='book' 且 slug 就是书 id）。 */
  const coCreatedBookOfAsset = async (assetId: string): Promise<{ bookId: string; title: string; ownerId: string } | null> => {
    const rows = await queryStrict<{ type: string; slug: string }>("SELECT type, slug FROM asset WHERE id::text = $1", [assetId]).catch(() => []);
    if (rows[0]?.type !== "book") return null;
    const book = await readBook(rows[0].slug).catch(() => null);
    if (!book?.ownerUserId || !needsRoomGate(await bookWriters(book.id))) return null;
    return { bookId: book.id, title: book.title, ownerId: book.ownerUserId };
  };
  bookConsensus.register("publish", async (request) => {
    const assetId = String(request.payload.assetId ?? "");
    const owner = (await readBook(request.bookId))?.ownerUserId;
    if (!owner) throw new Error("书已经不在了");
    if (request.payload.libraryWork === true) {
      await publishLibraryTextWork(root, "long", request.bookId, owner);
      return "作品已公开为模板。";
    }
    const blobKey = await archiveCapabilityContent(assetId);
    if (!await publishCapability({ userId: owner, assetId, ...(blobKey ? { blobKey } : {}) })) throw new Error("资产不属于这本书的发起人，没能发布");
    return "已提交发布，过审后其他人就能订阅。";
  });

  app.post("/api/v1/library/works/long/:id/template", async c => {
    const { userId } = await identityOf(c);
    if (!userId) throw new ApiError(401, "LOGIN_REQUIRED", "请先登录。");
    const bookId = c.req.param("id");
    if (!await canWriteBook(bookId, userId)) throw new ApiError(404, "RESOURCE_NOT_FOUND", "作品不存在或无权公开。");
    const result = await bookConsensus.requestOrRun({ bookId, action: "publish", requestedBy: userId,
      payload: { target: "library-template", libraryWork: true, summary: "把这部作品公开到书库模板" } });
    return "consensus" in result
      ? c.json({ pending: true, message: "已在编剧室发起公开确认，等全体写作者同意后发布。" }, 202)
      : c.json({ message: result.executed });
  });
  app.route("/", libraryWorkTemplateRoutes(root));

  app.post("/api/v1/capabilities/:assetId/publish", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const assetId = c.req.param("assetId");

    // 共创的书公开到模板库：任何写作者都能提议，全体写作者同意后以书主名义发布（全员确认卡）。
    const coBook = await coCreatedBookOfAsset(assetId);
    if (coBook && await canWriteBook(coBook.bookId, userId)) {
      const result = await bookConsensus.requestOrRun({
        bookId: coBook.bookId, action: "publish", requestedBy: userId,
        payload: { target: assetId, assetId, summary: `把《${coBook.title}》公开到模板库` },
      });
      if ("consensus" in result) return c.json({ ok: false, pending: true, consensus: result.consensus, message: "共创的书公开要全体写作者同意，已在编剧室发起确认。" }, 202);
      return c.json({ ok: true, message: result.executed });
    }

    // 落对象存储的细节在 core（S3 客户端是它的依赖，不该漏到这一层）。
    const blobKey = await archiveCapabilityContent(assetId);
    const ok = await publishCapability({ userId, assetId, ...(blobKey ? { blobKey } : {}) });
    if (!ok) return c.json({ error: "NOT_YOURS", message: "只能发布自己创建的能力。" }, 403);
    return c.json({
      ok: true,
      // 如实告诉前端有没有落文件——没配对象存储时用户该知道少了那份副本。
      archived: Boolean(blobKey),
      message: "已提交发布，过审后其他人就能订阅。",
    });
  });

  /** 撤回发布：公开候选 → 私有草稿。 */
  app.post("/api/v1/capabilities/:assetId/unpublish", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const ok = await unpublishCapability(c.req.param("assetId"), userId);
    if (!ok) return c.json({ error: "NOT_YOURS", message: "只能撤回自己创建的能力。" }, 403);
    return c.json({ ok: true });
  });

  /** 订阅 / 开关。`enabled=false` 是留着先不用，DELETE 才是不要了。 */
  app.put("/api/v1/capabilities/:assetId/subscription", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = (await c.req.json<{ enabled?: unknown }>().catch(() => ({}))) as { enabled?: unknown };
    await subscribeCapability({
      userId,
      assetId: c.req.param("assetId"),
      enabled: body.enabled !== false,
    });
    return c.json({ ok: true });
  });

  app.delete("/api/v1/capabilities/:assetId/subscription", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    await unsubscribeCapability(userId, c.req.param("assetId"));
    return c.json({ ok: true });
  });

  /**
   * 把平台内置的技能默认订阅给我。
   *
   * 新用户进来该有一套能用的技能，而不是空列表——「什么都没有」和「有但没开」
   * 对新人是同一种劝退。老用户点一下也能把内置那批补齐。
   */
  app.post("/api/v1/capabilities/:type/subscribe-builtins", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const type = c.req.param("type");
    if (!["skill", "genre", "agent", "setting", "team"].includes(type)) {
      return c.json({ error: "INVALID_TYPE", message: `不支持的能力类型：${type}` }, 400);
    }
    return c.json({ added: type === "skill" ? await generalAgentService.skills.installDefaults(userId) : await subscribeBuiltins(userId, type as never) });
  });

  app.get("/api/v1/skills/store", async (c) => {
    const { userId } = await identityOf(c);
    const filter = SkillDirectoryFilterSchema.safeParse({ domain: c.req.query("domain"), scene: c.req.query("scene"), output: c.req.query("output") });
    if (!filter.success) throw new ApiError(400, "INVALID_SKILL_CLASSIFICATION", "技能创作类型、业务场景或适用输出无效");
    return c.json({ skills: await generalAgentService.skills.market(userId, filter.data) });
  });

  /** 已安装技能的启停（enabled=false=留着先不用；卸载走 uninstall）。 */
  app.put("/api/v1/skills/:skillId/enabled", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown };
    if (typeof body.enabled !== "boolean") return c.json({ error: "INVALID_ENABLED", message: "enabled 必须是布尔值。" }, 400);
    const id = c.req.param("skillId");
    const numeric = /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
    const rows = await queryStrict<{ assetId: string }>(
      `SELECT id::text AS "assetId" FROM asset WHERE type='skill' AND ${numeric ? "id=$1" : "slug=$1"} LIMIT 1`, [id]);
    if (!rows[0]) return c.json({ error: "SKILL_NOT_FOUND", message: "技能不存在。" }, 404);
    try {
      return c.json(await generalAgentService.skills.setEnabled(userId, rows[0].assetId, body.enabled));
    } catch (error) {
      if (error instanceof GeneralAgentError && error.code === "SKILL_NOT_FOUND") {
        return c.json({ error: "NOT_INSTALLED", message: "这份技能还没有安装，先安装再启停。" }, 404);
      }
      throw error;
    }
  });

  /** 风格资产目录：我的 + 公开已过审，供书的文风选择器与蒸馏入口使用。 */
  app.get("/api/v1/skills/style", async (c) => {
    const { userId } = await identityOf(c);
    const styles = await query<{ slug: string; title: string; summary: string; creatorUserId: string | null; updatedAt: string }>(
      `SELECT slug, title, summary, creator_user_id AS "creatorUserId",
              to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS "updatedAt"
         FROM asset WHERE type='skill' AND subtype=$1
          AND (creator_user_id=$2 OR (visibility='public' AND review_status='approved'))
         ORDER BY updated_at DESC LIMIT 200`,
      [STYLE_ASSET_SUBTYPE, userId]);
    return c.json({
      styles: styles.map(s => ({ ...s, mine: s.creatorUserId !== null && s.creatorUserId === userId })),
    });
  });

  /**
   * 蒸馏：上传任意文本（自己的稿子或他人作品），风格分析师提炼成可挂载的风格资产。
   * 谁触发用谁的模型（谁触发谁付费）；复述原文会注入纠偏重试一次，再失败如实透出换模型。
   */
  app.post("/api/v1/skills/style/distill", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = await c.req.json().catch(() => ({})) as { name?: unknown; text?: unknown; note?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const text = typeof body.text === "string" ? body.text : "";
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : undefined;
    // 名称可空：不指定时后端用风格概述自动命名；传了则限 40 字。
    if (name.length > 40) return c.json({ error: "INVALID_NAME", message: "风格名称不能超过 40 字。" }, 400);
    const MIN_TEXT = 1_000, MAX_TEXT = 500_000;
    if (text.length < MIN_TEXT) return c.json({ error: "TEXT_TOO_SHORT", message: `文本太短（至少 ${MIN_TEXT} 字），风格分析需要足够的样本。` }, 400);
    if (text.length > MAX_TEXT) return c.json({ error: "TEXT_TOO_LONG", message: `文本超过 ${MAX_TEXT} 字上限，请截取最有代表性的部分。` }, 400);
    const userLlm = await resolveCurrentUserLLM(root);
    if (!userLlm) return c.json({ error: "LLM_NOT_CONFIGURED", message: "未配置可用的模型，无法蒸馏。请先到「设置 → 模型」配置。" }, 503);
    const result = await distillStyleAsset({ userId, name, text, ...(note ? { note } : {}), client: userLlm.client, model: userLlm.model });
    if (!result.ok) {
      const status = result.error === "LLM_NOT_CONFIGURED" ? 503 : 502;
      return c.json({ error: result.error, message: result.message }, status);
    }
    return c.json({ assetId: result.assetId, slug: result.slug, retries: result.retries });
  });

  /** 手动补生成：某本已拆完的书还没落风格资产时补一口（拆书收口自动生成的主路径之外）。 */
  app.post("/api/v1/skills/style/from-deconstruction", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const body = await c.req.json().catch(() => ({})) as { slug?: unknown; sourceId?: unknown };
    const slug = typeof body.slug === "string" ? body.slug : "";
    if (!slug) return c.json({ error: "INVALID_SLUG", message: "缺少书目 slug。" }, 400);
    const engine = await getTianyanEngine(slug);
    // 书名优先取拆书源登记的标题；这本书可能没建过创作书行，readBook 会落空成 slug。
    const sourceTitle = (await readSourceRow(slug).catch(() => null))?.title ?? null;
    const result = await generateDeconstructionStyleAsset({
      graph: engine.neo4j, root, slug,
      title: sourceTitle ?? (await readBook(slug).catch(() => null))?.title ?? slug,
      ...(typeof body.sourceId === "string" ? { sourceId: body.sourceId } : {}),
    });
    if (!result.assetId) return c.json({ error: "STYLE_SKIPPED", message: result.skipped ?? "风格资产生成失败。" }, 422);
    return c.json({ assetId: result.assetId, slug: result.slug });
  });

  // 详情也沿用共享加载器；卸载不影响既有可访问版本的链接。
  app.get("/api/v1/skills/:skillId", async (c) => {
    const id = c.req.param("skillId");
    const gate = await assetAccessGate(c, "skill", id);
    if (gate) return gate;
    const { userId } = await identityOf(c);
    const numeric = /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
    const rows = await queryStrict<{ assetId: string; id: string; version: number; creatorUserId: string | null }>(
      `SELECT id::text AS "assetId",slug AS id,version,creator_user_id AS "creatorUserId" FROM asset WHERE type='skill' AND ${numeric ? "id=$1" : "slug=$1"}`, [id]);
    const asset = rows.find(row => userId && row.creatorUserId === userId) ?? (rows.length === 1 ? rows[0] : undefined);
    if (!asset) throw new ApiError(404, "SKILL_NOT_FOUND", "请用资产编号读取具体技能");
    const version = c.req.query("version") === undefined ? Number(asset.version) : Number(c.req.query("version"));
    if (!Number.isSafeInteger(version) || version < 1) throw new ApiError(400, "INVALID_SKILL_VERSION", "技能版本无效");
    const { manifest, metadataSource } = await generalAgentService.skills.loadInstructions(userId ?? "", asset.assetId, version);
    return c.json({ skill: { ...toStudioSkill({ ...manifest, assetId: asset.assetId }, root, new Set(userId === asset.creatorUserId ? [asset.assetId] : [])), assetId: asset.assetId, version, metadataSource } });
  });

  app.post("/api/v1/skills/:skillId/install", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    return c.json(await generalAgentService.skills.install(userId, c.req.param("skillId")));
  });

  // 卸载只解除用户的装载关系，资产和旧会话引用保留。
  app.post("/api/v1/skills/:skillId/uninstall", async (c) => {
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    return c.json(await generalAgentService.skills.uninstall(userId, c.req.param("skillId")));
  });

  // 本地 project skill → 图谱(上传发布;图谱是平台技能库的真相源)。
  app.post("/api/v1/skills/:skillId/publish", async (c) => {
    const id = normalizeStudioSkillId(c.req.param("skillId"), "skillId");
    // 发布是把这份写法公开给全平台装——内置的和别人的不能借你的手顶到平台上。
    await assertCanWrite(c, "setting", id);
    const configured = await loadConfiguredCapabilitySkills();
    const skill = await createSkillRegistry(configured).loadSkill(id);
    if (!skill) throw new ApiError(404, "SKILL_NOT_FOUND", `Skill not found: ${id}`);
    await mirrorSkillToGraph(skill);
    return c.json({ ok: true, skillId: id });
  });

  app.get("/api/v1/project/files/:file{.+}", async (c) => {
    const file = resolveProjectImageFile(root, c.req.param("file"));

    try {
      // 短篇封面/影游图这些实体在对象存储，读走门面（本地 dev 落盘同旧）。
      const { readFileBinary } = await import("@skoob/core");
      const content = Buffer.from(await readFileBinary(file.resolved));
      return new Response(content, {
        headers: {
          "Content-Type": file.contentType,
          "Cache-Control": "no-store",
        },
      });
    } catch {
      return c.notFound();
    }
  });

  app.get("/api/v1/project/artifacts/:file{.+}", async (c) => {
    const file = resolveProjectTextArtifactFile(root, c.req.param("file"));

    try {
      const { readFile: readManaged } = await import("@skoob/core");
      const content = await readManaged(file.resolved, "utf-8");
      return c.json({
        path: file.relPath,
        content,
        contentType: file.contentType,
        size: Buffer.byteLength(content, "utf-8"),
      });
    } catch {
      return c.notFound();
    }
  });

  app.put("/api/v1/project/artifacts/:file{.+}", async (c) => {
    const file = resolveProjectTextArtifactFile(root, c.req.param("file"));
    const body = await c.req.json<unknown>().catch(() => null);
    const content = body && typeof body === "object" && "content" in body
      ? (body as { readonly content?: unknown }).content
      : undefined;
    if (typeof content !== "string") {
      throw new ApiError(400, "INVALID_PROJECT_ARTIFACT_BODY", "content must be a string");
    }

    const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
    await mkdirManaged(dirname(file.resolved), { recursive: true });
    await writeManaged(file.resolved, content);
    return c.json({
      ok: true,
      path: file.relPath,
      contentType: file.contentType,
      size: Buffer.byteLength(content, "utf-8"),
    });
  });

  // --- Config editing ---

  app.put("/api/v1/project", async (c) => {
    // skoob.json 是部署级单文件：A 改 temperature/language，B 正在跑的任务
    // 跟着变。平台化后这是管理员域，不再人人可写。
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "平台配置仅管理员可改。" }, 403);
    }
    const updates = await c.req.json<Record<string, unknown>>();
    const configPath = join(root, "skoob.json");
    try {
      const raw = await readFile(configPath, "utf-8");
      const existing = JSON.parse(raw);
      // Merge LLM settings
      if (updates.temperature !== undefined) {
        existing.llm.temperature = updates.temperature;
      }
      if (updates.stream !== undefined) {
        existing.llm.stream = updates.stream;
      }
      if (updates.language === "zh" || updates.language === "en") {
        existing.language = updates.language;
      }
      const { writeFile: writeFileFs } = await import("node:fs/promises");
      await writeFileFs(configPath, JSON.stringify(existing, null, 2), "utf-8");
      return c.json({ ok: true });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  app.get("/api/v1/project/detection", async (c) => {
    const raw = JSON.parse(await readFile(join(root, "skoob.json"), "utf-8"));
    return c.json({ detection: raw.detection ?? null });
  });

  app.put("/api/v1/project/detection", async (c) => {
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "平台配置仅管理员可改。" }, 403);
    }
    const { detection } = await c.req.json<{ detection?: unknown }>();
    const configPath = join(root, "skoob.json");
    const raw = JSON.parse(await readFile(configPath, "utf-8"));
    if (detection === null) {
      delete raw.detection;
    } else {
      const parsed = DetectionConfigSchema.safeParse(detection);
      if (!parsed.success) {
        return c.json({ error: parsed.error.issues.map((issue) => issue.message).join("; ") }, 400);
      }
      raw.detection = parsed.data;
    }
    const { writeFile: writeFileFs } = await import("node:fs/promises");
    await writeFileFs(configPath, JSON.stringify(raw, null, 2), "utf-8");
    return c.json({ ok: true, detection: raw.detection ?? null });
  });

  // --- Truth files browser ---

  // P1-13:节点完整档案——按 nodeUuid 查 node_cards(角色/势力/地图/功法卡完整字段)。
  app.get("/api/v1/books/:id/node-card/:nodeUuid", async (c) => {
    const id = c.req.param("id");
    const nodeUuid = c.req.param("nodeUuid");
    try {
      // 前端直接查图谱(Neo4j——Entity 节点 = 本体信息 + 智能体画像)——不再走 tianmo.db node_cards。
      const cfg = (await state.loadBookConfig(id).catch(() => null)) as { tianyanGraphId?: string } | null;
      const graphId = cfg?.tianyanGraphId;
      if (!graphId) return c.json({ card: null });
      const engine = await getTianyanEngine();
      let props = await engine.graphBuilder.getNodeByUuid(graphId, nodeUuid);
      if (!props) {
        // uuid 不匹配时按节点名兜底(节点名 = 卡名)。
        const name = c.req.query("name");
        if (name?.trim()) {
          props = await engine.graphBuilder.getNodeByName(graphId, name.trim());
        }
      }
      if (!props) return c.json({ card: null });
      const graphProps = props;
      const uid = typeof graphProps.agent_uid === "string" ? graphProps.agent_uid : "";
      const current = uid ? await readCurrentCharacterProfileForGraph(uid, graphProps) : null;
      if (current) props = { ...current.profile, type: graphProps.type,
        summary: String(current.current.profileExtra?.summary || current.current.bio || current.current.persona || graphProps.summary || "") };
      const payload: Record<string, unknown> = {};
      if (typeof props.attributes === "string") {
        try { payload.attributes = JSON.parse(props.attributes); } catch { payload.attributes = props.attributes; }
      }
      for (const key of ["persona", "bio", "appearance", "goal", "conflict", "abilities", "relationships", "growth", "behavior", "tier", "type", "summary", "profile", "memory", "growth_timeline", "major_events"]) {
        if (props[key]) payload[key] = typeof props[key] === "string" ? props[key] : JSON.stringify(props[key]);
      }
      // per-agent 记忆(memory——JSON 数组)——解析供前端展示。
      if (typeof props.memory === "string") {
        try { payload.memory = JSON.parse(props.memory); } catch { /* keep raw */ }
      }
      if (typeof props.growth_timeline === "string") {
        try { payload.growth_timeline = JSON.parse(props.growth_timeline); } catch { /* keep raw */ }
      }
      if (typeof props.major_events === "string") {
        try { payload.major_events = JSON.parse(props.major_events); } catch { /* keep raw */ }
      }
      // persona 六块(标准智能体——JSON 字符串)——解析进 payload 供前端结构化展示。
      if (typeof props.persona === "string") {
        try { payload.persona = JSON.parse(props.persona); } catch { /* keep raw */ }
      }
      // 关联关系 + 活动(图谱上下文——节点能查到连到谁/干了什么)。
      const nodeName = String(graphProps.name ?? "");
      const relations = await engine.graphBuilder.getNodeRelations(graphId, nodeName);
      const events = await engine.graphBuilder.getNodeEvents(graphId, nodeName);
      return c.json({ card: { name: String(props.name ?? nodeName), ...(uid ? { agentUid: uid } : {}), cardType: String(props.type ?? "ENTITY"), summary: String(current ? props.summary : props.profile ?? props.summary ?? ""), payload: JSON.stringify(payload) },
        ...(current ? { agentUid: current.agentUid, profile: current.profile, media: current.media, mediaRef: current.mediaRef } : {}), relations, events });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[node-card] read failed: ${message}`);
      return c.json({ card: null });
    }
  });

  app.get("/api/v1/books/:id/truth", async (c) => {
    const id = c.req.param("id");
    // 复用聚合逻辑:truth 文件列表(核心文件区 + 天衍配置),与 /books/:id 同源。
    return c.json({ files: await listBookTruthFiles(state.bookDir(id)).catch(() => []) });
  });





  // --- Logs ---

  app.get("/api/v1/logs", async (c) => {
    const logPath = join(root, "skoob.log");
    try {
      const content = await readFile(logPath, "utf-8");
      const lines = content.trim().split("\n").slice(-100);
      const entries = lines.map((line) => {
        try { return JSON.parse(line); } catch { return { message: line }; }
      });
      return c.json({ entries });
    } catch {
      return c.json({ entries: [] });
    }
  });

  // --- Agent chat ---

  app.get("/api/v1/interaction/session", async (c) => {
    const session = await loadProjectSession(root);
    const activeBookId = await resolveSessionActiveBook(root, session);
    return c.json({
      session: activeBookId && session.activeBookId !== activeBookId
        ? { ...session, activeBookId }
        : session,
      activeBookId,
    });
  });

  // Play worlds are created and advanced by the play_start / play_step agent
  // tools (worldId === sessionId). The HUD only needs to read a run's state,
  // so just the run-detail endpoint remains; the old save-slot list/create
  // endpoints were only used by the removed standalone play page.
  // 互动剧的 run 归属跟世界走：别人的 worldId 一律 404（平台模式）。
  const assertWorldAccess = async (c: Context): Promise<void> => {
    const { canAccessWorkspace, isWorkspaceStorageEnabled } = await import("@skoob/core/db");
    if (!isWorkspaceStorageEnabled()) return;
    const worldId = c.req.param("worldId");
    if (worldId && !(await canAccessWorkspace("worlds", worldId, currentIdentity().userId))) {
      throw new ApiError(404, "NOT_FOUND", "not found");
    }
  };

  app.get("/api/v1/play/runs/:worldId/:runId", async (c) => {
    await assertWorldAccess(c);
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const store = new PlayStore(root);
    const db = await openPlayGraphFor(worldId, runId);
    const [transcript, currentState, world] = await Promise.all([
      store.readTranscript(worldId, runId),
      store.loadCurrentState(worldId, runId).catch(() => null),
      store.loadWorld(worldId).catch(() => null),
    ]);
    // 只读，不用 flush。
    const graph = db.snapshot();

    // Merge generated illustrations (decoupled sidecar) onto entities so the
    // HUD can render portraits/stills without touching the event-sourced graph.
    const runDir = store.runDir(worldId, runId);
    const [manifest, imageSettings] = await Promise.all([
      readPlayImageManifest(runDir),
      readPlayImageSettings(runDir),
    ]);
    const imageUrlFor = (file?: string): string | undefined =>
      file ? `/api/v1/play/runs/${encodeURIComponent(worldId)}/${encodeURIComponent(runId)}/images/${encodeURIComponent(file)}` : undefined;
    const sceneImageUrls = Object.fromEntries(
      Object.entries(manifest)
        .filter(([key, entry]) => key.startsWith("scene-turn-") && entry.status === "ready" && entry.file)
        .map(([key, entry]) => [key, imageUrlFor(entry.file)]),
    );
    const entitiesWithImages = (graph.entities ?? []).map((entity: { id: string }) => {
      const entry = manifest[entity.id];
      return entry?.status === "ready" && entry.file
        ? { ...entity, imageUrl: imageUrlFor(entry.file) }
        : entity;
    });

    // Illustration of the current moment, if one was generated for this turn.
    const sceneTurn = (currentState as { turn?: number } | null)?.turn ?? 0;
    const sceneEntry = manifest[`scene-turn-${sceneTurn}`];
    const sceneImageUrl = sceneEntry?.status === "ready" ? imageUrlFor(sceneEntry.file) : undefined;

    return c.json({
      worldId,
      runId,
      title: world?.title ?? null,
      transcript,
      currentState,
      graph: { ...graph, entities: entitiesWithImages },
      imageSettings,
      sceneImageUrls,
      ...(sceneImageUrl ? { sceneImageUrl } : {}),
    });
  });

  // --- Interactive-world illustration (Play auto-config images) ---

  app.put("/api/v1/play/runs/:worldId/:runId/image-settings", async (c) => {
    await assertWorldAccess(c);
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const body = await c.req.json<Partial<PlayImageSettings>>().catch(() => ({} as Partial<PlayImageSettings>));
    const settings: PlayImageSettings = {
      actors: Boolean(body.actors),
      moments: Boolean(body.moments),
      inventory: Boolean(body.inventory),
    };
    const runDir = new PlayStore(root).runDir(worldId, runId);
    await writePlayImageSettings(runDir, settings);
    return c.json({ ok: true, imageSettings: settings });
  });

  app.post("/api/v1/play/runs/:worldId/:runId/generate-image", async (c) => {
    await assertWorldAccess(c);
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    type GenerateImageBody = {
      target: "entity" | "scene";
      entityId?: string;
      sceneText?: string;
      sceneKey?: string;
    };
    const body = await c.req.json<GenerateImageBody>().catch(() => ({ target: "entity" } as GenerateImageBody));

    const store = new PlayStore(root);
    const runDir = store.runDir(worldId, runId);
    const [world, currentState] = await Promise.all([
      store.loadWorld(worldId).catch(() => null),
      store.loadCurrentState(worldId, runId).catch(() => null),
    ]);
    const worldContext = world
      ? {
        premise: world.premise,
        worldContract: world.worldContract,
        visualContract: world.visualContract,
      }
      : undefined;

    let key: string;
    let prompt: string;
    if (body.target === "scene") {
      // The current moment defaults to the rendered scene projection so the UI
      // can offer a one-tap "illustrate this moment" without re-sending prose.
      const sceneText = (
        (body.sceneText ?? "").trim()
        || (await store.readProjection(worldId, runId, "projections/scene.md").catch(() => "")).trim()
      );
      if (!sceneText) return c.json({ error: "no current scene to illustrate" }, 400);
      key = body.sceneKey?.trim() || `scene-turn-${(currentState as { turn?: number } | null)?.turn ?? 0}`;
      prompt = buildPlaySceneImagePrompt(sceneText, worldContext);
    } else {
      const entityId = body.entityId?.trim();
      if (!entityId) return c.json({ error: "entityId is required for an entity image" }, 400);
      const db = await openPlayGraphFor(worldId, runId);
      const graph = db.snapshot(); // 只读，不用 flush
      const entity = (graph.entities ?? []).find((e: { id: string }) => e.id === entityId) as
        | { id: string; type: string; label: string; summary?: string }
        | undefined;
      if (!entity) return c.json({ error: `entity not found: ${entityId}` }, 404);
      key = entity.id;
      prompt = buildPlayEntityImagePrompt(entity, worldContext);
    }

    try {
      const entry = await generatePlayImage({ root, runDir, key, prompt });
      const url = entry.status === "ready" && entry.file
        ? `/api/v1/play/runs/${encodeURIComponent(worldId)}/${encodeURIComponent(runId)}/images/${encodeURIComponent(entry.file)}`
        : undefined;
      // 图片就绪随事件推送(play:image-ready):前端不再 2s 有界探测
      // GET play/runs/:worldId/:runId 等产物就绪,收到事件即渲染。
      if (url) {
        broadcast("play:image-ready", { worldId, runId, key, url });
      }
      return c.json({ key, ok: entry.status === "ready", ...entry, ...(url ? { url } : {}) });
    } catch (e) {
      // Resolution failure = cover API not configured.
      return c.json({ error: e instanceof Error ? e.message : String(e), needsCoverConfig: true }, 400);
    }
  });

  app.get("/api/v1/play/runs/:worldId/:runId/images/:file", async (c) => {
    await assertWorldAccess(c);
    const worldId = normalizeApiBookId(c.req.param("worldId"), "worldId") ?? "default-world";
    const runId = normalizeApiBookId(c.req.param("runId"), "runId") ?? "default-run";
    const file = c.req.param("file");
    if (!file || file.includes("/") || file.includes("..") || file.includes("\0")) {
      return c.json({ error: "Invalid image file" }, 400);
    }
    const runDir = new PlayStore(root).runDir(worldId, runId);
    try {
      // 图片实体在对象存储（uploads 同款工作区路由），读走门面。
      const { readFileBinary: readFileFs } = await import("@skoob/core");
      const content = Buffer.from(await readFileFs(join(runDir, "images", file)));
      const ext = file.split(".").pop()?.toLowerCase() ?? "";
      const contentType = ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
      return new Response(content, { headers: { "Content-Type": contentType } });
    } catch {
      return c.notFound();
    }
  });

  // -- Per-book session endpoints --

  app.get("/api/v1/sessions", async (c) => {
    const bookId = c.req.query("bookId");
    const sessions = await listBookSessions(root, bookId === undefined ? null : bookId === "null" ? null : bookId);
    return c.json({ sessions });
  });

  /**
   * 会话归属门禁。列表已经按人过滤，但按 id 直连的路由原来一条都没验——
   * sessionId 是 `timestamp-random` 格式，猜到就能读别人的对话、删别人的
   * 会话、中止别人正在跑的生成。读和写同一道门：无主的老会话放行（存量
   * 数据没有归属可言），有主且不是你 → 404，不暴露存在性。
   */
  /**
   * 闸门确认之后的收尾（落盘、大纲仿真摘要、世界观触发天衍流水线）。
   * 人点确认（/agent loop_review）与编剧室定案回写（writers-room）共用这一份。
   */
  const afterLoopConfirmed = async (bookId: string, loopId: string, stepId: string, loopSnapshot: unknown, sessionId?: string): Promise<void> => {
    const confirmed = loopSnapshot as WorkflowSnapshot;
    await writeConfirmedOutputsToStory(root, bookId, { ...confirmed, steps: confirmed.steps.filter(step => step.id === stepId) }, storyWritesFor(bookId), false).catch((error) => {
      console.warn(`[creation-loop] SSE review persist skipped: ${error instanceof Error ? error.message : String(error)}`);
    });
    // 并行注入:大纲 review 时——读仿真摘要(outline-sim-summary.md)注入 preOutlineSummary(骨架后修正)。
    const snapSteps = (loopSnapshot as { steps?: ReadonlyArray<{ id?: string; type?: string }> } | null)?.steps;
    const confirmedStepType = snapSteps?.find((st) => st.id === stepId)?.type;
    if (stepId.includes("outline") || confirmedStepType === "outline") {
      void (async () => {
        try {
          const cfg2 = (await state.loadBookConfig(bookId).catch(() => null)) as { tianyanGraphId?: string } | null;
          if (cfg2?.tianyanGraphId) {
            const simDir = join(dataDir(root), "tianyan-runs", bookId);
            const summaryPath = join(simDir, "outline-sim-summary.md");
            const summary = await readFile(summaryPath, "utf-8").catch(() => "");
            if (summary.trim()) {
              // 仿真素材注入(后续步骤/大纲修正参考)。
              console.log(`[creation-loop] outline sim summary injected (parallel): ${bookId}`);
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[creation-loop] outline sim inject skipped: ${message}`);
        }
      })();
    }
    // 世界观确认后:启动延后的天衍流水线(本体/建图/画像——基于已确认的世界观)。
    // 没有会话（编剧室定案回写）时交给 service 的 onStepConfirmed：它自己找这本书的会话跑同一条流水线。
    if (sessionId && (stepId.includes("worldview") || confirmedStepType === "worldview")) {
      void runDeferredTianyanPipeline({
        bookId, loopId, sessionId,
      });
    }
  };

  /** The original review side effects, shared by explicit chat and workbench commands. */
  const reviewBookWorkflow = async ({ ownerId, bookId, loopId, stepId, decision, feedback, promptRefs, sessionId, isRetry = false }: {
    ownerId: string | null; bookId: string | null; loopId: string; stepId: string; decision: "confirm" | "reject";
    feedback?: string; promptRefs: ReturnType<typeof selectedPromptReferences>; sessionId?: string; isRetry?: boolean;
  }) => {
    let loopSnapshot: unknown;
// 步骤 id 归一:产出消息卡的 stepId 是 step.type(如 chapter_plan),
// 但 workflow 里步骤 id 可能带序号后缀(chapter_plan-1)。review 必须
// 用完整 id,否则报「step is not awaiting review」。按 type 前缀匹配。
let reviewStepId = stepId;
// 双击确认:第二发直接退回,别去 review 一个已经推过的步骤。
if (!claimReview(loopId)) {
  throw new ApiError(409, "LOOP_REVIEW_IN_FLIGHT", "该步骤正在确认中,请稍候。");
}
try {
  await assertPromptWorkflowOwner({ ownerId, bookId: bookId ?? "", loopId });
  if (bookId) await creationLoopRuntime.controls.persistRequestThinking(bookId);
  if (promptRefs.length && decision === "reject") {
    const binding = await bindWorkflowPromptReferences({ ownerId: ownerId,
      bookId: bookId ?? "", loopId, refs: promptRefs,
      readSnapshot: () => ensureLoopWorkflow(bookId ?? "", loopId, "interaction"),
      action: { kind: "review", stepId } });
    reviewStepId = binding.reviewStepId!;
  } else {
    try {
      // workflow 缺失时重建(重启中断恢复)。
      const currentStatus = await ensureLoopWorkflow(bookId ?? "", loopId, decision === "confirm" ? "interaction" : "state");
      const stepById = (currentStatus.steps ?? []).find((st) => st.id === stepId);
      if (!stepById) {
        // 优先匹配 awaiting_review 的步骤(章节循环多轮正文时,type 前缀
        // 匹配会命中已确认的 chapter_write-1——find 返回第一个就报
        // 「not awaiting review」。当前待审的才是 review 目标。
        const pendingSteps = (currentStatus.steps ?? []).filter((st) =>
          st.type === stepId || (st.id ?? "").startsWith(`${stepId}-`));
        const stepByType = pendingSteps.find((st) => st.status === "awaiting_review")
          ?? pendingSteps[0];
        if (stepByType?.id) reviewStepId = stepByType.id;
      }
    } catch {
      // status 读取失败:用原始 stepId(服务端自会报错)。
    }
  }
  loopSnapshot = await creationLoopRuntime.service.review(loopId, reviewStepId, { decision, ...(feedback ? { feedback } : {}) }, { resultView: decision === "confirm" ? { view: "progress", targetStepId: reviewStepId } : { view: "workbench" } });
  if (promptRefs.length && decision === "confirm") {
    await bindWorkflowPromptReferences({ ownerId: ownerId,
      bookId: bookId ?? "", loopId, refs: promptRefs, readSnapshot: () => creationLoopRuntime.service.status(loopId, { view: "state" }),
      action: { kind: "confirmed", stepId: reviewStepId } });
  }
} finally {
  releaseReview(loopId);
}
// 编剧室（多人共创）：主笔的确认被改成「提交评审」——闸门还停在这一步，不落盘、不推进。
const roomDeferred = decision === "confirm"
  && (loopSnapshot as WorkflowSnapshot | null)?.status === "awaiting_review"
  && (loopSnapshot as WorkflowSnapshot | null)?.currentStepId === reviewStepId;
// 确认后落盘(大纲/角色等核心文件写书内 story)——对齐原 HTTP review 端点行为。
if (!roomDeferred && decision === "confirm" && typeof bookId === "string" && bookId) {
  await afterLoopConfirmed(bookId, loopId, reviewStepId, loopSnapshot, sessionId);
}
if (decision === "confirm") loopSnapshot = await creationLoopRuntime.service.status(loopId, { view: "workbench" });
broadcast("creation-loop:reviewed", { bookId: bookId, loopId, stepId, decision, retry: isRetry, snapshot: loopSnapshot });
// 带修改意见的驳回是重写请求，与 regenerate 一样立即重跑当前步。
// 没有修改意见的单纯驳回仍保持暂停，由用户决定后续动作。
if (bookId && !roomDeferred && (decision === "confirm" || isRetry || Boolean(feedback?.trim()))) {
  advanceInBackground(bookId, loopId, creationLoopRuntime.service, loopStatusBroadcast, root, loopSnapshot as WorkflowSnapshot,
    decision === "reject" ? false : undefined, storyWritesFor(bookId));
}
    return { snapshot: loopSnapshot as WorkflowSnapshot, roomDeferred };
  };

  const bookInteraction: import("./general-agent/interaction.js").AgentInteractionPort = {
    async read(ownerId, binding) {
      if (!await canWriteBook(binding.id, ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "作品不存在或不可编辑", 404);
      const config = await state.loadBookConfig(binding.id) as BookConfig & { creationLoop?: { loopId?: string; status?: string } };
      const loopId = config.creationLoop?.loopId;
      let snapshot: WorkflowSnapshot | null;
      try {
        if (loopId && config.creationLoop?.status === "pending") {
          // A pending intent may not have a Plan yet. Read any existing snapshot
          // first so a stale book status cannot hide a workflow that already ran.
          try { snapshot = await creationLoopRuntime.service.status(loopId, { view: "interaction" }); }
          catch (error) {
            if (!(error instanceof Error) || error.message !== `Workflow ${loopId} not found.`) throw error;
            snapshot = null;
          }
        } else snapshot = loopId ? await ensureLoopWorkflow(binding.id, loopId, "interaction") : null;
      }
      catch (error) {
        if (!(error instanceof ApiError) || error.code !== "CREATION_INITIALIZING") throw error;
        // The initializer owns this book, but has not written the Plan yet.
        // Keep its conversation available; no review target exists until then.
        return { binding, status: "running", running: true, message: "正在初始化创作，完成后自动更新", target: null, actions: [] };
      }
      return projectBookInteraction(binding, snapshot);
    },
    async execute(ownerId, command) {
      if (!await canWriteBook(command.binding.id, ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "作品不存在或不可编辑", 404);
      const snapshot = await runAsUser(ownerId, async () => {
        const bookId = command.binding.id, loopId = command.target.workflowId;
        await bookWorkspaceRuntime?.prepareWrite(bookId, currentIdentity());
        await assertBookExecutionWritable(bookId, true);
        if (command.kind === "confirm" || command.kind === "reject") await writersRoomOf?.assertCanDrive(bookId, ownerId);
        if (command.kind === "pause") return creationLoopRuntime.controls.pause(bookId, loopId);
        if (command.kind === "cancel") throw new GeneralAgentError("INTERACTION_UNSUPPORTED", "此创作流程不支持取消后续生成", 409);
        const execute = async () => {
          if (command.kind === "confirm" || command.kind === "reject") {
            if (!command.target.stepId) throw new GeneralAgentError("INTERACTION_CONFLICT", "待审步骤已变化，请刷新后重试", 409);
            const stepId = command.target.stepId, decision = command.kind;
            const reviewed = await withRequestThinkingOverride(command.thinking ?? requestThinkingOverride(), () => reviewBookWorkflow({ ownerId, bookId, loopId, stepId,
              decision, feedback: command.feedback, promptRefs: [] }));
            return reviewed.snapshot;
          }
          if (command.kind === "retry") {
            const workflow = await creationLoopRuntime.service.status(loopId, { view: "interaction", targetStepId: command.target.stepId });
            // Author retries belong to the existing workflow controls, including effects-only recovery.
            const recovered = await retryCreationPendingEffects({command,workflow,controls:creationLoopRuntime.controls});
            if (recovered) return recovered;
            const targetStepId = command.target.stepId ?? workflow.currentStepId;
            const step = workflow.steps.find(candidate => candidate.id === targetStepId);
            if (step?.type === "chapter_write") {
              if (workflow.status !== "failed" || workflow.currentStepId !== step.id || step.status !== "failed") return workflow;
              return creationLoopRuntime.controls.restartFailedChapter(bookId, loopId, step.id, command.target.version);
            }
            // Idempotently return already-advanced non-chapter steps after an uncertain retry.
            if (workflow.status !== "failed" && workflow.status !== "paused") return workflow;
          }
          return creationLoopRuntime.controls.resume(bookId,loopId);
        };
        if (command.model) {
          try { await validateCreationModelSelection(command.model.service, command.model.model); }
          catch (error) {
            // Validation rejected this exact selection before any paid domain action.
            throw new GeneralAgentError("MODEL_SELECTION_INVALID", `换模型失败:${error instanceof Error ? error.message : String(error)}`, 400);
          }
          return withExecutionModel(ownerId, command.model, execute);
        }
        return execute();
      });
      return projectBookInteraction(command.binding, snapshot);
    },
  };

  const assertSessionAccess = async (c: Context, sessionId: string): Promise<void> => {
    const { userId } = await identityOf(c);
    if (await canReadAgentSession(sessionId, userId)) return;
    throw new ApiError(404, "SESSION_NOT_FOUND", "Session not found");
  };

  /** 已存在的书必须能写（发起人 / 共创者）；还不存在的书（建书会话）放行。 */
  const assertBookWritable = async (c: Context, bookId: string): Promise<void> => {
    if (await bookOwnerId(bookId) === undefined) return;
    if (await canWriteBook(bookId, (await identityOf(c)).userId)) { await bookWorkspaceRuntime?.prepareWrite(bookId,await identityOf(c)); await assertBookExecutionWritable(bookId, true); return; }
    throw new ApiError(403, "NOT_YOUR_BOOK", "这不是你的书。");
  };

  app.get("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    await assertSessionAccess(c, sessionId);
    const session = await loadBookSession(root, sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    const task = await loadReconciledTaskSnapshot(sessionId);
    const ownerId = (await identityOf(c)).userId;
    const projected = ownerId ? await projectCanonicalBookSession(generalAgentService.store, ownerId, session) : session;
    return c.json({ session: projected, ...(task ? { task } : {}) });
  });

  app.post("/api/v1/sessions", async (c) => {
    const body = await c.req.json<{ bookId?: string | null; sessionId?: string; sessionKind?: string; playMode?: string; creationStrategy?: string }>().catch(() => ({}));
    const bookId = normalizeApiBookId((body as { bookId?: unknown }).bookId, "bookId");
    const sessionKind = normalizeStudioSessionKind(
      (body as { sessionKind?: unknown }).sessionKind,
      bookId ? "book" : "chat",
    );
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    const creationStrategy = normalizeCreationStrategy((body as { creationStrategy?: unknown }).creationStrategy);
    const sessionId = (body as { sessionId?: string }).sessionId;
    // sessionId 只允许 timestamp-random 格式；防止注入任意文件名
    const safeSessionId = sessionId && /^[0-9]+-[a-z0-9]+$/.test(sessionId) ? sessionId : undefined;
    // 复用现成 id 是幂等路径，但别人的会话不能借它探存在性、更不能续写。
    if (safeSessionId) await assertSessionAccess(c, safeSessionId);
    // 会话不能绑到别人的书上（否则 /agent 就能借这个会话操作别人的书）。
    // 书还不存在是建书会话的正常情况，放行。
    if (bookId) await assertBookWritable(c, bookId);
    const session = await createAndPersistBookSession(
      root,
      bookId,
      safeSessionId,
      sessionKind,
      {
        ...(playMode ? { playMode } : {}),
        creationStrategy,
      },
    );
    // 客户端可以用同一个 sessionId 重新创建会话：移除删除标记，
    // 让新会话的生产任务可以正常持久化快照。
    deletedSessionIds.delete(session.sessionId);
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId/play-mode", async (c) => {
    const body = await c.req.json<{ playMode?: string }>().catch(() => ({}));
    const playMode = normalizeStudioPlayMode((body as { playMode?: unknown }).playMode);
    if (!playMode) {
      throw new ApiError(400, "INVALID_PLAY_MODE", "playMode is required");
    }
    const existing = await loadBookSession(root, c.req.param("sessionId"));
    if (!existing) return c.json({ error: "Session not found" }, 404);
    await assertSessionAccess(c, existing.sessionId);
    const session = await createAndPersistBookSession(
      root,
      existing.bookId,
      existing.sessionId,
      existing.sessionKind,
      { playMode },
    );
    return c.json({ session });
  });

  app.put("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    await assertSessionAccess(c, sessionId);
    const body = await c.req.json<{ title?: string }>().catch(() => ({}) as { title?: string });
    const title = body.title?.trim();
    if (!title) {
      throw new ApiError(400, "INVALID_SESSION_TITLE", "Session title is required");
    }

    const session = await renameBookSession(root, sessionId, title);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ session });
  });

  app.delete("/api/v1/sessions/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    await assertSessionAccess(c, sessionId);
    // 先标记删除，再中止任务：任务被中止后的错误持久化会检查这个标记，
    // 不会把已删除会话的快照文件重建出来。
    deletedSessionIds.add(sessionId);
    const controller = await findRunningTaskController(sessionId);
    controller?.abort();
    await Promise.all([
      deleteBookSession(root, sessionId),
      deleteStudioTaskSnapshot(root, sessionId),
    ]);
    return c.json({ ok: true });
  });

  app.post("/api/v1/sessions/:sessionId/abort", async (c) => {
    const sessionId = c.req.param("sessionId");
    await assertSessionAccess(c, sessionId);
    // scope=chat 只中止当前聊天轮（agent loop），不动后台生产任务的控制器；
    // 默认 all 维持旧行为：聊天轮和生产任务一起停。
    const body = await c.req.json<{ scope?: unknown }>().catch(() => ({} as { scope?: unknown }));
    const scope = body.scope === "chat" ? "chat" : "all";
    let taskAborted = false;
    if (scope === "all") {
      const controller = await findRunningTaskController(sessionId);
      controller?.abort();
      taskAborted = await requestStudioTaskCancel(sessionId) || Boolean(controller);
    }
    const ownerId = (await identityOf(c)).userId;
    const canonicalAborted = ownerId ? await cancelCanonicalBookSession(generalAgentService.store, ownerId, sessionId) : false;
    const aborted = abortAgentSession(root, sessionId) || canonicalAborted || taskAborted;
    broadcast("agent:aborted", { sessionId, aborted });
    return c.json({ ok: true, aborted });
  });

  registerAgentJobs(app, requirePool(), broadcast, {
    cancel: async (ownerId, ref) => { await generalAgentService.store.requestCancel(ownerId, ref.runId); generalAgentService.notify(); },
    recover: (ownerId, ref) => recoverCanonicalLegacyJob(generalAgentService.store, ownerId, ref),
  });

  /** Shared book capabilities for the compatibility protocol and durable conversations. */
  function buildBookDomainTools({ ownerId, agentBookId, sourceGraphIds, activeBookConfigGenre, attachments,
    promptRefs, selectedSkillVersions, conversationStrategy, capabilityRefs, access }: {
    ownerId: string;
    agentBookId: string | null;
    sourceGraphIds: string[];
    activeBookConfigGenre: string;
    attachments: AgentSessionAttachment[];
    promptRefs: ReturnType<typeof selectedPromptReferences>;
    selectedSkillVersions: Readonly<Record<string, number>>;
    conversationStrategy: ReturnType<typeof resolveCreationStrategy>;
    capabilityRefs: ReturnType<typeof parseCapabilityRefs>;
    access: { graph: (id: string) => Promise<boolean>; asset: (kind: string, id: string) => Promise<boolean>;
      agent: (id: string) => Promise<boolean>; simulate: () => Promise<boolean> };
  }): NonNullable<import("@skoob/core").AgentSessionConfig["extraTools"]> {
    return [
...generalExpertTeams.capabilities({ ownerId: ownerId }, { capabilityRefs }).map(capability => capability.tool),
...cloudTemplates.capabilities(ownerId, capabilityRefs).map(capability => capability.tool),
/*
 * 融合层地基（Codex/Workbuddy 式）：拆书、知识库问答、角色档案
 * 注册成 Agent 工具——加能力 = 注册工具，不是加意图分支。
 * 与 kb/:slug/ask 路由共用同一份 kb-service，页面与聊天同一个答案。
 */
...createNovelKbTools({
  ask: async ({ slug, question }) => {
    const kb = createKbService({
      projectRoot: root,
      sourceGraphIds,
      getNeo4j: async () => (await getTianyanEngine()).neo4j,
      ...(tianwangRetrieval?.searchCollection
        ? { searchCollection: tianwangRetrieval.searchCollection.bind(tianwangRetrieval) }
        : {}),
    });
    return kb.ask({ slug, question });
  },
  characterDossier: async ({ slug, name, agentUid }) => {
    const kb = createKbService({
      projectRoot: root,
      sourceGraphIds,
      getNeo4j: async () => (await getTianyanEngine()).neo4j,
    });
    return kb.characterDossier({ slug, name, agentUid });
  },
  consultExpert: async (input) => {
    const kb = createKbService({
      projectRoot: root,
      sourceGraphIds,
      getNeo4j: async () => (await getTianyanEngine()).neo4j,
    });
    return kb.consultExpert(input);
  },
  listBooks: async () => {
    const states = await listDeconstructionStates();
    return states.map((s2) => ({ slug: s2.slug, title: s2.title, stage: s2.stage }));
  },
  deconstructionStatus: async (slug) => {
    const graphId = await resolveBookGraphReference(slug, ownerId, sourceGraphIds);
    const states = await listDeconstructionStates();
    const found = states.find((s2) => s2.slug === graphId);
    if (!found) return null;
    if (!await access.graph(graphId)) throw new Error("无权读取该书的拆书状态。");
    return {
      stage: found.stage,
      done: found.stageDone ?? 0,
      total: found.stageTotal ?? 0,
      ...(found.failedReason ? { failedReason: found.failedReason } : {}),
    };
  },
  /*
   * 流派集群查询——「这个流派下有哪些书」在对话里必须答得上。
   * 数据是图谱 HAS_GENRE 边聚出来的；书会话的当前流派来自书配置，
   * book-create 会话没有书，靠模型从对话/能力引用里拿流派名传参。
   */
  currentGenre: activeBookConfigGenre === "未分类" ? undefined : activeBookConfigGenre,
  listGenreClusters: async () => {
    try {
      const engine = await getTianyanEngine();
      return await engine.graphBuilder.listGenreClusterStats();
    } catch {
      return null; // 图谱不可用——与「流派库为空」是两回事
    }
  },
  listGenreBooks: async (genre) => {
    let engine;
    try {
      engine = await getTianyanEngine();
    } catch {
      return { ok: false as const, reason: "graph-unavailable" as const };
    }
    // 中文自由文本 → 规范 id（loadGenre 自带精确→关键词交集解析）。
    const resolved = await engine.graphBuilder.loadGenre(genre);
    if (!resolved?.name) {
      const known = (await engine.graphBuilder.listGenres().catch(() => []))
        .map((g) => g.zhName);
      return { ok: false as const, reason: "genre-not-found" as const, knownGenres: known };
    }
    const cluster = await engine.graphBuilder.loadGenreCluster(resolved.name);
    if (!cluster) return { ok: false as const, reason: "graph-unavailable" as const };
    return {
      ok: true as const,
      genreId: resolved.name,
      genreName: (await engine.graphBuilder.loadGenreById(resolved.name))?.zhName || resolved.name,
      books: cluster.books,
      agents: cluster.agents.map((a) => ({
        name: a.name, graphId: a.graphId, tier: a.tier,
        agentType: a.agentType, bio: a.bio, plotWeight: a.plotWeight,
      })),
    };
  },
}),
...guardSimulationTools(createNovelPipelineTools({
  activeBookId: agentBookId,
  renameBook: async (bookId, title) => {
    const renamed = await renameBook(bookId, title, ownerId);
    return { bookId: renamed.id, title: renamed.title };
  },
  service: creationLoopRuntime.service,
  readBookState: async (bookId: string) => {
    try {
      const cfg = await state.loadBookConfig(bookId) as { creationLoop?: { status?: string; error?: string; loopId?: string } } | null;
      return {
        status: cfg?.creationLoop?.status,
        error: cfg?.creationLoop?.error,
        loopId: cfg?.creationLoop?.loopId,
      };
    } catch {
      return {};
    }
  },
  recoverWorkflow: async (bookId, loopId) => {
    if (!await canWriteBook(bookId, ownerId)) throw new Error("无权恢复该书的创作任务。");
    return ensureLoopWorkflow(bookId, loopId);
  },
  // 图谱 RAG 问答(1.6 作者聊天问答):query_book_graph → queryGraphRAG(图谱向量+全文+RRF+重排+图谱关联回查)。
  queryBookGraph: async (q: { bookId: string; query: string; domain?: string; topK?: number }) => {
    // 参考书按书名/部分 id 也能命中：规划师手里往往只有标题（意图卡只别了书名 chip），
    // 不解析就会拿标题当 bookId 去查空图谱（2026-09-30 二创《飞升之后》扑空事故）。
    const reference = q.bookId === agentBookId && /母本|原著|原作/u.test(q.query) && sourceGraphIds.length ? "母本" : q.bookId;
    const bookId = await resolveBookGraphReference(reference, ownerId, sourceGraphIds);
    if (!await access.graph(bookId)) throw new Error("无权使用该书图谱。");
    if (!graphRagDeps) {
      throw new Error("RAG 不可用(需要 SKOOB_NEO4J_* 配置)。");
    }
    const hits = await queryGraphRAG(graphRagDeps, {
      bookId,
      query: q.query,
      topK: Math.min(Math.max(q.topK ?? 6, 1), 20),
      ...(q.domain ? { task: `领域:${q.domain}` } : {}),
    });
    if (hits.length === 0) {
      return "这本书里没查到相关内容（检索正常）。可以换个说法或更短的关键词再查。";
    }
    return renderGraphRagHits(hits, 2400);
  },
  // 引用线上天王模板(会员解锁 → 图谱子集文本;非会员 → 会员引导)。
  tianwangLibraryUse: async (u: { assetId: string }) => {
    const [kind, ...parts] = u.assetId.split(":");
    const resourceId = parts.join(":");
    const denied = kind === "book" ? !await access.graph(resourceId)
      : !await access.asset(kind, resourceId);
    if (denied) return "请先登录，并确认你拥有该模板的使用权限。";
    try {
      const engine = await getTianyanEngine();
      const id = u.assetId;
      if (id.startsWith("book:")) {
        const slug = id.slice("book:".length);
        const skills = await engine.graphBuilder.listSkills();
        const matched = skills.find((s) => s.id.includes(slug)) ?? skills.find((s) => s.id === slug);
        if (!matched) return "线上库暂无《" + slug + "》的图谱资产(未拆解或未上传)——可先拆书或上传。";
        const skill = await engine.graphBuilder.loadSkill(matched.id);
        return "天王模板《" + (skill?.name ?? matched.name) + "》图谱数据:\n" + (skill?.description ?? "") + "\n\n" + (skill?.body ?? "").slice(0, 4000);
      }
      if (id.startsWith("genre:")) {
        const gid = id.slice("genre:".length);
        const genre = await engine.graphBuilder.loadGenreById(gid);
        if (!genre) return "线上库暂无流派 " + gid;
        return "流派设定「" + (genre.zhName || gid) + "」:\n" + genre.content.slice(0, 4000);
      }
      if (id.startsWith("agent:")) {
        const name = id.slice("agent:".length);
        const agents = await engine.graphBuilder.loadAgentTemplate({ keyword: name });
        const agent = agents.find((a) => a.name === name) ?? agents[0];
        if (!agent) return "线上库暂无智能体 " + name;
        return "智能体设定「" + agent.name + "」:\n" + agent.content.slice(0, 4000);
      }
      return "未知模板资产 id: " + id;
    } catch (error) {
      return "引用线上模板失败: " + (error instanceof Error ? error.message : String(error));
    }
  },
  // P3 天衍仿真推演:图谱智能体 + 书内本体 → wonderwall → 推演摘要(局部推演随时可调)。
  simulate: async (simInput: GeneralSimulationInput) => {
    try { return await runBookSimulation(simInput); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] agent simulate skipped: ${message}`);
      return "";
    }
  },
  // P4 天魔灵感:InspirationRewriter 定向改写(一句话/流派 → 契合灵感的书名/简介)。
  inspire: async (inspInput: { instruction: string; genre: string; userPrompt?: string }) => {
    try {
      const gateway = await creationGateway();
      const rewriter = new InspirationRewriter({
        client: gateway.client,
        model: gateway.model,
      });
      const rewritten = await rewriter.rewrite({
        originalPremise: inspInput.instruction,
        targetGenre: inspInput.genre,
        ...(inspInput.userPrompt ? { userPrompt: inspInput.userPrompt } : {}),
      });
      return {
        title: rewritten.title ?? inspInput.instruction.slice(0, 12),
        synopsis: rewritten.synopsis ?? "",
        premise: rewritten.premise ?? inspInput.instruction,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[creation-loop] tianmo inspire skipped: ${message}`);
      return {
        title: inspInput.instruction.slice(0, 12),
        synopsis: "",
        premise: inspInput.instruction,
      };
    }
  },
  // 天王建索引/拆书、天衍导演事件:Agent 在会话中调度(斜杠工具引用后由
  // Agent 询问素材并执行——同一 runtime,与引擎页入口同源)。
  ...(overrides.tianwangRuntime
    ? {
        uploadedSourceFiles: attachments
          .filter((file) => file.storedPath && /\.(?:txt|md|markdown)$/iu.test(file.filename))
          .map((file) => ({
            fileName: file.filename,
            storedPath: file.storedPath!,
            size: file.size,
            mimeType: file.mimeType,
          })),
        deconstructSource: async (input: { title: string; author?: string; license?: string; version?: string; fileName?: string; sourceId?: string; chapterLimit?: number }) => {
          const {
            acquireAndIngestTianwangSource,
            createGutendexSourceProvider,
            ingestTianwangSource,
            rankTianwangSourceCandidates,
          } = await import("@skoob/core");
          // 已登记的母本按 id 直接开拆（续拆、只拆前 N 章都走这里）；否则按上传文件 / 同名母本 / 公版书库找。
          const registered = input.sourceId?.trim()
            ? (await listSources()).find(row => row.sourceId === input.sourceId!.trim())
            : undefined;
          if (input.sourceId?.trim() && !registered) throw new Error(`没有登记过 sourceId=${input.sourceId} 的母本，按书名或上传的 TXT 来拆。`);
          const source = registered ? { sourceId: registered.sourceId, title: registered.title } : await resolveChatNovelSource(input, attachments, {
            findExisting: async () => (await listSources()).find(row => row.title === input.title),
            ingest: async ({ sourceId, uploaded }) => {
              await ingestTianwangSource({
                writer: tianwangSourceWriter(sourceId),
                sourceId,
                title: input.title,
                author: input.author?.trim() || "佚名",
                originalPath: resolve(root, uploaded.storedPath),
              });
            },
            acquire: async () => {
              const provider = createGutendexSourceProvider();
              const candidates = rankTianwangSourceCandidates(await provider.search({
                title: input.title,
                ...(input.author?.trim() ? { author: input.author.trim() } : {}),
              }));
              const candidate = candidates.find((c) => c.availability === "downloadable") ?? candidates[0];
              if (!candidate) throw new Error(`公共书库(Project Gutenberg，只有英文公版书)里没有《${input.title}》。中文网文请用户先在聊天里上传 TXT 原件再拆。`);
              const acquired = await acquireAndIngestTianwangSource({
                writer: tianwangSourceWriter(candidate.id),
                store: uploadStore,
                candidate,
              });
              return { sourceId: acquired.ingested.sourceId, title: input.title };
            },
          });
          const license = (TIANWANG_LICENSE_VALUES as readonly string[]).includes(input.license ?? "") ? input.license! : "licensed";
          const workflow = await overrides.tianwangRuntime!.startSourceDeconstruction({
            workflowId: `deconstruct-source-${randomUUID()}`,
            sourceId: source.sourceId,
            promptRefs,
            license: license as "owned" | "licensed" | "public-domain",
            version: input.version?.trim() || "1.0.0",
            genres: ["未分类"],
            stages: ["worldview", "outline", "character", "chapter_plan", "chapter_write"],
            ...(input.chapterLimit !== undefined ? { chapterLimit: input.chapterLimit } : {}),
          });
          return { slug: workflow.slug, sourceId: source.sourceId, title: source.title || input.title, chapterCount: workflow.chapterCount };
        },
      }
    : {}),
  ...(agentBookId
    ? {
        directorEvent: async (input: { bookId: string; eventText: string }) => {
          await appendDirectorEvent(input.bookId || agentBookId, input.eventText);
          return { ok: true as const };
        },
      }
    : {}),
  // 重新生成 / 驳回（同一件事）:rejectStep 标该步 rejected（设定步骤再作废后面的产出）后
  // 交给后台 advanceInBackground(autoReview=false, resume + advance)重跑该步,
  // 停在确认门等用户确认;确认后从第一个未确认步骤按流程继续。
  readSkill: ref => generalAgentService.skills.loadInstructions(ownerId, ref.assetId, selectedSkillVersions[ref.assetId] ?? ref.version),
  regenerate: async (input: { bookId: string; loopId: string; stepId: string; feedback?: string }) => {
    await assertPromptWorkflowOwner({ ownerId, bookId: input.bookId, loopId: input.loopId });
    await writersRoomOf?.assertCanDrive(input.bookId, ownerId);
    await creationLoopRuntime.controls.persistRequestThinking(input.bookId);
    const snapshot = await creationLoopRuntime.service.rejectStep(input.loopId, input.stepId, input.feedback ?? "", { resultView: { view: "interaction", targetStepId: input.stepId } });
    advanceInBackground(input.bookId, input.loopId, creationLoopRuntime.service, loopStatusBroadcast, root, snapshot, false, storyWritesFor(input.bookId));
    return { ok: true as const };
  },
  derive: async (input: { bookId: string; entityName: string; count?: number }) => {
    const cfg = await state.loadBookConfig(input.bookId).catch(() => null) as { genre?: string; language?: string } | null;
    const language = (cfg?.language as "zh" | "en" | undefined) ?? "zh";
    const genreId = String(cfg?.genre ?? "其他");
    const generation = await creationFoundation.deriveCharacterCards({
      bookId: input.bookId,
      entityName: input.entityName,
      entityType: "Organization",
      count: input.count && input.count > 0 ? Math.min(input.count, 8) : 8,
      genreId,
      language,
    });
    const roles = generation.output.roles;
    await upsertAgents(input.bookId, roles.map((r) => ({
      name: r.name, type: "Character", role: r.type, tier: r.tier,
      persona: r.persona, bio: r.bio, appearance: r.appearance,
      goal: r.goal, conflict: r.conflict,
      abilities: r.abilities, relationships: r.relationships,
      growth: r.growth, plot_weight: r.plot_weight,
      ...(r.flow_tags && r.flow_tags.length > 0 ? { flow_tags: r.flow_tags } : {}),
      content: r.content,
    })), "derive");
    return { added: roles.length };
  },
  // 专家团成员完整档案（召唤链路按 ID 取数，单表查 agent 名册）。
  teamMember: async (input: { agentId: string }) => {
    const { getAgent, listAgents } = await import("@skoob/core/db");
    const wanted = input.agentId.trim();
    // 容错：模型有时传名字而不是 ID——ID 查不到时按名字模糊兜底。
    const byId = await getAgent(wanted).catch(() => null);
    if (byId && await access.agent(byId.uid)) return agentCardWithMemory(byId);
    const found = await listAgents({ q: wanted, ownerUserId: ownerId, limit: 1 }).catch(() => []);
    return found[0] ? agentCardWithMemory(found[0]) : null;
  },
}), conversationStrategy, async () => {
  if (!await access.simulate()) throw new ApiError(403, "MEMBER_REQUIRED", "仿真模拟需要会员，请选择快速直出或开通会员。");
}),
// Agent 基础能力：联网搜索 + 网页抓取（内置工具，不 MCP 不容器；后端存 DB 可插拔）。
...createWebSearchTools(),
    ];
  }

  app.post("/api/v1/agent", async (c) => {
    const {
      instruction,
      messageId: reqMessageId,
      resourceRefs: reqResourceRefs,
      activeBookId,
      sessionId: reqSessionId,
      sessionKind: reqSessionKind,
      actionSource: reqActionSource,
      requestedIntent: reqRequestedIntent,
      actionPayload: reqActionPayload,
      requestedSkills: reqRequestedSkills,
      selectedSkillAssetIds: reqSelectedSkillAssetIds,
      selectedSkillVersions: reqSelectedSkillVersions,
      disabledSkills: reqDisabledSkills,
      attachments: reqAttachments,
      playMode: reqPlayMode,
      model: reqModel,
      service: reqService,
      creationStrategy: reqCreationStrategy,
      approvalPolicy: reqApprovalPolicy,
      creationMode: reqCreationMode,
      toolRequests: reqToolRequests,
      capabilityRefs: reqCapabilityRefs,
      promptRefs: reqPromptRefs,
      userAgent: userAgentReq,
      brainstormCardId: reqBrainstormCardId,
      thinking: reqThinking,
    } = await c.req.json<{
      instruction: string;
      messageId?: string;
      resourceRefs?: import("@skoob/core").ResourceRef[];
      activeBookId?: string;
      sessionId?: string;
      sessionKind?: string;
      actionSource?: string;
      requestedIntent?: string;
      actionPayload?: unknown;
      requestedSkills?: unknown;
      selectedSkillAssetIds?: string[];
      selectedSkillVersions?: Record<string, number>;
      disabledSkills?: unknown;
      attachments?: unknown;
      playMode?: string;
      model?: string;
      service?: string;
      brainstormCardId?: string;
      /** 策略:fast=快速直出;simulate=长篇小说·世界模拟引擎。 */
      creationStrategy?: "fast" | "simulate";
      /** 全自动开关（入口页的那个）。缺省 = 每步停。 */
      approvalPolicy?: "review" | "auto";
      /**
       * 入口页选的创作模式（引导 / 剧场 / 互动影游）。
       *
       * 它以前只是前端的路由决策，建完书就丢了——于是作品库里每本书
       * 长得一模一样，点进去一律是引导模式的工作台。现在它是书的属性。
       */
      creationMode?: string;
      /** 斜杠工具请求:用户选择工具后随消息携带——Agent 询问素材并在会话中执行。 */
      toolRequests?: unknown;
      /** 斜杠能力引用(天王引擎流派/模板):server 从图谱解析内容注入本轮上下文。 */
      capabilityRefs?: unknown;
      promptRefs?: unknown;
      userAgent?: boolean;
      /** 用户在 Composer 模型菜单里对「思考模式」的显式表态；缺省=听平台开关。 */
      thinking?: boolean;
    }>();
    const sessionId = reqSessionId;
    if (!instruction?.trim()) {
      return c.json({ error: "No instruction provided" }, 400);
    }
    if (!sessionId?.trim()) {
      throw new ApiError(400, "SESSION_ID_REQUIRED", "sessionId is required");
    }
    // 会话必须是自己的；书必须能写——两道都在入口过，别让任何分支替别人干活。
    await assertSessionAccess(c, sessionId);
    {
      const requestedBook = normalizeApiBookId(activeBookId, "activeBookId");
      if (requestedBook) await assertBookWritable(c, requestedBook);
    }
    const language = await currentProjectLanguage();
    if (reqModel && !isTextChatModelId(reqModel)) {
      const message = nonTextModelMessage(reqModel, language);
      return c.json({ error: message, response: message }, 400);
    }

    const actionSource = normalizeStudioActionSource(reqActionSource);
    let requestedIntent = normalizeStudioRequestedIntent(reqRequestedIntent);
    let actionPayload = normalizeStudioActionPayload(reqActionPayload);
    const sourceSession = await loadBookSession(root, sessionId);
    if (!sourceSession) throw new ApiError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    const sourceBookId = normalizeApiBookId(activeBookId, "activeBookId") ?? normalizeApiBookId(sourceSession.bookId, "session.bookId");
    if (activeBookId && sourceSession.bookId && sourceBookId !== sourceSession.bookId) {
      throw new ApiError(409, "SESSION_BOOK_MISMATCH", "会话与当前作品不一致。");
    }
    if (sourceBookId) await assertBookWritable(c, sourceBookId);
    const skillIds = (value: unknown) => Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string" && id.length <= 256).slice(0, 64).map(id => id.trim()).filter(Boolean) : [];
    const { requestedSkills, disabledSkills, requiredSources } = await resolveBookChatSources(sourceBookId,
      skillIds(reqRequestedSkills), skillIds(reqDisabledSkills));
    const selectedSkillAssetIds = skillIds(reqSelectedSkillAssetIds).filter(id => /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n);
    const selectedSkillVersions = Object.fromEntries(Object.entries(reqSelectedSkillVersions ?? {}).filter(([id, version]) =>
      selectedSkillAssetIds.includes(id) && Number.isSafeInteger(version) && version > 0));
    const attachments = await normalizeAgentAttachments(root, sessionId, reqAttachments);
    const playMode = normalizeStudioPlayMode(reqPlayMode);
    // 斜杠工具请求/能力引用:结构化校验(前端随消息携带,后端据此注入指令与上下文)。
    const toolRequests = parseToolRequests(reqToolRequests);
    const explicitPromptRefs = reqPromptRefs === undefined ? [] : parseCapabilityRefs(reqPromptRefs);
    if (reqPromptRefs !== undefined && (!Array.isArray(reqPromptRefs)
      || explicitPromptRefs.length !== reqPromptRefs.length
      || explicitPromptRefs.some(ref => ref.kind !== "prompt-template" && ref.kind !== "prompt-template-once"))) {
      throw new ApiError(400, "INVALID_PROMPT_REFERENCE", "模板引用无效");
    }
    const capabilityRefs = parseCapabilityRefs(reqCapabilityRefs);
    for (const id of requiredSources.filter(id => id.startsWith("cloud:"))) {
      if (!capabilityRefs.some(ref => ref.kind === "cloud-template" && ref.id === id)) capabilityRefs.push({ kind: "cloud-template", id });
    }
    const selectedResourceTemplateIds = [...new Set(capabilityRefs.filter(ref => ref.kind === "template-resource").map(ref => ref.id))];
    const promptRefs = selectedPromptReferences([...capabilityRefs, ...explicitPromptRefs]);
    if (promptRefs.length > 64) throw new ApiError(400, "INVALID_PROMPT_REFERENCE", "模板引用过多");
    let promptContext: string | undefined;
    if (promptRefs.length) {
      try { promptContext = await resolvePromptReferences(promptRefs); }
      catch (error) { throw new ApiError(400, "INVALID_PROMPT_REFERENCE", error instanceof Error ? error.message : String(error)); }
    }
    const cloudReferenceContext: unknown[] = [];
    for (const ref of capabilityRefs) {
      if (ref.kind === "persona") {
        cloudReferenceContext.push(await loadPersonaContext((await identityOf(c)).userId!, ref.id));
        continue;
      }
      if (ref.kind === "template-resource") {
        cloudReferenceContext.push(await loadTemplateResourceContext(ref.id, (await identityOf(c)).userId));
        continue;
      }
      if (ref.kind === "cloud-template") {
        cloudReferenceContext.push(await cloudTemplates.context((await identityOf(c)).userId!, ref.id));
        continue;
      }
      if (ref.kind === "prompt-template" || ref.kind === "prompt-template-once" || ref.kind === "user-agent") continue;
      if ((ref.kind === "book-team" || ref.kind === "book-agent") && isCloudBook(ref.id)) continue;
      const gate = ref.kind === "book-team" ? await graphAccessGate(c, ref.id, true)
        : ref.kind === "book-agent" ? await agentAccessGate(c, ref.id)
        : await assetAccessGate(c, ref.kind === "genre" ? "genre" : "agent", ref.id, true);
      if (gate) return gate;
      // 专家团会员闸（2026-10-04）：召唤编队是会员权益；自己书长出来的团豁免。
      // 浏览（列表/详情/拆书资源）不设限——闸只挡「带进会话使用」这一步。
      if (ref.kind === "genre" || ref.kind === "book-team" || ref.kind === "book-agent" || ref.kind === "template") {
        const own = ref.kind === "book-team" ? await ownsTeamGraph(ref.id)
          : ref.kind === "genre" ? false
          : ref.kind === "template" ? await ownsAgentAsset(ref.id)
          : await ownsRosterAgent(ref.id);
        if (!own && !await featureAllowedForRequest(c, "agents.summon")) {
          return c.json({ error: { code: "MEMBER_REQUIRED", message: "专家团召唤是会员权益：流派与拆书专家团开通会员后可召唤，自己书长出来的专家团不受限。" } }, 403);
        }
      }
    }
    const selectedTemplateSkills = await loadSelectedCreationTemplates(requestedSkills.filter(id => id.startsWith("novel-source-") || id.startsWith("cloud:") || TEMPLATE_MODE_IDS.includes(id as typeof TEMPLATE_MODE_IDS[number])));
    const motherSources = actionPayload?.createBook
      ? await selectedProductionSources(currentIdentity().userId!, requestedSkills, capabilityRefs.filter(ref => ref.kind === "book-team").map(ref => ref.id))
      : await readNovelSourceSelections(requestedSkills);
    const sourceGraphIds = motherSources.map(source => source.graphId);
    // One mother-book selection derives its expert-team reference; clients do not select both.
    for (const source of motherSources) {
      const gate = await graphAccessGate(c, source.graphId, true);
      if (gate) return gate;
      if (!capabilityRefs.some(ref => ref.kind === "book-team" && ref.id === source.graphId))
        capabilityRefs.push({ kind: "book-team", id: source.graphId });
    }
    // 用户智能体(@用户名 chip):本轮以智能体身份引导剧情。
    const userAgentFlag = userAgentReq === true || capabilityRefs.some(ref => ref.kind === "user-agent");

    broadcast("agent:start", { instruction, activeBookId, sessionId, actionSource, requestedIntent, requestedSkills, attachments: attachments.length });

    return withPromptContext({ refs: promptRefs }, async () => {
    try {
      // Load config + create LLM client (pipeline created after model resolution)
      const config = await loadCurrentProjectConfig({ requireApiKey: false });
      const client = createLLMClient(config.llm);

      const loadedBookSession = sourceSession;
      if (!loadedBookSession) {
        throw new ApiError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
      }
      let bookSession = loadedBookSession;
      const requestedActiveBookId = normalizeApiBookId(activeBookId, "activeBookId");
      const persistedBookId = normalizeApiBookId(bookSession.bookId, "session.bookId");
      if (
        requestedActiveBookId
        && persistedBookId
        && persistedBookId !== requestedActiveBookId
      ) {
        throw new ApiError(
          409,
          "SESSION_BOOK_MISMATCH",
          `Session ${bookSession.sessionId} is bound to ${persistedBookId}, not ${requestedActiveBookId}`,
        );
      }
      const agentBookId = requestedActiveBookId ?? persistedBookId;
      if (agentBookId) await assertBookWritable(c, agentBookId);
      const sessionKind = normalizeStudioSessionKind(
        reqSessionKind,
        bookSession.sessionKind ?? (agentBookId ? "book" : "chat"),
      );
      if (bookSession.sessionKind !== sessionKind || (playMode && bookSession.playMode !== playMode)) {
        const updatedSession = await createAndPersistBookSession(
          root,
          bookSession.bookId,
          bookSession.sessionId,
          sessionKind,
          ...(playMode ? [{ playMode }] as const : []),
        );
        bookSession = updatedSession;
      }
      let activeBookConfig: { readonly language?: string; readonly genre?: string; readonly creationLoop?: { strategy?: "fast" | "simulate"; loopId?: string } } | null = null;
      if (agentBookId && sessionKind !== "interactive-film-authoring") {
        try {
          activeBookConfig = await state.loadBookConfig(agentBookId);
        } catch {
          // book-create 会话的书允许「确认时才建」：确认卡改书名后，广播把会话
          // 绑到新书名，而骨架要等确认分支按最终书名创建。这里缺 config 不再
          // 硬 404（否则该会话每条消息都在入口被拦，确认分支永远执行不到——
          // 线上「大夏验尸官」复现），交给确认分支建书；既有的 book 会话缺
          // config 仍是错误。
          if (sessionKind !== "book-create") {
            throw new ApiError(404, "BOOK_NOT_FOUND", `Book not found: ${agentBookId}`);
          }
          activeBookConfig = null;
        }
      }
      const conversationStrategy = resolveCreationStrategy(
        agentBookId ? activeBookConfig?.creationLoop?.strategy : reqCreationStrategy,
        bookSession.creationStrategy,
      );
      // 写章节只有一个出口：创作流程。对话里要写下一章（按钮、斜杠、随口一句）一律转成推进创作流程，
      // 不再走老写手（PipelineRunner.writeNextChapter 不经确认门、不用母本素材）。
      if (agentBookId && isWriteNextProductionRequest({ instruction, agentBookId, sessionKind, actionSource, requestedIntent })) {
        const writeLoopId = activeBookConfig?.creationLoop?.loopId;
        if (!writeLoopId) {
          const message = pick(activeBookConfig?.language === "en" ? "en" : "zh",
            "这本书还没接入创作流程：在工作台打开它，点「接续」后再写章节。",
            "This book is not on the creation flow yet: open it in the workbench and click Continue first.");
          return c.json({ error: message, response: message }, 400);
        }
        requestedIntent = "loop_advance";
        actionPayload = { ...(actionPayload ?? {}), loop: { loopId: writeLoopId } };
      }
      if ((requestedIntent === "loop_review" || requestedIntent === "loop_advance") && conversationStrategy === "simulate") {
        const denied = await requireFeature(c, "novel.simulate");
        if (denied) return denied;
      }
      const activeBookConfigGenre = activeBookConfig?.genre?.trim() || "未分类";
      const configLanguage = config.language === "en" ? "en" : "zh";
      const bookLanguage = activeBookConfig?.language === "en" ? "en" : activeBookConfig?.language === "zh" ? "zh" : undefined;
      const requestedLanguage = actionPayload?.shortRun?.language ?? actionPayload?.createBook?.language;
      const surfaceLanguage = agentBookId
        ? (bookLanguage ?? configLanguage)
        : (requestedLanguage ?? inferLanguage(instruction));
      const streamSessionId = loadedBookSession.sessionId;
      const titleBeforeRun = bookSession.title;
      let sessionTitleBroadcasted = false;
      const refreshBookSessionFromTranscript = async (): Promise<void> => {
        // 会话已删除：磁盘上没有 transcript 可刷，也不该再广播它的标题。
        if (deletedSessionIds.has(bookSession.sessionId)) return;
        const refreshed = await loadBookSession(root, bookSession.sessionId);
        if (refreshed) {
          bookSession = refreshed;
        }
        if (!sessionTitleBroadcasted && titleBeforeRun === null && bookSession.title) {
          broadcast("session:title", { sessionId: bookSession.sessionId, title: bookSession.title });
          sessionTitleBroadcasted = true;
        }
      };

      const externalEdit = requestedIntent === "edit_artifact" || sessionKind === "edit"
        ? await tryHandleExternalChatEdit({
            root,
            state,
            instruction,
            activeBookId: agentBookId,
          })
        : null;
      if (externalEdit) {
        await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [{
          role: "assistant",
          content: [{ type: "text", text: externalEdit.responseText }],
          api: "anthropic-messages",
          provider: config.llm.provider,
          model: config.llm.model,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        }], instruction, { sessionKind });
        await refreshBookSessionFromTranscript();
        broadcast("agent:complete", { instruction, activeBookId: externalEdit.activeBookId, sessionId: bookSession.sessionId, sessionKind });
        return c.json({
          response: externalEdit.responseText,
          session: {
            sessionId: bookSession.sessionId,
            sessionKind,
            ...(externalEdit.activeBookId ? { activeBookId: externalEdit.activeBookId } : {}),
          },
        });
      }

      // 统一调用模式:与七步编排共用 resolveAgentLLM(动态解析服务+模型+key,不缓存)。
      const resolvedAgent = await resolveAgentLLM(root, config, reqService, reqModel);
      const model = resolvedAgent.model;
      const agentApiKey = resolvedAgent.apiKey;
      const pipelineClient = resolvedAgent.client;
      const configuredEntry = reqService ? await resolveConfiguredServiceEntry(root, reqService) : undefined;

      // 确认式生产任务的 intent：写下一章的各种触发方式（quick-action 按钮、
      // free-text 明确写章命令、写作指令启发式）统一归一成 write_next，与其它
      // button/slash 确认的生产 intent 走同一条任务分支，获得 taskId、
      // AbortController、磁盘快照与单任务闸门。
      const confirmedIntent: RequestedIntent | undefined = requestedIntent && requestedIntent !== "write_next" && requestedIntent !== "write_cycle"
        && isConfirmedProductionAction({ actionSource, requestedIntent })
        ? requestedIntent
        : undefined;
      // 任务的 execution id 在构建 pipeline 之前生成并传入 executionIdForSSE：
      // 该 pipeline 广播的进度事件（log / llm:progress / context:compression）
      // 由此带上任务 id。同会话并行聊天轮的 pipeline 是另一次请求单独构建的、
      // 不带这个 id，前端才能把任务日志与聊天轮工具日志分开归属。
      const confirmedTaskId = confirmedIntent ? `direct-${confirmedIntent}-${randomUUID()}` : undefined;

      // 显式选择沿当前执行上下文推进；只校验，绝不写入用户默认。
      if (confirmedIntent === "create_book" || requestedIntent === "loop_review" || requestedIntent === "loop_advance") {
        await validateCreationModelSelection(reqService, reqModel);
      }

      // 统一 SSE:编排确认/推进走会话消息流(与意图卡一致——SSE 推流)。
      // loop_review/loop_advance 直接调服务,结果经 SSE(creation-loop:reviewed/advanced)推送,不走 HTTP 端点。
      if (requestedIntent === "loop_review" || requestedIntent === "loop_advance") {
        const loopPayload = (actionPayload?.loop ?? actionPayload) as
          | { loopId?: unknown; stepId?: unknown; decision?: unknown; feedback?: unknown; autoReview?: unknown }
          | undefined;
        const loopId = typeof loopPayload?.loopId === "string" ? loopPayload.loopId : undefined;
        if (loopId) {
          // loopId 已确认存在,后续访问统一走安全别名(loopPayload 本身可能 undefined)。
          const loopPayloadSafe = loopPayload ?? {};
          try {
            let loopSnapshot: unknown = null;
            // confirm 推进；retry 或带意见的 reject 重写；无意见的 reject 暂停。
            const rawDecision = requestedIntent === "loop_review"
              ? String(loopPayloadSafe.decision ?? "confirm")
              : "confirm";
            const decision = rawDecision === "reject" || rawDecision === "retry" ? ("reject" as const) : ("confirm" as const);
            const isRetry = rawDecision === "retry";
            let replyText = requestedIntent === "loop_review"
              ? (decision === "confirm"
                  ? "已确认该步骤产出，推进下一步。"
                  : isRetry
                    ? "已拒绝该步骤产出，重新生成中。"
                    : "已拒绝该步骤产出。")
              : "推进中…";
            // 走正常 SSE 会话流回复(前端等 agent:start/draft:delta/agent:complete 才能收尾)。
            broadcast("agent:start", { instruction: replyText, activeBookId: agentBookId, sessionId: bookSession.sessionId, actionSource, requestedIntent, requestedSkills, attachments: 0 });
            if (requestedIntent === "loop_review") {
              const stepId = typeof loopPayloadSafe.stepId === "string" ? loopPayloadSafe.stepId : undefined;
              if (stepId) {
                if (agentBookId) await writersRoomOf?.assertCanDrive(agentBookId, currentIdentity().userId);
                const feedback = typeof loopPayloadSafe.feedback === "string" ? loopPayloadSafe.feedback : undefined;
                if (decision === "reject" && feedback?.trim()) replyText = "已收到修改意见，重新生成中。";
                const reviewed = await reviewBookWorkflow({ ownerId: (await identityOf(c)).userId,
                  bookId: agentBookId, loopId, stepId, decision, feedback, promptRefs, sessionId: streamSessionId, isRetry });
                loopSnapshot = reviewed.snapshot;
                if (reviewed.roomDeferred) replyText = "已提交编剧室：异议窗口内没人反对就进正史，有异议会转表决。";
              }
            } else {
              if (agentBookId) await writersRoomOf?.assertCanDrive(agentBookId, currentIdentity().userId);
              if (agentBookId) await creationLoopRuntime.controls.persistRequestThinking(agentBookId);
              const autoReview = loopPayloadSafe.autoReview === true;
              // workflow 缺失(服务重启中断 start)时重建——从 book.json 重新 start。
              loopSnapshot = promptRefs.length
                ? (await bindWorkflowPromptReferences({ ownerId: (await identityOf(c)).userId, bookId: agentBookId ?? "", loopId, refs: promptRefs,
                    readSnapshot: () => ensureLoopWorkflow(agentBookId ?? "", loopId, "state"), action: { kind: "advance", autoReview } })).snapshot
                : await ensureLoopWorkflow(agentBookId ?? "", loopId, "state");
              if (agentBookId) {
                advanceInBackground(agentBookId, loopId, creationLoopRuntime.service, loopStatusBroadcast, root, loopSnapshot as WorkflowSnapshot, autoReview, storyWritesFor(agentBookId));
              }
            }
            broadcast("draft:delta", { sessionId: bookSession.sessionId, text: replyText });
            broadcast("agent:complete", { instruction: replyText, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind: bookSession.sessionKind ?? sessionKind });
            // response 字段 = 前端 finalContent 的兜底:HTTP 响应比 SSE agent:start 早到
            // (竞态)时,前端 hasStream=false 且 finalContent 为空 → 误判「模型未返回
            // 文本内容」。把 replyText 一起放进 HTTP 响应,竞态下也能拿到文本。
            return c.json({ ok: true, snapshot: loopSnapshot, response: replyText });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.warn(`[creation-loop] SSE review/advance failed: ${message}`);
            return c.json({ error: { code: "LOOP_ACTION_FAILED", message }, response: message }, 400);
          }
        }
      }

      console.error("[agent-debug] pipelineClient:", JSON.stringify({ service: pipelineClient.service, baseUrl: pipelineClient._piModel?.baseUrl, apiFormat: pipelineClient.apiFormat, stream: pipelineClient.stream, model: resolvedAgent.model.id }));
      const pipeline = new PipelineRunner(await buildPipelineConfig({
        client: pipelineClient,
        model: resolvedAgent.model.id,
        currentConfig: config,
        sessionIdForSSE: bookSession.sessionId,
        bookIdForSettings: activeBookId ?? undefined,
        ...(confirmedTaskId ? { executionIdForSSE: confirmedTaskId } : {}),
      }));

      if (confirmedIntent && confirmedTaskId) {
        const productionTaskBusyResponse = () => {
          const message = pick(
            surfaceLanguage,
            "当前会话已有一个生产任务在运行，请等它完成，或先用停止按钮结束它，再发起新任务。",
            "A production task is already running in this session. Wait for it to finish, or stop it first, then start a new task.",
          );
          return c.json({
            error: { code: "PRODUCTION_TASK_ALREADY_RUNNING", message },
            response: message,
          }, 409);
        };

        // task-store 每会话只有一个任务快照，不支持并发生产任务。
        // 名额必须在任何 await 之前同步预留：并发的第二个确认请求在这里 409，
        // 不会与第一个请求一起通过后面的快照检查（check-then-act 竞态）。
        // 预留键固定为此刻的 sessionId：后面 bookSession 可能因建书迁移被重新
        // 赋值，finally 释放的必须是当初预留的那个键。
        const reservedSessionId = bookSession.sessionId;
        if (reservedProductionSessions.has(reservedSessionId)) {
          return productionTaskBusyResponse();
        }
        reservedProductionSessions.set(reservedSessionId, confirmedTaskId);

        const taskId = confirmedTaskId;
        const taskController = new AbortController();
        activeConfirmedTasks.set(taskId, taskController);
        const untrackTask = trackStudioTask(taskId, sessionId, taskController);
        let pendingBookId: string | null = null;
        let backgroundOwnsTask = false;
        let creationInitialization: Awaited<ReturnType<typeof claimGeneralCreationExecution>> = null;
        const releaseConfirmedTask = async (): Promise<void> => {
          activeConfirmedTasks.delete(taskId);
          untrackTask();
          reservedProductionSessions.delete(reservedSessionId);
          await creationInitialization?.release();
        };
        try {
          // 预留成功后再走快照检查：本进程的任务都会占预留名额，这里防的是
          // 旧进程遗留的运行中快照（loadReconciledTaskSnapshot 会把它对账成
          // 终态）等边界情况，保证不覆盖一个仍被认为在运行的任务。
          const runningTask = await findActiveRunningTask(bookSession.sessionId);
          if (runningTask) {
            return productionTaskBusyResponse();
          }

          if (agentBookId && confirmedIntent !== "create_book" && promptRefs.length) {
            await persistOwnedBookPromptRefs(agentBookId, promptRefs);
          }
          // 新书身份按用户与新建会话固定，不随书名变化；历史会话已绑定的
          // pending 书直接复用（兼容旧书名 ID），确认卡只更新最终书名。
          const confirmedBookTitle = confirmedIntent === "create_book"
            ? actionPayload?.createBook?.title : undefined;
          let pendingBookId = confirmedBookTitle
            ? `general-novel-${creationIdentity(currentIdentity().userId!, bookSession.sessionId, "book-create")}` : null;
          if (pendingBookId && agentBookId && agentBookId !== pendingBookId) {
            const pendingBook = await readBook(agentBookId);
            const pendingLoop = pendingBook?.config.creationLoop as { status?: string } | undefined;
            // 意图卡已确认后书会推进到 awaiting_review 等非终态——改名发生在
            // 确认前后都有可能，所以只要流程还在走就复用。
            if (pendingBook && pendingBook.ownerUserId === currentIdentity().userId
              && isNonTerminalCreationLoop((pendingLoop?.status ?? undefined) as never)) {
              await updateBookFieldStrict(agentBookId, { title: confirmedBookTitle });
              pendingBookId = agentBookId;
            }
          }
          if (pendingBookId) {
            bookCreateStatus.set(pendingBookId, { status: "creating" });
            broadcast("book:creating", {
              bookId: pendingBookId,
              title: actionPayload?.createBook?.title ?? pendingBookId,
              sessionId: streamSessionId,
            });
          }

          // 两种策略共用六师分步编排；会员仿真额外启用天衍。
          // Explicit user choice wins; a model proposal cannot enable simulation.
          let creationStrategy = resolveCreationStrategy(reqCreationStrategy, bookSession.creationStrategy);
          /* 全自动开关：只认 "auto"，别的一律按 review —— 缺省、脏值、老客户端
             都落到「每步停」这个安全的一侧。 */
          const requestedApprovalPolicy = reqApprovalPolicy === "auto" ? "auto" as const : "review" as const;
          // 失败重试:book 上已有 error 态编排记录时,沿用原策略与指令。
          // 前端刷新后卡片策略选择器会重置成 fast,若不覆盖,重试会降级成
          // 直出路径(违背「仿真失败不降级」)。
          let retryFromError = false;
          let creationPromptRefs = promptRefs;
          if (pendingBookId) {
            let persistedLoop: { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
            try {
              persistedLoop = (await state.loadBookConfig(pendingBookId)) as { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
            } catch {
              // book 尚不存在(首次确认):忽略。
            }
            if (!persistedLoop) {
              // 确认卡改了书名：上面的 bookId 按新书名派生，但 pending 书还是
              // 意图卡阶段按默认书名建的（甚至未建）。必须**当场**把骨架按最终
              // 书名建出来——广播与会话已绑定这个 bookId，不建的话该会话之后
              // 每条消息都在入口 loadBookConfig 处 404（Book not found），
              // 确认分支永远执行不到（线上「大夏验尸官」复现）。
              await createPendingBookWorkflow({
                bookId: pendingBookId,
                ...actionPayload?.createBook,
                title: confirmedBookTitle!,
                instruction: instruction || confirmedBookTitle!,
                strategy: creationStrategy,
                promptRefs: creationPromptRefs.length ? creationPromptRefs : undefined,
              });
              persistedLoop = (await state.loadBookConfig(pendingBookId).catch(() => null)) as { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
            }
            if (persistedLoop?.creationLoop?.promptRefs !== undefined) creationPromptRefs = persistedLoop.creationLoop.promptRefs;
            if (persistedLoop?.creationLoop?.status === "error" && persistedLoop.creationLoop.strategy) {
              creationStrategy = persistedLoop.creationLoop.strategy;
              retryFromError = true;
              console.log(`[creation-loop] retry detected: resuming strategy=${creationStrategy} for ${pendingBookId}`);
            }
          }
          if (actionPayload?.createBook) {
            const stored = pendingBookId ? await state.loadBookConfig(pendingBookId).catch(() => null) : null;
            const storedIds = (stored as { templateIds?: string[] } | null)?.templateIds;
            const pinned = Array.isArray(storedIds) ? storedIds.filter(isTemplateResourceId)
              : selectedResourceTemplateIds.length ? selectedResourceTemplateIds : (actionPayload.createBook.templateIds ?? []).filter(isTemplateResourceId);
            const templateIds = await normalizeCreationSourceTemplateIds(withSelectedTemplateResources([...actionPayload.createBook.templateIds ?? [], ...motherSources.map(source => source.skillId)], pinned));
            // 只有 pending 书**已经建出来**（意图卡阶段按默认书名建的那本）才在这里
            // 钉模板；确认卡上改过书名时派生的 bookId 可能还没有对应的书——建书
            // 发生在六师工具执行时（createPendingBookWorkflow 内部建完骨架再钉）。
            // 按不存在的 bookId 提前钉会 404「作品不存在或不可访问」（线上两次复现）。
            if (pendingBookId && await readBook(pendingBookId).then(b => Boolean(b))) {
              await pinBookTemplateResources(pendingBookId, templateIds, undefined, actionPayload.createBook.inheritScope);
            } else {
              await captureTemplateResourceContexts(templateIds);
            }
            actionPayload = { ...actionPayload, createBook: { ...actionPayload.createBook, templateIds,
              referenceBookIds: capabilityRefs.filter(ref => ref.kind === "book-team").map(ref => ref.id) } };
          }
          if (actionPayload?.createBook) actionPayload = {
            ...actionPayload, createBook: { ...actionPayload.createBook, strategy: creationStrategy },
          };
          const orchestrate = usesOrchestration(creationStrategy);
          const simulate = usesSimulation(creationStrategy);
          // 会员锁:编排档位(simulate)需要会员;fast(普通长篇,免费)不校验。
          if (pendingBookId && confirmedIntent === "create_book" && simulate && !await featureAllowedForRequest(c, "novel.simulate")) {
            return c.json({
              error: { code: "MEMBER_REQUIRED", message: "天衍世界模拟引擎需要会员,请升级后使用。" },
              response: pick(
                surfaceLanguage,
                "天衍世界模拟引擎需要会员，请升级后使用。",
                "Simulation requires a membership. Please upgrade.",
              ),
            }, 403);
          }
          if (pendingBookId && confirmedIntent === "create_book" && orchestrate) {
            // pendingBookId 是外层 let,异步 IIFE 里 TS 不保留窄化,取别名供闭包使用。
            const orchestratedBookId = pendingBookId;
            const createBook = actionPayload?.createBook;
            const seedText = instruction;
            // 幂等防双发:book 上已有「进行中」流程(starting/running/awaiting_review/
            // paused)时直接复用现有 loopId,不起第二条流水线。pending(意图待确认)
            // 不短路——确认动作就是要推进这个意图;error 是终态,走重试。
            // 陈旧恢复:书状态是 starting/running 但 workflow 不存在(服务器重启
            // 中断了后台任务——service.start 从未执行/推进丢失)时,不幂等短路,
            // 走下方正常重建(否则书永远卡在 starting,前端无法重试)。
            const isMissingWorkflow = (error: unknown, workflowId: string): boolean =>
              error instanceof Error && error.message === `Workflow ${workflowId} not found.`;
            let existingLoopId: string | null = null;
            let existingLoop: { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
            try {
              existingLoop = (await state.loadBookConfig(pendingBookId)) as { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
            } catch (error) {
              if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            }
            if (existingLoop) await creationLoopRuntime.controls.persistRequestThinking(pendingBookId);
            const creationThinking = typeof reqThinking === "boolean" ? reqThinking : existingLoop?.creationLoop?.thinking;
            if (
              existingLoop?.creationLoop?.loopId
              && isNonTerminalCreationLoop(existingLoop.creationLoop.status)
              && existingLoop.creationLoop.status !== "pending"
            ) {
              let workflowAlive = false;
              try {
                await creationLoopRuntime.service.status(existingLoop.creationLoop.loopId);
                workflowAlive = true;
              } catch (error) {
                if (!isMissingWorkflow(error, existingLoop.creationLoop.loopId)) throw error;
                // workflow 不存在:流水线/start 从未成功(如服务器重启中断)——陈旧状态。
                console.warn(`[creation-loop] stale loop ${existingLoop.creationLoop.loopId}: workflow missing on server, restarting fresh`);
              }
              if (workflowAlive) {
                existingLoopId = existingLoop.creationLoop.loopId;
                console.log(`[creation-loop] idempotent confirm: reusing running loop=${existingLoopId} for ${pendingBookId}`);
                // 幂等响应带真实 snapshot:前端确认条立即显示当前待确认步骤
                // (推演完成后 = intent 待确认,预览确认点)——不刷新也能出确认条。
                let idempotentSnapshot: unknown = null;
                try {
                  idempotentSnapshot = await creationLoopRuntime.service.status(existingLoopId);
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  console.warn(`[creation-loop] idempotent snapshot skipped: ${message}`);
                }
                // 幂等重按也广播(loopStatusBroadcast):步骤产出写回会话消息,
                // 刷新后仍能拿到可确认的产出卡(否则会话里永远没有确认入口)。
                if (idempotentSnapshot && typeof idempotentSnapshot === "object") {
                  loopStatusBroadcast("creation-loop:started", {
                    bookId: pendingBookId,
                    loopId: existingLoopId,
                    status: (idempotentSnapshot as { status?: string }).status,
                    snapshot: idempotentSnapshot,
                  });
                }
                return c.json({
                  creationLoop: { loopId: existingLoopId, bookId: pendingBookId },
                  ...(idempotentSnapshot ? { snapshot: idempotentSnapshot } : {}),
                  response: pick(
                    surfaceLanguage,
                    "书籍创建流程已在运行中。",
                    "Book creation is already in progress.",
                  ),
                });
              }
            }
            // 复用意图生成时预建的 pending loopId(统一架构:意图=书流程第一步,
            // loopId 在意图生成时已落盘);无则新建(旧数据/直入场景)。
            let loopId = creationLoopId(pendingBookId);
            if (!existingLoopId) {
              try {
                const pendingLoop = (await state.loadBookConfig(pendingBookId)) as { creationLoop?: Partial<PersistedCreationLoop> } | undefined;
                if (pendingLoop?.creationLoop?.loopId) {
                  loopId = pendingLoop.creationLoop.loopId;
                  console.log(`[creation-loop] reusing pending loop=${loopId} for ${pendingBookId}`);
                }
              } catch {
                // 无 pending 记录,用新 loopId。
              }
            }
            console.log(`[creation-loop] create_book confirmed: book=${pendingBookId} loop=${loopId} creationLoop=true reqService=${reqService ?? "(空)"} reqModel=${reqModel ?? "(空)"}`);
            // error 重试且 workflow 已存在(步骤失败,不是流水线失败):
            // resume 同一编排任务(workflow.resumed → failed→running,重跑失败步骤),
            // 而不是重新 start 起第二个循环(同 loopId 重复 start 会冲突)。
            if (retryFromError) {
              let workflowExists = false;
              try {
                await creationLoopRuntime.service.status(loopId);
                workflowExists = true;
              } catch (error) {
                if (!isMissingWorkflow(error, loopId)) throw error;
                // workflow 不存在(流水线失败,从未 start):走下方正常重试。
              }
              if (workflowExists) {
                console.log(`[creation-loop] resuming failed workflow: ${loopId}`);
                await persistCreationLoop(pendingBookId, { status: "running", pipelineState: "done", error: undefined });
                // 服务重启后 resume:重新注册仿真 hooks(注册表是内存态,重启丢失)。
                registerSimulationHooks(pendingBookId, {
                  preOutlineSimulation,
                  preVolumeSimulation,
                  postStepSimulation,
                  preChapterSimulation,
                });
                const resumed = await creationLoopRuntime.service.resume(loopId, { source: "user" });
                advanceInBackground(pendingBookId, loopId, creationLoopRuntime.service, loopStatusBroadcast, root, resumed, undefined, storyWritesFor(pendingBookId));
                return c.json({
                  creationLoop: { loopId, bookId: pendingBookId },
                  response: pick(
                    surfaceLanguage,
                    "已恢复生成流程，正在重跑失败步骤。",
                    "Resumed the creation flow; rerunning the failed step.",
                  ),
                });
              }
            }
            // 落盘书骨架(book.json + chapters/index.json):七步模式此前只跑
            // harness 不建书,作品库一直为空、会话也不关联 bookId,用户
            // 在浏览器看不到任何记录;chapter_write 也无处写章节。
            try {
              const now = new Date().toISOString();
              const existingBook = await state.loadBookConfig(pendingBookId).catch(() => null);
              if (!existingBook) {
                const draft = buildStudioBookConfig({
                  title: createBook?.title ?? pendingBookId,
                  genre: createBook?.genre ?? "其他",
                  platform: createBook?.platform,
                  targetChapters: createBook?.targetChapters ?? 500,
                  chapterWordCount: createBook?.chapterWordCount ?? 2_000,
                  ...(createBook?.language ? { language: createBook.language } : {}),
                  // 建书时把模式定死：作品库按它显示标签，点进去按它回到当时那条路。
                  creationMode: normalizeBookCreationMode(reqCreationMode),
                }, now);
                // 建书即落库（saveBookConfigAt 只写本地物化副本）。
                await state.saveBookConfig(pendingBookId, draft as never);
                await mkdir(join(state.bookDir(pendingBookId), "chapters"), { recursive: true });
                await state.saveChapterIndex(pendingBookId, []);
                await state.snapshotState(pendingBookId, 0);
                console.log(`[creation-loop] book skeleton created: ${pendingBookId}`);
              }
            } catch (bookError) {
              const bookMessage = bookError instanceof Error ? bookError.message : String(bookError);
              console.warn(`[creation-loop] book skeleton creation skipped: ${bookMessage}`);
            }
            // 确认卡可修改预建骨架的默认篇幅，权威配置与即将保存的 workflow input 必须一致。
            // 复用串行配置写入，保留已有来源、任务、草稿；失败交回当前确认流程处理。
            const confirmedLength = studioBookLengthPatch(createBook ?? {});
            if (Object.keys(confirmedLength).length) await updateBookFieldStrict(pendingBookId, confirmedLength);
            if (!retryFromError && creationPromptRefs.length) await persistOwnedBookPromptRefs(pendingBookId, creationPromptRefs);
            // 先落盘「starting/流水线推演中」:刷新页面立即可见推演状态,
            // 不再是空白(此前 loopId 只在内存,刷新即丢)。
            // 编排流程已启动(同步——不等天衍完成):骨架已建,推一条进度消息,
            // 前端立即看到"编排进行中"而非黑屏等待。
            try {
              const stepExec = creationStepOutputExec("tianyan-start");
              await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
                manualToolAssistantMessage(
                  [
                    "🚀 书籍编排已启动(意图卡三选一确认书名后进入世界观)",
                    "",
                    `- 书名: ${createBook?.title ?? pendingBookId}`,
                    `- 策略: ${simulate ? "世界模拟引擎" : "快速直出 · 六师编排"}`,
                    `- 流程: 意图卡(选书名) → 世界观 → 书名与简介 → 全书大纲(含角色档案) → 卷与循环 → 正文`,
                    simulate ? "- 已启用会员仿真，按步骤调用天衍推演" : "- 六师正常编排，未启用天衍仿真",
                  ].join("\n"),
                  stepExec,
                  configuredEntry?.service ?? reqService ?? config.llm.provider,
                  resolvedAgent.model.id,
                ),
              ], "", manualToolAppendOptions(sessionKind, stepExec)).catch(() => undefined);
            } catch {
              // 进度消息失败不影响主流程。
            }
            creationInitialization = await claimGeneralCreationExecution(loopId);
            if (!creationInitialization) return productionTaskBusyResponse();
            const ownerId = currentIdentity().userId;
            const requestModel = executionModel(ownerId);
            const userModel = ownerId ? await readUserModelConfig(ownerId) : null;
            const initializationModel = {
              service: requestModel?.service ?? reqService ?? configuredEntry?.service
                ?? userModel?.serviceKey ?? pipelineClient.service ?? config.llm.service ?? config.llm.provider,
              model: requestModel?.model ?? reqModel ?? userModel?.defaultModel ?? resolvedAgent.model.id,
            };
            if (!initializationModel.service) {
              throw new GeneralAgentError("MODEL_SELECTION_MISSING", "无法确认这次建书使用的模型服务，初始化已停止。");
            }
            // 母本与确认策略先持久化，进程在读取资料期间退出也不会丢引用。
            await persistBookField(pendingBookId, { templateIds: [...(createBook?.templateIds ?? [])] });
            await persistCreationLoop(pendingBookId, {
              loopId,
              ...(creationThinking === undefined ? {} : { thinking: creationThinking }),
              status: "starting",
              pipelineState: "running",
              strategy: creationStrategy,
              promptRefs: creationPromptRefs,
              approvalPolicy: requestedApprovalPolicy,
              service: initializationModel.service,
              model: initializationModel.model,
              initializationModelPending: true,
              sessionId: bookSession.sessionId,
              instruction,
              error: undefined,
            });
            // 确认后立即绑定会话→书(不等流水线完成):刷新页面时会话 bookId
            // 已指向书,前端 bookFlows 能读到 creationLoop 状态,意图卡保持
            // 锁定/推演中,不会退回「可确认」态(此前 migrate 在循环 start 后,
            // 流水线运行期间刷新会丢绑定)。
            try {
              const migratedNow = await migrateBookSession(root, bookSession.sessionId, pendingBookId);
              if (migratedNow) {
                bookSession = migratedNow;
              }
            } catch (e) {
              if (!(e instanceof SessionAlreadyMigratedError)) {
                throw e;
              }
            }
            // 首次编排也走有界后台队列；HTTP 只返回任务标识。
            backgroundOwnsTask = true;
            void backgroundQueue.run(() => withExecutionModel(ownerId, initializationModel, () =>
              withPromptContext({ bookId: orchestratedBookId, refs: creationPromptRefs }, async () => {
              try {
                // 后台任务可停止:监听 taskController.signal——前端取消/停止时中止推演,
                // 状态同步回退(stopped),不再进七步。
                const taskSignal = taskController.signal;
                const throwIfStopped = (): void => {
                  creationInitialization?.signal.throwIfAborted();
                  if (taskSignal.aborted) {
                    const err = new Error("task stopped by user");
                    (err as { code?: string }).code = "ABORT_ERR";
                    throw err;
                  }
                };
                // 会员/七步编排:simulate 策略先跑天衍仿真流水线(种子图谱+仿真),
                // 拿到 simDir/graphId/trajectory 再 start 七步并一路透传——
                // 每步 executor 从 execution.input.tianyanSimDir/graphId 消费推演。
                // orchestrate 策略不跑流水线(每步 LLM 直出,无推演)。
                // 流水线失败即失败:不降级直出。失败原因持久化到 book.json
                // + transcript,前端面板展示,卡片可再次确认重试。
                let tianyanSimDir: string | undefined;
                // 建书时已持久化 graphId(createGraph + createRootNode 后 persistBookField)。
                // 流水线延后(pipeline=null)时不能依赖 pipeline.graphId——否则 service.start
                // 注入的 tianyanGraphId 为 undefined,foundation enhanceAfter 全部断链:
                // 世界观/大纲/角色产出后的图谱 NER 增强、智能体提取静默跳过 →
                // 图谱永远没有实体节点、前端图谱区空白。
                let tianyanGraphId: string | undefined =
                  (await state.loadBookConfig(orchestratedBookId).catch(() => null))?.tianyanGraphId
                  ?? undefined;
                if (simulate) {
                  // 本次明确选择的模型用于当前调用；后续创作读取用户全局默认。
                  const tianyanEngine = await getTianyanEngine(orchestratedBookId);
                  console.log(`[creation-loop] starting tianyan pipeline for ${orchestratedBookId}...`);
                  // P0-9:建书方向——书已有 → 预配置 → 随机(给用户选 UI 后续)。
                  // 推演/大纲按方向(仿真指导 direction),预配置已接线为默认输入。
                  const bookDirection = (await state.loadBookConfig(orchestratedBookId).catch(() => null))
                    ?.storyDirection ?? undefined;
                  /*
                   * 预配置(剧情方向)：页面「保存预配置」写进 user_preference。
                   * 取的是**发起这次创作的人**的偏好（身份走异步链路），
                   * 不再是一份全局文件——那样谁最后保存就决定所有人的走向。
                   */
                  let presetDirection: string | undefined;
                  try {
                    const { userId } = currentIdentity();
                    const preset = userId
                      ? await readPreference<{ storyDirection?: unknown }>(userId, "tianyan")
                      : {};
                    if (typeof preset.storyDirection === "string" && preset.storyDirection) {
                      presetDirection = preset.storyDirection;
                    }
                  } catch {
                    // 无预配置时回退随机。
                  }
                  const pickedDirection = (bookDirection ? getDirectionById(bookDirection)?.id : undefined)
                    ?? (presetDirection ? getDirectionById(presetDirection)?.id : undefined)
                    ?? pickRandomDirections(1)[0]?.id
                    ?? undefined;
                  if (pickedDirection) {
                    try {
                      await persistBookField(orchestratedBookId, { storyDirection: pickedDirection });
                    } catch (error) {
                      const message = error instanceof Error ? error.message : String(error);
                      console.warn(`[creation-loop] storyDirection persist skipped: ${message}`);
                    }
                  }
                  // 执行步骤总览表:推演前最先推——用户看到整体 1-7 步每步做什么。
                  try {
                    // 启动天眼引擎文案。
                    const launchExec: CollectedToolExec = {
                      id: `tianyan-launch-${Date.now()}`,
                      tool: "tianyan_step",
                      agent: "tianyan",
                      label: "天衍推演·引擎启动",
                      status: "completed",
                      startedAt: Date.now(),
                      completedAt: Date.now(),
                    };
                    await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
                      manualToolAssistantMessage(
                        `🚀 天眼引擎启动中…\n\n正在启动天衍推演引擎——分析题材、构建知识图谱、生成智能体、推演舆情走势，为七步编排提供世界基础。`,
                        launchExec,
                        configuredEntry?.service ?? reqService ?? config.llm.provider,
                        resolvedAgent.model.id,
                      ),
                    ], "", manualToolAppendOptions(sessionKind, launchExec)).catch(() => undefined);
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    console.warn(`[creation-loop] launch card skipped: ${message}`);
                  }
                  try {
                    const stepsExec: CollectedToolExec = {
                      id: `tianyan-steps-${Date.now()}`,
                      tool: "tianyan_step",
                      agent: "tianyan",
                      label: "天衍推演·执行步骤",
                      status: "completed",
                      startedAt: Date.now(),
                      completedAt: Date.now(),
                    };
                    const stepsMd = [
                      "📋 天衍推演 · 执行步骤总览",
                      "",
                      "| # | 步骤 | 做什么 |",
                      "|---|---|---|",
                      "| 1 | 聚合世界观 | 抽取世界规则/修炼体系/势力 |",
                      "| 2 | 本体生成 | 实体类型 + 关系类型 |",
                      "| 3 | 建图(RAG) | 图谱构建(节点/边) |",
                      "| 4 | 模拟配置 | 平台/轮次/智能体/算法 |",
                      "| 5 | 智能体画像 | 批量生成 agent |",
                      "| 6 | 舆情仿真 | 72 轮决策 |",
                      "| 7 | 聚合落库+结论 | 舆论走向/转折/结论 |",
                    ].join("\n");
                    await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
                      manualToolAssistantMessage(
                        stepsMd,
                        stepsExec,
                        configuredEntry?.service ?? reqService ?? config.llm.provider,
                        resolvedAgent.model.id,
                      ),
                    ], "", manualToolAppendOptions(sessionKind, stepsExec)).catch(() => undefined);
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    console.warn(`[creation-loop] steps table skipped: ${message}`);
                  }
                  // 项目基础配置表格:推演启动前立即展示——用户知道基于什么配置生成
                  // (平台/篇幅/字数/语言/题材/剧情方向),结构化可视,不是一句空话。
                  try {
                    const platformLabels: Record<string, string> = {
                      qidian: "起点中文网", tomato: "番茄小说", zongheng: "纵横中文网",
                      qq: "QQ阅读", xiaoshuo: "起点小说", weibo: "微博", qidian_reading: "起点读书",
                    };
                    const platformLabel = createBook?.platform
                      ? (platformLabels[createBook.platform] ?? createBook.platform)
                      : "—";
                    const genreText = (instruction.match(/【题材】\s*([^\n]+)/) ?? [])[1]?.trim() ?? "—";
                    const configRows: Array<[string, string]> = [
                      ["书名", createBook?.title ?? pendingBookId ?? "—"],
                      ["平台", platformLabel],
                      ["篇幅", `${createBook?.targetChapters ?? 500} 章`],
                      ["单章字数", `${createBook?.chapterWordCount ?? 2000} 字`],
                      ["语言", createBook?.language === "en" ? "英文" : "中文"],
                      ["题材", genreText.slice(0, 80)],
                      ["剧情方向", pickedDirection ?? "—"],
                    ];
                    const projectConfigExec: CollectedToolExec = {
                      id: `tianyan-project-config-${Date.now()}`,
                      tool: "tianyan_step",
                      agent: "tianyan",
                      label: "天衍推演·项目配置",
                      status: "completed",
                      startedAt: Date.now(),
                      completedAt: Date.now(),
                    };
                    const configMd = [
                      "📋 天衍推演 · 项目配置",
                      "",
                      "| 配置项 | 值 |",
                      "|---|---|",
                      ...configRows.map(([k, v]) => `| ${k} | ${v} |`),
                    ].join("\n");
                    await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
                      manualToolAssistantMessage(
                        configMd,
                        projectConfigExec,
                        configuredEntry?.service ?? reqService ?? config.llm.provider,
                        resolvedAgent.model.id,
                      ),
                    ], "", manualToolAppendOptions(sessionKind, projectConfigExec)).catch(() => undefined);
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    console.warn(`[creation-loop] project config card skipped: ${message}`);
                  }
                  // 图谱首节点:意图卡确认时(推演前)建图 + Book 根节点(书名/题材/方向),
                  // 推演复用该图谱(不新建)——用户灵感的第一个节点在确认时就存在。
                  let tianyanRootGraphId: string | undefined;
                  /*
                   * graphId 用书 id，是**确定的**——所以哪怕建根节点失败（最常见
                   * 的是「已存在」：重名的书、或上一次跑到一半重来），它也是对的。
                   *
                   * 以前 graphId 只在 try 成功那一支里落盘，于是「已存在」这条路
                   * 既跳过了建节点、也跳过了落盘，书就永远没有 tianyanGraphId ——
                   * 后面每一步仿真都报「cannot recover simulation base」，整本书
                   * 卡死。《记忆猎手》就是这么废掉的。
                   * 先落盘，再建节点。
                   */
                  tianyanRootGraphId = orchestratedBookId;
                  await persistBookField(orchestratedBookId, { tianyanGraphId: orchestratedBookId })
                    .catch(() => undefined);
                  try {
                    const engineForRoot = await getTianyanEngine(orchestratedBookId);
                    const rootGraphId = await engineForRoot.graphBuilder.createGraph(`novel-${orchestratedBookId}`, { graphId: orchestratedBookId, bookId: orchestratedBookId });
                    await engineForRoot.graphBuilder.createRootNode(rootGraphId, {
                      name: createBook?.title ?? pendingBookId ?? "未命名小说",
                      attributes: {
                        genre: createBook?.genre ?? "其他",
                        platform: createBook?.platform ?? "qidian",
                        direction: pickedDirection ?? "",
                        seed: seedText.slice(0, 500),
                      },
                    });
                    if (rootGraphId !== tianyanRootGraphId) {
                      // 建图器给了别的 id（理论上不该发生）——以它为准。
                      await persistBookField(orchestratedBookId, { tianyanGraphId: rootGraphId });
                      tianyanRootGraphId = rootGraphId;
                    }
                    console.log(`[creation-loop] graph root node created: ${rootGraphId}`);
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    console.warn(`[creation-loop] graph root node skipped: ${message}`);
                  }
                  // ③④页的配置(主角名单/行为覆盖/算法/激活编排/母本模板)不在这里读——
                  // 流水线延后到世界观确认后才跑,那时由 loadTianyanPipelineInputs 从盘上重建。
                  // 持久化 templateIds(④编排配置显示引用模板 + 后续复用)。
                  if (Array.isArray(createBook?.templateIds) && createBook!.templateIds!.length > 0) {
                    try {
                      await persistBookField(orchestratedBookId, { templateIds: createBook!.templateIds! });
                    } catch {
                      // 持久化失败不影响推演。
                    }
                  }
                  // 书图谱节点关联流派(genre_id + HAS_GENRE——查书能查到流派)。
                  if (createBook?.genre) {
                    void (async () => {
                      try {
                        const engine = await getTianyanEngine();
                        const cfg = (await state.loadBookConfig(orchestratedBookId).catch(() => null)) as { tianyanGraphId?: string } | null;
                        if (cfg?.tianyanGraphId) {
                          await engine.graphBuilder.linkGenre(cfg.tianyanGraphId, createBook!.genre ?? "其他");
                          // 书 → 所用设定:该流派全部设定(力量体系/功法/称谓…)挂 USES_SETTING;
                          // 剧情方向(用户选定并持久化)挂 story-direction:*;二创母本模板挂 USES_TEMPLATE。
                          await engine.graphBuilder.linkBookGenreSettings(cfg.tianyanGraphId, createBook!.genre ?? "其他");
                          if (pickedDirection) {
                            await engine.graphBuilder.markBookSetting(cfg.tianyanGraphId, `story-direction:${pickedDirection}`);
                          }
                          const templateIds = Array.isArray(createBook?.templateIds) ? createBook!.templateIds! : [];
                          for (const skillId of templateIds.filter((t) => t.startsWith("novel-source-"))) {
                            await engine.graphBuilder.markBookTemplate(cfg.tianyanGraphId, skillId);
                          }
                          console.log(`[creation-loop] book genre linked: ${orchestratedBookId} -> ${createBook?.genre}`);
                        }
                      } catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        console.warn(`[creation-loop] genre link skipped: ${message}`);
                      }
                    })();
                  }
                  // 天衍流水线(本体/建图/画像)不在意图卡确认时跑——它要以**已确认的
                  // 世界观**为底座,所以真正的调用在 loop_review 的 worldview 分支。
                  // 这里只建书骨架 + 七步循环。
                }
                await persistCreationLoop(orchestratedBookId, { pipelineState: "done" });
                // 后台停止:推演完成后(或中途)被取消 → 不再启动七步,状态已同步 stopped。
                throwIfStopped();
                // 先 start + advance:意图卡(step 0)立即产出待确认。
                // 天衍产物(simDir/graphId)透传给所有步骤(需求 §3 推演优先)。
                // 仿真 hooks 注册表(按 bookId):adapter 执行时从注册表读 hooks
                // (不随 workflow plan 序列化——函数序列化即丢,步骤仿真 0 轮)。
                registerSimulationHooks(orchestratedBookId, {
                  preOutlineSimulation,
                  preVolumeSimulation,
                  postStepSimulation,
                  preChapterSimulation,
                });
                console.log(`[creation-loop] starting seven-step loop: ${loopId} (pipeline=${pipeline ? "done" : "deferred"})`);
                // 建书这一刻把母本模板登记成关系（book_source_template，迁移 091），
                // 解析不到当场抛——用户还在选择界面上，能重选；放过去就烧进
                // 不可变的 plan，之后只能改库（2026-09-20《我在魔门当人材》）。
                if (createBook?.referenceBookIds !== undefined) {
                  for (const id of createBook.referenceBookIds) await generalExpertTeams.authorize(currentIdentity().userId!, id);
                  await updateBookFieldStrict(orchestratedBookId, { referenceBookIds: [...new Set(createBook.referenceBookIds)] });
                }
                const templateIds = await prepareCreationTemplates(orchestratedBookId, createBook?.templateIds ?? []);
                throwIfStopped();
                await creationLoopRuntime.service.start({
                  loopId,
                  bookId: orchestratedBookId,
                  thinking: creationThinking,
                  platform: createBook?.platform ?? "qidian",
                  language: createBook?.language ?? (surfaceLanguage === "en" ? "en" : "zh"),
                  inspiration: instruction,
                  genreId: createBook?.genre ?? "其他",
                  style: "克制、具象",
                  templateIds,
                  promptRefs: creationPromptRefs,
                  targetChapters: createBook?.targetChapters ?? 500,
                  chapterWordCount: createBook?.chapterWordCount ?? 2_000,
                  /*
                   * 审阅策略跟着请求走。**以前这里是写死的 "review"** ——
                   * 于是入口那个「全自动」模式其实从来没自动过：它只是跳去了
                   * 另一个页面，后端照样每一步停下等确认。现在它是引导/剧场
                   * 流程里的一个开关（见 web 的 CreationMode 注释），这条线得真接上。
                   */
                  approvalPolicy: requestedApprovalPolicy,
                  strategy: creationStrategy,
                  intentCard: { title: createBook?.title ?? orchestratedBookId, instruction },
                  titleCandidates: generateTitleCandidates,
                  preOutlineSimulation,
                  preVolumeSimulation,
                  postStepSimulation,
                  preChapterSimulation: tianyanGraphId
                    ? async (input: { bookId: string; simDir: string; chapterNumber: number; cyclePlanText: string }) => preChapterSimulation({ ...input, chapterSimGraphId: tianyanGraphId, userId: (await identityOf(c)).userId })
                    : preChapterSimulation,
                  ...(tianyanSimDir ? { tianyanSimDir } : {}),
                  ...(tianyanGraphId ? { tianyanGraphId } : {}),
                });
                console.log(`[creation-loop] loop started: ${loopId}`);
                let advanced;
                try {
                  advanced = await creationLoopRuntime.service.advance(loopId);
                  console.log(`[creation-loop] advance done: status=${advanced.status} currentStep=${advanced.currentStepId} steps=${advanced.steps.length}`);
                } catch (advanceError) {
                  const advanceMessage = advanceError instanceof Error ? advanceError.message : String(advanceError);
                  console.error(`[creation-loop] advance failed: ${advanceMessage}`);
                  throw advanceError;
                }
                // 任务流计划消息(Agent 任务流呈现):七步按序执行,每步产出后等用户
                // 确认(确认卡),确认后自动推进下一步。工具卡带结构化 plan 供前端渲染。
                try {
                  const planSteps = [
                    { id: "intent", label: "意图卡", done: true },
                    { id: "worldview", label: "世界观生成", done: false },
                    { id: "title_synopsis", label: "书名与简介", done: false },
                    { id: "outline", label: "全书大纲", done: false },
                    { id: "chapter_plan", label: "卷与循环", done: false },
                    { id: "chapter_write", label: "章节正文", done: false },
                  ];
                  const doneSet = new Set(
                    ((advanced as { steps?: ReadonlyArray<{ type?: string; status?: string }> }).steps ?? [])
                      .filter((st) => st.status === "confirmed" || st.status === "awaiting_review")
                      .map((st) => st.type ?? ""),
                  );
                  const planMd = [
                    "## 任务流 · 长篇创作编排",
                    "已创建创作任务流，按确认策略依次推进以下 6 步；角色档案在世界观和大纲中完善：",
                    "",
                    ...planSteps.map((step) => `- ${doneSet.has(step.id) ? "✅" : "⬜"} ${step.label}`),
                  ].join("\n");
                  const planExec: CollectedToolExec = {
                    id: `novel-workflow-${Date.now()}`,
                    tool: "novel_creation_workflow",
                    agent: "creation-loop",
                    label: "创作任务流",
                    status: "completed",
                    startedAt: Date.now(),
                    completedAt: Date.now(),
                    // 计划文本直接作为消息 content 展示(Agent 任务流清单样式)——
                    // 不带 result,避免与内容卡双渲染;args.plan 供前端结构化渲染。
                    args: { plan: planSteps },
                  };
                  const planSessions = await listBookSessions(root, orchestratedBookId);
                  await Promise.all(planSessions.map(async (session) => {
                    try {
                      await appendSessionMessagesUnlessDeleted(root, session.sessionId, [
                        manualToolAssistantMessage(
                          planMd,
                          planExec,
                          configuredEntry?.service ?? reqService ?? config.llm.provider,
                          resolvedAgent.model.id,
                        ),
                      ], "", manualToolAppendOptions(session.sessionKind ?? "book", planExec));
                    } catch {
                      // 单会话写失败不影响主流程。
                    }
                  }));
                } catch (planError) {
                  const message = planError instanceof Error ? planError.message : String(planError);
                  console.warn(`[creation-loop] task plan message skipped: ${message}`);
                }
                // 融合:建书确认卡 = 意图卡(书名已在确认卡三选一)——intent 自动确认,
                // 直接进世界观(不再二次确认);选中书名作 feedback 写回 intent。
                if (advanced.currentStepId === "intent" && advanced.status === "awaiting_review") {
                  try {
                    advanced = await creationLoopRuntime.service.review(loopId, "intent", {
                      decision: "confirm",
                      ...(typeof createBook?.title === "string" && createBook.title.trim()
                        ? { feedback: createBook.title.trim() }
                        : {}),
                    });
                    advanced = await creationLoopRuntime.service.advance(loopId);
                    console.log(`[creation-loop] intent auto-confirmed(融合): step=${advanced.currentStepId} status=${advanced.status}`);
                  } catch (autoConfirmError) {
                    const message = autoConfirmError instanceof Error ? autoConfirmError.message : String(autoConfirmError);
                    console.warn(`[creation-loop] intent auto-confirm skipped: ${message}`);
                  }
                }
                await persistCreationLoop(orchestratedBookId, {
                  status: normalizePersistedLoopStatus(advanced.status),
                  initializationModelPending: false, service: undefined, model: undefined,
                });
                // 用 loopStatusBroadcast(而非原始 broadcast):把已产出步骤(世界观等)
                // 写回会话消息(creation_step_output + reviewable)——否则前端没有
                // 确认/拒绝入口,流程永远停在 awaiting_review 无法推进。
                loopStatusBroadcast("creation-loop:started", {
                  bookId: orchestratedBookId,
                  loopId,
                  status: advanced.status,
                  steps: advanced.steps.length,
                  snapshot: advanced,
                });
                if (advanced.status === "awaiting_review" && await readAutoRun((await identityOf(c)).userId, orchestratedBookId)) {
                  const ownerId = (await identityOf(c)).userId;
                  advanceInBackground(
                    orchestratedBookId,
                    loopId,
                    creationLoopRuntime.service,
                    loopStatusBroadcast,
                    root,
                    advanced,
                    () => readAutoRun(ownerId, orchestratedBookId),
                    storyWritesFor(orchestratedBookId),
                  );
                }
                // 确认记录写入会话 transcript(刷新后用户气泡可恢复)。
                // 注意:写简短确认指令,不重复意图卡全文——意图卡内容已由
                // propose_action 卡片展示(Instruction 块),再写全文=重复。
                const confirmSummary = `${surfaceLanguage === "en" ? "Confirmed novel: " : "确认创建"}《${createBook?.title ?? pendingBookId}》`;
                await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [{
                  role: "user",
                  content: confirmSummary,
                  timestamp: Date.now(),
                }], confirmSummary, { sessionKind });
                // 会话→书绑定已在确认时完成(migrate 提前),这里只发 book:created。
                broadcast("book:created", {
                  bookId: orchestratedBookId,
                  sessionId: bookSession.sessionId,
                });
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                console.error(`[creation-loop] background start failed: ${message}${error instanceof Error && error.stack ? `\n${error.stack}` : ""}`);
                await persistCreationLoop(orchestratedBookId, { status: "error", error: message });
                broadcast("creation-loop:error", { bookId: orchestratedBookId, loopId, error: message });
              }
            }))).catch(async (error: unknown) => {
              const message = error instanceof Error ? error.message : String(error);
              await persistCreationLoop(orchestratedBookId, { status: "error", error: message }).catch(() => undefined);
              broadcast("creation-loop:error", { bookId: orchestratedBookId, loopId, error: message });
            }).finally(releaseConfirmedTask);
            // 立即返回 loopId，前端订阅进度并恢复快照。
            return c.json({
              creationLoop: { loopId, bookId: pendingBookId },
              response: pick(
                surfaceLanguage,
                simulate ? "会员仿真编排已启动，正在生成世界观。" : "快速直出编排已启动，六师正在生成世界观，不进行天衍仿真。",
                simulate ? "Simulation workflow started; generating the worldview." : "Standard workflow started without simulation; generating the worldview.",
              ),
            });
          }

          // 任务开始前先把用户指令作为 user 消息写进 transcript：任务运行期间
          // 刷新页面时，用户气泡能从 transcript 恢复；并行聊天随后写入的消息
          // 也会按真实时间排在指令之后。完成/失败路径只追加助手工具消息
          //（instruction 传空字符串），指令不会写第二遍。
          await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [{
            role: "user",
            content: instruction,
            timestamp: Date.now(),
          }], instruction, { sessionKind });

          const exec = await executeConfirmedProductionAction({
            pipeline,
            root,
            sessionId: bookSession.sessionId,
            bookId: agentBookId,
            streamSessionId,
            instruction,
            requestedIntent: confirmedIntent,
            promptRefs,
            actionPayload,
            language: surfaceLanguage,
            taskId,
            signal: taskController.signal,
            onTaskChange: (taskExec) => persistConfirmedTask(bookSession.sessionId, confirmedIntent, taskExec),
            ...(playMode ? { playMode } : {}),
          });

          let createdBookId: string | null = null;
          if (exec.tool === "sub_agent" && exec.agent === "architect" && exec.status === "completed") {
            createdBookId = resolveCreatedBookIdFromToolExecs([exec]);
            if (createdBookId) {
              if (promptRefs.length) await persistOwnedBookPromptRefs(createdBookId, promptRefs);
              try {
                const migratedSession = await migrateBookSession(root, bookSession.sessionId, createdBookId);
                if (migratedSession) {
                  bookSession = migratedSession;
                }
              } catch (e) {
                if (!(e instanceof SessionAlreadyMigratedError)) {
                  throw e;
                }
              }
              // 天魔脑洞来源透传：请求带了 brainstormCardId 就写书↔热点关联
              // （作品库/书详情可溯源"灵感来自哪条热点"）。
              if (reqBrainstormCardId) {
                await associateBookWithBrainstormCard({
                  bookId: createdBookId,
                  cardId: reqBrainstormCardId,
                  userId: (await identityOf(c)).userId,
                }).catch((error: unknown) => {
                  console.warn("[brainstorm] 来源关联失败（不影响建书）:", error instanceof Error ? error.message : String(error));
                });
              }
              const book = await loadStudioBookListSummary(state, createdBookId).catch(() => undefined);
              bookCreateStatus.delete(createdBookId);
              broadcast("book:created", {
                bookId: createdBookId,
                sessionId: bookSession.sessionId,
                ...(book ? { book } : {}),
              });
            }
          }

          const responseText = exec.result ?? pick(surfaceLanguage, "已完成。", "Done.");
          const responseForUser = suppressManualTextForTool(exec) ? "" : responseText;
          // 指令已在任务开始时写入 transcript，这里只补助手工具消息。
          await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
            manualToolAssistantMessage(
              responseText,
              exec,
              configuredEntry?.service ?? reqService ?? config.llm.provider,
              resolvedAgent.model.id,
            ),
          ], "", manualToolAppendOptions(sessionKind, exec));
          await refreshBookSessionFromTranscript();
          broadcast("agent:complete", { instruction, activeBookId: createdBookId ?? agentBookId, sessionId: bookSession.sessionId, sessionKind });
          return c.json({
            response: responseForUser,
            details: { toolExecutions: [exec] },
            session: {
              sessionId: bookSession.sessionId,
              sessionKind,
              ...(createdBookId ?? agentBookId ? { activeBookId: createdBookId ?? agentBookId } : {}),
            },
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failure = formatAgentActionFailure(message, surfaceLanguage);
          if (pendingBookId) {
            bookCreateStatus.set(pendingBookId, { status: "error", error: message });
            broadcast("book:error", { bookId: pendingBookId, sessionId: streamSessionId, error: message });
          }
          if (error instanceof ConfirmedActionExecutionError) {
            // 指令已在任务开始时写入 transcript，失败时同样只补助手工具消息。
            await appendSessionMessagesUnlessDeleted(root, bookSession.sessionId, [
              manualToolAssistantMessage(
                message,
                error.exec,
                configuredEntry?.service ?? reqService ?? config.llm.provider,
                resolvedAgent.model.id,
              ),
            ], "", manualToolAppendOptions(sessionKind, error.exec)).catch(() => undefined);
            await refreshBookSessionFromTranscript().catch(() => undefined);
          }
          broadcast("agent:error", { instruction, activeBookId: agentBookId, sessionId: bookSession.sessionId, sessionKind, error: message });
          return c.json({
            error: { code: failure.code, message: failure.message },
            response: failure.message,
          }, failure.status);
        } finally {
          if (!backgroundOwnsTask) await releaseConfirmedTask();
        }
      }

      // The surface agent should speak the user's language, not just the project default.
      // Pre-commitment surfaces (chat / play / short / book-create, no book yet) infer it
      // from the instruction; committed book/edit sessions keep the configured language.
      // Without this, an English request on a zh-default project gets Chinese replies — and
      // a Chinese play world, because play_start then infers from the rewritten premise.
      // Run pi-agent session
      // 后台生产任务与聊天并行时，把任务状态注入 agent 的系统提示词，
      // 让模型知道任务仍在运行、能回答进度、且不会重复发起同类任务；
      // 同时传 suppressProductionTools 在 host 层剔除会修改书籍/产物的
      // 生产工具（提示词只是软约束）。
      const backgroundTask = await findActiveRunningTask(bookSession.sessionId);
      const collectedToolExecs: CollectedToolExec[] = [];
      // 斜杠工具请求 → Agent 指令:只保留本轮会话工具表内真实存在的工具
      // (chat/book/book-create 注入七步编排工具;建索引/拆书/导演事件需当前书)。
      const novelSessionKind = sessionKind === "chat" || sessionKind === "book" || sessionKind === "book-create";
      const availableToolIds = new Set<string>();
      if (novelSessionKind) {
        availableToolIds.add("novel_simulate");
        availableToolIds.add("tianmo_inspiration");
        // 拆母本不依赖当前书(联网查找→下载→拆解),有天王运行时即可用。
        if (overrides.tianwangRuntime) availableToolIds.add("tianwang_deconstruct_source");
        if (agentBookId) availableToolIds.add("tianyan_director_event");
      }
      const toolDirective = buildToolDirective(toolRequests.filter((id) => availableToolIds.has(id)));
      const agentInstruction = toolDirective ? `${toolDirective}\n\n${instruction}` : instruction;
      // 斜杠能力引用 → 图谱内容作为本轮事实参考(天王引擎流派/模板)。runAgentSession 把它锚在
      // 本轮用户请求之前注入，不进 system、不逐出缓存（审计 P0-A 第二处分叉）。
      let capabilityContext: string | undefined = cloudReferenceContext.length ? JSON.stringify(cloudReferenceContext) : undefined;
      if (capabilityRefs.some(ref => ref.kind !== "prompt-template" && ref.kind !== "prompt-template-once")) {
        try {
          const blocks: string[] = [];
          for (const ref of capabilityRefs) {
            if (ref.kind === "cloud-template" || ref.kind === "template-resource" || ref.kind === "persona") continue;
            if (ref.kind === "prompt-template" || ref.kind === "prompt-template-once" || ref.kind === "user-agent") continue;
            if (ref.kind === "genre") {
              const engine = await getTianyanEngine(agentBookId ?? undefined);
              const genre = await engine.graphBuilder.loadGenreById(ref.id);
              if (genre) blocks.push(`### 流派:${genre.zhName || genre.id}\n${genre.content}`);
            } else if (ref.kind === "book-team") {
              blocks.push(JSON.stringify(await generalExpertTeams.context((await identityOf(c)).userId!, ref)));
            } else if (ref.kind === "book-agent") {
              blocks.push(JSON.stringify(await generalExpertTeams.context((await identityOf(c)).userId!, ref)));
            } else {
              const engine = await getTianyanEngine(agentBookId ?? undefined);
              const templates = await engine.graphBuilder.loadAgentTemplate({ id: ref.id });
              const template = templates[0];
              if (template) blocks.push(`### 智能体模板:${template.zhName || template.name}\n${template.content}`);
            }
          }
          if (blocks.length > 0) {
            capabilityContext = ["## 能力资产引用(本轮创作的事实参考)", capabilityContext, ...blocks].filter(Boolean).join("\n\n");
          }
        } catch (error) {
          if (requiredSources.length) throw error;
          // 图谱不可用:跳过能力上下文,不阻塞本轮对话。
        }
      }
      // 用户智能体 chip → 加载卡并合成 contextBlocks(能力引用在前,智能体在后)。
      const userAgentCard = userAgentFlag ? await loadUserAgentForInjection((await identityOf(c)).userId) : null;
      if (capabilityRefs.some(ref => ref.kind === "user-agent" && ref.id !== userAgentCard?.uid)) throw new ApiError(403, "CAPABILITY_FORBIDDEN", "个人智能体不存在、已暂停或不可访问");
      const userAgentContext = userAgentCard ? buildUserAgentContextBlock(userAgentCard) : undefined;
      const motherContext = requiredSources.length ? `本作品是二创，已绑定母本，聊天、规划、写作均必须使用母本资料并遵循已确认的保留/改造范围。母本与当前作品是不同查询对象，问母本/原著时使用以下母本 ID，不查当前作品冒充原著。\n${motherSources.map(source => `《${source.title}》 graphId=${source.graphId}; skillId=${source.skillId}; revision=${source.revision}`).join("\n")}\n查询具体人物、功法、境界或剧情时先读母本索引/专家团/证据，再作答；检索失败或空结果不证明未拆书，不得转为无母本创作。` : undefined;
      const mergedContextBlocks = [`当前创作模式：${conversationStrategy}。遵循用户选择，不得自行切换。快速直出保留意图卡、世界观、大纲、卷与正文的六师编排，只跳过天衍仿真。`, motherContext, promptContext, capabilityContext, userAgentContext].filter(Boolean).join("\n\n") || undefined;
      const delegationRequestId = randomUUID();
      const delegationOwnerId = currentIdentity().userId;
      const canDelegate = delegationEnabled() && Boolean(delegationOwnerId) && ["chat", "book", "book-create"].includes(sessionKind);
      let canonicalRunId: string | undefined;
      let compatibilityEvent: import("@skoob/core").AgentSessionConfig["onEvent"];
      const result = await (typeof reqThinking === "boolean"
        ? (await import("@skoob/core")).withRequestThinkingOverride(reqThinking, () => runAgentSessionInner())
        : runAgentSessionInner());

      async function runAgentSessionInner() {
        // 内层函数让 TS 丢失了上方 `if (!nonNullSessionId?.trim()) throw` 的窄化，这里补回。
        const nonNullSessionId = sessionId as string;
        const skillReadTools = createGeneralSkillReadTools(generalAgentService.skills, currentIdentity().userId!, selectedSkillVersions)
          .filter(capability => capability.tool.name !== "list_skills").map(capability => capability.tool);
        return runAgentSession(
        {
          requestId: delegationRequestId,
          ...(delegationOwnerId && ["book", "book-create"].includes(sessionKind) ? { canonicalSession: async () => {
            await promoteIdleLegacyBookSession(generalAgentService.store, root, delegationOwnerId, nonNullSessionId);
            const lastText = new Map<string, string>();
            return continueCanonicalBookSession({ service: generalAgentService, root, ownerId: delegationOwnerId,
              instruction: agentInstruction, attachments, resourceRefs: reqResourceRefs,
              input: {
                messageId: reqMessageId ?? legacyMessageId(nonNullSessionId, c.req.header("Idempotency-Key") ?? delegationRequestId),
                sessionId: nonNullSessionId, model: resolvedAgent.selection,
                selectedSkillAssetIds, ...(Object.keys(selectedSkillVersions).length ? { selectedSkillVersions } : {}),
                selectedAgentAssetIds: [], capabilityRefs, requestedSkills, disabledSkills, creationStrategy: conversationStrategy,
                ...(agentBookId ? { binding: { kind: "book", id: agentBookId } as const } : {}),
                ...(typeof reqThinking === "boolean" ? { thinking: reqThinking } : {}),
                bookContext: { sessionKind: sessionKind as "book" | "book-create", playMode, actionSource, requestedIntent,
                  actionPayload: actionPayload as Record<string, unknown> | undefined, promptRefs,
                  userAgent: userAgentFlag, brainstormCardId: reqBrainstormCardId,
                  ...(reqApprovalPolicy ? { approvalPolicy: reqApprovalPolicy } : {}),
                  ...(reqCreationMode ? { creationMode: reqCreationMode as "guided" | "conversation" | "film" } : {}) },
              },
              onAccepted: async receipt => {
                canonicalRunId = receipt.runId;
                const jobId = c.req.header("X-Skoob-Agent-Job");
                if (jobId) await requirePool().query("UPDATE studio_agent_jobs SET response=$3 WHERE slug=$1 AND user_id=$2 AND status='running'", [jobId, delegationOwnerId,
                  { kind: "general-agent", sessionId: nonNullSessionId, runId: receipt.runId, messageId: receipt.messageId }]);
              },
              onEvent: async event => {
                if (event.type === "message" && event.payload.role === "assistant") {
                  const value = event.payload.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
                  const previous = lastText.get(event.payload.messageId) ?? "";
                  if (value.startsWith(previous) && value.length > previous.length) broadcast("draft:delta", { sessionId: streamSessionId, text: value.slice(previous.length) });
                  lastText.set(event.payload.messageId, value);
                }
                if (event.type !== "tool") return;
                const payload = event.payload;
                const exec = collectedToolExecs.find(item => item.id === payload.callId);
                if (!exec) {
                  const stored = (await requirePool().query("SELECT input FROM agent_tool_call WHERE run_id=$1 AND (slug=$2 OR logical_step_key=$2)", [event.runId, payload.callId])).rows[0];
                  await compatibilityEvent?.({ type: "tool_execution_start", toolCallId: payload.callId, toolName: payload.name, args: stored?.input ?? {} });
                }
                if (["succeeded", "failed", "cancelled", "unknown"].includes(payload.status)) {
                  const stored = await generalAgentService.store.readToolReceipt(delegationOwnerId, nonNullSessionId, event.runId, payload.callId);
                  await compatibilityEvent?.({ type: "tool_execution_end", toolCallId: payload.callId, toolName: payload.name,
                    result: stored.receipt, isError: payload.status !== "succeeded" });
                }
              },
            });
          } } : {}),
          ...(canDelegate && delegationOwnerId ? {
            prepareExtraTools: async (tools) => {
              let selected;
              try {
                if (!pipelineClient.service) throw new Error("SUBTASK_MODEL_BINDING_MISSING: 当前请求缺少服务绑定，不能选择另一个模型。");
                selected = { service: pipelineClient.service, model: nativeModelFromSelected(model), apiKey: agentApiKey };
              } catch (error) {
                return [createDelegationTool({ execute: async () => { throw error; } })];
              }
              return [createBookDelegationTool({ ownerId: delegationOwnerId, sessionId: nonNullSessionId, requestId: delegationRequestId,
                bookId: agentBookId ?? undefined, context: [instruction, mergedContextBlocks].filter(Boolean).join("\n\n"), selected,
                parentProvider: model.provider, parentNode: `agent.${sessionKind}`,
                service: delegationService, memoryIndex: tianwangRetrieval.memory,
                capabilities: tools.filter(tool => ["web_search", "fetch_url"].includes(tool.name))
                  .map(tool => ({ tool, available: true, effect: "read" as const })),
                assertActive: async () => {
                  const owner = await readUser(delegationOwnerId);
                  if (!owner || owner.status !== "active" || !await canReadAgentSession(nonNullSessionId, delegationOwnerId)) throw new Error("SUBTASK_PARENT_UNAVAILABLE");
                  if (agentBookId && !await canWriteBook(agentBookId, delegationOwnerId)) throw new Error("SUBTASK_BOOK_FORBIDDEN");
                },
              })];
            },
            onToolResultPersisted: event => acknowledgeBookDelegation({ ...event, ownerId: delegationOwnerId, sessionId: nonNullSessionId, service: delegationService }),
          } : {}),
          model,
          apiKey: agentApiKey,
          pipeline,
          ...(backgroundTask
            ? {
                backgroundTaskContext: buildRunningTaskContextBlock(backgroundTask, surfaceLanguage),
                suppressProductionTools: true,
              }
            : {}),
          extraTools: skillReadTools,
          // 斜杠能力引用 + 用户智能体(@用户名 chip):注入本轮系统提示词
          // (能力=事实参考;智能体=以化身身份先给剧情引导再执行指令)。
          ...((mergedContextBlocks || canDelegate) ? { capabilityContext: [mergedContextBlocks, canDelegate ? DELEGATION_INSTRUCTION : undefined].filter(Boolean).join("\n\n") } : {}),
          // 母本查询工具（query_novel_index 等）：全进程共用的那一个，按书记录上的索引目录到原处取数。
          novelSkillService: novelSkillService(),
          // 七步编排工具化:创作类会话注入 novel_pipeline_* 工具(Agent 自主调度任务流——
          // start 启动七步/status 查状态/advance 推进/confirm-reject 确认门)。
          ...(sessionKind === "chat" || sessionKind === "book" || sessionKind === "book-create"
            ? {
                extraTools: [
                ...skillReadTools,
                ...buildBookDomainTools({ ownerId: currentIdentity().userId!, agentBookId, sourceGraphIds,
                  activeBookConfigGenre, attachments, promptRefs, selectedSkillVersions, conversationStrategy, capabilityRefs,
                  access: {
                    graph: async id => !await graphAccessGate(c, id, true),
                    asset: async (kind, id) => !await assetAccessGate(c, kind, id, true),
                    agent: async id => !await agentAccessGate(c, id),
                    simulate: () => featureAllowedForRequest(c, "novel.simulate"),
                  },
                }),
                ],
              }
            : {}),
          projectRoot: root,
          bookId: agentBookId,
          sessionKind,
          // 审计：后台/委派路径不在请求上下文里，账本归属由这里显式带入。
          ownerUserId: delegationOwnerId ?? undefined,
          userName: userAgentCard?.name || currentIdentity().user?.displayName || currentIdentity().user?.username || undefined,
          playMode,
          actionSource,
          requestedIntent,
          actionPayload,
          requestedSkills,
          selectedSkillAssetIds,
          selectedSkillVersions,
          selectedTemplateSkills,
          selectedNovelSources: motherSources,
          selectedResourceTemplateIds,
          disabledSkills,
          attachments,
          sessionId: bookSession.sessionId,
          language: surfaceLanguage,
          onContextCompression: (event) => {
            broadcast("context:compression", {
              sessionId: streamSessionId,
              ...event,
            });
          },
          onEvent: (compatibilityEvent = (event) => {
            if (event.type === "message_update") {
              const ame = event.assistantMessageEvent;
              if (ame.type === "text_delta") {
                broadcast("draft:delta", { sessionId: streamSessionId, text: ame.delta });
              } else if (ame.type === "toolcall_delta" && sessionKind === "book-create") {
                const part = ame.partial.content[ame.contentIndex];
                if (part?.type === "toolCall" && part.name === "propose_action") {
                  broadcast("intent:delta", {sessionId:streamSessionId,text:ame.delta,structured:true});
                }
              } else if (ame.type === "thinking_delta") {
                broadcast("thinking:delta", { sessionId: streamSessionId, text: (ame as any).delta });
              } else if (ame.type === "thinking_start") {
                broadcast("thinking:start", { sessionId: streamSessionId });
              } else if (ame.type === "thinking_end") {
                broadcast("thinking:end", { sessionId: streamSessionId });
              }
            }
            if (event.type === "tool_execution_start") {
              const args = event.args as Record<string, unknown> | undefined;
              const agent = event.toolName === "sub_agent" ? (args?.agent as string | undefined) : undefined;
              const stages = agent ? (pipelineStages(agent, language) ?? []) : [];

              collectedToolExecs.push({
                id: event.toolCallId,
                tool: event.toolName,
                agent,
                label: resolveToolLabel(event.toolName, agent, language),
                status: "running",
                args,
                stages: stages.length > 0
                  ? stages.map(l => ({ label: l, status: "pending" as const }))
                  : undefined,
                startedAt: Date.now(),
              });

              if (!agentBookId && event.toolName === "sub_agent" && agent === "architect") {
                const bookId = resolveArchitectBookIdFromArgs(args);
                if (bookId) {
                  const title = typeof args?.title === "string" && args.title.trim()
                    ? args.title.trim()
                    : bookId;
                  bookCreateStatus.set(bookId, { status: "creating" });
                  broadcast("book:creating", { bookId, title, sessionId: streamSessionId });
                }
              }

              broadcast("tool:start", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: event.toolName,
                label: resolveToolLabel(event.toolName, agent, language),
                args,
                stages,
              });
            }
            if (event.type === "tool_execution_end") {
              const exec = collectedToolExecs.find(t => t.id === event.toolCallId);
              if (exec) {
                exec.status = event.isError ? "error" : "completed";
                exec.completedAt = Date.now();
                exec.stages = exec.stages?.map(s => ({ ...s, status: "completed" as const }));
                if (event.isError) exec.error = extractToolError(event.result);
                else exec.result = summarizeResult(event.result);
                exec.details = (event.result as { details?: unknown } | undefined)?.details;
                if (
                  event.isError &&
                  !agentBookId &&
                  exec.tool === "sub_agent" &&
                  exec.agent === "architect"
                ) {
                  const bookId = resolveArchitectBookIdFromArgs(exec.args);
                  if (bookId) {
                    const error = exec.error ?? "Book creation failed";
                    bookCreateStatus.set(bookId, { status: "error", error });
                    broadcast("book:error", { bookId, sessionId: streamSessionId, error });
                  }
                }
              }
              broadcast("tool:end", {
                sessionId: streamSessionId,
                id: event.toolCallId,
                tool: event.toolName,
                result: event.result,
                details: exec?.details,
                isError: event.isError,
              });
            }
          }),
        },
          agentInstruction,
        );
      }

      // Pi can correct a rejected tool call in the same turn. Prefer the last
      // valid intent card over earlier tool errors or the model's running commentary.
      const completedBookProposal = sessionKind === "book-create" && !requestedIntent && !result.errorMessage
        ? latestBookIntentReceipt(collectedToolExecs)
        : undefined;
      if (result.responseText && !completedBookProposal && !(canonicalRunId && result.errorMessage)) {
        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
            ...(canonicalRunId ? { details: { generalRunId: canonicalRunId } } : {}),
          }, 502);
        }
      }

      let broadcastedCreatedBookId: string | null = null;
      const finalizeCreatedBook = async (): Promise<string | null> => {
        if (agentBookId) return null;
        const createdBookId = resolveCreatedBookIdFromToolExecs(collectedToolExecs);
        if (!createdBookId) return null;
        if (broadcastedCreatedBookId === createdBookId) return createdBookId;
        if (!await completeBookExists(join(root, "books", createdBookId))) {
          const error = "Book creation artifact is incomplete on disk.";
          bookCreateStatus.set(createdBookId, { status: "error", error });
          broadcast("book:error", { bookId: createdBookId, sessionId: bookSession.sessionId, error });
          return null;
        }

        try {
          const migratedSession = await migrateBookSession(root, bookSession.sessionId, createdBookId);
          if (migratedSession) {
            bookSession = migratedSession;
          }
        } catch (e) {
          if (!(e instanceof SessionAlreadyMigratedError)) {
            throw e;
          }
        }
        // 天魔脑洞来源透传：与编排档位同款，fast 直出也要能溯源。
        if (reqBrainstormCardId) {
          await associateBookWithBrainstormCard({
            bookId: createdBookId,
            cardId: reqBrainstormCardId,
            userId: (await identityOf(c)).userId,
          }).catch((error: unknown) => {
            console.warn("[brainstorm] 来源关联失败（不影响建书）:", error instanceof Error ? error.message : String(error));
          });
        }

        // 长篇统一架构:fast(普通长篇,免费直出)建书成功后同样落书流程状态
        // (completed),与编排档位一致——作品库/前端统一从 /books/:id 读。
        // 编排档位(orchestrate/simulate)不走这里(confirm 分支内建启动)。
        await persistCreationLoop(createdBookId, {
          loopId: creationLoopId(createdBookId),
          status: "completed",
          strategy: "fast",
          instruction: instruction,
          error: undefined,
        });

        const book = await loadStudioBookListSummary(state, createdBookId).catch(() => undefined);
        bookCreateStatus.delete(createdBookId);
        broadcast("book:created", {
          bookId: createdBookId,
          sessionId: bookSession.sessionId,
          ...(book ? { book } : {}),
        });
        broadcastedCreatedBookId = createdBookId;
        return createdBookId;
      };

      if (canonicalRunId && result.errorMessage) {
        await finalizeCreatedBook();
        const failure = formatAgentFailure(result.errorMessage, language);
        return c.json({ error: { code: failure.code, message: failure.message }, response: failure.message,
          details: { generalRunId: canonicalRunId } }, failure.status);
      }

      if (!result.responseText || completedBookProposal) {
        if (completedBookProposal || hasSuccessfulToolExec(collectedToolExecs, "propose_action")) {
          // 长篇统一架构:create_book 建书意图生成时即启动书工作流到 intent 步
          // (意图确认界面)。状态唯一在书(/books/:id creationLoop),会话只展示。
          const proposal = completedBookProposal ?? collectedToolExecs.find(
            (exec) => exec.tool === "propose_action" && exec.status === "completed",
          );
          const rawProposalDetails = proposal?.details as { actionPayload?: { createBook?: Record<string, unknown> }; createBook?: Record<string, unknown> } | undefined;
          const proposalDetails = { ...rawProposalDetails, createBook: rawProposalDetails?.actionPayload?.createBook ?? rawProposalDetails?.createBook } as {
            action?: string;
            instruction?: string;
            createBook?: { title?: string; genre?: string; platform?: string; targetChapters?: number; chapterWordCount?: number; language?: string; synopsis?: string; templateIds?: string[] };
          } | undefined;
          const intentTitle = proposalDetails?.action === "create_book"
            ? proposalDetails?.createBook?.title?.trim()
            : undefined;
          let creationLoopInfo: { loopId: string; bookId: string } | null = null;
          if (intentTitle) {
            // Same title and mother can be used by unrelated users or new sessions.
            // Reuse the general creation identity so retries keep their own book.
            const intentBookId = agentBookId
              ?? `general-novel-${creationIdentity(currentIdentity().userId!, bookSession.sessionId, "book-create")}`;
            const createdPending = await createPendingBookWorkflow({
              bookId: intentBookId,
              title: intentTitle,
              genre: proposalDetails?.createBook?.genre,
              platform: proposalDetails?.createBook?.platform,
              targetChapters: proposalDetails?.createBook?.targetChapters,
              chapterWordCount: proposalDetails?.createBook?.chapterWordCount,
              language: proposalDetails?.createBook?.language,
              instruction: proposalDetails?.instruction ?? instruction,
              strategy: conversationStrategy,
              promptRefs,
              templateIds: withSelectedTemplateResources(proposalDetails?.createBook?.templateIds ?? [], selectedResourceTemplateIds),
            });
            if (createdPending) {
              creationLoopInfo = { loopId: createdPending.loopId, bookId: createdPending.bookId };
            }
            // 把 bookId 注入意图 exec 的 details:前端卡片锁定态从
            // /books/:id 的 creationLoop.status 读取(统一状态来源)。
            if (proposal) {
              proposal.details = {
                ...(proposal.details as Record<string, unknown> | undefined),
                bookId: intentBookId,
              };
            }
          }
          await refreshBookSessionFromTranscript();
          broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind });
          return c.json({
            response: "",
            session: {
              sessionId: bookSession.sessionId,
              sessionKind,
              ...(bookSession.bookId ? { activeBookId: bookSession.bookId } : {}),
            },
            ...(creationLoopInfo ? { creationLoop: creationLoopInfo } : {}),
            details: { toolExecutions: collectedToolExecs, ...(canonicalRunId ? { generalRunId: canonicalRunId } : {}) },
          });
        }

        if (result.errorMessage) {
          if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
            await finalizeCreatedBook();
          }
          const failure = formatAgentFailure(result.errorMessage, language);
          return c.json({
            error: { code: failure.code, message: failure.message },
            response: failure.message,
          }, failure.status);
        }

        const actionExecutionError = validateAgentActionExecution({
          instruction,
          agentBookId,
          requestedIntent,
          collectedToolExecs,
          language,
        });
        if (actionExecutionError) {
          return c.json({
            error: { code: "AGENT_ACTION_NOT_EXECUTED", message: actionExecutionError },
            response: actionExecutionError,
            ...(canonicalRunId ? { details: { generalRunId: canonicalRunId } } : {}),
          }, 502);
        }

        await refreshBookSessionFromTranscript();
        const createdBookId = await finalizeCreatedBook();
        if (requestedIntent || createdBookId || hasSuccessfulToolResult(collectedToolExecs)) {
          const responseSessionKind = bookSession.sessionKind ?? sessionKind;
          broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind: responseSessionKind });
          // 模型收尾没说话（工具已成功）：把工具记录带回去，前端据此把卡片置为完成；
          // 再按工具结果写一句汇报，作者才知道改了什么（2026-09-24 第 1 章修订卡在「执行中」）。
          return c.json({
            response: summarizeToolExecsForUser(collectedToolExecs, language),
            session: {
              sessionId: bookSession.sessionId,
              sessionKind: responseSessionKind,
              ...(createdBookId ?? bookSession.bookId ? { activeBookId: createdBookId ?? bookSession.bookId } : {}),
            },
            details: { toolExecutions: collectedToolExecs, ...(canonicalRunId ? { generalRunId: canonicalRunId } : {}) },
          });
        }

        const emptyMessage = pick(
          language,
          sessionKind === "book-create"
            ? "未能生成建书意图卡，请重试；若持续失败，请检查模型是否支持工具调用。"
            : "模型未返回文本内容。请检查协议类型（chat/responses）、流式开关或上游服务兼容性。",
          sessionKind === "book-create"
            ? "Failed to generate the book intent card; retry. If it keeps failing, check whether the model supports tool calls."
            : "The model returned no text content. Check the protocol type (chat/responses), the streaming switch, or upstream service compatibility.",
        );
        if (resolveCreatedBookIdFromToolExecs(collectedToolExecs)) {
          await finalizeCreatedBook();
        }
        return c.json({
          error: { code: "AGENT_EMPTY_RESPONSE", message: emptyMessage },
          response: emptyMessage,
          ...(canonicalRunId ? { details: { generalRunId: canonicalRunId } } : {}),
        }, 502);
      }
      await refreshBookSessionFromTranscript();
      await finalizeCreatedBook();

      const responseSessionKind = bookSession.sessionKind ?? sessionKind;
      broadcast("agent:complete", { instruction, activeBookId, sessionId: bookSession.sessionId, sessionKind: responseSessionKind });

      return c.json({
        response: result.responseText,
        details: { toolExecutions: collectedToolExecs, ...(canonicalRunId ? { generalRunId: canonicalRunId } : {}) },
        session: {
          sessionId: bookSession.sessionId,
          sessionKind: responseSessionKind,
          ...(bookSession.bookId ? { activeBookId: bookSession.bookId } : {}),
        },
      });
    } catch (e) {
      if (e instanceof ApiError || e instanceof GeneralAgentError) {
        throw e;
      }
      if (e instanceof SessionAlreadyMigratedError) {
        const migratedMessage = e instanceof Error ? e.message : String(e);
        throw new ApiError(409, "SESSION_ALREADY_MIGRATED", migratedMessage);
      }
      const msg = e instanceof Error ? e.message : String(e);
      broadcast("agent:error", { instruction, activeBookId, sessionId, sessionKind: reqSessionKind, error: msg });

      // Agent busy — return 429 with user-friendly message
      if (/already processing|prompt.*queue/i.test(msg)) {
        return c.json({
          error: {
            code: "AGENT_BUSY",
            message: pick(language, "正在处理中，请等待当前操作完成", "Still processing. Wait for the current operation to finish"),
          },
          response: pick(
            language,
            "正在处理中，请等待当前操作完成后再发送。",
            "Still processing. Wait for the current operation to finish before sending again.",
          ),
        }, 429);
      }

      const failure = formatAgentFailure(msg, language);
      return c.json(
        { error: { code: failure.code, message: failure.message } },
        failure.status,
      );
    }
    });
  });

  // --- Language setup ---

  app.post("/api/v1/project/language", async (c) => {
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "平台配置仅管理员可改。" }, 403);
    }
    const { language } = await c.req.json<{ language: "zh" | "en" }>();
    const configPath = join(root, "skoob.json");
    try {
      const raw = await readFile(configPath, "utf-8");
      const existing = JSON.parse(raw);
      existing.language = language;
      const { writeFile: writeFileFs } = await import("node:fs/promises");
      await writeFileFs(configPath, JSON.stringify(existing, null, 2), "utf-8");
      return c.json({ ok: true, language });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });



  // --- Export ---

  app.get("/api/v1/books/:id/export", async (c) => {
    const id = c.req.param("id");
    const format = (c.req.query("format") ?? "txt") as string;
    const approvedOnly = c.req.query("approvedOnly") === "true";

    try {
      const artifact = await buildExportArtifact(state, id, {
        format: format as "txt" | "md" | "epub",
        approvedOnly,
      });
      const responseBody = typeof artifact.payload === "string"
        ? artifact.payload
        : new Uint8Array(artifact.payload);
      return new Response(responseBody, {
        headers: {
          "Content-Type": artifact.contentType,
          "Content-Disposition": attachmentDisposition(safeFileName(artifact.fileName)),
        },
      });
    } catch (error) {
      if (error instanceof EmptyNovelExportError) return c.json({ error: error.message, missingChapters: error.missingChapters }, 409);
      return c.json({ error: "Export failed" }, 500);
    }
  });

  // --- Export to file (save to project dir) ---

  app.post("/api/v1/books/:id/export-save", async (c) => {
    const id = c.req.param("id");
    const { format, approvedOnly } = await c.req.json<{ format?: string; approvedOnly?: boolean }>().catch(() => ({ format: "txt", approvedOnly: false }));
    const fmt = format ?? "txt";

    try {
      const pipeline = new PipelineRunner(await buildPipelineConfig());
      const tools = createInteractionToolsFromDeps(pipeline, state);
      const bookDir = state.bookDir(id);
      const outputPath = join(bookDir, `${id}.${fmt === "epub" ? "epub" : fmt}`);
      const result = await processProjectInteractionRequest({
        projectRoot: root,
        request: {
          intent: "export_book",
          bookId: id,
          format: fmt as "txt" | "md" | "epub",
          approvedOnly,
          outputPath,
        },
        tools,
        activeBookId: id,
      });
      // 回给前端的是对象键，不是服务器本机绝对路径——路径是部署细节，
      // 泄漏出去除了帮攻击者画地图没有别的用处。
      void outputPath;
      void result;
      return c.json({
        ok: true,
        path: `books/${id}/${id}.${fmt === "epub" ? "epub" : fmt}`,
        format: fmt,
        missingChapters: result.details?.missingChapters ?? [],
        chapters: (result.details?.chaptersExported as number | undefined) ?? 0,
      });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Genre detail + copy ---

  async function readGenreWriting(genreId: string, userId: string | null) {
    const [asset] = await queryStrict<{ id: string; graph_id: string | null }>("SELECT id::text,graph_id FROM asset WHERE type='genre' AND slug=$1", [genreId]);
    if (asset) {
      const tasks = await listTemplateBounties();
      if (tasks.some(task => task.asset_id === asset.id && !task.winner_resource_id)) throw new ApiError(409, "GENRE_NOT_READY", "虚位以待，定稿公开后才可用于创作。");
      if (asset.graph_id?.startsWith("template-resource:")) {
        const resource = await readTemplateResource(asset.id, userId);
        if (!resource) throw new ApiError(404, "RESOURCE_NOT_FOUND", "流派正文尚未发布或不可访问。");
        return { profile: resource.bundle.profile ?? null, body: resource.bundle.content };
      }
    }
    const { readGenreProfile } = await import("@skoob/core");
    return readGenreProfile(root, genreId);
  }

  app.get("/api/v1/genres/:id", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) throw new ApiError(400, "INVALID_GENRE_ID", "流派名称不合法。");
    const access = await assetAccessGate(c, "genre", genreId);
    if (access) return access;
    try {
      const { profile, body } = await readGenreWriting(genreId, (await identityOf(c)).userId);
      return c.json({ profile, body });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return c.json({ error: String(e) }, 404);
    }
  });

  /**
   * 流派专家团集群 —— 一个流派的完整面板：
   *   写法（profile + body，文件是真相源）
   *   名下书目（HAS_GENRE 边；每本带智能体数——点进去就是那本书的专家团）
   *   跨书精选智能体（按剧情权重排序，图谱资产的真实沉淀）
   *
   * 三层关系「流派 → 书的专家团 → 单个智能体」就靠这条端点供前端逐级钻取。
   */
  app.get("/api/v1/genres/:id/cluster", async (c) => {
    const genreId = c.req.param("id");
    const access = await assetAccessGate(c, "genre", genreId);
    if (access) return access;
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }
    let profile: unknown = null;
    let body = "";
    try {
      if (c.req.query("summary") !== "1") {
        const read = await readGenreWriting(genreId, (await identityOf(c)).userId);
        profile = read.profile;
        body = read.body ?? "";
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return c.json({ error: String(e) }, 404);
    }
    // 图谱挂了不装死：集群数据标空并如实告知，写法部分照常可读。
    let books: ReadonlyArray<{ id: string; title: string; agentCount: number }> = [];
    let agents: ReadonlyArray<unknown> = [];
    let graphAvailable = true;
    try {
      const engine = await getTianyanEngine();
      const cluster = await engine.graphBuilder.loadGenreCluster(genreId, c.req.query("summary") === "1");
      if (cluster) {
        const visibleBooks = await Promise.all(cluster.books.map(async (book) =>
          await graphAccessGate(c, book.id) ? null : book));
        books = visibleBooks.filter((book): book is NonNullable<typeof book> => book !== null);
        const allowedGraphs = new Set(books.map((book) => book.id));
        agents = cluster.agents.filter(agent => allowedGraphs.has(agent.graphId)).map(agent => c.req.query("summary") === "1"
          ? { uid: agent.uid, name: agent.name, graphId: agent.graphId, tier: agent.tier, agentType: agent.agentType,
              plotWeight: agent.plotWeight, flowTags: agent.flowTags, persona: agent.persona, bio: agent.bio }
          : agent);
        /* Graph 节点上不一定有书名（老书没有，拆书侧也未写 title 属性）——
           展示层的名字从 book_catalog 对一次，对不上才退回 slug。 */
        const missing = books.filter((b) => b.title === b.id).map((b) => b.id);
        if (missing.length > 0) {
          const rows = await query<{ slug: string; title: string }>(
            `SELECT slug, title FROM book_catalog WHERE slug = ANY($1)`, [missing],
          ).catch(() => [] as Array<{ slug: string; title: string }>);
          const titles = new Map(rows.map((r) => [r.slug, r.title]));
          books = books.map((b) => ({ ...b, title: titles.get(b.id) ?? b.title }));
        }
      } else {
        graphAvailable = false;
      }
    } catch {
      graphAvailable = false;
    }
    return c.json({ id: genreId, profile, body, books, agents, graphAvailable });
  });

  app.post("/api/v1/genres/:id/copy", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }
    try {
      const { getBuiltinGenresDir } = await import("@skoob/core");
      const { mkdir: mkdirFs, copyFile } = await import("node:fs/promises");
      const builtinDir = getBuiltinGenresDir();
      const projectGenresDir = join(root, "genres");
      await mkdirFs(projectGenresDir, { recursive: true });
      await copyFile(join(builtinDir, `${genreId}.md`), join(projectGenresDir, `${genreId}.md`));
      const { readGenreProfile } = await import("@skoob/core");
      try {
        const copied = await readGenreProfile(root, genreId);
        void mirrorGenreToGraph(genreId, copied.profile.name ?? genreId, copied.body ?? "", join(projectGenresDir, `${genreId}.md`));
      } catch {
        // 复制成功但读回失败:图谱由下次启动导入补齐。
      }
      return c.json({ ok: true, path: `genres/${genreId}.md` });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Model overrides ---

  /*
   * 模型路由（哪一步用哪个模型）。**读库优先、skoob.json 回落；写只进库。**
   *
   * 从前这两条直接读写 skoob.json：全局一份，A 配的生图模型 B 也在用。
   * 文件那份从此只读，作为平台默认——新用户还没配时该看到的东西。
   */
  /**
   * 可以单独指定模型的用途清单。
   *
   * 原来这份清单在**前端**写死（types/creation-loop.ts 的 OVERRIDABLE_AGENTS）。
   * 问题不只是改起来要发版：每个 id 必须与后端 `agentCtxFor("<id>")` 的调用
   * 逐字一致，写错不报错、只是那条路由永远不生效——而前端无从校验。
   *
   * 现在从库里给。库里空着就回落前端内置的那份（全新部署没跑种子脚本时）。
   */
  app.get("/api/v1/project/route-purposes", async (c) => {
    const purposes = await listRoutePurposes().catch(() => []);
    return c.json({ purposes, source: purposes.length > 0 ? "db" : "builtin" });
  });

  /**
   * 模型提供商目录。
   *
   * 同样是「库里有就用库里的」：上游加一家服务商、改一个 baseUrl、某个模型的
   * 上下文窗口变了，改库即可，不用发版。空表回落代码里的内置常量。
   */
  app.get("/api/v1/project/llm-providers", async (c) => {
    const providers = await listLlmProviders().catch(() => []);
    return c.json({ providers, source: providers.length > 0 ? "db" : "builtin" });
  });

  app.get("/api/v1/project/model-overrides", async (c) => {
    const { userId } = await identityOf(c);
    const mine = userId ? await readUserModelConfig(userId) : null;
    if (mine && Object.keys(mine.overrides).length > 0) {
      return c.json({ overrides: mine.overrides, source: "user" });
    }
    const raw = await loadRawConfig(root);
    return c.json({ overrides: raw.modelOverrides ?? {}, source: "project" });
  });

  app.put("/api/v1/project/model-overrides", async (c) => {
    const { overrides } = await c.req.json<{ overrides: Record<string, unknown> }>();
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);
    const saved = await saveModels(c, userId, {
      overrides: overrides as Record<string, string>,
    });
    if (!saved.ok) return saved.response;
    // 模型配置变了立刻失效，下一次创作/拆书就用新的，不等 TTL。
    getRuntimeContext(root).invalidate("models");
    return c.json({ ok: true, overrides: saved.result.config.overrides });
  });

  // --- Global default model ---

  /** 已登录用户的默认配置只读数据库；未配置或已删除时返回空值。 */
  app.get("/api/v1/project/default-model", async (c) => {
    const { userId } = await identityOf(c);
    const mine = userId ? await readUserModelConfig(userId) : null;
    if (mine) {
      return c.json({ service: mine.serviceKey, defaultModel: mine.defaultModel, source: "user" });
    }
    const raw = await loadRawConfig(root);
    const llm = raw.llm && typeof raw.llm === "object" && !Array.isArray(raw.llm)
      ? raw.llm as Record<string, unknown>
      : {};
    return c.json({
      service: typeof llm.service === "string" ? llm.service : null,
      defaultModel: typeof llm.defaultModel === "string" && llm.defaultModel.trim()
        ? llm.defaultModel
        : typeof llm.model === "string" && llm.model.trim()
          ? llm.model
          : null,
      source: "project",
    });
  });

  app.put("/api/v1/project/default-model", async (c) => {
    const body = await c.req.json<{ defaultModel?: string; service?: string }>();
    const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel.trim() : "";
    if (!defaultModel) return c.json({ error: "defaultModel is required" }, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: "LOGIN_REQUIRED", message: "请先登录。" }, 401);

    const service = typeof body.service === "string" ? body.service.trim() : "";
    const outcome = await saveModels(c, userId, {
      defaultModel,
      ...(service ? { serviceKey: service } : {}),
    });
    if (!outcome.ok) return outcome.response;
    const saved = outcome.result.config;
    // 模型配置变了立刻失效，下一次创作/拆书就用新模型，不等 TTL。
    getRuntimeContext(root).invalidate("models");
    return c.json({ ok: true, service: saved.serviceKey, defaultModel: saved.defaultModel });
  });

  // --- Research search provider ---

  app.get("/api/v1/project/research-search", async (c) => {
    const raw = await loadRawConfig(root);
    return c.json({ researchSearch: ResearchSearchConfigSchema.parse(raw.researchSearch ?? {}) });
  });

  app.put("/api/v1/project/research-search", async (c) => {
    const body = await c.req.json<{ researchSearch?: unknown }>();
    const researchSearch = ResearchSearchConfigSchema.parse(body.researchSearch ?? {});
    const raw = await loadRawConfig(root);
    raw.researchSearch = researchSearch;
    await saveRawConfig(root, raw);
    return c.json({ ok: true, researchSearch });
  });

  // --- Chapter review mode (C4a: auto pipeline vs manual checkpoint) ---

  app.get("/api/v1/project/chapter-review-mode", async (c) => {
    const raw = await loadRawConfig(root);
    return c.json({ mode: readProjectChapterReviewMode(raw) });
  });

  app.put("/api/v1/project/chapter-review-mode", async (c) => {
    const { mode } = await c.req.json<{ mode?: string }>();
    const next = normalizeChapterReviewMode(mode);
    const raw = await loadRawConfig(root);
    raw.writing = { ...(raw.writing ?? {}), reviewMode: next };
    await saveRawConfig(root, raw);
    return c.json({ ok: true, mode: next });
  });

  app.get("/api/v1/books/:id/chapter-review-mode", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    try {
      const [projectConfig, rawBook] = await Promise.all([
        loadRawConfig(root),
        loadRawBookConfig(state, bookId),
      ]);
      // 落库键 = bookId：读出来缺 id（新配置）时补上，saveBookConfig 才能按 id 键存。
      (rawBook as Record<string, unknown>).id = bookId;
      const projectMode = readProjectChapterReviewMode(projectConfig);
      const bookMode = readBookChapterReviewMode(rawBook);
      return c.json({
        mode: bookMode ?? projectMode,
        bookMode: bookMode ?? null,
        projectMode,
      });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  app.put("/api/v1/books/:id/chapter-review-mode", async (c) => {
    const bookId = c.req.param("id");
    if (!isSafeBookId(bookId)) return c.json({ error: "Invalid book id" }, 400);
    const { mode } = await c.req.json<{ mode?: string }>();
    try {
      const [projectConfig, rawBook] = await Promise.all([
        loadRawConfig(root),
        loadRawBookConfig(state, bookId),
      ]);
      // 落库键 = bookId：读出来缺 id（新配置）时补上，saveBookConfig 才能按 id 键存。
      (rawBook as Record<string, unknown>).id = bookId;
      const projectMode = readProjectChapterReviewMode(projectConfig);
      if (mode === "inherit") {
        const writing = rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing)
          ? { ...(rawBook.writing as Record<string, unknown>) }
          : {};
        delete writing.reviewMode;
        rawBook.writing = Object.keys(writing).length > 0 ? writing : undefined;
      } else {
        rawBook.writing = {
          ...(rawBook.writing && typeof rawBook.writing === "object" && !Array.isArray(rawBook.writing) ? rawBook.writing as Record<string, unknown> : {}),
          reviewMode: normalizeChapterReviewMode(mode),
        };
      }
      // 落 PG 真相 + 物化本地副本（原先只写本机盘，另一台实例看不到）。
      await state.saveBookConfig(bookId, rawBook as never);
      const bookMode = readBookChapterReviewMode(rawBook);
      return c.json({
        ok: true,
        mode: bookMode ?? projectMode,
        bookMode: bookMode ?? null,
        projectMode,
      });
    } catch {
      return c.json({ error: `Book "${bookId}" not found` }, 404);
    }
  });

  // --- Notify channels ---

  app.get("/api/v1/project/notify", async (c) => {
    const raw = JSON.parse(await readFile(join(root, "skoob.json"), "utf-8"));
    return c.json({ channels: raw.notify ?? [] });
  });

  app.put("/api/v1/project/notify", async (c) => {
    if (!(await isAdminRequest(c))) {
      return c.json({ error: "ADMIN_REQUIRED", message: "平台配置仅管理员可改。" }, 403);
    }
    const { channels } = await c.req.json<{ channels: unknown[] }>();
    const configPath = join(root, "skoob.json");
    const raw = JSON.parse(await readFile(configPath, "utf-8"));
    raw.notify = channels;
    const { writeFile: writeFileFs } = await import("node:fs/promises");
    await writeFileFs(configPath, JSON.stringify(raw, null, 2), "utf-8");
    return c.json({ ok: true });
  });

  // --- AIGC Detection ---

  app.post("/api/v1/books/:id/detect/:chapter", async (c) => {
    const id = c.req.param("id");
    const chapterNum = parseInt(c.req.param("chapter"), 10);
    const bookDir = state.bookDir(id);

    try {
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const paddedNum = String(chapterNum).padStart(4, "0");
      const match = files.find((f) => f.startsWith(paddedNum) && f.endsWith(".md"));
      if (!match) return c.json({ error: "Chapter not found" }, 404);

      const content = await readFile(join(chaptersDir, match), "utf-8");
      const { analyzeAITells } = await import("@skoob/core");
      const result = analyzeAITells(content);
      return c.json({ chapterNumber: chapterNum, ...result });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Truth file edit ---

  app.put("/api/v1/books/:id/truth/:file{.+}", async (c) => {
    const id = c.req.param("id");
    const file = c.req.param("file");
    const bookDir = state.bookDir(id);
    const resolved = resolveTruthFilePath(bookDir, file);
    if (!resolved) {
      return c.json({ error: "Invalid truth file" }, 400);
    }
    if (RUNTIME_DIAGNOSTIC_FILE_RE.test(file)) {
      return c.json({ error: "Runtime diagnostic files are read-only" }, 400);
    }
    const { content } = await c.req.json<{ content: string }>();
    // 走门面写：写进 PG + 对象存储才是真相；原来 raw fs 直写本机物化副本，
    // 物化重建即丢，而 GET 那头读的也还是这个副本——等于一条越改越错的链。
    const { bookFs } = await import("@skoob/core");
    await bookFs.writeFile(resolved, content);
    return c.json({ ok: true });
  });

  // =============================================
  // NEW ENDPOINTS — CLI parity
  // =============================================

  // --- Book Delete ---

  /**
   * 删书本体（解绑会话、删书文件与登记、删书自己的图谱）。
   * 多写作者的书要全员确认后才由系统以提议人身份调用（book-consensus）。
   */
  const deleteBookNow = async (id: string): Promise<void> => {
    await deleteCreatedWork(id, currentIdentity().userId, async (graphId, preserveSource) => {
      await (await relationGraphPort()).executeWrite(CREATED_WORK_GRAPH_DELETE, { bookId: graphId, preserveSource });
      await rmWorkingTree(state.bookDir(id), { recursive: true, force: true });
    });
    broadcast("book:deleted", { bookId: id });
  };
  bookConsensus.register("delete_book", async (request) => { await deleteBookNow(request.bookId); return ""; });

  app.delete("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    try {
      // 共创的书：删书要全体写作者同意（成卡返回 202）；一个人的书直接删。
      const result = await bookConsensus.requestOrRun({ bookId: id, action: "delete_book", requestedBy: (await identityOf(c)).userId ?? "" });
      if ("consensus" in result) return c.json({ ok: false, pending: true, consensus: result.consensus, message: "共创的书删除要全体写作者同意，已在编剧室发起确认。" }, 202);
      return c.json({ ok: true, bookId: id });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      return c.json({ error: "作品删除尚未完成，请稍后重试。" }, 500);
    }
  });

  // --- Book Update ---

  app.put("/api/v1/books/:id", async (c) => {
    const id = c.req.param("id");
    const updates = await c.req.json<{
      chapterWordCount?: number;
      targetChapters?: number;
      status?: string;
      language?: string;
    }>();
    try {
      // status 是六态终态枚举（completed=已完结，二创搂取按它认），脏值直接拒。
      let nextStatus: BookStatus | undefined;
      if (updates.status !== undefined) {
        const parsed = BookStatusSchema.safeParse(updates.status);
        if (!parsed.success) {
          return c.json({ error: "INVALID_STATUS", message: `书的状态只能是：孵化中、大纲中、连载中、已暂停、已完结、已太监。收到：${String(updates.status)}` }, 400);
        }
        nextStatus = parsed.data;
      }
      const book = await state.loadBookConfig(id);
      const updated = {
        ...book,
        ...studioBookLengthPatch(updates),
        ...(nextStatus !== undefined ? { status: nextStatus } : {}),
        ...(updates.language !== undefined ? { language: updates.language as "zh" | "en" } : {}),
        updatedAt: new Date().toISOString(),
      };
      await state.saveBookConfig(id, updated);
      return c.json({ ok: true, book: updated });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });



  // --- Detect All chapters ---

  app.post("/api/v1/books/:id/detect-all", async (c) => {
    const id = c.req.param("id");
    const bookDir = state.bookDir(id);

    try {
      const chaptersDir = join(bookDir, "chapters");
      const files = await readdir(chaptersDir);
      const mdFiles = files.filter((f) => f.endsWith(".md") && /^\d{4}/.test(f)).sort();
      const { analyzeAITells } = await import("@skoob/core");

      const results = await Promise.all(
        mdFiles.map(async (f) => {
          const num = parseInt(f.slice(0, 4), 10);
          const content = await readFile(join(chaptersDir, f), "utf-8");
          const result = analyzeAITells(content);
          return { chapterNumber: num, filename: f, ...result };
        }),
      );
      return c.json({ bookId: id, results });
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Detect Stats ---

  app.get("/api/v1/books/:id/detect/stats", async (c) => {
    const id = c.req.param("id");
    try {
      const { loadDetectionHistory, analyzeDetectionInsights } = await import("@skoob/core");
      const bookDir = state.bookDir(id);
      const history = await loadDetectionHistory(bookDir);
      const insights = analyzeDetectionInsights(history);
      return c.json(insights);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });

  // --- Genre Create ---

  app.post("/api/v1/genres/create", async (c) => {
    const body = await c.req.json<{
      id: string; name: string; language?: string;
      chapterTypes?: string[]; fatigueWords?: string[];
      numericalSystem?: boolean; powerScaling?: boolean; eraResearch?: boolean;
      pacingRule?: string; satisfactionTypes?: string[]; auditDimensions?: number[];
      body?: string;
    }>();

    if (!body.id || !body.name) {
      return c.json({ error: "id and name are required" }, 400);
    }
    // 归属校验：同名流派若已属于内置或他人，只能复制一份到自己名下再改。
    await assertCanWrite(c, "genre", body.id);
    if (/[/\\\0]/.test(body.id) || body.id.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${body.id}"`);
    }

    const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
    const genresDir = join(root, "genres");
    await mkdirManaged(genresDir, { recursive: true });

    const frontmatter = [
      "---",
      `name: ${yamlScalar(body.name)}`,
      `id: ${yamlScalar(body.id)}`,
      `language: ${yamlScalar(body.language ?? "zh")}`,
      `chapterTypes: ${JSON.stringify(body.chapterTypes ?? [])}`,
      `fatigueWords: ${JSON.stringify(body.fatigueWords ?? [])}`,
      `numericalSystem: ${body.numericalSystem ?? false}`,
      `powerScaling: ${body.powerScaling ?? false}`,
      `eraResearch: ${body.eraResearch ?? false}`,
      `pacingRule: ${yamlScalar(body.pacingRule ?? "")}`,
      `satisfactionTypes: ${JSON.stringify(body.satisfactionTypes ?? [])}`,
      `auditDimensions: ${JSON.stringify(body.auditDimensions ?? [])}`,
      "---",
      "",
      body.body ?? "",
    ].join("\n");

    await writeManaged(join(genresDir, `${body.id}.md`), frontmatter);

    /*
     * 同时登记进 asset 表。
     *
     * 流派列表（GET /api/v1/genres）已经改成**只读 asset**，而这里只写文件
     * ——用户新建的流派因此永远不会出现在列表里，看起来像没保存成功。
     * （测试也是这么发现的：建完再列，列表是空的。）
     *
     * 创建者记这个人：流派是他造的，别人看不到，直到他公开并过审。
     */
    const { userId: genreOwner } = await identityOf(c);
    const registered = await upsertCapability({
      type: "genre",
      id: body.id,
      title: body.name,
      summary: (body.body ?? "").slice(0, 200),
      creatorUserId: genreOwner,
      // 自己造的先是私有的——公开要过审，那是另一条路。
      visibility: genreOwner ? "private" : "public",
      files: [{ path: "GENRE.md", content: frontmatter }],
    });
    if (!registered) {
      console.warn(`[genre] ${body.id} 文件已写，但没登记进 asset —— 列表里会看不到它`);
    }

    void mirrorGenreToGraph(body.id, body.name, body.body ?? "", join(genresDir, `${body.id}.md`));
    return c.json({ ok: true, id: body.id });
  });

  // --- Genre Edit ---

  app.put("/api/v1/genres/:id", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }

    const body = await c.req.json<{ profile: Record<string, unknown>; body: string }>();
    // 归属：流派在 asset 表里有 creator——只有作者（或管理员）能改。
    {
      const identity = await identityOf(c);
      const creatorRows = await query<{ creator_user_id: string | null }>(
        `SELECT creator_user_id FROM asset WHERE type = 'genre' AND (id = $1 OR slug = $1) LIMIT 1`,
        [genreId],
      );
      const creator = creatorRows[0]?.creator_user_id ?? null;
      if (creator && creator !== identity.userId && identity.user?.role !== "admin") {
        throw new ApiError(403, "NOT_YOUR_GENRE", "这不是你创建的流派。");
      }
    }
    const { writeFile: writeManaged, mkdir: mkdirManaged } = await import("@skoob/core");
    const genresDir = join(root, "genres");
    await mkdirManaged(genresDir, { recursive: true });

    const p = body.profile;
    const frontmatter = [
      "---",
      `name: ${yamlScalar(p.name ?? genreId)}`,
      `id: ${yamlScalar(p.id ?? genreId)}`,
      `language: ${yamlScalar(p.language ?? "zh")}`,
      `chapterTypes: ${JSON.stringify(p.chapterTypes ?? [])}`,
      `fatigueWords: ${JSON.stringify(p.fatigueWords ?? [])}`,
      `numericalSystem: ${p.numericalSystem ?? false}`,
      `powerScaling: ${p.powerScaling ?? false}`,
      `eraResearch: ${p.eraResearch ?? false}`,
      `pacingRule: ${yamlScalar(p.pacingRule ?? "")}`,
      `satisfactionTypes: ${JSON.stringify(p.satisfactionTypes ?? [])}`,
      `auditDimensions: ${JSON.stringify(p.auditDimensions ?? [])}`,
      "---",
      "",
      body.body ?? "",
    ].join("\n");

    await writeManaged(join(genresDir, `${genreId}.md`), frontmatter);
    void mirrorGenreToGraph(genreId, String(p.name ?? genreId), body.body ?? "", join(genresDir, `${genreId}.md`));
    return c.json({ ok: true, id: genreId });
  });

  // --- Genre Delete (project-level only) ---

  app.delete("/api/v1/genres/:id", async (c) => {
    const genreId = c.req.param("id");
    if (/[/\\\0]/.test(genreId) || genreId.includes("..")) {
      throw new ApiError(400, "INVALID_GENRE_ID", `Invalid genre ID: "${genreId}"`);
    }

    // 归属同 PUT：只有作者（或管理员）能删。
    {
      const identity = await identityOf(c);
      const creatorRows = await query<{ creator_user_id: string | null }>(
        `SELECT creator_user_id FROM asset WHERE type = 'genre' AND (id = $1 OR slug = $1) LIMIT 1`,
        [genreId],
      );
      const creator = creatorRows[0]?.creator_user_id ?? null;
      if (creator && creator !== identity.userId && identity.user?.role !== "admin") {
        throw new ApiError(403, "NOT_YOUR_GENRE", "这不是你创建的流派。");
      }
    }

    const { rm: rmManaged } = await import("@skoob/core");
    const filePath = join(root, "genres", `${genreId}.md`);
    try {
      await rmManaged(filePath);
      void removeGenreFromGraph(genreId);
      return c.json({ ok: true, id: genreId });
    } catch (e) {
      return c.json({ error: `Genre "${genreId}" not found in project` }, 404);
    }
  });

  // --- Style Analyze ---

  app.post("/api/v1/style/analyze", async (c) => {
    const { text, sourceName } = await c.req.json<{ text: string; sourceName: string }>();
    if (!text?.trim()) return c.json({ error: "text is required" }, 400);

    try {
      const { analyzeStyle } = await import("@skoob/core");
      const profile = analyzeStyle(text, sourceName ?? "unknown");
      return c.json(profile);
    } catch (e) {
      return c.json({ error: String(e) }, 500);
    }
  });





  // --- Fanfic Show (read canon) ---









  // --- Doctor (environment health check) ---

  app.get("/api/v1/doctor", async (c) => {
    const { existsSync } = await import("node:fs");
    const { GLOBAL_ENV_PATH } = await import("@skoob/core");

    const checks = {
      skoobJson: existsSync(join(root, "skoob.json")),
      projectEnv: existsSync(join(root, ".env")),
      globalEnv: existsSync(GLOBAL_ENV_PATH),
      booksDir: existsSync(join(root, "books")),
      llmConnected: false,
      bookCount: 0,
    };

    try {
      const books = await state.listBooks();
      checks.bookCount = books.length;
    } catch { /* ignore */ }

    try {
      const currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
      const service = currentConfig.llm.service ?? currentConfig.llm.provider;
      // Hard overall budget so the diagnostics page never hangs on a slow /
      // rate-limited upstream — if we can't confirm connectivity quickly, report
      // it as not-connected rather than spinning.
      const probe = await withTimeout(
        probeServiceCapabilities({
          root,
          service,
          apiKey: currentConfig.llm.apiKey,
          baseUrl: currentConfig.llm.baseUrl,
          preferredApiFormat: currentConfig.llm.apiFormat,
          preferredStream: currentConfig.llm.stream,
          preferredModel: currentConfig.llm.model,
          proxyUrl: currentConfig.llm.proxyUrl,
          language: normalizeStudioLanguage(currentConfig.language),
        }),
        DOCTOR_LLM_PROBE_BUDGET_MS,
        "doctor llm probe",
      );
      checks.llmConnected = probe.ok;
    } catch { /* slow/unreachable upstream — leave llmConnected false */ }

    return c.json(checks);
  });

  // --- Diagnostics (storage health + dirty directories) ---

  app.get("/api/v1/diagnostics", async (c) => {
    const booksRoot = join(root, "books");
    const dirtyDirectories = await scanDirtyBookDirectories(state, root).catch(() => []);
    let workspaceWritable = false;
    try {
      const probe = join(root, ".skoob-write-probe");
      await writeFile(probe, "");
      await rm(probe, { force: true });
      workspaceWritable = true;
    } catch {
      workspaceWritable = false;
    }
    return c.json({
      node: process.version,
      workspaceWritable,
      skills: [],
      models: [],
      media: [],
      sqlite: false,
      notifications: [],
      storage: {
        // 只报「有没有脏目录」和布局约定，不报本机绝对路径与每本书的盘上位置。
        booksRoot: "books",
        layout: "books/<id>/{book.json, chapters/index.json, story/, truth/}",
        dirtyDirectories: dirtyDirectories.map(({ id, reason }) => ({ id, reason })),
      },
    });
  });

  app.post("/api/v1/diagnostics/dirty/:id/repair", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const now = new Date().toISOString();
    const drafted = buildStudioBookConfig({ title: id, genre: "未分类", language: "zh" }, now);
    // 配置落 PG（真相），再物化本地副本，脏目录判定随之消失。
    await state.saveBookConfig(id, drafted);
    await state.loadBookConfig(id).catch(() => undefined);
    console.log("[PROBE-repair] exists:", existsSync(join(root, "books", id, "book.json")), "root:", root);
    return c.json({ ok: true, id });
  });

  app.delete("/api/v1/diagnostics/dirty/:id", async (c) => {
    const id = c.req.param("id");
    if (!isSafeBookId(id)) return c.json({ error: "Invalid book id" }, 400);
    const bookDir = join(root, "books", id);
    await rm(bookDir, { recursive: true, force: true });
    return c.body(null, 204);
  });

  app.get("/api/v1/interactive-films", async (c) => {
    // 平台模式按人列（PG 登记的 workspace_root）；本地 dev 扫目录。
    let entries: string[] = [];
    const { listWorkspaceRoots, isWorkspaceStorageEnabled } = await import("@skoob/core/db");
    if (isWorkspaceStorageEnabled()) {
      entries = (await listWorkspaceRoots("interactive-films", currentIdentity().userId)).map((row) => row.id);
    } else {
      const filmsDir = join(root, "interactive-films");
      try {
        const dirents = await readdir(filmsDir, { withFileTypes: true });
        entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    const films: Array<{ projectId: string; title: string }> = [];
    for (const projectId of entries) {
      if (!isSafeBookId(projectId)) continue;
      try {
        const graph = await loadStoryGraph(root, projectId);
        if (graph) films.push({ projectId, title: graph.title || projectId });
      } catch { /* skip dirs without valid story-graph */ }
    }
    films.sort((a, b) => a.title.localeCompare(b.title, "zh"));
    return c.json({ films });
  });

  app.get("/api/v1/translations", async (c) => {
    // 同影游：平台模式按人列，本地 dev 扫目录。
    let entries: string[] = [];
    const { listWorkspaceRoots, isWorkspaceStorageEnabled } = await import("@skoob/core/db");
    if (isWorkspaceStorageEnabled()) {
      entries = (await listWorkspaceRoots("translations", currentIdentity().userId)).map((row) => row.id);
    } else {
      const translationsDir = join(root, "translations");
      try {
        const dirents = await readdir(translationsDir, { withFileTypes: true });
        entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    const translations: Array<{ projectId: string; title: string; sourceLanguage: string; targetLanguage: string; chapters: number }> = [];
    for (const projectId of entries) {
      if (!isSafeBookId(projectId)) continue;
      try {
        const manifest = await loadTranslationManifest(root, projectId);
        translations.push({
          projectId,
          title: manifest.title,
          sourceLanguage: manifest.sourceLanguage,
          targetLanguage: manifest.targetLanguage,
          chapters: manifest.chapters.length,
        });
      } catch {
        // Skip dirs without a valid translation manifest.
      }
    }
    translations.sort((a, b) => b.projectId.localeCompare(a.projectId));
    return c.json({ translations });
  });

  registerAdaptationRoutes(app, {
    buildLLM: (signal) => buildAdaptationLLM(root, {signal}),
  });

  // 仿真剧场路由 → simulation-theater/routes.ts（只管自建群与群内留痕，
  // 仿真轮次本身走已有的会话/SSE 通道，见该文件头注释）
  // 共创成员与邀请（编剧室模式）：/books/:bookId/* 已过 assertBookAccess（写 = 发起人/共创者）。
  registerBookMemberRoutes(app, { broadcast, consensus: bookConsensus });
  registerBookConsensusRoutes(app, bookConsensus);

  const theaterOperations = registerSimulationTheaterRoutes(app, {
    root,
    loadCurrentProjectConfig: () => loadCurrentProjectConfig() as unknown as Promise<{ llm: Parameters<typeof createLLMClient>[0] & { model: string } }>,
    broadcast,
    directorEvent: appendDirectorEvent,
    // 剧场群聊也是原料：攒够一段就进收口器，角色（含个人智能体）的经历照样沉淀、进化。
    sinkTheater: (input) => sinkTrajectory({ ...input, stage: "theater" }),
  });

  // 天魔扫榜：登录可用，功能映射在路由内校验。LLM 解析请求用户的模型配置
  // （配置态=用户级默认，同脑洞卡 resolveUserModels 一套）——项目级兜底配置
  // 指向的渠道可能失效，用户设置页配的才是活的。
  registerTianmoScanRoutes(app, {
    bookFit: {
      ownsBook: async (bookId, userId) => canWriteBook(bookId, userId),
      run: async (bookId) => {
        const snapshot = await latestTianmoSnapshot();
        const resolved = await resolveCurrentUserLLM(root);
        if (!resolved) throw new Error("未配置可用的模型服务/Key（设置 → 模型配置），无法做作品对标。");
        const { BookMarketProfileBuilder, BookMarketProfileLLMExtractor, BookMarketRadarAnalyzer, BookMarketRadarLLMAgent } = await import("@skoob/core");
        const context = { client: resolved.client, model: resolved.model, projectRoot: root, bookId };
        const signal = new AbortController().signal;
        const profile = await new BookMarketProfileBuilder(new BookMarketProfileLLMExtractor(context)).build(root, bookId, signal);
        const result = await new BookMarketRadarAnalyzer(new BookMarketRadarLLMAgent(context)).analyze(profile, snapshot, signal);
        await saveRadarScan(root, result, bookId);
        return result;
      },
      history: (bookId) => loadRadarHistory(root, bookId),
    },
    buildLLM: async () => {
      const { chatCompletion } = await import("@skoob/core");
      const resolved = await resolveCurrentUserLLM(root);
      if (!resolved) {
        throw new Error("未配置可用的模型服务/Key（设置 → 模型配置），无法生成扫榜报告。");
      }
      const { client, model, service } = resolved;
      return {
        model: `${service}:${model}`,
        complete: async (system: string, user: string) => {
          const response = await chatCompletion(client, model, [
            { role: "system", content: system },
            { role: "user", content: user },
          ], { temperature: 0.3 });
          return response.content ?? "";
        },
      };
    },
  });

  // 模型评测榜（benchmark.soloent.ai，公共数据，不需要登录）。
  registerTianmoModelEvalRoutes(app);

  // 互动影游的列表与创建（四种模式之一的入口）
  registerInteractiveFilmRoutes(app, {
    root,
    loadCurrentProjectConfig: () => loadCurrentProjectConfig() as unknown as Promise<{ llm: Parameters<typeof createLLMClient>[0] & { model: string } }>,
    /* 剧场 → 影游凝练。画像取自天衍图谱，闸门取自七步快照，世界观取自 story_frame。 */
    distillBook: (bookId, projectId) => distillBookToStoryGraph(bookId, projectId, {
      /*
       * 直接查图谱，不走 getGraphData —— 后者是给前端 d3 用的，
       * 归一之后只剩 label/kind/weight，把 goal / persona / agentType
       * 这些**画像字段全丢了**，而角色档案要的正是它们。
       */
      loadAgents: async (graphId) => {
        const engine = await getTianyanEngine(bookId);
        const rows = await engine.neo4j.executeRead<Record<string, unknown>>(
          `MATCH (g:Graph)-[:HAS_ENTITY]->(e:Entity)
           WHERE g.id = $graphId OR g.graph_id = $graphId
           RETURN e.name AS name, coalesce(e.agentType, e.type, 'supporting') AS type,
                  coalesce(e.persona, '') AS persona, coalesce(e.goal, '') AS goal,
                  coalesce(e.plot_weight, 0) AS weight`,
          { graphId },
        );
        const num = (v: unknown): number =>
          typeof v === "number" ? v
          : typeof (v as { toNumber?: () => number })?.toNumber === "function"
            ? (v as { toNumber: () => number }).toNumber() : Number(v ?? 0);
        return rows
          .map((r) => ({
            name: String(r.name ?? ""),
            type: String(r.type ?? "supporting"),
            persona: String(r.persona ?? ""),
            goal: String(r.goal ?? ""),
            plotWeight: num(r.weight),
          }))
          .filter((a) => a.name);
      },
      loadGates: async (id) => {
        // 闸门 = 七步里停下来让人确认过的步骤。被 reject 的才是「真犹豫过」。
        const cfg = await state.loadBookConfig(id).catch(() => null) as
          { creationLoop?: { loopId?: string } } | null;
        const loopId = cfg?.creationLoop?.loopId;
        if (!loopId) return [];
        const snapshot = await creationLoopRuntime.service.status(loopId, { view: "state" }).catch(() => null);
        return (snapshot?.steps ?? [])
          .filter((step) => step.status === "confirmed" || step.status === "rejected")
          .map((step) => ({
            stepId: step.id,
            stepType: step.type,
            title: creationStepLabel(step.type),
            decision: step.status === "rejected" ? "reject" as const : "confirm" as const,
          }));
      },
      /* 世界观从**库里**读，本地只是物化副本——换台机器本地是空的。 */
      loadStoryCore: async (id) => {
        const source = await readBookFileSnapshot(id, "story/outline/story_frame.md");
        // A tracked deletion is authoritative; local materializations must not revive it.
        if (source.revisionId) return source.content ?? "";
        return source.content ?? await readFile(
          join(state.bookDir(id), "story", "outline", "story_frame.md"), "utf-8",
        ).catch(() => "");
      },
    }),
  });

  // 翻译项目与互动叙事路由 → translation-story-routes.ts（C1 拆分第一批）
  registerTranslationAndStoryGraphRoutes(app, {
    root,
    loadCurrentProjectConfig: () => loadCurrentProjectConfig() as unknown as Promise<{ llm: Parameters<typeof createLLMClient>[0] & { model: string } }>,
    ...(overrides.nodeImageGenerator ? { nodeImageGenerator: overrides.nodeImageGenerator } : {}),
  });

  const workspaceBackend = isLocalRuntime() ? new NativeRunnerClient(join(dataDir(root),"native-workspaces"))
    : process.env.SKOOB_AGENT_RUNNER_URL && process.env.SKOOB_AGENT_RUNNER_TOKEN
      ? new GeneralRunnerClient(process.env.SKOOB_AGENT_RUNNER_URL, process.env.SKOOB_AGENT_RUNNER_TOKEN) : undefined;
  if (workspaceBackend instanceof NativeRunnerClient) nativeRunnerServices.set(app,workspaceBackend);
  const generalWorkspaceTools = workspaceBackend
    ? new GeneralWorkspaceService(requirePool(), root, workspaceBackend, async ownerId => {
      const owner = await readUser(ownerId);
      if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
    }) : undefined;
  const generalRunningPreviews = generalWorkspaceTools ? new GeneralRunningPreviewService(requirePool(), root, generalWorkspaceTools.runner, async ownerId => {
    const owner = await readUser(ownerId);
    if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
  }) : undefined;
  const generalSkillTrials = generalWorkspaceTools ? new GeneralSkillTrialService(generalWorkspaceTools) : undefined;
  const generalSkillAuthoring = new GeneralSkillAuthoringService(requirePool(), root, generalWorkspaceTools
    ? (lease, ref) => readGeneralSkillWorkspace(generalWorkspaceTools.checkpoints, lease, ref) : undefined,
    async () => (await getTianyanEngine()).neo4j);
  async function runBookSimulation(simInput: GeneralSimulationInput & { runId?: string; signal?: AbortSignal }): Promise<string> {
    simInput.signal?.throwIfAborted();
    // 阶段仿真配置(平台/轮次/开关)——天衍页算法配置可覆盖。
    const simCfg = await stagedSimConfigFor(simInput.bookId, "simulate");
    if (!simCfg.enabled) throw new Error("SIMULATION_DISABLED");
    // PG 名册（Phase 1.5：原来读 agent_cards.json）。
    const cards = await bookAgentCards(simInput.bookId);
    if (cards.length === 0) throw new Error("SIMULATION_CAST_REQUIRED");
    const simConsensus = await readWorldConsensus(simInput.bookId).catch(() => "");
    const sim = resolveIncrementalSimRounds(simInput.bookId, "simulate", simCfg, simConsensus);
    const guidance = [precedentBlockOf(simConsensus), ...(sim.incremental ? [incrementalGuidanceNote] : []), await buildBookSeedText(simInput.bookId, 3000)].filter(Boolean).join("\n\n");
    const agentConfigs = cards.map((card, index) => ({
      agent_id: index,
      agent_uid: card.uid,
      name: card.name ?? `Agent_${index}`,
      username: `agent_${index}`,
      description: card.bio ?? "",
      user_char: [
        card.persona,
        card.goal ? `目标：${card.goal}` : "",
        card.conflict ? `冲突：${card.conflict}` : "",
        card.abilities ? `能力与资源：${card.abilities}` : "",
        card.relationships ? `关系：${card.relationships}` : "",
      ].filter(Boolean).join("\n"),
      agent_type: cardType(card),
      plot_participation: cardWeight(card),
      memory_digest: simAgentMemory(card),
    }));
    // 本书在场的个人智能体：和书中角色同等待遇，带记忆进场、场后同样沉淀。
    agentConfigs.push(...await bookAvatarSimConfigs(simInput.bookId, agentConfigs.length, agentConfigs.map(ac => String(ac.name ?? ""))));
    const engine = await getTianyanEngine(simInput.bookId);
    const simRunId = simInput.runId ?? `agent-sim-${Date.now()}`;
    const simRunDir = join(dataDir(root), "tianyan-runs", simRunId);
    const graphCfg = await state.loadBookConfig(simInput.bookId).catch(() => null) as { tianyanGraphId?: string } | null;
    const agentRelations = await loadAgentRelations(
      simInput.bookId,
      graphCfg?.tianyanGraphId ?? "",
      agentConfigs,
    );
    // 图谱闭环(写入 + 读取注入)——局部推演的对话流同样沉淀为图谱记忆。
    const graphCallbacks = createGraphCallbacks(simInput.bookId, { signal: simInput.signal, participants: agentConfigs, runId: simRunId });
    const result = await engine.wonderwall.runSimulation({
      bookId: simInput.bookId,
      simulationId: simRunId,
      materialContext: { stage: "agent_tool" },
      signal: simInput.signal,
      simulationDir: simRunDir,
      agentConfigs,
      ...(agentRelations && Object.keys(agentRelations).length > 0 ? { agentRelations } : {}),
      simulationRequirement: `推演: ${simInput.direction.slice(0, 500)}`,
      ...(guidance.trim() ? { simulationGuidance: guidance.trim().slice(0, 4000) } : {}),
      platforms: [simCfg.platform],
      roundsPerPlatform: Math.max(1, Math.min(18, simInput.rounds ?? sim.rounds)),
      // 图谱闭环:每轮动作写图谱(SimEvent/关系/记忆) + 图谱状态注入 agent 观察。
      graphRecorder: graphCallbacks.graphRecorder,
      graphReader: graphCallbacks.graphReader,
    });
    if (result.success) {
      sinkSimulationMemory({ runId: simRunId, bookId: simInput.bookId, stage: "agent_tool", simDir: simRunDir });
      const trajPath = join(simRunDir, "trajectory.json");
      if (existsSync(trajPath)) {
        const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as {
          actions?: ReadonlyArray<Record<string, unknown>>;
          turning_points?: ReadonlyArray<Record<string, unknown>>;
        };
        const speaking = speechesFromActions(traj.actions);
        if (speaking.length > 0) {
          return [(await digestSimulationSpeech("agent_tool", "局部推演(推演精华)", speaking, { signal: simInput.signal })).markdown,
            ...withUndercurrent(simRunDir)].join("\n");
        }
      }
    }
    throw new Error(result.success ? "SIMULATION_RESULT_UNAVAILABLE" : "SIMULATION_FAILED");
  }

  const generalExpertTeams = new GeneralExpertTeamTools(async () => (await getTianyanEngine()).neo4j, cloudTemplates);
  let theaterGeneral: GeneralTheaterService;
  let workTeams: GeneralWorkTeams;
  const generalAgentService: GeneralAgentService = new GeneralAgentService(requirePool(), root, {
    publishIntentThinking(ownerId, chunk) {
      deliverLocally("intent:thinking", chunk, ownerId);
      bookEventRelay?.publish("intent:thinking", chunk, ownerId);
    },
    interactionEnabled: () => process.env.SKOOB_GENERAL_INTERACTION_ENABLED !== "0",
    resolvePersona: resolveOfficialPersona,
    resolveTaskPersona: (lease, input) => workTeams.persona(lease, input),
    isolatedPrepare: async (lease, input) => {
      const assignment = await workTeams.prepareWorkflowAssignment(lease,input);
      if (!assignment) return await theaterGeneral.prepare(lease, input) ?? await generalSkillTrials?.prepare(lease, input) ?? null;
      return assignment;
    },
    beforePrepare: (lease, input) => theaterGeneral.beforePrepare(lease, input),
    afterCompleted: (lease, context) => theaterGeneral.afterCompleted(lease, context),
    ...(generalWorkspaceTools ? { readSkillPackage: (lease, ref) => readGeneralSkillWorkspace(generalWorkspaceTools.checkpoints, lease, ref) } : {}),
    recognizePage: async (model, page, signal) => {
      const ownerId = currentIdentity().userId;
      const owner = ownerId ? await readUser(ownerId) : null;
      if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
      const entry = await resolveConfiguredServiceEntry(root, model.service);
      const resolved = await resolveServiceModel(model.service, model.model, root, entry?.baseUrl, entry?.apiFormat);
      return recognizeGeneralPage(resolved.model, resolved.apiKey, page, signal);
    },
    bookSessionConfig: async (lease, input, resolved) => {
      await syncCanonicalBookHistory(generalAgentService.store, lease.ownerId, lease.sessionId);
      const original = (await requirePool().query<{ session_kind: string; book_id: string | null }>(
        "SELECT session_kind,book_id FROM agent_session WHERE slug=$1 AND owner_user_id=$2", [lease.sessionId, lease.ownerId])).rows[0];
      if (input.binding?.kind !== "book" && original?.session_kind !== "book-create" && input.theater?.action !== "discuss") return null;
      const sessionKind = original?.session_kind === "book-create" ? "book-create" : "book";
      const bookId = input.theater?.action === "discuss" ? input.theater.bookId : input.binding?.kind === "book" ? input.binding.id : original?.book_id ?? null;
      const hasBook = bookId ? await bookOwnerId(bookId) !== undefined : false;
      if (bookId && !(sessionKind === "book-create" && !hasBook) && !await canWriteBook(bookId, lease.ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "作品不存在或不可编辑", 404);
      if (bookId && (hasBook || sessionKind !== "book-create")) {
        await bookWorkspaceRuntime?.prepareWrite(bookId, currentIdentity());
        await assertBookExecutionWritable(bookId, true);
      }
      const book = (bookId ? await state.loadBookConfig(bookId).catch(error => { if (sessionKind !== "book-create") throw error; return null; }) : null) as (BookConfig & { creationLoop?: { strategy?: "fast" | "simulate" } }) | null;
      const selected = await resolveBookChatSources(bookId, input.requestedSkills ?? [], input.disabledSkills ?? []);
      const requestedSkills = selected.requestedSkills;
      const persistedReferences = bookId ? await readBookProductionReferences(bookId) : [];
      const referenceIds = [...new Set([...persistedReferences, ...input.capabilityRefs.filter(ref => ref.kind === "book-team").map(ref => ref.id)])];
      const motherSources = await selectedProductionSources(lease.ownerId, [...new Set([...requestedSkills, ...input.selectedSkillAssetIds])], referenceIds);
      for (const source of motherSources) if (!requestedSkills.includes(source.skillId)) requestedSkills.push(source.skillId);
      const sourceGraphIds = motherSources.map(source => source.graphId);
      const attachmentRefs = input.parts.flatMap(part => part.type === "resource" && part.ref.kind === "attachment" ? [part.ref] : []);
      const uploads = attachmentRefs.length ? (await requirePool().query<{ id: string; revision: number; filename: string; mime_type: string; byte_length: string; storage_key: string }>(
        "SELECT slug AS id,revision,filename,mime_type,byte_length,storage_key FROM agent_attachment WHERE owner_id=$1 AND session_id=$2 AND slug=ANY($3::text[])",
        [lease.ownerId, lease.sessionId, attachmentRefs.map(ref => ref.id)])).rows : [];
      const attachments: AgentSessionAttachment[] = uploads.filter(upload => attachmentRefs.some(ref => ref.id === upload.id && ref.revision === upload.revision))
        .map(upload => ({ id: upload.id, filename: upload.filename, mimeType: upload.mime_type, size: Number(upload.byte_length), storedPath: upload.storage_key }));
      const refs = parseCapabilityRefs(input.capabilityRefs);
      for (const id of referenceIds) if (!refs.some(ref => ref.kind === "book-team" && ref.id === id)) refs.push({kind:"book-team",id});
      for (const source of motherSources) {
        await assertGraphAccessForUser(source.graphId, lease.ownerId, true);
        if (!refs.some(ref => ref.kind === "book-team" && ref.id === source.graphId)) refs.push({ kind: "book-team", id: source.graphId });
      }
      for (const id of selected.requiredSources.filter(id => id.startsWith("cloud:"))) {
        if (!refs.some(ref => ref.kind === "cloud-template" && ref.id === id)) refs.push({ kind: "cloud-template", id });
      }
      const promptRefs = selectedPromptReferences([...refs, ...(input.bookContext?.promptRefs ?? [])]);
      const promptContext = promptRefs.length ? await resolvePromptReferences(promptRefs) : undefined;
      const referenceContext = await generalAgentService.options.resolveReferenceContext?.(lease.ownerId, refs, input);
      const theaterContext = await theaterGeneral.discussInstruction(input);
      const strategy = resolveCreationStrategy(book?.creationLoop?.strategy, input.creationStrategy);
      const backgroundTask = await findActiveRunningTask(lease.sessionId);
      const owner = await readUser(lease.ownerId);
      const userAgent = input.bookContext?.userAgent || refs.some(ref => ref.kind === "user-agent") ? await loadUserAgentForInjection(lease.ownerId) : null;
      if (refs.some(ref => ref.kind === "user-agent" && ref.id !== userAgent?.uid)) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "个人智能体不存在、已暂停或不可访问", 403);
      const motherContext = selected.requiredSources.length ? `本作品是二创，已绑定母本，聊天、规划、写作均必须使用母本资料并遵循已确认的保留/改造范围。母本与当前作品是不同查询对象，问母本/原著时使用以下母本 ID，不查当前作品冒充原著。\n${motherSources.map(source => `《${source.title}》 graphId=${source.graphId}; skillId=${source.skillId}; revision=${source.revision}`).join("\n")}\n查询具体人物、功法、境界或剧情时先读母本索引/专家团/证据，再作答；检索失败或空结果不证明未拆书，不得转为无母本创作。` : undefined;
      return { ...resolved, sessionId: lease.sessionId, requestId: lease.id, bookId, sessionKind,
        playMode: normalizeStudioPlayMode(input.bookContext?.playMode), actionSource: normalizeStudioActionSource(input.bookContext?.actionSource),
        requestedIntent: normalizeStudioRequestedIntent(input.bookContext?.requestedIntent), actionPayload: normalizeStudioActionPayload(input.bookContext?.actionPayload),
        attachments,
        language: book?.language === "en" ? "en" : book?.language === "zh" ? "zh" : resolved.language,
        ownerUserId: lease.ownerId, userName: userAgent?.name || owner?.displayName || owner?.username || undefined,
        onContextCompression: event => broadcast("context:compression", { sessionId: lease.sessionId, ...event }),
        requestedSkills, disabledSkills: selected.disabledSkills,
        selectedSkillAssetIds: input.selectedSkillAssetIds, selectedSkillVersions: input.selectedSkillVersions,
        selectedTemplateSkills: await loadSelectedCreationTemplates(requestedSkills.filter(id => id.startsWith("novel-source-") || id.startsWith("cloud:") || TEMPLATE_MODE_IDS.includes(id as typeof TEMPLATE_MODE_IDS[number]))),
        selectedNovelSources: motherSources, selectedResourceTemplateIds: refs.filter(ref => ref.kind === "template-resource").map(ref => ref.id),
        novelSkillService: novelSkillService(),
        extraTools: [
          createNovelReferenceRecommendationTool(lease.ownerId, relationGraphPort),
          ...createGeneralSkillReadTools(generalAgentService.skills, lease.ownerId, input.selectedSkillVersions).filter(capability => capability.tool.name !== "list_skills").map(capability => capability.tool),
          ...buildBookDomainTools({ ownerId: lease.ownerId, agentBookId: bookId, sourceGraphIds,
            activeBookConfigGenre: book?.genre?.trim() || "未分类", attachments, promptRefs,
            selectedSkillVersions: input.selectedSkillVersions ?? {}, conversationStrategy: strategy, capabilityRefs: refs,
            access: {
              graph: async id => { await assertGraphAccessForUser(id, lease.ownerId, true); return true; },
              asset: async (kind, id) => { if (kind !== "genre" && kind !== "agent") return false; await assertAssetAccessForUser(kind, id, lease.ownerId); return true; },
              agent: async id => { await assertAgentAccessForUser(id, lease.ownerId); return true; },
              simulate: () => shortSimulationAccess(lease.ownerId),
            },
          }),
        ],
        capabilityContext: [`当前创作模式：${strategy}。遵循用户选择，不得自行切换。快速直出保留意图卡、世界观、大纲、卷与正文的六师编排，只跳过天衍仿真。`, motherContext, promptContext, referenceContext, theaterContext, delegationEnabled() ? DELEGATION_INSTRUCTION : undefined,
          userAgent ? buildUserAgentContextBlock(userAgent) : undefined].filter(Boolean).join("\n\n"),
        ...(backgroundTask ? { backgroundTaskContext: buildRunningTaskContextBlock(backgroundTask, book?.language === "en" ? "en" : "zh"), suppressProductionTools: true } : {}),
      };
    },
    additionalCapabilities: async (lease, input) => {
      const motherSources = await readNovelSourceSelections(input.selectedSkillAssetIds);
      const motherRefs = motherSources.map(source => ({ kind: "book-team" as const, id: source.graphId }));
      const entry = await resolveConfiguredServiceEntry(root, input.model.service);
      const selected = await resolveServiceModel(input.model.service, input.model.model, root, entry?.baseUrl, entry?.apiFormat);
      let provider: GeneralImageProvider | undefined;
      try {
        const request = await resolveCoverGenerationRequest({ root });
        provider = createGeneralImageProvider(request, new URL(request.baseUrl).hostname,
          () => selectedCreativeStyleGuidance(lease.ownerId, [], "image"));
      } catch { /* Missing image configuration must not prevent ordinary chat. */ }
      let workspaceAvailable = false;
      let servicePreviewAvailable = false;
      if (generalWorkspaceTools) {
        try { const health = await generalWorkspaceTools.runner.health(lease, AbortSignal.timeout(3000)); workspaceAvailable = true;
          servicePreviewAvailable = health.servicePreview === 1 && Boolean(process.env.SKOOB_AGENT_PREVIEW_ORIGIN && process.env.SKOOB_AGENT_APP_ORIGIN); }
        catch { /* An unavailable runner must not be advertised as executable. */ }
      }
      const capabilities = [
        ...generalNovelTools?.capabilities(lease, input) ?? [],
        { available: true, effect: "read" as const, replaySafe: true, tool: createNovelReferenceRecommendationTool(lease.ownerId, relationGraphPort) },
        ...(input.creationStrategy === "simulate" ? [createGeneralSimulationCapability(lease, input.model, {
          authorize: async (ownerId, bookId) => {
            const owner = await readUser(ownerId);
            if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
            if (!await canWriteBook(bookId, ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "作品不存在或不可编辑", 404);
            if (!await shortSimulationAccess(ownerId)) throw new GeneralAgentError("MEMBERSHIP_REQUIRED", "当前套餐未包含仿真权益", 403);
          },
          simulate: runBookSimulation,
        })] : []),
        ...generalExpertTeams.capabilities(lease, { capabilityRefs: [...input.capabilityRefs, ...motherRefs] }),
        ...createTianwangNovelSkillAgentTools({ allowedSkillIds: motherSources.map(source => source.skillId), service: novelSkillService() })
          .map(tool => ({ available: true, effect: "read" as const, tool })),
        ...(!delegationEnabled() && process.env.SKOOB_SERVE_WEB !== "1" ? createChapterReviewTools({ lease, input, root: dataDir(root), store: generalAgentService.store,
          artifacts: generalAgentService.artifacts, selected }) : []),
        ...cloudTemplates.capabilities(lease.ownerId, input.capabilityRefs),
        ...[creationNavigationCapability(input, async bookIds => {
          const sources = await readNovelSourceSelections(input.selectedSkillAssetIds);
          for (const id of bookIds) {
            const found = await findPublishedNovelSources(lease.ownerId, { bookId: id });
            if (found.length !== 1) throw new GeneralAgentError("SOURCE_SELECTION_REQUIRED", "请明确选择已发布的母本，不能用书名猜编号");
            sources.push(found[0]!);
          }
          for (const source of sources) await generalExpertTeams.authorize(lease.ownerId, source.graphId);
          return [...new Map(sources.map(source => [source.graphId, source])).values()];
        })],
        ...(input.creationMode !== "film" ? generalCreationTools.capabilities(lease, input) : []),
        ...generalShortCreationTools.capabilities(lease, input),
        ...generalSkillAuthoring.capabilities(lease, input),
        ...workspaceAvailable ? generalWorkspaceTools!.capabilities(lease) : [],
        ...workspaceAvailable ? [generalSkillTrials!.capability(lease, input)] : [],
        ...servicePreviewAvailable ? generalRunningPreviews!.capabilities(lease) : [],
        ...createGeneralImageTools({ lease, attachments: generalAgentService.attachments, artifacts: generalAgentService.artifacts,
          visionAvailable: selected.model.input.includes("image"), provider }),
      ];
      return capabilities;
    },
    prepareDelegation: async (lease, input, capabilities, context) => {
      const teamCapabilities = [...workTeams.capabilities(lease, input), ...createExpertReportTools(lease, input, generalAgentService.artifacts)];
      if (!delegationEnabled()) return teamCapabilities;
      const entry = await resolveConfiguredServiceEntry(root, input.model.service);
      const selected = await resolveServiceModel(input.model.service, input.model.model, root, entry?.baseUrl, entry?.apiFormat);
      let native;
      try { native = nativeModelFromSelected(selected.model); }
      catch (error) { return [...teamCapabilities, { available: true, effect: "read", tool: createDelegationTool({ execute: async () => { throw error; } }) }]; }
      return [...teamCapabilities, createGeneralDelegationCapability({ lease, input, capabilities, service: delegationService, store: generalAgentService.store,
        selected: { service: input.model.service, model: native, apiKey: selected.apiKey }, context,
        parentProvider: selected.model.provider,
        assertCapabilityRefsActive: async refs => {
          const resolveRefs = generalAgentService.options.resolveReferenceContext;
          if (!resolveRefs) throw new Error("SUBTASK_CAPABILITY_REAUTH_UNAVAILABLE");
          return resolveRefs(lease.ownerId, refs);
        },
        resourceRefs: (await generalAgentService.attachments.list(lease.ownerId, lease.sessionId)).map(ref => ({ id: ref.id, revision: ref.revision })),
        assertOwnerActive: async () => {
          const owner = await readUser(lease.ownerId);
          if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
        },
      })];
    },
    taskSources: { "expert-teams": () => workTeams.reconcile() },
    reconcileServices: async () => {
      await reconcileAgentImageExecutions();
      await generalRunningPreviews?.reconcile();
      await delegationService.store.reconcileExpired();
      await delegationService.store.reconcileConsumption();
    },
    afterExternalTaskReconciled: (run, task, observation) => acknowledgeDelegatedTask(run, task, observation, delegationService),
    observeExternalTask: async (run, task) => task.kind === "expert_team" ? workTeams.observe(run, task)
      : task.kind === "agent_media_image" ? observeAgentImageExecution(run,task)
      : task.kind === "agent_subtask" ? observeDelegatedTask(run, task, delegationService)
      : task.kind === "workspace_preview_start" ? generalRunningPreviews?.observe(run, task) ?? null
      : task.kind === "skill_trial" ? generalSkillTrials?.observe(run, task) ?? null
      : task.kind === "workspace_exec" ? generalWorkspaceTools?.observe(run, task) ?? null
      : task.kind === "novel_creation" ? generalCreationTools.observe(run, task)
      : task.kind === "short_creation" ? generalShortCreationTools.observe(run, task) : generalNovelTools?.observe(run, task) ?? null,
    resolveReferenceContext: async (ownerId, refs, input) => {
      const motherRefs = (await readNovelSourceSelections(input?.selectedSkillAssetIds ?? [])).map(source => ({ kind: "book-team" as const, id: source.graphId }));
      const boundSource = input?.binding?.kind === "source" ? input.binding : undefined;
      refs = [...new Map([...refs, ...motherRefs, ...(boundSource ? [boundSource] : [])].map(ref => [`${ref.kind}:${ref.id}`, ref])).values()];
      const contexts: unknown[] = [];
      const promptRefs = selectedPromptReferences(refs);
      if (promptRefs.length) contexts.push(await resolvePromptReferences(promptRefs));
      for (const ref of refs) {
        if (ref.kind === "persona") {
          contexts.push(await loadPersonaContext(ownerId, ref.id));
          continue;
        }
        if (ref.kind === "user-agent") {
          const card = await loadUserAgentForInjection(ownerId);
          if (!card || card.uid !== ref.id) throw new GeneralAgentError("CAPABILITY_FORBIDDEN", "个人智能体不存在、已暂停或不可访问", 403);
          contexts.push(buildUserAgentContextBlock(card));
          continue;
        }
        if (ref.kind === "template-resource") {
          contexts.push(await loadComposerTemplateContext(ref.id, ownerId));
          continue;
        }
        if (ref.kind === "cloud-template") {
          contexts.push(await cloudTemplates.context(ownerId, ref.id));
          continue;
        }
        if (ref.kind === "prompt-template" || ref.kind === "prompt-template-once") continue;
        if (ref.kind === "book-team" || ref.kind === "book-agent") {
          contexts.push(await generalExpertTeams.context(ownerId, ref));
          continue;
        }
        // 流派/模板：与老链路能力上下文同源（天衍图谱），挂什么用什么，可与其他引用组合。
        if (ref.kind === "genre") {
          await assertAssetAccessForUser("genre", ref.id, ownerId);
          const engine = await getTianyanEngine().catch(() => null);
          const genre = engine ? await engine.graphBuilder.loadGenreById(ref.id).catch(() => null) : null;
          if (!genre?.content?.trim()) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", `流派资料未找到：${ref.id}。请在输入框重新选择流派，或稍后重试。`);
          contexts.push(`### 流派:${genre.zhName || genre.id}\n${genre.content}`);
          continue;
        }
        if (ref.kind === "template") {
          await assertAssetAccessForUser("agent", ref.id, ownerId);
          const engine = await getTianyanEngine().catch(() => null);
          const templates = engine ? await engine.graphBuilder.loadAgentTemplate({ id: ref.id }).catch(() => []) : [];
          const template = templates[0];
          if (!template?.content?.trim()) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", `自建模板未找到：${ref.id}。请在输入框重新选择模板，或稍后重试。`);
          contexts.push(`### 自建模板:${template.zhName || template.name}\n${template.content}`);
          continue;
        }
        if (ref.kind !== "source" || !generalNovelTools) throw new GeneralAgentError("CAPABILITY_UNAVAILABLE", `该资料引用尚不可用：${ref.kind}:${ref.id}，请改用附件或母本`);
        contexts.push(await generalNovelTools.sourceContext(ownerId, ref.id, ref.id === boundSource?.id));
      }
      return JSON.stringify(contexts);
    },
    resolve: async (lease, input) => {
      const owner = await readUser(lease.ownerId);
      if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行任务", 403);
      const currentConfig = await loadCurrentProjectConfig({ requireApiKey: false });
      const entry = await resolveConfiguredServiceEntry(root, input.model.service);
      // General input always has an explicit service/model pair. A resolution failure
      // must fail this run, never fall through to another model or a platform key.
      const resolved = await resolveGeneralModel(root, currentConfig, input.model, entry);
      return { projectRoot: root, language: currentConfig.language, model: resolved.model, apiKey: resolved.apiKey,
        pipeline: new PipelineRunner(await buildPipelineConfig({ currentConfig, client: resolved.client, model: input.model.model,
          ...(input.binding?.kind === "book" || input.bookContext || input.theater?.action === "discuss"
            ? { sessionIdForSSE: lease.sessionId, bookIdForSettings: input.binding?.kind === "book" ? input.binding.id : input.theater?.bookId } : {}),
        })),
      };
    },
  });
  workTeams = new GeneralWorkTeams(requirePool(), generalAgentService);
  expertTeamsByApp.set(app,workTeams);
  const generalNovelTools: GeneralNovelWorkflowTools | undefined = overrides.tianwangRuntime
    ? new GeneralNovelWorkflowTools(generalAgentService.store, generalAgentService.attachments, overrides.tianwangRuntime) : undefined;
  const generalCreationEvents = new PgWorkflowEventStore({ pool: requirePool() });
  const generalCreationTools: GeneralCreationTools = new GeneralCreationTools(generalAgentService.store, {
    authorize: (owner, intent, bookId) => authorizeGeneralCreation(owner, intent, bookId, (user, ref) => cloudTemplates.context(user, ref)),
    start: async request => withRequestThinkingOverride(request.thinking, () => withExecutionModel(request.ownerId, request.intent.model, async () => {
      const { bookId, workflowId, intent } = request;
      if (intent.promptRefs?.length) await resolvePromptReferences(intent.promptRefs);
      const execution = await claimGeneralCreationExecution(workflowId);
      if (!execution) return;
      const assertActive = async () => {
        execution.signal.throwIfAborted();
        await generalAgentService.store.assertExternalDispatchActive(request.ownerId, request.runId, workflowId);
      };
      try {
      await assertActive();
      const existing = await readBook(bookId);
      if (existing) {
        const origin = existing.config.generalAgentOrigin as { digest?: string; sessionId?: string } | undefined;
        if (existing.ownerUserId !== request.ownerId || origin?.digest !== request.digest || origin.sessionId !== request.sessionId) throw new GeneralAgentError("CREATION_CONFLICT", "已有作品与本次确认记录不一致");
        if (typeof request.thinking === "boolean") await writeBookCreationThinking(bookId, request.thinking);
      } else {
        const now = new Date().toISOString();
        const draft = buildStudioBookConfig({ ...intent, creationMode: intent.creationMode ?? "guided" }, now);
        await assertActive();
        await state.saveBookConfig(bookId, { ...draft, id: bookId,
          templateIds: intent.templateIds,
          referenceBookIds: intent.referenceBookIds ?? [],
          templateResourceSnapshots: await captureTemplateResourceContexts(intent.templateIds, request.ownerId),
          generalAgentOrigin: { sessionId: request.sessionId, proposalId: request.proposalId, digest: request.digest },
          creationLoop: { loopId: workflowId, status: "starting", strategy: intent.strategy,
            ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
            instruction: intent.instruction, promptRefs: intent.promptRefs, updatedAt: Date.now() },
        } as never);
        await assertActive();
        await state.saveChapterIndex(bookId, []);
        await assertActive();
        await state.snapshotState(bookId, 0);
        if (intent.promptRefs?.length) {
          const created = await readBook(bookId);
          if (!created || created.ownerUserId !== request.ownerId) throw new GeneralAgentError("NOT_FOUND", "作品不存在或不可访问", 404);
          await saveBookPromptReferences(bookId, intent.promptRefs);
        }
      }
      const templateIds = await resolveBookTemplateIds(bookId, intent.templateIds);
      await pinBookTemplateResources(bookId, templateIds, request.ownerId);
      // Keep the general conversation intact. Existing workbench callbacks use a
      // separate, stable book session for step cards and deferred world setup.
      await assertActive();
      await createAndPersistBookSession(root, bookId, `1-${request.proposalId.replace(/[^a-z0-9]/g, "")}`, "book", { creationStrategy: intent.strategy });
      registerSimulationHooks(bookId, { preOutlineSimulation, preVolumeSimulation, postStepSimulation, preChapterSimulation });
      if ((await generalCreationEvents.version(workflowId)) === 0) {
        await validateCreationModelSelection(intent.model.service, intent.model.model);
        // 母本是二创的参考项：打不开不拦建书，只把真实原因记下来（写书各步取不到时会再提示）。
        for (const skillId of templateIds.filter(id => id.startsWith("novel-source-"))) {
          await novelSkillService().locate(skillId).catch((error: unknown) => {
            console.warn(`[template] ${bookId} 母本 ${skillId} 这次没打开：${error instanceof Error ? error.message : String(error)}`);
          });
        }
        await assertActive();
        // 同上：母本模板先落成关系再启动，解析不到就别开工。
        await recordBookSourceTemplates(bookId, templateIds, currentIdentity().userId);
        // 母本继承三件（文风/例证/终局卡）→ story/，回执落 book 配置（与另外两条建书入口一致）。
        await persistSourceInheritance(bookId, templateIds).catch((error: unknown) =>
          console.warn(`[source-style] ${bookId}: ${error instanceof Error ? error.message : String(error)}`));
        await creationLoopRuntime.service.start({ loopId: workflowId, bookId, platform: intent.platform, language: intent.language,
          inspiration: intent.instruction, genreId: intent.genre, style: "克制、具象", templateIds,
          promptRefs: intent.promptRefs,
          thinking: request.thinking,
          targetChapters: intent.targetChapters, chapterWordCount: intent.chapterWordCount, approvalPolicy: "review", strategy: intent.strategy,
          intentCard: { title: intent.title, instruction: intent.instruction },
        });
      }
      const snapshot = await continueConfirmedNovelIntent(creationLoopRuntime.service, workflowId, assertActive);
      await persistCreationLoop(bookId, { status: normalizePersistedLoopStatus(snapshot.status) });
      await assertActive();
      if (snapshot.status === "queued" || snapshot.status === "running") advanceInBackground(bookId, workflowId, creationLoopRuntime.service, loopStatusBroadcast, root, snapshot,
        () => readAutoRun(request.ownerId, bookId), storyWritesFor(bookId));
      } finally { await execution.release(); }
    })),
    status: async (ownerId, bookId, workflowId) => {
      const book = await readBook(bookId);
      if (!book) return null;
      if (book.ownerUserId !== ownerId || (book.config.creationLoop as { loopId?: string } | undefined)?.loopId !== workflowId) throw new GeneralAgentError("NOT_FOUND", "创作任务不存在", 404);
      if ((await generalCreationEvents.version(workflowId)) === 0) return null;
      return creationLoopRuntime.service.status(workflowId, { view: "workbench" });
    },
    stop: async (ownerId, bookId, workflowId) => {
      const execution = await claimGeneralCreationExecution(workflowId);
      if (!execution) return null;
      try {
      const book = await readBook(bookId);
      if (!book) return { status: "not_started" };
      if (book.ownerUserId !== ownerId || (book.config.creationLoop as { loopId?: string } | undefined)?.loopId !== workflowId) throw new GeneralAgentError("NOT_FOUND", "创作任务不存在", 404);
      if ((await generalCreationEvents.version(workflowId)) === 0) {
        await persistCreationLoop(bookId, { status: "cancelled" });
        return { status: "not_started" };
      }
      execution.signal.throwIfAborted();
      const snapshot = await creationLoopRuntime.service.cancel(workflowId);
      await persistCreationLoop(bookId, { status: normalizePersistedLoopStatus(snapshot.status) });
      return snapshot;
      } finally { await execution.release(); }
    },
  });

  // ── 短篇小说：聊天确认 → 后台一次性生成（大纲→推演→正文→包装）→ 作品库可读 ──
  // 与长篇共用「propose → 确认 → start → external task → observe」协议；区别只有
  // 两个：没有分步工作台（几万字一次跑完），仿真只跑一场 SHORT_CREATION_ROUNDS 轮
  // （会员仿真权益，非会员直接生成，短篇本身不设门禁）。
  const shortCreationRuns = new Map<string, AbortController>();
  /** 管线英文进度 → 用户可读的中文阶段（聊天与阅读页直接展示）。 */
  const shortCreationStageLabel = (message: string): string => {
    if (/simulat/i.test(message)) return "世界模拟推演中";
    if (/outline/i.test(message)) return /review|revis/i.test(message) ? "正在打磨大纲" : "正在写大纲";
    if (/draft/i.test(message)) return /review|revis|complet/i.test(message) ? "正在打磨正文" : "正在写正文";
    if (/packag|synopsis/i.test(message)) return "正在写简介与卖点";
    if (/cover/i.test(message)) return "正在生成封面";
    return "生成中";
  };
  // 短篇产物经 book-fs 门面读写（shorts/ 是工作区段：配了存储进对象存储，不落本地盘）。
  const readJsonFile = async <T>(path: string): Promise<T> =>
    JSON.parse(await readFile(path, "utf-8")) as T;
  const shortSimulationAccess = async (ownerId: string): Promise<boolean> => {
    try {
      const need = await featureRequirement("novel.simulate");
      if (need === null || need === "login") return true;
      const access = await loadMembershipSnapshot(ownerId);
      return !access.stale && featureAccessAllowed(need, access);
    } catch {
      return false;
    }
  };
  const runShortCreation = async (request: GeneralShortCreationRequest): Promise<void> => {
    const { ownerId, storyId, intent } = request;
    const controller = new AbortController();
    shortCreationRuns.set(storyId, controller);
    const fail = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[short-creation] ${storyId} failed: ${message}`);
      void withExecutionModel(ownerId, intent.model, () =>
        finishShortStory({ storyId, status: "failed", error: controller.signal.aborted ? "已停止" : message })
      ).catch(() => undefined);
    };
    try {
      await withExecutionModel(ownerId, intent.model, async () => {
        await createShortStory({ ownerUserId: ownerId, storyId, chapterCount: intent.chapters,
          charsPerChapter: intent.charsPerChapter, language: intent.language,
          direction: intent.direction, sessionId: request.sessionId });
        const progress = (message: string) => {
          controller.signal.throwIfAborted();
          void updateShortStoryProgress({ storyId, stage: shortCreationStageLabel(message) }).catch(() => undefined);
        };
        const currentConfig = await loadCurrentProjectConfig();
        const entry = await resolveConfiguredServiceEntry(root, intent.model.service);
        const resolved = await resolveGeneralModel(root, currentConfig, intent.model, entry);
        const pipeline = new PipelineRunner(await buildPipelineConfig({
          currentConfig, client: resolved.client, model: intent.model.model,
        }));
        const result = await runShortFictionProduction({
          projectRoot: root,
          direction: intent.direction,
          runtimes: {
            planner: pipeline.createAgentContext("short-outline"),
            outlineReview: pipeline.createAgentContext("short-outline-review"),
            writer: pipeline.createAgentContext("short-writer"),
            draftReview: pipeline.createAgentContext("short-draft-review"),
            revise: pipeline.createAgentContext("short-revise"),
            package: pipeline.createAgentContext("short-package"),
          },
          storyId,
          chapterCount: intent.chapters,
          charsPerChapter: intent.charsPerChapter,
          language: intent.language,
          cover: intent.cover,
          signal: controller.signal,
          onProgress: progress,
          ...(intent.simulate ? {
            preWriteSimulation: createShortSimulationHook({
              ownerId, storyId, signal: controller.signal, pipeline,
            }),
          } : {}),
        });
        // 标题/简介从最终产物回填：短篇行在管线定稿前只有方向可展示。
        const finalDir = join(root, "shorts", storyId, "final");
        const [draft, salesPackage] = await Promise.all([
          readJsonFile<Partial<ShortFictionBatchDraft>>(join(finalDir, "short-story.json")).catch(() => null),
          readJsonFile<Partial<ShortFictionSalesPackage>>(join(finalDir, "sales-package.json")).catch(() => null),
        ]);
        await finishShortStory({ storyId, status: "succeeded",
          title: salesPackage?.title || draft?.storyTitle || "",
          synopsis: salesPackage?.intro || "" });
        console.log(`[short-creation] ${storyId} succeeded (sim=${intent.simulate ? "yes" : "no"}, cover=${result.coverImagePath ?? `no: ${result.coverError ?? ""}`})`);
      });
    } catch (error) {
      fail(error);
    } finally {
      shortCreationRuns.delete(storyId);
    }
  };
  /**
   * 短篇推演钩子：大纲定稿后提取卡司（AgentCard 形状，内存投影不落库），
   * wonderwall 跑一场 SHORT_CREATION_ROUNDS 轮，发言摘要作为写手素材返回。
   * 卡司不足两人不跑（与长篇同名册哲学——一两个角色推不出东西）；引擎失败
   * 抛错中断（不吞），续跑凭 storyId 从大纲继续。
   */
  const createShortSimulationHook = (input: {
    readonly ownerId: string;
    readonly storyId: string;
    readonly signal: AbortSignal;
    readonly pipeline: PipelineRunner;
  }) => async (hookInput: { readonly direction: string; readonly outlineMarkdown: string }): Promise<string> => {
    const engine = await getTianyanEngine();
    const castAgent = new ShortFictionCastAgent(input.pipeline.createAgentContext("short-fiction-cast"));
    const cards = await castAgent.extractCast({
      direction: hookInput.direction,
      outlineMarkdown: hookInput.outlineMarkdown,
    });
    if (cards.length < 2) {
      console.warn(`[short-creation] ${input.storyId} cast too small (${cards.length}), skipping simulation`);
      return "";
    }
    const agentConfigs: Array<Record<string, unknown>> = cards.map((card, index) => ({ ...toSimulationConfig(card, index) }));
    // 引擎（wonderwall）要真实磁盘目录（每平台一个 SQLite + 轨迹），与长篇各阶段
    // 的 creationSimulationDir 同层；shorts/<id>/sim 下的 material.md 才是门面域。
    const simDir = join(dataDir(root), "tianyan-creation", "short", input.storyId);
    mkdirSync(simDir, { recursive: true });
    const runId = `short_${input.storyId}_${Date.now()}`;
    await beginTianyanRun({ runId, ownerUserId: input.ownerId, stage: "short" }).catch(() => undefined);
    const result = await engine.wonderwall.runSimulation({
      signal: input.signal,
      simulationId: runId,
      checkpointKey: createHash("sha256").update(hookInput.outlineMarkdown).digest("hex"),
      simulationDir: simDir,
      agentConfigs,
      simulationRequirement: `短篇剧情推演：按这份大纲推演冲突如何升级、角色各自怎么行动、哪里反转，产出正文可吸收的素材。${hookInput.direction.slice(0, 200)}`,
      simulationGuidance: hookInput.outlineMarkdown.slice(0, 3000),
      platforms: [STAGE_PLATFORMS.outline],
      roundsPerPlatform: SHORT_CREATION_ROUNDS,
    });
    await saveTianyanRun({ runId, status: result.success ? "completed" : "failed", runState: { stage: "short" } }).catch(() => undefined);
    if (!result.success) throw new Error(`世界模拟推演失败：${result.message}`);
    const trajPath = join(simDir, "trajectory.json");
    if (!existsSync(trajPath)) return "";
    const traj = JSON.parse(readFileSync(trajPath, "utf-8")) as { actions?: ReadonlyArray<Record<string, unknown>> };
    const speaking = speechesFromActions(traj.actions);
    if (!speaking.length) return "";
    const digest = await digestSimulationSpeech("short", `短篇剧情推演（${SHORT_CREATION_ROUNDS}轮·推演精华）`, speaking, { signal: input.signal });
    return digest.markdown;
  };
  const generalShortCreationTools = new GeneralShortCreationTools(generalAgentService.store, {
    authorize: async (ownerId, intent) => {
      const owner = await readUser(ownerId);
      if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "账号当前不可执行创作", 403);
      if (intent.simulate && !(await shortSimulationAccess(ownerId))) {
        throw new GeneralAgentError("MEMBER_REQUIRED", "世界模拟推演需要相应会员权益，请重新生成短篇意图卡后确认", 403);
      }
    },
    start: async request => {
      // 后台执行：工具回执立即返回，进度经 short_story 行由 observe 回填聊天。
      void runShortCreation(request).catch(() => undefined);
    },
    stop: async (_ownerId, storyId) => {
      shortCreationRuns.get(storyId)?.abort();
    },
  }, ownerId => shortSimulationAccess(ownerId));
  theaterGeneral = new GeneralTheaterService(generalAgentService.store, theaterOperations, async (ownerId, bookId, write) => {
    const role = await bookRole(bookId, ownerId).catch(() => null);
    if (role !== "owner" && role !== "co_creator" && (write || !await canSpectateBook(bookId, ownerId).catch(() => false))) {
      throw new GeneralAgentError("NOT_YOUR_BOOK", "这不是你的书。", 403);
    }
    if (write) {
      if ((await queryStrict("SELECT id FROM book_deletion WHERE slug=$1", [bookId])).length) throw new GeneralAgentError("BOOK_DELETING", "作品正在删除，请重试删除。", 409);
      await bookWorkspaceRuntime?.prepareWrite(bookId, currentIdentity());
      await assertBookExecutionWritable(bookId, true);
    }
  }, async input => {
    const selected = await resolveAgentLLM(root, await loadCurrentProjectConfig({ requireApiKey: false }), input.model.service, input.model.model, true);
    return { client: selected.client, streamingClient: { ...selected.client, stream: true }, model: input.model.model };
  }, root);
  generalAgentServices.set(app, generalAgentService);

  // 编剧室（多人共创 3b）：轮值主笔 + 闸门默许通过 / 表决。只对多写作者的书生效。
  const writersRoom = createWritersRoom({
    service: creationLoopRuntime.service,
    broadcast,
    afterConfirmed: (bookId, loopId, stepId, snapshot) => afterLoopConfirmed(bookId, loopId, stepId, snapshot),
    runAsUser: (userId, fn) => runAsUser(userId, fn),
    currentUserId: () => currentIdentity().userId,
    applyMerge: (review) => bookBranches.applyMerge(review),
    onTick: () => bookConsensus.tick(),
  });
  // 可选调用：测试里的创作循环替身没有这两个钩子。
  creationLoopRuntime.service.setGatePolicy?.(writersRoom.gatePolicy);
  WorkflowHarness.setReviewOverride?.(writersRoom.forceReview);
  registerWritersRoomRoutes(app, writersRoom, broadcast);
  writersRooms.set(app, writersRoom);
  writersRoomOf = writersRoom;

  // 支线（多人共创 3c）：从正史最新章拉支线、快进并入正史（走编剧室评审）。
  const bookBranches = createBookBranches({
    persistence: () => getBookPersistence(),
    saveBookConfig: (config) => state.saveBookConfig(String(config.id), config as unknown as BookConfig),
    adopt: (bookId, options) => adoptBook(creationLoopRuntime.service, broadcast, (id, loop) => persistCreationLoop(id, loop), bookId, options),
    upsertAgents: (bookId, cards, source) => upsertAgents(bookId, cards, source),
    syncNarrativeMemory: (bookId, chapter) => syncNarrativeMemoryForBook(bookId, chapter),
    ensureGraph: async (bookId, title) => {
      const engine = await getTianyanEngine(bookId);
      const graphId = await engine.graphBuilder.createGraph(`novel-${bookId}`, { graphId: bookId, bookId });
      await engine.graphBuilder.createRootNode(graphId, { name: title, attributes: {} });
    },
    broadcast,
  });
  registerBookBranchRoutes(app, bookBranches);
  if (Boolean(process.env.SKOOB_AGENT_PREVIEW_ORIGIN) !== Boolean(process.env.SKOOB_AGENT_APP_ORIGIN)) {
    throw new Error("SKOOB_AGENT_PREVIEW_ORIGIN and SKOOB_AGENT_APP_ORIGIN must be configured together");
  }
  const generalPreviewService = process.env.SKOOB_AGENT_PREVIEW_ORIGIN && process.env.SKOOB_AGENT_APP_ORIGIN
    ? new GeneralPreviewService(requirePool(), generalAgentService.artifacts, generalWorkspaceTools?.checkpoints, {
      previewOrigin: process.env.SKOOB_AGENT_PREVIEW_ORIGIN, applicationOrigin: process.env.SKOOB_AGENT_APP_ORIGIN,
    }, generalRunningPreviews) : undefined;
  if (generalPreviewService) generalPreviewServices.set(app, generalPreviewService);
  app.route("/", createPiSoulRoutes(generalAgentService.soul));
  app.route("/", createGeneralAgentRoutes({ store: generalAgentService.store, events: generalAgentService.events, attachments: generalAgentService.attachments,
    submitMessage: (ownerId, input) => generalAgentService.soul.submit(ownerId, input),
    workTeams: workTeams.store,
    interactions: { book: bookInteraction,
      ...(overrides.tianwangRuntime ? { source: createSourceInteraction(generalAgentService.store,overrides.tianwangRuntime) } : {}) },
    prepareSession: (ownerId, sessionId) => promoteLegacyBookSession(generalAgentService.store, root, ownerId, sessionId),
    prepareConversation: (ownerId, binding, preferredSessionId) => binding.kind === "book"
      ? prepareLegacyBookConversation(generalAgentService.store, root, ownerId, binding.id, preferredSessionId)
      : Promise.resolve(undefined),
    conversation: (ownerId, sourceId) => generalNovelTools!.conversation(ownerId, sourceId),
    theaterConversation: (ownerId, bookId, sessionUid) => theaterGeneral.conversation(ownerId, bookId, sessionUid),
    authorizeDomainInput: async (ownerId, input) => {
      if (input.theater) return theaterGeneral.authorizeInput(ownerId, input);
      if (input.binding?.kind === "book") {
        if (!await canWriteBook(input.binding.id, ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "作品不存在或不可编辑", 404);
        return true;
      }
      const original = (await requirePool().query<{ session_kind: string }>("SELECT session_kind FROM agent_session WHERE slug=$1 AND owner_user_id=$2", [input.sessionId, ownerId])).rows[0];
      return original?.session_kind === "book-create";
    },
    // 流派/模板 chip 召唤闸：与老链路 /agent 同语义（agents.summon 会员权益，自有智能体模板豁免）。
    summonGate: async (c, refs) => {
      const kinds = new Set(refs.map(ref => ref.kind));
      if (!kinds.has("genre") && !kinds.has("template")) return null;
      if (kinds.has("template")) {
        const templateRefs = refs.filter(ref => ref.kind === "template");
        const owns = await Promise.all(templateRefs.map(ref => ownsAgentAsset(ref.id)));
        if (!kinds.has("genre") && owns.every(Boolean)) return null;
      }
      if (await featureAllowedForRequest(c, "agents.summon")) return null;
      return c.json({ error: { code: "MEMBER_REQUIRED", message: "专家团召唤是会员权益：流派与拆书专家团开通会员后可召唤，自己书长出来的专家团不受限。" } }, 403);
    },
    artifacts: generalAgentService.artifacts, skills: generalAgentService.skills, previews: generalPreviewService, notify: generalAgentService.notify }));

  return app;
}

// --- Standalone runner ---

export async function startStudioServer(
  root: string,
  port = 4579,
  options?: { readonly staticDir?: string },
): Promise<void> {
  const config = await loadProjectConfig(root, { consumer: "studio", requireApiKey: false });
  // 热榜运行时先建:共享 HotboardService(TTL 缓存)给采集管线与热榜页,后台定时封榜;
  // 订阅开关(唯一配置源,存 Postgres 的 hotboard_board_subscription)由此注入采集管线。
  const hotboardRuntime = createStudioHotboardRuntime({ projectRoot: root });
  const tianmoRuntime = await createStudioTianmoRuntime({
    projectRoot: root,
    hotboard: {
      service: hotboardRuntime.service,
      listSubscriptions: () => listHotboardSubscriptions(),
    },
    loadConfig: () => loadProjectConfig(root, { consumer: "studio", requireApiKey: false }),
    async saveConfig(nextConfig) {
      const configPath = join(root, "skoob.json");
      const temporaryPath = `${configPath}.${randomUUID()}.tmp`;
      await writeFile(temporaryPath, JSON.stringify(nextConfig, null, 2), "utf-8");
      await rename(temporaryPath, configPath);
    },
    /*
     * 虚构化智能体**首次真用时才建**，不在启动时建。
     *
     * 原来这里启动就 `requireApiKey: true` 去解析配置——于是整个服务的启动
     * 挂在「平台有没有配一把 LLM key」上。多用户下这个前提不成立：模型和密钥
     * 都是按人的，启动那一刻没有任何请求，也就没有「谁的 key」可谈。
     * 结果就是把个人配置从 skoob.json 里清掉之后，服务直接起不来。
     *
     * 懒建之后，解析发生在**真正要跑的那一刻**——那时在请求里，
     * 拿得到这个人的服务商与模型。没配的话报错也发生在那一刻，指向明确。
     */
    async createFictionalizer(currentConfig) {
      void currentConfig;
      let agent: TianmoFictionalizerLLMAgent | null = null;
      return new TianmoFictionalizer({
        async generate(request) {
          if (!agent) {
            const configured = await loadProjectConfig(root, { consumer: "studio", requireApiKey: true });
            agent = new TianmoFictionalizerLLMAgent({
              client: createLLMClient(configured.llm),
              model: configured.llm.model,
              projectRoot: root,
            });
          }
          return agent.generate(request);
        },
      });
    },
    // ④ 采集→智能体库 + 灵感库 RAG:seed 产出的现实人物/机构 → 全局库;
    // 种子(双层:剧情+书名简介) → 灵感模板库(复用天王 chunkStore 向量+全文基建)。
    async onSeedGenerated(seed) {
      try {
        for (const entity of seed.entityAnalysis?.detectedEntities ?? []) {
          if (entity.kind !== "person" && entity.kind !== "organization") continue;
          // Phase 2.5：采集到的公共卡直接进 PG 名册（原来写 character-cards.db）。
          void upsertAgent({
            name: entity.name,
            origin: "tianmo",
            kind: entity.kind === "organization" ? "organization" : "character",
            bio: (entity.evidence ?? []).map((e) => e.excerpt).join("; ").slice(0, 500),
            // 打标:机构→势力代表型粗标;人物留空(天衍分类器细分,页面可编辑);题材标签随种子流派。
            ...(entity.kind === "organization" ? { agentType: "faction_leader" } : {}),
            ...(typeof seed.genre === "string" && seed.genre.trim()
              ? { flowTags: seed.genre.split(/[\/、,，]/).map((g) => g.trim()).filter(Boolean) }
              : {}),
            fromTemplate: `天魔采集:${seed.sourceClusterId ?? seed.id}`,
            status: "draft",
          }).catch(() => undefined);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[tianmo] character card backfill skipped: ${message}`);
      }
      // 灵感库 RAG 入库:种子双层产物(剧情/书名/简介)→ 按流派分集合(复用天王 chunkStore)。
      try {
        const collectionKey = `collection:tianmo-inspirations:${String(seed.genre ?? "default")}`;
        const titleCandidates = Array.isArray(seed.titleCandidates) && seed.titleCandidates.length > 0
          ? seed.titleCandidates
          : [String(seed.premise ?? seed.id).slice(0, 20)];
        void standaloneRetrieval.indexCollection(collectionKey, [{
          id: seed.id,
          title: titleCandidates[0],
          text: [seed.premise, seed.synopsis, seed.incitingIncident].filter(Boolean).join("\n"),
          assetType: "inspiration",
          summary: seed.synopsis ?? seed.premise,
        }]).catch((error) => {
          console.warn(`[tianmo] inspiration RAG index skipped: ${error instanceof Error ? error.message : String(error)}`);
        });
      } catch {
        // RAG 入库失败不阻塞。
      }
      // 画像库 RAG 入库:全量画像卡(人物/势力/器物…)→ 画像集合(跨书检索复用)。
      try {
        // Phase 2.5：画像 RAG 索引改读 PG 名册（原来读 character-cards.db，
        // 那里只有采集来的公共卡，天衍为每本书生成的画像根本没进过这个索引）。
        const cards = (await listAgents({ limit: 1000 }).catch(() => [])).map(toCharacterCard);
        if (cards.length > 0) {
          void standaloneRetrieval.indexCollection("collection:agent-portraits", cards.map((card) => ({
            id: card.id,
            title: card.name,
            text: [card.persona, card.bio, (card.tags ?? []).join("、"), card.agentType ?? ""].filter(Boolean).join("\n"),
            assetType: "agent-portrait",
            summary: card.bio ?? card.persona ?? card.name,
            entityKind: card.kind,
            agentType: card.agentType,
            genre: (card.tags ?? []).join(","),
          }))).catch((error) => {
            console.warn(`[tianmo] portrait RAG index skipped: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
      } catch {
        // 画像入库失败不阻塞。
      }
    },
    onError(error, runId) {
      // 避免 console.error 直接打印异常对象触发 Node util.inspect 二次崩溃
      // (部分 Error 携带特殊 enumerable 属性时 Node 会抛 "Cannot read properties of undefined")。
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      console.error(`[tianmo] Run ${runId} failed: ${reason}`);
    },
  });
  // 天王混合检索(集合入库/检索——灵感库 RAG/画像库共用的 chunkStore 基建)。
  const standaloneRetrieval = createTianwangRetrieval(process.env);
  // startStudioServer 本地懒加载天衍引擎(与 createStudioServer 的 getTianyanEngine 同模式)。
  let standaloneEngine: TianyanEngine | null = null;
  const getStandaloneEngine = async (): Promise<TianyanEngine> => {
    if (standaloneEngine) return standaloneEngine;
    /*
     * requireApiKey=false：这个引擎是"图库干活"的工作台（图谱读写、兜底读），
     * 模型网关只是满足装配形状——真正生成走各自路径解析的客户端。
     * 强制要 Key 会让本机没配模型时连图谱读都建不起来（0926 图谱总览空图根因之一）。
     */
    const engineConfig = await loadProjectConfig(root, { requireApiKey: false });
    const llm = await createStudioLlmGateway({ projectRoot: root, config: engineConfig.llm });
    const rawNeo4jUri = process.env.SKOOB_NEO4J_URI
      ?? process.env.NEO4J_URI
      ?? (engineConfig.neo4j as { uri?: string } | undefined)?.uri
      ?? "bolt://127.0.0.1:7687";
    const neo4jUri = rawNeo4jUri.replace(/^bolt:\/\/localhost(?=:|\/|$)/, "bolt://127.0.0.1");
    standaloneEngine = createTianyanEngine({
      llm,
      neo4j: {
        uri: neo4jUri,
        user: process.env.SKOOB_NEO4J_USER ?? process.env.NEO4J_USER ?? (engineConfig.neo4j as { user?: string } | undefined)?.user ?? "neo4j",
        password: process.env.SKOOB_NEO4J_PASSWORD ?? process.env.NEO4J_PASSWORD ?? (engineConfig.neo4j as { password?: string } | undefined)?.password ?? "",
      },
      runsRoot: join(dataDir(root), "tianyan-runs"),
    });
    return standaloneEngine;
  };
  // 装配图谱读兜底槽（见模块顶部 tianyanReadFallbackEngine 注释）。
  tianyanReadFallbackEngine = () => getStandaloneEngine();
  /**
   * 数据库自检 —— Postgres 现在是**硬依赖**（智能体名册、聊天消息、工作流事件
   * 都在里面）。连不上或有迁移没跑，就在这里干脆地失败并说明怎么修；
   * 半死不活地起来、然后在某个功能里崩一句 `relation "..." does not exist`，
   * 排查成本高得多。
   *
   * 只检查不自动迁移：自动迁移会让「谁在什么时候改了生产 schema」不可追。
   */
  await assertDatabaseReady(requirePool());

  /*
   * 把游玩世界图接到 Postgres。
   *
   * core 的主 barrel 不 import `db/`（那会把 pg 驱动拉进每个 import 它的地方），
   * 所以真实现只能在这儿接。**少了这一行，玩家的世界只活在进程内存里** ——
   * core 的默认实现是内存版，语义诚实但不留痕。
   */
  setPlayGraphPersistence({
    read: async (worldId, runId) => await readPlayGraph(worldId, runId) as never,
    write: (worldId, runId, snapshot) => writePlayGraph(worldId, runId, snapshot as never),
  });

  /*
   * 书的持久化：PG（元数据 + 章节索引）+ 对象存储（正文与设定文档）。
   *
   * **少了这一行，书就只活在进程内存里** —— core 的默认实现是内存版。
   * 与上面 play-graph 同一个理由：core 主 barrel 不 import db/。
   */
  setBookPersistence(createBookPersistence());

  /**
   * 建工作流事件表（幂等）。
   *
   * 事件日志是工作流的唯一事实来源，进程起来时表必须已经在 —— 交给运维手动
   * 跑迁移的话，漏一次的表现是「拆书任务凭空消失」，而不是一条清楚的报错。
   */
  await new PgWorkflowEventStore({ pool: requirePool() }).migrate();

  /**
   * 拆书专家团同步进库（幂等）。
   *
   * 定义源在 core 的 `tianwang/masters.ts`——那里是可执行、可单测的；
   * 这里把它投影到 PG，让前端能展示「这一关归哪位师傅、它的规则与边界是什么」，
   * 并让运行时把进度与失败挂到具体某位师傅身上。
   * 同步失败不拦启动：专家团是展示与归属信息，拆书本身的门禁在代码里。
   */
  /**
   * 拆书受控词表同步进库（幂等，只补不覆盖）+ 刷新进程内快照。
   *
   * 关系/实体类型是平台会持续新增的资产（拆宫斗要「份位」、拆仙侠要「道侣」），
   * 以前锁在 `masters.ts` 的 TS 常量里，加一类要发一次版。现在代码常量降级为
   * 种子，运行时只认库——跟内置技能、拆书专家团同一路数。
   *
   * 种子失败不拦启动：读不到库时归一会回落内置种子，拆书照跑，只是新增的类型
   * 这一轮不生效。
   */
  await seedVocabulary()
    .then(async (n) => {
      if (n) console.log(`[拆书·词表] 受控类型已入库：${n} 条`);
      const v = await refreshVocabulary();
      console.log(`[拆书·词表] 当前词表来自 ${v.source}：关系 ${v.relations.length} 类、实体 ${v.entities.length} 类`);
    })
    .catch((error: unknown) => {
      console.warn(`[拆书·词表] 入库跳过，本轮用内置种子：${(error as Error).message}`);
    });

  await seedDeconstructionMasters()
    .then((n) => { if (n) console.log(`[tianwang] 拆书专家团已入库：${n} 位`); })
    .catch((error: unknown) => {
      console.warn(`[tianwang] 专家团入库跳过：${(error as Error).message}`);
    });

  /*
   * 平台工具团（六师创作团/拆书专家团）登记进资产表（幂等，已存在不重复登记）。
   *
   * 作品专家团（type='book'）与平台工具团（type='team', team_kind='builtin'）
   * 从此在数据层就是两类资产——前端「作品专家团 / 平台专家团」两个 tab
   * 各有其据，不靠名字猜。
   */
  await seedBuiltinExpertTeams()
    .then((n) => { if (n) console.log(`[tianwang] 平台工具团已登记：${n} 支`); })
    .catch((error: unknown) => {
      console.warn(`[tianwang] 平台工具团登记跳过：${(error as Error).message}`);
    });

  if (process.env.SKOOB_SEED_PLATFORM_LIBRARY === "1") {
    await seedPredefinedBounties()
      .then(n => { if (n) console.log(`[tianwang] 预制书奖励任务已登记：${n} 本`); })
      .catch((error: unknown) => {
        console.warn(`[tianwang] 预制书奖励任务登记失败：${(error as Error).message}`);
      });
  }

  // 存量书的作品专家团资产补登（幂等；召唤链路的"关联属性"由此落地）。
  await backfillBookExpertTeamAssets()
    .then((n) => { if (n) console.log(`[tianwang] 作品专家团资产补登：${n} 本`); })
    .catch((error: unknown) => {
      console.warn(`[tianwang] 作品专家团补登跳过：${(error as Error).message}`);
    });

  // 内置源只是启动同步：同源文件与显式元数据未变时保持既有头版。
  await (async () => {
    let changed = 0;
    for (const skill of BUILTIN_CAPABILITY_SKILLS) {
      if (skill.id === "strategist-romance") {
        if (await installGoutoujunshiPackage()) changed += 1;
        continue;
      }
      const synced = await syncBuiltinCapability({
        id: skill.id, title: skill.name, summary: skill.description,
        catalogGroup: skillCatalogGroup(skill), creationDomains: skill.creationDomains,
        applicationScenes: skill.applicationScenes, outputModalities: skill.outputModalities, presentation: skill.presentation,
        files: [{ path: "SKILL.md", content: serializeGraphSkill(skill) }],
      });
      if (synced.changed) changed += 1;
    }
    changed += await installCreationExpertSkillLibrary();
    console.log(`[skills] 内置技能同步完成：${changed} 个变更`);
  })().catch((error: unknown) => {
    console.warn(`[skills] 内置技能入库跳过：${(error as Error).message}`);
  });

  await syncBuiltinCreativeStyles().then(result => {
    if (result.enabled && result.created) console.log(`[creative-styles] 内置风格初始化：${result.created} 项新增，${result.reused} 项沿用`);
  }).catch((error: unknown) => {
    console.warn(`[creative-styles] 内置风格初始化失败：${(error as Error).message}`);
  });

  // 资产启动缓存：注册表 + 内容全量进内存（死数据读内存，写后刷新）。
  await loadAssetCache().catch((error: unknown) => {
    console.warn(`[asset-cache] 启动加载失败：${(error as Error).message}`);
  });

  let deconstructionExpertTeams:GeneralWorkTeams|undefined;
  let tianwangRuntime: Awaited<ReturnType<typeof createStudioTianwangRuntime>> = null as never;
  tianwangRuntime = await createStudioTianwangRuntime({
    projectRoot: root,
    loadConfig: () => loadProjectConfig(root, { consumer: "studio", requireApiKey: false }),
    runAsSourceOwner: async (sourceId, run) => {
      const source = await readSourceRow(sourceId);
      if (source?.ownerUserId) return runAsUser(source.ownerUserId, run);
      if (sourceId.startsWith("general-")) throw new GeneralAgentError("EXECUTION_CONTEXT_MISSING", "拆书缺少所属用户，不能使用默认身份续跑");
      return run();
    },
    runAsBookOwner: async (bookId, run) => {
      const owner = await bookOwnerId(bookId);
      if (!owner) throw new Error(`创作任务无法恢复：作品 ${bookId} 缺少所属用户。`);
      return runAsUser(owner, run);
    },
    resolveCreationLLM: async (bookId) => {
      const resolved = await resolveCreationLLM(root, await loadProjectConfig(root, { consumer: "studio", requireApiKey: false }));
      return { client: resolved.client, model: resolved.model.id };
    },
    resolveDeconstructionExpert: async ({ownerId,slug,title,runId,stage})=>{
      const teams=deconstructionExpertTeams,role=DECONSTRUCTION_STAGE_TO_EXPERT_ROLE[stage];
      if(!teams || !role) return undefined;
      const taskId=`deconstruction:${slug}:${runId}:${stage}`;
      const bot=await teams.ensureExpertBotContext(ownerId,"deconstruction",role,{query:`拆书《${title}》 ${stage}`,taskId});
      if(!bot) return undefined;
      let recorded=false;
      return {prompt:bot.prompt,onDelivered:()=>{
        if(recorded) return;
        recorded=true;
        void teams.recordExpertBotLearning(ownerId,"deconstruction",role,{taskId,agentUid:bot.uid,
          title:`拆书《${title}》`,summary:`在 ${stage} 阶段提交了通过结构检查的原文分析。`}).catch(()=>undefined);
      }};
    },
    /**
     * 七师流水线要的裸图谱端口。
     *
     * 懒加载：引擎本身按需创建，没在拆书时不该为它连一次 Neo4j。
     * `engine.neo4j` 就是 Neo4jService，executeWrite/executeRead 正好对上。
     */
    getGraph: async () => (await getStandaloneEngine()).neo4j,
    /** 发布 skill：返回带上的专家数，验收师的门禁要数它。 */
    /**
     * 发布后的库内登记。发布本身已移进 deconstruction-run（从图谱装配，
     * publishUnifiedBookSkill 落盘）——这里只做 Skill 镜像入图谱资产库，
     * 并按**真实 skillId**（novel-source-…）回读计数，不再用 slug 猜路径。
     */
    publishDeconstructionSkill: async ({ slug, graphId }) => {
      const engine = await getStandaloneEngine();
      await registerDeconstructionAssets(engine.graphBuilder, root);
      // 专家团在图谱里（skill 只是入口，不存成员），按 graph_id 数。
      const rows = await engine.neo4j.executeRead<{ n: { toNumber(): number } | number }>(
        `MATCH (:Graph {graph_id:$graphId})-[:HAS_ENTITY]->(e:Entity) RETURN count(e) AS n`, { graphId: graphId ?? slug });
      const n = rows[0]?.n;
      return typeof n === "number" ? n : n?.toNumber() ?? 0;
    },
    /** 模板登记 + 母本入对象存储。两处外部存储没配就安全降级，不拦拆书。 */
    registerDeconstructionAsset: async ({ slug, skillId }) => {
      // 专家团计数从图谱数——不传回调时登记行会写「专家团=0 位」，
      // 模板库列表跟着显示 0，看起来像拆坏了，其实只是没数。
      const engineForCount = await getStandaloneEngine();
      await persistDeconstructionRecord(root, { id: skillId ?? slug }, async (graphId) => {
        const rows = await engineForCount.neo4j.executeRead<{ n: { toNumber(): number } }>(
          `MATCH (:Graph {graph_id: $graphId})-[:HAS_ENTITY]->(e:Entity)
           WHERE e.persona IS NOT NULL AND e.persona <> '' RETURN count(e) AS n`,
          { graphId },
        );
        return rows[0]?.n?.toNumber?.() ?? 0;
      }).catch((error: unknown) => {
        console.warn(`[拆书] ${slug} 资产登记跳过：${(error as Error).message}`);
      });
    },
    onError(error, workflowId) {
      /**
       * 只打印消息，不把错误对象整个交给 console。
       *
       * Node 的 inspect 在格式化某些对象时会自己抛（属性描述符异常的 Proxy、
       * 带古怪 getter 的 SDK 错误）——实测一次拆书失败的日志把**整个服务进程**
       * 打崩了：`TypeError: Cannot read properties of undefined (reading 'value')`
       * at formatProperty。记日志绝不该有能力搞掉进程。
       */
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[tianwang] Workflow ${workflowId} failed: ${message}`);
    },
    // 统一体系 B1/B2:所有七步入口(含天魔 seed create-book / 通用 creation-loops)
    // 启动前先跑天衍流水线,并装配 planCycle/enhanceGraph/reviseChapter 钩子,
    // 与聊天 create_book 分支行为一致。
    tianyanPipeline: {
      async runInitialPipeline({ seedText, requirement }) {
        const engine = await getStandaloneEngine();
        const pipeline = await engine.creation.runInitialPipeline({
          seedText,
          requirement,
          rounds: TIANYAN_ROUNDS.baseSimulationRounds,
          platforms: ["twitter"],
        });
        return {
          simDir: pipeline.simDir,
          graphId: pipeline.graphId,
          simulationId: pipeline.simulationId,
        };
      },
      planCycle: async (input) => {
        const engine = await getStandaloneEngine();
        return engine.creation.planCycle(input);
      },
      enhanceGraph: async ({ graphId, text }) => {
        const engine = await getStandaloneEngine();
        await engine.creation.enhanceGraph({ graphId, text });
      },
    },
    // 拆书完成即落图谱(写书=拆书同一套):graphPort 注入 graphBuilder.upsertBook。
    graphPort: {
      upsertBook: async (bookData) => {
        const engine = await getStandaloneEngine();
        await engine.graphBuilder.upsertBook(bookData);
      },
    },
    // 拆书 skill 发布成功 → 即时注册图谱资产(Skill 镜像 + 拆书设定),免等重启:
    // 拆完立刻在天王模板库显示「已拆解·可上传」。registerDeconstructionAssets 幂等。
    // 每次启动、续跑、补档重新解析执行模型；检查点与历史模型只用于进度和审计。
    // 七师、档案生成与天梯提炼共用此入口，与写作使用同一选择规则。
    resolveLLM: async (sourceId) => {
      if (sourceId?.startsWith("general-")) {
        const source = await readSourceRow(sourceId);
        const owner = source?.ownerUserId ? await readUser(source.ownerUserId) : null;
        if (!owner || owner.status !== "active") throw new GeneralAgentError("ACCOUNT_UNAVAILABLE", "拆书所属账号当前不可执行任务", 403);
      }
      const cfg = await loadProjectConfig(root, { consumer: "studio", requireApiKey: false });
      const resolved = await resolveCreationLLM(root, cfg);
      return { client: resolved.client, model: resolved.model.id };
    },
    /**
     * 拆书开工 → 立模板户口（PG），书目立刻可见（「拆书中 · 入库师」）。
     *
     * 两种入口都走 {@link beginDeconstruction}：
     *   - 书目里已有（211 本预置书单之一，待拆书）→ 原地进状态机，
     *     分类/悬赏/热度都保留；
     *   - 库里没有（用户自己传的）→ 新增一行，跳过 pending 直接进「拆书中」，
     *     因为它不是"等着谁来拆"，它已经在拆了。
     *
     * **写不进去就抛**，不再 `.catch(() => false)` 然后打一行
     * 「拆书继续，可稍后补登记」——PG 是状态的唯一事实源，写不进去意味着
     * 这次拆书对所有人都不可见，却照样烧几个小时的模型开销。
     */
    onDeconstructionStarted: async (book) => {
      if (!isDeconstructionStateEnabled()) {
        throw new Error("未配置 Postgres：拆书状态无处记录，拒绝开工。");
      }
      // 谁触发的这次拆书 —— 从请求身份取（引擎回调拿不到 c，走异步链路）。
      const identity = currentIdentity();
      const state = await beginDeconstruction({
        slug: book.slug,
        title: book.title,
        ...(book.author ? { author: book.author } : {}),
        ...(identity.userId ? { uploadedBy: identity.userId } : {}),
        ...(book.chapterCount ? { chapterCount: book.chapterCount } : {}),
      });
      console.log(
        `[tianwang] 拆书开工：《${book.title}》→ ${state.masterName ?? state.stage}`
        + `（${state.stageTotal} 章，模板 asset=${state.assetId ?? "?"}）`,
      );
    },
  });
  // 天魔脑洞消费者：采集落库后发布事件，脑洞生成自动跟进。
  // ⚠️ 必须在 runtime.start() 之前注册——首轮封榜采集在 start() 里就会发布事件，
  // 注册晚了首轮事件没人接（曾因此启动当天永远出不了卡）。
  // 手动补数走 POST /api/v1/tianmo/brainstorm/batch/run（admin）。
  // LLM/生图都以**平台属主**（最早注册的用户）身份跑：后台任务没有请求身份，
  // 不挂 runAsUser 就只能拿到平台占位配置（example.invalid），永远连不上。
  if (!isLocalRuntime() && runsPlatformWork()) setupTianmoBrainstormConsumer({
    buildLLM: async () => {
      // 模型调度器 owner 档（统一组件治理 P2-1：原内联属主骨架已收编）。
      const { resolveCallerLLM } = await import("./llm/model-resolver.js");
      const resolved = await resolveCallerLLM({
        projectRoot: root,
        identity: "owner",
        missingConfigMessage: "平台属主未配置可用的模型服务/Key（设置 → 模型配置），脑洞卡无法生成。",
        onDiagnose: (info) => console.warn(
          `[brainstorm:buildLLM] 解析失败诊断：owner=${info.owner ?? "?"} selection=${info.selectionService ?? "null"}`
          + ` service=${info.service} model=${info.model} apiKey=${info.hasApiKey ? "有" : "无"}`,
        ),
      });
      return { model: resolved.model, provider: resolved.service, usage: () => resolved.usages, complete: resolved.complete };
    },
    // 卡面插画：复用封面生图管线（设置页「AI生图」路由同一套），落 covers/brainstorm/，
    // 走 /cards/:cardId/image 匿名直链（图文轨道，用户裁决 2026-09-09）。
    // 提示词 = 策略的 image_prompt 模板（入库可编辑，占位符 {title}/{genre}/{synopsis}）
    //          + 平台级质量尾缀（platform_config brainstorm.illustration_quality，入库可改）。
    generateIllustration: async (input: { cardId: string; title: string; genre: string; strategyId?: string | null; synopsis?: string | null }) => {
      const owner = await platformOwnerId();
      return generateBrainstormCover(root, owner, input);
    },
    onError: (error, stage) => console.warn(`[brainstorm:${stage}]`, error.message),
  });

  const app = createStudioServer(config, root, { tianmoRuntime, hotboardRuntime, tianwangRuntime });
  deconstructionExpertTeams=expertTeamsByApp.get(app);
  const profileInvalidation = startProfileCacheInvalidation({ pool: requirePool() });
  const profileRedis = process.env.SKOOB_PROFILE_REDIS_URL
    ? createProfileRedisCache({ url: process.env.SKOOB_PROFILE_REDIS_URL, namespace: profileDataSourceNamespace() })
    : undefined;
  if (profileRedis) void profileRedis.connect();
  const closeProfileCache = () => { profileInvalidation.close(); return profileRedis?.close(); };
  const background = runsBackgroundWork();
  const taskScheduler = new StudioTaskScheduler();
  if (background) {
    taskScheduler.register("writing-and-deconstruction", () => tianwangRuntime.poll?.() ?? tianwangRuntime.tick());
    generalAgentServices.get(app)?.start(taskScheduler);
    taskScheduler.start();
    memoryMaintenance.get(app)?.worker?.start();
    writersRooms.get(app)?.start();
  }
  // 本地客户端只有一个后端进程，不需要跨实例中继；扫榜、评测、脑洞由云端出数据，本机不采集。
  const localRuntime = isLocalRuntime();
  if (!localRuntime) {
    bookEventRelay = new BookEventRelay(requirePool());
    void bookEventRelay.start(deliverLocally).catch(() => undefined);
  }
  // Background collection must not delay the API listening socket.
  if (background && !localRuntime && runsPlatformWork()) void Promise.all([tianmoRuntime.start(), hotboardRuntime.start()])
    .catch((error: unknown) => console.error("[studio] background worker startup failed:", error instanceof Error ? error.message : String(error)));

  /*
   * 接手没拆完的书。
   *
   * 拆书是后台任务：进程一挂就没人推了，而库里状态仍是 in_progress ——
   * 前端显示「运行中」，实际永远不会完成（实测有本书这样停了 2.7 天，
   * 只有手动点「续跑」才动）。状态本身是可恢复的（已完成的章不重做），
   * 所以起来时把它们捡回来。
   *
   * 逐个串行：每本都会拉起自己的后台链路，一次全推起来只会互相抢模型配额。
   * 单本失败不影响其余 —— 它自己的失败会记在 book_catalog 上。
   */
  if (background) void (async () => {
    const resumable = await listResumableDeconstructions().catch(() => []);
    for (const slug of resumable) {
      try {
        await tianwangRuntime.resumeDeconstruction(slug, { background: true });
        console.log(`[tianwang] 接手未完成的拆书：${slug}`);
      } catch (error) {
        console.warn(`[tianwang] 接手拆书失败（${slug}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();

  /**
   * 优雅关闭 —— 释放 lease，让重启后能立刻接手正在跑的工作流。
   *
   * `close()` 一直存在，但**没有任何地方调它**：进程被 kill 时 lease 直接泄漏，
   * 新进程要等 5 分钟自然过期，期间 worker 每轮都撞
   * "is leased by another worker"。拆书要跑几小时，中途重启一次就卡住。
   *
   * once + 幂等：SIGINT/SIGTERM 可能连着来，close() 内部有 closed 标志。
   */
  let shuttingDown = false;
  const gracefulShutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    taskScheduler.stop();
    console.log(`[studio] ${signal} 收到，正在释放工作流 lease…`);
    writersRooms.get(app)?.stop();
    clientSyncRetryStops.get(app)?.();
    bookEventRelay?.close();
    void closeProfileCache();
    void Promise.allSettled([
      generalAgentServices.get(app)?.stop(),
      nativeRunnerServices.get(app)?.close(),
      delegationServices.get(app)?.stop(),
      memoryMaintenance.get(app)?.close(),
      tianwangRuntime.close(),
      tianmoRuntime.close?.(),
      hotboardRuntime.close?.(),
    ]).finally(() => void stopLocalRuntime().finally(() => process.exit(0)));
    // 原生子进程有 10 秒退出/强杀宽限，父服务必须等到它清理结束。
    setTimeout(() => process.exit(0), 15_000).unref();
  };
  process.once("SIGINT", () => gracefulShutdown("SIGINT"));
  process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));



  // 引擎云 API(付费,Bearer API Key):配置了 SKOOB_ENGINE_API_KEYS 才启用。
  // 端点契约与 @skoob/engine-contracts 的 Remote adapter 一一对应。
  const engineApiKeys = (process.env.SKOOB_ENGINE_API_KEYS ?? "")
    .split(",").map((key) => key.trim()).filter(Boolean);
  if (engineApiKeys.length > 0) {
    const { createEngineCloudApi } = await import("./engine-cloud-api.js");
    const { createLocalTianwangClient, createLocalTianmoHotboard } = await import("./engine-local-adapters.js");
    const localTianwang = createLocalTianwangClient({ projectRoot: root });
    app.route("/", createEngineCloudApi({
      apiKeys: engineApiKeys,
      tianwang: localTianwang,
      tianyan: {
        async runInitialPipeline(input) {
          const engine = await getStandaloneEngine();
          const pipeline = await engine.creation.runInitialPipeline({
            ...input,
            rounds: TIANYAN_ROUNDS.baseSimulationRounds,
            platforms: ["twitter"],
          });
          return { simDir: pipeline.simDir, graphId: pipeline.graphId, simulationId: pipeline.simulationId };
        },
        planCycle: async (input) => {
          const engine = await getStandaloneEngine();
          return engine.creation.planCycle(input);
        },
        enhanceGraph: async (input) => {
          const engine = await getStandaloneEngine();
          await engine.creation.enhanceGraph(input);
        },
      },
      tianmo: createLocalTianmoHotboard(hotboardRuntime.service),
      meter(event) {
        console.log(`[engine-api] ${event.apiKeyId} ${event.method} ${event.path}`);
      },
    }));
    console.log("[engine-api] cloud engine API enabled (Bearer auth)");
  }


  // Serve the current Web build after API routes, including master SEO snapshots.
  if (options?.staticDir) {
    const { registerWebStatic } = await import("./web-static.js");
    await registerWebStatic(app, options.staticDir);
  }

  // 模型思考平台开关:从 platform_config 同步到 core(默认关)。
  startModelThinkingSettingSync();
  startSimulationSettingSync();
  // 模型调用日志:每次物理请求一行(节点/用户/步骤/用量),异步写入,失败不影响调用。
  {
    const { getPool, insertLlmCallLog } = await import("@skoob/core/db");
    if (getPool()) {
      // 归属优先级：调用链显式传入（后台任务可带）→ 当前请求身份 → null。
      setLlmCallSink((record) => insertLlmCallLog({ ...record, ownerUserId: record.ownerUserId ?? currentIdentity().userId ?? null }));
    }
  }
  if (studioProcessRole() === "worker") {
    // Background timers are intentionally unref'd for embedded use. A dedicated
    // execution host lives until its existing signal-driven shutdown completes.
    setInterval(() => {}, 60_000);
    console.log("[studio] Background worker ready; HTTP listener disabled");
    return;
  }
  console.log(`Skoob Studio running on http://localhost:${port}`);
  // 客户端外壳按这一行判定本地服务就绪（见 packages/desktop/src-tauri/src/main.rs）
  if (process.env.SKOOB_DESKTOP_SHELL === "1") console.log(JSON.stringify({ event: "ready", port }));
  const previewService = generalPreviewServices.get(app);
  const previewPort = Number(process.env.SKOOB_AGENT_PREVIEW_PORT ?? "9088");
  if (previewService && (!Number.isInteger(previewPort) || previewPort < 1 || previewPort > 65535)) throw new Error("Invalid SKOOB_AGENT_PREVIEW_PORT");
  const previewServer = previewService ? await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const listener = serve({ fetch: createGeneralPreviewRoutes(previewService).fetch,
      hostname: process.env.SKOOB_AGENT_PREVIEW_HOST ?? "127.0.0.1", port: previewPort }, () => {
      listener.off("error", reject); resolve(listener);
    });
    listener.once("error", reject);
  }) : undefined;
  const server = serve({ fetch: app.fetch, port, ...(process.env.SKOOB_STUDIO_HOST ? { hostname: process.env.SKOOB_STUDIO_HOST } : {}) }, () => {
    if (process.send) process.send({ event: "ready", port });
  });
  server.once("close", () => {
    taskScheduler.stop();
    void closeProfileCache();
    previewServer?.close();
    void Promise.allSettled([nativeRunnerServices.get(app)?.close(),generalAgentServices.get(app)?.stop(), delegationServices.get(app)?.stop(), memoryMaintenance.get(app)?.close(), tianmoRuntime.close(), tianwangRuntime.close(), Promise.resolve(hotboardRuntime.close())]);
  });
  server.once("error", () => {
    taskScheduler.stop();
    void closeProfileCache();
    previewServer?.close();
    void Promise.allSettled([nativeRunnerServices.get(app)?.close(),generalAgentServices.get(app)?.stop(), delegationServices.get(app)?.stop(), memoryMaintenance.get(app)?.close(), tianmoRuntime.close(), tianwangRuntime.close(), Promise.resolve(hotboardRuntime.close())]);
  });
}

/**
 * 云端统一进程（开发源码直跑 9292，生产由 compose/nginx 对外收口）：
 * 与客户端（9002 单进程统一服务）共用 startStudioServer 的全量装配。
 * 2026-11-21 用户裁决：官网顶栏加「使用网页版」，云端工作台对登录用户开放，
 * 不再整页静默；登录闸与会员门照常。
 */
export async function startCloudWebsite(options: { projectRoot: string; webRoot: string }): Promise<void> {
  process.env.SKOOB_ROLE = "platform";
  // 云端形态绝不进内嵌库模式：必须显式 SKOOB_DATABASE_URL（服务器共享库）。
  delete process.env.SKOOB_RUNTIME;
  const port = Number(process.env.SKOOB_PLATFORM_PORT ?? "9292");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid SKOOB_PLATFORM_PORT");
  await startStudioServer(options.projectRoot, port, { staticDir: options.webRoot });
  console.log("[platform] Full business APIs and website listening on " + port);
}

/**
 * AgentMessage → 前端 SessionMessage(流式追加用)。
 * 提取 text 内容 + toolExecutions(legacyDisplay 传入的 exec)。
 */
function toFrontendSessionMessage(
  message: Readonly<Record<string, unknown>>,
  exec: unknown,
): Record<string, unknown> {
  const contentBlocks = Array.isArray(message.content) ? message.content : [];
  const text = contentBlocks
    .filter((block) => block && typeof block === "object" && (block as { type?: string }).type === "text")
    .map((block) => (block as { text?: unknown }).text)
    .filter((t): t is string => typeof t === "string")
    .join("");
  const role = message.role === "user" ? "user" : message.role === "system" ? "system" : "assistant";
  return {
    role,
    ...(typeof message.senderId === "string" ? { senderId: message.senderId } : {}),
    ...(typeof message.senderName === "string" ? { senderName: message.senderName } : {}),
    content: text,
    ...(typeof message.thinking === "string" && message.thinking.trim() ? { thinking: message.thinking } : {}),
    ...(typeof message.timestamp === "number" ? { timestamp: message.timestamp } : { timestamp: Date.now() }),
    ...(exec ? { toolExecutions: [exec] } : {}),
  };
}
