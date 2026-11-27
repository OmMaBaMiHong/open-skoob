/**
 * Simulation Manager Service
 * Orchestrates the full document-to-simulation pipeline:
 * text_processor → ner_extractor → graph_builder → entity_reader →
 * wonderwall_profile_generator → simulation_config_generator → save configs → run simulation
 *
 * Translated from backend/app/services/simulation_manager.py
 */


import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { TextProcessorService } from './text-processor.js';
import { NerExtractorService } from './ner-extractor.js';
import { GraphBuilderService } from './graph-builder.js';
import { EntityReaderService, EntityNode, FilteredEntities } from './entity-reader.js';
import { WonderwallProfileGeneratorService, WonderwallAgentProfile } from './profile-generator.js';
import { SimulationConfigGeneratorService, SimulationParameters } from './config-generator.js';
import { Neo4jService } from '../storage/neo4j.js';

// ============================================================================
// Types
// ============================================================================

export enum SimulationStatus {
  CREATED = 'created',
  PREPARING = 'preparing',
  READY = 'ready',
  RUNNING = 'running',
  PAUSED = 'paused',
  STOPPED = 'stopped',
  COMPLETED = 'completed',
  FAILED = 'failed',
}

export interface SimulationStateData {
  simulation_id: string;
  project_id: string;
  graph_id: string;
  simulation_requirement: string;
  enable_twitter: boolean;
  enable_reddit: boolean;
  enable_polymarket: boolean;
  polymarket_market_count: number;
  status: SimulationStatus;
  entities_count: number;
  profiles_count: number;
  entity_types: string[];
  config_generated: boolean;
  config_reasoning: string;
  current_round: number;
  twitter_status: string;
  reddit_status: string;
  created_at: string;
  updated_at: string;
  error?: string;
  parent_simulation_id?: string;
  config_diff?: Record<string, unknown>;
  is_public: boolean;
  country?: string;
  demographic_filters?: Record<string, unknown>;
}

export class SimulationState {
  simulation_id: string;
  project_id: string;
  graph_id: string;
  simulation_requirement: string = '';
  enable_twitter: boolean = true;
  enable_reddit: boolean = true;
  enable_polymarket: boolean = false;
  polymarket_market_count: number = 1;
  status: SimulationStatus = SimulationStatus.CREATED;
  entities_count: number = 0;
  profiles_count: number = 0;
  entity_types: string[] = [];
  config_generated: boolean = false;
  config_reasoning: string = '';
  current_round: number = 0;
  twitter_status: string = 'not_started';
  reddit_status: string = 'not_started';
  created_at: string = new Date().toISOString();
  updated_at: string = new Date().toISOString();
  error?: string;
  parent_simulation_id?: string;
  config_diff?: Record<string, unknown>;
  is_public: boolean = false;
  country?: string;
  demographic_filters?: Record<string, unknown>;

  constructor(data: Partial<SimulationStateData> & { simulation_id: string; project_id: string; graph_id: string }) {
    this.simulation_id = data.simulation_id;
    this.project_id = data.project_id;
    this.graph_id = data.graph_id;
    if (data.simulation_requirement !== undefined) this.simulation_requirement = data.simulation_requirement;
    if (data.enable_twitter !== undefined) this.enable_twitter = data.enable_twitter;
    if (data.enable_reddit !== undefined) this.enable_reddit = data.enable_reddit;
    if (data.enable_polymarket !== undefined) this.enable_polymarket = data.enable_polymarket;
    if (data.polymarket_market_count !== undefined) this.polymarket_market_count = data.polymarket_market_count;
    if (data.status) this.status = data.status;
    if (data.entities_count !== undefined) this.entities_count = data.entities_count;
    if (data.profiles_count !== undefined) this.profiles_count = data.profiles_count;
    if (data.entity_types) this.entity_types = data.entity_types;
    if (data.config_generated !== undefined) this.config_generated = data.config_generated;
    if (data.config_reasoning) this.config_reasoning = data.config_reasoning;
    if (data.current_round !== undefined) this.current_round = data.current_round;
    if (data.twitter_status) this.twitter_status = data.twitter_status;
    if (data.reddit_status) this.reddit_status = data.reddit_status;
    if (data.created_at) this.created_at = data.created_at;
    if (data.updated_at) this.updated_at = data.updated_at;
    if (data.error) this.error = data.error;
    if (data.parent_simulation_id) this.parent_simulation_id = data.parent_simulation_id;
    if (data.config_diff) this.config_diff = data.config_diff;
    if (data.is_public !== undefined) this.is_public = data.is_public;
    if (data.country) this.country = data.country;
    if (data.demographic_filters) this.demographic_filters = data.demographic_filters;
  }

