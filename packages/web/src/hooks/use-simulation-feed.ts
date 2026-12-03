import { useEffect, useRef, useState, type RefObject } from "react";
import { fetchChatSessions, fetchRoundSessionsWithCursor, type ChatMessageDto } from "../lib/api";
import { runsFromChat, type SimRun } from "../lib/sim-feed";
import { syncChatMessages } from "../lib/workbench-sync";

export function useSimulationFeed(bookId: string | undefined, stage: string | undefined, tick: number, cursor?: RefObject<number>) {
  const [data, setData] = useState<{ bookId?: string; stage?: string; runs: ReadonlyArray<SimRun>; error: string | null }>({ runs: [], error: null });
  const cache = useRef<Record<string, ReadonlyArray<ChatMessageDto>>>({});
  useEffect(() => { cache.current = {}; }, [bookId]);
  useEffect(() => {
    if (!bookId || !stage) return;
    let cancelled = false;
    void (async () => {
      try {
        const page = cursor ? await fetchRoundSessionsWithCursor(bookId, stage)
          : { sessions: await fetchChatSessions(bookId), cursor: undefined };
        const sessions = page.sessions.filter(x => x.kind === "round" && x.stage === stage);
        const messages = await Promise.all(sessions.map(async session => {
          const updated = await syncChatMessages(bookId, session, cache.current[session.uid] ?? []);
          if (!cancelled) cache.current[session.uid] = updated;
          return updated;
        }));
        if (!cancelled) {
          if (cursor) cursor.current = page.cursor ?? -1;
          setData({ bookId, stage, runs: runsFromChat(sessions, Object.fromEntries(sessions.map((s,i) => [s.uid, messages[i] ?? []])), stage), error: null });
        }
      } catch (e) {
        if (!cancelled) setData(previous => ({ bookId, stage, runs: previous.bookId === bookId && previous.stage === stage ? previous.runs : [], error: `仿真历史读取失败，已展示内容保留：${e instanceof Error ? e.message : String(e)}` }));
      }
    })();
    return () => { cancelled = true; };
  }, [bookId, stage, tick, cursor]);
  return data.bookId === bookId && data.stage === stage && bookId && stage ? data : { runs: [], error: null };
}
