/**
 * DeAiPanel — 天工AI检测面板（页面与章节内嵌共用）
 *
 * 1. 检测：POST /deai/verdict —— 三路信号（规则/文体 · 困惑度 · AI 特征审校师）
 *    融合成实验风险分（0–1）：人工特征 0–0.5 / 疑似 AI 0.5–0.99 / AI 特征 0.99–1。
 *    检测成功即自动入库一条记录（迁移 051），source 由使用方传入标来源。
 * 2. 报告：AIGC 值 + 档位 + 各路信号 + 审校师证据 + 文体指标 + 规则命中 + 词汇建议。
 *    渲染拆在 DeAiReport（与记录详情回放共用同一份）。
 * 3. 一键改写：POST /deai/rewrite（登录可用，模型按量计费）。
 *    改写永远按钮触发，不自动跑；记录与报告不含改写——检测只做检测的事。
 *
 * 头部展示的主指标是 AIGC 值（越高越像 AI），旧的「人味分」降为辅助信息——
 * 两者方向相反，同时放大字号会读反。
 */

import { useState, useCallback, useEffect, useRef } from "react";
import { AlertTriangle, RefreshCw, FileText, Zap, Copy, Check, Crown } from "lucide-react";
import {
  deAiVerdict, deAiRewrite,
  type DeAiVerdictResponse, type DeAiRewriteResult,
} from "../lib/api";
import { useFeatureAllowed } from "../hooks/use-features";
import { readAuth } from "../lib/auth-storage";
import { startOAuthLogin } from "../lib/account";
import { useMembership } from "../hooks/use-membership";
import { Link } from "react-router-dom";
import { DeAiReport } from "./DeAiReport";
import { Button } from "./ui/Button";

interface DeAiPanelProps {
  /** 受控文本（父组件持有 textarea/正文）。 */
  readonly content: string;
  /** 记录来源：page=检测页手动，chapter=写书页章节内嵌（迁移 051）。缺省 page。 */
  readonly source?: "page" | "chapter";
  /** 来源展示名（章节块标签等），随记录入库。 */
  readonly sourceLabel?: string;
  /** 改写完成后回写文本（父组件决定是否替换原稿）。 */
  readonly onApplyRewrite?: (content: string) => void;
  /** 一次检测成功入库后回调（检测页靠它刷新记录列表）。 */
  readonly onDetected?: () => void;
  /** 工作台按书和章节保留本次会话内的报告。 */
  readonly sourceKey?: string;
}

interface DetectionSnapshot {
  readonly result: DeAiVerdictResponse;
  readonly content: string;
  readonly label?: string;
  readonly checkedAt: string;
}

