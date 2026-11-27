import { parseModelJson } from "@skoob/core";
/**
 * Simulation configuration intelligent generator
 * Uses LLM to automatically generate detailed simulation parameters based on simulation requirements,
 * document content, and graph information.
 * Achieves full automation without manual parameter configuration.
 *
 * Translated from backend/app/services/simulation_config_generator.py
 *
 * Uses a step-by-step generation strategy:
 * 1. Generate time configuration
 * 2. Generate event configuration
 * 3. Batch generate Agent configurations
 * 4. Generate platform configuration
 */


import type { LlmGateway } from './llm/gateway.js';
import { EntityNode } from './entity-reader.js';
import { PromptRegistry, DEFAULT_LOCALE } from './prompts.js';

// ============================================================================
// Data types
// ============================================================================

export interface AgentActivityConfigData {
  agent_id: number;
  entity_uuid: string;
  entity_name: string;
  entity_type: string;
  activity_level: number;
  posts_per_hour: number;
  comments_per_hour: number;
  active_hours: number[];
  response_delay_min: number;
  response_delay_max: number;
  sentiment_bias: number;
  stance: string;
  influence_weight: number;
  // 金融修炼体系参数(气运市场):交易风格/资金/杠杆/虹吸/花钱积攒器用/市场偏好。
  financial_style: "market_maker" | "speculator" | "predator" | "investor";
  initial_funds: number;
  leverage_limit: number;
  drain_tendency: number;
  spend_power: number;
  market_bias: number;
}

export class AgentActivityConfig implements AgentActivityConfigData {
  agent_id: number;
  entity_uuid: string;
  entity_name: string;
  entity_type: string;
  activity_level: number;
  posts_per_hour: number;
  comments_per_hour: number;
  active_hours: number[];
  response_delay_min: number;
  response_delay_max: number;
  sentiment_bias: number;
  stance: string;
  influence_weight: number;
  financial_style: "market_maker" | "speculator" | "predator" | "investor";
  initial_funds: number;
  leverage_limit: number;
  drain_tendency: number;
  spend_power: number;
  market_bias: number;

  constructor(data: AgentActivityConfigData) {
    this.agent_id = data.agent_id;
    this.entity_uuid = data.entity_uuid;
    this.entity_name = data.entity_name;
    this.entity_type = data.entity_type;
    this.activity_level = data.activity_level ?? 0.5;
    this.posts_per_hour = data.posts_per_hour ?? 1.0;
    this.comments_per_hour = data.comments_per_hour ?? 2.0;
    this.active_hours = data.active_hours ?? [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
    this.response_delay_min = data.response_delay_min ?? 5;
    this.response_delay_max = data.response_delay_max ?? 60;
    this.sentiment_bias = data.sentiment_bias ?? 0.0;
    this.stance = data.stance ?? 'neutral';
    this.influence_weight = data.influence_weight ?? 1.0;
    this.financial_style = data.financial_style ?? 'speculator';
    this.initial_funds = data.initial_funds ?? 1000;
    this.leverage_limit = data.leverage_limit ?? 2;
    this.drain_tendency = data.drain_tendency ?? 0.3;
    this.spend_power = data.spend_power ?? 0.1;
    this.market_bias = data.market_bias ?? 0.5;
  }

  toDict(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this)) as Record<string, unknown>;
  }
}

export interface TimeSimulationConfigData {
  total_simulation_hours: number;
  minutes_per_round: number;
  agents_per_hour_min: number;
  agents_per_hour_max: number;
  peak_hours: number[];
  peak_activity_multiplier: number;
  off_peak_hours: number[];
  off_peak_activity_multiplier: number;
  morning_hours: number[];
  morning_activity_multiplier: number;
  work_hours: number[];
  work_activity_multiplier: number;
}

export class TimeSimulationConfig implements TimeSimulationConfigData {
  total_simulation_hours: number;
  minutes_per_round: number;
  agents_per_hour_min: number;
  agents_per_hour_max: number;
  peak_hours: number[];
  peak_activity_multiplier: number;
  off_peak_hours: number[];
  off_peak_activity_multiplier: number;
  morning_hours: number[];
  morning_activity_multiplier: number;
  work_hours: number[];
  work_activity_multiplier: number;

  constructor(data: Partial<TimeSimulationConfigData> = {}) {
    this.total_simulation_hours = data.total_simulation_hours ?? 72;
    this.minutes_per_round = data.minutes_per_round ?? 60;
    this.agents_per_hour_min = data.agents_per_hour_min ?? 5;
    this.agents_per_hour_max = data.agents_per_hour_max ?? 20;
    this.peak_hours = data.peak_hours ?? [19, 20, 21, 22];
    this.peak_activity_multiplier = data.peak_activity_multiplier ?? 1.5;
    this.off_peak_hours = data.off_peak_hours ?? [0, 1, 2, 3, 4, 5];
    this.off_peak_activity_multiplier = data.off_peak_activity_multiplier ?? 0.05;
    this.morning_hours = data.morning_hours ?? [6, 7, 8];
    this.morning_activity_multiplier = data.morning_activity_multiplier ?? 0.4;
    this.work_hours = data.work_hours ?? [9, 10, 11, 12, 13, 14, 15, 16, 17, 18];
    this.work_activity_multiplier = data.work_activity_multiplier ?? 0.7;
  }

  toDict(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this)) as Record<string, unknown>;
  }
}

