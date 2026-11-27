/**
 * KnowledgeGraphPage —— /knowledge-graph 全库知识图谱。
 *
 * 产品定位是小说领域的知识库，这一页就是那个"库"的展示层：作者-书-流派-设定
 * 骨架一次铺开（概览层，后端 /knowledge-graph/overview），点一本书下钻它的
 * 实体关系网（复用既有 /tianyan/graph/data/:graphId，单本层）。
 * 存储与既有逻辑零改动——这里只是 Neo4j 的一层只读视图。
 *
 * 渲染走统一画布 GraphCanvas（G6）：单本图谱总览/写书图谱页与本页同组件。
 * 数据纪律与拆书图谱一致：进入页面拉一次，刷新浏览器页面重拉，不做轮询。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ArrowLeft, Loader2, RefreshCw, Search } from "lucide-react";
import {
  fetchCharacterDossier, fetchGraphData, fetchGraphNodeDetail, fetchKnowledgeGraphOverview,
  type GraphData, type KnowledgeOverview,
} from "../lib/api";
import { GraphCanvas } from "../components/knowledge-graph/GraphCanvas";
import { EntityDossierModal } from "../components/EntityDossierModal";
import { NodeHoverCardBody } from "../components/knowledge-graph/NodeHoverCardBody";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { ShareLinkButton } from "../components/ShareLinkButton";
import { knowledgeGraphLink } from "../lib/knowledge-graph-link";

/** 概览层 kind → 中文名（图例）。 */
const KIND_ZH: Record<string, string> = {
  Author: "作者", Book: "书目", Genre: "流派", Setting: "设定",
};