  toDict(): Record<string, unknown> {
    return {
      simulation_id: this.simulation_id,
      project_id: this.project_id,
      graph_id: this.graph_id,
      simulation_requirement: this.simulation_requirement,
      enable_twitter: this.enable_twitter,
      enable_reddit: this.enable_reddit,
      enable_polymarket: this.enable_polymarket,
      polymarket_market_count: this.polymarket_market_count,
      status: this.status,
      entities_count: this.entities_count,
      profiles_count: this.profiles_count,
      entity_types: this.entity_types,
      config_generated: this.config_generated,
      config_reasoning: this.config_reasoning,
      current_round: this.current_round,
      twitter_status: this.twitter_status,
      reddit_status: this.reddit_status,
      created_at: this.created_at,
      updated_at: this.updated_at,
      error: this.error,
      parent_simulation_id: this.parent_simulation_id,
      config_diff: this.config_diff,
      is_public: this.is_public,
      country: this.country,
      demographic_filters: this.demographic_filters,
    };
  }

  toSimpleDict(): Record<string, unknown> {
    return {
      simulation_id: this.simulation_id,
      project_id: this.project_id,
      graph_id: this.graph_id,
      status: this.status,
      entities_count: this.entities_count,
      profiles_count: this.profiles_count,
      entity_types: this.entity_types,
      config_generated: this.config_generated,
      error: this.error,
    };
  }
}

export interface RunInstructions {
  simulation_dir: string;
  scripts_dir: string;
  config_file: string;
  commands: Record<string, string>;
  instructions: string;
}

export type ProgressCallback = (
  stage: string,
  progress: number,
  message: string,
  extra?: { current?: number; total?: number; itemName?: string },
) => void;

// ============================================================================
// Main Service
// ============================================================================

export function simulationProfilesDirectory(): string {
  // Desktop updates replace the app bundle; profiles belong beside the user's project data.
  const root = process.env.SKOOB_RUNTIME === 'local' ? process.env.SKOOB_PROJECT_ROOT || process.cwd() : process.cwd();
  return path.join(root, 'simulations');
}

export class SimulationManagerService {

  private readonly SIMULATION_DATA_DIR: string;
  private readonly simulations: Map<string, SimulationState> = new Map();

  constructor(
    private readonly textProcessor: TextProcessorService,
    private readonly nerExtractor: NerExtractorService,
    private readonly graphBuilder: GraphBuilderService,
    private readonly entityReader: EntityReaderService,
    private readonly profileGenerator: WonderwallProfileGeneratorService,
    private readonly configGenerator: SimulationConfigGeneratorService,
    private readonly neo4jService: Neo4jService,
  ) {
    this.SIMULATION_DATA_DIR = simulationProfilesDirectory();
    fs.mkdirSync(this.SIMULATION_DATA_DIR, { recursive: true });
  }

  // ==========================================================================
  // Directory and state management
  // ==========================================================================

  private getSimulationDir(simulationId: string): string {
    // Validate simulation_id format
    if (!simulationId || !/^[a-zA-Z0-9_-]+$/.test(simulationId)) {
      throw new Error(`Invalid simulation_id: ${simulationId}`);
    }
    const simDir = path.join(this.SIMULATION_DATA_DIR, simulationId);
    fs.mkdirSync(simDir, { recursive: true });
    return simDir;
  }

  public saveSimulationState(state: SimulationState): void {
    const simDir = this.getSimulationDir(state.simulation_id);
    const stateFile = path.join(simDir, 'state.json');
    state.updated_at = new Date().toISOString();
    fs.writeFileSync(stateFile, JSON.stringify(state.toDict(), null, 2), 'utf-8');
    this.simulations.set(state.simulation_id, state);
  }

