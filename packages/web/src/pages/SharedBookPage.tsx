/**
 * SharedBookPage —— 作品分享的免登录只读页（作品库分享的落地面）。
 *
 * 与拆书分享页同一家族（纸白书卷）：封面 + 书名 + 题材 + 写作进度 + 字数 +
 * 设定智能体数。token 即授权；海报上的码就落到这里。
 */
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { fetchShareBook, type ShareBookMeta } from "../lib/api";
import { Button } from "../components/ui/Button";
import { BookCover } from "../components/BookCover";
import "./SharedBookPage.css";

const formatWords = (words: number): string =>
  words >= 10000 ? `${(words / 10000).toFixed(1)} 万` : String(words);

export function SharedBookPage() {
  const { token } = useParams<{ token: string }>();
  const [meta, setMeta] = useState<ShareBookMeta | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    fetchShareBook(token)
      .then((data) => { if (!cancelled) setMeta(data); })
      .catch(() => { if (!cancelled) setError("分享链接无效或已失效。"); });
    return () => { cancelled = true; };
  }, [token]);

  const pct = meta && meta.targetChapters > 0
    ? Math.min(100, Math.round((meta.chaptersWritten / meta.targetChapters) * 100))
    : 0;

  return <div className="shared-book-page">
    <header className="sdc-brand">焚决 <span>· Burn Art</span></header>
    {error && <div className="sdc-card"><p className="sdc-error">{error}</p><Link to="/create" className="sdc-cta">去焚决看看 →</Link></div>}
    {!error && !meta && <div className="sdc-card"><p className="sdc-loading">正在读取分享内容…</p></div>}
    {meta && <div className="sdc-card sdc-book">
      <div className="sdc-book-head">
        {/* 无封面落统一兜底引擎：宣纸书名卡自带书名，替代原文字排版卡 */}
        <BookCover className="sdc-book-cover" src={meta.coverUrl || null} title={meta.title} genre={meta.genre ?? null} subtitle={meta.genre || null} />
        <div className="sdc-book-info">
          <p className="sdc-kicker">焚决原创作品</p>
          <h1>{meta.title}</h1>
          {meta.genre && <p className="sdc-byline">{meta.genre}</p>}
          {meta.creatorName && <p className="sdc-byline">作者：{meta.creatorName}</p>}
        </div>
      </div>

      <div className="sdc-progress">
        <div className="sdc-progress-head">
          <span>写作进度</span><b>{meta.chaptersWritten} / {meta.targetChapters} 章</b>
        </div>
        <div className="sdc-progress-bar"><i style={{ width: `${pct}%` }} /></div>
      </div>

      <div className="sdc-stats">
        <div className="sdc-stat"><b>{formatWords(meta.totalWords)}</b><span>累计字数</span></div>
        <div className="sdc-stat"><b>{meta.agentCount}</b><span>设定智能体</span></div>
        <div className="sdc-stat"><b>{meta.chaptersWritten}</b><span>已完成章节</span></div>
      </div>

      <div className="sdc-foot">
        <p>这本书在焚决诞生。想看它长成，或者开一本你自己的书？</p>
        <Link to="/create" className="sdc-cta">登录焚决，开始创作 →</Link>
      </div>
    </div>}
    <footer className="sdc-footer">本页面由分享链接直接打开，只读、不进入平台公开列表。<Button variant="ghost" size="sm" onClick={() => window.location.href = "/site"}>了解焚决</Button></footer>
  </div>;
}
