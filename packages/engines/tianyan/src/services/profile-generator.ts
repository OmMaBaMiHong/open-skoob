import { normalizeAgentKind } from "@skoob/engine-contracts";
import { parseModelJson } from "@skoob/core";
/**
 * Wonderwall Agent Profile Generator
 * Convert entities from the knowledge graph to Wonderwall simulation platform's required Agent Profile format.
 *
 * Translated from backend/app/services/wonderwall_profile_generator.py
 */


import * as fs from 'node:fs';
import type { LlmGateway } from './llm/gateway.js';
import { EntityNode } from './entity-reader.js';
import { classifyAgentType, detectAbilities, detectSecondaryTypes } from './agent-type-classifier.js';
import { AGENT_TEMPLATES, matchAgentTemplateId, agentTemplatePrompt, agentDerivePrompt, type AgentTemplateId } from './agent-templates.js';
import { queryAgentTemplates, querySettings } from './graph-builder.js';
import type { CharacterCard, AgentCardLookup } from "@skoob/core";

/** 画像库 RAG 语义检索过滤条件(分类标签:设定类别/画像定位/流派)。 */
export interface AgentPortraitSearchFilters {
  readonly entityKind?: string;
  readonly agentType?: string;
  readonly genre?: string;
}
/** 画像库 RAG 语义检索函数(命名类型——Node strip-only 模式不支持参数位置内联对象类型)。 */
export type AgentPortraitSearchFn = (
  query: string,
  filters?: AgentPortraitSearchFilters,
  limit?: number,
) => Promise<ReadonlyArray<{ readonly id: string; readonly score: number }>>;
import { Neo4jService } from '../storage/neo4j.js';
import { PromptRegistry, DEFAULT_LOCALE } from './prompts.js';

// ============================================================================
// Types
// ============================================================================

export interface WonderwallAgentProfileData {
  user_id: number;
  user_name: string;
  name: string;
  bio: string;
  persona: string;
  karma: number;
  friend_count: number;
  follower_count: number;
  statuses_count: number;
  risk_tolerance: string;
  age?: number;
  gender?: string;
  mbti?: string;
  country?: string;
  profession?: string;
  interested_topics: string[];
  source_entity_uuid?: string;
  source_entity_type?: string;
  tools_enabled: boolean;
  allowed_tools: string[];
  created_at: string;
  // P0-2:智能体类型与参与度(分类器 classifyAgentType 产出)。
  agent_type?: string;
  plot_participation?: number;
  flow_tags?: string[];
  abilities?: string[];
  /** 模板生成的「能力与资源」整段描述（≠ abilities 标签数组，两者互补）。 */
  abilitiesText?: string;
  secondary_types?: string[];
  /** 关联衍生实体(物品/概念的制造者/来源组织/研发者/实验对象)。 */
  derivedEntities?: ReadonlyArray<{ name: string; type?: string; bio?: string }>;
  /** 统一 14 字段智能体(从画像 LLM 输出透传——供 agent_cards 落全字段)。 */
  appearance?: string;
  goal?: string;
  conflict?: string;
  relationships?: string;
  growth?: string;
}

export class WonderwallAgentProfile {
  user_id: number;
  user_name: string;
  name: string;
  bio: string;
  persona: string;
  karma: number;
  friend_count: number;
  follower_count: number;
  statuses_count: number;
  risk_tolerance: string;
  age?: number;
  gender?: string;
  mbti?: string;
  country?: string;
  profession?: string;
  interested_topics: string[];
  source_entity_uuid?: string;
  source_entity_type?: string;
  tools_enabled: boolean;
  allowed_tools: string[];
  created_at: string;
  agent_type?: string;
  plot_participation?: number;
  flow_tags?: string[];
  abilities?: string[];
  /** 模板生成的「能力与资源」整段描述（≠ abilities 标签数组，两者互补）。 */
  abilitiesText?: string;
  secondary_types?: string[];
  /** 关联衍生实体(物品/概念的制造者/来源组织/研发者/实验对象——生成后各自成为独立智能体)。 */
  derivedEntities?: ReadonlyArray<{ name: string; type?: string; bio?: string }>;
  appearance?: string;
  goal?: string;
  conflict?: string;
  relationships?: string;
  growth?: string;

  constructor(data: Partial<WonderwallAgentProfileData> & { user_id: number; user_name: string; name: string; bio: string; persona: string }) {
    this.user_id = data.user_id;
    this.user_name = data.user_name;
    this.name = data.name;
    this.bio = data.bio;
    this.persona = data.persona;
    this.karma = data.karma ?? 1000;
    this.friend_count = data.friend_count ?? 100;
    this.follower_count = data.follower_count ?? 150;
    this.statuses_count = data.statuses_count ?? 500;
    this.risk_tolerance = data.risk_tolerance ?? 'moderate';
    this.age = data.age;
    this.gender = data.gender;
    this.mbti = data.mbti;
    this.country = data.country;
    this.profession = data.profession;
    this.interested_topics = data.interested_topics ?? [];
    this.source_entity_uuid = data.source_entity_uuid;
    this.source_entity_type = data.source_entity_type;
    this.tools_enabled = data.tools_enabled ?? false;
    this.allowed_tools = data.allowed_tools ?? [];
    this.created_at = data.created_at ?? new Date().toISOString().split('T')[0];
    this.agent_type = data.agent_type;
    this.plot_participation = data.plot_participation;
    this.flow_tags = data.flow_tags;
    this.abilities = data.abilities;
    this.secondary_types = data.secondary_types;
    this.derivedEntities = data.derivedEntities;
    this.appearance = data.appearance;
    this.goal = data.goal;
    this.conflict = data.conflict;
    this.relationships = data.relationships;
    this.growth = data.growth;
    this.abilitiesText = data.abilitiesText;
  }



  toPolymarketFormat(): Record<string, unknown> {
    let userProfile = this.persona || `${this.name} participates in prediction markets.`;
    if (this.profession) {
      userProfile = `${this.profession}. ${userProfile}`;
    }
    return {
      user_id: this.user_id,
      name: this.user_name,
      description: this.bio || `Prediction market trader: ${this.name}`,
      risk_tolerance: this.risk_tolerance,
      user_profile: userProfile,
    };
  }

  toDict(): Record<string, unknown> {
    return {
      user_id: this.user_id,
      user_name: this.user_name,
      name: this.name,
      bio: this.bio,
      persona: this.persona,
      karma: this.karma,
      friend_count: this.friend_count,
      follower_count: this.follower_count,
      statuses_count: this.statuses_count,
      age: this.age,
      gender: this.gender,
      mbti: this.mbti,
      country: this.country,
      profession: this.profession,
      interested_topics: this.interested_topics,
      source_entity_uuid: this.source_entity_uuid,
      source_entity_type: this.source_entity_type,
      created_at: this.created_at,
    };
  }
}

// ============================================================================
// Helper: social metrics from entity type
// ============================================================================

