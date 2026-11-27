import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { ApiError, fetchJson } from "../lib/api";
import { routeForMode, type CreationMode } from "../types/creation-loop";
import { buttonClass } from "../components/ui/Button";

/** Preparation precedes mounting any workbench hooks, so they only ever read the restored local book. */
export function OpenBookPage() {
  const { bookId = "" } = useParams();
  const navigate = useNavigate();
  const [error,setError] = useState("");
  const [attempt,setAttempt] = useState(0);
  const [message,setMessage] = useState("正在读取作品和原来的创作进度…");
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setError("");
    const prepare = async () => {
      try {
        const result = await fetchJson<{ bookId:string; creationMode:CreationMode; status?:"preparing" }>("/local-books/open", { method:"POST",body:JSON.stringify({bookId}) });
        if (!stopped && result.status==="preparing") { timer=setTimeout(()=>void prepare(),500);return; }
        if (!stopped) navigate(routeForMode(result.creationMode,result.bookId),{replace:true});
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.code === "TRANSFER_DRAINING") {
          setMessage("正在等待云端任务安全暂停，已有进度会保留…");
          timer = setTimeout(() => { void prepare(); },2000);
        } else setError(e instanceof Error ? e.message : "本地副本尚未准备完成，请重试。");
      }
    };
    void prepare();
    return () => { stopped=true; clearTimeout(timer); };
  },[bookId,attempt,navigate]);
  return <main className="book-detail-page" aria-busy={!error}>
    <h1>在本地继续创作</h1>
    {error ? <p role="alert">{error}</p> : <p role="status"><Loader2 size={18} aria-hidden /> {message}</p>}
    <p>完成后将进入工作台。点击“继续”才会开始写作。</p>
    {error && <button className={buttonClass({variant:"primary",size:"sm"})} onClick={()=>setAttempt(n=>n+1)}>重试</button>}
    <Link to="/library">返回书库</Link>
  </main>;
}
