import type { AssetItem, GraphData, GraphEdge, GraphNode } from "./api";

export interface BookGraphPreview {
  readonly protagonist: GraphNode;
  readonly neighbors: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
  readonly relationCount: number;
  readonly neighborCount: number;
}

/** Same book's explicit protagonist field identifies the center; weight only ranks neighbors. */
export function buildBookGraphPreview(graph: GraphData, opening: readonly AssetItem[]): BookGraphPreview | null {
  const worldview = opening.find(item => item.id === "worldview");
  const main = worldview?.fields?.find(field => field.label === "主角")?.value
    ?? opening.flatMap(item => item.fields ?? []).find(field => field.label === "主角")?.value;
  if (!main) return null;
  const text = main.trim().replace(/^主角[是为：:\s]*/u, "");
  const characters = graph.nodes.filter(node => (node.type ?? node.kind) === "Character");
  const protagonist = characters.filter(node => text.startsWith(node.label)).sort((a, b) => b.label.length - a.label.length)[0];
  if (!protagonist) return null;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const seen = new Set<string>();
  const edges = graph.edges.filter(edge => {
    if (edge.source !== protagonist.id && edge.target !== protagonist.id) return false;
    if (edge.source === edge.target || ["HAS_ENTITY", "SAME_AS"].includes(edge.type)) return false;
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) return false;
    const key = `${edge.source}\u0000${edge.target}\u0000${edge.type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const neighborIds = new Set(edges.map(edge => edge.source === protagonist.id ? edge.target : edge.source));
  const evidence = opening.map(item => [item.summary, ...(item.fields ?? []).map(field => field.value)].join("\n")).join("\n");
  const candidates = [...neighborIds].flatMap(id => {
    const node = nodes.get(id);
    return node && (node.type ?? node.kind) !== "Book" ? [node] : [];
  }).sort((a, b) => Number(evidence.includes(b.label)) - Number(evidence.includes(a.label))
    || (b.weight ?? 0) - (a.weight ?? 0) || a.label.localeCompare(b.label, "zh-CN"));
  const neighbors: GraphNode[] = [];
  // Keep people and the world's concrete material visible together.
  for (const [kind, limit] of [["Character", 4], ["Organization", 2], ["Artifact", 1], ["Rule", 1]] as const) {
    neighbors.push(...candidates.filter(node => (node.type ?? node.kind) === kind).slice(0, limit));
  }
  for (const node of candidates) {
    if (neighbors.length >= 8) break;
    if (!neighbors.some(item => item.id === node.id)) neighbors.push(node);
  }
  const selected = new Set(neighbors.map(node => node.id));
  return { protagonist, neighbors, edges: edges.filter(edge => selected.has(edge.source === protagonist.id ? edge.target : edge.source)), relationCount: edges.length, neighborCount: neighborIds.size };
}
