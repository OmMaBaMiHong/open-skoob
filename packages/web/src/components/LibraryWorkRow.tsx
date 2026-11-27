import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { fallbackCoverArt } from "../lib/fallback-cover";
import type { LibraryWorkKind } from "../lib/library-directory";
import { useI18n } from "../i18n";

/** 书库共用的紧凑作品行；数据、进度含义和操作由各作品领域提供。 */
export function LibraryWorkRow({
  href, title, status, coverUrl, coverLabel, coverHint, coverGenre,
  metadata, details, progress, actions, selection, workKind, onOpen,
}: {
  href: string;
  title: string;
  status: { kind: string; label: string };
  coverUrl?: string | null;
  coverLabel?: string;
  coverHint?: ReactNode;
  coverGenre?: string | null;
  metadata?: ReactNode;
  details?: ReactNode;
  progress: { label: string; percent?: number };
  actions: ReactNode;
  selection?: ReactNode;
  workKind?: LibraryWorkKind;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const label = coverLabel ?? `${title} · 打开作品`;
  const cover = <>
      <span className={`lib-thumb${coverUrl ? " has-image" : ""}`} style={coverUrl
        ? { backgroundImage: `url(${coverUrl})` }
        : { backgroundImage: `url("${fallbackCoverArt(title, { genre: coverGenre ?? null })}")`, backgroundSize: "cover", backgroundPosition: "center" }} aria-hidden />
      {coverHint && <em>{coverHint}</em>}
  </>;
  const body = <>
      <span className="lib-row-head">
        <span className="lib-row-title" title={title}>{title}</span>
        <span className={`lib-row-status is-${status.kind}`}>{status.label}</span>
      </span>
      {(workKind || metadata) && <span className="lib-row-meta">
        {workKind && <span className="lib-row-kind" data-kind={workKind}>{t(workKind === "deconstruction" ? "library.deconstructions" : `library.${workKind}`)}</span>}
        {metadata}
      </span>}
      {details && <span className="lib-row-meta">{details}</span>}
      <span className="lib-row-prog">
        {progress.percent !== undefined && <span className="lib-row-prog-bar" role="progressbar" aria-label={progress.label}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress.percent}><i style={{ width: `${progress.percent}%` }} /></span>}
        <span className="lib-row-prog-txt" title={progress.label}>{progress.label}</span>
      </span>
  </>;
  return <div className="lib-row">
    {selection}
    {onOpen ? <>
      <button type="button" className="lib-cover-link lib-row-open" aria-label={label} onClick={onOpen}>{cover}</button>
      <button type="button" className="lib-row-body lib-row-open" onClick={onOpen}>{body}</button>
    </> : <>
      <Link className="lib-cover-link" to={href} aria-label={label}>{cover}</Link>
      <Link to={href} className="lib-row-body">{body}</Link>
    </>}
    <span className="lib-cover-actions">{actions}</span>
  </div>;
}
