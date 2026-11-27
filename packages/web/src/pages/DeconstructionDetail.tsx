import type { JSX } from 'react';
/**
 * DeconstructionPage —— 拆书流程（七师流水线）
 *
 * 这一页要回答的只有一个问题：**这本书拆到哪了，拆出什么了。**
 *
 * 所以主体不是步骤列表，是**七位师傅**：存 → 测 → 立 → 读 → 并 → 拆 → 验。
 * 每位师傅展开后是两块：
 *
 *   产出   他实际往图谱里放进了什么（22 个智能体、30 条关系边、174/174 章章纲…）
 *   门禁   他那一关的确定性断言过没过，期望多少、实际多少
 *
 * 每个数字都是后端刚从 Postgres 与 Neo4j 里数出来的，不采信任何"步骤自述"。
 * 这个区别不是洁癖：之前有过 353 步全绿、图谱里 0 个实体的实测——
 * 每步都只校验自己的返回值合不合 schema，没有一处在问「东西真的进去了吗」。
 * 现在这一页显示的就是「问出来的答案」。
 *
 *   /deconstruction        全部拆书任务
 *   /deconstruction/:slug  七师轨道 + 逐关产出与门禁
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useFeatureAllowed } from "../hooks/use-features";
import { FeatureGatePage } from "../components/FeatureGate";
import { DeconstructionChapterComparison } from "../components/DeconstructionChapterComparison";
import { DeconstructionContributionActions, DeconstructionPublicSwitch, type PublicationState } from "../components/DeconstructionPublicSwitch";
import { DeconShareButton } from "../components/DeconShareButton";
import { Link, useNavigate } from "react-router-dom";
import { useAgentDestination } from "../hooks/use-agent-destination";
import { destinationPath } from "../lib/agent-navigation";
import {
  ArrowLeft, Loader2, CheckCircle2, Circle, AlertTriangle,
  ShieldCheck, ShieldAlert, RotateCcw, Pause, Play, Wrench,
  BookOpen, Network, Sparkles, Layers, ScrollText, ChevronDown, ChevronRight,
  Send, UserRound, X,
} from "lucide-react";
import {
  fetchDeconstruction, resetDeconstruction, startSourceDeconstruction, fetchJson,
  pauseDeconstruction, resumeDeconstruction, repairDeconstructionChapters, fetchAssetCategories, fetchAssetPage, extractRealmLadder,
  type DeconstructionDetail, type UnavailableChapter,
  type MasterProgress, type MasterProgressState,
  type AssetCategory, type AssetItem,
  askBookKb, fetchCharacterDossier,
  type KbAnswer, type CharacterDossier,
  fetchGraphData, fetchGraphNodeDetail, type GraphData, type GraphNodeDetail,
} from "../lib/api";
import { DeconstructionChat } from "../components/agent/DeconstructionChat";
import { useDeconstructionActivity } from "../hooks/use-deconstruction-activity";
import { BookCover } from "../components/BookCover";
import { useAgentConversation } from "../hooks/use-agent-conversation";
import { DeconstructionLayout } from "../components/agent/DeconstructionLayout";
import { DeconstructionResource, type DeconstructionResourceRef } from "../components/agent/DeconstructionResource";
import { useI18n } from "../i18n";
import { BUILTIN_REL_TYPE_ZH, useRelationTypeLabels } from "../lib/relation-labels";
import { writingKnowledgeLabels } from "../i18n/writing-knowledge";
import { EntityDossierModal } from "../components/EntityDossierModal";
import { StoryEntityCard } from "../components/StoryEntityCard";
import { GraphLegend } from "../components/LiveGraph";
import { GraphCanvas } from "../components/knowledge-graph/GraphCanvas";
import { DeconstructionAssetBody } from "../components/DeconstructionAssetBody";
import { ProfileRegenButton } from "../components/knowledge-graph/ProfileRegenButton";
import { Button, buttonClass } from "../components/ui/Button";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";

/** 七师的流水线口诀，轨道上用——比 id 好认。 */
const MASTER_STEP: Readonly<Record<string, string>> = {
  archivist: "存", cartographer: "测", ontologist: "立",
  chronicler: "读", weaver: "并", loremaster: "拆", auditor: "验",
};

/* ════════════════════════════ 详情：三栏工作台 ════════════════════════════ */

const STATE_TEXT: Record<MasterProgressState, string> = {
  done: "已完成", active: "进行中", pending: "待执行", failed: "卡在这里",
};

/** 样本组 → 左栏资产类别：点了样本就跳到那一类的完整列表。 */
const SAMPLE_TARGET: Readonly<Record<string, string>> = {
  "章纲": "chapters",
  "叙事单元": "cycles",
  "逆向大纲": "outlines",
  "关系网": "relations",
};

/** 「智能体」样本的 kind（中文类型名）→ 左栏资产类别。 */
const ENTITY_KIND_TARGET: Readonly<Record<string, string>> = {
  "角色": "entity:Character", "势力": "entity:Organization", "地图": "entity:Location",
  "器物": "entity:Artifact", "规则": "entity:Rule", "资源": "entity:Resource",
  "事件": "entity:Event",
};

/** 中间舞台上现在摆的是什么。 */
type Stage =
  | { readonly type: "master"; readonly id: string }
  | { readonly type: "asset"; readonly kind: string; readonly label: string }
  /** 知识库问答——与聊天里的 ask_knowledge_base 工具同一份后端。 */
  | { readonly type: "ask"; readonly prefill?: string; readonly nonce?: number }
  /** 图谱总览——这本书拆出来的实体与关系，整张网。 */
  | { readonly type: "graph" }
  /** 角色完整档案页（从角色卡点进来）。 */
  | { readonly type: "dossier"; readonly name: string };

function categoryIcon(kind: string): JSX.Element {
  if (kind === "golden-three") return <Sparkles size={13} />;
  if (kind === "opening") return <Sparkles size={13} />;
  if (kind === "chapters") return <ScrollText size={13} />;
  if (kind === "relations") return <Network size={13} />;
  if (kind === "outlines") return <Sparkles size={13} />;
  if (kind === "cycles") return <Layers size={13} />;
  return <BookOpen size={13} />;
}

export default function DeconstructionDetail({ slug }: { readonly slug: string }) {
  const [identity, setIdentity] = useState(readAuth);
  useEffect(() => {
    const changed = () => setIdentity(readAuth());
    window.addEventListener(AUTH_CHANGED_EVENT, changed);
    window.addEventListener("storage", changed);
    return () => { window.removeEventListener(AUTH_CHANGED_EVENT, changed); window.removeEventListener("storage", changed); };
  }, []);
  return <DeconstructionBookDetail key={`${slug}:${identity?.userId ?? "anonymous"}:${identity?.token ?? ""}`} slug={slug} />;
}

