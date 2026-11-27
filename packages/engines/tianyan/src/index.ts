export { createTianyanEngine, type TianyanEngine, type TianyanEngineOptions } from "./engine.js";
export { simulationProfilesDirectory } from "./services/simulation-manager.js";
export { TIANYAN_ROUNDS, STAGE_PLATFORMS, STAGE_PLATFORM_OPTIONS, STAGE_ROUNDS, stagedRoundsFor } from "./rounds-config.js";
export { STORY_DIRECTIONS, getDirectionById, pickRandomDirections } from "./services/story-direction.js";
export { buildAgentProfilesMessage } from "./services/agent-profiles-message.js";
export { renderCreationStepOutput } from "./services/step-output-render.js";
export { buildSimulationDialogue } from "./services/simulation-dialogue.js";
export { buildRoundMessage } from "./services/round-message.js";
export { buildOntologyMessage, buildSimConfigMessage, buildWorldviewAggregateMessage } from "./services/pipeline-step-messages.js";
export { buildTianyanConclusionMessage } from "./services/tianyan-conclusion-message.js";
export { registerSettingsLibrary } from "./services/register-setting-library.js";
export { registerPlatformLibrary } from "./services/register-platform-library.js";
export { registerDeconstructionAssets } from "./services/register-setting-library.js";
export { linkKnowledgeGraph } from "./services/link-knowledge-graph.js";
export { extractForeshadows, harvestOutlinePaths, mergeArtifactsIntoTrajectory } from "./services/simulation-artifacts.js";
export { parseAlgorithmConfig, serializeAlgorithmConfig, effectiveAlgorithmConfig, getPlatformAlgorithmConfig, mergeAlgorithmConfig, setPlatformAlgorithmConfig, simulationEnabled, type AlgorithmConfigFile } from "./services/algorithm-config.js";
export type { EngineGenerateOptions, EngineGenerateResult, EngineToolCall, LlmGateway } from "./services/llm/gateway.js";
export { AGENT_TYPE_DEFS, AGENT_TYPE_EMOJI, agentTypeLabel, classifyAgentType, NON_CHARACTER_ENTITY_TYPES } from "./services/agent-type-classifier.js";
export { NOVEL_EVENT_TYPES, EventType } from "./wonderwall/scripts/director-events.js";
export { carryOverBoard } from "./wonderwall/scripts/shared-board.js";
export { buildPlotPaths, renderPlotPathWarning, type PathEventNode } from "./wonderwall/novel/outline-engine.js";
// 本体来自 core 的受控词表（库里可维护）——导出函数而非常量，见 ontology.ts 的说明。
export { novelEntityTypes, novelRelationTypes, novelEntityTypeNames, defaultOntology } from "./wonderwall/novel/ontology.js";
export { getPlatformConfig, PLATFORM_CONFIGS } from "./wonderwall/simulations/platform-registry.js";
export { DEFAULT_FORTUNE_MARKET_CONFIG } from "./wonderwall/simulations/fortune-market.js";

// 天摩 seed review 持久化 store（天摩 seed → 天衍仿真的审核记录）。
/* 种子审阅已迁 Postgres（@skoob/core/db 的 seed-review-store）—— 审阅是业务
   事实，不是仿真运行的中间态；wonderwall 那种一跑一个库的才该留在 SQLite。 */

export { Neo4jService, type Neo4jConfig } from "./storage/neo4j.js";
export { queryAgentTemplates } from "./services/graph-builder.js";