  private loadSimulationState(simulationId: string): SimulationState | null {
    if (this.simulations.has(simulationId)) {
      return this.simulations.get(simulationId)!;
    }

    const simDir = this.getSimulationDir(simulationId);
    const stateFile = path.join(simDir, 'state.json');

    if (!fs.existsSync(stateFile)) {
      return null;
    }

    const data = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    const state = new SimulationState({
      simulation_id: simulationId,
      project_id: data.project_id || '',
      graph_id: data.graph_id || '',
      simulation_requirement: data.simulation_requirement || '',
      enable_twitter: data.enable_twitter ?? true,
      enable_reddit: data.enable_reddit ?? true,
      enable_polymarket: data.enable_polymarket ?? false,
      polymarket_market_count: data.polymarket_market_count ?? 1,
      status: (data.status as SimulationStatus) || SimulationStatus.CREATED,
      entities_count: data.entities_count || 0,
      profiles_count: data.profiles_count || 0,
      entity_types: data.entity_types || [],
      config_generated: data.config_generated || false,
      config_reasoning: data.config_reasoning || '',
      current_round: data.current_round || 0,
      twitter_status: data.twitter_status || 'not_started',
      reddit_status: data.reddit_status || 'not_started',
      created_at: data.created_at || new Date().toISOString(),
      updated_at: data.updated_at || new Date().toISOString(),
      error: data.error,
      parent_simulation_id: data.parent_simulation_id,
      config_diff: data.config_diff,
      is_public: data.is_public || false,
      country: data.country || undefined,
      demographic_filters: data.demographic_filters || undefined,
    });

    this.simulations.set(simulationId, state);
    return state;
  }

  // ==========================================================================
  // create_simulation
  // ==========================================================================

  createSimulation(
    projectId: string,
    graphId: string,
    enableTwitter: boolean = true,
    enableReddit: boolean = true,
    enablePolymarket: boolean = false,
    polymarketMarketCount: number = 1,
    simulationId?: string,
    country?: string,
    demographicFilters?: Record<string, unknown>,
  ): SimulationState {
    const simId = simulationId || `sim_${crypto.randomBytes(6).toString('hex')}`;

    const normalizedCountry = (country || '').trim().toLowerCase() || undefined;

    const state = new SimulationState({
      simulation_id: simId,
      project_id: projectId,
      graph_id: graphId,
      enable_twitter: enableTwitter,
      enable_reddit: enableReddit,
      enable_polymarket: enablePolymarket,
      polymarket_market_count: Math.max(1, Math.min(5, polymarketMarketCount || 1)),
      status: SimulationStatus.CREATED,
      country: normalizedCountry,
      demographic_filters: demographicFilters,
    });

    this.saveSimulationState(state);
    
    return state;
  }

  // ==========================================================================
  // prepare_simulation — the core pipeline orchestrator
  // ==========================================================================

