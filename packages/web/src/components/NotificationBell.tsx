/**
 * NotificationBell —— 顶栏站内通知铃铛（形态参考 OiiOii：分类 Tab + 分栏未读数）。
 *
 * 后端最小通知服务（notification 表）的展示层：
 * - 系统通知（type 非 announcement）：解锁、审核、写作事件等个人消息；
 * - 官方活动（type='announcement'）：平台运营公告，全员可见。
 * 未登录不渲染。登录后拉一次未读数，此后每 60 秒静默轮询；打开面板即全部已读。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Inbox, Megaphone } from "lucide-react";
import { fetchNotifications, fetchUnreadCount, markNotificationsRead, type NotificationItem } from "../lib/api";
import { useMembership } from "../hooks/use-membership";
import { readAuth } from "../lib/auth-storage";

type Tab = "system" | "activity";
const isActivity = (n: NotificationItem) => n.type === "announcement";

function timeAgo(iso: string): string {
  const delta = Date.now() - new Date(iso).getTime();
  const min = Math.floor(delta / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
}

export function NotificationBell() {
  const { loggedIn } = useMembership();
  const userId = loggedIn ? readAuth()?.userId : null;
  return userId ? <UserNotificationBell key={userId} /> : null;
}

function UserNotificationBell() {
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<ReadonlyArray<NotificationItem>>([]);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("system");
  const ref = useRef<HTMLDivElement>(null);
  const live = useRef(true);
  const requestSeq = useRef(0);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; requestSeq.current++; };
  }, []);

  const refreshUnread = useCallback(() => {
    fetchUnreadCount().then((count) => { if (live.current) setUnread(count); }).catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshUnread();
    const timer = window.setInterval(refreshUnread, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshUnread]);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [open]);

  const toggle = async () => {
    const next = !open;
    const request = ++requestSeq.current;
    setOpen(next);
    if (!next) return;
    setTab("system");
    setLoading(true);
    try {
      const data = await fetchNotifications(30);
      if (!live.current || request !== requestSeq.current) return;
      setItems(data.notifications);
      setUnread(data.unread);
      const visibleUnreadIds = data.notifications.filter((n) => !isActivity(n) && !n.read).map((n) => n.id);
      if (visibleUnreadIds.length > 0) {
        const remaining = await markNotificationsRead(visibleUnreadIds);
        if (!live.current || request !== requestSeq.current) return;
        setUnread(remaining);
        setItems((list) => list.map((n) => visibleUnreadIds.includes(n.id) ? { ...n, read: true } : n));
      }
    } catch {
      if (live.current && request === requestSeq.current) setItems([]);
    } finally {
      if (live.current && request === requestSeq.current) setLoading(false);
    }
  };

  const system = items.filter((n) => !isActivity(n));
  const activity = items.filter(isActivity);
  const shown = tab === "system" ? system : activity;

  return (
    <div className="app-bell" ref={ref}>
      <button className="app-bell-trigger" aria-label="通知" onClick={toggle}>
        <Bell size={15} />
        {unread > 0 && <span className="app-bell-badge">{unread > 99 ? "99+" : unread}</span>}
      </button>
      {open && (
        <div className="app-bell-panel app-menu" aria-label="通知列表">
          <div className="app-bell-tabs" role="tablist">
            <button role="tab" aria-selected={tab === "system"} className="app-bell-tab" onClick={() => setTab("system")}>
              系统通知
              {system.some((n) => !n.read) && <span className="app-bell-tab-dot" />}
            </button>
            <button role="tab" aria-selected={tab === "activity"} className="app-bell-tab" onClick={() => setTab("activity")}>
              官方活动
              {activity.length > 0 && <span className="app-bell-tab-count">{activity.length}</span>}
            </button>
          </div>
          {loading && items.length === 0 && <div className="app-bell-empty">加载中…</div>}
          {!loading && shown.length === 0 && (
            <div className="app-bell-empty">
              {tab === "system" ? <><Inbox size={20} />暂无消息</> : <><Megaphone size={20} />暂无活动</>}
            </div>
          )}
          {shown.map((n) => (
            <div key={n.id} className={`app-bell-item${n.read ? "" : " is-unread"}`}>
              <div className="app-bell-item-title">{n.title}</div>
              {n.body && <div className="app-bell-item-body">{n.body}</div>}
              <div className="app-bell-item-time">{timeAgo(n.createdAt)}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
