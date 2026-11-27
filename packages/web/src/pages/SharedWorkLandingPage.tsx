import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useLocation, useParams } from "react-router-dom";
import { ArrowDown, ArrowUpRight, X } from "lucide-react";
import { Button, ButtonLink } from "../components/ui/Button";
import { WorkShareGraph } from "../components/WorkShareGraph";
import { resolveShareLandingTemplate } from "../lib/share-landing";
import { fallbackCoverArt } from "../lib/fallback-cover";
import { fetchDeconShare, fetchShareBook, fetchWorkShareAssets, fetchWorkShareDossier, fetchWorkShareGraph,
  type DeconShareMeta, type ShareBookMeta, type WorkShareSource, type WorkShareGraph as GraphData,
  type WorkShareAssetPage, type WorkShareDossier } from "../lib/api";
import "./SharedWorkLandingPage.css";

const art = "/share/story-world.png";
const errorText = (e: unknown) => e instanceof Error ? e.message : "资料暂时读取失败，请重试。";
const num = (n: number) => n.toLocaleString("zh-CN");

export function SharedDeconstructionLandingPage() { return <SharedWorkLandingPage source="decon" />; }
export function SharedBookLandingPage() { return <SharedWorkLandingPage source="book" />; }

function Dossier({ dossier }: { dossier: WorkShareDossier }) {
  return <div className="dossier-layout">
    <aside className="character-aside"><div className="portrait identity-card" style={{ "--share-name-length": Math.max(2, dossier.name.length) } as CSSProperties}><small>角色档案</small><b>{dossier.name}</b><span className="character-caption">{dossier.kind}</span></div>
      <div><span className="badge">{dossier.kind}</span><p>{dossier.summary}</p><div className="tags">{dossier.aliases?.map(n => <span className="badge" key={n}>{n}</span>)}</div></div></aside>
    <article><p className="dossier-intro">{dossier.name}：看见一个人的选择，<br />也看见他身后的世界。</p>
      {dossier.highlights.map((h, i) => <p key={i}>{h}</p>)}
      {dossier.sections.map((section, i) => <section key={i} className="profile-section"><h3>{section.title}</h3><dl className="dossier-fields">
        {section.fields.map((field, j) => <div className="field" key={j}><dt>{field.label}</dt><dd>{field.value}</dd></div>)}
      </dl></section>)}
      {dossier.structure && <section className="profile-section"><h3>{dossier.structure.title}</h3><dl>{[...dossier.structure.above, ...dossier.structure.below].map((tier, i) => <div className="field" key={i}><dt>{tier.label}</dt><dd>{tier.nodes.map(n => `${n.name}${n.role ? ` · ${n.role}` : ""}`).join("、")}</dd></div>)}</dl></section>}
      {!!dossier.relations.length && <section className="profile-section"><h3>人物与世界的联系</h3>{dossier.relations.map((r, i) => <div className="field" key={i}><dt>{r.name}</dt><dd><b>{r.category}{r.labels?.length ? ` · ${r.labels.join("、")}` : ""}</b>{[...(r.evidence ?? []), ...(r.events ?? [])].map((s, j) => <p key={j}>{s}</p>)}</dd></div>)}{dossier.relationsTruncated && <p className="dossier-source">关系数量较多，当前展示前 600 条关系记录。</p>}</section>}
      {!!dossier.chapters?.length && <details><summary>出处与章节 · {dossier.chapters.length} 条</summary>{dossier.chapters.map((c, i) => <article key={i}><h3>第 {c.chapter} 章 · {c.title}</h3><p>{c.text}</p></article>)}{dossier.chaptersTruncated && <p>当前展示前 200 条章节记录。</p>}</details>}
      <p className="dossier-source">来自这部作品已保存的档案。所有现有档案字段完整展示，未补写缺失设定。</p>
    </article>
  </div>;
}