  async prepareSimulation(
    simulationId: string,
    simulationRequirement: string,
    documentText: string,
    definedEntityTypes?: string[],
    useLlmForProfiles: boolean = true,
    progressCallback?: ProgressCallback,
    parallelProfileCount: number = 3,
    /** 核心主角名单(群像文多主角声明)——分类器按名单归主角型。 */
    coreProtagonists?: ReadonlyArray<{ name: string; weight: number }>,
    /** 国际化:智能体生成语言(zh/en),默认 zh。 */
    language?: "zh" | "en",
    /** 流派设定文本(境界体系/组织称谓参考——派生智能体时注入,不写死模板)。 */
    genreContext?: string,
    /** 是否派生实例/关联实体(默认 true;初始流水线 rounds=0 关——只画像 NER 直接实体)。 */
    deriveInstances: boolean = true,
    /** 按批回调:每批(并行生成的一组)画像完成后触发一次(生成一批推一批)。 */
    onProfileBatch?: (batch: WonderwallAgentProfile[]) => void,
  ): Promise<SimulationState> {
    const state = this.loadSimulationState(simulationId);
    if (!state) {
      throw new Error(`Simulation does not exist: ${simulationId}`);
    }

    try {
      state.status = SimulationStatus.PREPARING;
      state.simulation_requirement = simulationRequirement;
      this.saveSimulationState(state);

      const simDir = this.getSimulationDir(simulationId);

      // ========== Phase 1: Read and filter entities ==========
      if (progressCallback) {
        progressCallback('reading', 0, 'Connecting to graph...');
      }

      let filteredEntities: FilteredEntities;

      if (progressCallback) {
        progressCallback('reading', 30, 'Reading node data...');
      }

      filteredEntities = await this.entityReader.filterDefinedEntities(
        state.graph_id,
        definedEntityTypes,
        true,
      );

      // Limit entities for practical testing (full list would be too slow)
      const MAX_ENTITIES = 50;
      if (filteredEntities.entities.length > MAX_ENTITIES) {
        
        filteredEntities.entities = filteredEntities.entities.slice(0, MAX_ENTITIES);
        filteredEntities.filteredCount = MAX_ENTITIES;
      }

      state.entities_count = filteredEntities.filteredCount;
      state.entity_types = [...filteredEntities.entityTypes];

      if (progressCallback) {
        progressCallback(
          'reading', 100,
          `Done, ${filteredEntities.filteredCount} entities in total`,
          { current: filteredEntities.filteredCount, total: filteredEntities.filteredCount },
        );
      }

      if (filteredEntities.filteredCount === 0) {
        state.status = SimulationStatus.FAILED;
        state.error = 'No matching entities found, please check if the graph is built correctly';
        this.saveSimulationState(state);
        return state;
      }

      // ========== Phase 2: Generate Agent Profiles ==========
      const totalEntities = filteredEntities.entities.length;

      if (progressCallback) {
        progressCallback(
          'generating_profiles', 0,
          'Starting generation...',
          { current: 0, total: totalEntities },
        );
      }

      // Configure profile generator
      this.profileGenerator.setGraphId(state.graph_id);
      this.profileGenerator.setSimulationRequirement(simulationRequirement);
      if (language) this.profileGenerator.setLanguage(language);

      const profileProgress = (current: number, total: number, msg: string): void => {
        if (progressCallback) {
          progressCallback(
            'generating_profiles',
            Math.floor((current / total) * 100),
            msg,
            { current, total, itemName: msg },
          );
        }
      };

      // Determine realtime output path
      let realtimeOutputPath: string | undefined;
      let outputPlatform = 'reddit';
      if (state.enable_reddit) {
        realtimeOutputPath = path.join(simDir, 'reddit_profiles.json');
        outputPlatform = 'reddit';
      } else if (state.enable_twitter) {
        realtimeOutputPath = path.join(simDir, 'twitter_profiles.csv');
        outputPlatform = 'twitter';
      }

      const profiles = await this.profileGenerator.generateProfilesFromEntities(
        filteredEntities.entities,
        useLlmForProfiles,
        profileProgress,
        state.graph_id,
        parallelProfileCount,
        realtimeOutputPath,
        outputPlatform,
        coreProtagonists,
        genreContext,
        deriveInstances,
        // 按批回调:每批画像完成后通知调用方(一次生成多少推多少)。
        onProfileBatch,
      );

      state.profiles_count = profiles.length;

      // Save profile files
      if (progressCallback) {
        progressCallback(
          'generating_profiles', 95,
          'Saving Profile files...',
          { current: totalEntities, total: totalEntities },
        );
      }

      if (state.enable_reddit) {
        this.profileGenerator.saveProfiles(
          profiles,
          path.join(simDir, 'reddit_profiles.json'),
          'reddit',
        );
      }

      if (state.enable_twitter) {
        this.profileGenerator.saveProfiles(
          profiles,
          path.join(simDir, 'twitter_profiles.csv'),
          'twitter',
        );
      }

      if (state.enable_polymarket) {
        this.profileGenerator.saveProfiles(
          profiles,
          path.join(simDir, 'polymarket_profiles.json'),
          'polymarket',
        );
      }

      if (progressCallback) {
        progressCallback(
          'generating_profiles', 100,
          `Done, ${profiles.length} Profiles in total`,
          { current: profiles.length, total: profiles.length },
        );
      }

      // ========== Phase 3: LLM-powered simulation config generation ==========
      if (progressCallback) {
        progressCallback(
          'generating_config', 0,
          'Analyzing simulation requirements...',
          { current: 0, total: 3 },
        );
      }

      if (progressCallback) {
        progressCallback(
          'generating_config', 30,
          'Calling LLM to generate config...',
          { current: 1, total: 3 },
        );
      }

      const simParams = await this.configGenerator.generateConfig(
        simulationId,
        state.project_id,
        state.graph_id,
        simulationRequirement,
        documentText,
        filteredEntities.entities,
        state.enable_twitter,
        state.enable_reddit,
        state.polymarket_market_count,
        (step: number, totalSteps: number, message: string) => {
          if (progressCallback) {
            progressCallback(
              'generating_config',
              Math.floor((step / totalSteps) * 100),
              message,
              { current: step, total: totalSteps },
            );
          }
        },
      );

      if (progressCallback) {
        progressCallback(
          'generating_config', 70,
          'Saving config files...',
          { current: 2, total: 3 },
        );
      }

      // Save config file
      const configPath = path.join(simDir, 'simulation_config.json');
      fs.writeFileSync(configPath, simParams.toJson(), 'utf-8');

      state.config_generated = true;
      state.config_reasoning = simParams.generation_reasoning;

      if (progressCallback) {
        progressCallback(
          'generating_config', 100,
          'Config generation complete',
          { current: 3, total: 3 },
        );
      }

      // Update status
      state.status = SimulationStatus.READY;
      this.saveSimulationState(state);

      

      return state;
    } catch (e) {
      const errMsg = (e as Error).message;
      
      state.status = SimulationStatus.FAILED;
      state.error = errMsg;
      this.saveSimulationState(state);
      throw e;
    }
  }

