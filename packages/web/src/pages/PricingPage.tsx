/**
 * PricingPage —— 会员套餐承接页（/pricing）
 *
 * 站内**唯一**的购买入口：所有会员门（世界模拟引擎、模板下载、
 * 后端 403 MEMBER_REQUIRED…）都收敛到这里，不再各自直接甩去中转站。
 *
 * 分工（沿用老前端定案）：
 *   本端  展示套餐 + 当前会员状态 + 选套餐
 *   中转站 订单、支付、权益下发
 * 「立即购买」深链 `${sub2apiUrl}/purchase?plan=xxx&plan_id=N`，让收银页预选。
 *
 * 未登录时按钮变成「授权登录后购买」，授权完回到本页（returnTo=当前地址），
 * 用户不会在跳转链路里丢掉购买意图。
 */
import { useEffect, useState } from "react";
import { useSearchParams, useNavigate } from "react-router-dom";
import { Check, Crown, LogIn, ExternalLink, RefreshCw, Loader2, ChevronLeft } from "lucide-react";
import { Button, ButtonLink } from "../components/ui/Button";
import { useMembership } from "../hooks/use-membership";
import { usePlansCatalog } from "../hooks/use-plans-catalog";
import { useDragScroll } from "../hooks/use-drag-scroll";
import {
  startOAuthLogin, openRelay, openCheckout,
  consumeOAuthResult, oauthReasonText,
} from "../lib/account";
import { DEFAULT_FREE_CARD, MEMBER_BENEFITS, type PlanCode, type PlanDisplay } from "../types/plans";

/** 会员门跳过来时带的原因，用来在页头点明"为什么看到这一页"。 */
const GATE_REASONS: Readonly<Record<string, string>> = {
  simulate: "「世界模拟引擎」是会员功能",
  member_required: "该操作需要会员",
  template: "模板下载是会员权益",
  scan: "扫榜分析是会员功能",
  fast: "快速直出是会员功能",
  deconstruct: "拆书是会员功能",
};

/** 购买/领取按钮的定位钩子（宽度占满套餐卡 + 顶部间距，视觉来自统一 Button/ButtonLink）；
 *  类名同时是 PricingPage.monthly.test.tsx 的选择器契约，不能改名。 */
const PLAN_BTN_CLASS = "pr-plan-btn";

/** 文案格式约定「功能名 · 描述」：标题加重、描述换行，用户扫一眼就知道每条是什么。 */
function BenefitLine({ text }: { readonly text: string }) {
  const idx = text.indexOf(" · ");
  if (idx <= 0) return <span className="pr-benefit-line">{text}</span>;
  return (
    <span className="pr-benefit-line">
      <strong>{text.slice(0, idx)}</strong>
      <small>{text.slice(idx + 3)}</small>
    </span>
  );
}

