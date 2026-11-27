/**
 * BranchesPanel —— 支线：不同意正史走向，就从最新一章拉一条支线自己写；写好了申请并入正史。
 *
 * 只支持「快进」并入：正史还停在分叉那一章时，支线写的章节接到正史后面。
 * 多人共创的书并入要过编剧室评审；一个人的书直接并入。
 * 见 docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步。
 */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { createBranch, fetchBranchInfo, fetchBranches, requestBranchMerge, type BookBranchView } from "../lib/api";
import { Button } from "./ui/Button";
import "./WritersRoomPanel.css";

const STATUS: Readonly<Record<BookBranchView["status"], string>> = {
  open: "写作中", merging: "并入中", merged: "已并入正史", abandoned: "已搁置",
};

export function BranchesPanel({ bookId, canWrite, refreshKey }: { bookId: string; canWrite: boolean; refreshKey?: unknown }) {
  const [self, setSelf] = useState<BookBranchView | null>(null);
  const [list, setList] = useState<ReadonlyArray<BookBranchView>>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const [info, branches] = await Promise.all([fetchBranchInfo(bookId).catch(() => null), fetchBranches(bookId).catch(() => [])]);
    setSelf(info);
    setList(branches);
  }, [bookId]);
  useEffect(() => { void reload(); }, [reload, refreshKey]);

  const run = async (fn: () => Promise<string | null>) => {
    setBusy(true); setError(null); setNotice(null);
    try { setNotice(await fn()); await reload(); }
    catch (e) { setError(e instanceof Error ? e.message : "操作失败"); }
    finally { setBusy(false); }
  };

  return (
    <section className="wr-panel" aria-label="支线">
      <header className="wr-head"><strong>支线</strong>
        <span className="wr-rule">不同意走向就拉支线自己写，写好了申请并入正史</span>
      </header>

      {self && (
        <div className="wr-pen">
          这是《<Link to={`/library/${encodeURIComponent(self.canonBookId)}`}>{self.canonTitle ?? self.canonBookId}</Link>》的支线，从第 {self.forkChapter} 章分出 · {STATUS[self.status]}
          {self.status === "open" && canWrite && (
            <Button size="sm" variant="secondary" disabled={busy}
              onClick={() => void run(async () => {
                const r = await requestBranchMerge(bookId);
                return r.merged ? r.message ?? "已并入正史" : "已提交编剧室评审：异议窗口内没人反对就并入。";
              })}>申请并入正史</Button>
          )}
        </div>
      )}

      {!self && canWrite && (
        <div className="wr-actions">
          <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => void run(async () => {
              const r = await createBranch(bookId);
              return `支线已拉出（从第 ${r.forkChapter} 章开始分叉）。`;
            })}>从最新章拉支线</Button>
        </div>
      )}

      {list.length > 0 && (
        <ul className="wr-proposals">
          {list.map((b) => (
            <li key={b.branchBookId}>
              <Link to={`/library/${encodeURIComponent(b.branchBookId)}`}>{b.title ?? b.branchBookId}</Link>
              {" "}· {b.author} · 第 {b.forkChapter} 章分出，写到第 {b.chapters ?? b.forkChapter} 章 · {STATUS[b.status]}
            </li>
          ))}
        </ul>
      )}
      {notice && <p className="wr-rule">{notice}</p>}
      {error && <p className="wr-error" role="alert">{error}</p>}
    </section>
  );
}
