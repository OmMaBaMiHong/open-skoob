import { useEffect, useRef, useState } from "react";
import { fetchAgentProfile, type GraphAgent } from "../../lib/api";
import { getAgentProductionMedia, type ProductionAgentMediaLibrary } from "../../lib/production-api";

/** Read projections of one existing UID, with independent failures and no generated media. */
export function useAgentDossier(uid: string, profile?: GraphAgent | null, media?: ProductionAgentMediaLibrary, enabled = true) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ uid: string; profile?: GraphAgent; media?: ProductionAgentMediaLibrary; profileError?: string; mediaError?: string; loading: boolean }>({ uid, loading: false });
  const seededProfile = profile && (!profile.uid || profile.uid === uid) ? profile : undefined;
  const seededMedia = media?.agentUid === uid ? media : undefined;
  const completed = useRef<{ uid: string; attempt: number; seededProfile?: GraphAgent; seededMedia?: ProductionAgentMediaLibrary } | undefined>(undefined);
  useEffect(() => {
    if (!enabled || !uid) return;
    // This mounted card owns one successful read. Hover/focus reopening is not a refresh;
    // an explicit retry, a new UID or updated parent projections performs a new read.
    const cached = completed.current;
    if (cached && cached.uid !== uid) completed.current = undefined;
    if (cached?.uid === uid && cached.attempt === attempt && cached.seededProfile === seededProfile && cached.seededMedia === seededMedia) return;
    let live = true;
    const controller = new AbortController();
    setLoaded({ uid, loading: true });
    void Promise.allSettled([
      seededProfile && !attempt ? Promise.resolve(seededProfile) : fetchAgentProfile(uid),
      seededMedia && !attempt ? Promise.resolve(seededMedia) : getAgentProductionMedia(uid, controller.signal),
    ]).then(([identity, gallery]) => {
      if (!live) return;
      if (identity.status === "fulfilled" && gallery.status === "fulfilled") completed.current = { uid, attempt, seededProfile, seededMedia };
      setLoaded({ uid, loading: false,
        ...(identity.status === "fulfilled" ? { profile: identity.value } : { profileError: identity.reason instanceof Error ? identity.reason.message : "档案读取失败" }),
        ...(gallery.status === "fulfilled" ? { media: gallery.value } : { mediaError: gallery.reason instanceof Error ? gallery.reason.message : "媒体读取失败" }),
      });
    });
    return () => { live = false; controller.abort(); };
  }, [uid, enabled, seededProfile, seededMedia, attempt]);
  const current = loaded.uid === uid ? loaded : undefined;
  return { profile: current?.profile ?? seededProfile, media: current?.media ?? seededMedia,
    profileError: current?.profileError, mediaError: current?.mediaError,
    loading: enabled && (current?.loading ?? true), retry: () => setAttempt(value => value + 1) };
}