  // ==========================================================================
  // generate_profiles — 单独（重）生成智能体画像
  // ==========================================================================

  /**
   * 单独（重新）生成智能体画像，对齐 py `generate_profiles`。
   * 复用既有的实体读取与画像生成逻辑（不重写引擎）。
   * 需要图谱已构建（实体来自 Neo4j），调用方负责 503 降级。
   *
   * @returns { platform, entity_types, count, profiles[] }
   */
  async generateProfiles(
    simulationId: string,
    opts: { force?: boolean } = {},
  ): Promise<{ platform: string; entity_types: string[]; count: number; profiles: Record<string, unknown>[] }> {
    const state = this.loadSimulationState(simulationId);
    if (!state) {
      throw new Error(`Simulation does not exist: ${simulationId}`);
    }
    const simDir = this.getSimulationDir(simulationId);

    // 读取已构建图谱中的实体
    const filtered = await this.entityReader.filterDefinedEntities(state.graph_id, undefined, true);
    const MAX_ENTITIES = 50;
    const entities = filtered.entities.slice(0, MAX_ENTITIES);
    if (entities.length === 0) {
      throw new Error('No entities found in graph; please build graph first');
    }

    // 配置画像生成器
    this.profileGenerator.setGraphId(state.graph_id);
    // requirement 存于 state.json 磁盘文件中（SimulationState 类型未暴露该字段），需从磁盘读取
    let requirement = '';
    const statePath = path.join(simDir, 'state.json');
    if (fs.existsSync(statePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as { simulation_requirement?: string };
        requirement = raw.simulation_requirement || '';
      } catch {
        requirement = '';
      }
    }
    this.profileGenerator.setSimulationRequirement(requirement);

    let outputPlatform = 'reddit';
    if (state.enable_reddit) outputPlatform = 'reddit';
    else if (state.enable_twitter) outputPlatform = 'twitter';

    const profiles = await this.profileGenerator.generateProfilesFromEntities(
      entities,
      true,
      undefined,
      state.graph_id,
      15,
      undefined,
      outputPlatform,
    );

    // 保存画像文件（与 prepareSimulation 保持一致）
    if (state.enable_reddit) {
      this.profileGenerator.saveProfiles(profiles, path.join(simDir, 'reddit_profiles.json'), 'reddit');
    }
    if (state.enable_twitter) {
      this.profileGenerator.saveProfiles(profiles, path.join(simDir, 'twitter_profiles.json'), 'twitter');
    }
    if (state.enable_polymarket) {
      this.profileGenerator.saveProfiles(profiles, path.join(simDir, 'polymarket_profiles.json'), 'polymarket');
    }

    state.profiles_count = profiles.length;
    this.saveSimulationState(state);

    const serialized = profiles.map((p) => JSON.parse(JSON.stringify(p)) as Record<string, unknown>);
    return { platform: outputPlatform, entity_types: [...filtered.entityTypes], count: profiles.length, profiles: serialized };
  }

