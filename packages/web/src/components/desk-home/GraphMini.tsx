import { cssToken } from "../../lib/css-token";
import { Button } from "../ui/Button";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Maximize2, Waypoints } from "lucide-react";
import { fetchGraphData, type GraphData } from "../../lib/api";
import { uiShellHref } from "../../lib/ui-shell";
import { reducedMotion } from "./effects";

const KIND_TOKEN: Record<string, string> = { Book: "--desk-graph-book", Character: "--desk-graph-character", Faction: "--desk-graph-faction", Organization: "--desk-graph-faction", Location: "--desk-graph-location", Item: "--desk-graph-item", Artifact: "--desk-graph-item", Concept: "--desk-graph-concept", Rule: "--desk-graph-concept", Event: "--desk-graph-event" };
const MAX_NODES = 18;

/** 知识图谱浓缩版：取本书权重最高的一批实体做力导向小图，节点轻漂、连线有光点流过；悬停高亮邻居，可拖动。 */
export function GraphMini({ graphId, title }: { graphId: string | null; title: string }) {
  const { search } = useLocation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [previewGraphId, setPreviewGraphId] = useState<string | null>(null);
  const [graph, setGraph] = useState<GraphData | null>(null);
  const [failed, setFailed] = useState(false);
  const [tip, setTip] = useState("");
  useEffect(() => {
    setGraph(null); setFailed(false);
    if (!graphId || previewGraphId !== graphId) return;
    let alive = true;
    fetchGraphData(graphId).then(g => { if (alive) setGraph(g); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [graphId, previewGraphId]);

  useEffect(() => {
    const cv = canvas.current, ctx = cv?.getContext("2d");
    if (!cv || !ctx || !graph?.nodes.length) return;
    const kindColors = Object.fromEntries(Object.entries(KIND_TOKEN).map(([kind, token]) => [kind, cssToken(token)]));
    const fallbackColor = cssToken("--desk-graph-unknown");
    const outlineColor = cssToken("--desk-graph-outline");
    const kind = (n: GraphData["nodes"][number]) => n.type ?? n.kind;
    // 以本书节点为中心（书 → 实体是图谱里最完整的一层关系），再补上实体之间的关系边；同名书节点只留一个
    const books = graph.nodes.filter(n => kind(n) === "Book");
    const book = books[0];
    const ranked = graph.nodes.filter(n => kind(n) !== "Book").sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0));
    const top = [...(book ? [book] : []), ...ranked].slice(0, MAX_NODES);
    const alias = new Map(books.map(b => [b.id, book?.id ?? b.id]));
    const index = new Map(top.map((n, i) => [n.id, i]));
    const seen = new Set<string>();
    const edges = graph.edges.flatMap(e => { const a = alias.get(e.source) ?? e.source, b = alias.get(e.target) ?? e.target; const key = `${a}|${b}`; if (a === b || seen.has(key) || !index.has(a) || !index.has(b)) return []; seen.add(key); return [[index.get(a)!, index.get(b)!] as const]; });
    let W = 0, H = 0;
    const fit = () => { W = cv.clientWidth; H = cv.clientHeight; cv.width = W * devicePixelRatio; cv.height = H * devicePixelRatio; ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0); };
    fit(); const ro = new ResizeObserver(fit); ro.observe(cv);
    const maxW = Math.max(1, ...top.filter(n => kind(n) !== "Book").map(n => n.weight ?? 1));
    const pts = top.map((n, i) => ({ x: W / 2 + Math.cos(i * 2.4) * (i ? 30 + i * 3 : 0), y: H / 2 + 14 + Math.sin(i * 2.4) * (i ? 20 + i * 2 : 0), vx: 0, vy: 0, label: n.label, kind: kind(n), r: kind(n) === "Book" ? 9 : 3.5 + 4 * ((n.weight ?? 1) / maxW) }));
    const still = reducedMotion();
    let hov = -1, drag = -1, t = 0, frame = 0, settle = 0;
    const neighbours = (i: number) => edges.filter(e => e[0] === i || e[1] === i).length;
    const pick = (e: PointerEvent) => { const b = cv.getBoundingClientRect(); return { x: e.clientX - b.left, y: e.clientY - b.top }; };
    const move = (e: PointerEvent) => {
      const p = pick(e);
      if (drag >= 0) { pts[drag].x = p.x; pts[drag].y = p.y; return; }
      hov = pts.findIndex(q => Math.hypot(q.x - p.x, q.y - p.y) < q.r + 5);
      cv.style.cursor = hov >= 0 ? "pointer" : "grab";
      setTip(hov >= 0 ? `${pts[hov].label} · ${neighbours(hov)} 条关系` : "");
    };
    const down = () => { if (hov >= 0) drag = hov; };
    const up = () => { drag = -1; };
    const leave = () => { hov = -1; setTip(""); };
    cv.addEventListener("pointermove", move); cv.addEventListener("pointerdown", down); window.addEventListener("pointerup", up); cv.addEventListener("pointerleave", leave);
    const step = () => {
      t += .01; settle += 1;
      const cx = W / 2, cy = H / 2 + 14;
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        for (let j = i + 1; j < pts.length; j++) { const b = pts[j]; let dx = a.x - b.x, dy = a.y - b.y; const d = Math.max(8, Math.hypot(dx, dy)), f = d > 140 ? 0 : 520 / (d * d); dx /= d; dy /= d; a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f; }
        a.vx += (cx - a.x) * .012; a.vy += (cy - a.y) * .016;
        if (!still) { a.vx += Math.sin(t * 1.3 + i) * .04; a.vy += Math.cos(t * 1.1 + i * 1.7) * .04; }
      }
      for (const [i, j] of edges) { const a = pts[i], b = pts[j], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1, f = (d - 52) * .012; a.vx += dx / d * f; a.vy += dy / d * f; b.vx -= dx / d * f; b.vy -= dy / d * f; }
      pts.forEach((p, k) => { if (k === drag) return; p.vx *= .82; p.vy *= .82; p.x = Math.max(12, Math.min(W - 12, p.x + p.vx)); p.y = Math.max(44, Math.min(H - 12, p.y + p.vy)); });
      ctx.clearRect(0, 0, W, H);
      const near = new Set(hov >= 0 ? edges.filter(e => e[0] === hov || e[1] === hov).flat() : []);
      for (const [i, j] of edges) {
        const on = hov >= 0 && (i === hov || j === hov);
        ctx.strokeStyle = on ? "rgba(238,90,30,.75)" : hov >= 0 ? "rgba(35,32,29,.06)" : "rgba(35,32,29,.14)"; ctx.lineWidth = on ? 1.6 : 1;
        ctx.beginPath(); ctx.moveTo(pts[i].x, pts[i].y); ctx.lineTo(pts[j].x, pts[j].y); ctx.stroke();
        if (!still && (on || hov < 0)) { const q = ((t * 40 + i * 7) % 100) / 100; ctx.fillStyle = on ? kindColors.Character : "rgba(124,58,237,.35)"; ctx.beginPath(); ctx.arc(pts[i].x + (pts[j].x - pts[i].x) * q, pts[i].y + (pts[j].y - pts[i].y) * q, on ? 2 : 1.2, 0, 7); ctx.fill(); }
      }
      pts.forEach((p, k) => {
        ctx.globalAlpha = hov >= 0 && k !== hov && !near.has(k) ? .25 : 1;
        ctx.fillStyle = kindColors[p.kind] ?? fallbackColor; ctx.beginPath(); ctx.arc(p.x, p.y, p.r + (k === hov ? 2 : 0), 0, 7); ctx.fill();
        ctx.strokeStyle = outlineColor; ctx.lineWidth = 1.5; ctx.stroke();
        if (k < 4 || k === hov || near.has(k)) { ctx.fillStyle = kindColors.Book; ctx.font = "500 10px Inter, PingFang SC, sans-serif"; ctx.fillText(p.kind === "Book" ? "本书" : p.label.slice(0, 6), p.x + p.r + 3, p.y + 3); }
        ctx.globalAlpha = 1;
      });
      if (still && settle > 200) return;
      frame = requestAnimationFrame(step);
    };
    step();
    return () => { cancelAnimationFrame(frame); ro.disconnect(); cv.removeEventListener("pointermove", move); cv.removeEventListener("pointerdown", down); window.removeEventListener("pointerup", up); cv.removeEventListener("pointerleave", leave); };
  }, [graph]);

  const href = uiShellHref(graphId ? `/knowledge-graph?graphId=${encodeURIComponent(graphId)}` : "/knowledge-graph", search);
  return <div className="dh-tile dh-graph">
    <canvas ref={canvas} aria-label={`《${title}》知识图谱预览`} />
    <header className="dh-head is-over"><span className="dh-ic" data-tone="violet"><Waypoints size={13} /></span><h2>知识图谱</h2><p>{graph ? `《${title}》${graph.nodes.length} 实体` : failed ? "暂未加载" : graphId ? previewGraphId === graphId ? "读取中…" : `《${title}》` : "这本书还没有图谱"}</p>
      <Link to={href} className="dh-link">展开<Maximize2 size={12} /></Link></header>
    {graphId && previewGraphId !== graphId && <Button surface="desk" onClick={() => setPreviewGraphId(graphId)}>查看这本书的图谱</Button>}
    {tip && <span className="dh-graph-tip">{tip}</span>}
  </div>;
}
