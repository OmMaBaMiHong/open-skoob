import { useEffect, useState } from "react";
import type { SoulPreferencesView } from "../../../engine-contracts/src/soul";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";
import { fetchSoulPreferences, SOUL_PREFERENCES_CHANGED } from "../lib/soul-api";

export function usePersonalBots(enabled: boolean) {
  const signedIn = Boolean(readAuth());
  const [view, setView] = useState<SoulPreferencesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const reload = () => setRevision(previous => previous + 1);
    const reset = () => { setView(null); setError(null); reload(); };
    window.addEventListener(AUTH_CHANGED_EVENT, reset);
    window.addEventListener(SOUL_PREFERENCES_CHANGED, reload);
    return () => {
      window.removeEventListener(AUTH_CHANGED_EVENT, reset);
      window.removeEventListener(SOUL_PREFERENCES_CHANGED, reload);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !signedIn) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    void fetchSoulPreferences(controller.signal)
      .then(value => { if (!controller.signal.aborted) setView(value); })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Bot目录暂时无法读取");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [enabled, signedIn, revision]);

  const visible = enabled && signedIn;
  return { view: visible ? view : null, error: visible ? error : null, loading: visible && loading };
}
