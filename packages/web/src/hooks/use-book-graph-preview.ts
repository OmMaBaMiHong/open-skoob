import { useEffect, useState } from "react";
import { fetchAssetPage, fetchGraphData } from "../lib/api";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import { buildBookGraphPreview, type BookGraphPreview } from "../lib/book-graph-preview";

export function useBookGraphPreview(book: { slug: string; graphId?: string } | undefined) {
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<{ key: string; preview: BookGraphPreview | null; loading: boolean; error: string | null }>({ key: "", preview: null, loading: false, error: null });
  const key = book ? `${book.slug}\u0000${book.graphId ?? book.slug}` : "";
  useEffect(() => {
    const change = () => { setState({ key: "", preview: null, loading: true, error: null }); retry(value => value + 1); };
    window.addEventListener(AUTH_CHANGED_EVENT, change);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, change);
  }, []);
  useEffect(() => {
    if (!book) return;
    let active = true;
    setState({ key, preview: null, loading: true, error: null });
    void Promise.all([fetchGraphData(book.graphId ?? book.slug), fetchAssetPage(book.slug, "opening")])
      .then(([graph, assets]) => { if (active) setState({ key, preview: buildBookGraphPreview(graph, assets.items), loading: false, error: null }); })
      .catch(() => { if (active) setState({ key, preview: null, loading: false, error: "关系预览暂未加载" }); });
    return () => { active = false; };
  }, [key, attempt]);
  return { ...(state.key === key ? state : { preview: null, loading: Boolean(book), error: null }), retry: () => retry(value => value + 1) };
}
