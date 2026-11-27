import { useCallback, useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft, BookOpen, Loader2, RefreshCw } from "lucide-react";
import { fetchShortStory, type ShortStoryDetail } from "../lib/api";
import { Button, buttonClass } from "../components/ui/Button";
import { fallbackCoverArt } from "../lib/fallback-cover";

/**
 * 短篇小说阅读页：一次性生成的成品在这里读。
 *
 * 没有工作台——短篇没有分步，这里只有「读」和「生成中的等待」。
 * 生成中每 5 秒轮询一次（进度来自 short_story 行的 stage），完成即出正文。
 */
export function ShortStoryPage() {
  const { shortId } = useParams();
  const cloud = shortId?.startsWith("cloud:");
  const id = cloud ? shortId! : Number(shortId);
  const [detail, setDetail] = useState<ShortStoryDetail | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const number = Number(cloud ? String(id).slice(6) : id);
    if (!Number.isInteger(number) || number <= 0) { setError("短篇地址不正确"); setLoading(false); return; }
    try {
      setDetail(await fetchShortStory(id));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取短篇失败");
    } finally {
      setLoading(false);
    }
  }, [id, cloud]);

  useEffect(() => { void load(); }, [load]);

  const generating = detail?.short.status === "generating";
  useEffect(() => {
    if (!generating) return;
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [generating, load]);

  if (loading) {
    return <div className="page short-reader" role="status"><Loader2 size={20} className="spin" /> 正在读取短篇…</div>;
  }
  if (error || !detail) {
    return <div className="page short-reader" role="alert">
      <p>{error || "短篇不存在"}</p>
      <Link to="/library" className={buttonClass({ variant: "ghost" })}><ArrowLeft size={15} /> 回作品库</Link>
    </div>;
  }

  const { short, chapters } = detail;
  return (
    <div className="page short-reader">
      <header className="short-reader-head">
        <Link to="/library" className="short-reader-back"><ArrowLeft size={15} /> 作品库</Link>
        <span
          className="short-reader-cover"
          style={short.coverUrl
            ? { backgroundImage: `url(${short.coverUrl})` }
            : { backgroundImage: `url("${fallbackCoverArt(short.title)}")`, backgroundSize: "cover", backgroundPosition: "center" }}
          aria-hidden
        />
        <div className="short-reader-meta">
          <h1>{short.title}</h1>
          {short.synopsis && <p className="short-reader-synopsis">{short.synopsis}</p>}
          {short.status === "generating" && <p className="short-reader-status is-generating" role="status">
            <Loader2 size={14} className="spin" /> {short.stage || "生成中"}——完成后本页自动出现正文
          </p>}
          {short.status === "failed" && <p className="short-reader-status is-failed" role="alert">生成失败：{short.error || "未知原因"}</p>}
          {short.status === "succeeded" && <p className="short-reader-count">{short.chapterCount} 章 · 每章约 {short.charsPerChapter} 字 · 完整成篇</p>}
        </div>
      </header>


      {generating && <div className="short-reader-empty"><BookOpen size={26} /><p>短篇正在后台一次写完（大纲 → 推演 → 正文 → 包装）。</p><Button variant="ghost" onClick={() => void load()}><RefreshCw size={14} /> 刷新</Button></div>}
      {short.status === "failed" && <div className="short-reader-empty"><p>可以回到创作台重新发起一次短篇创作。</p><Link to="/create?mode=short" className={buttonClass()}>去创作台</Link></div>}
      {short.status === "succeeded" && (
        <article className="short-reader-body">
          {short.openingHook && <p className="short-reader-hook">{short.openingHook}</p>}
          {chapters.map((chapter) => (
            <section key={chapter.number} className="short-reader-chapter">
              <h2>{chapter.title || `第${chapter.number}章`}</h2>
              {chapter.content.split(/\n{2,}/u).filter(Boolean).map((paragraph, index) => <p key={index}>{paragraph}</p>)}
            </section>
          ))}
        </article>
      )}
    </div>
  );
}
