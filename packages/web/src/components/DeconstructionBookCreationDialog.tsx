import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { prepareTemplateBookCreation } from "../lib/template-book-creation";
import { uiShellHref } from "../lib/ui-shell";
import { TemplateBookActionsDialog, type TemplateBookAction } from "./TemplateBookActions";

export function DeconstructionBookCreationDialog({ book, cloudOrigin, onClose }: {
  book: { slug: string; title: string; graphId?: string | null; coverUrl?: string | null; templateOnly?: boolean };
  cloudOrigin?: string;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const { search } = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<symbol | null>(null);
  useEffect(() => () => { active.current = null; }, []);
  const close = () => { active.current = null; onClose(); };

  async function confirm(action: TemplateBookAction) {
    if (active.current) return;
    if (action === "assets") {
      const path = `/deconstruction/${encodeURIComponent(book.slug)}`;
      if (cloudOrigin) window.location.assign(new URL(path, cloudOrigin).href);
      else navigate(uiShellHref(path, search));
      close();
      return;
    }
    const request = Symbol();
    active.current = request;
    setBusy(true);
    setError("");
    try {
      const slug = cloudOrigin ? `cloud:${book.graphId ?? book.slug}` : book.slug;
      const { path, state } = await prepareTemplateBookCreation({ ...book, slug }, action, { cloud: Boolean(cloudOrigin) });
      if (active.current !== request) return;
      navigate(uiShellHref(path, search), { state });
      close();
    } catch (cause) {
      if (active.current === request) setError(cause instanceof Error ? cause.message : "暂时无法读取这本书，请重试。");
    } finally {
      if (active.current === request) { active.current = null; setBusy(false); }
    }
  }

  return <TemplateBookActionsDialog book={{ ...book, genre: "" }} busy={busy} error={error}
    onClose={close} onConfirm={action => void confirm(action)} />;
}