export interface EventConfigData {
  initial_posts: Array<Record<string, unknown>>;
  scheduled_events: Array<Record<string, unknown>>;
  hot_topics: string[];
  narrative_direction: string;
  initial_markets: Array<Record<string, unknown>>;
}

export class EventConfig implements EventConfigData {
  initial_posts: Array<Record<string, unknown>>;
  scheduled_events: Array<Record<string, unknown>>;
  hot_topics: string[];
  narrative_direction: string;
  initial_markets: Array<Record<string, unknown>>;

  constructor(data: Partial<EventConfigData> = {}) {
    this.initial_posts = data.initial_posts ?? [];
    this.scheduled_events = data.scheduled_events ?? [];
    this.hot_topics = data.hot_topics ?? [];
    this.narrative_direction = data.narrative_direction ?? '';
    this.initial_markets = data.initial_markets ?? [];
  }
}

export interface PlatformConfigData {
  platform: string;
  recency_weight: number;
  popularity_weight: number;
  relevance_weight: number;
  viral_threshold: number;
  echo_chamber_strength: number;
}

export class PlatformConfig implements PlatformConfigData {
  platform: string;
  recency_weight: number;
  popularity_weight: number;
  relevance_weight: number;
  viral_threshold: number;
  echo_chamber_strength: number;

  constructor(data: PlatformConfigData) {
    this.platform = data.platform;
    this.recency_weight = data.recency_weight ?? 0.4;
    this.popularity_weight = data.popularity_weight ?? 0.3;
    this.relevance_weight = data.relevance_weight ?? 0.3;
    this.viral_threshold = data.viral_threshold ?? 10;
    this.echo_chamber_strength = data.echo_chamber_strength ?? 0.5;
  }
}

export interface SimulationParametersData {
  simulation_id: string;
  project_id: string;
  graph_id: string;
  simulation_requirement: string;
  time_config: TimeSimulationConfig;
  agent_configs: AgentActivityConfig[];
  event_config: EventConfig;
  twitter_config: PlatformConfig | null;
  reddit_config: PlatformConfig | null;
  llm_model: string;
  llm_base_url: string;
  generated_at: string;
  generation_reasoning: string;
}

export class SimulationParameters {
  simulation_id: string;
  project_id: string;
  graph_id: string;
  simulation_requirement: string;
  time_config: TimeSimulationConfig;
  agent_configs: AgentActivityConfig[];
  event_config: EventConfig;
  twitter_config: PlatformConfig | null;
  reddit_config: PlatformConfig | null;
  llm_model: string;
  llm_base_url: string;
  generated_at: string;
  generation_reasoning: string;

  constructor(data: SimulationParametersData) {
    this.simulation_id = data.simulation_id;
    this.project_id = data.project_id;
    this.graph_id = data.graph_id;
    this.simulation_requirement = data.simulation_requirement;
    this.time_config = data.time_config;
    this.agent_configs = data.agent_configs;
    this.event_config = data.event_config;
    this.twitter_config = data.twitter_config;
    this.reddit_config = data.reddit_config;
    this.llm_model = data.llm_model;
    this.llm_base_url = data.llm_base_url;
    this.generated_at = data.generated_at;
    this.generation_reasoning = data.generation_reasoning;
  }

  toDict(): Record<string, unknown> {
    return {
      simulation_id: this.simulation_id,
      project_id: this.project_id,
      graph_id: this.graph_id,
      simulation_requirement: this.simulation_requirement,
      time_config: this.time_config.toDict(),
      agent_configs: this.agent_configs.map((a) => a.toDict()),
      event_config: {
        initial_posts: this.event_config.initial_posts,
        scheduled_events: this.event_config.scheduled_events,
        hot_topics: this.event_config.hot_topics,
        narrative_direction: this.event_config.narrative_direction,
        initial_markets: this.event_config.initial_markets,
      },
      twitter_config: this.twitter_config ? { ...this.twitter_config } : null,
      reddit_config: this.reddit_config ? { ...this.reddit_config } : null,
      llm_model: this.llm_model,
      llm_base_url: this.llm_base_url,
      generated_at: this.generated_at,
      generation_reasoning: this.generation_reasoning,
    };
  }

  toJson(indent: number = 2): string {
    return JSON.stringify(this.toDict(), null, indent);
  }
}

// ============================================================================
// Main Service
// ============================================================================

export class SimulationConfigGeneratorService {

  private static readonly MAX_CONTEXT_LENGTH = 50000;
  private static readonly AGENTS_PER_BATCH = 7;
  private static readonly TIME_CONFIG_CONTEXT_LENGTH = 10000;
  private static readonly EVENT_CONFIG_CONTEXT_LENGTH = 8000;
  private static readonly ENTITY_SUMMARY_LENGTH = 500;
  private static readonly AGENT_SUMMARY_LENGTH = 500;
  private static readonly ENTITIES_PER_TYPE_DISPLAY = 20;

  private readonly modelName: string;
  private readonly baseUrl: string;

  constructor(
    private readonly llmService: LlmGateway,
    private readonly promptRegistry: PromptRegistry,
  ) {
    // These will be resolved from config at runtime
    this.modelName = '';
    this.baseUrl = '';
  }

  // ==========================================================================
  // Main generation entry point
  // ==========================================================================

