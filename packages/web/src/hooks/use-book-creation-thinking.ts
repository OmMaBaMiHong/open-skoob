import { useEffect, useRef, useState } from "react";
import { fetchBookCreationThinking, saveBookCreationThinking } from "../lib/api";

export function useBookCreationThinking(bookId?: string) {
  const [state, setState] = useState<{ bookId: string; value: boolean | null; error?: string } | null>(null);
  const [savingBook, setSavingBook] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const pending = useRef(new Set<string>());
  const currentBook = useRef(bookId);
  currentBook.current = bookId;

  useEffect(() => {
    if (!bookId) return;
    const controller = new AbortController();
    void fetchBookCreationThinking(bookId, controller.signal).then(value => {
      if (!controller.signal.aborted) setState({ bookId, value: value ?? true });
    }, error => {
      if (!controller.signal.aborted) setState({ bookId, value: null, error: error instanceof Error ? error.message : "读取模型思考设置失败" });
    });
    return () => controller.abort();
  }, [bookId, revision]);

  const current = state?.bookId === bookId ? state : null;
  async function change(value: boolean) {
    if (!bookId || current?.value == null || pending.current.has(bookId)) return;
    pending.current.add(bookId);
    setSavingBook(bookId);
    setState({ bookId, value: current.value });
    try {
      const saved = await saveBookCreationThinking(bookId, value);
      if (currentBook.current === bookId) setState({ bookId, value: saved });
    } catch (error) {
      if (currentBook.current === bookId) setState({
        bookId, value: current.value, error: error instanceof Error ? error.message : "保存模型思考设置失败",
      });
    } finally {
      pending.current.delete(bookId);
      setSavingBook(saving => saving === bookId ? null : saving);
    }
  }
  return {
    value: current?.value ?? null, disabled: current?.value == null || savingBook === bookId,
    onChange: change, error: current?.error, reload: () => { setState(null); setRevision(value => value + 1); },
  };
}
