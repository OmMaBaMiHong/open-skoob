import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, Loader2 } from "lucide-react";
import { fetchScanPlatforms, fetchScanReport, reportFunnelEvents, type ScanPlatform, type ScanReport, type ScanTopic } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
import { useTianmoScope, saveTianmoView } from "../lib/tianmo-view";
import { ScanReportContent, formatScanTime, scanTopicSeed } from "./ScanReportContent";
import { Button, ButtonLink } from "./ui/Button";
import "../styles/scan-workspace.css";

export function ScanFullReport({ reportId }: { readonly reportId: number }) {
  const scope = useTianmoScope();
  return <ReportReader key={`${scope}:${reportId}`} reportId={reportId} scope={scope} />;
}
function ReportReader({ reportId, scope }: { readonly reportId: number; readonly scope: string }) {
  const navigate = useNavigate();
  const [data, setData] = useState<{ report: ScanReport; platform: ScanPlatform } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const signedIn = !!readAuth();
  useEffect(() => {
    let live = true;
    if (!signedIn) { setLoading(false); return; }
    if (!Number.isSafeInteger(reportId) || reportId <= 0) { setError("报告地址无效，请返回榜单重新打开。"); setLoading(false); return; }
    setLoading(true); setError("");
    void Promise.all([fetchScanReport(reportId), fetchScanPlatforms()]).then(([report, platforms]) => {
      if (!live) return;
      const platform = platforms.find(entry => entry.id === report.platform && entry.mode === report.mode);
      if (!platform || report.status !== "succeeded") throw new Error("报告不可读");
      setData({ report, platform });
      saveTianmoView(scope, { platform: platform.id });
      void reportFunnelEvents([{ eventType: "scan_view", subjectType: "scan_report", subjectId: String(report.id), subjectTitle: `${platform.name}·${report.mode}` }]);
    }).catch(() => { if (live) setError("报告无法读取，请重试或返回榜单查看本人的报告。"); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [reportId, signedIn, reload, scope]);
  function useTopic(topic: ScanTopic) {
    if (!data) return;
    void reportFunnelEvents([{ eventType: "scan_topic_click", subjectType: "scan_topic", subjectId: String(data.report.id), subjectTitle: topic.title }]);
    navigate("/create?tianmo=scan", { state: { scanSeed: scanTopicSeed(topic, data.report, data.platform.name) } });
  }
  return <main className="scan-reader scan-full-report"><div className="scan-report-tools"><ButtonLink href="/create?tianmo=scan"><ArrowLeft size={14} /> 返回榜单</ButtonLink><span className="scan-muted">我的报告 · 仅本人可见</span></div>
    {loading && <p className="scan-status" role="status"><Loader2 className="spin" size={16} /> 正在读取报告…</p>}
    {!signedIn && <div className="scan-empty"><h1>登录查看我的报告</h1><Button variant="primary" onClick={() => startOAuthLogin(window.location.href)}>登录查看</Button></div>}
    {error && <div className="page-error" role="alert">{error}<Button onClick={() => setReload(value => value + 1)}>重试</Button></div>}
    {data && <><h1>{data.platform.name}扫榜报告</h1><p className="scan-muted">{formatScanTime(data.report.createdAt)} · {data.report.sampleCount} 条样本</p><ScanReportContent {...data} onUse={useTopic} /></>}
  </main>;
}
