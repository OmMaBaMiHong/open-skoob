import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { fetchLibraryWorkTemplate, fetchLibraryWorkTemplates, libraryTextKindName, type LibraryWorkTemplate } from "../lib/api";
import { Button } from "../components/ui/Button";

export function LibraryTemplatesPage() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") ?? "";
  const [items, setItems] = useState<LibraryWorkTemplate[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const load = useCallback(async (cursor: string | null = null) => {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setError("");
    setLoading(true);
    try {
      const page = await fetchLibraryWorkTemplates(q, cursor, request.signal);
      if (request.signal.aborted) return;
      setItems(previous => cursor ? [...previous, ...page.templates] : page.templates);
      setNext(page.nextCursor);
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : "读取公开模板失败。");
    } finally { if (!request.signal.aborted) setLoading(false); }
  }, [q]);
  useEffect(() => { setItems([]); setNext(null); void load(); return () => active.current?.abort(); }, [load]);

  return <main className="page library-shell">
    <header className="library-results-toolbar">
      <h1>公开模板</h1>
      <Link to="/library">我的书库</Link>
    </header>
    <label className="page-search"><input type="search" aria-label="搜索公开模板" placeholder="搜索公开模板" value={q}
      onChange={event => setParams(event.currentTarget.value ? { q: event.currentTarget.value } : {}, { replace: true })} /></label>
    {error && <p role="alert">{error} <Button size="sm" onClick={() => void load(next)}>重试</Button></p>}
    {loading && <p role="status">正在读取模板…</p>}
    {!loading && !error && !items.length && <p className="lib-empty">没有匹配的公开模板。</p>}
    {!!items.length && <ul className="lib-grid">{items.map(item => <li key={item.id} className="lib-row">
      <Link className="lib-row-body" to={`/library/templates/${item.id}`}><strong>{item.title}</strong>
        <span>{libraryTextKindName[item.kind]}</span>{item.description && <small>{item.description}</small>}
      </Link>
    </li>)}</ul>}
    {next && !error && <Button disabled={loading} onClick={() => void load(next)}>加载更多</Button>}
  </main>;
}

export function LibraryTemplatePage() {
  const { templateId = "" } = useParams();
  const [template, setTemplate] = useState<Awaited<ReturnType<typeof fetchLibraryWorkTemplate>> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    setError("");
    setTemplate(null);
    void fetchLibraryWorkTemplate(templateId, request.signal).then(result => {
      if (!request.signal.aborted) setTemplate(result);
    }).catch(cause => {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : "读取模板失败。");
    });
    return () => request.abort();
  }, [templateId]);

  function download() {
    if (!template) return;
    const markdown = [`# ${template.title}`, template.description,
      ...template.sections.map(section => `## ${section.title}\n\n${section.body}`)].filter(Boolean).join("\n\n");
    const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `${template.title}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <main className="page library-shell">
    <header className="library-results-toolbar"><Link to="/library/templates">公开模板</Link>
      {template && <Button onClick={download}>下载模板</Button>}
    </header>
    {error ? <p role="alert">{error}</p> : template ? <article>
      <h1>{template.title}</h1>
      {template.description && <p>{template.description}</p>}
      {template.sections.map((section, index) => <details key={index} open={index === 0}>
        <summary>{section.title}</summary><p className="library-template-content">{section.body}</p>
      </details>)}
    </article> : <p role="status">正在读取模板…</p>}
  </main>;
}
