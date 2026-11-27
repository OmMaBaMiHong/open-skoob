import { useEffect, useState } from "react";
import { fetchNovelReferenceRecommendations } from "../lib/api";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";

/** A read-only picker, independent of proposal generation and confirmation. */
export function useNovelReferenceRecommendations(enabled: boolean, sessionId: string | null) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ data: unknown; loading: boolean; error: string | null }>({data:null,loading:false,error:null});
  useEffect(() => {
    if (!enabled) { setState({data:null,loading:false,error:null}); return; }
    let controller: AbortController;
    const load = () => {
      controller?.abort();
      const request = new AbortController(); controller = request;
      setState({data:null,loading:true,error:null});
      void fetchNovelReferenceRecommendations(request.signal).then(data => {
        if (!request.signal.aborted) setState({data,loading:false,error:null});
      }).catch(error => {
        if (!request.signal.aborted) setState({data:null,loading:false,error:error instanceof Error ? error.message : "参考书目暂时无法读取"});
      });
    };
    load();
    window.addEventListener(AUTH_CHANGED_EVENT, load);
    return () => { controller.abort(); window.removeEventListener(AUTH_CHANGED_EVENT, load); };
  }, [enabled, sessionId, attempt]);
  return { ...state, retry: () => setAttempt(value => value + 1) };
}