function AssetShelf({ source, token, kind, label }: { source: WorkShareSource; token: string; kind: string; label: string }) {
  const [page, setPage] = useState<WorkShareAssetPage | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  async function load(offset = 0) {
    setBusy(true); setError("");
    try { const next = await fetchWorkShareAssets(source, token, kind, offset); setPage(old => ({ ...next, items: offset ? [...(old?.items ?? []), ...next.items] : next.items })); }
    catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return <details onToggle={e => { if (e.currentTarget.open && !page && !busy) void load(); }}><summary>{label}</summary>
    {page?.items.map((item, i) => <article className="asset-item" key={`${item.id}-${i}`}><h3>{item.name}</h3><p>{item.summary}</p><dl>{item.fields.map((f, j) => <div className="field" key={j}><dt>{f.label}</dt><dd>{f.value}</dd></div>)}</dl></article>)}
    {error && <p role="alert">{error} <Button onClick={() => void load(page?.items.length ?? 0)}>重试</Button></p>}
    {busy && <p role="status">正在读取资料…</p>}
    {page && !page.total && <p>这类资料还没有整理完成。</p>}
    {page && page.items.length < page.total && <Button disabled={busy} onClick={() => void load(page.items.length)}>继续阅读（{page.items.length}/{page.total}）</Button>}
  </details>;
}

function SharedWorkLandingPage({ source }: { source: WorkShareSource }) {
  const { token = "" } = useParams(), { search } = useLocation();
  const style = resolveShareLandingTemplate(search, token), book = source === "book";
  const [meta, setMeta] = useState<DeconShareMeta | ShareBookMeta | null>(null), [error, setError] = useState(""), [revision, setRevision] = useState(0);
  const [graph, setGraph] = useState<GraphData | null>(null), [graphError, setGraphError] = useState("");
  const [characters, setCharacters] = useState<WorkShareAssetPage | null>(null), [characterError, setCharacterError] = useState("");
  const [dossier, setDossier] = useState<WorkShareDossier | null>(null), [dossierError, setDossierError] = useState(""), [selected, setSelected] = useState("");
  const [dossierRevision, setDossierRevision] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false), [zoom, setZoom] = useState(1);
  const graphDialog = useRef<HTMLDialogElement>(null);
  const deconMeta = !book ? meta as DeconShareMeta | null : null;
  const bookMeta = book ? meta as ShareBookMeta | null : null;
  const characterKind = deconMeta?.categories.find(c => /character|角色|人物/i.test(`${c.kind} ${c.label}`))?.kind;

  useEffect(() => {
    let active = true;
    setMeta(null); setError(""); setGraph(null); setGraphError(""); setCharacters(null); setCharacterError(""); setSelected(""); setDossier(null);
    (book ? fetchShareBook(token) : fetchDeconShare(token)).then(m => { if (active) setMeta(m); }).catch(e => { if (active) setError(errorText(e)); });
    fetchWorkShareGraph(source, token).then(g => { if (active) setGraph(g); }).catch(e => { if (active) setGraphError(errorText(e)); });
    return () => { active = false; };
  }, [source, token, book, revision]);
  useEffect(() => {
    if (!meta || (!book && !characterKind)) return;
    let active = true;
    fetchWorkShareAssets(source, token, characterKind ?? "characters").then(p => {
      if (!active) return;
      setCharacters(p); setSelected(p.items[0]?.entityId ?? "");
    }).catch(e => { if (active) setCharacterError(errorText(e)); });
    return () => { active = false; };
  }, [meta, source, token, book, characterKind]);
  useEffect(() => {
    setDossier(null); setDossierError("");
    if (!selected) return;
    let active = true;
    fetchWorkShareDossier(source, token, selected).then(d => { if (active) setDossier(d); }).catch(e => { if (active) setDossierError(errorText(e)); });
    return () => { active = false; };
  }, [source, token, selected, dossierRevision]);
  useEffect(() => { if (!meta) return; const old = document.title; document.title = `${meta.title} · ${book ? "原创作品" : "拆书作品"} · 焚诀`; return () => { document.title = old; }; }, [meta, book]);

  const cta = book ? "开始我的创作" : "我也来拆一本";
  const destination = `${book ? "/create" : "/deconstruction"}?from=work-share&source=${source}&template=${style}`;
  const action = <ButtonLink className="action" variant="primary" href={destination}>{cta}<ArrowUpRight size={16} aria-hidden="true" /></ButtonLink>;
  const brand = <a className="brand" href="/site"><img src="/skoob-logo.svg" alt="" /><span>焚诀</span><small>让故事生长</small></a>;
  if (!meta) return <main className="work-share-page" data-style={style}><div className="wrap share-state">{brand}<h1>{error ? "这份作品暂时无法打开" : "正在翻开这份作品…"}</h1><p role={error ? "alert" : "status"}>{error || "正在读取作品与创作成果。"}</p><div className="actions">{error && <Button onClick={() => setRevision(r => r + 1)}>重试</Button>}<ButtonLink href="/site">认识焚诀</ButtonLink></div></div></main>;
  const stats = bookMeta ? [
    { label: "已完成章节", count: bookMeta.chaptersWritten }, { label: "创作字数", count: bookMeta.totalWords },
    { label: "设定智能体", count: bookMeta.agentCount }, { label: "目标章节", count: bookMeta.targetChapters },
  ] : (["entity:Character", "outlines", "cycles", "chapters"].map(kind => deconMeta?.categories.find(c => c.kind === kind)).filter((c): c is NonNullable<typeof c> => !!c));
  const title = meta.title;
  /* 书封位无真封面时落统一兜底引擎；页面已自叠竖排书名（cover-title），兜底出无字画防双书名 */
  const fallbackArt = fallbackCoverArt(title);
  const lead = dossier ?? characters?.items[0];
  const openGraph = () => { setZoom(1); graphDialog.current?.showModal(); };
  const graphVisual = graph?.nodes.length ? <WorkShareGraph graph={graph} /> : <p className="graph-empty">{graphError || (graph ? "这部作品暂未生成关系图谱。" : "正在展开世界图谱…")}</p>;
  const copy = <div className="hero-copy"><div className="context">{book ? "原创作品 · 在焚诀，写下自己的世界" : "拆书作品 · 用焚诀，读懂故事的来处"}</div>
    <h1>{title}<span className="secondary-line">{book ? "一个故事，一个新世界。" : "故事之下，另有天地。"}</span></h1>
    <p className="intro">{deconMeta?.summary || (book ? `${bookMeta?.genre ? `${bookMeta.genre} · ` : ""}从一个念头，到人物、世界与章节。这里记录着这部作品一点点长成的模样。` : "人物、势力、伏笔与叙事骨架。把一本书里值得反复琢磨的写法，慢慢看清。")}</p>
    <div className="actions"><ButtonLink className="action" variant="primary" href={book ? "#dossier" : "#world"}>{book ? "走进这部作品" : "翻开这份拆解"}<ArrowDown size={16} aria-hidden="true" /></ButtonLink><a className="text-link" href="#dossier">{lead ? `先认识${lead.name}` : "看看人物档案"}<ArrowUpRight size={16} aria-hidden="true" /></a></div>
    <p className="hero-proof">{stats.map(s => <span key={s.label}>{num(s.count)} {s.label}</span>)}</p>
    <div className="byline"><span className="avatar">{(meta.creatorName || "创").slice(0, 1)}</span><span>{meta.creatorName || "创作者"} · {book ? "创作分享" : "拆解分享"}{deconMeta?.author && ` · 原作：${deconMeta.author}`}</span></div>
  </div>;
  const world = <section id="world" className="section wrap"><div className="section-heading"><h2>人、事、物，<br />终于连成了一个世界。</h2><p>从一个人物出发，看到他与势力、地点、物品的联系。故事里的千头万绪，在这里有了全貌。</p></div>
    <div className="graph-frame"><div className="graph-top"><span>《{title}》· 世界关系图谱</span><div className="legend"><span>角色</span><span>势力 / 地点</span><span>其他设定</span></div></div><div className="graph-surface">{graphVisual}</div>
      <div className="graph-bottom"><span>{graph ? `${num(graph.nodes.length)} 个节点 · ${num(graph.edges.length)} 条关系 · 本书实体全景` : graphError ? "图谱暂不可用" : "正在读取本书图谱"}</span>{graphError ? <Button className="graph-control" onClick={() => setRevision(r => r + 1)}>重新读取</Button> : <Button className="graph-control" disabled={!graph?.nodes.length} onClick={openGraph}>放大看图谱 <ArrowUpRight size={14} /></Button>}</div></div>
  </section>;
  const dossierSection = <section id="dossier" className="section dossier-section wrap"><div className="section-heading"><h2>他不止是一个名字。</h2><p>经历、动机、能力与关系，<br />一起组成一个能被读懂的角色。</p></div>
    <details className="other-characters"><summary>继续认识其他角色 · {characters?.total ?? 0} 位</summary>
    {characters && characters.items.length > 1 && <div className="character-picker" aria-label="选择角色">{characters.items.filter(c => c.entityId).map(c => <Button key={c.id} aria-pressed={selected === c.entityId} variant={selected === c.entityId ? "primary" : "secondary"} onClick={() => setSelected(c.entityId!)}>{c.name}</Button>)}</div>}
    {characters && characters.items.length < characters.total && <Button disabled={loadingMore} onClick={async () => {
      setLoadingMore(true); setCharacterError("");
      try { const p = await fetchWorkShareAssets(source, token, characterKind ?? "characters", characters.items.length); setCharacters(old => old ? { ...p, items: [...old.items, ...p.items] } : p); }
      catch (e) { setCharacterError(errorText(e)); } finally { setLoadingMore(false); }
    }}>{loadingMore ? "正在读取…" : `更多角色（${characters.items.length}/${characters.total}）`}</Button>}
    </details>
    {characterError && <p role="alert">{characterError}<Button onClick={() => setRevision(r => r + 1)}>重试</Button></p>}
    {dossier ? <Dossier dossier={dossier} /> : <div className="empty-profile"><p role="status">{dossierError || (selected ? "正在展开完整档案…" : characters?.items.length ? "本书暂无可展开的角色档案。" : (!book && !characterKind) || characters ? "这部作品还没有已保存的角色档案。" : "正在读取人物档案…")}</p>{dossierError && <Button onClick={() => setDossierRevision(r => r + 1)}>重新读取</Button>}</div>}
  </section>;
  return <div className="work-share-page" data-style={style}>
    <a href="#work-content" className="skip">跳到作品内容</a><main id="work-content"><div className="top-shell"><header className="nav wrap">{brand}<nav className="navlinks" aria-label="作品导航"><a href="#world">作品全貌</a><a href="#dossier">人物档案</a><a href="#product">认识焚诀</a>{action}</nav></header>
      {style === "a" ? <div className="hero hero-a wrap">{copy}<div className="hero-art"><span className="orbit-caption">一本书，展开一个世界</span><div className="book-cover"><img className="cover-art" src={bookMeta?.coverUrl || fallbackArt} alt={bookMeta?.coverUrl ? `${title}封面` : "兜底封面画意"} onError={e => { e.currentTarget.src = fallbackArt; }} /><div className="cover-title">{title}</div><span className="cover-caption">{book ? "原创故事" : "拆书手记"} · 焚诀</span></div><div className="floating-note"><header><strong>{lead?.name || "故事里的世界"}</strong><span className="badge">{lead ? "人物档案" : "作品分享"}</span></header><p>{lead?.summary || "人物、世界与故事，都从这里展开。"}</p>{graph?.nodes.length ? <div className="mini-network">{graphVisual}</div> : null}</div></div></div>
        : style === "b" ? <div className="hero hero-b wrap"><div className="graph-stage">{graphVisual}</div>{copy}<div className="atlas-corner"><span>一个名字，连着一整个故事。<br />{graph ? `${num(graph.nodes.length)} 个真实节点` : "本书世界图谱"}</span><Button className="graph-control" onClick={openGraph} disabled={!graph?.nodes.length}>展开图谱 <ArrowUpRight size={14} /></Button></div></div>
        : <><div className="hero hero-c"><img className="scene" src={art} alt="古城、孤舟与落日组成的水墨世界" />{copy}</div><nav className="contents-bar wrap" aria-label="阅读目录"><a href="#dossier"><span>走近人物</span>角色档案 ↘</a><a href="#world"><span>看见全貌</span>世界图谱 ↘</a><a href="#craft"><span>翻开作品</span>创作成果 ↘</a><a href="#product">用焚诀创作 ↗</a></nav></>}
      <div className="stats wrap" data-count={stats.length}>{stats.map(s => <div className="stat" key={s.label}><b>{num(s.count)}</b><span>{s.label}</span></div>)}</div></div>
      {style === "a" ? <>{world}{dossierSection}</> : <>{dossierSection}{world}</>}
      <section className="craft" id="craft"><div className="wrap craft-layout"><div className="craft-intro"><h2>{book ? <>让一个念头，<br />真正长成一本书。</> : <>好看的背后，<br />有值得看懂的写法。</>}</h2><p>{book ? "人物、世界、大纲与章节，在一次次确认中慢慢成形。" : "从结构、节奏到角色认知，把喜欢变成可以琢磨的经验。"}</p><a className="text-link" href="#product">看看焚诀是怎样做到的 <ArrowUpRight size={14} /></a></div><div className="craft-rows">{stats.map(s => <article className="craft-row" key={s.label}><b>{num(s.count)}</b><div><h3>{s.label}</h3><p>来自《{title}》当前已保存的作品记录。</p></div></article>)}</div></div>
        {deconMeta && <div className="wrap asset-shelf"><h3>继续翻阅拆解成果</h3>{deconMeta.categories.map(c => <AssetShelf key={`${token}-${c.kind}`} source={source} token={token} kind={c.kind} label={`${c.label} · ${num(c.count)}`} />)}</div>}</section>
      <section id="product" className="section wrap product"><div className="product-intro"><h2>你看到的世界，<br />也可以从你笔下开始。</h2><p>焚诀，把读过的故事沉淀下来，陪你把想写的故事一步步写出来。</p>{action}</div><div className="feature-list">{[["拆", "读懂一本书", "人物、势力、情节与写法，从长篇文本中逐步梳理。"], ["人", "让角色拥有档案", "保留身份、性格、目标与关系，成为创作中的角色智能体。"], ["图", "把世界连起来", "用知识图谱看见关系，在纷繁设定里找到线索。"], ["写", "把灵感写成故事", "从意图与大纲到章节，按阶段创作、检查与确认。"]].map(([mark, name, desc]) => <article key={mark}><span>{mark}</span><h3>{name}</h3><p>{desc}</p></article>)}</div></section>
      <section className="endcap wrap"><div><h2>下一本，轮到你的故事。</h2><p>{book ? "让第一句话，有机会成为一个完整的世界。" : "从你最喜欢的那本书，开始看懂故事。"}</p></div>{action}</section>
    </main><footer className="footer wrap"><div><b>焚诀 Skoob</b> · 小说创作与知识库<br />本页为持链接可读的作品分享。</div><div><a href="/site">认识焚诀</a><br />作品数据来自当前记录 · 水墨场景为品牌氛围插画</div></footer>
    <div className="mobile-cta"><span><b>{book ? "你的故事，也值得被看见" : "喜欢这份拆解？"}</b>从焚诀，开始自己的作品</span>{action}</div>
    <dialog ref={graphDialog} aria-labelledby="share-graph-title"><div className="dialog-head"><h2 id="share-graph-title">《{title}》世界图谱</h2><Button variant="ghost" onClick={() => graphDialog.current?.close()} aria-label="关闭图谱"><X size={22} /></Button></div><div className="graph-zoom"><label>缩放 <input type="range" min="1" max="3" step="0.5" value={zoom} onChange={e => setZoom(Number(e.target.value))} /></label><span>{Math.round(zoom * 100)}%</span></div><div className="dialog-content">{graph?.nodes.length ? <WorkShareGraph graph={graph} zoom={zoom} /> : graphVisual}</div><p className="dialog-caption">全部 {num(graph?.nodes.length ?? 0)} 个节点 · {num(graph?.edges.length ?? 0)} 条关系。放大后可横向和纵向滚动查看。</p></dialog>
  </div>;
}
