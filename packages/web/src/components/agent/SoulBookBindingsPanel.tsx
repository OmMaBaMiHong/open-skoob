import { useEffect, useRef, useState } from "react";
import { BookOpen, Plus } from "lucide-react";
import { fetchBooks, type BookSummary } from "../../lib/api";
import { fetchSoulBookBindings, saveSoulBookBinding } from "../../lib/soul-api";
import { ProductionLibraryDialog } from "../production/ProductionLibraryDialog";
import { Button } from "../ui/Button";

export function SoulBookBindingsPanel({ subjectId }: { subjectId: string }) {
  const [view, setView] = useState<{ books: readonly BookSummary[]; bookIds: string[] } | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const mutation = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setView(null);
    setError("");
    void Promise.all([fetchBooks(), fetchSoulBookBindings(subjectId, controller.signal)])
      .then(([books, { bookIds }]) => {
        if (controller.signal.aborted) return;
        setView({
          books: books.filter(book => book.kind !== "short" && book.resourceOrigin !== "cloud" && book.role !== "viewer"),
          bookIds,
        });
      })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取绑定小说");
      });
    return () => {
      controller.abort();
      mutation.current?.abort();
      mutation.current = null;
    };
  }, [revision, subjectId]);

  async function toggle(bookId: string, bound: boolean) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setSaving(true);
    setError("");
    try {
      const saved = await saveSoulBookBinding(subjectId, bookId, bound, controller.signal);
      if (!controller.signal.aborted) setView(previous => {
        if (!previous) return previous;
        const ids = previous.bookIds.filter(id => id !== bookId);
        return { books: previous.books, bookIds: saved.bound ? [...ids, bookId] : ids };
      });
      if (!controller.signal.aborted && saved.bound) setPicking(false);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "绑定保存失败");
    } finally {
      if (mutation.current === controller) mutation.current = null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  const ids = new Set(view?.bookIds);
  const bound = view?.books.filter(book => ids.has(book.id)) ?? [];
  const available = view?.books.filter(book => !ids.has(book.id)) ?? [];
  const matches = available.filter(book => book.title.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="bot-surface bot-books" aria-label="已绑定小说">
    <header className="bot-line">
      <h3>已绑定小说</h3>
      {view && <Button size="sm" variant="primary" disabled={saving} onClick={() => {
        setQuery(""); setError(""); setPicking(true);
      }}><Plus size={16} />绑定小说</Button>}
    </header>
    {!view && !error && <p className="bot-empty" role="status">正在读取绑定小说…</p>}
    {view && bound.length === 0 && <p className="bot-empty">暂无绑定小说</p>}
    {bound.length > 0 && <ul className="bot-book-list">{bound.map(book => <li className="bot-line" key={book.id}>
      <span><BookOpen size={16} aria-hidden="true" />{book.title}</span>
      <Button size="sm" variant="ghost" disabled={saving} onClick={() => void toggle(book.id, false)}>解除绑定</Button>
    </li>)}</ul>}
    {!picking && error && <p className="tadm-error" role="alert">{error}</p>}
    {!view && error && <Button size="sm" onClick={() => setRevision(previous => previous + 1)}>重新读取</Button>}
    {picking && <ProductionLibraryDialog title="绑定小说" pending={saving} error={error} onClose={() => { setPicking(false); setError(""); }}>
      <label className="tadm-field">搜索小说
        <input type="search" value={query} onChange={event => setQuery(event.currentTarget.value)} />
      </label>
      {matches.length > 0 ? <ul className="bot-book-list">{matches.map(book => <li className="bot-line" key={book.id}>
        <span><BookOpen size={16} aria-hidden="true" />{book.title}</span>
        <Button size="sm" disabled={saving} aria-label={`绑定 ${book.title}`} onClick={() => void toggle(book.id, true)}>绑定</Button>
      </li>)}</ul> : <p className="bot-empty">{available.length ? "未找到匹配的小说" : "暂无可绑定小说"}</p>}
    </ProductionLibraryDialog>}
  </section>;
}
