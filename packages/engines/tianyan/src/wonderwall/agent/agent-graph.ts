/**
 * AgentGraph — manages the social graph of agents.
 * Translated from wonderwall/social_agent/agent_graph.py
 * Uses adjacency list (Map<number, Set<number>>) instead of igraph/NetworkX.
 */
export class AgentGraph {
  private adjacency: Map<number, Set<number>> = new Map();
  private agentMappings: Map<number, unknown> = new Map();

  reset(): void {
    this.adjacency.clear();
    this.agentMappings.clear();
  }

  addAgent(agentId: number, agent: unknown): void {
    if (!this.adjacency.has(agentId)) {
      this.adjacency.set(agentId, new Set());
    }
    this.agentMappings.set(agentId, agent);
  }

  addEdge(sourceId: number, targetId: number): void {
    // Ensure both nodes exist
    if (!this.adjacency.has(sourceId)) {
      this.adjacency.set(sourceId, new Set());
    }
    if (!this.adjacency.has(targetId)) {
      this.adjacency.set(targetId, new Set());
    }
    this.adjacency.get(sourceId)!.add(targetId);
  }

  removeAgent(agentId: number): void {
    this.adjacency.delete(agentId);
    // Remove all edges pointing to this agent
    for (const [, neighbors] of this.adjacency) {
      neighbors.delete(agentId);
    }
    this.agentMappings.delete(agentId);
  }

  removeEdge(sourceId: number, targetId: number): void {
    const neighbors = this.adjacency.get(sourceId);
    if (neighbors) {
      neighbors.delete(targetId);
    }
  }

  getAgent(agentId: number): unknown | undefined {
    return this.agentMappings.get(agentId);
  }

  getAgents(agentIds?: number[]): Array<[number, unknown]> {
    if (agentIds) {
      return agentIds
        .filter((id) => this.agentMappings.has(id))
        .map((id) => [id, this.agentMappings.get(id)] as [number, unknown]);
    }
    return Array.from(this.agentMappings.entries());
  }

  getEdges(): Array<[number, number]> {
    const edges: Array<[number, number]> = [];
    for (const [source, targets] of this.adjacency) {
      for (const target of targets) {
        edges.push([source, target]);
      }
    }
    return edges;
  }

  getNumNodes(): number {
    return this.adjacency.size;
  }

  getNumEdges(): number {
    let count = 0;
    for (const [, targets] of this.adjacency) {
      count += targets.size;
    }
    return count;
  }

  hasEdge(sourceId: number, targetId: number): boolean {
    const neighbors = this.adjacency.get(sourceId);
    return neighbors ? neighbors.has(targetId) : false;
  }

  getNeighbors(agentId: number): number[] {
    const neighbors = this.adjacency.get(agentId);
    return neighbors ? Array.from(neighbors) : [];
  }

  getFollowers(agentId: number): number[] {
    const followers: number[] = [];
    for (const [source, targets] of this.adjacency) {
      if (targets.has(agentId)) {
        followers.push(source);
      }
    }
    return followers;
  }
}