  async generateConfig(
    simulationId: string,
    projectId: string,
    graphId: string,
    simulationRequirement: string,
    documentText: string,
    entities: EntityNode[],
    enableTwitter: boolean = true,
    enableReddit: boolean = true,
    polymarketMarketCount: number = 1,
    progressCallback?: (step: number, totalSteps: number, message: string) => void,
  ): Promise<SimulationParameters> {
    

    const numBatches = Math.ceil(entities.length / SimulationConfigGeneratorService.AGENTS_PER_BATCH);
    const totalSteps = 3 + numBatches;

    const reportProgress = (step: number, message: string): void => {
      if (progressCallback) {
        progressCallback(step, totalSteps, message);
      }
      
    };

    // 1. Build base context
    const context = this.buildContext(simulationRequirement, documentText, entities);
    const reasoningParts: string[] = [];

    // Step 1: Generate time configuration
    reportProgress(1, 'Generating time configuration...');
    const numEntities = entities.length;
    const timeConfigResult = await this.generateTimeConfig(context, numEntities);
    const timeConfig = this.parseTimeConfig(timeConfigResult, numEntities);
    reasoningParts.push(`Time config: ${timeConfigResult['reasoning'] || 'success'}`);

    // Step 2: Generate event configuration
    reportProgress(2, 'Generating event configuration and hot topics...');
    const eventConfigResult = await this.generateEventConfig(context, simulationRequirement, entities);
    const eventConfig = this.parseEventConfig(eventConfigResult);
    reasoningParts.push(`Event config: ${eventConfigResult['reasoning'] || 'success'}`);

    // Step 2b: Generate prediction markets
    reportProgress(3, 'Generating prediction markets...');
    const markets = await this.generatePredictionMarkets(
      context, simulationRequirement, eventConfig, polymarketMarketCount,
    );
    eventConfig.initial_markets = markets;
    reasoningParts.push(`Prediction markets: ${markets.length} markets generated`);

    // Steps 3-N: Batch generate Agent configurations
    const allAgentConfigs: AgentActivityConfig[] = [];
    reportProgress(3, `Generating Agent configs (${numBatches} batches)...`);

    const maxParallelBatches = Math.min(3, numBatches);

    for (let batchIdx = 0; batchIdx < numBatches; batchIdx += maxParallelBatches) {
      const batchPromises: Promise<AgentActivityConfig[]>[] = [];
      const endBatch = Math.min(batchIdx + maxParallelBatches, numBatches);

      for (let bi = batchIdx; bi < endBatch; bi++) {
        const startIdx = bi * SimulationConfigGeneratorService.AGENTS_PER_BATCH;
        const endIdx = Math.min(startIdx + SimulationConfigGeneratorService.AGENTS_PER_BATCH, entities.length);
        const batchEntities = entities.slice(startIdx, endIdx);

        batchPromises.push(
          this.generateAgentConfigsBatch(
            context, batchEntities, startIdx, simulationRequirement,
          ),
        );
      }

      const results = await Promise.all(batchPromises);
      for (const configs of results) {
        allAgentConfigs.push(...configs);
      }

      reportProgress(3 + endBatch - 1, `Agent config batch ${endBatch}/${numBatches} done`);
    }

    reasoningParts.push(`Agent configs: Successfully generated ${allAgentConfigs.length}`);

    // Assign publisher Agents to initial posts
    
    const assignedEventConfig = this.assignInitialPostAgents(eventConfig, allAgentConfigs);
    const assignedCount = assignedEventConfig.initial_posts.filter(
      (p) => p['poster_agent_id'] !== undefined && p['poster_agent_id'] !== null,
    ).length;
    reasoningParts.push(`Initial post assignment: ${assignedCount} posts assigned publishers`);

    // Final step: Generate platform configuration
    reportProgress(totalSteps, 'Generating platform configuration...');

    let twitterConfig: PlatformConfig | null = null;
    let redditConfig: PlatformConfig | null = null;

    if (enableTwitter) {
      twitterConfig = new PlatformConfig({
        platform: 'twitter',
        recency_weight: 0.4,
        popularity_weight: 0.3,
        relevance_weight: 0.3,
        viral_threshold: 10,
        echo_chamber_strength: 0.5,
      });
    }

    if (enableReddit) {
      redditConfig = new PlatformConfig({
        platform: 'reddit',
        recency_weight: 0.3,
        popularity_weight: 0.4,
        relevance_weight: 0.3,
        viral_threshold: 15,
        echo_chamber_strength: 0.6,
      });
    }

    const params = new SimulationParameters({
      simulation_id: simulationId,
      project_id: projectId,
      graph_id: graphId,
      simulation_requirement: simulationRequirement,
      time_config: timeConfig,
      agent_configs: allAgentConfigs,
      event_config: assignedEventConfig,
      twitter_config: twitterConfig,
      reddit_config: redditConfig,
      llm_model: this.modelName,
      llm_base_url: this.baseUrl,
      generated_at: new Date().toISOString(),
      generation_reasoning: reasoningParts.join(' | '),
    });

    
    return params;
  }

  // ==========================================================================
  // Context building
  // ==========================================================================

