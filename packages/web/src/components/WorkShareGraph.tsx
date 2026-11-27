import { useEffect, useMemo, useRef } from "react";
import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, type SimulationNodeDatum } from "d3";
import type { WorkShareGraph as GraphData } from "../lib/api";

type Node = SimulationNodeDatum & { id: string; name: string; kind: string; degree: number };

/** A static, deterministic layout of every returned entity; no editor or synthetic nodes. */
export function WorkShareGraph({ graph, zoom = 1 }: { graph: GraphData; zoom?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const layout = useMemo(() => {
    const ids = new Set(graph.nodes.map(n => n.id));
    const edges = graph.edges.filter(e => ids.has(e.source) && ids.has(e.target)).map(e => ({ ...e }));
    const degrees = new Map<string, number>();
    for (const e of edges) for (const id of [e.source, e.target]) degrees.set(id, (degrees.get(id) ?? 0) + 1);
    const nodes: Node[] = graph.nodes.map(n => ({ ...n, degree: degrees.get(n.id) ?? 0 }));
    const simulation = forceSimulation(nodes.filter(n => n.degree > 0)).force("link", forceLink<Node, typeof edges[number]>(edges).id(n => n.id).distance(45))
      .force("charge", forceManyBody().strength(-65)).force("center", forceCenter())
      .force("collision", forceCollide(7)).stop();
    simulation.tick(90);
    return { nodes, edges: edges as unknown as Array<{ source: Node; target: Node; label: string }> };
  }, [graph]);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const draw = () => {
      const width = el.clientWidth, height = el.clientHeight, ratio = Math.min(window.devicePixelRatio || 1, 2);
      el.width = width * ratio; el.height = height * ratio;
      const ctx = el.getContext("2d");
      if (!ctx || !layout.nodes.length) return;
      ctx.scale(ratio, ratio);
      const style = getComputedStyle(el);
      const connected = layout.nodes.filter(n => n.degree > 0), isolated = layout.nodes.filter(n => !n.degree);
      // Compress distant small components without dropping their nodes. A dense main
      // component can use the canvas instead of shrinking to fit a few outliers.
      const xs = connected.map(n => n.x ?? 0).sort((a,b) => a-b), ys = connected.map(n => n.y ?? 0).sort((a,b) => a-b);
      const transform = (values: number[]) => {
        const middle = values[Math.floor(values.length / 2)] ?? 0;
        const spread = Math.max(1, (values[Math.floor(values.length * .75)] ?? 1) - (values[Math.floor(values.length * .25)] ?? 0));
        return (value: number) => Math.asinh((value - middle) / (spread / 2));
      };
      const tx = transform(xs), ty = transform(ys);
      const minX = tx(xs[0] ?? 0), maxX = tx(xs.at(-1) ?? 1), minY = ty(ys[0] ?? 0), maxY = ty(ys.at(-1) ?? 1);
      const compact = width < 300;
      const graphHeight = height * (isolated.length ? .80 : 1);
      const pad = compact ? 12 : 65;
      const x = (n: Node) => pad + (tx(n.x ?? 0) - minX) / Math.max(.01, maxX - minX) * (width - pad * 2);
      const y = (n: Node) => 20 + (ty(n.y ?? 0) - minY) / Math.max(.01, maxY - minY) * Math.max(1, graphHeight - 45);
      ctx.strokeStyle = style.getPropertyValue("--edge"); ctx.globalAlpha = .35; ctx.lineWidth = .7;
      ctx.beginPath();
      for (const e of layout.edges) { ctx.moveTo(x(e.source), y(e.source)); ctx.lineTo(x(e.target), y(e.target)); }
      ctx.stroke(); ctx.globalAlpha = 1;
      for (const n of connected) {
        ctx.fillStyle = style.getPropertyValue(/character|角色|人物/i.test(n.kind) ? "--orange" : /organization|location|势力|地点/i.test(n.kind) ? "--green" : "--muted-dark");
        ctx.beginPath(); ctx.arc(x(n), y(n), Math.min(7, 2 + Math.sqrt(n.degree) / 2), 0, Math.PI * 2); ctx.fill();
      }
      isolated.forEach((_, i) => {
        const angle = i * 2.399963229728653, radius = Math.sqrt((i + .5) / isolated.length);
        const px = width / 2 + Math.cos(angle) * radius * (width / 2 - 20);
        const py = graphHeight + 24 + (height - graphHeight - 30) / 2 * (1 + Math.sin(angle) * radius);
        ctx.fillStyle = style.getPropertyValue("--muted-dark");
        ctx.beginPath(); ctx.arc(px, py, compact ? 1 : 1.5, 0, Math.PI * 2); ctx.fill();
      });
      if (isolated.length && !compact) {
        ctx.fillStyle = style.getPropertyValue("--muted-dark"); ctx.font = `12px ${style.getPropertyValue("--sans")}`;
        ctx.fillText(`尚无关联的实体 · ${isolated.length}`, 12, graphHeight + 12);
      }
      const labelBoxes: Array<{x: number; y: number; w: number}> = [];
      ctx.font = `14px ${style.getPropertyValue("--sans")}`;
      for (const n of [...connected].sort((a, b) => b.degree - a.degree).slice(0, width < 300 ? 0 : zoom > 1 ? 60 : 14)) {
        const box = { x: x(n) + 10, y: y(n) + 5, w: ctx.measureText(n.name).width };
        if (box.x + box.w > width - 8) box.x = x(n) - box.w - 10;
        if (labelBoxes.some(b => Math.abs(b.y - box.y) < 18 && box.x < b.x + b.w + 6 && box.x + box.w + 6 > b.x)) continue;
        labelBoxes.push(box);
        ctx.strokeStyle = style.getPropertyValue("--dark"); ctx.lineWidth = 4; ctx.lineJoin = "round";
        ctx.strokeText(n.name, box.x, box.y);
        ctx.fillStyle = style.getPropertyValue("--on-dark"); ctx.fillText(n.name, box.x, box.y);
      }
    };
    const observer = new ResizeObserver(draw); observer.observe(el); draw();
    return () => observer.disconnect();
  }, [layout, zoom]);
  return <canvas ref={canvas} className="graph-canvas" style={zoom > 1 ? { width: `${zoom * 100}%`, height: 620 * zoom } : undefined}
    role="img" aria-label={`本书关系图谱，${graph.nodes.length} 个节点，${graph.edges.length} 条关系。放大后可滚动查看。`} />;
}
