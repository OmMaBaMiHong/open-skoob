import { useCallback, useEffect, useRef, useState } from "react";
import { fetchChapterCatalog, type ChapterSummary } from "../lib/api";
import { readAuth } from "../lib/auth-storage";

export function useBookChapterCatalog(bookId: string | undefined) {
  const owner = readAuth()?.userId;
  const [state, setState] = useState<{ bookId: string; owner?: string; chapters: readonly ChapterSummary[] }>();
  const reader = useRef<(sequence?: number) => void>(() => undefined);
  const reload = useCallback((sequence?: number) => reader.current(sequence), []);

  useEffect(() => {
    if (!bookId) return;
    let active = true;
    let reading = false;
    let dirty = false;
    let cursor = -1;
    let requestedCursor = -1;
    const refresh = async (sequence?: number) => {
      if (sequence === undefined) dirty = true;
      else requestedCursor = Math.max(requestedCursor, sequence);
      if (reading || (!dirty && cursor >= requestedCursor)) return;
      reading = true;
      let repeat: boolean;
      do {
        dirty = false;
        const requested = requestedCursor;
        try {
          const result = await fetchChapterCatalog(bookId);
          // The read covers this cursor. If a later commit arrived meanwhile,
          // read again after the in-flight response so it cannot erase that commit.
          cursor = result.cursor ?? requested;
          repeat = dirty || (requestedCursor > requested && cursor < requestedCursor);
          if (active && !repeat) setState({ bookId, owner, chapters: result.chapters });
        } catch {
          repeat = dirty || requestedCursor > requested;
          if (active && !repeat) setState(previous =>
            previous?.owner === owner && previous?.bookId === bookId ? previous : { bookId, owner, chapters: [] });
        }
      } while (active && repeat);
      reading = false;
    };
    reader.current = sequence => { void refresh(sequence); };
    reload();
    return () => { active = false; reader.current = () => undefined; };
  }, [bookId, owner, reload]);

  const current = state && state.bookId === bookId && state.owner === owner ? state : undefined;
  return { chapters: current?.chapters ?? [], loading: !!bookId && !current, reload };
}