function socialMetricsForEntityType(entityType: string, entity?: EntityNode): Record<string, number> {
  let degree = 1;
  if (entity && entity.relatedEdges && entity.relatedEdges.length > 0) {
    degree = entity.relatedEdges.length;
  } else if (entity && entity.attributes && typeof entity.attributes['degree'] === 'number') {
    degree = entity.attributes['degree'] as number;
  }
  const degreeFactor = Math.min(3.0, 1.0 + (degree - 1) * 0.15);

  const et = entityType.toLowerCase();

  let base: Record<string, number>;
  if (et === 'mediaoutlet' || et === 'socialmediaplatform') {
    base = { karma: 15000, friend_count: 200, follower_count: 50000, statuses_count: 10000 };
  } else if (et === 'university' || et === 'governmentagency' || et === 'organization' || et === 'ngo') {
    base = { karma: 8000, friend_count: 150, follower_count: 20000, statuses_count: 5000 };
  } else if (et === 'publicfigure' || et === 'expert' || et === 'faculty') {
    base = { karma: 5000, friend_count: 300, follower_count: 8000, statuses_count: 3000 };
  } else if (et === 'student' || et === 'alumni') {
    base = { karma: 800, friend_count: 200, follower_count: 300, statuses_count: 500 };
  } else if (et === 'politician' || et === 'official' || et === 'regulator') {
    base = { karma: 6000, friend_count: 250, follower_count: 15000, statuses_count: 4000 };
  } else {
    base = { karma: 1500, friend_count: 120, follower_count: 500, statuses_count: 800 };
  }

  // Deterministic jitter from entity name hash
  let nameHash = 0;
  if (entity && entity.name) {
    for (let i = 0; i < entity.name.length; i++) {
      nameHash = (nameHash * 31 + entity.name.charCodeAt(i)) & 0x7fffffff;
    }
  }
  const jitter = 0.85 + (nameHash % 100) / 100 * 0.30;

  const result: Record<string, number> = {};
  for (const [k, v] of Object.entries(base)) {
    result[k] = Math.max(1, Math.floor(v * degreeFactor * jitter));
  }
  return result;
}

// ============================================================================
// Main Service
// ============================================================================

export class WonderwallProfileGeneratorService {

  private static readonly MBTI_TYPES = [
    'INTJ', 'INTP', 'ENTJ', 'ENTP',
    'INFJ', 'INFP', 'ENFJ', 'ENFP',
    'ISTJ', 'ISFJ', 'ESTJ', 'ESFJ',
    'ISTP', 'ISFP', 'ESTP', 'ESFP',
  ];

  private static readonly COUNTRIES = [
    'China', 'US', 'UK', 'Japan', 'Germany', 'France',
    'Canada', 'Australia', 'Brazil', 'India', 'South Korea',
  ];

  private static readonly INDIVIDUAL_ENTITY_TYPES = [
    'student', 'alumni', 'professor', 'person', 'publicfigure',
    'expert', 'faculty', 'official', 'journalist', 'activist',
    'politician', 'scientist', 'researcher', 'athlete', 'artist',
    'musician', 'author', 'entrepreneur', 'investor', 'diplomat',
    'celebrity', 'ceo', 'executive', 'regulator',
  ];

  private static readonly INDIVIDUAL_TYPE_KEYWORDS = [
    'founder', 'forecaster', 'user', 'trader', 'influencer',
    'analyst', 'advisor', 'leader', 'critic', 'advocate',
    'commentator', 'blogger', 'developer', 'engineer',
  ];

  private static readonly GROUP_ENTITY_TYPES = [
    'university', 'governmentagency', 'organization', 'ngo',
    'mediaoutlet', 'company', 'institution', 'group', 'community',
    'agency', 'platform', 'network', 'protocol', 'framework',
    'fund', 'exchange', 'consortium', 'coalition',
  ];

  private graphId?: string;
  private simulationRequirement: string = '';
  /** 核心主角名单(群像文多主角声明)——分类器优先按名单归主角型。 */
  private coreProtagonists: ReadonlyArray<{ name: string; weight: number }> = [];
  /** 全局智能体库:生成画像时按实体名匹配 → 注入模板改写(⑤ 天衍注入)。 */
  /**
   * 查卡（模板匹配）。用 `AgentCardLookup` 而不是具体的 `AgentCardStore`：
   * 存储从 SQLite 迁到 PG 时，引擎不必跟着改 —— 接口允许同步或异步实现。
   */
  private readonly characterCardStore?: AgentCardLookup;
  /** 国际化:zh=中文智能体(默认) / en=英文智能体,跟随书/项目语言配置。 */
  private language: "zh" | "en" = "zh";
  /** 画像库 RAG 语义检索(⑤ 匹配:优先按分类+语义找相似画像卡)。 */
  private readonly agentPortraitSearch?: AgentPortraitSearchFn;

  constructor(
    private readonly llmService: LlmGateway,
    private readonly promptRegistry: PromptRegistry,
    private readonly neo4jService?: Neo4jService,
    /** 全局智能体库(⑤ 注入:实体名匹配模板 → 画像改写)。 */
    characterCardStore?: AgentCardLookup,
    /** 画像库 RAG 语义检索(优先于 findByName 精确匹配;缺省退纯 LLM)。 */
    agentPortraitSearch?: AgentPortraitSearchFn,
  ) {
    this.characterCardStore = characterCardStore;
    this.agentPortraitSearch = agentPortraitSearch;
  }

  /** 设定类别 → 画像卡 kind 映射(匹配第一维:类型对齐——人物对人物,器物对器物)。 */
  private entityTypeToCardKind(entityType: string): string | undefined {
    return normalizeAgentKind(entityType) || undefined;
  }

  /** 国际化:设置智能体生成语言(zh/en),prompt 与输出跟随。 */
  setLanguage(language: "zh" | "en"): void {
    this.language = language;
  }

  setGraphId(graphId: string): void {
    this.graphId = graphId;
  }

  setSimulationRequirement(requirement: string): void {
    this.simulationRequirement = requirement;
  }

  // ==========================================================================
  // Profile generation from single entity
  // ==========================================================================

