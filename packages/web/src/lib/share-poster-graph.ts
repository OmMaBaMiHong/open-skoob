import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, type SimulationNodeDatum } from "d3";
import type { WorkShareGraph } from "./api";

type Node = SimulationNodeDatum & { id: string; name: string; kind: string; degree: number };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** All supplied nodes, including isolates; only edges with both endpoints present. */
export function posterGraphSvg(graph: WorkShareGraph): string {
  const ids = new Set(graph.nodes.map(n => n.id));
  const edges = graph.edges.filter(e => ids.has(e.source) && ids.has(e.target)).map(e => ({ ...e }));
  const degrees = new Map<string, number>();
  for (const e of edges) for (const id of [e.source, e.target]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
  const nodes: Node[] = graph.nodes.map(n => ({ ...n, degree: degrees.get(n.id) ?? 0 }));
  const connected = nodes.filter(n => n.degree), isolated = nodes.filter(n => !n.degree);
  const simulation = forceSimulation(connected).force("link", forceLink<Node, typeof edges[number]>(edges).id(n => n.id).distance(45))
    .force("charge", forceManyBody().strength(-65)).force("center", forceCenter()).force("collision", forceCollide(7)).stop();
  simulation.tick(90);
  const width = 936, height = isolated.length ? 340 : 450;
  for (const axis of ["x", "y"] as const) {
    const values = connected.map(n => n[axis] ?? 0).sort((a, b) => a - b);
    const middle = values[Math.floor(values.length / 2)] ?? 0;
    const spread = Math.max(1, (values[Math.floor(values.length * .75)] ?? 1) - (values[Math.floor(values.length * .25)] ?? 0));
    const project = (v: number) => Math.asinh((v - middle) / (spread / 5));
    const min = project(values[0] ?? 0), max = project(values.at(-1) ?? 1), span = axis === "x" ? width : height;
    for (const n of connected) n[axis] = max === min ? span / 2 : 28 + (project(n[axis] ?? 0) - min) / (max - min) * (span - 56);
  }
  isolated.forEach((n, i) => { n.x = 24 + i % 90 * 10; n.y = 392 + Math.floor(i / 90) * Math.min(8, 45 / Math.max(1, Math.ceil(isolated.length / 90))); });
  const edgeSvg = (edges as unknown as Array<{ source: Node; target: Node }>).map(e => `<path d="M${e.source.x},${e.source.y}L${e.target.x},${e.target.y}"/>`).join("");
  const focal = new Set([...connected].filter(n => /character|人物|角色/i.test(n.kind)).sort((a, b) => b.degree - a.degree).slice(0, 5).map(n => n.id));
  const nodeSvg = nodes.map(n => `<circle data-entity="${esc(n.id)}" cx="${n.x}" cy="${n.y}" r="${focal.has(n.id) ? 13 : n.degree ? Math.min(8, 3 + Math.sqrt(n.degree) / 2) : 2}" fill="var(--share-poster-${focal.has(n.id) ? "focus" : /character|人物|角色/i.test(n.kind) ? "on-dark" : "green"})"/>`).join("");
  const boxes: Array<{ x: number; y: number; w: number }> = [];
  const labels = [...connected].sort((a, b) => Number(focal.has(b.id)) - Number(focal.has(a.id)) || b.degree - a.degree).slice(0, 6).map(n => {
    const text = Array.from(n.name).slice(0, 10).join("") + (Array.from(n.name).length > 10 ? "…" : "");
    const w = text.length * 32, y = Math.max(36, (n.y ?? 0) - 20), x = Math.max(8, Math.min(width - w - 8, (n.x ?? 0) + 12));
    if (boxes.some(b => Math.abs(b.y - y) < 34 && x < b.x + b.w + 12 && x + w + 12 > b.x)) return "";
    boxes.push({ x, y, w });
    return `<text x="${x}" y="${y}" fill="var(--share-poster-on-dark)" font-size="32" stroke="var(--share-poster-dark)" stroke-width="7" paint-order="stroke" stroke-linejoin="round">${esc(text)}</text>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="936" height="460" viewBox="0 0 936 460" role="img" aria-label="本书真实图谱"><g stroke="var(--share-poster-edge)" stroke-opacity=".48" stroke-width="1.3" fill="none">${edgeSvg}</g>${nodeSvg}${labels}${isolated.length ? `<text x="24" y="372" fill="var(--share-poster-muted-dark)" font-size="22">未关联实体 · ${isolated.length}</text>` : ""}</svg>`;
}