function DeconstructionBookDetail({ slug }: { readonly slug: string }) {
  const navigate = useNavigate();
  const [publication, setPublication] = useState<PublicationState | null>(null);
  const isOwner = publication?.canManage === true && !publication.templateOnly;
  const [view, setView] = useState<(DeconstructionDetail & { activityMessage?: string }) | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [cats, setCats] = useState<ReadonlyArray<AssetCategory>>([]);
  const [error, setError] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage | null>(null);
  const [resource, setResource] = useState<DeconstructionResourceRef | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const stageRail = useRef<HTMLDivElement>(null);
  useEffect(() => setResource(null), [stage]);
  const [pendingAction, setPendingAction] = useState<"pause" | "resume" | "repair" | "restart" | null>(null);
  const busy = pendingAction !== null;
  const [note, setNote] = useState<string | null>(null);
  const [noteIsError, setNoteIsError] = useState(false);
  /** 顶部常驻问答框的输入（回车 → ask stage 自动提问）。 */
  const { t } = useI18n();

  const refresh = useRef<{ pending?: Promise<void>; force: boolean; assets?: string; publicationKey?: string; publicationStage?: string }>({ force: false });
  const load = useCallback((force = false): Promise<void> => {
    const state = refresh.current;
    state.force ||= force;
    if (state.pending) return state.pending;
    const read = async () => {
      do {
        const forced = state.force; state.force = false;
        try {
          const v = await fetchDeconstruction(slug);
          const categories = v.categories ?? await fetchAssetCategories(slug);
          const assets = JSON.stringify([categories, v.masters, v.scopeChapters]);
          if (forced || assets !== state.assets) { setRefreshVersion(n => n + 1); state.assets = assets; }
          setView(v); setCats(categories);
          state.publicationKey = `${v.status}:${v.scopeChapters}:${v.bookChapters}`;
          if (forced || state.publicationStage !== state.publicationKey) {
            const publication = await fetchJson<PublicationState>(`/deconstructions/${encodeURIComponent(slug)}/publication`, { cache: "no-store" });
            setPublication(publication); state.publicationStage = state.publicationKey;
          }
          setError(null);
        } catch (cause) { setError((cause as Error).message); }
      } while (state.force);
    };
    state.pending = read().finally(() => { state.pending = undefined; });
    return state.pending;
  }, [slug]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const recover = () => { void load(true); };
    window.addEventListener("online", recover);
    return () => window.removeEventListener("online", recover);
  }, [load]);

  useEffect(() => {
    if (!view || view.paused || !["pending", "running"].includes(view.status)) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await load();
      if (!cancelled) timer = setTimeout(poll, 5000);
    };
    timer = setTimeout(poll, 5000);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [load, view?.status, view?.paused]);

  /* 默认摆当前这位师傅——用户进来最想看「现在在干什么」。 */
  useEffect(() => {
    if (view && stage === null && view.currentMaster) {
      setStage(view.paused && view.scopeChapters ? { type: "asset", kind: "chapters", label: "章节目录" } : { type: "master", id: view.currentMaster });
    }
  }, [view, stage]);

  const current = view?.masters.find((m) => m.id === view.currentMaster);
  useEffect(() => {
    const rail = stageRail.current;
    if (!rail) return;
    const align = () => {
      const active = rail.querySelector<HTMLElement>(".is-on") ?? rail.querySelector<HTMLElement>(".is-active");
      if (active) rail.scrollLeft = active.offsetLeft;
    };
    align();
    const observer = new ResizeObserver(align);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [view?.currentMaster, stage]);
  /** 执行活动流：SSE 广播订阅（无轮询）。每个事件重拉视图——快照、进度条、
   * 执行中/已暂停/已完成状态随之同步；滚动执行行直接由事件渲染。 */
  const activity = useDeconstructionActivity(isOwner ? slug : undefined, () => { void load(true); void conversation.refresh(); }, isOwner ? view?.execution : undefined);
  const conversation = useAgentConversation({session:isOwner ? {kind:"source",sourceId:slug} : {kind:"session",sessionId:null},
    interactionKey:view ? `${view.status}:${view.paused}:${view.currentMaster}:${view.stageDone}` : undefined,onProgress:reason => { if (reason !== "restored") void load(true); },
    operationActivity:busy ? {running:true,message:"正在提交拆书操作"} : undefined,
    activity:view ? {running:view.status==="running"&&!view.paused,
      message:view.paused ? "拆书已暂停，已有成果保留" : view.status==="failed" ? "本段拆解中断，已有章纲和骨架可继续查看" : view.status==="ready" ? "拆书已完成，全部成果已保存"
        : `${(["chronicler","weaver"].includes(view.currentMaster || "") ? view.activityMessage : undefined) || current?.duty || "正在准备拆书"}${view.currentMaster === "chronicler" && view.stageTotal ? ` · ${view.stageDone}/${view.stageTotal} 章` : ""}`} : undefined});
  useAgentDestination({ sessionId: conversation.sessionId, state: conversation.state, connection: conversation.connection,
    restoreHistory: true, accept: destination => destination.kind === "deconstruction" && destination.sourceId !== slug,
    onDestination: (_callId, destination) => { navigate(destinationPath(destination)); } });
  const act = async (what: "restart") => {
    setPendingAction(what); setNote(null); setNoteIsError(false);
    try {
      const out = await resetDeconstruction(slug, true);
      if (!out.ok) { setNote(out.reason); setNoteIsError(true); return; }
      await startSourceDeconstruction({ sourceId: slug });
      await load(true);
      await conversation.refresh();
    } catch (e: unknown) {
      setNote((e as Error).message); setNoteIsError(true);
    } finally { setPendingAction(null); }
  };
  // 任务按钮由回读事实决定；提交中只禁用操作，不长期覆盖后端暂停／完成状态。
  const pauseRun = async () => {
    setPendingAction("pause"); setNote(null); setNoteIsError(false);
    try {
      await pauseDeconstruction(slug);
      await load(true);
      await conversation.refresh();
    } catch (e: unknown) { setNote((e as Error).message); setNoteIsError(true); }
    finally { setPendingAction(null); }
  };
  const resumeRun = async (remaining: boolean) => {
    setPendingAction("resume"); setNote(null); setNoteIsError(false);
    try {
      await resumeDeconstruction(slug, remaining ? { remaining: true } : undefined);
      await load(true);
      await conversation.refresh();
    } catch (e: unknown) { setNote((e as Error).message); setNoteIsError(true); }
    finally { setPendingAction(null); }
  };
  const repair = async () => {
    setPendingAction("repair"); setNote(null); setNoteIsError(false);
    try {
      const ticket = await repairDeconstructionChapters(slug);
      if (!ticket.started) setNote(ticket.message);
      await load(true);
      await conversation.refresh();
    } catch (e: unknown) { setNote((e as Error).message); setNoteIsError(true); }
    finally { setPendingAction(null); }
  };
  const missing: ReadonlyArray<UnavailableChapter> = view?.unavailableChapters ?? [];
  const repairable = missing.filter((chapter) => chapter.kind !== "permanent");
  const permanentMissing = missing.filter((chapter) => chapter.kind === "permanent");

  if (error && !view) {
    return (
      <div className="dcw">
        <header className="dcw-top">
          <Link to="/deconstruction" className="dc-back"><ArrowLeft size={16} />{t("deconstruction.all_tasks")}</Link>
        </header>
        <div className="dc-error" role="alert" style={{ margin: 24 }}><AlertTriangle size={16} />{error} <Button size="sm" variant="ghost" onClick={() => void load(true)}>重新读取</Button></div>
      </div>
    );
  }
  if (!view) {
    return <div className="dcw"><div className="dc-loading"><Loader2 size={18} className="spin" />{t("common.loading")}</div></div>;
  }

  const done = view.masters.filter((m) => m.state === "done").length;
  const stopping = pendingAction === "pause" || conversation.interaction?.snapshot.status === "stopping";
  const taskRunning = conversation.interaction?.snapshot.running ?? (view.status === "running" && !view.paused);

  /* 按后端给的 group 归拢，保持后端声明的顺序——顺序本身有意义：
     故事骨架在前（读者先关心这本书讲什么），章节在后。 */
  const groups: ReadonlyArray<readonly [string, ReadonlyArray<AssetCategory>]> = (() => {
    const map = new Map<string, AssetCategory[]>();
    for (const c of cats) {
      const list = map.get(c.group) ?? [];
      list.push(c);
      map.set(c.group, list);
    }
    return [...map.entries()];
  })();

  return (
    /* 图谱页整页一种底色（is-graph 时左栏融入 --bg，不再白/米黄撞色） */
    <div className={`dcw${stage?.type === "graph" ? " is-graph" : ""}`}>
      <header className="dcw-top dcw-book-header">
        <Link to="/deconstruction" className="dc-back" aria-label="返回我的拆书"><ArrowLeft size={18} /></Link>
        <BookCover title={view.title} bare className="dcw-book-cover" />
        <div className="dcw-book-identity">
          <div className="dcw-book-heading"><h1 title={view.title}>{view.title}</h1><span className="dcw-book-state">{view.originRemoved ? "资产来源" : stopping ? "正在暂停" : taskRunning ? "拆解中" : view.status === "ready" ? "已拆完" : view.status === "failed" ? "拆解中断" : view.paused ? "已暂停" : "拆解中"}</span>
            {isOwner && conversation.original && <Button size="sm" variant="ghost" className="dcw-book-original" title={conversation.original.filename}
              aria-label={`查看原文：${conversation.original.filename}`}
              onClick={() => { const original = conversation.original!; setResource({ sessionId: original.sessionId, kind: "attachment", resource: {
                id: original.ref.id, revision: original.ref.revision, filename: original.filename, encoding: original.encoding,
              } }); }}><BookOpen size={14} /><span>{conversation.original.filename}</span></Button>}</div>
          {!view.originRemoved && <div className="dcw-book-meta">
            <div className="dcw-book-progress">
              <span className="dcw-book-sub">{view.scopeChapters !== null && (view.bookChapters ?? 0) > 0 ? <><span className="dcw-scope-label">处理范围 </span>{view.scopeChapters}/{view.bookChapters} 章</> : "处理范围待获取"}</span>
              {view.scopeChapters !== null && (view.bookChapters ?? 0) > 0 && <>
                <div className="dcw-bar" role="progressbar" aria-label="拆书章节处理范围" aria-valuemin={0} aria-valuemax={view.bookChapters!} aria-valuenow={view.scopeChapters}>
                  <i style={{ width: `${Math.min(100, Math.max(0, view.scopeChapters / view.bookChapters! * 100))}%` }} />
                </div><span>{Math.round(view.scopeChapters / view.bookChapters! * 1000) / 10}%</span>
              </>}
            </div>
            {isOwner && view.usageTokens > 0 && <div className="dcw-book-usage">累计已记账 {view.usageTokens.toLocaleString()} tokens{view.usageCostUsd > 0 && ` · $${view.usageCostUsd.toFixed(4)}`}</div>}
          </div>}
          {view.originRemoved && <p className="dcw-source-note" title="原任务已删除，已沉淀资产仍可查阅；这些资产不代表全书已拆完。">原任务已删除，已沉淀资产仍可查阅；这些资产不代表全书已拆完。</p>}
          <nav className="dcw-stage-rail" aria-label="拆书处理阶段">
            <div className="dcw-rail" ref={stageRail}>
              {view.masters.map((m, i) => <button key={m.id}
                className={`dcw-rail-item is-${m.state}${stage?.type === "master" && stage.id === m.id ? " is-on" : ""}`}
                onClick={() => setStage({ type: "master", id: m.id })} title={`${m.name}：${m.duty}`}>
                <span className="dcw-rail-no">{m.state === "done" ? <CheckCircle2 size={11} /> : m.state === "failed" ? <AlertTriangle size={11} /> : m.state === "active" ? view.paused ? <Pause size={11} /> : <Loader2 size={11} className="spin" /> : i + 1}</span>{m.name}
              </button>)}
            </div>
            {!view.originRemoved && view.masters.length > 0 && <span className="dcw-count">阶段 {done}/{view.masters.length}</span>}
          </nav>
        </div>
        <div className="dcw-book-tools">
          <div className="dcw-book-layout" ref={setToolbarTarget} />
        </div>
      </header>
      {error && <p className="dcw-refresh-error" role="alert">{error} <Button size="sm" variant="ghost" onClick={() => void load(true)}>重新读取</Button></p>}
      <DeconstructionLayout contentKey={resource ?? stage} toolbarTarget={toolbarTarget}>
        {/* ── 左栏：小说要素 ──
             这里不列七位师傅：师傅是我们的流水线机器，已经在顶部轨道上。
             用户打开这一页想看的是**小说本身有什么**。 */}
        <aside className="dcw-side">
          {/* 云端贡献动作：这本书的成果上传/导出。属主且拆完才可见，跟公开开关解耦。 */}
          {publication?.canManage && (publication.bounty || publication.reward) && <DeconstructionPublicSwitch slug={slug} publication={publication} onChange={setPublication} />}
          {isOwner && publication?.canPublish && publication.cloudUploadAvailable && (
            <DeconstructionContributionActions slug={slug} />
          )}

          {/* 分享：免登录只读链接 + 海报（属主可用，拆完才有东西可看）。 */}
          {isOwner && view.status === "ready" && (
            <DeconShareButton slug={slug} title={view.title} />
          )}

          {/* 图谱总览——拆出来的实体与关系网整张铺开，放在资产列表之上。 */}
          <button
            className={`dcw-item dcw-graph-entry${stage?.type === "graph" ? " is-on" : ""}`}
            onClick={() => setStage({ type: "graph" })}
          >
            <span className="dcw-item-name"><Network size={13} /> 图谱总览</span>
            <span className="dcw-item-count">可视化</span>
          </button>

          {groups.map(([group, list]) => (
            <div key={group}>
              <div className="dcw-group">{group}</div>
              {list.map((cat) => (
                <button
                  key={cat.kind}
                  className={`dcw-item${stage?.type === "asset" && stage.kind === cat.kind ? " is-on" : ""}${cat.count === 0 ? " is-empty" : ""}`}
                  onClick={() => setStage({ type: "asset", kind: cat.kind, label: cat.label })}
                  title={cat.hint}
                >
                  <span className="dcw-item-name">{cat.label}</span>
                  <span className="dcw-item-count">
                    {cat.count > 0 ? cat.count : "待产出"}
                  </span>
                </button>
              ))}
            </div>
          ))}
        </aside>

        {/* ── 中栏：舞台 ── */}
        <main className={`dcw-stage dcw-stage-workspace${stage?.type === "graph" ? " is-graph" : ""}`}>
          <div className="dcw-stage-content" hidden={!!resource}>
          {stage?.type === "ask"
            ? <AskStage slug={slug} prefill={stage.prefill} nonce={stage.nonce} />
            : stage?.type === "graph"
              ? <GraphStage slug={slug} />
              : stage?.type === "dossier"
              ? <DossierStage slug={slug} name={stage.name} onBack={() => setStage({ type: "asset", kind: "entity:Character", label: "角色智能体" })} />
              : stage?.type === "asset"
                ? <AssetStage
                    slug={slug} kind={stage.kind} label={stage.label} refreshVersion={refreshVersion} canReadOriginal={isOwner}
                    onAssetsChanged={() => { void load(true); }}
                    onOpenDossier={stage.kind.startsWith("entity:")
                      ? (name) => setStage({ type: "dossier", name })
                      : undefined}
                  />
                : <MasterStage
                    master={view.masters.find((m) => m.id === (stage?.type === "master" ? stage.id : "")) ?? null}
                    onOpenAsset={(kind) => {
                      const cat = cats.find((c) => c.kind === kind);
                      if (cat) setStage({ type: "asset", kind: cat.kind, label: cat.label });
                    }}
                    onOpenDossier={(name) => setStage({ type: "dossier", name })}
                  />}
          </div>
          {resource && <div className="dcw-stage-content"><DeconstructionResource key={`${resource.sessionId}:${resource.kind}:${resource.resource.id}:${resource.resource.revision}`}
            selection={resource} onClose={() => setResource(null)} /></div>}
        </main>
        {isOwner ? <DeconstructionChat conversation={conversation} sourceId={slug} title={view.title} activityLog={activity.log} execution={activity.execution} taskRunning={taskRunning || stopping} onProgress={() => { void load(true); }} onOpenResource={setResource}
        failureDetail={view.execution?.id === activity.execution?.id && activity.execution?.status === "failed" ? view.failedReason ?? undefined : undefined}
        commandActionsOwned
        interactionNotice={<>
          {view.status === "failed" && !activity.execution && <details><summary>拆书失败详情</summary><p className="dcw-operation-error" role="alert">{view.failedReason || "本段拆解中断，已有成果保留"}</p></details>}
          {view.status === "ready" && (view.expertsState === "pending" || view.worldviewState === "pending") && <p className="dcw-note">{view.expertsState === "pending" ? "部分专家档案待补充，已拆资产可继续使用。" : ""}{view.worldviewState === "pending" ? "世界观总纲待补充，章节与设定已保留。" : ""}</p>}
          {note && <p className={`dcw-note${noteIsError ? " dcw-operation-error" : ""}`} role={noteIsError ? "alert" : "status"}>{note}</p>}
        </>}
        interactionExtra={<div className="dcw-task-actions">
            {(() => {
              const running = taskRunning;
              if (running || stopping) return <Button size="sm" variant="primary" disabled={busy || stopping} onClick={() => void pauseRun()}>
                <Pause size={14} />{pendingAction === "pause" || stopping ? "正在暂停…" : "暂停"}
              </Button>;
              if (view.status === "failed") return <Button size="sm" variant="primary" disabled={busy} onClick={() => void resumeRun(false)} title="从失败的那一关接着跑，已完成的不重做">
                <RotateCcw size={14} />{pendingAction === "resume" ? "正在重试…" : "重试拆书"}
              </Button>;
              if (view.status === "ready") return null;
              return view.scopeChapters && (view.bookChapters ?? 0) > view.scopeChapters
                ? <><Button size="sm" variant="primary" disabled={busy} onClick={() => void resumeRun(false)} title="沿用已保存的拆书范围，继续未完成步骤"><Play size={14} />{pendingAction === "resume" ? "正在继续…" : "继续拆"}</Button>
                  <Button size="sm" disabled={busy} onClick={() => void resumeRun(true)} title="把范围续到全本，接着拆完剩余章节">拆完剩余</Button></>
                : <Button size="sm" variant="primary" disabled={busy} onClick={() => void resumeRun(false)}><Play size={14} />{pendingAction === "resume" ? "正在继续…" : "继续拆"}</Button>;
            })()}
            {!(publication?.public && publication.reward) && missing.length > 0 && repairable.length > 0 && <Button size="sm" disabled={busy || conversation.interaction?.snapshot.running} onClick={() => void repair()}
              title={`只补这 ${repairable.length} 个没有章纲的章（${permanentMissing.length} 章原文无实质内容不可补），已有成果不动；不会重跑脉络与档案`}><Wrench size={14} />{pendingAction === "repair" ? "正在提交补拆…" : `补拆 ${repairable.length} 章`}</Button>}
            {view.status === "ready" ? <Link to="/create?intent=deconstruct" className={buttonClass({ size: "sm" })} title="上传书籍开始新任务，已有成果保留">开始新任务</Link>
              : view.status !== "running" && <Button size="sm" disabled={busy || taskRunning || stopping} onClick={() => void act("restart")} title="清空这本书的全部拆解成果，七位师傅从头再跑一遍"><RotateCcw size={14} />{pendingAction === "restart" ? "正在重拆…" : "从头重拆"}</Button>}
        </div>} />
          : <aside className="dcw-chat"><header><strong>{publication ? "公开拆书成果" : "正在核对访问权限"}</strong><p>{publication ? "可浏览本书的章节拆解、故事骨架与设定图谱。" : error ? "权限信息未能读取，可点击重新读取，已有成果保留。" : "正在读取本书的会话与操作权限。"}</p></header></aside>}
      </DeconstructionLayout>
    </div>
  );
}

