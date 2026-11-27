import { useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { fetchLibraryWorkShare } from "../lib/api";

export function SharedLibraryWorkPage() {
  const { kind = "", token = "" } = useParams();
  const [work, setWork] = useState<Awaited<ReturnType<typeof fetchLibraryWorkShare>> | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const request = new AbortController();
    setWork(null);
    setError("");
    void fetchLibraryWorkShare(kind, token, request.signal).then(setWork).catch(cause => {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : "作品暂时无法读取。");
    });
    return () => request.abort();
  }, [kind, token]);

  return <main className="page">
    {error ? <p role="alert">{error}</p> : work ? <article className="page-body">
      <header><p>{work.typeLabel}</p><h1>{work.title}</h1></header>
      {work.description && <p>{work.description}</p>}
    </article> : <p role="status">正在读取作品…</p>}
  </main>;
}
