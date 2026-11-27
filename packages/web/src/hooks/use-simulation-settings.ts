import { useCallback, useEffect, useRef, useState } from "react";
import { fetchSimulationSettings, saveSimulationSettings, type SimulationSettings, type SimulationSettingsPatch } from "../lib/api";

export function useSimulationSettings(bookId?: string) {
  const [settings, setSettings] = useState<SimulationSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const currentBook = useRef(bookId);
  const pending = useRef(false);
  currentBook.current = bookId;
  const reload = useCallback(async () => {
    if (!bookId) return;
    setError("");
    try {
      const next = await fetchSimulationSettings(bookId);
      if (currentBook.current === bookId) setSettings(next);
    } catch (e) {
      if (currentBook.current === bookId) setError(e instanceof Error ? e.message : "仿真设置加载失败");
    }
  }, [bookId]);
  useEffect(() => { setSettings(null); setError(""); void reload(); }, [reload]);
  const save = useCallback(async (patch: SimulationSettingsPatch) => {
    if (!bookId || pending.current) return;
    pending.current = true;
    setSaving(true); setError("");
    try {
      await saveSimulationSettings(bookId, patch);
      const next = await fetchSimulationSettings(bookId);
      if (currentBook.current === bookId) setSettings(next);
    } catch (e) {
      if (currentBook.current === bookId) setError(e instanceof Error ? e.message : "仿真设置保存失败");
    } finally { pending.current = false; setSaving(false); }
  }, [bookId]);
  return { settings, saving, error, save, reload };
}