/** 舞台上摆一位师傅：他在干什么、给你什么、门禁过没过、真实拆出了什么。 */
function MasterStage({ master, onOpenAsset, onOpenDossier }: {
  readonly master: MasterProgress | null;
  /** 样本点跳左栏资产类别（那一类的完整列表）。 */
  readonly onOpenAsset: (kind: string) => void;
  /** 角色样本直接开完整档案。 */
  readonly onOpenDossier: (name: string) => void;
}) {
  if (!master) return <div className="dcw-empty">从左边选一位师傅，或选一类拆出来的东西</div>;
  const reached = master.state !== "pending";
  const passed = master.gates.filter((g) => g.ok).length;

  return (
    <>
      <div className="dcw-stage-head">
        <h2>{master.name}</h2>
        <span className={`dc-step-status is-${master.state}`}>{STATE_TEXT[master.state]}</span>
      </div>
      <p className="dcw-duty">{master.duty}</p>

      {master.delivers.length > 0 && (
        <section className="dcw-block">
          <div className="dcw-block-title">这一关给你什么</div>
          <ul className="dc-delivers">
            {master.delivers.map((d) => <li key={d}><Sparkles size={11} />{d}</li>)}
          </ul>
        </section>
      )}

      {master.produced.length > 0 && (
        <section className="dcw-block">
          <div className="dcw-block-title">实际放进图谱的</div>
          <div className="dc-output">
            {master.produced.map((r) => (
              <div key={r.label} className="dc-output-row">
                <span className="dc-output-key">{r.label}</span>
                <span className="dc-output-val">{r.value}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 真实产出内容：不是「抽出 18 个角色」，是「朱慈、林黛玉…」。
          每条都能点开——角色进完整档案，其余跳左栏对应类别的完整列表。 */}
      {master.samples.length > 0 && (
        <section className="dcw-block">
          <div className="dcw-block-title">真实拆出来的（点开看详情）</div>
          {master.samples.map((g) => (
            <div key={g.group} className="dcw-sample-group">
              <div className="dcw-sample-group-h">
                {g.group}
                <span className="dc-block-count">{g.total > g.items.length ? `共 ${g.total} 条，示例 ${g.items.length} 条` : `共 ${g.total} 条`}</span>
              </div>
              <div className="dc-samples">
                {g.items.map((it, i) => {
                  const target = g.group === "智能体"
                    ? (it.kind ? ENTITY_KIND_TARGET[it.kind] : undefined)
                    : SAMPLE_TARGET[g.group];
                  const body = (
                    <>
                      <div className="dc-sample-head">
                        <span className="dc-sample-name">{it.name}</span>
                        {it.kind && <span className="dc-sample-kind">{it.kind}</span>}
                      </div>
                      {it.detail && <div className="dc-sample-detail">{it.detail}</div>}
                    </>
                  );
                  if (!target) {
                    return <div key={`${it.name}-${i}`} className="dc-sample">{body}</div>;
                  }
                  return (
                    <button
                      key={`${it.name}-${i}`}
                      className="dc-sample is-link"
                      onClick={() => {
                        if (g.group === "智能体" && it.kind === "角色") onOpenDossier(it.name);
                        else onOpenAsset(target);
                      }}
                    >
                      {body}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </section>
      )}

      <section className="dcw-block">
        <div className="dcw-block-title">
          门禁{reached ? ` · ${passed}/${master.gates.length} 通过` : ""}
        </div>
        <div className="dc-gates">
          {master.gates.map((g) => (
            <div key={g.id} className={`dc-gate-row${!reached ? " is-idle" : g.ok ? " is-ok" : g.severity === "hard" ? " is-bad" : " is-warn"}`}>
              {!reached ? <Circle size={12} /> : g.ok ? <ShieldCheck size={12} /> : <ShieldAlert size={12} />}
              <span className="dc-gate-title">{g.title}</span>
              {reached && <span className="dc-gate-nums">期望 {g.expected} · 实际 {g.actual}</span>}
              {g.severity === "soft" && <span className="dc-gate-soft">软</span>}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

/** 舞台上摆一类资产：真正的角色、关系、章纲，可以逐条翻。 */
function AssetStage({ slug, kind, label, onOpenDossier, refreshVersion, canReadOriginal, onAssetsChanged }: {
  readonly canReadOriginal: boolean;
  readonly refreshVersion: number;
  /** 这一类资产在页面上被补出来了（如补提炼境界天梯）：让左栏目录的计数跟着刷新。 */
  readonly onAssetsChanged?: () => void;
  readonly slug: string; readonly kind: string; readonly label: string;
  /** 实体类资产：点「完整档案」进角色档案页。 */
  readonly onOpenDossier?: (name: string) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<ReadonlyArray<AssetItem>>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [modalItem, setModalItem] = useState<AssetItem | null>(null);
  const [reload, setReload] = useState(0);
  const [ladderBusy, setLadderBusy] = useState(false);
  const [ladderError, setLadderError] = useState("");
  const { t, locale } = useI18n();
  // 境界天梯还没提炼 / 上次失败 / 本书无升级线：给「补提炼」（用已拆出的循环跑一次天梯师）。
  // 已有天梯也能重新提炼（拆了更多章节之后，天梯师读到的循环更全）。
  const ladderStatus = kind !== "realm-ladder" ? ""
    : items.length === 1 && items[0]!.kind?.startsWith("realm-ladder:") ? items[0]!.kind.slice("realm-ladder:".length)
    : items.length > 0 ? "ready" : "";
  const isEntity = kind.startsWith("entity:");
  const isCharacter = kind === "entity:Character";

  useEffect(() => {
    setLoading(true);
    setOffset(0);
    setOpenId(null);
    setModalItem(null);
    setItems([]);
    setTotal(0);
  }, [slug, kind]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchAssetPage(slug, kind, offset)
      .then((d) => { if (!cancelled) { setItems(d.items); setTotal(d.total); setReadError(null); } })
      .catch((error: unknown) => { if (!cancelled) setReadError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [slug, kind, offset, refreshVersion, reload]);

  return (
    <>
      <div className="dcw-stage-head">
        <h2>{label}</h2>
        <span className="dcw-total">{total} 条</span>
      </div>

      {loading && <div className="dc-loading"><Loader2 size={16} className="spin" />{t("common.loading")}</div>}
      {readError && <p className="dcw-operation-error" role="alert">{readError} <Button size="sm" variant="ghost" disabled={loading} onClick={() => setReload(n => n + 1)}>重新读取</Button></p>}
      {!loading && !readError && items.length === 0 && (
        <div className="dcw-empty">这一类还没拆出来。</div>
      )}
      {!loading && ladderStatus && (
        <div className="dcw-foot-actions">
          <Button
            disabled={ladderBusy}
            onClick={() => {
              setLadderBusy(true);
              setLadderError("");
              void extractRealmLadder(slug)
                .then(() => { setReload((n) => n + 1); onAssetsChanged?.(); })
                .catch((error: unknown) => setLadderError(error instanceof Error ? error.message : String(error)))
                .finally(() => setLadderBusy(false));
            }}
          >
            {ladderBusy ? <><Loader2 size={14} className="spin" /> 天梯师提炼中…</> : ladderStatus === "none" || ladderStatus === "ready" ? "重新提炼境界天梯" : "补提炼境界天梯"}
          </Button>
          {ladderError && <span role="alert">{ladderError}</span>}
        </div>
      )}

      {isEntity ? (
        /*
         * 实体类：密集小卡片，一行多条。
         * 角色点卡直接进完整档案——左栏点类别、点卡，两次到位（原来是
         * 点类别→展开→点「完整档案」三次）。其他实体点卡弹详情层。
         */
        <div className="dcw-ecards">
          {items.map((item) => (
            <StoryEntityCard
              key={item.id}
              name={item.name}
              summary={item.summary}
              actionLabel={isCharacter ? "完整档案 →" : "详情 →"}
              onOpen={() => {
                if (isCharacter && onOpenDossier) onOpenDossier(item.name);
                else setModalItem(item);
              }}
            />
          ))}
        </div>
      ) : (
      <div className="dcw-cards">
        {items.map((item) => {
          const open = openId === item.id;
          const display = kind === "writing-knowledge" ? writingKnowledgeLabels(item, locale) : item;
          /* 有字段可展开；角色类哪怕档案字段还空着，也能点开进「完整档案」——
             不能因为档案没生成就连门都不给进。 */
          const hasDetail = Boolean(item.fields?.length) || Boolean(onOpenDossier);
          return (
            <div key={item.id} className={`dcw-card${open ? " is-open" : ""}`}>
              <button
                className="dcw-card-head"
                onClick={() => setOpenId(open ? null : item.id)}
                disabled={!hasDetail && !item.summary}
              >
                {hasDetail && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
                <span className="dcw-card-name">{display.name}</span>
                {display.kind && <span className="dcw-card-kind">{display.kind}</span>}
                {hasDetail && <span className="dcw-card-more">{open ? "收起" : "展开"}</span>}
              </button>
              {/* 收起时只露一行摘要；展开后摘要在 fields 里有完整的一条，不重复 */}
              {!open && item.summary && <p className="dcw-card-summary">{item.summary}</p>}
              {/* 汇总表（写法分布、逐章开篇手法）直接铺开，不用再点展开 */}
              <DeconstructionAssetBody item={item} summary={false} />
              {kind === "chapters" && canReadOriginal && <DeconstructionChapterComparison key={`${slug}:${item.id}`} slug={slug} item={item} expanded={open} onExpand={() => setOpenId(item.id)} />}
              {open && hasDetail && (kind !== "chapters" || !canReadOriginal) && (
                <div className="dcw-fields">
                  <DeconstructionAssetBody item={item} summary={false} table={false} fields />
                  {onOpenDossier && (
                    <button className="dcw-dossier-link" onClick={() => onOpenDossier(item.name)}>
                      <UserRound size={13} /> 完整档案：出场轨迹 · 关系网 · 循环 · 伏笔
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}

      {(total > 50 || offset > 0) && <nav aria-label="资产分页" className="dcw-foot-actions">
        <button disabled={offset === 0} onClick={() => { setOpenId(null); setOffset(n => Math.max(0, n - 50)); }}>上一页</button>
        <span>第 {Math.floor(offset / 50) + 1} 页 · 共 {total} 条</span>
        <button disabled={offset + 50 >= total} onClick={() => { setOpenId(null); setOffset(n => n + 50); }}>下一页</button>
      </nav>}

      {modalItem?.entityId && <EntityDossierModal key={modalItem.entityId} slug={slug} entityId={modalItem.entityId} name={modalItem.name} onClose={() => setModalItem(null)} />}

      {total > items.length && (
        <p className="dcw-truncated">只显示前 {items.length} 条，共 {total} 条。</p>
      )}
    </>
  );
}

/* ══════════════ 图谱总览 ══════════════ */

/**
 * 关系类型 → 中文：按名再导出内置兜底，实际展示名走 `useRelationTypeLabels()`。
 *
 * 受控词表已经落库、可以新增，这里再维护一张手抄表必然会过期——
 * 运营加的类型前端不认识，用户看到的就是 `CONTRACTED_WITH` 这种英文编码。
 */
export const REL_TYPE_ZH = BUILTIN_REL_TYPE_ZH;

// 属性表渲染抽到 lib（知识图谱页悬停卡共用）；这里 re-export 保持既有引用不变。
import { payloadEntries } from "../lib/node-payload";
export { payloadEntries };

/**
 * 这本书的图谱整张铺开，全屏占满舞台——实体是点、关系是边。
 *
 * 画布已统一到 GraphCanvas（G6 渲染）：节点从中心散开的
 * 力学动画、红边带关系标签、hover 金描边、选中紫粗描边、滚轮缩放、节点拖拽。
 * 节点颜色与大小 = 图谱里持久化的权重字段（plot_weight，为 0 时后端用
 * appearance_count 兜底），按灰→白→绿→蓝→紫→红→金分档。
 * 点击节点弹浮层档案卡（对齐老前端 ChatGraphPanel）：完整档案（人设/简介/轨迹）、
 * 关联关系、活动时间线直接展示在卡里。
 * 数据走 /tianyan/graph/data/:graphId + /tianyan/graph/node/:graphId/:name，
 * 拆书图谱的 graphId 就是 slug。进入页面时拉取一次，不做定时轮询。
 */
function GraphStage({ slug }: {
  readonly slug: string;
}) {
  const [data, setData] = useState<GraphData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [variant, setVariant] = useState<"2d" | "3d">("2d");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<GraphNodeDetail | null>(null);
  const relZh = useRelationTypeLabels();
  const { t } = useI18n();

  /* 进入图谱页时拉一次就完——不搞定时轮询（容易出问题）。
     想看最新进度，用户切走再切回/刷新页面即可。
     失败显式报错（服务故障≠没数据），不再吞成空图谱误导人。 */
  useEffect(() => {
    let live = true;
    setData(null);
    setSelectedId(null);
    setError(null);
    fetchGraphData(slug)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : "图谱加载失败"); });
    return () => { live = false; };
  }, [slug, revision]);

  const selected = selectedId ? data?.nodes.find((n) => n.id === selectedId) ?? null : null;
  const selectedLabel = selected?.label ?? null;
  const selectedType = selected?.type ?? "";

  /* 选中节点 → 拉完整档案直接展示：
     角色卡走 dossier（14 字段 + 出场轨迹 + 关系网 + 循环 + 伏笔），
     势力/地图等其他节点走图谱节点详情（自身属性 + 出场章节 + 关联关系）。 */
  const [dossier, setDossier] = useState<CharacterDossier | null>(null);
  /* AI 补全成功后 +1 触发档案重拉（补全结果写回图谱，重拉即见）。 */
  const [profileAttempt, setProfileAttempt] = useState(0);
  useEffect(() => {
    setDetail(null);
    setDossier(null);
    if (!selectedLabel) return;
    let live = true;
    if (selectedType === "Character") {
      fetchCharacterDossier(slug, selectedLabel)
        .then((d) => { if (live) setDossier(d); })
        .catch(() => undefined);
    } else {
      fetchGraphNodeDetail(slug, selectedLabel)
        .then((d) => { if (live) setDetail(d); })
        .catch(() => { if (live) setDetail(null); });
    }
    return () => { live = false; };
  }, [slug, selectedLabel, selectedType, profileAttempt]);

  const loading = selected !== null && dossier === null && detail === null;

  return (
    <div className="dcw-graph-page">
      <div className="dcw-stage-head">
        <h2>图谱总览</h2>
        {data && (
          <span className="dcw-total">
            {data.nodes.length} 个节点 · {data.edges.length} 条边 · 颜色=类型 · 大小=权重 · 滚轮缩放 · 点节点看档案
          </span>
        )}
        <button
          type="button"
          onClick={() => setVariant((v) => (v === "2d" ? "3d" : "2d"))}
        style={{ marginLeft: "auto", border: "1px solid var(--line)", borderRadius: 8, background: "transparent", color: "inherit", cursor: "pointer", padding: "3px 10px", fontSize: 12 }}
        >
          {variant === "2d" ? "3D" : "2D"}
        </button>
      </div>
      {!data && !error && <div className="dc-loading"><Loader2 size={16} className="spin" />{t("common.loading")}</div>}
      {error && (
        <div className="dcw-empty" role="alert">
          图谱数据服务暂不可用：{error}
          <button type="button" onClick={() => setRevision((n) => n + 1)} style={{ marginLeft: 8, cursor: "pointer" }}>重试</button>
        </div>
      )}
      {data && data.nodes.length === 0 && (
        <div className="dcw-empty">图谱还是空的——本体师跑完才有节点。</div>
      )}
      {data && data.nodes.length > 0 && (
        <div className="dcw-graph is-full">
          <GraphCanvas
            graph={data}
            variant={variant}
            selectedNodeId={selectedId}
            /* 悬停节点 = 直接触发原有的档案卡管线（角色 dossier / 通用档案），
               与点击同一条路：悬停弹窗打开，移开收起。 */
            onNodeHover={(node) => {
              const id = node ? node.id : null;
              if (id !== selectedId) setSelectedId(id);
            }}
            onNodeClick={(id) => {
              setSelectedId(id === selectedId ? null : id);
            }}
          />
          {/* 节点档案浮层卡：角色卡/势力/地图的完整信息直接展示在卡里 */}
          {selected && (
            <div className="dcw-gpop">
              <div className="dcw-gpop-h">
                <b>{selected.label}</b>
                <span className="dcw-card-kind">
                  {dossier ? dossier.dossier.type : detail?.card?.cardType || selected.type || selected.kind}
                </span>
                <button
                  type="button"
                  className="dcw-gpop-x"
                  onClick={() => setSelectedId(null)}
                  aria-label="关闭"
                >
                  <X size={13} />
                </button>
              </div>
              {loading && <div className="dcw-gpop-loading"><Loader2 size={13} className="spin" /></div>}

              {/* ── 角色卡：完整档案直显 ── */}
              {dossier && (
                <>
                  <div className="dcw-gpop-meta">
                    {dossier.dossier.tier === "major" ? "主要角色" : "配角"} · 权重 {dossier.dossier.plotWeight}
                    {dossier.dossier.firstChapter !== null && ` · 第 ${dossier.dossier.firstChapter} 章登场`}
                    {dossier.dossier.appearanceCount > 0 && ` · 出场 ${dossier.dossier.appearanceCount} 章`}
                  </div>
                  {dossier.dossier.aliases.length > 0 && (
                    <div className="dcw-gpop-meta">别名：{dossier.dossier.aliases.join("、")}</div>
                  )}
                  {dossier.dossier.summary && <p className="dcw-card-summary">{dossier.dossier.summary}</p>}
                  <dl className="dcw-gpop-fields">
                    {([
                      ["性格", dossier.dossier.persona], ["外貌", dossier.dossier.appearance],
                      ["背景", dossier.dossier.bio], ["目标", dossier.dossier.goal],
                      ["冲突", dossier.dossier.conflict], ["能力", dossier.dossier.abilities],
                      ["关系", dossier.dossier.relationships], ["成长弧线", dossier.dossier.growth],
                    ] as ReadonlyArray<readonly [string, string]>)
                      .filter(([, v]) => v)
                      .map(([k, v]) => (
                        <div key={k} className="dcw-gpop-field">
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                  </dl>
                  {dossier.cycles.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">参与循环</div>
                      <p className="dcw-gpop-text">{dossier.cycles.join(" → ")}</p>
                    </div>
                  )}
                  {dossier.relations.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">关系网</div>
                      <div className="dcw-gnode-rels">
                        {dossier.relations.map((r, i) => (
                          <span key={i} className="dcw-cite" title={r.description}>
                            {r.from === dossier.dossier.name ? "→" : "←"} {relZh(r.type)} {r.from === dossier.dossier.name ? r.to : r.from}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {dossier.timeline.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">出场轨迹</div>
                      <div className="dcw-gpop-events">
                        {dossier.timeline.slice(0, 12).map((ch, i) => (
                          <div key={i} className="dcw-gpop-event">
                            <span>第 {ch.chapter} 章 · {ch.chapterTitle}</span>
                            <p>{ch.summary}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {dossier.foreshadows.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">伏笔</div>
                      <div className="dcw-gpop-events">
                        {dossier.foreshadows.map((f, i) => (
                          <div key={i} className="dcw-gpop-event">
                            <span>{f.title} · {f.status === "paid" ? "已回收" : f.status === "partial" ? "部分回收" : "未回收"}</span>
                            <p>{f.setup}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* ── 势力/地图/其他节点：图谱属性 + 出场章节 + 关联关系 ── */}
              {!dossier && detail?.card && (
                <>
                  <ProfileRegenButton graphId={slug} name={detail.card.name} onRegenerated={() => setProfileAttempt((n) => n + 1)} />
                  {detail.card.summary && <p className="dcw-card-summary">{detail.card.summary}</p>}
                  {payloadEntries(detail.card.payload).length > 0 && (
                    <dl className="dcw-gpop-fields">
                      {payloadEntries(detail.card.payload).map(([k, v], i) => (
                        <div key={`${k}-${i}`} className="dcw-gpop-field">
                          <dt>{k}</dt>
                          <dd>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  {detail.chapters.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">出场章节</div>
                      <div className="dcw-gnode-rels">
                        {detail.chapters.map((ch) => (
                          <span key={ch.number} className="dcw-cite">第 {ch.number} 章 {ch.title}</span>
                        ))}
                      </div>
                    </div>
                  )}
                  {detail.relations.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">关联关系</div>
                      <div className="dcw-gnode-rels">
                        {detail.relations.map((r, i) => (
                          <span key={i} className="dcw-cite">
                            {r.direction === "out" ? "→" : "←"} {relZh(r.relation)} {r.target}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {detail.events.length > 0 && (
                    <div className="dcw-gpop-sec">
                      <div className="dcw-gpop-sec-t">活动时间线</div>
                      <div className="dcw-gpop-events">
                        {detail.events.map((ev, i) => (
                          <div key={i} className="dcw-gpop-event">
                            <span>R{ev.round} · {ev.action}</span>
                            <p>{ev.content}</p>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
      {data && data.nodes.length > 0 && <GraphLegend />}
    </div>
  );
}

/* ══════════════ 知识库问答 ══════════════ */

/**
 * 「问这本书」——拆书的终点。
 *
 * 与聊天里的 ask_knowledge_base 工具走同一份后端（kb-service）：
 * 图谱优先取精确事实（发展轨迹、卷循环、伏笔），语义检索只补原文佐证，
 * 答不出来就直说，不编。
 */
function AskStage({ slug, prefill, nonce }: { readonly slug: string; readonly prefill?: string; readonly nonce?: number }) {
  const [question, setQuestion] = useState("");
  const [asking, setAsking] = useState(false);
  const [history, setHistory] = useState<ReadonlyArray<{ q: string; a: KbAnswer | null; err?: string }>>([]);

  const ask = useCallback(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed || asking) return;
    setAsking(true);
    setQuestion("");
    setHistory((h) => [...h, { q: trimmed, a: null }]);
    try {
      const answer = await askBookKb(slug, trimmed);
      setHistory((h) => h.map((row, i) => (i === h.length - 1 ? { q: trimmed, a: answer } : row)));
    } catch (e: unknown) {
      setHistory((h) => h.map((row, i) => (i === h.length - 1 ? { q: trimmed, a: null, err: (e as Error).message } : row)));
    } finally {
      setAsking(false);
    }
  }, [slug, asking]);

  /* 顶部常驻问答框/图谱节点带问题跳过来——落地就问，不让用户再敲一遍。
     去重 key 带 nonce：同一个问题可以再问一次。 */
  const askedPrefillRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${nonce ?? 0}:${prefill ?? ""}`;
    if (prefill && askedPrefillRef.current !== key && !asking) {
      askedPrefillRef.current = key;
      void ask(prefill);
    }
  }, [prefill, nonce, ask, asking]);

  const SUGGESTED = ["主角是谁，他经历了什么", "这本书分几卷，结构是怎样的", "埋了哪些伏笔，收了没有"];

  return (
    <>
      <div className="dcw-stage-head">
        <h2>问这本书</h2>
        <span className="dcw-total">图谱优先 · 带章节引用 · 答不出来会直说</span>
      </div>

      {history.length === 0 && (
        <div className="dcw-ask-suggest">
          {SUGGESTED.map((q) => (
            <button key={q} onClick={() => void ask(q)} disabled={asking}>{q}</button>
          ))}
        </div>
      )}

      <div className="dcw-ask-history">
        {history.map((row, i) => (
          <div key={i} className="dcw-ask-row">
            <div className="dcw-ask-q">{row.q}</div>
            {row.a === null && !row.err && (
              <div className="dc-loading"><Loader2 size={14} className="spin" />查询图谱与索引中…</div>
            )}
            {row.err && <div className="dcw-ask-err"><AlertTriangle size={13} /> {row.err}</div>}
            {row.a && (
              <div className={`dcw-ask-a${row.a.empty ? " is-empty" : ""}`}>
                <div className="dcw-ask-text">{row.a.answer}</div>
                {row.a.citations.length > 0 && (
                  <div className="dcw-ask-cites">
                    {row.a.citations.map((c) => (
                      <span key={c.index} className="dcw-cite" title={c.detail.slice(0, 200)}>
                        [{c.index}] {c.kind}·{c.label.slice(0, 24)}
                        {c.chapterNumber !== undefined ? `（第${c.chapterNumber}章）` : ""}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="dcw-ask-input">
        <input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void ask(question); }}
          placeholder="问点什么：某个角色的发展、某一章讲了什么、伏笔收没收…"
          disabled={asking}
        />
        <button onClick={() => void ask(question)} disabled={asking || !question.trim()}>
          {asking ? <Loader2 size={14} className="spin" /> : <Send size={14} />}
        </button>
      </div>
    </>
  );
}

/* ══════════════ 角色档案页 ══════════════ */

/**
 * 一个角色的完整视图：14 字段档案 + 按章号有序的出场轨迹 + 关系网 +
 * 参与循环 + 相关伏笔。全部图谱结构化查询，没有一个字是检索猜的。
 */
function DossierStage({ slug, name, onBack }: {
  readonly slug: string; readonly name: string; readonly onBack: () => void;
}) {
  const [view, setView] = useState<CharacterDossier | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* AI 补全成功后 +1 触发档案重拉。 */
  const [profileAttempt, setProfileAttempt] = useState(0);

  useEffect(() => {
    setView(null);
    setError(null);
    fetchCharacterDossier(slug, name)
      .then(setView)
      .catch((e: unknown) => setError((e as Error).message));
  }, [slug, name, profileAttempt]);

  if (error) {
    return (
      <>
        <button className="dcw-back" onClick={onBack}><ArrowLeft size={13} /> 返回角色列表</button>
        <div className="dcw-empty">{error}</div>
      </>
    );
  }
  if (!view) return <div className="dc-loading"><Loader2 size={16} className="spin" />组装档案中…</div>;

  const d = view.dossier;
  const PROFILE: ReadonlyArray<readonly [string, string]> = [
    ["性格", d.persona], ["外貌", d.appearance], ["背景", d.bio],
    ["目标", d.goal], ["冲突", d.conflict], ["能力", d.abilities],
    ["关系", d.relationships], ["成长弧线", d.growth],
  ];

  return (
    <>
      <button className="dcw-back" onClick={onBack}><ArrowLeft size={13} /> 返回角色列表</button>
      <div className="dcw-stage-head">
        <h2>{d.name}</h2>
        <span className="dcw-total">
          {d.tier === "major" ? "主要角色" : "配角"} · 权重 {d.plotWeight}
          {d.firstChapter !== null && ` · 第 ${d.firstChapter} 章登场`}
          {d.appearanceCount > 0 && ` · 出场 ${d.appearanceCount} 章`}
        </span>
      </div>
      {d.aliases.length > 0 && <p className="dcw-dossier-alias">别名：{d.aliases.join("、")}</p>}
      {d.summary && <p className="dcw-card-summary">{d.summary}</p>}

      <div className="dcw-fields">
        {PROFILE.filter(([, v]) => v).map(([label, value]) => (
          <div key={label} className="dcw-field">
            <span className="dcw-field-label">{label}</span>
            <span className="dcw-field-value">{value}</span>
          </div>
        ))}
      </div>

      {/* 档案薄（有内容的字段不足 3 个）时的兜底：AI 补全档案，生成一次永久保存。 */}
      {PROFILE.filter(([, v]) => v).length < 3 && (
        <div style={{ marginBottom: 14 }}>
          <ProfileRegenButton graphId={slug} name={d.name} onRegenerated={() => setProfileAttempt((n) => n + 1)} />
        </div>
      )}

      {view.cycles.length > 0 && (
        <div className="dcw-dossier-section">
          <h3>参与循环</h3>
          <p>{view.cycles.join(" → ")}</p>
        </div>
      )}

      {view.relations.length > 0 && (
        <div className="dcw-dossier-section">
          <h3>关系网（{view.relations.length} 条）</h3>
          <div className="dcw-dossier-rels">
            {view.relations.map((r, i) => (
              <span key={i} className="dcw-cite">
                {r.from} —{r.type}→ {r.to}{r.description ? `（${r.description}）` : ""}
              </span>
            ))}
          </div>
        </div>
      )}

      {view.foreshadows.length > 0 && (
        <div className="dcw-dossier-section">
          <h3>身上的伏笔（{view.foreshadows.length} 条）</h3>
          {view.foreshadows.map((f, i) => (
            <div key={i} className="dcw-field">
              <span className="dcw-field-label">{f.title}（{f.status}）</span>
              <span className="dcw-field-value">
                {f.setup}{f.payoff ? ` → ${f.payoff}` : ""}
                {f.chapterStart !== null ? `（第${f.chapterStart}章起）` : ""}
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="dcw-dossier-section">
        <h3>出场轨迹（{view.timeline.length} 站）</h3>
        {view.timeline.map((t) => (
          <div key={t.chapter} className="dcw-timeline-row">
            <span className="dcw-timeline-ch">第{t.chapter}章</span>
            <span className="dcw-timeline-text">
              {t.cycleTitle && <em>【{t.cycleTitle}】</em>}
              {t.summary}
            </span>
          </div>
        ))}
      </div>
    </>
  );
}
