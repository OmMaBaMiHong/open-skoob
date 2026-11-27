/**
 * 天衍引擎装配(Phase 5 Task 1 第二批:完整仿真引擎)。
 *
 * miroshark-ts 二开融合:从 skoob-tianyan/backend( NestJS )平移的引擎模块,
 * 去掉 NestJS 装饰器、手动装配,作为 studio server(:4579)的内部模块,
 * 无独立服务(:5001 退役)。前端与天衍同进程直调。
 *
 * 第一批:纯 TS 无 NestJS 依赖的模块(novel 三推演 + wonderwall scripts 纯类)。
 * 第二批:@nestjs 依赖链(llm/neo4j → wonderwall.service / graphBuilder /
 *         simulationManager 装配根)。LLM/Neo4j 由调用方注入(参考计划
 *         Task 2 Step 3 "LLM/neo4j 用 studio 现有配置懒加载")。
 */
import type { LlmGateway } from "./services/llm/gateway.js";
import { type AgentCardLookup } from "@skoob/core";
import { Neo4jService, type Neo4jConfig } from "./storage/neo4j.js";
import { TextProcessorService } from "./services/text-processor.js";
import { NerExtractorService } from "./services/ner-extractor.js";
import { GraphBuilderService } from "./services/graph-builder.js";
import { EntityReaderService } from "./services/entity-reader.js";
import { WonderwallProfileGeneratorService, type AgentPortraitSearchFn } from "./services/profile-generator.js";
import { SimulationConfigGeneratorService } from "./services/config-generator.js";
import { SimulationManagerService } from "./services/simulation-manager.js";
import { PromptRegistry } from "./services/prompts.js";
import { WonderwallService } from "./wonderwall/wonderwall.service.js";
import { createCreationPipeline, type CreationPipelineService } from "./services/creation-pipeline.js";
import { CounterfactualLoader } from "./wonderwall/scripts/counterfactual-loader.js";
import {
  addEvent,
  consumePendingEvents,
  getEventHistory,
  getPendingEvents,
} from "./wonderwall/scripts/director-events.js";
import * as characterEngine from "./wonderwall/novel/character-engine.js";
import * as emergence from "./wonderwall/novel/emergence.js";
import * as outlineEngine from "./wonderwall/novel/outline-engine.js";
import * as plotLoop from "./wonderwall/novel/plot-loop.js";

export interface TianyanEngineOptions {
  /** LLM 网关(studio 配置驱动;测试注入 fakeLlm)。 */
  readonly llm: LlmGateway;
  /** Neo4j 连接配置。 */
  readonly neo4j: Neo4jConfig;
  /** 天衍产物归档根目录(流水线 sim 落盘;缺省空 = 当前工作目录)。 */
  readonly runsRoot?: string;
  /** 全局智能体库(⑤ 注入:画像生成时匹配模板改写)。 */
  readonly characterCardStore?: AgentCardLookup;
  /** 画像库 RAG 语义检索(⑤ 注入:生成智能体画像时按分类+语义匹配相似画像卡)。 */
  readonly agentPortraitSearch?: AgentPortraitSearchFn;
}

/** 天衍引擎(小说仿真推演)模块面。 */
export interface TianyanEngine {
  readonly novel: {
    readonly characterEngine: typeof characterEngine;
    readonly outlineEngine: typeof outlineEngine;
    readonly plotLoop: typeof plotLoop;
    readonly emergence: typeof emergence;
  };
  readonly director: {
    addEvent: typeof addEvent;
    consumePending: typeof consumePendingEvents;
    getHistory: typeof getEventHistory;
    getPending: typeof getPendingEvents;
  };
  readonly counterfactual: CounterfactualLoader;
  readonly llm: LlmGateway;
  readonly neo4j: Neo4jService;
  readonly wonderwall: WonderwallService;
  readonly graphBuilder: GraphBuilderService;
  readonly simulationManager: SimulationManagerService;
  readonly creation: CreationPipelineService;
}

/** 装配天衍引擎(无 NestJS;LLM/Neo4j 由调用方注入)。 */
export function createTianyanEngine(options: TianyanEngineOptions): TianyanEngine {
  const neo4j = new Neo4jService(options.neo4j);
  const promptRegistry = new PromptRegistry();
  const textProcessor = new TextProcessorService();
  const nerExtractor = new NerExtractorService(options.llm, promptRegistry);
  const graphBuilder = new GraphBuilderService(neo4j, nerExtractor, textProcessor);
  const entityReader = new EntityReaderService(neo4j);
  const profileGenerator = new WonderwallProfileGeneratorService(
    options.llm,
    promptRegistry,
    neo4j,
    options.characterCardStore,
    options.agentPortraitSearch,
  );
  const configGenerator = new SimulationConfigGeneratorService(options.llm, promptRegistry);
  const simulationManager = new SimulationManagerService(
    textProcessor,
    nerExtractor,
    graphBuilder,
    entityReader,
    profileGenerator,
    configGenerator,
    neo4j,
  );
  const wonderwall = new WonderwallService(options.llm);
  const creation = createCreationPipeline({
    engine: { graphBuilder, simulationManager, wonderwall, llm: options.llm },
    runsRoot: options.runsRoot ?? "",
  });

  return {
    novel: {
      characterEngine,
      outlineEngine,
      plotLoop,
      emergence,
    },
    director: {
      addEvent,
      consumePending: consumePendingEvents,
      getHistory: getEventHistory,
      getPending: getPendingEvents,
    },
    counterfactual: new CounterfactualLoader(),
    llm: options.llm,
    neo4j,
    wonderwall,
    graphBuilder,
    simulationManager,
    creation,
  };
}
