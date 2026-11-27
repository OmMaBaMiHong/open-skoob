import { useEffect, useState, type ReactNode } from "react";
import { Loader2, Activity, AlertCircle } from "lucide-react";
import "./execution-pulse.css";

/**
 * 单行兜底状态条：只在还没有统一执行日志流（ExecutionLog）的面板里使用，
 * 显示业务侧传入的真实 message（来自协议快照或活动事件），message 为空就不渲染。
 * tone="error" 用于可恢复的失败态（如附件解析失败）：不转圈不计时，错误原文直出。
 */
export function ExecutionPulse({ running, message, since, tone, children }: { running: boolean; message: string; since?: string; tone?: "normal" | "error"; children?: ReactNode }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = since ? Date.parse(since) : Date.now();
    setSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000)));
    if (!running) return;
    const timer = window.setInterval(() => setSeconds(Math.max(0, Math.floor((Date.now() - start) / 1000))), 1000);
    return () => window.clearInterval(timer);
  }, [running, since]);
  if (!message) return null;
  const failed = tone === "error";
  return <div className={`execution-pulse${running && !failed ? " is-running" : ""}${failed ? " is-error" : ""}`} role={failed ? "alert" : "status"} aria-live="polite">
    {failed ? <AlertCircle size={14} aria-hidden="true" /> : running ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Activity size={14} aria-hidden="true" />}
    <span className="execution-pulse-text" key={message} title={message}>{message}</span>
    {running && !failed && <small aria-hidden="true">{seconds} 秒</small>}
    {children}
  </div>;
}
