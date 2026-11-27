/**
 * Reads nodes from Neo4j graph and filters out meaningful entity type nodes.
 * Translated from backend/app/services/entity_reader.py
 */


import { Neo4jService } from '../storage/neo4j.js';

export interface EntityNodeData {
  uuid: string;
  name: string;
  labels: string[];
  summary: string;
  attributes: Record<string, unknown>;
  type?: string;
}

export interface EdgeData {
  source_node_uuid: string;
  target_node_uuid: string;
  name: string;
  fact: string;
}

export interface RelatedEdge {
  direction: 'outgoing' | 'incoming';
  edge_name: string;
  fact: string;
  target_node_uuid?: string;
  source_node_uuid?: string;
}

export interface RelatedNode {
  uuid: string;
  name: string;
  labels: string[];
  summary: string;
}

export class EntityNode {
  uuid: string;
  name: string;
  labels: string[];
  summary: string;
  attributes: Record<string, unknown>;
  relatedEdges: RelatedEdge[] = [];
  relatedNodes: RelatedNode[] = [];

  constructor(data: EntityNodeData) {
    this.uuid = data.uuid;
    this.name = data.name;
    this.labels = data.labels;
    this.summary = data.summary;
    this.attributes = data.attributes;
  }

  getEntityType(): string | null {
    for (const label of this.labels) {
      if (label !== 'Entity' && label !== 'Node') {
        return label;
      }
    }
    return null;
  }

  toDict(): Record<string, unknown> {
    return {
      uuid: this.uuid,
      name: this.name,
      labels: this.labels,
      summary: this.summary,
      attributes: this.attributes,
      related_edges: this.relatedEdges,
      related_nodes: this.relatedNodes,
    };
  }
}

export interface FilteredEntities {
  entities: EntityNode[];
  entityTypes: Set<string>;
  totalCount: number;
  filteredCount: number;
}

export class EntityReaderService {

  constructor(private readonly neo4jService: Neo4jService) {}

