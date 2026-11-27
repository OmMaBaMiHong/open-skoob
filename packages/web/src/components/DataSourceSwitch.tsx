import { useEffect, useState } from "react";
import { DATA_SOURCE_NAVIGATION_EVENT } from "../hooks/use-oauth-draft";
import { useMembership } from "../hooks/use-membership";
import { apiUrl } from "../lib/api-origin";
import { authHeaders } from "../lib/auth-storage";
import "./DataSourceSwitch.css";

interface SourceStatus {
  enabled: boolean; source: "local" | "online"; execution: "local";
  localPort: number; onlinePort: number; onlineConfigured: boolean;
  onlineState: "stopped" | "starting" | "ready" | "failed";
}

export function DataSourceSwitch() {
  const membership = useMembership();
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const admin = membership.user?.platformAdmin === true;
  useEffect(() => {
    if (!admin) { setStatus(null); return; }
    const controller = new AbortController();
    void fetch(apiUrl("/api/v1/dev/data-source"), { headers: authHeaders(), signal: controller.signal })
      .then(async response => response.ok ? response.json() as Promise<SourceStatus> : null)
      .then(value => { if (!controller.signal.aborted) setStatus(value); }).catch(() => undefined);
    return () => controller.abort();
  }, [admin]);
  useEffect(() => {
    if (!pending || !status) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void fetch(apiUrl("/api/v1/dev/data-source"), { headers: authHeaders(), signal: controller.signal })
        .then(async response => {
          if (!response.ok) throw new Error("无法读取线上数据源启动状态");
          const next = await response.json() as SourceStatus;
          if (controller.signal.aborted) return;
          if (next.onlineState === "ready") { setPending(false); navigateTo(next.onlinePort); }
          else if (next.onlineState === "failed") { setPending(false); setError("本机线上数据实例启动失败，请查看本地服务日志。当前数据源未改变。"); }
        }).catch(error => { if (!controller.signal.aborted) { setPending(false); setError(String(error.message)); } });
    }, 1000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [pending, status]);
  if (!admin || !status?.enabled) return null;
  const choose = async (source: "local" | "online") => {
    if (source === status.source || pending) return;
    setError("");
    if (source === "local") { navigateTo(status.localPort); return; }
    try {
      const response = await fetch(apiUrl("/api/v1/dev/data-source/online"), { method: "POST", headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error?.message || "线上数据源启动失败");
      if (body.state === "ready") navigateTo(status.onlinePort);
      else setPending(true);
    } catch (error) { setError(error instanceof Error ? error.message : String(error)); }
  };
  return <div className="data-source-switch">
    <div className="data-source-switch-control" role="group" aria-label="数据源">
      <span>数据源</span>
      {(["local", "online"] as const).map(source => <button key={source} type="button"
        aria-pressed={status.source === source} disabled={pending} onClick={() => void choose(source)}>
        {source === "local" ? "本地" : "线上"}
      </button>)}
    </div>
    <small role="status">{pending ? "正在连接线上数据…" : "执行：本机代码"}</small>
    {error && <p role="alert" className="data-source-switch-error">{error}</p>}
  </div>;
}

function navigateTo(port: number) {
  if (!window.dispatchEvent(new Event(DATA_SOURCE_NAVIGATION_EVENT, { cancelable: true }))) return;
  const target = new URL(window.location.href);
  target.port = String(port);
  // Resource IDs belong to the previous database. Return to creation while
  // leaving its login, model selection, drafts and live tasks in their origin.
  target.pathname = "/create";
  target.search = "";
  target.hash = "";
  window.location.assign(target.href);
}
