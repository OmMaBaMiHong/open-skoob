// Browser-safe config/schema surface for @skoob/tianyan.
// The root barrel pulls in the Node-only engine (neo4j/better-sqlite3/fs);
// frontend pages must import config/data symbols from this subpath instead.
export { TIANYAN_ROUNDS, STAGE_PLATFORMS, STAGE_PLATFORM_OPTIONS, STAGE_ROUNDS, stagedRoundsFor } from "./rounds-config.js";
export { STORY_DIRECTIONS, getDirectionById, pickRandomDirections } from "./services/story-direction.js";
export { AGENT_TYPE_DEFS, AGENT_TYPE_EMOJI, agentTypeLabel, classifyAgentType, NON_CHARACTER_ENTITY_TYPES } from "./services/agent-type-classifier.js";
export { parseAlgorithmConfig, serializeAlgorithmConfig } from "./services/algorithm-config.js";
export { getPlatformConfig, PLATFORM_CONFIGS } from "./wonderwall/simulations/platform-registry.js";
export { DEFAULT_FORTUNE_MARKET_CONFIG } from "./wonderwall/simulations/fortune-market.js";
// 本体来自 core 的受控词表（库里可维护）——导出函数而非常量，见 ontology.ts 的说明。
export { novelEntityTypes, novelRelationTypes, novelEntityTypeNames, defaultOntology } from "./wonderwall/novel/ontology.js";
