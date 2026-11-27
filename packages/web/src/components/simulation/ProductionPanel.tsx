/** Theater assets reuse the writing workbench directory and output renderers. */
import { useState, useEffect, useMemo, useCallback, lazy, Suspense } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, BookOpen, Copy, Check, Loader2, FileText } from "lucide-react";
import type { AgentConversationReviewTarget } from "../../hooks/use-agent-conversation";
import { StepOutput } from "../StepOutput";
import { CastPanel, type CastState } from "../CastPanel";
import { Button, buttonClass } from "../ui/Button";
import { CastView } from "./CastView";
import { AgentMarkdown } from "../agent/AgentMarkdown";
import { catalogChapters } from "../../lib/creation-preview";
import type { TheaterMember } from "../../lib/sim-theater";
import { fetchChapter, type ChapterSummary } from "../../lib/api";
import {
  CREATION_LOOP_STEP_TYPES, CREATION_STEP_LABELS_ZH, CREATION_STEP_SUBTITLES,
  TIANYAN_ROUNDS, hasSimulation, stepTypeOf, chapterNumberOf,
  type CreationLoopStepType, type WorkflowSnapshot, type WorkflowStepSnapshot,
} from "../../types/creation-loop";

const GraphView = lazy(() => import("../../pages/WorkbenchGraphPage").then(module => ({ default: module.WorkbenchGraphPage })));
type Rec = Readonly<Record<string, unknown>>;
interface ProductionPanelProps {
  readonly onReviewTarget?: (target: AgentConversationReviewTarget | null) => void;
  readonly reviewRequest?: number;
  readonly bookId: string | null;
  readonly snapshot: WorkflowSnapshot | null;
  readonly chapters: ReadonlyArray<ChapterSummary>;
  readonly noOrchestration: boolean;
  readonly cast?: {
    readonly members: ReadonlyArray<TheaterMember>;
    readonly speaking?: string | null;
    readonly onChat: (name: string) => void;
    readonly onOpenProfile: (target: { kind: "agent"; name: string }) => void;
  };
}
const DOC_STEPS: ReadonlyArray<CreationLoopStepType> = ["intent", "worldview", "title_synopsis", "outline", "chapter_plan"];

export function ProductionPanel(props: ProductionPanelProps) {
  // Book identity resets selection before any old chapter can be requested for a new book.
  return <ProductionAssets key={props.bookId ?? "draft"} {...props} />;
}