  /**
   * Get all nodes from the graph.
   */
  async getAllNodes(graphId: string): Promise<EntityNodeData[]> {
    
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId})-[:HAS_ENTITY]->(n) RETURN COALESCE(n.uuid, n.id) AS uuid, n.name AS name, labels(n) AS labels, n.summary AS summary, n.attributes AS attributes, n.type AS type`,
      { graphId },
    );
    const nodes = rows.map((row) => ({
      uuid: row.uuid as string,
      name: (row.name as string) || '',
      labels: (row.labels as string[]) || [],
      summary: (row.summary as string) || '',
      attributes: (row.attributes as Record<string, unknown>) || {},
      type: (row.type as string) || '',
    }));
    
    return nodes;
  }

  /**
   * Get all edges from the graph.
   */
  async getAllEdges(graphId: string): Promise<EdgeData[]> {
    
    const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
      `MATCH (g:Graph {id: $graphId})-[:HAS_ENTITY]->(n)-[r]->(m)
       WHERE g:Graph
       RETURN COALESCE(n.uuid, n.id) AS source_node_uuid, COALESCE(m.uuid, m.id) AS target_node_uuid, type(r) AS name, r.fact AS fact`,
      { graphId },
    );
    // Fallback: also try matching edges directly in the graph context
    const edges = rows.map((row) => ({
      source_node_uuid: row.source_node_uuid as string,
      target_node_uuid: row.target_node_uuid as string,
      name: (row.name as string) || '',
      fact: (row.fact as string) || '',
    }));
    
    return edges;
  }

  /**
   * Get all related edges for a specified node.
   */
  async getNodeEdges(nodeUuid: string): Promise<EdgeData[]> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n)-[r]-(m) WHERE n.uuid = $nodeUuid OR n.id = $nodeUuid
         RETURN COALESCE(n.uuid, n.id) AS source_node_uuid, COALESCE(m.uuid, m.id) AS target_node_uuid, type(r) AS name, r.fact AS fact`,
        { nodeUuid },
      );
      return rows.map((row) => ({
        source_node_uuid: row.source_node_uuid as string,
        target_node_uuid: row.target_node_uuid as string,
        name: (row.name as string) || '',
        fact: (row.fact as string) || '',
      }));
    } catch (e) {
      
      return [];
    }
  }

  /**
   * Reject entities that shouldn't become simulation agents.
   */
  private static _isNonspeakingEntity(name: string, entityType: string): boolean {
    const n = name.trim();
    if (!n) return true;

    // Book 根节点(建书时 createRootNode 创建的书名节点):书本身不当智能体。
    if (entityType.toLowerCase() === 'book') return true;

    // Dates — patterns like "June 18, 2023" or "November 5, 2024"
    const datePattern = /^(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:,?\s*\d{4})?$/i;
    if (datePattern.test(n)) return true;

    // Year-only entities
    if (/^\d{4}$/.test(n)) return true;

    // Known non-speaking abstract concepts and geographic proxies
    const rejectNames = new Set([
      'defi', 'blockchain', 'cryptocurrency', 'prediction markets',
      'blockchain technology', 'smart contracts', 'product market fit',
    ]);
    if (rejectNames.has(n.toLowerCase())) return true;

    // Countries used as market proxies
    const countryNames = new Set([
      'germany', 'canada', 'united kingdom', 'united states',
      'france', 'china', 'japan', 'india', 'brazil', 'australia',
      'south korea', 'singapore', 'switzerland',
    ]);
    const etLower = entityType.toLowerCase();
    if (countryNames.has(n.toLowerCase()) && (etLower === 'organization' || etLower === 'entity')) {
      return true;
    }

    // Events extracted as entities
    if (/\d{4}\s+(us|u\.s\.|presidential|election)/i.test(n)) return true;

    return false;
  }

  /**
   * Filter and extract nodes with meaningful entity types.
   */
  async filterDefinedEntities(
    graphId: string,
    definedEntityTypes?: string[],
    enrichWithEdges: boolean = true,
  ): Promise<FilteredEntities> {
    

    const allNodes = await this.getAllNodes(graphId);
    const totalCount = allNodes.length;

    const allEdges = enrichWithEdges ? await this.getAllEdges(graphId) : [];
    const nodeMap = new Map(allNodes.map((n) => [n.uuid, n]));

    // Build edge adjacency map for O(1) lookup (instead of O(n*m) scan)
    const edgeAdjacency = {
      outgoing: new Map<string, EdgeData[]>(),
      incoming: new Map<string, EdgeData[]>(),
    };
    if (enrichWithEdges) {
      for (const edge of allEdges) {
        // Outgoing from source
        if (!edgeAdjacency.outgoing.has(edge.source_node_uuid)) {
          edgeAdjacency.outgoing.set(edge.source_node_uuid, []);
        }
        edgeAdjacency.outgoing.get(edge.source_node_uuid)!.push(edge);
        // Incoming to target
        if (!edgeAdjacency.incoming.has(edge.target_node_uuid)) {
          edgeAdjacency.incoming.set(edge.target_node_uuid, []);
        }
        edgeAdjacency.incoming.get(edge.target_node_uuid)!.push(edge);
      }
      
    }

    const filteredEntities: EntityNode[] = [];
    const entityTypesFound = new Set<string>();

    for (const node of allNodes) {
      const labels = node.labels;

      // Entity must have a label beyond the default "Entity" / "Node" pair,
      // OR have a type property set (compatibility with Python-generated graphs).
      const customLabels = labels.filter((la) => la !== 'Entity' && la !== 'Node');
      const typeFromProperty = node.type || '';
      if (customLabels.length === 0 && !typeFromProperty) continue;

      let entityType: string;
      if (definedEntityTypes && definedEntityTypes.length > 0) {
        if (customLabels.length > 0) {
          const matchingLabels = customLabels.filter((la) => definedEntityTypes.includes(la));
          if (matchingLabels.length === 0) continue;
          entityType = matchingLabels[0];
        } else if (typeFromProperty && definedEntityTypes.includes(typeFromProperty)) {
          entityType = typeFromProperty;
        } else {
          continue;
        }
      } else {
        // type 属性优先(中文类型如"人物/古老势力"直接可用);label 兜底
        // (graph-builder 建 label 时中文会被 replace 成 _ 占位,不可靠)。
        entityType = typeFromProperty || (customLabels.length > 0 ? customLabels[0] : '');
      }

      // Reject entities that can't be meaningful simulation agents
      const entityName = node.name || '';
      if (EntityReaderService._isNonspeakingEntity(entityName, entityType)) {
        
        continue;
      }

      entityTypesFound.add(entityType);

      const entity = new EntityNode({
        uuid: node.uuid,
        name: node.name,
        labels,
        summary: node.summary,
        attributes: node.attributes,
      });

      if (enrichWithEdges) {
        // Use pre-built adjacency map for O(1) lookup instead of O(n*m) scan
        const relatedNodeUuids = new Set<string>();

        const outgoing = edgeAdjacency.outgoing.get(node.uuid);
        if (outgoing) {
          for (const edge of outgoing) {
            entity.relatedEdges.push({
              direction: 'outgoing',
              edge_name: edge.name,
              fact: edge.fact || '',
              target_node_uuid: edge.target_node_uuid,
            });
            relatedNodeUuids.add(edge.target_node_uuid);
          }
        }

        const incoming = edgeAdjacency.incoming.get(node.uuid);
        if (incoming) {
          for (const edge of incoming) {
            entity.relatedEdges.push({
              direction: 'incoming',
              edge_name: edge.name,
              fact: edge.fact || '',
              source_node_uuid: edge.source_node_uuid,
            });
            relatedNodeUuids.add(edge.source_node_uuid);
          }
        }

        for (const relatedUuid of relatedNodeUuids) {
          const relatedNode = nodeMap.get(relatedUuid);
          if (relatedNode) {
            entity.relatedNodes.push({
              uuid: relatedNode.uuid,
              name: relatedNode.name,
              labels: relatedNode.labels,
              summary: relatedNode.summary,
            });
          }
        }
      }

      filteredEntities.push(entity);
    }

    

    return {
      entities: filteredEntities,
      entityTypes: entityTypesFound,
      totalCount,
      filteredCount: filteredEntities.length,
    };
  }

  /**
   * Get a single entity with its complete context.
   */
  async getEntityWithContext(
    graphId: string,
    entityUuid: string,
  ): Promise<EntityNode | null> {
    try {
      const rows = await this.neo4jService.executeRead<Record<string, unknown>>(
        `MATCH (n) WHERE n.uuid = $entityUuid OR n.id = $entityUuid RETURN COALESCE(n.uuid, n.id) AS uuid, n.name AS name, labels(n) AS labels, n.summary AS summary, n.attributes AS attributes, n.type AS type`,
        { entityUuid },
      );
      if (rows.length === 0) return null;

      const node = rows[0];
      const nodeData: EntityNodeData = {
        uuid: node.uuid as string,
        name: (node.name as string) || '',
        labels: (node.labels as string[]) || [],
        summary: (node.summary as string) || '',
        attributes: (node.attributes as Record<string, unknown>) || {},
        type: (node.type as string) || '',
      };

      const edges = await this.getNodeEdges(entityUuid);

      const entity = new EntityNode(nodeData);
      const relatedNodeUuids = new Set<string>();

      for (const edge of edges) {
        if (edge.source_node_uuid === entityUuid) {
          entity.relatedEdges.push({
            direction: 'outgoing',
            edge_name: edge.name,
            fact: edge.fact || '',
            target_node_uuid: edge.target_node_uuid,
          });
          relatedNodeUuids.add(edge.target_node_uuid);
        } else {
          entity.relatedEdges.push({
            direction: 'incoming',
            edge_name: edge.name,
            fact: edge.fact || '',
            source_node_uuid: edge.source_node_uuid,
          });
          relatedNodeUuids.add(edge.source_node_uuid);
        }
      }

      // Fetch related nodes individually
      for (const relatedUuid of relatedNodeUuids) {
        const relRows = await this.neo4jService.executeRead<Record<string, unknown>>(
          `MATCH (n) WHERE n.uuid = $uuid OR n.id = $uuid RETURN COALESCE(n.uuid, n.id) AS uuid, n.name AS name, labels(n) AS labels, n.summary AS summary`,
          { uuid: relatedUuid },
        );
        if (relRows.length > 0) {
          const relNode = relRows[0];
          entity.relatedNodes.push({
            uuid: relNode.uuid as string,
            name: (relNode.name as string) || '',
            labels: (relNode.labels as string[]) || [],
            summary: (relNode.summary as string) || '',
          });
        }
      }

      return entity;
    } catch (e) {
      
      return null;
    }
  }

  /**
   * Get all entities of a specified type.
   */
  async getEntitiesByType(
    graphId: string,
    entityType: string,
    enrichWithEdges: boolean = true,
  ): Promise<EntityNode[]> {
    const result = await this.filterDefinedEntities(graphId, [entityType], enrichWithEdges);
    return result.entities;
  }
}
