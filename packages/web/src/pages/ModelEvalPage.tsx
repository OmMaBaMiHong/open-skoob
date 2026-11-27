import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ChevronDown, RefreshCw } from "lucide-react";
import { Button } from "../components/ui/Button";
import { fetchModelEvalReports, refreshModelEval, type ModelEvalList, type ModelEvalReport } from "../lib/api";
import { ModelEvalDetailPage } from "./ModelEvalDetailPage";
import "../styles/model-eval.css";

/** 最新一期直接展开，历史报告在页底原地浏览。 */
export function ModelEvalPage({ embedded = false }: { embedded?: boolean }) {
  const [params] = useSearchParams();
  const [data, setData] = useState<ModelEvalList | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [revision, setRevision] = useState(0);
  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try { setData(await fetchModelEvalReports()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  async function refresh() {
    setRefreshing(true); setError(null);
    try { await refreshModelEval(); await load(); setRevision(value => value + 1); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setRefreshing(false); }
  }
  const latest = data?.reports[0];
  const history = data?.reports.slice(1) ?? [];
  return <section className={`model-eval${embedded ? " model-eval-embedded" : ""}`} aria-label="天魔评测">
    {loading && !data && <p className="me-state" role="status">加载评测报告…</p>}
    {error && <div className="me-state" role="alert"><p>报告加载失败：{error}</p><Button variant="secondary" onClick={() => void load()}>重试</Button></div>}
    {latest && <div className="me-latest" aria-label="最新一期评测"><ModelEvalDetailPage key={`${latest.slug}:${revision}`} reportSlug={latest.slug} initialReport={data?.latest} embedded /></div>}
    {data && <section className="me-history" aria-label="历史评测">
      <div className="me-toolbar"><div><h2>历史报告</h2><p>{history.length ? `${history.length} 期评测，点击标题直接展开图表。` : "暂无历史报告"}</p></div>
        <Button variant="secondary" size="sm" disabled={refreshing || loading} onClick={() => void refresh()}><RefreshCw size={14} />{refreshing ? "抓取中…" : "更新报告"}</Button>
      </div>
      <div className="me-history-list">{history.map(report => <HistoryReport key={report.slug} report={report} revision={revision} initiallyOpen={params.get("evalReport") === report.slug} />)}</div>
    </section>}
    {!loading && !error && data?.reports.length === 0 && <p className="me-state">暂无评测报告</p>}
  </section>;
}

function HistoryReport({ report, revision, initiallyOpen }: { report: ModelEvalReport; revision: number; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const [visited, setVisited] = useState(initiallyOpen);
  useEffect(() => { if (initiallyOpen) { setOpen(true); setVisited(true); } }, [initiallyOpen]);
  return <details className="me-history-report" open={open} onToggle={event => {
    setOpen(event.currentTarget.open); if (event.currentTarget.open) setVisited(true);
  }}>
    <summary><span className="me-eyebrow">{report.period}</span><span className="me-history-title">{report.title.replace(/^天魔评测\s*[·・]\s*/u, "")}</span><time>{report.date}</time><ChevronDown size={18} /></summary>
    {visited && <div className="me-history-body"><ModelEvalDetailPage key={`${report.slug}:${revision}`} reportSlug={report.slug} embedded /></div>}
  </details>;
}
