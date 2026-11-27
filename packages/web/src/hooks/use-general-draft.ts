import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AUTH_CHANGED_EVENT, readAuth } from "../lib/auth-storage";
import { GeneralAgentDraft, type GeneralDraftTransport } from "../lib/general-agent-draft";

export function useGeneralDraft(sessionId: string | null, transport?: GeneralDraftTransport) {
  const transportRef = useRef(transport); transportRef.current = transport;
  const [identity, setIdentity] = useState(readAuth);
  useEffect(() => {
    const changed = () => setIdentity(readAuth());
    window.addEventListener(AUTH_CHANGED_EVENT, changed); window.addEventListener("storage", changed);
    return () => { window.removeEventListener(AUTH_CHANGED_EVENT, changed); window.removeEventListener("storage", changed); };
  }, []);
  const draft = useMemo(() => new GeneralAgentDraft(sessionId, undefined, {
    key: transport?.key,
    get retainSession() { return transportRef.current?.retainSession; },
    get createSession() { return transportRef.current?.createSession; },
    get prepareSession() { return transportRef.current?.prepareSession; },
    get submit() { return transportRef.current?.submit; },
  }), [sessionId, transport?.key, identity?.userId, identity?.token]);
  useEffect(() => { draft.activate(); return () => draft.dispose(); }, [draft]);
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot, draft.getSnapshot);
  return { draft, state };
}
