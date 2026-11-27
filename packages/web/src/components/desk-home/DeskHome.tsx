/**
 * 客户端书房（2026-10-06）：一屏看全所有核心能力，每块都有自己的动态展示。
 * 第一排：正在写 · 知识图谱 · 剧场；第二排：狗头军师 · 今日脑洞轨道 · 天王分身；
 * 第三排：天王模板 · 专家团 · 天魔扫榜 · 模型评测。输入台在页面底部，由 CreateHomePage 提供。
 * 设计稿：design/candidate-styles/client-study-20261006/dynamic.html
 */
import { useEffect, useState } from "react";
import { fetchBooks, type BookSummary, type SkillInfo } from "../../lib/api";
import { AUTH_CHANGED_EVENT } from "../../lib/auth-storage";
import type { DesktopBookTemplate, TemplateSection } from "../DesktopTemplateCard";
import { WritingNow } from "./WritingNow";
import { AdvisorTile, PersonaTile } from "./SideTiles";
import { GraphMini } from "./GraphMini";
import { TheaterMini } from "./TheaterMini";
import { BrainstormRail, ModelEvalMini, ScanTicker, TeamOrbit, TemplateShelf } from "./Showcase";
import "../../styles/desk-home.css";

type Book = BookSummary & { readonly creationMode?: "guided" | "conversation" | "film"; readonly tianyanGraphId?: string };

/** 书目：失败时按 2s/4s/8s 重试（后端重启的空窗不该让首页显示"还没有作品"）。 */
function useBooks() {
  const [books, setBooks] = useState<readonly Book[] | null>(null);
  useEffect(() => {
    let alive = true, timer = 0;
    const load = (attempt = 0) => fetchBooks()
      .then(list => { if (alive) setBooks([...list as readonly Book[]].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))); })
      .catch(() => { if (alive && attempt < 3) timer = window.setTimeout(() => void load(attempt + 1), 2000 * 2 ** attempt); else if (alive) setBooks([]); });
    const reload = () => void load();
    void load(); window.addEventListener(AUTH_CHANGED_EVENT, reload);
    return () => { alive = false; clearTimeout(timer); window.removeEventListener(AUTH_CHANGED_EVENT, reload); };
  }, []);
  return books;
}

export function DeskHome<T extends DesktopBookTemplate>({ templates, onSeed, onAskAdvisor, onOpenTemplate, onUseTemplate, onPendingTemplate, useBusy, useError }: {
  templates: readonly T[];
  onSeed: (seed: string, cardId?: string) => void;
  onAskAdvisor: (text: string, skill: SkillInfo) => void;
  onOpenTemplate: (book: T, section: TemplateSection) => void;
  onUseTemplate: (book: T) => void;
  onPendingTemplate: (book: T) => void;
  useBusy: string | null;
  useError?: { bookId: string; message: string; blocked: boolean } | null;
}) {
  const books = useBooks();
  const current = books?.find(b => b.chaptersWritten > 0) ?? books?.[0] ?? null;
  const others = (books ?? []).filter(b => b.id !== current?.id);
  const graphBook = current?.tianyanGraphId ? current : books?.find(b => b.tianyanGraphId) ?? null;
  const hour = new Date().getHours();
  const greeting = hour < 6 ? "夜深了" : hour < 12 ? "早上好" : hour < 18 ? "下午好" : "晚上好";
  return <div className="dh">
    <header className="dh-hello"><h1>{greeting}，{current ? "继续写吧" : "开一本新书吧"}</h1>{books && <p>{books.length} 本书</p>}</header>
    <section className="dh-row1">
      <WritingNow book={current} others={others} loading={books === null} />
      <GraphMini graphId={graphBook?.tianyanGraphId ?? null} title={graphBook?.title ?? ""} />
      <TheaterMini books={books ?? []} />
    </section>
    <section className="dh-row2">
      <AdvisorTile bookTitle={current?.title ?? null} onAsk={onAskAdvisor} />
      <BrainstormRail onSeed={onSeed} />
      <PersonaTile />
    </section>
    <section className="dh-row3">
      <TemplateShelf templates={templates} onOpen={onOpenTemplate} onUse={onUseTemplate} onPending={onPendingTemplate} useBusy={useBusy} useError={useError} />
      <TeamOrbit />
      <ScanTicker />
      <ModelEvalMini />
    </section>
  </div>;
}