function ProductionAssets({ bookId, snapshot, chapters, noOrchestration, cast, onReviewTarget, reviewRequest }: ProductionPanelProps) {
  const { outputs, byType } = useMemo(() => {
    const outputs = new Map<CreationLoopStepType, Rec>();
    const byType = new Map<CreationLoopStepType, WorkflowStepSnapshot>();
    for (const step of snapshot?.steps ?? []) {
      const type = stepTypeOf(step.id);
      if (!type || type === "anchor") continue;
      if (!byType.has(type) || byType.get(type)?.status === "confirmed") byType.set(type, step);
    }
    const current=snapshot?.steps.find(step=>step.id===snapshot.currentStepId), currentType=current && stepTypeOf(current.id);
    if (current && currentType && currentType !== "anchor") byType.set(currentType,current);
    for (const [type,step] of byType) if (step.output && Object.keys(step.output).length) outputs.set(type,step.output);
    return { outputs, byType };
  }, [snapshot]);
  const catalog = useMemo(() => catalogChapters(chapters, snapshot?.steps ?? [], snapshot?.currentStepId), [chapters, snapshot]);
  const roleIndex = useMemo(() => {
    const index: Record<string, Rec> = {};
    const roles = outputs.get("outline")?.roles;
    for (const role of Array.isArray(roles) ? roles : []) {
      if (typeof role?.name === "string") index[role.name] = role;
    }
    return index;
  }, [outputs]);
  const hasCast = Boolean(cast?.members.length);
  const [tab, setTab] = useState(hasCast ? "cast" : "assets");
  const [pick, setPick] = useState<number | null>(null);
  useEffect(() => { setTab(hasCast ? "cast" : "assets"); }, [hasCast]);
  const currentType = snapshot?.currentStepId ? stepTypeOf(snapshot.currentStepId) : null;
  const stateOf = (type: CreationLoopStepType): CastState => {
    const step = byType.get(type);
    if (step?.status === "failed") return "failed";
    if (step?.status === "confirmed") return "done";
    if (step?.status === "awaiting_review" || step?.status === "completed") return "review";
    if (step && type === currentType && (step.status === "pending" || step.status === "running")) return "active";
    if (!step && (outputs.has(type) || (type === "chapter_write" && catalog.some(ch => (ch.wordCount ?? 0) > 0)))) return "done";
    return "waiting";
  };
  const selectedType = stepTypeOf(tab);
  const activeType = tab === "chapters" ? "chapter_write" : selectedType && selectedType !== "anchor" ? selectedType : currentType && currentType !== "anchor" ? currentType : "intent";
  const title = outputs.get("title_synopsis")?.title;
  const intent = outputs.get("intent")?.intent as Rec | undefined;
  const bookTitle = typeof title === "string" ? title : typeof intent?.title === "string" ? intent.title : bookId ?? "尚未命名";
  const openChapter = (number: number) => { setPick(number); setTab("chapters"); };
  const openAsset = (type: CreationLoopStepType) => {
    if (type !== "chapter_write") { setTab(type); return; }
    const current = snapshot?.currentStepId ? chapterNumberOf(snapshot.currentStepId) : null;
    const number = current ?? [...catalog].reverse().find(ch => (ch.wordCount ?? 0) > 0 || ch.state === "done" || ch.state === "review")?.number ?? catalog[0]?.number;
    if (number !== undefined && number !== null) openChapter(number);
  };
  useEffect(() => { if (reviewRequest && currentType && currentType !== "anchor") openAsset(currentType); }, [reviewRequest]);
  const [readChapterKey, setReadChapterKey] = useState<string | null>(null);
  const chapterKey = `${bookId}:${pick}:${snapshot?.workflowId}:${snapshot?.version}`;
  const chapterRead = useCallback((loaded: boolean) => setReadChapterKey(loaded ? chapterKey : null), [chapterKey]);
  useEffect(() => {
    const current = snapshot?.steps.find(step => step.id === snapshot.currentStepId);
    const docReady = DOC_STEPS.includes(tab as CreationLoopStepType) && current?.id === byType.get(tab as CreationLoopStepType)?.id && !!current?.output;
    const chapterReady = tab === "chapters" && pick !== null && `chapter_write-${pick}` === current?.id && readChapterKey === chapterKey;
    onReviewTarget?.(snapshot && current && (docReady || chapterReady) ? {workflowId:snapshot.workflowId,stepId:current.id,version:snapshot.version} : null);
  }, [snapshot, tab, pick, byType, chapterKey, readChapterKey, onReviewTarget]);
  const detail = tab === "chapters" || tab === "graph" || DOC_STEPS.includes(tab as CreationLoopStepType);
  const selectedChapter = chapters.find(ch => ch.number === pick);
  const planned = catalog.find(ch => ch.number === pick)?.state === "waiting" && !(selectedChapter?.wordCount);

  return <aside className="prod-panel">
    <nav className="prod-tabs" aria-label="剧场资料与角色">
      <button type="button" className={`prod-tab${tab === "assets" || detail ? " is-active" : ""}`} onClick={() => setTab("assets")}>资料产出</button>
      {hasCast && <button type="button" className={`prod-tab${tab === "cast" ? " is-active" : ""}`} onClick={() => setTab("cast")}>角色</button>}
      <button type="button" className={`prod-tab${tab === "progress" ? " is-active" : ""}`} onClick={() => setTab("progress")}>进度</button>
    </nav>
    <div className={`prod-body${tab === "graph" ? " prod-graph" : ""}`}>
      <div className="prod-assets" hidden={tab !== "assets"}>
        <CastPanel bookTitle={`《${bookTitle}》`} stepsDone={CREATION_LOOP_STEP_TYPES.filter(type => stateOf(type) === "done").length}
          stateOf={stateOf} attemptOf={type => byType.get(type)?.attempt ?? 1} activeType={activeType}
          activeStepId={pick !== null ? `chapter_write-${pick}` : snapshot?.currentStepId ?? null} onPick={openAsset}
          chapters={catalog} onPickChapter={stepId => { const number = chapterNumberOf(stepId); if (number !== null) openChapter(number); }}
          initialChaptersOpen={false} {...(bookId ? { graphHref: `/workbench/${encodeURIComponent(bookId)}/graph`, onOpenGraph: () => setTab("graph") } : {})} />
      </div>
      {detail && <div className="prod-detail-head"><Button variant="ghost" size="sm" aria-label="返回资料目录" onClick={() => setTab("assets")}><ArrowLeft size={14} />资料目录</Button>
        <span>{tab === "chapters" ? "章节正文" : tab === "graph" ? "图谱档案" : CREATION_STEP_LABELS_ZH[tab as CreationLoopStepType]}</span></div>}
      {tab === "chapters" && pick !== null && <ChaptersView key={chapterKey} onRead={chapterRead} bookId={bookId} number={pick} chapter={selectedChapter} planned={planned} />}
      {DOC_STEPS.includes(tab as CreationLoopStepType) && <StepOutput type={tab as CreationLoopStepType} output={outputs.get(tab as CreationLoopStepType) ?? null} roleIndex={roleIndex} />}
      {tab === "graph" && <Suspense fallback={<p className="prod-dim">读取图谱…</p>}><GraphView onBack={() => setTab("assets")} /></Suspense>}
      {tab === "cast" && cast && <CastView members={cast.members} speaking={cast.speaking ?? null} onChat={cast.onChat} onOpenProfile={cast.onOpenProfile} />}
      {tab === "progress" && <ProgressView snapshot={snapshot} noOrchestration={noOrchestration} outputs={outputs} />}
    </div>
  </aside>;
}

