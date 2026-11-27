import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, BarChart3, ChevronDown, RefreshCw } from "lucide-react";
import { Button } from "../components/ui/Button";
import { fetchModelEvalReport, type ModelEvalReportDetail } from "../lib/api";
import "../styles/model-eval.css";

type Model = Record<string, unknown>;
type Dimension = Record<string, unknown>;
const REC_CONDITIONS: Record<string, string> = {
  low_yes: "成本不敏感 · 有人精修", low_no: "成本不敏感 · 无人精修",
  mid_yes: "成本中等敏感 · 有人精修", mid_no: "成本中等敏感 · 无人精修",
  high_yes: "成本极度敏感 · 有人精修", high_no: "成本极度敏感 · 无人精修",
};
function numeric(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function valueLabel(value: unknown, dim: Dimension = {}) {
  return numeric(value) ? `${String(dim.prefix ?? "")}${Number(value.toFixed(dim.prefix === "$" ? 4 : 2))}${String(dim.unit ?? "")}` : "—";
}

export function ModelEvalDetailPage({ reportSlug, embedded = false, onBack, initialReport }: { reportSlug?: string; embedded?: boolean; onBack?: () => void; initialReport?: ModelEvalReportDetail | null }) {
  const { slug: routeSlug } = useParams<{ slug: string }>();
  const slug = reportSlug ?? routeSlug;
  const [report, setReport] = useState<ModelEvalReportDetail | null>(initialReport ?? null);
  const [loading, setLoading] = useState(!initialReport);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    if (!slug) return;
    setLoading(true); setError(null);
    try { setReport(await fetchModelEvalReport(slug, true)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, [slug]);
  useEffect(() => {
    if (initialReport && initialReport.slug === slug) { setReport(initialReport); setLoading(false); }
    else void load();
  }, [load, initialReport, slug]);
  // 各期量纲不同：正文报告按总评分，全流程报告按其正文创作评分。
  const dims = report?.dims ?? [];
  const primary = dims.find(dim => dim.key === "total") ?? dims.find(dim => dim.key === "human") ?? dims[0];
  const scoreKey = String(primary?.key ?? "total");
  const models = [...(report?.models ?? [])].sort((a, b) => {
    const av = a[scoreKey], bv = b[scoreKey];
    if (!numeric(av)) return numeric(bv) ? 1 : 0;
    if (!numeric(bv)) return -1;
    return primary?.lower ? av - bv : bv - av;
  });
  const showChapterCost = !dims.some(dim => dim.key === "bill") && models.some(model => numeric(model.cost));
  const showRange = !dims.some(dim => dim.key === "range") && models.some(model => numeric(model.range));
  const recs = Object.entries(report?.recs ?? {});
  const summary = report?.summary.split("\n").filter(line => !/^天魔评测\s*第/u.test(line)).join("\n")
    .replace(/^\d+ 个主流模型 × \d+ 篇匿名正文 × \d+ 条有效评分，/u, "");
  return <section className={`model-eval${embedded ? " model-eval-embedded" : ""}`} aria-label="模型评测报告">
    {!embedded && (onBack ? <button className="me-back" onClick={onBack}><ArrowLeft size={16} /> 返回全部报告</button> : <Link className="me-back" to="/model-eval"><ArrowLeft size={16} /> 返回全部报告</Link>)}
    {loading && <p className="me-state" role="status">加载报告…</p>}
    {error && <div className="me-state" role="alert"><p>报告加载失败：{error}</p><Button variant="secondary" onClick={() => void load()}>重试</Button></div>}
    {!loading && report && <>
      <article className="me-report-card">
        <header className="me-heading"><div><div className="me-report-meta"><span className="me-eyebrow me-report-period"><BarChart3 size={14} /> 天魔评测 · {report.period}</span><time>{report.date}</time></div><h1>{report.title.replace(/^天魔评测\s*[·・]\s*/u, "")}</h1></div>
          <Button variant="secondary" size="sm" className="me-refresh" aria-label="刷新数据" onClick={() => void load()}><RefreshCw size={16} /><span className="me-refresh-label">刷新</span></Button>
        </header>
        <p className="me-report-intro">{summary}</p>
        <p className="me-samples">
          <span><b>{report.metrics.modelCount ?? models.length}</b> 参评模型</span>
          {report.metrics.sampleCount != null && <span><b>{report.metrics.sampleCount}</b> 匿名作品</span>}
          {report.metrics.ratingCount != null && <span><b>{report.metrics.ratingCount}</b> 有效评分</span>}
        </p>
        <MetricChart compact title="写作评分排名" description={`${String(primary?.label ?? "评分")}${numeric(primary?.max) ? ` · 满分 ${primary.max}` : ""}`} models={models} dimension={primary ?? { key: scoreKey, label: "评分" }} />
        {dims.some(dim => dim.note) && <details className="me-dimension-notes"><summary><ChevronDown size={15} />评分口径与单位</summary><dl>{dims.filter(dim => dim.note).map(dim => <div key={String(dim.key)}><dt>{String(dim.label ?? dim.key)}</dt><dd>{String(dim.note)}</dd></div>)}</dl></details>}
      </article>
      <div className="me-charts">
        {models.some(model => numeric(model.range)) && <MetricChart title="稳定性对比" description="评分波动跨度，越小越稳定。" models={models} dimension={{ key: "range", label: "评分跨度", lower: true }} />}
        {(showChapterCost || dims.some(dim => dim.key === "bill")) && <MetricChart title="调用成本对比" description={showChapterCost ? "评测时的单章成本，单位 USD。" : "评测时的每轮账单，单位人民币。"} models={models} dimension={showChapterCost ? { key: "cost", label: "单章成本", prefix: "$", lower: true } : dims.find(dim => dim.key === "bill")!} />}
      </div>
      <details className="me-model-detail">
        <summary><div><h2>模型表现明细</h2><span className="me-public-note">全部 {models.length} 个模型 · {dims.length + Number(showRange) + Number(showChapterCost)} 项数据</span></div><ChevronDown size={17} /></summary>
        <p className="me-table-description">按{String(primary?.label ?? "评分")}排序。↓ 越低越好；— 表示来源未提供数据。成本为评测时记录。</p>
        <div className="me-table-scroll" tabIndex={0} role="region" aria-label="模型评分对比，可横向滚动">
          <table className="me-table"><thead><tr><th scope="col">模型</th>{dims.map(dim => <th scope="col" key={String(dim.key)}>{String(dim.label ?? dim.key)}{dim.lower ? " ↓" : ""}<small>{numeric(dim.max) && !dim.lower ? (dim.key === "files" ? `参考刻度 ${dim.max}` : `满分 ${dim.max}`) : String(dim.unit || dim.prefix || "")}</small></th>)}{showRange && <th scope="col">波动跨度 ↓</th>}{showChapterCost && <th scope="col">单章成本<small>USD</small></th>}</tr></thead>
            <tbody>{models.map((model, index) => <tr key={String(model.id ?? index)}><th scope="row"><span className="me-rank">{String(index + 1).padStart(2, "0")}</span>{String(model.name ?? model.id)}</th>{dims.map(dim => {
              const value = model[String(dim.key)];
              return <td key={String(dim.key)}><span>{valueLabel(value, dim)}</span>{numeric(value) && numeric(dim.max) && dim.max > 0 && <div className={`me-score-track${dim.lower ? " me-lower" : ""}`}><i style={{ width: `${Math.max(0, Math.min(100, value / dim.max * 100))}%` }} /></div>}</td>;
            })}{showRange && <td>{valueLabel(model.range)}</td>}{showChapterCost && <td>{valueLabel(model.cost, { prefix: "$" })}</td>}</tr>)}</tbody>
          </table>
        </div>
      </details>
      {(report.patterns?.length ?? 0) > 0 && <section className="me-section"><h2>写作句式观察</h2><p>评测报告记录的高频句式与权重。</p><div className="me-patterns">{report.patterns.map((pattern, index) => <span key={index}>{String(pattern.name)}<small>权重 {String(pattern.w)}</small></span>)}</div></section>}
      {recs.length > 0 && <section className="me-section"><h2>本期模型建议</h2><p>沿用来源报告的推荐与使用条件。</p><div className="me-rec-grid">{recs.map(([key, raw]) => {
        const rec = raw as { id?: string; title?: string; why?: string; caveat?: string };
        const model: Model | undefined = models.find(item => item.id === rec.id);
        return <article className="me-rec-card" key={key}><span className="me-eyebrow">{REC_CONDITIONS[key] ?? key}</span><h3>{rec.title ?? key}</h3>{model && <span className="me-eyebrow">{String(model.name)}</span>}<p>{rec.why}</p>{rec.caveat && <p className="me-caveat">{rec.caveat}</p>}</article>;
      })}</div></section>}
    </>}
  </section>;
}

function MetricChart({ title, description, models, dimension, compact = false }: { title: string; description: string; models: Model[]; dimension: Dimension; compact?: boolean }) {
  const key = String(dimension.key);
  const measured = models.filter(model => numeric(model[key])).sort((a, b) => dimension.lower ? Number(a[key]) - Number(b[key]) : Number(b[key]) - Number(a[key]));
  const maximum = !dimension.lower && numeric(dimension.max) ? dimension.max : (Math.max(0, ...measured.map(model => Number(model[key]))) || 1);
  return <section className={`me-chart${dimension.lower ? " me-chart--lower" : " me-chart--primary"}${compact ? " me-chart--compact" : ""}`} aria-label={title}>
    {compact ? <p className="me-ranking-key">{description}</p> : <header><h2>{title}</h2><p>{description}</p></header>}
    <ol className="me-chart-list">{measured.map((model, index) => <li key={String(model.id ?? index)} className={index === 0 ? "is-leading" : ""}>
      <span className="me-chart-name"><small>{String(index + 1).padStart(2, "0")}</small>{String(model.name ?? model.id)}</span>
      <span className="me-chart-track"><i className="me-chart-fill" style={{ width: `${Math.max(0, Math.min(100, Number(model[key]) / maximum * 100))}%` }} /></span>
      <b>{valueLabel(model[key], dimension)}</b>
    </li>)}</ol>
    {measured.length === 0 && <p className="me-chart-empty">暂无可用数据</p>}
    <div className="me-chart-scale"><span>0</span><span>{valueLabel(maximum, dimension)}</span></div>
  </section>;
}
