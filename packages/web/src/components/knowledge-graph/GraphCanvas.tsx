/**
 * 统一图谱画布 —— react-force-graph 渲染，2D / 3D 两种形态。
 *
 * 单本图谱与全库知识图谱共用这一块。
 *
 * 2D = 官方两个 demo 的原样合并（照抄，不自创）：
 *   · text-nodes/index-2d.html —— 名字直接展示：nodeCanvasObject replace 模式，
 *     "白底色块 + 彩色文字"就是节点本体，所有节点名字永远可见；
 *   · highlight/index.html —— 悬停高亮：红圈=悬停、橙圈+粒子流=邻域，其余淡出；
 *   · nodePointerAreaPaint 保证标签盒子也可点/可悬停。
 * 3D = official large-graph demo 复刻：ForceGraph3D + nodeAutoColorBy + nodeLabel HTML
 *      悬停弹窗 + linkDirectionalParticles。
 *
 * 主题：观察 document 的 data-theme 属性（顶栏切换时它一定变）。
 * 数据纪律：传入 graph → 消毒（同名去重/断边/自环）→ 渲染；数据链路零改动。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import ForceGraph2D from "react-force-graph-2d";
import ForceGraph3D from "react-force-graph-3d";
import { CSS2DRenderer, CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { apiUrl } from "../../lib/api-origin";
import { fallbackCoverArt } from "../../lib/fallback-cover";
import type { GraphData, GraphEdge, GraphNode } from "../novel-graph/graph-layout";
import { buildGraphLayout, nodeKindColor } from "../novel-graph/graph-layout";

/** 全库概览层的 kind → 语义色令牌。 */
const OVERVIEW_KIND_TOKENS: Record<string, string> = {
  Author: "--graph-author",
  Book: "--graph-book",
  Genre: "--graph-genre",
  Setting: "--graph-setting",
};

interface GraphCanvasProps {
  readonly graph: GraphData;
  readonly selectedNodeId?: string | null;
  readonly onNodeClick?: (nodeId: string, node: GraphNode) => void;
  readonly onEdgeClick?: (edge: { source: string; target: string; type: string }) => void;
  /** overview = 全库骨架；book = 单本书（默认）。 */
  readonly density?: "overview" | "book";
  /** 搜索定位：镜头推到该节点。 */
  readonly focusNodeId?: string | null;
  /** 2D（默认）或 3D 星系。 */
  readonly variant?: "2d" | "3d";
  /**
   * 悬停信息卡的结构化档案（可选）：传入后悬停节点即拉取该节点的档案详情
   * （属性/出场章节/关联/时间线），渲染结果展示在卡体。
   */
  readonly hoverCardDetail?: (node: FGNode) => Promise<ReactNode>;
  /** 悬停节点变化（离开=null）：页面用它触发原有的档案弹窗管线（原图谱同款）。 */
  readonly onNodeHover?: (node: FGNode | null) => void;
}

/** 渲染用节点：官方 demo 模式—— neighbors/links 交叉挂在节点对象上。 */
interface FGNode {
  id: string;
  label: string;
  kind: string;
  type?: string;
  /** 悬停信息卡展示用。 */
  summary?: string;
  /** 实体档案查询键（entity_uid/entity_id/elementId）——点击打开结构化档案。 */
  entityId?: string;
  /** 书目封面永久路径（仅 Book 节点）——DOM 卡片直接展示封面图。 */
  coverUrl?: string | null;
  /** 结构固定的分组基色；全库概览的语义色绘制时按当前主题解析。 */
  group?: string;
  /** 单书图谱布局基色；全库概览色不写入节点数据，避免切主题时重建图谱。 */
  color: string;
  size: number;
  neighbors?: FGNode[];
  links?: AnyLink[];
  __bckgDimensions?: [number, number];
  /** 3D DOM 卡片缓存（官方 html-nodes：按主题建一次，悬停只刷 class）。 */
  __labelSprite?: unknown;
  __haloSprite?: unknown;
  /** d3 力导向运行时坐标与速度（库回填）。 */
  x?: number;
  y?: number;
  z?: number;
  vx?: number;
  vy?: number;
  vz?: number;
}