function ChaptersView({ bookId, number, chapter, planned, onRead }: {
  readonly onRead?: (loaded: boolean) => void;
  readonly bookId: string | null; readonly number: number; readonly chapter?: ChapterSummary; readonly planned: boolean;
}) {
  const [text, setText] = useState("");
  const [title, setTitle] = useState(chapter?.title ?? `第 ${number} 章`);
  const [loading, setLoading] = useState(!planned);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!bookId || planned) return;
    let cancelled = false;
    setLoading(true); setError(null); onRead?.(false);
    void fetchChapter(bookId, number).then(ch => {
      if (cancelled) return;
      onRead?.(!!ch.content?.trim()); setText(ch.content ?? ""); setTitle(ch.title ?? chapter?.title ?? `第 ${number} 章`);
    }).catch(error => { if (!cancelled) setError(error instanceof Error ? error.message : "正文读取失败"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bookId, number, planned, chapter?.title, onRead]);
  const copy = async () => {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); setCopied(true); }
    catch (error) { setError(error instanceof Error ? error.message : "复制失败"); }
  };
  return <div className="prod-chapters">
    <div className="prod-chapter-head"><span className="prod-chapter-title"><BookOpen size={14} />第 {number} 章 · {title}</span>
      <div className="prod-chapter-actions"><button type="button" onClick={copy} disabled={!text} aria-label="复制正文">{copied ? <Check size={14} /> : <Copy size={14} />}</button>
        {bookId && <Link className={buttonClass({ variant: "ghost", size: "sm" })} to={`/library/${encodeURIComponent(bookId)}?tab=chapters&chapter=${number}`}>展开阅读</Link>}</div></div>
    {error && <p className="prod-read-error" role="alert">{error}</p>}
    {planned ? <><p className="prod-note">目录已保存 · 待写正文</p>{chapter?.summary && <section className="wb-chapter-note"><header className="wb-chapter-note-head">章节摘要</header><div className="wb-chapter-note-body">{chapter.summary}</div></section>}{chapter?.hook && <section className="wb-chapter-note is-end"><header className="wb-chapter-note-head">章尾钩子</header><div className="wb-chapter-note-body">{chapter.hook}</div></section>}</>
      : <div className="prod-chapter-text">{loading ? <p className="prod-dim"><Loader2 size={14} className="spin" />读取中…</p> : text ? <AgentMarkdown text={text} /> : !error && <p className="prod-dim">这一章还没有已保存正文。</p>}</div>}
    {text && <div className="prod-chapter-foot">{text.replace(/\s/g, "").length} 字</div>}
  </div>;
}