  async generateProfileFromEntity(
    entity: EntityNode,
    userId: number,
    useLlm: boolean = true,
  ): Promise<WonderwallAgentProfile> {
    const entityType = entity.getEntityType() || 'Entity';
    const name = entity.name;
    const userName = this.generateUsername(name);
    const context = this.buildEntityContext(entity);

    let profileData: Record<string, unknown>;

    if (useLlm) {
      // ⑤ 天衍注入(匹配条件 = 类型对齐 + 定位优先 + 语义打分):
      // 1. RAG 画像库语义检索:实体名+特征 → 画像库 top-k,按 entityKind(设定类别)/agentType(定位)过滤。
      // 2. 命中 → 取画像卡注入改写(真实经历蓝本);未命中 → 退回 findByName 精确匹配。
      // 3. 都未命中 → 纯 LLM 生成。
      let matchedCard: CharacterCard | undefined;
      try {
        const entityKindFilter = this.entityTypeToCardKind(entityType);
        const agentTypeFilter = classifyAgentType(entity, this.coreProtagonists).agentType;
        const hits = this.agentPortraitSearch
          ? await this.agentPortraitSearch(
            `${name} ${entity.summary ?? ""}`.trim().slice(0, 500),
            { ...(entityKindFilter ? { entityKind: entityKindFilter } : {}), ...(agentTypeFilter ? { agentType: agentTypeFilter } : {}) },
            5,
          )
          : [];
        if (hits.length > 0 && this.characterCardStore) {
          const card = await this.characterCardStore.get(hits[0].id);
          if (card) matchedCard = card;
        }
        if (!matchedCard) {
          const found = this.characterCardStore
            ? await this.characterCardStore.findByName(name)
            : undefined;
          const cards = found?.filter((c) => c.status === "active");
          matchedCard = cards && cards.length > 0 ? cards[0] : undefined;
        }
      } catch {
        // 库/RAG 不可用时退化为纯 LLM 生成。
      }
      profileData = await this.generateProfileWithLlm(
        name, entityType, entity.summary, entity.attributes, context, matchedCard,
      );
    } else {
      profileData = this.generateProfileRuleBased(
        name, entityType, entity.summary, entity.attributes,
      );
    }

    // Derive risk_tolerance
    let riskTolerance = profileData['risk_tolerance'] as string | undefined;
    if (!riskTolerance) {
      riskTolerance = WonderwallProfileGeneratorService.inferRiskTolerance(
        entityType, profileData['mbti'] as string | undefined,
        profileData['profession'] as string | undefined, name,
      );
    }

    // Derive social metrics
    const socialDefaults = socialMetricsForEntityType(entityType, entity);
    // P0-2:按实体类型/名称分类智能体(主角/反派/势力代表…)+ 参与度权重。
    // 声明名单优先:核心主角按声明权重归主角型。
    const classified = classifyAgentType(entity, this.coreProtagonists);

    return new WonderwallAgentProfile({
      user_id: userId,
      user_name: userName,
      name,
      bio: (profileData['bio'] as string) || `${entityType}: ${name}`,
      persona: (profileData['persona'] as string) || entity.summary || `A ${entityType} named ${name}.`,
      risk_tolerance: riskTolerance,
      karma: (profileData['karma'] as number) || socialDefaults['karma'],
      friend_count: (profileData['friend_count'] as number) || socialDefaults['friend_count'],
      follower_count: (profileData['follower_count'] as number) || socialDefaults['follower_count'],
      statuses_count: (profileData['statuses_count'] as number) || socialDefaults['statuses_count'],
      age: profileData['age'] as number | undefined,
      gender: profileData['gender'] as string | undefined,
      mbti: profileData['mbti'] as string | undefined,
      country: profileData['country'] as string | undefined,
      profession: profileData['profession'] as string | undefined,
      interested_topics: (profileData['interested_topics'] as string[]) || [],
      source_entity_uuid: entity.uuid,
      source_entity_type: entityType,
      agent_type: classified.agentType,
      plot_participation: classified.plotParticipation,
      flow_tags: [...classified.flowTags],
      // abilities 是从图谱属性正则抽的**能力标签**（"火系异能"）；
      // abilitiesText 是模板写的**能力与资源整段描述**。两者互补，别互相顶掉——
      // 此前只留标签，模板辛苦生成的描述在落盘前就没了。
      abilities: detectAbilities(entity),
      abilitiesText: typeof profileData["abilities"] === "string"
        ? (profileData["abilities"] as string)
        : Array.isArray(profileData["abilities"])
          ? (profileData["abilities"] as unknown[]).map(String).join("、")
          : undefined,
      secondary_types: detectSecondaryTypes(entity),
      appearance: profileData["appearance"] as string | undefined,
      goal: profileData["goal"] as string | undefined,
      conflict: profileData["conflict"] as string | undefined,
      relationships: profileData["relationships"] as string | undefined,
      growth: profileData["growth"] as string | undefined,
      // 关联衍生:物品/概念档案中牵出的制造者/来源组织/研发者/实验对象,
      // 批量流程(generateProfilesFromEntities)据此生成独立智能体。
      derivedEntities: Array.isArray(profileData['derived_entities'])
        ? (profileData['derived_entities'] as Array<Record<string, unknown>>)
            .map((d) => ({
              name: String(d.name ?? '').trim(),
              type: String(d.type ?? '').trim() || undefined,
              bio: String(d.bio ?? '').trim(),
            }))
            .filter((d) => d.name.length > 0)
        : undefined,
    });
  }

  generateUsername(name: string): string {
    let username = name.toLowerCase().replace(/ /g, '_');
    username = username.replace(/[^a-zA-Z0-9_]/g, '');
    const suffix = Math.floor(Math.random() * 900) + 100;
    return `${username}_${suffix}`;
  }

  static inferRiskTolerance(
    entityType: string,
    mbti?: string,
    profession?: string,
    entityName: string = '',
  ): string {
    const nameLower = entityName.toLowerCase();
    const highRiskKeywords = ['hedge fund', 'venture', 'trading', 'capital', 'defi', 'prediction market', 'polymarket', 'augur'];
    const lowRiskKeywords = ['stablecoin', 'usdc', 'usdt', 'reserve', 'treasury'];

    if (highRiskKeywords.some((w) => nameLower.includes(w))) return 'high';
    if (lowRiskKeywords.some((w) => nameLower.includes(w))) return 'low';

    const etLower = entityType.toLowerCase();
    if (['governmentagency', 'ngo', 'institution', 'university'].includes(etLower)) {
      return 'low';
    }
    if (['company', 'mediaoutlet', 'organization'].includes(etLower)) {
      if (entityName) {
        let h = 0;
        for (let i = 0; i < entityName.length; i++) {
          h = (h * 31 + entityName.charCodeAt(i)) & 0x7fffffff;
        }
        return ['low', 'moderate', 'high'][(h < 0 ? -h : h) % 3];
      }
      return 'moderate';
    }
    if (mbti && mbti.length === 4) {
      if (mbti[1] === 'N' && mbti[3] === 'P') return 'high';
      if (mbti[1] === 'S' && mbti[3] === 'J') return 'low';
    }
    if (profession) {
      const p = profession.toLowerCase();
      if (['trader', 'investor', 'entrepreneur', 'activist'].some((w) => p.includes(w))) return 'high';
      if (['accountant', 'official', 'administrator', 'lawyer'].some((w) => p.includes(w))) return 'low';
    }
    return ['high', 'moderate', 'moderate', 'low'][Math.floor(Math.random() * 4)];
  }

  // ==========================================================================
  // Graph search for entity enrichment
  // ==========================================================================

  private async searchGraphForEntity(entity: EntityNode): Promise<{
    facts: string[];
    nodeSummaries: string[];
    context: string;
  }> {
    const result = { facts: [] as string[], nodeSummaries: [] as string[], context: '' };

    if (!this.neo4jService || !this.graphId) {
      return result;
    }

    const entityName = entity.name;

    try {
      // Search edges (facts) via Neo4j text search
      const edgeRows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph {id: \$graphId})-[:HAS_ENTITY]->(n)-[r]->(m)
         WHERE toLower(n.name) CONTAINS toLower(\$query) OR toLower(m.name) CONTAINS toLower(\$query)
         RETURN r.fact AS fact
         LIMIT 30`,
        { graphId: this.graphId, query: entityName },
      );
      const allFacts = new Set<string>();
      for (const row of edgeRows) {
        const fact = row.fact as string;
        if (fact) allFacts.add(fact);
      }
      result.facts = [...allFacts];

      // Search nodes
      const nodeRows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (g:Graph {id: \$graphId})-[:HAS_ENTITY]->(n)
         WHERE toLower(n.name) CONTAINS toLower(\$query)
         RETURN n.summary AS summary, n.name AS name
         LIMIT 20`,
        { graphId: this.graphId, query: entityName },
      );
      const allSummaries = new Set<string>();
      for (const row of nodeRows) {
        const summary = row.summary as string;
        if (summary) allSummaries.add(summary);
        const name = row.name as string;
        if (name && name !== entityName) {
          allSummaries.add(`Related Entity: ${name}`);
        }
      }
      result.nodeSummaries = [...allSummaries];

