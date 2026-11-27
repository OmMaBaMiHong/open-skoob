/**
 * OnboardingModal —— 全站唯一的登录/接入弹窗。
 *
 * 三步流程：① 授权登录 → ② 领取密钥 → ③ 开始创作。新用户登录回来必然
 * 没有密钥，领取是独立的中间步骤；粘贴只作为同步延迟时的折叠兜底。
 * 判定只在后端（GET /account/access-gate），本组件照结果渲染，不保存、不推导。
 *
 * 挂载点：创作首页 + RequireLogin 登录闸（未登录直接进受保护页时，看到的就是
 * 同一个弹窗）。弹出规则：没登录或没有可用密钥，每次刷新都重新弹出；
 * 点遮罩、Esc、「暂不连接」只收起本次。唯一不再弹的条件 = 有可用密钥。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Check, KeyRound, LogIn, PenLine } from "lucide-react";
import { Alert, Button, buttonClass } from "./ui";
import { consumeOAuthResult, oauthReasonText, startOAuthLogin } from "../lib/account";
import { useMembership } from "../hooks/use-membership";
import { fetchJson, fetchServiceModels, importGatewayKey, saveServiceFull, saveServicesConfig } from "../lib/api";
import { readAuth } from "../lib/auth-storage";
import "../styles/onboarding-modal.css";

const PENDING_KEY = "skoob.onboarding.pendingKey";

interface GateKey {
  readonly id: string;
  readonly name: string;
  readonly last4: string;
  readonly status: string;
}

interface GateInfo {
  readonly loggedIn: boolean;
  readonly hasKey: boolean;
  readonly keys: ReadonlyArray<GateKey>;
  readonly defaultModel: string | null;
}

/** 图标节点：圆形图标 + 名称 + 状态小字；done 顶部叠绿勾角标。 */
function FlowNode(props: { icon: ReactNode; name: string; stateText: string; state: "done" | "active" | "locked" }) {
  return (
    <div className={`onb-node is-${props.state}`}>
      <span className="onb-node-ic">
        {props.icon}
        {props.state === "done" && (
          <span className="onb-node-check"><Check size={10} /></span>
        )}
      </span>
      <span className="onb-node-name">{props.name}</span>
      <span className="onb-node-state">{props.stateText}</span>
    </div>
  );
}

/** 节点间的连接线：左侧步骤完成即填充成焚橙并带箭头。 */
function FlowLink({ filled }: { filled: boolean }) {
  return <span className={`onb-link${filled ? " is-fill" : ""}`} aria-hidden="true" />;
}

function keysBase(sub2apiUrl: string | null): string {
  return (sub2apiUrl || "https://gaotk.com").replace(/\/$/, "");
}