  // ==========================================================================
  // get_simulation
  // ==========================================================================

  getSimulation(simulationId: string): SimulationState | null {
    return this.loadSimulationState(simulationId);
  }

  // ==========================================================================
  // list_simulations
  // ==========================================================================

  listSimulations(projectId?: string): SimulationState[] {
    const simulations: SimulationState[] = [];

    if (fs.existsSync(this.SIMULATION_DATA_DIR)) {
      for (const simId of fs.readdirSync(this.SIMULATION_DATA_DIR)) {
        const simPath = path.join(this.SIMULATION_DATA_DIR, simId);
        if (simId.startsWith('.') || !fs.statSync(simPath).isDirectory()) {
          continue;
        }

        const state = this.loadSimulationState(simId);
        if (state) {
          if (projectId === undefined || state.project_id === projectId) {
            simulations.push(state);
          }
        }
      }
    }

    return simulations;
  }

  // ==========================================================================
  // get_profiles
  // ==========================================================================

  getProfiles(simulationId: string, platform: string = 'reddit'): Record<string, unknown>[] {
    this.loadSimulationState(simulationId); // Validates existence

    const simDir = this.getSimulationDir(simulationId);
    const profilePath = path.join(simDir, `${platform}_profiles.json`);

    if (!fs.existsSync(profilePath)) {
      return [];
    }

    return JSON.parse(fs.readFileSync(profilePath, 'utf-8'));
  }

  // ==========================================================================
  // get_simulation_config
  // ==========================================================================

  getSimulationConfig(simulationId: string): Record<string, unknown> | null {
    const simDir = this.getSimulationDir(simulationId);
    const configPath = path.join(simDir, 'simulation_config.json');

    if (!fs.existsSync(configPath)) {
      return null;
    }

    return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  }

  // ==========================================================================
  // fork_simulation
  // ==========================================================================

