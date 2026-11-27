import { useCallback, useEffect, useState } from "react";
import { Feather, Loader2 } from "lucide-react";
import { fetchBook, fetchStyleAssets, setBookStyleAssets, type StyleAssetItem } from "../lib/api";
import { STYLE_ASSETS_CHANGED_EVENT } from "./Composer";

const PENDING_STYLE_KEY = "skoob.pending-style-assets";
const MOUNT_LIMIT = 8;

function readPending(): string[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PENDING_STYLE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}
function clearPending(): void {
  try { sessionStorage.removeItem(PENDING_STYLE_KEY); } catch { /* 隐私模式无存储 */ }
}

/**
 * 本书文风选择条：挑哪些风格挂进 story/style_guide.md（写正文的上下文）。
 * 风格来源＝拆书自动生成 + 「蒸馏风格」；选择即重挂载，回执状态如实显示。
 * 开书前在输入框「风格」面板里选过的风格，这里打开时自动挂上（一次性消费）。
 */
export function StyleAssetPicker({ bookId }: { readonly bookId: string }) {
  const [styles, setStyles] = useState<ReadonlyArray<StyleAssetItem>>([]);
  const [selected, setSelected] = useState<ReadonlyArray<string>>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const reload = useCallback(() => {
    void fetchStyleAssets().then(list => setStyles(list)).catch(() => undefined);
    void fetchBook(bookId).then(detail => {
      const ids = (detail.book as { styleAssetIds?: unknown }).styleAssetIds;
      if (Array.isArray(ids)) setSelected(ids.filter((id): id is string => typeof id === "string"));
    }).catch(() => undefined);
  }, [bookId]);

  useEffect(() => {
    reload();
    // 输入框「风格」面板里挂/卸后同步这里（同一本书的两处入口保持一致）。
    const onChanged = () => reload();
    window.addEventListener(STYLE_ASSETS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(STYLE_ASSETS_CHANGED_EVENT, onChanged);
  }, [reload]);

  // 开书前选好的风格：本书打开时一次挂上，然后清掉待挂清单。
  useEffect(() => {
    const pending = readPending();
    if (!pending.length) return;
    clearPending();
    void setBookStyleAssets(bookId, pending.slice(0, MOUNT_LIMIT))
      .then(() => { setMessage("已按你构思时选的风格挂载文风。"); reload(); })
      .catch(() => setMessage("部分构思期选的风格未能挂载，请手动选择。"));
    // 仅在书打开时消费一次；reload 依赖会造成循环，这里刻意只跑一遍。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  const apply = useCallback(async (ids: ReadonlyArray<string>) => {
    setBusy(true);
    setMessage(null);
    try {
      await setBookStyleAssets(bookId, ids);
      setSelected(ids);
      window.dispatchEvent(new Event(STYLE_ASSETS_CHANGED_EVENT));
      setMessage(ids.length ? "文风已挂载进写作上下文。" : "已清空文风资产。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "挂载失败，请稍后再试");
    } finally {
      setBusy(false);
    }
  }, [bookId]);

  const titleBySlug = (slug: string) => styles.find(s => s.slug === slug)?.title ?? slug;
  const unselected = styles.filter(s => !selected.includes(s.slug));

  return (
    <div className="cop-quick" role="group" aria-label="文风资产">
      <span className="cop-scope-label"><Feather size={11} /> 文风</span>
      {selected.map(slug => (
        <button type="button" key={slug} className="cop-qk is-on" disabled={busy}
          title="点击移除该文风" onClick={() => void apply(selected.filter(id => id !== slug))}>
          {titleBySlug(slug)} ×
        </button>
      ))}
      {unselected.length > 0 && (
        <button type="button" className="cop-qk" disabled={busy} aria-expanded={open}
          onClick={() => setOpen(value => !value)}>
          ＋ 挂载文风{open ? " ▲" : " ▼"}
        </button>
      )}
      {open && unselected.length > 0 && (
        <span className="cop-style-options" role="listbox" aria-label="可选文风">
          {unselected.slice(0, 30).map(s => (
            <button type="button" key={s.slug} role="option" className="cop-qk" disabled={busy || selected.length >= MOUNT_LIMIT}
              title={s.summary} onClick={() => { setOpen(false); void apply([...selected, s.slug]); }}>
              {s.title}{s.mine ? "" : " · 公开"}
            </button>
          ))}
        </span>
      )}
      {busy && <Loader2 size={12} className="cp-spin" />}
      {message && <small className="cop-style-msg">{message}</small>}
    </div>
  );
}
