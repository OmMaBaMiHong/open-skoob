import { useCallback, useEffect, useRef, useState } from "react";

interface ProjectPage<T> {
  projects: T[];
  nextCursor: string | null;
  cloudOrigin?: string;
}

/** Individual categories page on demand. The mixed view needs the full set before it can sort across categories. */
export function useLibraryProjectDirectory<T extends { id: string }>(
  readPage: (cursor: string | undefined, signal: AbortSignal) => Promise<ProjectPage<T>>,
  { refresh, errorText, enabled = true, allPages = false }: {
    refresh: number; errorText: string; enabled?: boolean; allPages?: boolean;
  },
) {
  const [page, setPage] = useState<ProjectPage<T>>({ projects: [], nextCursor: null });
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const load = useCallback(async (firstCursor?: string) => {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setLoading(true);
    setError("");
    try {
      let cursor = firstCursor;
      const seen = new Set([cursor]);
      do {
        const result = await readPage(cursor, request.signal);
        if (request.signal.aborted) return;
        if (result.nextCursor && seen.has(result.nextCursor)) throw new Error(errorText);
        const append = cursor !== undefined;
        setPage(previous => append
          ? { ...result, projects: [...new Map([...previous.projects, ...result.projects].map(project => [project.id, project])).values()] }
          : result);
        cursor = result.nextCursor ?? undefined;
        seen.add(cursor);
      } while (allPages && cursor);
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : errorText);
    } finally {
      if (!request.signal.aborted) setLoading(false);
    }
  }, [allPages, errorText, readPage]);

  useEffect(() => {
    setPage({ projects: [], nextCursor: null });
    if (!enabled) { setLoading(false); setError(""); return; }
    void load();
    return () => active.current?.abort();
  }, [enabled, load, refresh]);

  return { ...page, loading: enabled && loading, error: enabled ? error : "", reload: () => void load(),
    more: () => void load(page.nextCursor ?? undefined) };
}