/* ── 进度：六步走到哪了（原来挤在左栏，挪到这儿） ── */

function ProgressView({
  snapshot, noOrchestration, outputs,
}: {
  readonly snapshot: WorkflowSnapshot | null;
  readonly noOrchestration: boolean;
  readonly outputs: ReadonlyMap<CreationLoopStepType, Rec>;
}) {
  // 同类型多条时以最新一条为准（章节步会有很多条）。
  const byType = useMemo(() => {
    const map = new Map<CreationLoopStepType, { status: string }>();
    for (const st of snapshot?.steps ?? []) {
      const type = stepTypeOf(st.id);
      if (!type || type === "anchor") continue;
      const prev = map.get(type);
      if (!prev || prev.status === "confirmed") map.set(type, st);
    }
    return map;
  }, [snapshot]);

  const currentType = snapshot?.currentStepId ? stepTypeOf(snapshot.currentStepId) : null;
  const focusType: CreationLoopStepType =
    currentType && currentType !== "anchor" ? currentType : "intent";
  const chapterNo = snapshot?.currentStepId ? chapterNumberOf(snapshot.currentStepId) : null;
  const done = CREATION_LOOP_STEP_TYPES.filter((t) => byType.get(t)?.status === "confirmed").length;

  return (
    <div className="prod-progress">
      <div className="prod-progress-bar">
        <div
          className="prod-progress-fill"
          style={{ width: `${(done / CREATION_LOOP_STEP_TYPES.length) * 100}%` }}
        />
      </div>
      <div className="prod-dim">
        {done} / {CREATION_LOOP_STEP_TYPES.length} 步已确认{chapterNo ? ` · 第 ${chapterNo} 章` : ""}
      </div>

      {noOrchestration && (
        <p className="prod-note">
          这本旧作品尚未绑定分步编排。已有内容保留，可在对话中继续创作。新建的快速直出作品同样由六师逐步完成。
        </p>
      )}

      <ul className="prod-steps">
        {CREATION_LOOP_STEP_TYPES.map((type, i) => {
          const st = byType.get(type);
          const ok = st?.status === "confirmed";
          const cur = currentType === type;
          const waiting = st?.status === "awaiting_review" || st?.status === "completed";
          // 编排停在失败时，当前步不该还亮成「正在进行」。
          const failed = cur && (snapshot?.status === "failed" || st?.status === "failed");
          return (
            <li key={type} className={`prod-step${ok ? " is-done" : ""}${cur && !failed ? " is-current" : ""}${failed ? " is-failed" : ""}`}>
              <span className="prod-step-no">{ok ? <Check size={11} /> : failed ? "!" : i + 1}</span>
              <span className="prod-step-main">
                <b>{CREATION_STEP_LABELS_ZH[type]}</b>
                <i>{failed ? "中断了 · 在对话里点「从中断处重试」" : waiting ? "待确认" : CREATION_STEP_SUBTITLES[type]}</i>
              </span>
              {outputs.has(type) && <FileText size={11} className="prod-step-has" />}
            </li>
          );
        })}
      </ul>

      <div className="prod-note">
        本步推演：{hasSimulation(focusType)
          ? `${TIANYAN_ROUNDS.staged[focusType]} 轮智能体仿真`
          : "本步不跑仿真"}
      </div>
    </div>
  );
}