export function KnowledgeGraphPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  /* 图谱只查本地（2026-11-18 用户裁决）：云端图谱在云端网站展示，客户端不做。 */
  const [overview, setOverview] = useState<KnowledgeOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  /* 下钻：null = 全库概览；否则为该书 slug 与其单本图谱。 */
  const drillSlug = searchParams.get("graphId") || null;
  const drillBook = overview?.nodes.find(node => node.kind === "Book" && node.id === drillSlug) ?? null;
  const drillTitle = drillBook?.label ?? "";
  const [drillData, setDrillData] = useState<GraphData | null>(null);
  const [drillLoading, setDrillLoading] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /* 视角形态按层记忆：概览默认 3D 星系（封面卡片），单书默认 2D 关系网
     （书内内容重名字可读，3D 遮挡无益；?view=2d 仍可直达 2D 概览）。 */
  const [overviewVariant, setOverviewVariant] = useState<"2d" | "3d">(() =>
    new URLSearchParams(window.location.search).get("view") === "2d" ? "2d" : "3d");
  const [bookVariant, setBookVariant] = useState<"2d" | "3d">("2d");
  /** 下钻层打开的结构化档案弹窗（entityId 定位）。 */
  const [dossierEntity, setDossierEntity] = useState<{ entityId: string; name: string } | null>(null);
  /** 最外层信息卡：点作者/流派/设定时展示其关联书目/节点（客户端从边表拼装）。 */
  const [overviewInfoId, setOverviewInfoId] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    fetchKnowledgeGraphOverview(revision > 0)
      .then((d) => { if (live && d) setOverview({ ...d, nodes: d.nodes.map(node => node.kind === "Book" && /^(general|contributed)-[0-9a-f-]+$/i.test(node.label) ? { ...node, label: "待补书名" } : node) }); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : "知识图谱加载失败"); });
    return () => { live = false; };
  }, [revision]);

  /* 下钻数据缓存：同一本书第二次点击直接命中，画布原样保活（零重建、秒开）。 */
  const drillCacheRef = useRef(new Map<string, GraphData>());
  const drillRequestRef = useRef(0);

  useEffect(() => {
    const reset = () => {
      drillRequestRef.current += 1;
      drillCacheRef.current.clear();
      setSearchParams(params => { params.delete("graphId"); return params; }, { replace: true });
      setDrillData(null); setDrillLoading(false);
      setSelectedId(null); setFocusId(null); setOverview(null);
      setRevision(n => n + 1);
    };
    window.addEventListener("skoob:auth-changed", reset);
    return () => { drillRequestRef.current += 1; window.removeEventListener("skoob:auth-changed", reset); };
  }, [setSearchParams]);

  /* 点书目 → 拉单本图谱下钻。缓存命中不请求数据、不打断已有画布。 */
  const loadBook = useCallback((slug: string) => {
    const request = ++drillRequestRef.current;
    const cached = drillCacheRef.current.get(slug);
    setSelectedId(null);
    setFocusId(null);
    setError(null);
    if (cached) {
      setDrillData(cached);
      setDrillLoading(false);
      return;
    }
    setDrillData(null);
    setDrillLoading(true);
    fetchGraphData(slug)
      .then((d) => {
        if (request !== drillRequestRef.current) return;
        drillCacheRef.current.set(slug, d);
        setDrillData(d);
      })
      .catch((e) => {
        if (request !== drillRequestRef.current) return;
        setError(e instanceof Error ? e.message : "图谱加载失败");
      })
      .finally(() => { if (request === drillRequestRef.current) setDrillLoading(false); });
  }, []);

  useEffect(() => {
    setDossierEntity(null);
    setSelectedId(null);
    setFocusId(null);
    setError(null);
    setQuery("");
    if (!drillSlug) {
      drillRequestRef.current += 1;
      setDrillLoading(false);
      return;
    }
    /* cloud: 书目的图谱在云端网站展示，本地不查（页面给出前往云端的入口）。 */
    if (drillSlug.startsWith("cloud:")) {
      drillRequestRef.current += 1;
      setDrillData(null);
      setDrillLoading(false);
      return;
    }
    if (!overview) return;
    if (!drillBook) {
      drillRequestRef.current += 1;
      setDrillData(null);
      setDrillLoading(false);
      setError("这本书不在当前知识图谱目录中，请返回目录选择可见的书。");
      return;
    }
    loadBook(drillSlug);
  }, [drillSlug, drillBook, overview, loadBook]);

  const openBook = useCallback((slug: string) => {
    setSearchParams(params => { params.set("graphId", slug); return params; });
  }, [setSearchParams]);

  const backToOverview = useCallback(() => {
    setSearchParams(params => { params.delete("graphId"); return params; });
  }, [setSearchParams]);

  function refreshCurrent() {
    if (drillSlug && drillBook) {
      drillCacheRef.current.delete(drillSlug);
      loadBook(drillSlug);
    } else setRevision(n => n + 1);
  }

  /* 搜索：在当前层按 label 找第一个命中，选中并聚焦。 */
  const current: GraphData | null = drillSlug ? drillData : overview;
  const searchHit = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !current) return null;
    return current.nodes.find((n) => n.label.toLowerCase().includes(q)) ?? null;
  }, [query, current]);

  function applySearch() {
    if (!searchHit) return;
    setSelectedId(searchHit.id);
    setFocusId(searchHit.id);
  }

  /* 回调全部稳定化：页面重渲不给画布任何"配置变了"的信号——
     数据不变，3D 引擎一个节点对象都不重建。 */
  const overviewHoverDetail = useCallback(async (node: { summary?: string; words?: number | null; kind?: string }) => (
    <div>
      {node.kind === "Book" && node.words != null && Number.isFinite(node.words) && node.words > 0 && (
        <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>
          {node.words >= 10_000 ? `${Math.round(node.words / 10_000).toLocaleString()}万字` : `${node.words.toLocaleString()}字`}
        </div>
      )}
      {node.summary
        ? <div style={{ fontSize: 12, lineHeight: 1.65 }}>{node.summary}</div>
        : <div style={{ fontSize: 12, opacity: 0.6 }}>暂无简介。点击书目可下钻查看该书的完整图谱。</div>}
    </div>
  ), []);

  const overviewNodeClick = useCallback((id: string, node: { kind?: string; label?: string }) => {
    if (node?.kind === "Book" && node.label) { openBook(id); return; }
    setOverviewInfoId(id === overviewInfoId ? null : id);
    setSelectedId(id === selectedId ? null : id);
  }, [openBook, overviewInfoId, selectedId]);

  const bookHoverDetail = useCallback(async (node: { label: string; type?: string; kind?: string }) => {
    if (!drillSlug) return <div style={{ fontSize: 12, opacity: 0.6 }}>加载中…</div>;
    const isCharacter = node.type === "Character" || node.kind === "Character";
    const [d, char] = await Promise.all([
      fetchGraphNodeDetail(drillSlug, node.label),
      isCharacter
        ? fetchCharacterDossier(drillSlug, node.label).catch(() => null)
        : Promise.resolve(null),
    ]);
    return <NodeHoverCardBody detail={d} character={char} />;
  }, [drillSlug]);

  const bookNodeClick = useCallback((id: string) => {
    const node = drillData?.nodes.find((n) => n.id === id);
    if (node?.entityId) { setDossierEntity({ entityId: node.entityId, name: node.label }); return; }
    setSelectedId(id === selectedId ? null : id);
  }, [drillData, selectedId]);
  const stats = overview?.stats;
  const layer = drillSlug ? "book" as const : "overview" as const;
  const variant = layer === "overview" ? overviewVariant : bookVariant;

  return (
    <div className="kg-page">
      <div className="kg-header">
        <div className="kg-title">
          {drillSlug && (
            <IconButton type="button" variant="secondary" size="sm" className="kg-back" onClick={backToOverview} aria-label="返回全库">
              <ArrowLeft size={16} />
            </IconButton>
          )}
          <h1>{drillSlug ? drillTitle || "本书图谱" : "知识图谱"}</h1>
          {drillBook && <ShareLinkButton key={drillSlug} url={knowledgeGraphLink(drillBook.id)} title={drillTitle} label="分享图谱"/>}
          {!drillSlug && stats && (
            <span className="kg-stats" title="当前可见概览的节点统计；单本书的人物与关系在书内图谱中查看">
              概览 ·
              {stats.authors} 位作者 · {stats.books} 部书 · {stats.genres} 个流派 · {stats.settings} 条设定
            </span>
          )}
          <div className="kg-search">
            <Search size={14} />
            <input
              value={query}
              placeholder={layer === "overview" ? "搜作者 / 书名 / 流派 / 设定" : "搜角色 / 地点 / 设定"}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") applySearch(); }}
            />
            {searchHit && <Button variant="primary" size="sm" onClick={applySearch}>定位</Button>}
          </div>
          <IconButton type="button" variant="secondary" size="sm" className="kg-refresh" onClick={refreshCurrent} aria-label="刷新">
            <RefreshCw size={14} />
          </IconButton>
          <Button
            variant="secondary"
            size="sm"
            className="kg-variant-toggle"
            onClick={() => (layer === "overview"
              ? setOverviewVariant((v) => (v === "2d" ? "3d" : "2d"))
              : setBookVariant((v) => (v === "2d" ? "3d" : "2d")))}
            title="切换 2D / 3D"
          >
            {variant === "2d" ? "3D" : "2D"}
          </Button>
        </div>
        {!drillSlug && overview && (
          <div className="kg-legend">
            {Object.entries(KIND_ZH).map(([kind, zh]) => (
              <span key={kind} className="kg-legend-item" data-kind={kind}>
                <i /> {zh}
              </span>
            ))}
          </div>
        )}
      </div>

      {error && <div role="alert" className="kg-error">{error} <Button variant="secondary" size="sm" onClick={refreshCurrent}>重试</Button></div>}
      {!overview && !drillData && !error && <div className="dc-loading"><Loader2 size={16} className="spin" />加载中…</div>}
      {!drillSlug && overview && overview.nodes.length === 0 && !error && (
        <div className="kg-empty">知识图谱还是空的——拆完的书和流派库会自动长出来。</div>
      )}

      <div className="kg-canvas">
        {/* 概览/单书两块画布都常驻保活（display 切换，不卸载）：数据没变就一个
            节点对象都不重建；再点同一本书直接秒开。 */}
        <div style={{ display: layer === "overview" ? "block" : "none", width: "100%", height: "100%" }}>
          {overview && overview.nodes.length > 0 && (
            <GraphCanvas
              graph={overview}
              density="overview"
              variant={variant}
              selectedNodeId={selectedId}
              focusNodeId={focusId}
              hoverCardDetail={overviewHoverDetail}
              onNodeClick={overviewNodeClick}
            />
          )}
        </div>
        <div style={{ display: layer === "book" ? "block" : "none", width: "100%", height: "100%" }}>
          {drillData && drillData.nodes.length > 0 && (
            <GraphCanvas
              graph={drillData}
              density="book"
              variant={variant}
              selectedNodeId={selectedId}
              focusNodeId={focusId}
              hoverCardDetail={bookHoverDetail}
              onNodeClick={bookNodeClick}
            />
          )}
          {layer === "book" && drillSlug?.startsWith("cloud:") && (
            <div className="kg-empty">
              云端书目的图谱在云端网站展示，本地客户端只展示本机拆书图谱。
              <a href={knowledgeGraphLink(drillSlug)} target="_blank" rel="noreferrer" style={{ marginLeft: 8 }}>前往云端查看</a>
            </div>
          )}
          {layer === "book" && !drillLoading && drillData && drillData.nodes.length === 0 && (
            <div className="kg-empty">这本书的图谱还是空的。</div>
          )}
          {layer === "book" && drillLoading && (
            <div className="dc-loading"><Loader2 size={16} className="spin" />首次加载这本书的图谱…</div>
          )}
        </div>
        {/* 最外层信息卡：作者/流派/设定点选后的关联面板（客户端拼装，零新增接口）。 */}
        {layer === "overview" && overviewInfoId && overview && (() => {
          const node = overview.nodes.find((n) => n.id === overviewInfoId);
          if (!node) return null;
          const linked = overview.edges
            .filter((e) => e.source === overviewInfoId || e.target === overviewInfoId)
            .map((e) => overview.nodes.find((n) => n.id === (e.source === overviewInfoId ? e.target : e.source)))
            .filter(Boolean) as ReadonlyArray<{ id: string; label: string; kind: string }>;
          return (
            <div className="kg-info">
              <div className="kg-info-title">{node.label}</div>
              <div className="kg-info-meta">{node.kind} · 关联 {linked.length} 项</div>
              {linked.slice(0, 12).map((n) => (
                <button key={n.id} type="button" className="kg-info-link" disabled={n.kind !== "Book"} onClick={() => openBook(n.id)}>
                  {n.label}
                </button>
              ))}
              {linked.length > 12 && <div className="kg-info-more">…</div>}
            </div>
          );
        })()}
        {dossierEntity && (
          <EntityDossierModal
            slug={drillSlug!}
            entityId={dossierEntity.entityId}
            name={dossierEntity.name}
            onClose={() => setDossierEntity(null)}
          />
        )}
      </div>
    </div>
  );
}