  forkSimulation(
    parentSimulationId: string,
    simulationRequirement?: string,
  ): SimulationState {
    const parent = this.loadSimulationState(parentSimulationId);
    if (!parent) {
      throw new Error(`Parent simulation not found: ${parentSimulationId}`);
    }

    const parentDir = this.getSimulationDir(parentSimulationId);

    // Create new simulation ID and directory
    const newId = `sim_${crypto.randomBytes(6).toString('hex')}`;
    const newDir = this.getSimulationDir(newId);

    // Copy preparation files
    const filesToCopy = [
      'reddit_profiles.json',
      'twitter_profiles.csv',
      'polymarket_profiles.json',
    ];
    for (const fname of filesToCopy) {
      const src = path.join(parentDir, fname);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(newDir, fname));
      }
    }

    // Copy and optionally patch the simulation config
    let configDiff: Record<string, unknown> = {};
    const parentConfigPath = path.join(parentDir, 'simulation_config.json');
    if (fs.existsSync(parentConfigPath)) {
      const configData = JSON.parse(fs.readFileSync(parentConfigPath, 'utf-8'));
      const originalRequirement = configData.simulation_requirement || '';

      if (simulationRequirement && simulationRequirement !== originalRequirement) {
        configDiff = {
          simulation_requirement: {
            from: originalRequirement,
            to: simulationRequirement,
          },
        };
        configData.simulation_requirement = simulationRequirement;
      }

      configData.simulation_id = newId;

      const newConfigPath = path.join(newDir, 'simulation_config.json');
      fs.writeFileSync(newConfigPath, JSON.stringify(configData, null, 2), 'utf-8');
    } else {
      if (simulationRequirement) {
        configDiff = {
          simulation_requirement: {
            from: '',
            to: simulationRequirement,
          },
        };
      }
    }

    const state = new SimulationState({
      simulation_id: newId,
      project_id: parent.project_id,
      graph_id: parent.graph_id,
      enable_twitter: parent.enable_twitter,
      enable_reddit: parent.enable_reddit,
      enable_polymarket: parent.enable_polymarket,
      polymarket_market_count: parent.polymarket_market_count,
      status: SimulationStatus.READY,
      entities_count: parent.entities_count,
      profiles_count: parent.profiles_count,
      entity_types: [...parent.entity_types],
      config_generated: true,
      config_reasoning: `Forked from ${parentSimulationId}`,
      parent_simulation_id: parentSimulationId,
      config_diff: Object.keys(configDiff).length > 0 ? configDiff : undefined,
      country: parent.country,
      demographic_filters: parent.demographic_filters,
    });

    this.saveSimulationState(state);
    
    return state;
  }

  // ==========================================================================
  // branch_counterfactual
  // ==========================================================================

  branchCounterfactual(
    parentSimulationId: string,
    injectionText: string,
    triggerRound: number,
    label?: string,
    branchId?: string,
  ): SimulationState {
    if (triggerRound < 0) {
      throw new Error('trigger_round must be >= 0');
    }
    if (!injectionText || !injectionText.trim()) {
      throw new Error('injection_text is required');
    }
    if (injectionText.trim().length > 500) {
      throw new Error('injection_text must be at most 500 characters');
    }
    if (label && label.trim().length > 120) {
      throw new Error('label must be at most 120 characters');
    }

    const parent = this.loadSimulationState(parentSimulationId);
    if (!parent) {
      throw new Error(`Parent simulation not found: ${parentSimulationId}`);
    }

    const child = this.forkSimulation(parentSimulationId);

    const injectionPayload = {
      parent_simulation_id: parentSimulationId,
      trigger_round: triggerRound,
      injection_text: injectionText.trim(),
      label: (label || `counterfactual_${crypto.randomBytes(3).toString('hex')}`).trim(),
      branch_id: branchId || null,
      created_at: new Date().toISOString(),
    };

    const simDir = this.getSimulationDir(child.simulation_id);
    const injectionPath = path.join(simDir, 'counterfactual_injection.json');
    fs.writeFileSync(injectionPath, JSON.stringify(injectionPayload, null, 2), 'utf-8');

    const diff = { ...(child.config_diff || {}) };
    diff['counterfactual'] = {
      trigger_round: injectionPayload.trigger_round,
      label: injectionPayload.label,
      preview: injectionPayload.injection_text.substring(0, 140),
    };
    child.config_diff = diff;
    child.config_reasoning =
      `Branched from ${parentSimulationId} with counterfactual ` +
      `'${injectionPayload.label}' at round ${triggerRound}`;
    this.saveSimulationState(child);

    
    return child;
  }

  // ==========================================================================
  // get_run_instructions
  // ==========================================================================

  getRunInstructions(simulationId: string): RunInstructions {
    const simDir = this.getSimulationDir(simulationId);
    const configPath = path.join(simDir, 'simulation_config.json');
    const scriptsDir = path.resolve(process.cwd(), 'scripts');

    return {
      simulation_dir: simDir,
      scripts_dir: scriptsDir,
      config_file: configPath,
      commands: {
        twitter: `npx tsx ${scriptsDir}/run_twitter_simulation.ts --config ${configPath}`,
        reddit: `npx tsx ${scriptsDir}/run_reddit_simulation.ts --config ${configPath}`,
        parallel: `npx tsx ${scriptsDir}/run_parallel_simulation.ts --config ${configPath}`,
      },
      instructions: (
        `1. Make sure Neo4j is running and accessible\n` +
        `2. Run simulation (scripts located at ${scriptsDir}):\n` +
        `   - Run Twitter only: npx tsx ${scriptsDir}/run_twitter_simulation.ts --config ${configPath}\n` +
        `   - Run Reddit only: npx tsx ${scriptsDir}/run_reddit_simulation.ts --config ${configPath}\n` +
        `   - Run both platforms in parallel: npx tsx ${scriptsDir}/run_parallel_simulation.ts --config ${configPath}`
      ),
    };
  }
}
