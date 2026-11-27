/**
 * 图谱关联补全（Ontology v2，2026-08-21 定案）。
 *
 * 解决「知识层边太稀疏」——把三个孤立星群（作者书目 / 设定流派 / 书内实体）
 * 用缺失的边串成一张互联知识网络：
 * 1. SourceBook→HAS_GENRE→Genre（书目挂流派）
 * 2. SourceBook→USES_SETTING→Setting（书目用设定）
 * 3. AgentTemplate→CATEGORIZED_AS→Setting（分类模板归域）
 * 4. Skill→PUBLISHED_AS→SourceBook（拆书技能对应源书）
 * 5. Graph→HAS_GENRE→Genre（书图挂流派——补漏）
 *
 * 幂等（MERGE），启动时跑（或手动重跑）。
 */
import type { GraphBuilderService } from "./graph-builder.js";

export interface GraphLinkResult {
  readonly bookGenres: number;
  readonly bookSettings: number;
  readonly templateCategories: number;
  readonly skillBooks: number;
  readonly graphGenres: number;
}

export async function linkKnowledgeGraph(
  graphBuilder: GraphBuilderService,
): Promise<GraphLinkResult> {
  const neo4j = (graphBuilder as unknown as { neo4jService: { executeWrite(cypher: string, params?: Record<string, unknown>): Promise<{ records: ReadonlyArray<{ get(key: string): unknown }> }> } }).neo4jService;
  const count = async (cypher: string): Promise<number> => {
    const result = await neo4j.executeWrite(cypher);
    const value = result.records[0]?.get("c");
    return typeof value === "number" ? value : (value as { toNumber(): number } | undefined)?.toNumber?.() ?? 0;
  };

  // 1) SourceBook→HAS_GENRE→Genre:按 tags/content 匹配流派名
  const bookGenres = await count(`
    MATCH (sb:SourceBook)
    UNWIND sb.tags AS tag
    MATCH (g:Genre)
    WHERE toLower(g.name) = toLower(tag) OR toLower(g.zh_name) = toLower(tag)
      OR toLower(sb.category) = toLower(g.name)
    MERGE (sb)-[:HAS_GENRE]->(g)
    WITH DISTINCT sb, g RETURN count(*) AS c
  `);

  // 2) SourceBook→USES_SETTING→Setting:拆书设定（source=deconstruction）挂到对应源书
  const bookSettings = await count(`
    MATCH (s:Setting {source: 'deconstruction'})
    MATCH (sb:SourceBook)
    WHERE toLower(sb.title) CONTAINS toLower(split(s.name, ':')[0])
       OR toLower(s.name) CONTAINS toLower(sb.title)
    MERGE (sb)-[:USES_SETTING]->(s)
    WITH DISTINCT sb, s RETURN count(*) AS c
  `);

  // 3) AgentTemplate→CATEGORIZED_AS→Setting:模板归域（domain → Setting concept 域）
  const templateCategories = await count(`
    MATCH (at:AgentTemplate)
    MATCH (s:Setting)
    WHERE s.domain = at.domain AND (s.source = 'platform' OR s.source = 'builtin' OR s.source = 'deconstruction')
    MERGE (at)-[:CATEGORIZED_AS]->(s)
    WITH DISTINCT at, s RETURN count(*) AS c
  `);

  // 4) Skill→PUBLISHED_AS→SourceBook:novel-source skill 对应源书
  const skillBooks = await count(`
    MATCH (sk:Skill)
    WHERE sk.id STARTS WITH 'novel-source-'
    MATCH (sb:SourceBook)
    WHERE toLower(sk.id) CONTAINS toLower(replace(sb.slug, '_', '-'))
       OR toLower(sk.name) CONTAINS toLower(sb.title)
    MERGE (sk)-[:PUBLISHED_AS]->(sb)
    WITH DISTINCT sk, sb RETURN count(*) AS c
  `);

  // 5) Graph→HAS_GENRE→Genre:书图挂流派（补漏——按 book config 的 genre 字段）
  const graphGenres = await count(`
    MATCH (g:Graph)
    WHERE NOT (g)-[:HAS_GENRE]->()
    MATCH (gr:Genre)
    WHERE toLower(gr.name) = toLower(coalesce(g.genre, ''))
       OR toLower(gr.zh_name) = toLower(coalesce(g.genre, ''))
    MERGE (g)-[:HAS_GENRE]->(gr)
    WITH DISTINCT g, gr RETURN count(*) AS c
  `);

  return { bookGenres, bookSettings, templateCategories, skillBooks, graphGenres };
}