export function useDeAiPanel({ content, source = "page", sourceLabel, sourceKey = source, onDetected }: DeAiPanelProps) {
  const [reports, setReports] = useState<Record<string, DetectionSnapshot>>({});
  const [rewrite, setRewrite] = useState<{ key: string; content: string; result: DeAiRewriteResult } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [rewritePending, setRewritePending] = useState<string | null>(null);
  const [error, setError] = useState<{ key: string; message: string } | null>(null);
  const [memberLocked, setMemberLocked] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // ponytail: 同时执行一次检测；跨章并行需求出现时再按 sourceKey 管理请求。
  const detecting = useRef(false);
  const rewriting = useRef(false);
  const membership = useMembership();
  const canUse = useFeatureAllowed("deai.check");
  const canRewrite = useFeatureAllowed("deai.rewrite.tool");
  const identity = readAuth()?.token;
  useEffect(() => { setReports({}); setRewrite(null); setError(null); setMemberLocked(null); }, [identity]);
  const report = reports[sourceKey] ?? null;
  const stale = report !== null && report.content !== content;

  const handleDetect = useCallback(async () => {
    if (!content.trim() || detecting.current || rewriting.current || membership.loading) return;
    const auth = readAuth();
    if (!auth) { startOAuthLogin(window.location.href); return; }
    if (!canUse) { setMemberLocked(sourceKey); return; }
    detecting.current = true;
    setPending(sourceKey);
    setError(null);
    setMemberLocked(null);
    setRewrite(null);
    try {
      const out = await deAiVerdict(content, { source, sourceLabel });
      if (readAuth()?.token !== auth.token) return;
      setReports(previous => ({ ...previous, [sourceKey]: { result: out, content, label: sourceLabel, checkedAt: new Date().toLocaleTimeString() } }));
      onDetected?.();
    } catch (e) {
      if (readAuth()?.token !== auth.token) return;
      const err = e as Error & { code?: string };
      if (err.code === "MEMBERSHIP_REQUIRED") setMemberLocked(sourceKey);
      else setError({ key: sourceKey, message: err.message });
    } finally {
      detecting.current = false;
      setPending(null);
    }
  }, [content, source, sourceLabel, sourceKey, onDetected, membership.loading, canUse]);

  const handleRewrite = useCallback(async () => {
    if (!content.trim() || detecting.current || rewriting.current || membership.loading || stale) return;
    const auth = readAuth();
    if (!auth) { startOAuthLogin(window.location.href); return; }
    if (!canRewrite) { setMemberLocked(sourceKey); return; }
    rewriting.current = true;
    setRewritePending(sourceKey);
    setError(null);
    setMemberLocked(null);
    try {
      const out = await deAiRewrite(content);
      if (readAuth()?.token === auth.token) setRewrite({ key: sourceKey, content, result: out });
    } catch (e) {
      if (readAuth()?.token !== auth.token) return;
      const err = e as Error & { code?: string };
      if (err.code === "MEMBERSHIP_REQUIRED") setMemberLocked(sourceKey);
      else setError({ key: sourceKey, message: err.message });
    } finally {
      rewriting.current = false;
      setRewritePending(null);
    }
  }, [content, sourceKey, membership.loading, canRewrite, stale]);

  const copyRewrite = useCallback(async () => {
    if (!rewrite) return;
    await navigator.clipboard.writeText(rewrite.result.rewritten).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [rewrite]);

  return { content, sourceLabel, report, result: report?.result ?? null, stale,
    rewrite: rewrite?.key === sourceKey && rewrite.content === content ? rewrite.result : null,
    loading: pending === sourceKey, rewriting: rewritePending === sourceKey,
    busy: pending !== null || rewritePending !== null,
    error: error?.key === sourceKey ? error.message : null, memberLocked: memberLocked === sourceKey,
    copied, membership, canUse, handleDetect, handleRewrite, copyRewrite };
}

export function DeAiPanel(props: DeAiPanelProps) {
  const controller = useDeAiPanel(props);
  return <DeAiPanelView controller={controller} onApplyRewrite={props.onApplyRewrite} />;
}

export function DeAiPanelView({ controller, onApplyRewrite, chapter = false, onLocate, locatableIds }: {
  readonly controller: ReturnType<typeof useDeAiPanel>;
  readonly onApplyRewrite?: (content: string) => void;
  readonly chapter?: boolean;
  readonly onLocate?: (id: string) => void;
  readonly locatableIds?: ReadonlySet<string>;
}) {
  const { content, sourceLabel, report, result, rewrite, loading, rewriting, busy, stale, error, memberLocked,
    copied, membership, canUse, handleDetect, handleRewrite, copyRewrite } = controller;
  const verdict = result?.verdict ?? null;
  const detection = result?.detection ?? null;
  const band = verdict?.band ?? null;
  const needsRewrite = band === "suspect" || band === "ai" || (band === null && detection ? !detection.passed : false);

  return (
    <div className={`deai-panel${chapter ? " is-chapter" : ""}`} aria-busy={loading}>
      <div className={chapter ? "deai-chapter-header" : undefined}>
      <div className="deai-toolbar">
        <span className="deai-title"><FileText size={14} /> {chapter ? "本章检测" : "天工AI检测"}</span>
        <div className="deai-actions">
          <Button size="sm" onClick={() => void handleDetect()} disabled={busy || membership.loading || !content.trim()}>
            {loading ? <RefreshCw size={13} className="spin" /> : <Zap size={13} />}
            {loading ? "检测中…" : error ? "重试" : result ? "重新检测" : chapter ? "检测本章" : "开始检测"}
          </Button>
          {result && needsRewrite && (
            <Button variant="primary" size="sm" onClick={() => void handleRewrite()} disabled={busy || stale}>
              {rewriting ? <RefreshCw size={13} className="spin" /> : <RefreshCw size={13} />}
              {rewriting ? "改写中…" : "一键改写"}
            </Button>
          )}
        </div>
      </div>

      {chapter && <p className="deai-page-meta">{report?.label ?? sourceLabel ?? "请选择章节"}{report && ` · ${report.content.length} 字 · ${report.checkedAt}`}</p>}
      </div>
      {stale && <div className="deai-caveat" role="status">正文已更新，此报告对应修改前版本。重新检测后才能显示当前正文标注。</div>}

      {loading && (
        <div className="deai-progress" role="status">
          正在检测{chapter ? sourceLabel ?? "本章" : "本章"} · {content.length} 字，完成后报告将在这里显示。
        </div>
      )}
      {error && <div className="deai-error" role="alert"><AlertTriangle size={13} /> {error}</div>}
      {!chapter && <p className="deai-page-meta">适用于约 2000 字的单章小说，点击开始检测后检查 AI 味并给出修改建议。</p>}
      {chapter && !result && !loading && !error && <p className="deai-page-meta">点击正文旁的「检测本章」，结论和修改建议会显示在这里。</p>}
      {(memberLocked || (!membership.loading && !canUse)) && (
        <div className="deai-locked">
          <Crown size={14} />
          <span>当前功能需要对应权益。<Link to="/pricing">开通会员</Link> 后使用。</span>
        </div>
      )}

      {result && !loading && <DeAiReport result={result} chapter={chapter} onLocate={stale ? undefined : onLocate} locatableIds={locatableIds} />}

      {rewrite && (
        <div className="deai-sec">
          <div className="deai-sec-t">
            改写结果（人味分 {rewrite.improvement >= 0 ? "+" : ""}{rewrite.improvement} → {rewrite.newScore}/100，改写后请重新检测取 AIGC 值）
          </div>
          <div className="deai-rewritten">{rewrite.rewritten}</div>
          <div className="deai-actions" style={{ marginTop: 8 }}>
            <Button size="sm" onClick={() => void copyRewrite()}>
              {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "已复制" : "复制"}
            </Button>
            {onApplyRewrite && (
              <Button variant="primary" size="sm" onClick={() => onApplyRewrite(rewrite.rewritten)}>
                替换原稿
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