type AnyLink = { source: any; target: any; type?: string; id?: string };

function withAlpha(hex: string, alpha: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function cssToken(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** 全局生效主题：观察 data-theme 属性（顶栏切换时它一定变）。 */
function useDocumentTheme(): "light" | "dark" {
  const [theme, setTheme] = useState<"light" | "dark">(
    () => (document.documentElement.dataset.theme as "light" | "dark" | undefined) ?? "light",
  );
  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme((document.documentElement.dataset.theme as "light" | "dark" | undefined) ?? "light");
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

export function GraphCanvas({ graph, selectedNodeId, onNodeClick, onEdgeClick, density = "book", focusNodeId, variant = "2d", hoverCardDetail, onNodeHover }: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fgRef = useRef<{ centerAt(x: number, y: number, z?: number, ms?: number): void; zoom(k: number, ms?: number): void; d3Force(name: string, force?: unknown): unknown; d3ReheatSimulation(): void } | null>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const theme = useDocumentTheme();
  const palette = useMemo(() => ({
    bg: cssToken("--bg"),
    text: cssToken("--text"),
    accent: cssToken("--accent"),
    danger: cssToken("--danger"),
    link: cssToken("--graph-link"),
    mutedLink: cssToken("--graph-link-muted"),
    highlightedLink: cssToken("--graph-link-highlight"),
    overview: Object.fromEntries(Object.entries(OVERVIEW_KIND_TOKENS).map(([kind, token]) => [kind, cssToken(token)])) as Record<string, string>,
  }), [theme]);
  const [cardBody, setCardBody] = useState<ReactNode>(null);
  const onNodeClickRef = useRef(onNodeClick);
  onNodeClickRef.current = onNodeClick;
  const onEdgeClickRef = useRef(onEdgeClick);
  onEdgeClickRef.current = onEdgeClick;
  const onNodeHoverRef = useRef(onNodeHover);
  onNodeHoverRef.current = onNodeHover;

  /* 官方 html-nodes 同款：DOM 卡片渲染层，叠加在 WebGL 之上（恒定屏幕大小）。 */
  const css2dRenderer = useMemo(() => new CSS2DRenderer(), []);

  /* highlight demo 的悬停高亮集合。 */
  const [highlightNodes, setHighlightNodes] = useState<Set<FGNode>>(new Set());
  const [highlightLinks, setHighlightLinks] = useState<Set<AnyLink>>(new Set());
  const [hoverNode, setHoverNode] = useState<FGNode | null>(null);

  /* 容器尺寸自适应（force-graph 需要显式画布宽高）。
     保活关键：画布容器 display:none（概览/单书切换隐藏）时 RO 会报 0——
     若照单全收，size.w=0 会把整块画布卸载，切回来就是一次全量重建。
     隐藏时保留最后一个有效尺寸，画布原地休眠，回来直接复活。 */
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth, h = el.clientHeight;
      if (w > 0 && h > 0) setSize({ w, h });
    });
    ro.observe(el);
    if (el.clientWidth > 0 && el.clientHeight > 0) setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  /* 原版权重视觉：大小=权重（度数），颜色=度数色（灰孤立→金核心）。 */
  const layoutById = useMemo(() => {
    const layout = buildGraphLayout(graph);
    return new Map(layout.nodes.map((n) => [n.id, n]));
  }, [graph]);

  /*
   * 数据消毒 + 官方式的节点交叉关联：
   * 同名实体去重（拆书实体以 name 兜底当 id，必然撞车）、断边/自环剔除；
   * neighbors/links 直接挂在节点对象上（highlight demo 原样做法）。
   */
  const graphData = useMemo(() => {
    const nodeById = new Map<string, FGNode>();
    const nodes: FGNode[] = cleanNodes(graph).map((n) => {
      const layout = layoutById.get(n.id);
      const radius = layout?.radius ?? 8;
      return {
        id: n.id,
        label: n.label,
        kind: n.kind,
        type: n.type,
        summary: n.summary,
        entityId: n.entityId,
        coverUrl: n.coverUrl ?? null,
        group: n.type || n.kind,
        color: layout?.color ?? nodeKindColor(n.kind),
        size: Math.max(14, radius * 2),
        neighbors: [],
        links: [],
      };
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const seen = new Set<string>();
    const links: AnyLink[] = [];
    graph.edges.forEach((e: GraphEdge, i: number) => {
      const source = byId.get(e.source);
      const target = byId.get(e.target);
      if (!source || !target || source === target) return;
      const key = `${e.source}|${e.target}`;
      if (seen.has(key)) return;
      seen.add(key);
      const link: AnyLink = { id: e.id || `e-${i}`, source, target, type: e.type };
      links.push(link);
      source.neighbors!.push(target);
      target.neighbors!.push(source);
      source.links!.push(link);
      target.links!.push(link);
    });
    void nodeById;
    return { nodes, links };
  }, [graph, layoutById]);

  /* 节点点击 = 镜头推到谁 + 回调（弹档案/下钻由页面决定）。
     2D 用 centerAt+zoom；3D 用 cameraPosition（3D 实例没有 centerAt）。
     3D 观察距离按全图包围盒自适应——图展开后节点间距上千，固定距离会怼进图里。 */
  const graphRadius3d = useMemo(() => {
    let r = 0;
    for (const n of graphData.nodes) {
      r = Math.max(r, Math.abs(n.x ?? 0), Math.abs(n.y ?? 0), Math.abs(n.z ?? 0));
    }
    return Math.max(300, r);
  }, [graphData]);

  const cameraTo3d = useCallback((node: FGNode, ms = 900) => {
    const fg = fgRef.current as unknown as {
      cameraPosition?(pos: { x: number; y: number; z: number }, lookAt?: unknown, ms?: number): void;
    } | null;
    if (!fg) return;
    const z = typeof node.z === "number" ? node.z : 0;
    const dist = Math.max(220, graphRadius3d * 0.28);
    const len = Math.hypot(node.x ?? 0, node.y ?? 0, z) || 1;
    fg.cameraPosition?.(
      { x: (node.x ?? 0) + ((node.x ?? 0) / len) * dist, y: (node.y ?? 0) + ((node.y ?? 0) / len) * dist, z: z + dist * 0.35 },
      { x: node.x ?? 0, y: node.y ?? 0, z },
      ms,
    );
  }, [graphRadius3d]);

  const handleNodeClick = useCallback((node: FGNode) => {
    const fg = fgRef.current as unknown as {
      centerAt?(x: number, y: number, ms?: number): void;
      zoom?(k: number, ms?: number): void;
    } | null;
    if (fg && typeof node.x === "number" && typeof node.y === "number") {
      if (variant === "3d") {
        cameraTo3d(node);
      } else {
        fg.centerAt?.(node.x, node.y, 600);
        fg.zoom?.(2.2, 600);
      }
    }
    onNodeClickRef.current?.(node.id, node as GraphNode);
  }, [variant, cameraTo3d]);

  /* highlight demo 的悬停处理：红圈=悬停节点，橙圈+粒子流=邻域。
     同时挂出信息小弹窗（原图谱的"点节点看信息"改为悬停即看）。 */
  const [hoverCard, setHoverCard] = useState<{ node: FGNode; sx: number; sy: number } | null>(null);
  const handleNodeHover = useCallback((node: FGNode | null) => {
    setHighlightNodes(() => {
      const s = new Set<FGNode>();
      if (node) {
        s.add(node);
        (node.neighbors ?? []).forEach((neighbor) => s.add(neighbor));
      }
      return s;
    });
    setHighlightLinks(() => {
      const s = new Set<AnyLink>();
      if (node) (node.links ?? []).forEach((link) => s.add(link));
      return s;
    });
    setHoverNode(node ?? null);
    onNodeHoverRef.current?.(node);
    if (node && typeof node.x === "number" && typeof node.y === "number" && (variant !== "3d" || typeof node.z === "number")) {
      try {
        const fg = fgRef.current as unknown as {
          graph2ScreenCoords(x: number, y: number): { x: number; y: number };
          graph2ScreenCoords3?: (x: number, y: number, z: number) => { x: number; y: number };
        } | null;
        const c = variant === "3d" && node.z !== undefined && fg?.graph2ScreenCoords3
          ? fg.graph2ScreenCoords3(node.x, node.y, node.z)
          : fg?.graph2ScreenCoords(node.x, node.y);
        if (c) setHoverCard({ node, sx: c.x, sy: c.y });
        else setHoverCard(null);
      } catch {
        setHoverCard(null);
      }
    } else {
      setHoverCard(null);
    }
  }, [variant, hoverCardDetail]);

  /* 悬停信息卡的结构化档案：节点变更即拉取（fetch 层自带 GET 缓存）。 */
  useEffect(() => {
    if (!hoverCard || !hoverCardDetail) {
      setCardBody(null);
      return;
    }
    let live = true;
    hoverCardDetail(hoverCard.node)
      .then((content) => { if (live) setCardBody(content); })
      .catch(() => { if (live) setCardBody(null); });
    return () => { live = false; };
  }, [hoverCard, hoverCardDetail]);

  /* 2D 力导向：基础参数按节点数自适应 + 类型聚簇力。
     聚簇力 = 给每个类型一个圆周锚点，整类往锚点聚——外层"流派星簇"的同款观感，
     1282 个节点的单本图不再塌成圆盘。3D 分支保持 demo 默认力参数。 */
  useEffect(() => {
    if (variant !== "2d") return;
    const fg = fgRef.current;
    if (!fg) return;
    const nodes = graphData.nodes;
    const n = Math.max(1, nodes.length);
    const link = fg.d3Force("link") as { distance(d: number): void; strength(s: number): void } | undefined;
    link?.distance(density === "overview" ? 90 : n > 600 ? 40 : 55);
    link?.strength(0.6);
    const charge = fg.d3Force("charge") as { strength(s: number): void } | undefined;
    charge?.strength(-(60 + Math.sqrt(n) * 9));

    if (density === "book") {
      const groups = new Map<string, FGNode[]>();
      for (const node of nodes) {
        const key = node.group || node.kind || "其他";
        const list = groups.get(key);
        if (list) list.push(node);
        else groups.set(key, [node]);
      }
      const entries = [...groups.entries()];
      const anchorR = Math.min(900, 150 + Math.sqrt(n) * 28);
      const anchorByKey = new Map(entries.map(([key], i) => {
        const angle = (i / entries.length) * 2 * Math.PI;
        return [key, { x: Math.cos(angle) * anchorR, y: Math.sin(angle) * anchorR }];
      }));
      const clusterForce = (alpha: number) => {
        for (const node of nodes) {
          const key = node.group || node.kind || "其他";
          const anchor = anchorByKey.get(key);
          if (!anchor) continue;
          node.vx = (node.vx ?? 0) + ((anchor.x - (node.x ?? 0)) * alpha) / 3;
          node.vy = (node.vy ?? 0) + ((anchor.y - (node.y ?? 0)) * alpha) / 3;
        }
      };
      fg.d3Force("cluster", clusterForce);
    }
    fg.d3ReheatSimulation();
  }, [density, graphData, size, variant]);



  /* 搜索定位：镜头推到目标节点（布局未收敛时坐标未生成，自动重试）。
     3D 分支用 cameraPosition，2D 用 centerAt+zoom。 */
  useEffect(() => {
    const fg = fgRef.current as unknown as {
      centerAt?(x: number, y: number, ms?: number): void;
      zoom?(k: number, ms?: number): void;
      cameraPosition?(pos: { x: number; y: number; z: number }, lookAt?: unknown, ms?: number): void;
    } | null;
    if (!fg || !focusNodeId) return;
    const focus = (attempt: number): void => {
      const node = graphData.nodes.find((n) => n.id === focusNodeId) as (FGNode & { x?: number; y?: number }) | undefined;
      if (node && typeof node.x === "number" && typeof node.y === "number") {
        if (variant === "3d") {
          cameraTo3d(node);
        } else {
          fg.centerAt?.(node.x, node.y, 800);
          fg.zoom?.(2.5, 800);
        }
        return;
      }
      if (attempt > 0) setTimeout(() => focus(attempt - 1), 600);
    };
    focus(2);
  }, [focusNodeId, graphData, variant, cameraTo3d]);

  /* 3D 进图自动取景（fit-to-canvas 官方做法）：力导向从原点展开需要几秒，
     单次 fit 会框在半展开状态——2s/4.5s/7s 各收一次，稳定后自然框住全图。 */
  useEffect(() => {
    if (variant !== "3d") return;
    const fg = fgRef.current as unknown as { zoomToFit?(ms?: number, px?: number): void; cameraPosition?(): { x: number; y: number; z: number } } | null;
    if (!fg?.zoomToFit) return;
    // 取景完全自算：引擎的 zoomToFit/getGraphBbox 只要有一个节点坐标是 NaN
    // 就会被污染（相机被推到 NaN/极小值上，满屏球皮黑影）。遍历自家健康节点
    // 算半径，直接定相机——孤立/未布局节点直接跳过。
    const pushIn = (): void => {
      try {
        let radius = 0;
        for (const nd of graphData.nodes) {
          const { x, y, z } = nd;
          if (typeof x === "number" && typeof y === "number" && typeof z === "number"
            && Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
            radius = Math.max(radius, Math.abs(x), Math.abs(y), Math.abs(z));
          }
        }
        if (radius <= 0) return;
        const dist = Math.min(2400, Math.max(420, radius * 1.15));
        (fg as unknown as { cameraPosition?(pos: { x: number; y: number; z: number }, lookAt?: unknown, ms?: number): void }).cameraPosition?.(
          { x: 0, y: 0, z: dist }, { x: 0, y: 0, z: 0 }, 700);
      } catch { /* 场景卸载竞态 */ }
    };
    const timers = [setTimeout(pushIn, 5500), setTimeout(pushIn, 11000)];
    return () => timers.forEach(clearTimeout);
  }, [variant, graphData]);

  /*
   * 2D 节点绘制 = text-nodes demo 原样（名字白底色块直接展示）+ highlight 官方
   * 的悬停环 + 非邻域淡出。selected 橙描边沿用拆书页原交互。
   */
  const paintNode = useCallback((node: FGNode, ctx: CanvasRenderingContext2D, globalScale: number) => {
    const label = node.label;
    /* 字号钳制：视野拉远时盒子不跟着暴涨（保持可读的小标签）。 */
    const fontSize = Math.min(12 / globalScale, 12);
    ctx.font = `${fontSize}px Sans-Serif`;
    const textWidth = ctx.measureText(label).width;
    const bckgDimensions = [textWidth, fontSize].map((n) => n + fontSize * 0.2) as [number, number];
    node.__bckgDimensions = bckgDimensions;

    const dim = hoverNode ? !(node === hoverNode || highlightNodes.has(node)) : false;

    // 圆点：类型色，大小=权重
    const r = (density === "overview" ? 14 : node.size) / 2;
    const nodeColor = density === "overview"
      ? (palette.overview[node.kind] ?? node.color)
      : node.color;
    ctx.beginPath();
    ctx.arc(node.x ?? 0, node.y ?? 0, r, 0, 2 * Math.PI, false);
    ctx.fillStyle = dim ? withAlpha(nodeColor, 0.15) : nodeColor;
    ctx.fill();

    // 悬停/选中：highlight demo 的环（红=悬停、橙=选中）
    if (node === hoverNode || node.id === selectedNodeId) {
      ctx.beginPath();
      ctx.arc(node.x ?? 0, node.y ?? 0, r * 1.4, 0, 2 * Math.PI, false);
      ctx.strokeStyle = node === hoverNode ? palette.danger : palette.accent;
      ctx.lineWidth = 1.5 / globalScale;
      ctx.stroke();
    }

    // 名字白底色块 + 深色文字（text-nodes demo 原样），画在圆点下方
    const labelY = (node.y ?? 0) + r + fontSize * 0.2;
    ctx.globalAlpha = dim ? 0.2 : 0.8;
    ctx.fillStyle = palette.bg;
    ctx.fillRect((node.x ?? 0) - bckgDimensions[0] / 2, labelY, bckgDimensions[0], bckgDimensions[1]);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.globalAlpha = dim ? 0.3 : 1;
    ctx.fillStyle = palette.text;
    ctx.fillText(label, node.x ?? 0, labelY + bckgDimensions[1] / 2);
    ctx.globalAlpha = 1;
  }, [density, hoverNode, highlightNodes, selectedNodeId, palette]);

  const hoverStateRef = useRef<{ node: FGNode | null; nodes: Set<FGNode> }>({ node: null, nodes: new Set() });
  /* 上一次处于"聚焦圈"（悬停+邻域）的节点集合——悬停变化只刷进出的差集，
     不再全量遍历几百张卡片改 class（每次鼠标掠过一个节点就是几百次 DOM 写入）。 */
  const prevActiveRef = useRef<ReadonlySet<FGNode>>(new Set());
  useEffect(() => {
    hoverStateRef.current = { node: hoverNode, nodes: highlightNodes };
    // 聚焦开关只写容器 1 个 class；「其余全部淡出」由 CSS 一条规则完成
    // （.is-focusing 下非邻域卡片统一降透明度），不逐卡遍历。
    containerRef.current?.classList.toggle("is-focusing", !!hoverNode);
    const setNeighbor = (n: FGNode, on: boolean): void => {
      const el = n.__labelSprite as (HTMLDivElement & { __theme?: string }) | undefined;
      if (!el) return;
      el.classList.toggle("is-active", on && n === hoverNode);
      el.classList.toggle("is-neighbor", on);
    };
    const next = new Set<FGNode>();
    if (hoverNode) {
      next.add(hoverNode);
      for (const n of highlightNodes) next.add(n);
    }
    const prev = prevActiveRef.current;
    for (const n of prev) if (!next.has(n)) setNeighbor(n, false);
    for (const n of next) if (!prev.has(n)) setNeighbor(n, true);
    prevActiveRef.current = next;
  }, [hoverNode, highlightNodes, graphData]);

  const nodeHoverHandlerRef = useRef<(node: FGNode | null) => void>(handleNodeHover);
  nodeHoverHandlerRef.current = handleNodeHover;

  const nodeThreeObject = useCallback((node: FGNode) => {
    const cacheKey = theme;
    let el = node.__labelSprite as (HTMLDivElement & { __theme?: string }) | undefined;
    if (!el || el.__theme !== cacheKey) {
      el = document.createElement("div") as HTMLDivElement & { __theme?: string };
      const isBook = node.kind === "Book";
      el.className = `kg3d-node-card${isBook ? " has-cover" : ""}${theme === "dark" ? " is-dark" : ""}`;
      if (isBook) {
        const cover = document.createElement("img");
        cover.className = "kg3d-node-card-cover";
        cover.alt = node.label;
        cover.decoding = "async";
        /* 没有真封面（asset.cover_url 为空）的书用书名生成的兜底封面，
           不再退化成纯文字卡；真封面一旦生成自动顶掉兜底。 */
        queueCoverLoad(cover, node.coverUrl ? apiUrl(node.coverUrl) : fallbackCoverArt(node.label));
        el.append(cover);
        const name = document.createElement("b");
        name.textContent = node.label;
        el.append(name);
      } else {
        const kind = document.createElement("i");
        const name = document.createElement("b");
        name.textContent = node.label;
        kind.textContent = node.type || node.group || node.kind || "";
        el.append(name, kind);
      }
      el.addEventListener("mouseenter", () => nodeHoverHandlerRef.current?.(node));
      el.addEventListener("mouseleave", () => nodeHoverHandlerRef.current?.(null));
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onNodeClickRef.current?.(node.id, node as GraphNode);
      });
      el.__theme = cacheKey;
      node.__labelSprite = el;
    }
    return new CSS2DObject(el);
  }, [theme]);

  /* 3D 引擎配置全部走稳定引用：数据不变时引擎视角"配置从未变过"，
     一个节点对象都不会重建（点谁只动谁的物理前提）。 */
  const rendererConfig = useMemo(() => ({ preserveDrawingBuffer: true }), []);
  const nodeAutoColorBy = useCallback((node: any) => node.group ?? node.kind ?? "node", []);
  const nodeLabel3d = useCallback((node: any) =>
    `<div class="kg3d-node-label"><b>${node.label}</b>${node.group ? `<br/><span>${node.group}</span>` : ""}</div>`, []);
  const handleLinkClick3d = useCallback((link: AnyLink) => {
    const source = typeof link.source === "object" ? link.source.id : String(link.source);
    const target = typeof link.target === "object" ? link.target.id : String(link.target);
    onEdgeClickRef.current?.({ source, target, type: link.type ?? "RELATED" });
  }, []);

  const link3dColor = useCallback((link: AnyLink): string => {
    if (highlightLinks.has(link)) return palette.highlightedLink;
    if (hoverNode) return palette.mutedLink;
    return palette.link;
  }, [hoverNode, highlightLinks, palette]);

  return (
    <div ref={containerRef} className="kg3d-host" style={{ width: "100%", height: "100%", position: "relative" }}>
      {size.w > 0 && size.h > 0 && variant === "2d" && (
        <ForceGraph2D
          ref={fgRef as never}
          width={size.w}
          height={size.h}
          graphData={graphData}
          backgroundColor={palette.bg}
          nodeRelSize={4}
          autoPauseRedraw={false}
          nodeCanvasObject={paintNode}
          nodePointerAreaPaint={(node: FGNode, color: string, ctx: CanvasRenderingContext2D) => {
            const d = node.__bckgDimensions ?? [10, 10];
            ctx.fillStyle = color;
            ctx.fillRect((node.x ?? 0) - d[0] / 2, (node.y ?? 0) - d[1] / 2, d[0], d[1]);
          }}
          onNodeHover={handleNodeHover}
          onLinkHover={() => { setHighlightNodes(new Set()); setHighlightLinks(new Set()); }}
          onNodeClick={handleNodeClick}
          onLinkClick={(link: AnyLink) => {
            const source = typeof link.source === "object" ? link.source.id : String(link.source);
            const target = typeof link.target === "object" ? link.target.id : String(link.target);
            onEdgeClickRef.current?.({ source, target, type: link.type ?? "RELATED" });
          }}
          linkWidth={((link: AnyLink) => (highlightLinks.has(link) ? 2 : 0.5)) as unknown as number}
          linkColor={((link: AnyLink) => (highlightLinks.has(link) ? palette.highlightedLink : palette.link)) as unknown as string}
          linkDirectionalParticles={((link: AnyLink) => (highlightLinks.has(link) ? 3 : 0)) as unknown as number}
          linkDirectionalParticleWidth={((link: AnyLink) => (highlightLinks.has(link) ? 2.4 : 0)) as unknown as number}
          enableNodeDrag
        />
      )}
      {size.w > 0 && size.h > 0 && variant === "3d" && (
        /*
         * 3D 分支 = 官方 html-nodes demo 原样复刻（抄，不自创）：
         *   extraRenderers 挂 CSS2DRenderer，nodeThreeObject 返回 CSS2DObject——
         *   节点本身就是一张 DOM 迷你卡（名字+类型），屏幕恒定大小、永不成像素点；
         *   highlight —— 悬停邻域聚焦：is-active 高亮 / is-dim 淡出（handleNodeHover 刷 class）。
         * 在 demo 之上只追加：主题背景、宽高、下钻/搜索所需的事件钩子。
         */
        <ForceGraph3D
          showNavInfo={false}
          ref={fgRef as never}
          width={size.w}
          height={size.h}
          graphData={graphData}
          extraRenderers={[css2dRenderer] as never}
          backgroundColor={palette.bg}
          rendererConfig={rendererConfig}
          nodeAutoColorBy={nodeAutoColorBy}
          nodeThreeObject={nodeThreeObject as never}
          nodeLabel={nodeLabel3d}
          linkDirectionalParticles={1}
          linkDirectionalParticleWidth={1.2}
          onNodeHover={handleNodeHover}
          onNodeClick={handleNodeClick}
          onLinkClick={handleLinkClick3d}
          enableNodeDrag
        />
      )}
      {variant === "3d" && <p className="kg3d-controls-hint">拖动旋转 · 滚轮缩放 · 右键拖动平移</p>}
      {/* 悬停信息小弹窗（原图谱"点节点看信息"改为悬停即看）。 */}
      {hoverCard && (
        <div
          className="kg3d-hover-card"
          style={{
            left: Math.min(hoverCard.sx + 14, Math.max(8, size.w - 260)),
            top: Math.max(8, Math.min(hoverCard.sy - 16, size.h - 180)),
          }}
        >
          <div className="kg3d-hover-title">{hoverCard.node.label}</div>
          <div className="kg3d-hover-meta">
            {hoverCard.node.type || hoverCard.node.group || hoverCard.node.kind}
            {hoverCard.node.neighbors?.length ? ` · 关联 ${hoverCard.node.neighbors.length} 个节点` : ""}
          </div>
          {cardBody !== null ? cardBody : hoverCardDetail ? <div className="kg3d-hover-meta">档案加载中…</div> : null}
          {hoverCard.node.summary && !cardBody && (
            <div className="kg3d-hover-summary">
              {hoverCard.node.summary}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* 封面分批加载：原图直出没有缩略服务，244 张并发抢带宽会卡死页面——
   建卡时只登记，调度器每 180ms 放行 30 张，封面渐进浮现。 */
const coverQueue: Array<{ img: HTMLImageElement; src: string }> = [];
let coverQueueTimer: ReturnType<typeof setInterval> | null = null;
function queueCoverLoad(img: HTMLImageElement, src: string): void {
  if (img.dataset.src === src) return;
  img.dataset.src = src;
  coverQueue.push({ img, src });
  if (coverQueueTimer !== null) return;
  coverQueueTimer = setInterval(() => {
    const batch = coverQueue.splice(0, 30);
    for (const { img: im, src: s } of batch) im.src = s;
    if (coverQueue.length === 0 && coverQueueTimer !== null) {
      clearInterval(coverQueueTimer);
      coverQueueTimer = null;
    }
  }, 180);
}

/** 消毒后的干净节点列表：同名去重（拆书实体以 name 兜底当 id，必然撞车）。 */
function cleanNodes(graph: GraphData): GraphNode[] {
  const seen = new Set<string>();
  const out: GraphNode[] = [];
  for (const n of graph.nodes) {
    if (!n.id || seen.has(n.id)) continue;
    seen.add(n.id);
    out.push(n);
  }
  return out;
}