  private buildContext(
    simulationRequirement: string,
    documentText: string,
    entities: EntityNode[],
  ): string {
    const entitySummary = this.summarizeEntities(entities);

    const contextParts: string[] = [
      `## Simulation Requirement\n${simulationRequirement}`,
      `\n## Entity Information (${entities.length} entities)\n${entitySummary}`,
    ];

    let currentLength = contextParts.reduce((sum, p) => sum + p.length, 0);
    const remainingLength = SimulationConfigGeneratorService.MAX_CONTEXT_LENGTH - currentLength - 500;

    if (remainingLength > 0 && documentText) {
      let docText = documentText.substring(0, remainingLength);
      if (documentText.length > remainingLength) {
        docText += '\n...(document truncated)';
      }
      contextParts.push(`\n## Original Document Content\n${docText}`);
    }

    return contextParts.join('\n');
  }

  private summarizeEntities(entities: EntityNode[]): string {
    const lines: string[] = [];
    const byType = new Map<string, EntityNode[]>();

    for (const e of entities) {
      const t = e.getEntityType() || 'Unknown';
      const list = byType.get(t) || [];
      list.push(e);
      byType.set(t, list);
    }

    for (const [entityType, typeEntities] of byType) {
      lines.push(`\n### ${entityType} (${typeEntities.length} entities)`);
      const displayCount = SimulationConfigGeneratorService.ENTITIES_PER_TYPE_DISPLAY;
      const summaryLen = SimulationConfigGeneratorService.ENTITY_SUMMARY_LENGTH;

      for (const e of typeEntities.slice(0, displayCount)) {
        const summary = e.summary || '';
        const summaryPreview = summary.length > summaryLen ? summary.substring(0, summaryLen) + '...' : summary;
        lines.push(`- ${e.name}: ${summaryPreview}`);
      }
      if (typeEntities.length > displayCount) {
        lines.push(`  ... ${typeEntities.length - displayCount} more`);
      }
    }

    return lines.join('\n');
  }

  // ==========================================================================
  // LLM call with retry
  // ==========================================================================

