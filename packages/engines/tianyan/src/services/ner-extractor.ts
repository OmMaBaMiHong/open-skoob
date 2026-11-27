/**
 * NER/RE Extractor — entity and relation extraction via local LLM
 * Translated from backend/app/storage/ner_extractor.py
 */


import type { LlmGateway } from './llm/gateway.js';
import { DEFAULT_LOCALE } from './prompts.js';
import { PromptRegistry } from './prompts.js';
import { novelEntityTypeNames } from '../wonderwall/novel/ontology.js';

export interface EntityResult {
  name: string;
  type: string;
  attributes: Record<string, unknown>;
  /** 标准智能体:人物总简介(LLM 生成——非 500 字块)。 */
  profile?: string;
  /** 标准智能体:persona 六块(background/thinking/beliefs/blind_spots/behavior/change_trigger)。 */
  persona?: Record<string, string>;
  /** 初始关系网(对方/关系/强度)。 */
  relationships?: ReadonlyArray<{ name?: string; rel?: string; strength?: number }>;
}

export interface RelationResult {
  source: string;
  target: string;
  type: string;
  fact: string;
}

export interface ExtractionResult {
  entities: EntityResult[];
  relations: RelationResult[];
}

export interface Ontology {
  entity_types?: Array<string | { name: string; description?: string; attributes?: Array<string | { name: string }> }>;
  relation_types?: Array<string | { name: string; description?: string; source_targets?: Array<{ source: string; target: string }> }>;
  edge_types?: Array<string | { name: string; description?: string; source_targets?: Array<{ source: string; target: string }> }>;
}

export class NerExtractorService {
  private readonly maxRetries: number;

  constructor(
    private readonly llmService: LlmGateway,
    private readonly promptRegistry: PromptRegistry,
  ) {
    this.maxRetries = 2;
  }