export function OnboardingModal({ onDismiss }: { readonly onDismiss?: () => void } = {}) {
  const membership = useMembership();
  const gateRevision = useRef(0);
  const [gate, setGate] = useState<GateInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [allDone, setAllDone] = useState(false);
  const [selectedKeyId, setSelectedKeyId] = useState("");
  const sub2apiUrl = membership.sub2apiUrl;

  useEffect(() => {
    const result = consumeOAuthResult();
    if (result && !result.ok) setError(oauthReasonText(result.reason));
  }, []);

  const loadGate = useCallback(async (refresh = false) => {
    const revision = ++gateRevision.current;
    const auth = readAuth();
    try {
      const data = await fetchJson<GateInfo>(`/account/access-gate${refresh ? "?refresh=1" : ""}`);
      if (revision === gateRevision.current && readAuth()?.token === auth?.token && data.loggedIn) setGate(data);
    } catch {
      // 无法确认密钥不代表退出登录；不伪造匿名状态。
    }
  }, []);

  useEffect(() => {
    setGate(null);
    if (!membership.loading) {
      if (membership.loggedIn) void loadGate();
      else if (!membership.stale) setGate({ loggedIn: false, hasKey: false, keys: [], defaultModel: null });
    }
    return () => { gateRevision.current += 1; };
  }, [membership.loading, membership.loggedIn, membership.stale, membership.user, loadGate]);

  /**
   * 用户跳去官方创建密钥后切回本页：窗口重新可见/获得焦点时自动重拉一次。
   * 重新读取可选密钥列表；连接仍由用户选择或粘贴后确认。
   */
  useEffect(() => {
    if (!gate?.loggedIn || gate.hasKey) return;
    const refetch = () => {
      if (document.visibilityState !== "visible") return;
      void loadGate(true);
    };
    const onVisibility = () => { if (document.visibilityState === "visible") refetch(); };
    window.addEventListener("focus", refetch);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", refetch);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [gate?.loggedIn, gate?.hasKey, loadGate]);

  /** 未登录先粘贴的密钥：授权回来后自动续存（一步到位）。 */
  const resumePendingKey = useCallback(async () => {
    const pending = sessionStorage.getItem(PENDING_KEY);
    if (!pending || !readAuth()) return;
    sessionStorage.removeItem(PENDING_KEY);
    await save(pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (gate?.loggedIn) void resumePendingKey();
  }, [gate?.loggedIn, resumePendingKey]);

  /** 密钥列表到位后自动选中第一把可用的：下拉里看到的必须 = 实际选中的，
   *  否则用户面对"显示了钥匙但按钮是灰的"这种自相矛盾。 */
  useEffect(() => {
    if (selectedKeyId || !gate?.keys.length) return;
    const firstActive = gate.keys.find((k) => k.status === "active") ?? gate.keys[0];
    if (firstActive) setSelectedKeyId(firstActive.id);
  }, [gate?.keys, selectedKeyId]);

  async function save(rawKey: string) {
    const apiKey = rawKey.trim();
    if (!apiKey) {
      setError("请先粘贴你的官方密钥");
      return;
    }
    if (!readAuth()) {
      sessionStorage.setItem(PENDING_KEY, apiKey);
      setError("已记住这把密钥：正在跳转授权，回来后自动完成。");
      startOAuthLogin(window.location.href);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await saveServiceFull({
        serviceId: "gaotk",
        apiKey,
        apiFormat: "chat",
        stream: true,
        makeDefault: true,
      });
      setAllDone(true);
      setNotice("接入完成，开始创作吧！");
      await new Promise((resolve) => setTimeout(resolve, 1800));
      setDismissed(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** 用他名下已有的密钥：按 id 导入 → 探测模型 → 设默认，明文不过前端。 */
  async function connectSelected() {
    if (!selectedKeyId) {
      setError("请先选择一把官方密钥");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await importGatewayKey(selectedKeyId);
      const models = await fetchServiceModels("gaotk");
      await saveServicesConfig({
        service: "gaotk",
        ...(models[0]?.id ? { defaultModel: models[0].id } : {}),
      });
      setAllDone(true);
      setNotice("接入完成，开始创作吧！");
      await new Promise((resolve) => setTimeout(resolve, 1800));
      setDismissed(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** 只收起本次；刷新即回，别把用户唯一的入口关死。 */
  function chooseLocal() {
    setDismissed(true);
    onDismiss?.();
  }

  // 判定全部来自后端：null=还在查；dismissed=本次收起。
  // 已登录且后端判定有可用密钥 = 不需要引导（除非刚完成接入，让绿勾闪一下再收）。
  if (membership.loading || (!membership.loggedIn && membership.stale) || gate === null || dismissed) return null;
  const gateReady = gate.loggedIn && gate.hasKey;
  if (gateReady && !allDone) return null;

  const loggedIn = gate.loggedIn;
  const hasKey = gate.hasKey;
  const hasKeys = gate.keys.length > 0;

  const s1: "done" | "active" = allDone || loggedIn ? "done" : "active";
  const s2: "done" | "active" | "locked" = allDone || hasKey ? "done" : loggedIn ? "active" : "locked";
  const s3: "done" | "active" | "locked" = allDone ? "done" : hasKey ? "active" : "locked";

  return (
    <div
      className="onb-overlay"
      role="presentation"
      onClick={chooseLocal}
      onKeyDown={(e) => { if (e.key === "Escape") chooseLocal(); }}
    >
      <section
        className="onb-card"
        role="dialog"
        aria-modal="true"
        aria-label="接入 Skoob"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="onb-title">三步开始创作</h2>
        <p className="onb-sub">授权登录 → 领取密钥 → 开始创作，一分钟走完，免费模型立即可用。</p>

        <div className="onb-flow" role="list" aria-label="接入流程">
          <FlowNode
            icon={<LogIn size={20} />}
            name="授权登录"
            stateText={s1 === "done" ? "已完成" : "当前步骤"}
            state={s1}
          />
          <FlowLink filled={s1 === "done"} />
          <FlowNode
            icon={<KeyRound size={20} />}
            name="领取密钥"
            stateText={s2 === "done" ? "已完成" : s2 === "active" ? "当前步骤" : "登录后解锁"}
            state={s2}
          />
          <FlowLink filled={s2 === "done" || s3 === "done"} />
          <FlowNode
            icon={<PenLine size={20} />}
            name="开始创作"
            stateText={s3 === "done" ? "已完成" : s3 === "active" ? "当前步骤" : "领取后解锁"}
            state={s3}
          />
        </div>

        {error && <Alert tone="warn">{error}</Alert>}

        {/* ① 未登录：给唯一的登录主行动 */}
        {s1 === "active" && (
          <div className="onb-action">
            <Button
              variant="primary"
              size="lg"
              className="onb-primary"
              onClick={() => startOAuthLogin(window.location.href)}
            >
              <LogIn size={16} />
              授权登录，免费开写
            </Button>
            <p className="onb-action-hint">官方账号一键登录；没有密钥也别慌，下一步带你领取免费密钥。</p>
          </div>
        )}

        {/* ② 领取密钥：新用户登录回来名下没有密钥，这是独立的必经步骤。
            登录态下在中转站新建的密钥不会自动同步（同步只在登录回调发生），
            所以粘贴输入框常驻——领完回来直接贴，不要让新用户找折叠。 */}
        {s2 === "active" && (
          <div className="onb-action">
            {hasKeys ? (
              <>
                <p className="onb-action-hint">这些是你账号里的官方密钥，选一把即可开始：</p>
                {gate.keys.every((k) => k.status !== "active") && (
                  <Alert tone="warn">
                    名下的密钥都不可用（可能已删除或过期）。去官方重新创建一把，领完粘贴或刷新即可。
                  </Alert>
                )}
                <select
                  className="onb-input"
                  aria-label="选择一把你的官方密钥"
                  value={selectedKeyId}
                  onChange={(e) => setSelectedKeyId(e.target.value)}
                >
                  {gate.keys.map((k) => (
                    <option key={k.id} value={k.id} disabled={k.status !== "active"}>
                      {k.name || `密钥 ··${k.last4}`} · ··{k.last4}
                      {k.status !== "active" ? "（不可用）" : ""}
                    </option>
                  ))}
                </select>
                <Button
                  variant="primary"
                  size="lg"
                  className="onb-primary"
                  disabled={busy || !selectedKeyId}
                  onClick={() => void connectSelected()}
                >
                  <PenLine size={16} />
                  {busy ? "正在连接…" : "开始创作"}
                </Button>
              </>
            ) : (
              <>
                {membership.isMember && (
                  <Alert tone="ok">
                    你的{membership.plan ?? "会员"}已生效 ✓ 还差最后一步：领取密钥并绑定，会员模型立刻可用。
                  </Alert>
                )}
                <Button
                  variant="primary"
                  size="lg"
                  className="onb-primary"
                  onClick={() => {
                    window.open(`${keysBase(sub2apiUrl)}/keys`, "_blank", "noopener");
                    // 他点完领取回来，主动重拉一次列表，别让他等缓存
                    window.setTimeout(() => { void loadGate(true); }, 4000);
                  }}
                >
                  <KeyRound size={16} />
                  去官方领取密钥
                </Button>
                <p className="onb-action-hint">
                  {membership.isMember
                    ? "你的会员已生效，去官方创建一把密钥，复制回这里粘贴即可。"
                    : "免费密钥即可开写（标 Free 的公益模型 $0 可用）。领取后把密钥粘贴到下面："}
                </p>
                <div className="onb-keyrow">
                  <input
                    className="onb-input"
                    aria-label="官方 API 密钥"
                    autoComplete="off"
                    placeholder="把领取的密钥粘贴到这里"
                    value={keyDraft}
                    onChange={(e) => setKeyDraft(e.target.value)}
                  />
                  <Button variant="secondary" size="md" type="button" disabled={busy || !keyDraft.trim()} onClick={() => void save(keyDraft)}>
                    {busy ? "连接中…" : "连接"}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}

        {notice && <Alert tone="ok">{notice}</Alert>}

        <Link to="/pricing" className={buttonClass({ variant: "secondary", size: "md" }, "onb-member")}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.735H5.81a1 1 0 0 1-.957-.735L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z" /><path d="M5 21h14" /></svg>
          不想等？开会员套餐 · 解锁旗舰模型
        </Link>

        <button type="button" className="onb-skip" onClick={chooseLocal}>
          暂不连接，使用自己的模型
        </button>
      </section>
    </div>
  );
}