      // Build combined context
      const contextParts: string[] = [];
      if (result.facts.length > 0) {
        contextParts.push('Fact Information:\n' + result.facts.slice(0, 20).map((f) => `- ${f}`).join('\n'));
      }
      if (result.nodeSummaries.length > 0) {
        contextParts.push('Related Entities:\n' + result.nodeSummaries.slice(0, 10).map((s) => `- ${s}`).join('\n'));
      }
      result.context = contextParts.join('\n\n');

      
    } catch (e) {
      
    }

    return result;
  }

  buildEntityContext(entity: EntityNode): string {
    const contextParts: string[] = [];

    // 1. Entity attributes
    if (entity.attributes) {
      const attrs: string[] = [];
      for (const [key, value] of Object.entries(entity.attributes)) {
        if (value && String(value).trim()) {
          attrs.push(`- ${key}: ${value}`);
        }
      }
      if (attrs.length > 0) {
        contextParts.push('### Entity Attributes\n' + attrs.join('\n'));
      }
    }

    // 2. Related edges
    const existingFacts = new Set<string>();
    if (entity.relatedEdges && entity.relatedEdges.length > 0) {
      const relationships: string[] = [];
      for (const edge of entity.relatedEdges) {
        const fact = edge.fact || '';
        const edgeName = edge.edge_name || '';
        const direction = edge.direction || '';

        if (fact) {
          relationships.push(`- ${fact}`);
          existingFacts.add(fact);
        } else if (edgeName) {
          if (direction === 'outgoing') {
            relationships.push(`- ${entity.name} --[${edgeName}]--> (related entity)`);
          } else {
            relationships.push(`- (related entity) --[${edgeName}]--> ${entity.name}`);
          }
        }
      }
      if (relationships.length > 0) {
        contextParts.push('### Related Facts and Relationships\n' + relationships.join('\n'));
      }
    }

    // 3. Related nodes
    if (entity.relatedNodes && entity.relatedNodes.length > 0) {
      const relatedInfo: string[] = [];
      for (const node of entity.relatedNodes) {
        const nodeName = node.name || '';
        const nodeLabels = node.labels || [];
        const nodeSummary = node.summary || '';

        const customLabels = nodeLabels.filter((l) => l !== 'Entity' && l !== 'Node');
        const labelStr = customLabels.length > 0 ? ` (${customLabels.join(', ')})` : '';

        if (nodeSummary) {
          relatedInfo.push(`- **${nodeName}**${labelStr}: ${nodeSummary}`);
        } else {
          relatedInfo.push(`- **${nodeName}**${labelStr}`);
        }
      }
      if (relatedInfo.length > 0) {
        contextParts.push('### Related Entity Information\n' + relatedInfo.join('\n'));
      }
    }

    return contextParts.join('\n\n');
  }

  // ==========================================================================
  // Entity type classification
  // ==========================================================================

  private isIndividualEntity(entityType: string): boolean {
    const et = entityType.toLowerCase().replace(/ /g, '');
    if (WonderwallProfileGeneratorService.INDIVIDUAL_ENTITY_TYPES.includes(et)) return true;
    for (const keyword of WonderwallProfileGeneratorService.INDIVIDUAL_TYPE_KEYWORDS) {
      if (et.includes(keyword)) return true;
    }
    if (this.isGroupEntity(entityType)) return false;
    return true;
  }

  private isGroupEntity(entityType: string): boolean {
    const et = entityType.toLowerCase().replace(/ /g, '');
    return WonderwallProfileGeneratorService.GROUP_ENTITY_TYPES.includes(et);
  }

  // ==========================================================================
  // LLM-based profile generation
  // ==========================================================================

  /** 图谱新增分类 → 生成用内置模板(无 prompts 的新分类按域映射到同域内置模板)。 */
  private static readonly GRAPH_TEMPLATE_FALLBACK: Readonly<Record<string, AgentTemplateId>> = {
    race: "person",
    force: "ability",
    skill: "ability",
    profession: "profession",
    artifact: "artifact",
    faction: "faction",
    location: "location",
    event: "concept",
    concept: "concept",
    system: "concept",
    genre: "concept",
  };

  /**
   * 查询接入点:分类模板先查图谱 AgentTemplate(统一底层——拆书新增分类
   * 注册后立即生效,不依赖代码);未命中(或仅内置副本)返回 null,
   * 调用方 fallback 内置代码模板。
   */
  private async resolveGraphTemplate(
    entityName: string,
  ): Promise<{ templateId: AgentTemplateId; extraInstruction: string } | null> {
    if (!this.neo4jService) return null;
    try {
      const hits = await queryAgentTemplates(this.neo4jService, { entityName });
      // 只认图谱新增分类(deconstruction/manual);内置模板副本由代码模板负责。
      const novel = hits.find((t) => t.source === "deconstruction" || t.source === "manual");
      if (!novel) return null;
      const fallback = WonderwallProfileGeneratorService.GRAPH_TEMPLATE_FALLBACK[novel.domain];
      return {
        templateId: fallback ?? "concept",
        extraInstruction: novel.content,
      };
    } catch {
      return null;
    }
  }

  /** 种族候选清单:person/creature 生成时注入图谱 race 域设定(贞子→鬼物,不归人类)。 */
  private async loadRaceCandidates(): Promise<string> {
    if (!this.neo4jService) return "";
    try {
      const races = await querySettings(this.neo4jService, { domain: "race" });
      return races.map((r) => r.name).join("、").slice(0, 800);
    } catch {
      return "";
    }
  }

  private async generateProfileWithLlm(
    entityName: string,
    entityType: string,
    entitySummary: string,
    entityAttributes: Record<string, unknown>,
    context: string,
    characterCard?: CharacterCard,
  ): Promise<Record<string, unknown>> {
    // 分类型模板:按实体名/类型关键词匹配智能体分类(person/faction/profession/
    // artifact/ability/concept/location),用分类对应提示词生成档案——
    // 不再走英文名单 fallback(中文本体类型此前全部落人物模板,概念/物品/
    // 职业被拟人化成"人")。国际化:默认中文,按 language 配置选择。
    let templateId = matchAgentTemplateId(entityName, entityType);
    let extraInstruction = "";
    const graphTemplate = await this.resolveGraphTemplate(entityName);
    if (graphTemplate) {
      templateId = graphTemplate.templateId;
      extraInstruction = graphTemplate.extraInstruction;
    }
    const lang = this.language ?? "zh";
    let systemPrompt = agentTemplatePrompt(templateId, lang);
    // 种族域设定注入:生物类角色从设定种族体系中选(不发明清单外的种族)。
    if (templateId === "person" || templateId === "creature") {
      const raceList = await this.loadRaceCandidates();
      if (raceList) {
        systemPrompt += `\n\n本设定世界的种族体系(为角色选择其一,不要发明清单之外的种族):\n${raceList}`;
      }
    }
    if (extraInstruction) {
      systemPrompt += `\n\n分类补充说明(该实体所属分类的派生规则,档案必须符合):\n${extraInstruction}`;
    }
    const userPrompt = this.buildAgentUserPrompt(templateId, entityName, entityType, entitySummary, entityAttributes, context, characterCard);

    const messages = [
      { role: 'system' as const, content: systemPrompt },
      { role: 'user' as const, content: userPrompt },
    ];

    const maxAttempts = 3;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const content = await this.llmService.chatWithMessages(messages, {
          temperature: 0.7 - attempt * 0.1,
          responseFormat: { type: 'json_object' },
        });

        if (!content) {
          
          lastError = new Error('LLM returned empty response');
          continue;
        }

        try {
          const result = parseModelJson<Record<string, unknown>>(content);

          if (!result['bio']) {
            result['bio'] = entitySummary ? entitySummary.substring(0, 200) : `${entityType}: ${entityName}`;
          }
          if (!result['persona']) {
            result['persona'] = entitySummary || `${entityName} is a ${entityType}.`;
          }

          return result;
        } catch (je) {
          

          const fixed = this.tryFixJson(content, entityName, entityType, entitySummary);
          if (fixed['_fixed']) {
            delete fixed['_fixed'];
            return fixed;
          }
          lastError = je as Error;
        }
      } catch (e) {
        
        lastError = e as Error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }

    
    return this.generateProfileRuleBased(entityName, entityType, entitySummary, entityAttributes);
  }

  /**
   * 派生实例:职业/物品/概念类名词实体不直接拟人化——
   * 先由 LLM 按分类派生提示词派生出具象实例(镇魂将·李维明、
   * 殖装机甲·雷神1号、大地母神…),每个实例再作为独立智能体生成。
   */
  async deriveInstances(
    entityName: string,
    entityType: string,
    entitySummary: string,
    genreContext?: string,
  ): Promise<ReadonlyArray<{ name: string; bio: string; tier?: string; abilities?: string[]; limits?: string; style?: string }>> {
    const lang = this.language ?? "zh";
    // 图谱新增分类(拆书注册):content 即分类定义+派生规则——直接作派生提示。
    const graphTemplate = await this.resolveGraphTemplate(entityName);
    if (graphTemplate) {
      try {
        const prompt = `${graphTemplate.extraInstruction}

该分类是「${entityName}」的类别/体系,派生 ${4} 个具象实例。
输出 JSON 数组:[{"name": "实例名(类别+具体名,如「螳螂族·刀锋长老」)", "bio": "一句话特征"}]
只输出数组,不要多余文本。`;
        const content = await this.llmService.chatWithMessages(
          [
            { role: "system" as const, content: lang === "zh"
              ? "你是世界设定派生助手。只输出要求的 JSON 数组,不要多余文本。"
              : "You are a world-setting derivation assistant. Output only the requested JSON array, no extra text." },
            { role: "user" as const, content: prompt },
          ],
          { temperature: 0.6, responseFormat: { type: "json_object" } },
        );
        if (!content) return [];
        const parsed = this.extractJson(content) as unknown;
        const list = Array.isArray(parsed) ? parsed
          : (parsed as { instances?: unknown }).instances
            ? (parsed as { instances: unknown }).instances
            : [];
        return (Array.isArray(list) ? list : [])
          .map((it) => {
            const rec = it as Record<string, unknown>;
            const name = String(rec.name ?? "").trim();
            return name ? { name, bio: String(rec.bio ?? "").trim() } : null;
          })
          .filter((x): x is { name: string; bio: string } => x !== null);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[tianyan] graph-template derive failed for ${entityName}: ${message}`);
        return [];
      }
    }
    const templateId = matchAgentTemplateId(entityName, entityType);
    const def = AGENT_TEMPLATES[templateId];
    if (def.derive !== "derive") return [];
    const derivePrompt = agentDerivePrompt(templateId, lang, {
      name: entityName,
      count: def.deriveCount,
      naming: def.deriveNaming,
      ...(entitySummary ? { summary: entitySummary.slice(0, 300) } : {}),
      // 流派设定注入:称谓体系/境界体系按世界观推断,不写死模板。
      ...(genreContext?.trim() ? { genreContext: `世界观设定参考:\n${genreContext.trim().slice(0, 1500)}` } : { genreContext: "" }),
    });
    if (!derivePrompt) return [];
    try {
      const content = await this.llmService.chatWithMessages(
        [
          { role: "system" as const, content: lang === "zh"
            ? "你是世界设定派生助手。只输出要求的 JSON 数组,不要多余文本。"
            : "You are a world-setting derivation assistant. Output only the requested JSON array, no extra text." },
          { role: "user" as const, content: derivePrompt },
        ],
        { temperature: 0.6, responseFormat: { type: "json_object" } },
      );
      if (!content) return [];
      const parsed = this.extractJson(content) as unknown;
      const list = Array.isArray(parsed) ? parsed
        : (parsed as { instances?: unknown }).instances
          ? (parsed as { instances: unknown }).instances
          : [];
      return (Array.isArray(list) ? list : [])
        .map((it) => {
          const rec = it as Record<string, unknown>;
          const name = String(rec.name ?? "").trim();
          return name ? { name, bio: String(rec.bio ?? "").trim() } : null;
        })
        .filter((x): x is { name: string; bio: string } => x !== null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] derive instances failed for ${entityName}: ${message}`);
      return [];
    }
  }

  /** 剥离 ```json 代码块围栏后解析 JSON(LLM 输出常带围栏)。 */
  private extractJson(content: string): unknown {
    return parseModelJson(content);
  }

  /**
   * 关联衍生:从物品/概念的背景中牵出制造者/来源组织/研发者/实验对象
   * (清风剑→铸剑大师李鸿章;T病毒→伞公司/斯威克博士/爱丽丝)。
   * 独立 LLM 调用(不依赖档案 JSON 的 derived_entities 字段——LLM 遵守度
   * 不可靠,专注单一任务的调用更稳)。
   */
  async deriveRelatedEntities(
    entityName: string,
    entityType: string,
  ): Promise<ReadonlyArray<{ name: string; type?: string; bio?: string }>> {
    const templateId = matchAgentTemplateId(entityName, entityType);
    const related = AGENT_TEMPLATES[templateId].relatedPrompts;
    const lang = this.language ?? "zh";
    const prompt = related[lang].replace(/\{name\}/g, entityName);
    if (!prompt) return [];
    try {
      const content = await this.llmService.chatWithMessages(
        [
          { role: "system" as const, content: lang === "zh"
            ? "你是世界设定关联助手。只输出要求的 JSON 数组,不要多余文本。"
            : "You are a world-setting relation assistant. Output only the requested JSON array, no extra text." },
          { role: "user" as const, content: prompt },
        ],
        { temperature: 0.6, responseFormat: { type: "json_object" } },
      );
      if (!content) return [];
      const parsed = this.extractJson(content) as unknown;
      const list = Array.isArray(parsed) ? parsed
        : (parsed as { entities?: unknown }).entities
          ? (parsed as { entities: unknown }).entities
          : [];
      const out: Array<{ name: string; type?: string; bio?: string; tier?: string; abilities?: string[]; limits?: string; style?: string }> = [];
      for (const it of (Array.isArray(list) ? list : [])) {
        const rec = it as Record<string, unknown>;
        const name = String(rec.name ?? "").trim();
        if (!name) continue;
        const abilities = Array.isArray(rec.abilities)
          ? (rec.abilities as unknown[]).map((a) => String(a ?? "")).filter((x) => x.length > 0)
          : undefined;
        out.push({
          name,
          type: String(rec.type ?? "").trim() || undefined,
          bio: String(rec.bio ?? "").trim(),
          tier: String(rec.tier ?? "").trim() || undefined,
          abilities,
          limits: String(rec.limits ?? "").trim() || undefined,
          style: String(rec.style ?? "").trim() || undefined,
        });
      }
      return out;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[tianyan] related entities failed for ${entityName}: ${message}`);
      return [];
    }
  }

  /** 构建分类模板的 user prompt(实体信息注入)。 */
  private buildAgentUserPrompt(
    templateId: AgentTemplateId,
    entityName: string,
    entityType: string,
    entitySummary: string,
    entityAttributes: Record<string, unknown>,
    context: string,
    characterCard?: CharacterCard,
  ): string {
    const attrsStr = entityAttributes ? JSON.stringify(entityAttributes) : "None";
    const contextStr = context ? context.substring(0, 3000) : "No additional context";
    const lang = this.language ?? "zh";
    const cardBlock = characterCard
      ? `\n\n参考智能体(可改写):\n${characterCard.persona ?? ""}\n${characterCard.bio ?? ""}`
      : "";
    if (lang === "zh") {
      return `目标实体：${entityName}
实体类型：${entityType}
实体摘要：${entitySummary || "无"}
实体属性：${attrsStr}
背景上下文：${contextStr}
请按分类「${AGENT_TEMPLATES[templateId].label}」的档案风格,为「${entityName}」生成智能体档案(persona/bio)。${cardBlock}`;
    }
    return `Target entity: ${entityName}
Entity type: ${entityType}
Entity summary: ${entitySummary || "none"}
Entity attributes: ${attrsStr}
Context: ${contextStr}
Generate the agent profile (persona/bio) for "${entityName}" following the "${AGENT_TEMPLATES[templateId].label}" archive style.${cardBlock}`;
  }

  private tryFixJson(
    content: string,
    entityName: string,
    entityType: string,
    entitySummary: string = '',
  ): Record<string, unknown> {
    // 1. Try to close truncation and parse
    try {
      const closed = this.closeTruncatedJson(content);
      const result = JSON.parse(closed) as Record<string, unknown>;
      result['_fixed'] = true;
      return result;
    } catch {
      // Continue
    }

    // 2. Scrape partial fields
    const closed = this.closeTruncatedJson(content);
    const bioMatch = closed.match(/"bio"\s*:\s*"([^"]*)"/);
    const personaMatch = closed.match(/"persona"\s*:\s*"([^"]*)"/);

    const bio = bioMatch ? bioMatch[1] : (entitySummary ? entitySummary.substring(0, 200) : `${entityType}: ${entityName}`);
    const persona = personaMatch ? personaMatch[1] : (entitySummary || `${entityName} is a ${entityType}.`);

    if (bioMatch || personaMatch) {
      
      return { bio, persona, _fixed: true };
    }

    // 3. Complete failure
    
    return {
      bio: entitySummary ? entitySummary.substring(0, 200) : `${entityType}: ${entityName}`,
      persona: entitySummary || `${entityName} is a ${entityType}.`,
    };
  }

  private closeTruncatedJson(text: string): string {
    let result = text;
    let inString = false;
    let escaped = false;
    let openBraces = 0;
    let openBrackets = 0;

    for (const ch of result) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\\\') { escaped = true; continue; }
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
  // Prompts
  // ==========================================================================

  private getSystemPrompt(isIndividual: boolean): string {
    // 1:1 对应 Python wonderwall_profile_generator._get_system_prompt：
    // 通过多语言注册表查找 system_individual / system_group，registry 未覆盖时回退到内联提示词。
    const key = isIndividual
      ? 'profile-generator.system_individual'
      : 'profile-generator.system_group';
    try {
      return this.promptRegistry.getPrompt(key, DEFAULT_LOCALE);
    } catch {
      if (isIndividual) {
        return `You are a persona generation expert. Given an entity from a knowledge graph, create a rich, detailed social media persona. Return ONLY valid JSON.`;
      }
      return `You are an organizational communications expert. Given an institutional entity from a knowledge graph, create a detailed social media account persona for that organization. Return ONLY valid JSON.`;
    }
  }

  // ==========================================================================

  private generateProfileRuleBased(
    entityName: string,
    entityType: string,
    entitySummary: string,
    entityAttributes: Record<string, unknown>,
  ): Record<string, unknown> {
    const etLower = entityType.toLowerCase();
    const random = (min: number, max: number) => Math.floor(Math.random() * (max - min + 1)) + min;
    const pick = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

    if (etLower === 'student' || etLower === 'alumni') {
      return {
        bio: `${entityType} with interests in academics and social issues.`,
        persona: `${entityName} is a ${etLower} who is actively engaged in academic and social discussions. They enjoy sharing perspectives and connecting with peers.`,
        age: random(18, 30),
        gender: pick(['male', 'female']),
        mbti: pick(WonderwallProfileGeneratorService.MBTI_TYPES),
        country: pick(WonderwallProfileGeneratorService.COUNTRIES),
        profession: 'Student',
        interested_topics: ['Education', 'Social Issues', 'Technology'],
      };
    }

    if (etLower === 'publicfigure' || etLower === 'expert' || etLower === 'faculty') {
      return {
        bio: `Expert and thought leader in their field.`,
        persona: `${entityName} is a recognized ${etLower} who shares insights and opinions on important matters. They are known for their expertise and influence in public discourse.`,
        age: random(35, 60),
        gender: pick(['male', 'female']),
        mbti: pick(['ENTJ', 'INTJ', 'ENTP', 'INTP']),
        country: pick(WonderwallProfileGeneratorService.COUNTRIES),
        profession: (entityAttributes['occupation'] as string) || 'Expert',
        interested_topics: ['Politics', 'Economics', 'Culture & Society'],
      };
    }

    if (etLower === 'mediaoutlet' || etLower === 'socialmediaplatform') {
      return {
        bio: `Official account for ${entityName}. News and updates.`,
        persona: `${entityName} is a media entity that reports news and facilitates public discourse. The account shares timely updates and engages with the audience on current events.`,
        age: 30,
        gender: 'other',
        mbti: 'ISTJ',
        country: 'China',
        profession: 'Media',
        interested_topics: ['General News', 'Current Events', 'Public Affairs'],
      };
    }

    if (['university', 'governmentagency', 'ngo', 'organization'].includes(etLower)) {
      return {
        bio: `Official account of ${entityName}.`,
        persona: `${entityName} is an institutional entity that communicates official positions, announcements, and engages with stakeholders on relevant matters.`,
        age: 30,
        gender: 'other',
        mbti: 'ISTJ',
        country: 'China',
        profession: entityType,
        interested_topics: ['Public Policy', 'Community', 'Official Announcements'],
      };
    }

    // Default
    return {
      bio: entitySummary ? entitySummary.substring(0, 500) : `${entityType}: ${entityName}`,
      persona: entitySummary || `${entityName} is a ${etLower} participating in social discussions.`,
      age: random(25, 50),
      gender: pick(['male', 'female']),
      mbti: pick(WonderwallProfileGeneratorService.MBTI_TYPES),
      country: pick(WonderwallProfileGeneratorService.COUNTRIES),
      profession: entityType,
      interested_topics: ['General', 'Social Issues'],
    };
  }

  // ==========================================================================
  // Batch generation
  // ==========================================================================

  static interleaveByType(entities: EntityNode[]): EntityNode[] {
    const buckets = new Map<string, EntityNode[]>();
    for (const e of entities) {
      const etype = (e.getEntityType() || 'Entity').toLowerCase();
      const list = buckets.get(etype) || [];
      list.push(e);
      buckets.set(etype, list);
    }

    const individualKeys: string[] = [];
    const groupKeys: string[] = [];
    const individualSet = new Set([
      'person', 'publicfigure', 'expert', 'faculty', 'student',
      'alumni', 'journalist', 'activist', 'politician', 'official',
      'cryptofounder', 'electionforecaster', 'predictionmarketuser',
      'cryptoinfluencer', 'regulatoryofficial',
    ]);

    for (const key of buckets.keys()) {
      if (individualSet.has(key)) {
        individualKeys.push(key);
      } else {
        groupKeys.push(key);
      }
    }

    const orderedKeys = [...individualKeys, ...groupKeys];
    for (const key of buckets.keys()) {
      if (!orderedKeys.includes(key)) {
        orderedKeys.push(key);
      }
    }

    const result: EntityNode[] = [];
    const iterators = new Map(orderedKeys.map((k) => [k, buckets.get(k)![Symbol.iterator]()]));

    while (iterators.size > 0) {
      const exhausted: string[] = [];
      for (const key of orderedKeys) {
        const iter = iterators.get(key);
        if (!iter) continue;
        const next = iter.next();
        if (next.done) {
          exhausted.push(key);
        } else {
          result.push(next.value);
        }
      }
      for (const key of exhausted) {
        iterators.delete(key);
      }
    }

    return result;
  }

  async generateProfilesFromEntities(
    entities: EntityNode[],
    useLlm: boolean = true,
    progressCallback?: (current: number, total: number, message: string) => void,
    graphId?: string,
    parallelCount: number = 15,
    realtimeOutputPath?: string,
    outputPlatform: string = 'reddit',
    coreProtagonists?: ReadonlyArray<{ name: string; weight: number }>,
    genreContext?: string,
    /** 是否派生实例/关联实体(势力→成员、职业→从业者、物品→型号、概念→具象)。
     * 初始流水线(rounds=0)关闭——只对 NER 直接实体画像,结构化实体由
     * 世界观/大纲经 upsertAgents 合二为一,不再派生出幻觉成员。 */
    deriveInstances: boolean = true,
    /** 按批回调:每批(并行生成的一组)完成后触发一次,携带该批全部画像
     * (生成一批推一批——一次生成多少就推多少,不做逐个回调)。 */
    onProfileBatch?: (batch: WonderwallAgentProfile[]) => void,
  ): Promise<WonderwallAgentProfile[]> {
    if (graphId) {
      this.graphId = graphId;
    }
    if (coreProtagonists) {
      this.coreProtagonists = coreProtagonists;
    }

    // Interleave entity types for diverse early results
    const interleaved = WonderwallProfileGeneratorService.interleaveByType(entities);
    const total = interleaved.length;
    // 派生型(职业/物品/概念)一个实体可派生多个实例智能体——动态收集,不定长。
    const profiles: WonderwallAgentProfile[] = [];
    // 关联衍生去重(同一制造者/组织不重复生成)。
    const derivedSeen = new Set<string>();
    let completedCount = 0;

    

    // Process in batches for concurrency control
    for (let i = 0; i < interleaved.length; i += parallelCount) {
      const batch = interleaved.slice(i, i + parallelCount);
      const batchPromises = batch.map(async (entity) => {
        const entityType = entity.getEntityType() || 'Entity';
        const classified = classifyAgentType(entity, coreProtagonists);

        try {
          // 派生型:职业/物品/概念类名词实体不直接拟人化——先由 LLM 派生
          // 具象实例(镇魂将·李维明、殖装机甲·雷神1号、大地母神…),
          // 每个实例作为独立智能体生成画像。
          const templateId = matchAgentTemplateId(entity.name, entityType);
          // 关联衍生:物品/概念的制造者/来源组织/研发者/实验对象 → 独立智能体。
          // 与同类派生并行(殖装机甲→雷神1号 是同类;清风剑→铸剑师 是关联)。
          if (deriveInstances && useLlm && AGENT_TEMPLATES[templateId].relatedPrompts.zh) {
            const related = await this.deriveRelatedEntities(entity.name, entityType);
            if (related.length > 0) {
              const derived: WonderwallAgentProfile[] = [];
              for (const rel of related) {
                if (derivedSeen.has(rel.name)) continue;
                derivedSeen.add(rel.name);
                try {
                  const relEntity = new EntityNode({
                    uuid: `${entity.uuid}:rel:${rel.name}`,
                    name: rel.name,
                    labels: ["Entity"],
                    summary: rel.bio ?? "",
                    attributes: {},
                  });
                  const p = await this.generateProfileFromEntity(relEntity, -1, useLlm);
                  if (p) derived.push(p);
                } catch (relError) {
                  const message = relError instanceof Error ? relError.message : String(relError);
                  console.warn(`[tianyan] related profile failed for ${rel.name}: ${message}`);
                }
              }
              if (derived.length > 0) return { profiles: derived, error: null };
            }
          }
          if (deriveInstances && useLlm && AGENT_TEMPLATES[templateId].derive === "derive") {
            const instances = await this.deriveInstances(entity.name, entityType, entity.summary ?? "", genreContext);
            if (instances.length > 0) {
              const derived: WonderwallAgentProfile[] = [];
              for (const inst of instances) {
                // 实例实体:复用原实体的 labels(保持类型),换名字/摘要。
                const instEntity = new EntityNode({
                  uuid: `${entity.uuid}:${inst.name}`,
                  name: inst.name,
                  labels: entity.labels,
                  // 等级/能力/边界/风格附入摘要——画像生成参考完整档案。
                  summary: [
                    inst.bio,
                    inst.tier ? `等级:${inst.tier}` : "",
                    inst.abilities?.length ? `能力:${inst.abilities.join("、")}` : "",
                    inst.limits ? `边界:${inst.limits}` : "",
                    inst.style ? `风格:${inst.style}` : "",
                  ].filter(Boolean).join("\n") || entity.summary,
                  attributes: entity.attributes,
                });
                const p = await this.generateProfileFromEntity(instEntity, -1, useLlm);
                if (p) derived.push(p);
              }
              if (derived.length > 0) return { profiles: derived, error: null };
            }
          }
          const profile = await this.generateProfileFromEntity(entity, -1, useLlm);
          return { profiles: profile ? [profile] : [], error: null };
        } catch (e) {
          
          const fallbackProfile = new WonderwallAgentProfile({
            user_id: -1,
            user_name: this.generateUsername(entity.name),
            name: entity.name,
            bio: `${entityType}: ${entity.name}`,
            persona: entity.summary || 'A participant in social discussions.',
            source_entity_uuid: entity.uuid,
            source_entity_type: entityType,
            agent_type: classified.agentType,
            plot_participation: classified.plotParticipation,
          });
          return { profiles: [fallbackProfile], error: (e as Error).message };
        }
      });

      const results = await Promise.all(batchPromises);
      const batchCompleted: WonderwallAgentProfile[] = [];
      for (const { profiles: batchProfiles, error } of results) {
        // user_id 全局递增(派生实例保持唯一 id)。
        for (const bp of batchProfiles) {
          bp.user_id = profiles.length;
          profiles.push(bp);
          completedCount++;
          batchCompleted.push(bp);
          if (progressCallback) {
            progressCallback(completedCount, total, `Completed ${completedCount}/${total}: ${bp.name} (${bp.source_entity_type || 'Entity'})`);
          }
        }
        if (error) {
          
        }
      }
      // 按批回调:该批(并行并发组)全部完成后一次通知——一次生成多少推多少。
      if (batchCompleted.length > 0) {
        onProfileBatch?.(batchCompleted);
      }
    }

    
    return profiles;
  }

  // ==========================================================================
  // Save profiles
  // ==========================================================================

  saveProfiles(
    profiles: WonderwallAgentProfile[],
    filePath: string,
    platform: string = 'reddit',
  ): void {
    if (platform === 'twitter') {
      // P0-3:twitter 平台同时写 JSON + CSV——JSON 供 getProfiles("twitter")
      // 读取（creation-pipeline 依赖），CSV 保留给外部（OASIS）兼容。
      // 旧代码只写 CSV，getProfiles 读 `twitter_profiles.json` 永远落空
      // → 仿真退化为 1 个占位 agent。
      //
      // 两条调用路径传的后缀不一致（prepareSimulation 传 .csv、generateProfiles
      // 传 .json）。此前用 `replace(/\.csv$/, '.json')` 推导，传 .json 时两个
      // 路径算出来是同一个文件 → CSV 把刚写好的 JSON 覆盖掉，getProfiles 再读
      // 就是 `JSON.parse("user_id,name,...")` 直接抛错。改成显式去后缀再拼。
      const base = filePath.replace(/\.(csv|json)$/i, '');
      this.saveRedditJson(profiles, `${base}.json`);
      this.saveTwitterCsv(profiles, `${base}.csv`);
    } else if (platform === 'polymarket') {
      this.savePolymarketJson(profiles, filePath);
    } else {
      this.saveRedditJson(profiles, filePath);
    }
  }

  private saveTwitterCsv(profiles: WonderwallAgentProfile[], filePath: string): void {
    const lines: string[] = [];
    lines.push('user_id,name,username,user_char,description');

    for (let idx = 0; idx < profiles.length; idx++) {
      const profile = profiles[idx];

      let userChar = profile.bio;
      if (profile.persona && profile.persona !== profile.bio) {
        userChar = `${profile.bio} ${profile.persona}`;
      }
      userChar = userChar.replace(/\n/g, ' ').replace(/\r/g, ' ');

      const description = profile.bio.replace(/\n/g, ' ').replace(/\r/g, ' ');

      const escape = (s: string) => `"${s.replace(/"/g, '""')}"`;
      lines.push(`${idx},${escape(profile.name)},${escape(profile.user_name)},${escape(userChar)},${escape(description)}`);
    }

    fs.writeFileSync(filePath, lines.join('\n'), 'utf-8');
    
  }

  private normalizeGender(gender?: string): string {
    if (!gender) return 'other';
    const genderLower = gender.toLowerCase().trim();
    const genderMap: Record<string, string> = {
      male: 'male',
      female: 'female',
      other: 'other',
    };
    return genderMap[genderLower] || 'other';
  }

  private saveRedditJson(profiles: WonderwallAgentProfile[], filePath: string): void {
    const data = profiles.map((profile, idx) => {
      const item: Record<string, unknown> = {
        user_id: profile.user_id ?? idx,
        username: profile.user_name,
        name: profile.name,
        bio: profile.bio || profile.name,
        persona: profile.persona || `${profile.name} is a participant in social discussions.`,
        karma: profile.karma || 1000,
        created_at: profile.created_at,
        age: profile.age || 30,
        gender: this.normalizeGender(profile.gender),
        mbti: profile.mbti || 'ISTJ',
        country: profile.country || 'China',
      };
      if (profile.profession) item.profession = profile.profession;
      if (profile.interested_topics.length > 0) item.interested_topics = profile.interested_topics;
      // 分类结果必须落卡(此前 saveRedditJson 丢了 agent_type——agent_cards 写入
      // 时全部为空,分类器白跑)。
      if (profile.agent_type) item.agent_type = profile.agent_type;
      if (profile.plot_participation !== undefined) item.plot_participation = profile.plot_participation;
      if (profile.source_entity_type) item.source_entity_type = profile.source_entity_type;
      if (profile.flow_tags?.length) item.flow_tags = profile.flow_tags;
      // AgentCard.abilities 要的是一段描述：模板描述优先，没有才用标签拼。
      const abilityText = profile.abilitiesText?.trim() || (profile.abilities ?? []).join("、");
      if (abilityText) item.abilities = abilityText;
      if (profile.abilities?.length) item.ability_tags = profile.abilities;
      /**
       * 完整档案字段必须落盘。
       *
       * 这是 twitter/reddit profiles 唯一的序列化器，creation-pipeline 通过
       * getProfiles() 读它、再由建书链路写进 agent_cards 和图谱。此前这里漏了
       * 这 5 个字段——模板明明按 14 字段生成，落盘时被砍成 persona+bio，于是
       * 图谱里 49 个智能体的 goal/conflict/appearance 全是空的（2026-08-28 审计）。
       */
      if (profile.appearance) item.appearance = profile.appearance;
      if (profile.goal) item.goal = profile.goal;
      if (profile.conflict) item.conflict = profile.conflict;
      if (profile.relationships) item.relationships = profile.relationships;
      if (profile.growth) item.growth = profile.growth;
      return item;
    });

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    
  }

  private savePolymarketJson(profiles: WonderwallAgentProfile[], filePath: string): void {
    const data = profiles.map((profile, idx) => {
      const pm = profile.toPolymarketFormat();
      pm['user_id'] = profile.user_id ?? idx;
      return pm;
    });

    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
    
  }
}
