import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ExternalLink, Gift, MoreHorizontal } from "lucide-react";
import { IconButton } from "./ui/IconButton";
import type { LibraryWorkKind } from "../lib/library-directory";
import { fetchLibraryWorkPublication, type LibraryTextKind, type LibraryWorkPublication } from "../lib/api";

export type LibraryWorkAction = {
  label: string;
  icon?: ReactNode;
} & ({ to: string } | { run: (trigger: HTMLButtonElement | null) => void; danger?: boolean; publication?: { kind: LibraryTextKind; id: string } });

export function CloudLibraryWorkMenu({ title, kind, origin, view, deleted, actions = [] }: {
  title: string; kind: LibraryWorkKind; origin: string; deleted?: boolean;
  view: { label: string; to: string }; actions?: LibraryWorkAction[];
}) {
  const manage = new URL("/library", origin);
  if (kind === "deconstruction") {
    manage.searchParams.set("tab", kind);
    if (deleted) manage.searchParams.set("status", "deleted");
  } else {
    manage.searchParams.set("kind", kind);
    if (deleted) manage.searchParams.set("deleted", "1");
  }
  manage.searchParams.set("q", title);
  return <LibraryWorkMenu title={title} actions={[
    ...actions, ...(deleted && kind !== "deconstruction" ? [] : [view]),
    { label: "在云端管理", to: manage.href, icon: <ExternalLink size={15} /> },
  ]} />;
}

export function LibraryWorkMenu({ title, actions }: { title: string; actions: LibraryWorkAction[] }) {
  const [open, setOpen] = useState(false);
  const [publication, setPublication] = useState<LibraryWorkPublication>();
  const publishAction = actions.find(action => "publication" in action && action.publication);
  const { kind, id } = publishAction && "publication" in publishAction ? publishAction.publication ?? {} : {};
  const menuId = useId();
  const root = useRef<HTMLSpanElement>(null);
  const getTrigger = () => root.current?.querySelector<HTMLButtonElement>(".lib-menu-trigger") ?? null;
  const focusItem = (last: boolean) => {
    const items = root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    if (items?.length) items[last ? items.length - 1 : 0]?.focus();
  };

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !kind || !id) return;
    const controller = new AbortController();
    setPublication(undefined);
    fetchLibraryWorkPublication(kind, id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPublication(value); })
      .catch(() => {});
    return () => controller.abort();
  }, [open, kind, id]);

  return <span ref={root} className="lib-row-menu" onKeyDown={event => {
    if (!open) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      setOpen(false);
      getTrigger()?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      focusItem(event.key === "End");
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const items = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
      const current = items.indexOf(document.activeElement as HTMLElement);
      const next = current < 0 ? (event.key === "ArrowUp" ? items.length - 1 : 0)
        : (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    }
  }}>
    <IconButton className="lib-menu-trigger" aria-label={`${title}更多操作`}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined} onClick={() => setOpen(value => !value)}>
      <MoreHorizontal size={18} />
    </IconButton>
    {open && <span id={menuId} className="lib-menu" role="menu" aria-label={`${title}操作`}>
      {actions.map(action => {
        if ("to" in action) return <Link key={action.label} role="menuitem" to={action.to} onClick={() => setOpen(false)}>{action.icon}{action.label}</Link>;
        const reward = action.publication && publication?.reward?.status === "eligible" ? publication.reward : undefined;
        const label = reward ? "公开领取奖励" : action.publication && publication?.locked ? "查看发布结果" : action.label;
        return <button key={action.label} type="button" role="menuitem" className={action.danger ? "lib-delete" : reward ? "library-reward-action" : undefined} onClick={() => {
          setOpen(false);
          const trigger = getTrigger();
          trigger?.focus();
          action.run(trigger);
        }}>{reward ? <Gift size={15} /> : action.icon}{label}{reward && <> <strong>¥{reward.amountYuan}</strong></>}</button>;
      })}
    </span>}
  </span>;
}