  /**
   * Extract entities and relations from text, guided by ontology.
   */
  async extract(text: string, ontology: Ontology): Promise<ExtractionResult> {
    if (!text || !text.trim()) {
      return { entities: [], relations: [] };
    }

    const ontologyDesc = this._formatOntology(ontology);
    const systemMsg = this._buildSystemPrompt(ontologyDesc);
    const userMsg = this._buildUserPrompt(text.trim());

    const messages = [
      { role: 'system' as const, content: systemMsg },
      { role: 'user' as const, content: userMsg },
    ];

    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await this.llmService.chatJson(messages, {
          provider: 'ner',
          temperature: 0.1,
          repairTruncated: true,
        });
        return this._validateAndClean(result, ontology);
      } catch (e) {
        lastError = e as Error;
        
      }
    }

    
    return { entities: [], relations: [] };
  }

  /**
   * Format ontology dict into readable text for the LLM prompt.
   */
  private _formatOntology(ontology: Ontology): string {
    const parts: string[] = [];

    const entityTypes = ontology.entity_types || [];
    if (entityTypes.length > 0) {
      parts.push('Entity Types:');
      for (const et of entityTypes) {
        if (typeof et === 'object' && et !== null) {
          const name = et.name || String(et);
          const desc = et.description || '';
          const attrs = et.attributes || [];
          let line = `  - ${name}`;
          if (desc) line += `: ${desc}`;
          if (attrs.length > 0) {
            const attrNames = attrs.map((a) => (typeof a === 'object' ? a.name : String(a)));
            line += ` (attributes: ${attrNames.join(', ')})`;
          }
          parts.push(line);
        } else {
          parts.push(`  - ${et}`);
        }
      }
    }

    const relationTypes = ontology.relation_types || ontology.edge_types || [];
    if (relationTypes.length > 0) {
      parts.push('\nRelation Types:');
      for (const rt of relationTypes) {
        if (typeof rt === 'object' && rt !== null) {
          const name = rt.name || String(rt);
          const desc = rt.description || '';
          const sourceTargets = rt.source_targets || [];
          let line = `  - ${name}`;
          if (desc) line += `: ${desc}`;
          if (sourceTargets.length > 0) {
            const stStrs = sourceTargets.map((st) => `${st.source || '?'} → ${st.target || '?'}`);
            line += ` (${stStrs.join(', ')})`;
          }
          parts.push(line);
        } else {
          parts.push(`  - ${rt}`);
        }
      }
    }

    if (parts.length === 0) {
      parts.push('No specific ontology defined. Extract all entities and relations you find.');
    }

    return parts.join('\n');
  }

  /**
   * Validate and normalize LLM output.
   */
  private _validateAndClean(
    result: Record<string, unknown>,
    ontology: Ontology,
  ): ExtractionResult {
    const entities = (result.entities || []) as Array<Record<string, unknown>>;
    const relations = (result.relations || []) as Array<Record<string, unknown>>;

    // Get valid type names from ontology; fall back to the novel 10-type whitelist when absent
    const validEntityTypes = new Set<string>();
    for (const et of ontology.entity_types || []) {
      if (typeof et === 'object' && et !== null) {
        validEntityTypes.add((et.name || '').trim());
      } else {
        validEntityTypes.add(String(et).trim());
      }
    }
    if (validEntityTypes.size === 0) {
      // 每次取当前词表：运营在后台新增一类，不该等进程重启才认得。
      for (const name of novelEntityTypeNames()) {
        validEntityTypes.add(name);
      }
    }

    const validRelationTypes = new Set<string>();
    const relTypes = ontology.relation_types || ontology.edge_types || [];
    for (const rt of relTypes) {
      if (typeof rt === 'object' && rt !== null) {
        validRelationTypes.add((rt.name || '').trim());
      } else {
        validRelationTypes.add(String(rt).trim());
      }
    }

    // Clean entities
    const cleanedEntities: EntityResult[] = [];
    const seenNames = new Set<string>();
    const rejectPrefixes = [
      'a ', 'an ', 'the ', 'some ', 'this ', 'that ', 'his ', 'her ',
      'their ', 'our ', 'my ', 'its ',
    ];
    const rejectSuffixes = [' dropout', ' founder', ' user', ' trader', ' official'];

    for (const entity of entities) {
      if (typeof entity !== 'object' || entity === null) continue;
      const name = String(entity.name || '').trim();
      const etype = String(entity.type || 'Entity').trim();
      if (!name) continue;

      // Reject fragments: too short, all-lowercase generic phrases, single letters
      const nameLower = name.toLowerCase();
      if (name.length <= 2) {
        
        continue;
      }
      if (!name.includes(' ') && nameLower === name && name.length < 5) {
        
        continue;
      }
      // Reject descriptive phrases
      if (rejectPrefixes.some((p) => nameLower.startsWith(p))) {
        
        continue;
      }
      if (rejectSuffixes.some((s) => nameLower.endsWith(s))) {
        
        continue;
      }

      // Deduplicate by normalized name
      if (seenNames.has(nameLower)) continue;
      seenNames.add(nameLower);

      if (validEntityTypes.size > 0 && !validEntityTypes.has(etype)) {
        
        continue;
      }

      const personaRaw = entity.persona as Record<string, unknown> | undefined;
      const persona: Record<string, string> = {};
      if (personaRaw && typeof personaRaw === "object") {
        for (const [k, v] of Object.entries(personaRaw)) {
          if (typeof v === "string" && v.trim()) persona[k] = v.trim();
        }
      }
      const relRaw = entity.relationships as ReadonlyArray<Record<string, unknown>> | undefined;
      const relationships = Array.isArray(relRaw)
        ? relRaw.map((r) => ({ name: String(r.name ?? ""), rel: String(r.rel ?? ""), strength: Number(r.strength ?? 0) }))
        : undefined;
      cleanedEntities.push({
        name,
        type: etype,
        attributes: (entity.attributes || {}) as Record<string, unknown>,
        ...(typeof entity.profile === "string" && entity.profile.trim() ? { profile: entity.profile.trim() } : {}),
        ...(Object.keys(persona).length > 0 ? { persona } : {}),
        ...(relationships && relationships.length > 0 ? { relationships } : {}),
      });
    }

    // Collect ontology type names for self-referential rejection
    const ontologyTypeNames = new Set<string>();
    for (const et of ontology.entity_types || []) {
      if (typeof et === 'object' && et !== null) {
        ontologyTypeNames.add((et.name || '').trim().toLowerCase());
      }
    }
    for (const rt of relTypes) {
      if (typeof rt === 'object' && rt !== null) {
        ontologyTypeNames.add((rt.name || '').trim().toLowerCase());
      }
    }

    // Clean relations
    const cleanedRelations: RelationResult[] = [];
    const entityNamesLower = new Set(cleanedEntities.map((e) => e.name.toLowerCase()));

    for (const relation of relations) {
      if (typeof relation !== 'object' || relation === null) continue;
      const source = String(relation.source || '').trim();
      const target = String(relation.target || '').trim();
      const rtype = String(relation.type || 'RELATED_TO').trim();
      const fact = String(relation.fact || '').trim();

      if (!source || !target) continue;

      // Reject self-referential relations
      if (source.toLowerCase() === target.toLowerCase()) {
        
        continue;
      }

      // Reject relations where source or target is a type name, not an instance
      if (ontologyTypeNames.has(source.toLowerCase()) && !entityNamesLower.has(source.toLowerCase())) {
        
        continue;
      }
      if (ontologyTypeNames.has(target.toLowerCase()) && !entityNamesLower.has(target.toLowerCase())) {
        
        continue;
      }

      // Ensure source and target entities exist (auto-create if needed)
      if (!entityNamesLower.has(source.toLowerCase())) {
        cleanedEntities.push({ name: source, type: 'Entity', attributes: {} });
        entityNamesLower.add(source.toLowerCase());
      }
      if (!entityNamesLower.has(target.toLowerCase())) {
        cleanedEntities.push({ name: target, type: 'Entity', attributes: {} });
        entityNamesLower.add(target.toLowerCase());
      }

      cleanedRelations.push({
        source,
        target,
        type: rtype,
        fact: fact || `${source} ${rtype} ${target}`,
      });
    }

    return { entities: cleanedEntities, relations: cleanedRelations };
  }

  private _buildSystemPrompt(ontologyDesc: string): string {
    // 优先使用多语言注册表（1:1 对应 Python ner_extractor.get_prompt），
    // registry 未覆盖时回退到下方内联提示词，保证行为不退化。
    try {
      return this.promptRegistry.getPrompt(
        'ner-extractor.system',
        DEFAULT_LOCALE,
        { ontology_description: ontologyDesc },
      );
    } catch {
      return `You are an expert entity and relationship extraction system. Your task is to extract entities and their relationships from text, guided by the provided ontology.

${ontologyDesc}

Return a JSON object with two arrays:
- "entities": array of {
    "name": string, "type": string, "attributes": object,
    "profile": string,           // 人物总简介(1-2 句——身份/定位/与故事核心关系)
    "persona": {                 // 智能体六块(仅角色/人物类实体填写——势力/概念可省略)
      "background": string,      // 出身背景(出生/家庭/成长/什么塑造世界观)
      "thinking": string,        // 思维方式(理智/直觉/经验;固执还是易变)
      "beliefs": string,         // 信念与立场(2-3 个最强信念)
      "blind_spots": string,     // 性格盲区/弱点(偏见/被利用点)
      "behavior": string,        // 行事风格(果决/阴谋/隐忍/直来直去)
      "change_trigger": string   // 转变条件(什么能改变他/觉醒点)
    },
    "relationships": [ { "name": string, "rel": string, "strength": number } ]  // 初始关系网
  }
- "relations": array of { "source": string, "target": string, "type": string, "fact": string }

Rules:
1. Only extract entities that are clearly mentioned in the text
2. Entity names should be exact as they appear in the text
3. Entity types MUST be from the provided ontology entity types
4. Relation types MUST be from the provided ontology relation types
5. Each relation must have a "fact" field describing the relationship in natural language
6. For character/人物-like entities, fill profile + persona six blocks completely (标准智能体——依据文本中信息,不编造)
7. attributes follows the ontology attribute list for that entity type
6. Do not invent entities or relations not present in the text`;
    }
  }

  private _buildUserPrompt(text: string): string {
    try {
      return this.promptRegistry.getPrompt(
        'ner-extractor.user',
        DEFAULT_LOCALE,
        { text },
      );
    } catch {
      return `Extract entities and relations from the following text:\n\n${text}`;
    }
  }
}