export function PricingPage() {
  const m = useMembership();
  const catalog = usePlansCatalog();
  // Free 卡恒有兜底：免费分组没认领套餐位时用内置默认，保证「免费体验」Tab 永不开天窗。
  const freeCard = catalog.plans.find((plan): plan is typeof plan & { planCode: "free" } => plan.planCode === "free") ?? DEFAULT_FREE_CARD;
  const paidPlans = catalog.plans.filter((plan): plan is typeof plan & { planCode: Exclude<PlanCode, "free"> } => plan.planCode !== "free");
  const nav = useNavigate();
  const [params] = useSearchParams();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [planTab, setPlanTab] = useState<PlanCode>("month");
  const wallRef = useDragScroll<HTMLDivElement>();

  // 套餐位 Tab：有卡的位才出现（包月恒有）；默认落在包月，后端没配月卡时落第一个有卡的位。
  const tabs = ([
    { code: "month" as const, label: "包月" },
    { code: "quarter" as const, label: "包季" },
    { code: "year" as const, label: "包年" },
  ] as const).filter(({ code }) => paidPlans.some((plan) => plan.planCode === code));
  const activeTab = planTab === "free" || tabs.some(({ code }) => code === planTab) ? planTab : tabs[0]?.code;
  const visiblePlans = activeTab ? paidPlans.filter((plan) => plan.planCode === activeTab) : [];

  const gate = params.get("from");
  const gateText = gate ? GATE_REASONS[gate] : null;

  // 授权回跳：消费 ?oauth=... 并刷新会员状态
  useEffect(() => {
    const r = consumeOAuthResult();
    if (!r) return;
    if (r.ok) {
      setNotice("授权成功，可以选套餐了");
      void m.refresh();
      setTimeout(() => setNotice(null), 3200);
    } else {
      setError(oauthReasonText(r.reason));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    await m.refresh();
    setRefreshing(false);
  };

  const onBuy = (plan: PlanDisplay) => {
    if (!plan.planId) return;
    if (!m.loggedIn) {
      // 授权后回到本页，购买意图不丢
      startOAuthLogin(window.location.href);
      return;
    }
    openCheckout(m.sub2apiUrl, plan.planCode, plan.planId);
  };

  return (
    <div className="pr">
      <header className="pr-top">
        {/*
          这页在登录闸**外面**（未登录也要能看方案），所以它不套 AppLayout，
          也就没有全局顶栏。已登录的人从这里进来就没有回工作台的路——
          自己补一个入口，别让人只能靠浏览器后退。
        */}
        <div className="pr-top-left">
          <Button size="sm" onClick={() => nav(m.loggedIn ? "/create" : "/site")}>
            <ChevronLeft size={13} /> {m.loggedIn ? "返回工作台" : "返回首页"}
          </Button>
          <span className="pr-badge">会员套餐</span>
        </div>
        <div className="pr-top-right">
          {m.loading ? null : m.loggedIn ? (
            <>
              <span className="pr-user">{m.user?.email ?? m.user?.username ?? "已登录"}</span>
              {m.isMember ? (
                <span className="pr-tag is-member"><Crown size={12} /> {m.plan ?? "会员"}</span>
              ) : (
                <span className="pr-tag">未开通会员</span>
              )}
              <Button size="sm" onClick={() => void refresh()} disabled={refreshing}>
                {refreshing ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} 刷新
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" onClick={() => openRelay(m.sub2apiUrl, "register")}>
                去官网注册 <ExternalLink size={11} />
              </Button>
              <Button variant="primary" size="sm" onClick={() => startOAuthLogin(window.location.href)}>
                <LogIn size={13} /> 授权登录
              </Button>
            </>
          )}
        </div>
      </header>

      <main className="pr-main">
        {error && <div className="pr-alert is-error">{error}</div>}
        {notice && <div className="pr-alert is-ok">{notice}</div>}
        {gateText && !m.isMember && (
          <div className="pr-gate">{gateText} —— 开通后即可使用；不开通也能用「快速直出」继续创作。</div>
        )}

        <div className="pr-head">
          <div className="pr-eyebrow">MEMBERSHIP / 会员</div>
          <h1>一部小说的 Agent 工厂：从脑洞到成书，一条流水线</h1>
          <p className="pr-sub">
            {m.isMember && m.expiresAt
              ? `你已是会员（${m.plan ?? "会员"}）· 有效期至 ${String(m.expiresAt).replace("T", " ").slice(0, 16)}，可查看月卡套餐`
              : "天魔找选题 · 天王拆大神 · 六师写全书 · 天衍演世界 · 天工去 AI 味"}
          </p>
        </div>

        <div className="pr-benefits">
          {(catalog.memberBenefits ?? MEMBER_BENEFITS).map((b) => {
            const [title, ...rest] = b.split(" · ");
            return (
              <span key={b} className="pr-benefit"><Check size={12} /> {rest.length ? <><strong>{title}</strong> · {rest.join(" · ")}</> : b}
              </span>
            );
          })}
        </div>

        {/* 套餐位 Tab：免费体验独立成 Tab（对比锚），付费按包月/包季/包年分位——每次只看一行卡。 */}
        <div className="pr-tab-row" role="tablist" aria-label="套餐类型">
          <div className="ch-mode-row">
            <button type="button" role="tab" aria-selected={activeTab === "free"} className={`ch-mode${activeTab === "free" ? " is-on" : ""}`} onClick={() => setPlanTab("free")}>免费体验</button>
            {tabs.map(({ code, label }) => (
              <button key={code} type="button" role="tab" aria-selected={activeTab === code} className={`ch-mode${activeTab === code ? " is-on" : ""}`} onClick={() => setPlanTab(code)}>{label}</button>
            ))}
          </div>
        </div>

        <div ref={wallRef} className={`pr-plans${activeTab === "free" ? " is-single" : ""}`}>
          {activeTab === "free" ? (
            <section className="pr-plan is-free" aria-label="Free 免费套餐">
              <div className="pr-plan-head"><h2>{freeCard.name}</h2><small>{freeCard.tagline}</small></div>
              <div className="pr-plan-price"><strong>¥0</strong><span>注册即用</span></div>
              <ul className="pr-plan-benefits">{freeCard.benefits.map((b) => <li key={b}><Check size={13} /> <BenefitLine text={b} /></li>)}</ul>
              <ButtonLink variant="secondary" size="lg" className={PLAN_BTN_CLASS} href="https://gaotk.com/keys" target="_blank" rel="noreferrer">领取 Free Key <ExternalLink size={12} /></ButtonLink>
            </section>
          ) : visiblePlans.map((plan) => (
            <div key={plan.groupId} className={`pr-plan ${plan.featured ? "is-featured" : ""}`}>
              {plan.featured && <span className="pr-plan-badge">推荐套餐</span>}
              <div className="pr-plan-head">
                <h2>{plan.name}</h2>
                <small>{plan.tagline}</small>
              </div>
              <div className="pr-plan-price">
                <strong>{plan.price === null ? "—" : `¥${plan.price}`}</strong>
                <span>{plan.unit}</span>
              </div>
              <ul className="pr-plan-benefits">
                {plan.benefits.map((b) => (
                  <li key={b}><Check size={13} /> <BenefitLine text={b} /></li>
                ))}
              </ul>
              <Button
                variant={plan.featured ? "primary" : "secondary"}
                size="lg"
                className={PLAN_BTN_CLASS}
                disabled={!plan.planId}
                onClick={() => onBuy(plan)}
              >
                {m.loggedIn ? "立即购买" : "授权登录后购买"}
                <ExternalLink size={12} />
              </Button>
            </div>
          ))}
        </div>

        <p className="pr-foot">
          支付与权益下发由中转站（OpenSkoob）完成。成交价格、模型用量费用以结算页为准；购买后回到本页刷新并确认权益状态。
        </p>
      </main>
    </div>
  );
}