  private async callLlmWithRetry(prompt: string, systemPrompt: string): Promise<Record<string, unknown>> {
    const maxAttempts = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const messages = [
          { role: 'system' as const, content: systemPrompt },
          { role: 'user' as const, content: prompt },
        ];

        const content = await this.llmService.chatWithMessages(messages, {
          temperature: 0.7 - attempt * 0.1,
          responseFormat: { type: 'json_object' },
        });

        if (!content) {
          
          lastError = new Error('LLM returned empty response');
          continue;
        }

        try {
          return parseModelJson<Record<string, unknown>>(content);
        } catch (e) {
          

          const fixed = this.tryFixConfigJson(content);
          if (fixed) return fixed;

          lastError = e as Error;
        }
      } catch (e) {
        
        lastError = e as Error;
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      }
    }

    throw lastError || new Error('LLM call failed');
  }

  private tryFixConfigJson(content: string): Record<string, unknown> | null {
    try {
      const closed = this.closeTruncatedJson(content);
      const result = JSON.parse(closed);
      return typeof result === 'object' && result !== null ? result as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  private closeTruncatedJson(text: string): string {
    let result = text;
    let inString = false;
    let escaped = false;
    let openBraces = 0;
    let openBrackets = 0;

    for (const ch of result) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') { inString = !inString; continue; }
      if (inString) continue;
      if (ch === '{') openBraces++;
      if (ch === '}') openBraces = Math.max(0, openBraces - 1);
      if (ch === '[') openBrackets++;
      if (ch === ']') openBrackets = Math.max(0, openBrackets - 1);
    }

    if (inString) result += '"';
    result += ']'.repeat(openBrackets);
    result += '}'.repeat(openBraces);

    return result;
  }

  // ==========================================================================
  // 多语言提示词辅助（1:1 对应 Python simulation_config_generator.get_prompt 调用）
  // ==========================================================================

  /** 简单 system 提示词：优先 registry，未覆盖时回退到 `fallback` 内联提示词。 */
  private _getSystemPrompt(key: string, fallback: string): string {
    try {
      return this.promptRegistry.getPrompt(key, DEFAULT_LOCALE);
    } catch {
      return fallback;
    }
  }

  /** 预测市场 system 提示词：由 intro + count + outro 拼装，回退到内联提示词。 */
  private _buildMarketSystemPrompt(numMarkets: number, singular: boolean): string {
    const countWord = { 1: 'ONE', 2: 'TWO', 3: 'THREE', 4: 'FOUR', 5: 'FIVE' }[numMarkets] ?? 'ONE';
    try {
      const intro = this.promptRegistry.getPrompt('simulation-config.market_system_intro', DEFAULT_LOCALE);
      const countRule = singular
        ? this.promptRegistry.getPrompt('simulation-config.market_count_singular', DEFAULT_LOCALE)
        : this.promptRegistry.getPrompt('simulation-config.market_count_multi', DEFAULT_LOCALE, {
            count_word: countWord,
            num_markets: numMarkets,
          });
      const outro = this.promptRegistry.getPrompt('simulation-config.market_system_outro', DEFAULT_LOCALE);
      return intro + countRule + outro;
    } catch {
      return `You are a prediction market designer. Create well-formed YES/NO questions that are time-bound, specific, and not foregone conclusions. The question should capture the central uncertainty of the scenario. Return ONLY valid JSON.`;
    }
  }

  // ==========================================================================
  // Time configuration generation
  // ==========================================================================

  private async generateTimeConfig(context: string, numEntities: number): Promise<Record<string, unknown>> {
    const contextTruncated = context.substring(0, SimulationConfigGeneratorService.TIME_CONFIG_CONTEXT_LENGTH);
    const maxAgentsAllowed = Math.max(1, Math.floor(numEntities * 0.9));

    const prompt = `Based on the following simulation requirements, generate a time simulation configuration.

${contextTruncated}

## Task
Please generate a time configuration JSON.

### Basic Principles (for reference only, adjust flexibly based on specific events and participant groups):
- Follow a typical daily activity schedule
- Midnight 0-5am almost no activity (activity coefficient 0.05)
- Morning 6-8am gradually active (activity coefficient 0.4)
- Work hours 9am-6pm moderately active (activity coefficient 0.7)
- Evening 7-10pm is peak time (activity coefficient 1.5)
- After 11pm activity declines (activity coefficient 0.5)
- General pattern: low activity at night, increasing in morning, moderate during work, peak in evening

### Return JSON format (no markdown)

{
    "total_simulation_hours": 72,
    "minutes_per_round": 60,
    "agents_per_hour_min": 5,
    "agents_per_hour_max": 50,
    "peak_hours": [19, 20, 21, 22],
    "off_peak_hours": [0, 1, 2, 3, 4, 5],
    "morning_hours": [6, 7, 8],
    "work_hours": [9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
    "reasoning": "Time configuration explanation for this event"
}

Field descriptions:
- total_simulation_hours (int): Total simulation duration, 24-168 hours, shorter for breaking events, longer for ongoing topics
- minutes_per_round (int): Duration per round, 30-120 minutes, recommended 60 minutes
- agents_per_hour_min (int): Minimum Agents activated per hour (range: 1-${maxAgentsAllowed})
- agents_per_hour_max (int): Maximum Agents activated per hour (range: 1-${maxAgentsAllowed})
- peak_hours (int array): Peak hours, adjust based on event participant groups
- off_peak_hours (int array): Off-peak hours, usually late night/early morning
- morning_hours (int array): Morning hours
- work_hours (int array): Work hours
- reasoning (string): Brief explanation of why this configuration was chosen`;

    const systemPrompt = this._getSystemPrompt(
      'simulation-config.time_system',
      'You are a simulation design expert. Create realistic time-based activity configurations for social media simulations. Return ONLY valid JSON.',
    );

    try {
      return await this.callLlmWithRetry(prompt, systemPrompt);
    } catch (e) {
      
      return this.getDefaultTimeConfig(numEntities);
    }
  }

  private getDefaultTimeConfig(numEntities: number): Record<string, unknown> {
    return {
      total_simulation_hours: 72,
      minutes_per_round: 60,
      agents_per_hour_min: Math.max(1, Math.floor(numEntities / 15)),
      agents_per_hour_max: Math.max(5, Math.floor(numEntities / 5)),
      peak_hours: [19, 20, 21, 22],
      off_peak_hours: [0, 1, 2, 3, 4, 5],
      morning_hours: [6, 7, 8],
      work_hours: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
      reasoning: 'Using default daily schedule configuration (1 hour per round)',
    };
  }

  private parseTimeConfig(result: Record<string, unknown>, numEntities: number): TimeSimulationConfig {
    let agentsPerHourMin = (result['agents_per_hour_min'] as number) || Math.max(1, Math.floor(numEntities / 15));
    let agentsPerHourMax = (result['agents_per_hour_max'] as number) || Math.max(5, Math.floor(numEntities / 5));

    if (agentsPerHourMin > numEntities) {
      
      agentsPerHourMin = Math.max(1, Math.floor(numEntities / 10));
    }
    if (agentsPerHourMax > numEntities) {
      
      agentsPerHourMax = Math.max(agentsPerHourMin + 1, Math.floor(numEntities / 2));
    }
    if (agentsPerHourMin >= agentsPerHourMax) {
      agentsPerHourMin = Math.max(1, Math.floor(agentsPerHourMax / 2));
      
    }

    const rawHours = (result['total_simulation_hours'] as number) || 72;
    const clampedHours = Math.max(24, Math.min(336, rawHours));
    if (rawHours !== clampedHours) {
      
    }

    return new TimeSimulationConfig({
      total_simulation_hours: clampedHours,
      minutes_per_round: Math.max(30, Math.min(120, (result['minutes_per_round'] as number) || 60)),
      agents_per_hour_min: agentsPerHourMin,
      agents_per_hour_max: agentsPerHourMax,
      peak_hours: (result['peak_hours'] as number[]) || [19, 20, 21, 22],
      off_peak_hours: (result['off_peak_hours'] as number[]) || [0, 1, 2, 3, 4, 5],
      off_peak_activity_multiplier: 0.05,
      morning_hours: (result['morning_hours'] as number[]) || [6, 7, 8],
      morning_activity_multiplier: 0.4,
      work_hours: (result['work_hours'] as number[]) || [9, 10, 11, 12, 13, 14, 15, 16, 17, 18],
      work_activity_multiplier: 0.7,
      peak_activity_multiplier: 1.5,
    });
  }

  // ==========================================================================
  // Event configuration generation
  // ==========================================================================

  private async generateEventConfig(
    context: string,
    simulationRequirement: string,
    entities: EntityNode[],
  ): Promise<Record<string, unknown>> {
    const typeExamples: Record<string, string[]> = {};
    for (const e of entities) {
      const etype = e.getEntityType() || 'Unknown';
      if (!typeExamples[etype]) typeExamples[etype] = [];
      if (typeExamples[etype].length < 3) {
        typeExamples[etype].push(e.name);
      }
    }

    const typeInfo = Object.entries(typeExamples)
      .map(([t, examples]) => `- ${t}: ${examples.join(', ')}`)
      .join('\n');

    const contextTruncated = context.substring(0, SimulationConfigGeneratorService.EVENT_CONFIG_CONTEXT_LENGTH);

    const prompt = `Based on the following simulation requirements, generate event configuration.

Simulation requirement: ${simulationRequirement}

${contextTruncated}

## Available Entity Types and Examples
${typeInfo}

## Task
Please generate event configuration JSON:
- Extract hot topic keywords
- Describe public opinion development direction
- Design initial post content, **each post must specify poster_type (publisher type)**

**Important**: poster_type must be selected from the "Available Entity Types" above, so initial posts can be assigned to suitable Agents for publishing.

Return JSON format (no markdown):
{
    "hot_topics": ["keyword1", "keyword2", ...],
    "narrative_direction": "<public opinion development direction description>",
    "initial_posts": [
        {"content": "post content", "poster_type": "entity type (must be selected from available types)"},
        ...
    ],
    "reasoning": "<brief explanation>"
}`;

    const systemPrompt = this._getSystemPrompt(
      'simulation-config.event_system',
      'You are a simulation scenario designer. Create realistic event configurations for social media simulations. Return ONLY valid JSON.',
    );

    try {
      return await this.callLlmWithRetry(prompt, systemPrompt);
    } catch (e) {
      
      return {
        hot_topics: [],
        narrative_direction: '',
        initial_posts: [],
        reasoning: 'Using default configuration',
      };
    }
  }

  private parseEventConfig(result: Record<string, unknown>): EventConfig {
    return new EventConfig({
      initial_posts: (result['initial_posts'] as Array<Record<string, unknown>>) || [],
      hot_topics: (result['hot_topics'] as string[]) || [],
      narrative_direction: (result['narrative_direction'] as string) || '',
    });
  }

  private assignInitialPostAgents(
    eventConfig: EventConfig,
    agentConfigs: AgentActivityConfig[],
  ): EventConfig {
    if (!eventConfig.initial_posts || eventConfig.initial_posts.length === 0) {
      return eventConfig;
    }

    const agentsByType = new Map<string, AgentActivityConfig[]>();
    const agentsByName = new Map<string, AgentActivityConfig>();
    for (const agent of agentConfigs) {
      const etype = agent.entity_type.toLowerCase();
      const list = agentsByType.get(etype) || [];
      list.push(agent);
      agentsByType.set(etype, list);
      agentsByName.set(agent.entity_name.toLowerCase(), agent);
    }

    const typeAliases: Record<string, string[]> = {
      official: ['official', 'university', 'governmentagency', 'government'],
      university: ['university', 'official'],
      mediaoutlet: ['mediaoutlet', 'media'],
      student: ['student', 'person'],
      professor: ['professor', 'expert', 'teacher'],
      alumni: ['alumni', 'person'],
      organization: ['organization', 'ngo', 'company', 'group'],
      person: ['person', 'student', 'alumni'],
    };

    const usedIndices: Record<string, number> = {};

    const updatedPosts = eventConfig.initial_posts.map((post) => {
      const posterType = String(post['poster_type'] || '').toLowerCase();
      const content = String(post['content'] || '');
      let matchedAgentId: number | null = null;

      // 1. Direct type match
      if (agentsByType.has(posterType)) {
        const agents = agentsByType.get(posterType)!;
        const idx = (usedIndices[posterType] || 0) % agents.length;
        matchedAgentId = agents[idx].agent_id;
        usedIndices[posterType] = (usedIndices[posterType] || 0) + 1;
      }
      // 2. Name match
      else if (agentsByName.has(posterType)) {
        matchedAgentId = agentsByName.get(posterType)!.agent_id;
      }
      // 3. Alias match
      else {
        for (const [, aliases] of Object.entries(typeAliases)) {
          if (aliases.includes(posterType)) {
            for (const alias of aliases) {
              if (agentsByType.has(alias)) {
                const agents = agentsByType.get(alias)!;
                const idx = (usedIndices[alias] || 0) % agents.length;
                matchedAgentId = agents[idx].agent_id;
                usedIndices[alias] = (usedIndices[alias] || 0) + 1;
                break;
              }
            }
          }
          if (matchedAgentId !== null) break;
        }
      }

      // 4. Fallback: highest influence agent
      if (matchedAgentId === null) {
        
        if (agentConfigs.length > 0) {
          const sorted = [...agentConfigs].sort((a, b) => b.influence_weight - a.influence_weight);
          matchedAgentId = sorted[0].agent_id;
        } else {
          matchedAgentId = 0;
        }
      }

      

      return {
        content,
        poster_type: post['poster_type'] || 'Unknown',
        poster_agent_id: matchedAgentId,
      };
    });

    const result = new EventConfig({
      ...eventConfig,
      initial_posts: updatedPosts,
    });
    return result;
  }

  // ==========================================================================
  // Prediction market generation
  // ==========================================================================

  private async generatePredictionMarkets(
    context: string,
    simulationRequirement: string,
    eventConfig: EventConfig,
    numMarkets: number = 1,
  ): Promise<Array<Record<string, unknown>>> {
    const clamped = Math.max(1, Math.min(5, Math.floor(numMarkets || 1)));
    const hotTopics = (eventConfig.hot_topics || []).slice(0, 5);
    const singular = clamped === 1;

    // 1:1 对应 Python simulation_config_generator._build_market_system_prompt：
    // 由 market_system_intro + market_count_(singular|multi) + market_system_outro 拼装，
    // registry 未覆盖时回退到内联提示词。
    const systemPrompt = this._buildMarketSystemPrompt(clamped, singular);

    const intentLine = singular
      ? 'Generate ONE prediction market that best captures the central question of this simulation:'
      : `Generate ${clamped} DISTINCT prediction markets covering different angles of this simulation:`;

    const prompt = `Simulation: ${simulationRequirement}

Hot topics: ${hotTopics.length > 0 ? hotTopics.join(', ') : 'N/A'}

Context:
${context.substring(0, 2000)}

${intentLine}
{
  "markets": [
    {
      "question": "Will X happen by Y?",
      "outcome_a": "YES",
      "outcome_b": "NO",
      "initial_probability": 0.65,
      "reasoning": "Why this is THE right question and why you set this probability"
    }
  ]
}`;

    try {
      const messages = [
        { role: 'system' as const, content: systemPrompt },
        { role: 'user' as const, content: prompt },
      ];

      const result = await this.llmService.chatJson(messages, { temperature: 0.5 });

      const marketsRaw = (result['markets'] as Array<Record<string, unknown>>) || [];
      const markets: Array<Record<string, unknown>> = [];

      for (const m of marketsRaw) {
        const question = String(m['question'] || '');
        if (!question) continue;

        let prob = Number(m['initial_probability']) || 0.5;
        prob = Math.max(0.10, Math.min(0.90, prob));

        markets.push({
          question,
          outcome_a: m['outcome_a'] || 'YES',
          outcome_b: m['outcome_b'] || 'NO',
          initial_probability: prob,
          reasoning: m['reasoning'] || '',
        });
      }

      
      return markets;
    } catch (e) {
      
      return [{
        question: 'Will the scenario described have a net positive public reaction?',
        outcome_a: 'YES',
        outcome_b: 'NO',
        initial_probability: 0.55,
        reasoning: 'Fallback — auto-generated from simulation requirement',
      }];
    }
  }

  // ==========================================================================
  // Agent configuration generation
  // ==========================================================================

  private async generateAgentConfigsBatch(
    context: string,
    entities: EntityNode[],
    startIdx: number,
    simulationRequirement: string,
  ): Promise<AgentActivityConfig[]> {
    const entityList = entities.map((e, i) => ({
      agent_id: startIdx + i,
      entity_name: e.name,
      entity_type: e.getEntityType() || 'Unknown',
      summary: e.summary ? e.summary.substring(0, SimulationConfigGeneratorService.AGENT_SUMMARY_LENGTH) : '',
    }));

    const prompt = `Based on the following information, generate social media activity configuration for each entity.

Simulation requirement: ${simulationRequirement}

## Entity List
${JSON.stringify(entityList, null, 2)}

## Task
Generate activity configuration for each entity, note:
- **Time follows typical daily schedule**: Midnight 0-5am almost no activity, evening 7-10pm most active
- **Official institutions** (University/GovernmentAgency): Low activity (0.1-0.3), active during work hours (9-17), slow response (60-240 min), high influence (2.5-3.0)
- **Media** (MediaOutlet): Medium activity (0.4-0.6), active all day (8-23), fast response (5-30 min), high influence (2.0-2.5)
- **Individuals** (Student/Person/Alumni): High activity (0.6-0.9), mainly active in evening (18-23), fast response (1-15 min), low influence (0.8-1.2)
- **Public figures/experts**: Medium activity (0.4-0.6), medium-high influence (1.5-2.0)

Return JSON format (no markdown):
{
    "agent_configs": [
        {
            "agent_id": <must match input>,
            "activity_level": <0.0-1.0>,
            "posts_per_hour": <posting frequency>,
            "comments_per_hour": <commenting frequency>,
            "active_hours": [<active hours list, considering typical daily schedule>],
            "response_delay_min": <minimum response delay in minutes>,
            "response_delay_max": <maximum response delay in minutes>,
            "sentiment_bias": <-1.0 to 1.0>,
            "stance": "<supportive/opposing/neutral/observer>",
            "influence_weight": <influence weight>,
            "financial_style": "<market_maker/speculator/predator/investor>",
            "initial_funds": <starting capital, e.g. 500-5000>,
            "leverage_limit": <max leverage 1-5>,
            "drain_tendency": <0.0-1.0, appetite for draining others' fortune>,
            "spend_power": <0.0-1.0, conversion of spending into influence>,
            "market_bias": <0.0-1.0, 0.5=neutral, >0.5 bullish on fortune rising>
        },
        ...
    ]
}`;

    const systemPrompt = this._getSystemPrompt(
      'simulation-config.agent_system',
      'You are a social media behavior analyst. Create realistic activity patterns for different types of social media users. Return ONLY valid JSON.',
    );

    let llmConfigs: Record<number, Record<string, unknown>> = {};
    try {
      const result = await this.callLlmWithRetry(prompt, systemPrompt);
      const agentConfigs = (result['agent_configs'] as Array<Record<string, unknown>>) || [];
      for (const cfg of agentConfigs) {
        llmConfigs[cfg['agent_id'] as number] = cfg;
      }
    } catch (e) {
      
    }

    const configs: AgentActivityConfig[] = [];
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i];
      const agentId = startIdx + i;
      let cfg = llmConfigs[agentId];

      if (!cfg) {
        cfg = this.generateAgentConfigByRule(entity);
      }

      configs.push(new AgentActivityConfig({
        agent_id: agentId,
        entity_uuid: entity.uuid,
        entity_name: entity.name,
        entity_type: entity.getEntityType() || 'Unknown',
        activity_level: (cfg['activity_level'] as number) ?? 0.5,
        posts_per_hour: (cfg['posts_per_hour'] as number) ?? 0.5,
        comments_per_hour: (cfg['comments_per_hour'] as number) ?? 1.0,
        active_hours: (cfg['active_hours'] as number[]) ?? [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22],
        response_delay_min: (cfg['response_delay_min'] as number) ?? 5,
        response_delay_max: (cfg['response_delay_max'] as number) ?? 60,
        sentiment_bias: (cfg['sentiment_bias'] as number) ?? 0.0,
        stance: (cfg['stance'] as string) || 'neutral',
        influence_weight: (cfg['influence_weight'] as number) ?? 1.0,
        financial_style: (cfg['financial_style'] as AgentActivityConfigData['financial_style']) ?? 'speculator',
        initial_funds: (cfg['initial_funds'] as number) ?? 1000,
        leverage_limit: (cfg['leverage_limit'] as number) ?? 2,
        drain_tendency: (cfg['drain_tendency'] as number) ?? 0.3,
        spend_power: (cfg['spend_power'] as number) ?? 0.1,
        market_bias: (cfg['market_bias'] as number) ?? 0.5,
      }));
    }

    return configs;
  }

  private generateAgentConfigByRule(entity: EntityNode): Record<string, unknown> {
    const entityType = (entity.getEntityType() || 'Unknown').toLowerCase();

    if (['university', 'governmentagency', 'ngo'].includes(entityType)) {
      return {
        activity_level: 0.2,
        posts_per_hour: 0.1,
        comments_per_hour: 0.05,
        active_hours: [9, 10, 11, 12, 13, 14, 15, 16, 17],
        response_delay_min: 60,
        response_delay_max: 240,
        sentiment_bias: 0.0,
        stance: 'neutral',
        influence_weight: 3.0,

        financial_style: 'market_maker',
        initial_funds: 5000,
        leverage_limit: 2,
        drain_tendency: 0.2,
        spend_power: 0.2,
        market_bias: 0.6,
      };
    }
    if (entityType === 'mediaoutlet') {
      return {
        activity_level: 0.5,
        posts_per_hour: 0.8,
        comments_per_hour: 0.3,
        active_hours: [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23],
        response_delay_min: 5,
        response_delay_max: 30,
        sentiment_bias: 0.0,
        stance: 'observer',
        influence_weight: 2.5,

        financial_style: 'investor',
        initial_funds: 3000,
        leverage_limit: 1,
        drain_tendency: 0.1,
        spend_power: 0.5,
        market_bias: 0.5,
      };
    }
    if (['professor', 'expert', 'official'].includes(entityType)) {
      return {
        activity_level: 0.4,
        posts_per_hour: 0.3,
        comments_per_hour: 0.5,
        active_hours: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21],
        response_delay_min: 15,
        response_delay_max: 90,
        sentiment_bias: 0.0,
        stance: 'neutral',
        influence_weight: 2.0,

        financial_style: 'market_maker',
        initial_funds: 2000,
        leverage_limit: 2,
        drain_tendency: 0.2,
        spend_power: 0.3,
        market_bias: 0.5,
      };
    }
    if (entityType === 'student') {
      return {
        activity_level: 0.8,
        posts_per_hour: 0.6,
        comments_per_hour: 1.5,
        active_hours: [8, 9, 10, 11, 12, 13, 18, 19, 20, 21, 22, 23],
        response_delay_min: 1,
        response_delay_max: 15,
        sentiment_bias: 0.0,
        stance: 'neutral',
        influence_weight: 0.8,

        financial_style: 'speculator',
        initial_funds: 800,
        leverage_limit: 3,
        drain_tendency: 0.5,
        spend_power: 0.1,
        market_bias: 0.5,
      };
    }
    if (entityType === 'alumni') {
      return {
        activity_level: 0.6,
        posts_per_hour: 0.4,
        comments_per_hour: 0.8,
        active_hours: [12, 13, 19, 20, 21, 22, 23],
        response_delay_min: 5,
        response_delay_max: 30,
        sentiment_bias: 0.0,
        stance: 'neutral',
        influence_weight: 1.0,

        financial_style: 'speculator',
        initial_funds: 1500,
        leverage_limit: 2,
        drain_tendency: 0.4,
        spend_power: 0.2,
        market_bias: 0.5,
      };
    }

    // Default
    return {
      activity_level: 0.7,
      posts_per_hour: 0.5,
      comments_per_hour: 1.2,
      active_hours: [9, 10, 11, 12, 13, 18, 19, 20, 21, 22, 23],
      response_delay_min: 2,
      response_delay_max: 20,
      sentiment_bias: 0.0,
      stance: 'neutral',
      influence_weight: 1.0,
      financial_style: 'speculator' as const,
      initial_funds: 1200,
      leverage_limit: 2,
      drain_tendency: 0.3,
      spend_power: 0.2,
      market_bias: 0.5,
    };
  }
}
