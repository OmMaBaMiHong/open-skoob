import { ModelErrorNotice } from "../components/ModelErrorNotice";
/**
 * SettingsPage —— 模型配置 + 账号会员
 *
 * 模型配置是跑通流程的前置条件：没有可用的 API Key，六步编排第一步就
 * 挂在 "Connection error."。这一页把 v1 的服务配置能力搬过来：
 *   列服务 → 填 Key → 测连通 → 选默认服务/模型 → 保存
 *
 * 后端契约见 packages/studio/src/api/server.ts 的 /api/v1/services/*。
 */
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { notifyModelConfigChanged, readModelChoice, writeModelChoice } from "../lib/model-choice";
import {
  Check, Loader2, AlertCircle, Eye, EyeOff,
  Plug, RefreshCw, User, Crown, LogOut, ExternalLink,
  Route, Trash2, Zap, LogIn, Bot, CloudUpload } from "lucide-react";
import {
  fetchServices, fetchServicesConfig, saveServicesConfig, saveServiceFull, type RentalVideoServiceInput,
  fetchServiceSecret, type ServiceSecretStatus, testService, fetchServiceModels, invalidateServiceModels, deleteService,
  fetchModelOverrides, saveModelOverrides, fetchProjectLlm,
  fetchAllModelGroups, fetchImageModelGroups,
  type ServiceListItem, type ServicesConfig, type ModelInfo, type ServiceTestResult,
  type ServiceConfigEntry, type ModelOverrideValue, type ProjectLlmInfo,
  type ModelGroup,
  type GatewayKeyInfo,
} from "../lib/api";
import { OVERRIDABLE_AGENTS } from "../types/creation-loop";
import { fetchRoutePurposes, type RoutePurpose } from "../lib/api";
import {
  fetchLlmCallAggregate, fetchLlmCalls, type LlmCallAggregateGroup,
  type LlmCallAggregateRow, type LlmCallListRow,
} from "../lib/api";
import { MyAgentTab } from "./MyAgentTab";
import { useMembership } from "../hooks/use-membership";
import { UiShellContext } from "../lib/ui-shell";
import { fetchJson } from "../lib/api";
import { useFeatureAllowed } from "../hooks/use-features";
import { Button, ButtonLink, buttonClass } from "../components/ui/Button";
import { SegmentThumb } from "../components/ui/SegmentThumb";
import { usePlansCatalog } from "../hooks/use-plans-catalog";
import { useI18n } from "../i18n";
import {
  logout, openRelay, startOAuthLogin, consumeOAuthResult, oauthReasonText,
} from "../lib/account";
import { GatewayConnection } from "../components/GatewayConnection";
import { ServiceQuickLinks } from "../components/ServiceQuickLinks";
import { listProductionVideoModels, type ProductionVideoModelCatalog } from "../lib/production-video-api";

/**
 * 把 /services/config 的 services[] 匹配到列表里的服务 id。
 * 自定义服务在配置里是 { service:"custom", name:"X" }，而列表 id 是 `custom:X`。
 */
function matchConfigEntry(
  entries: ReadonlyArray<ServiceConfigEntry>,
  serviceId: string,
): ServiceConfigEntry | undefined {
  if (serviceId.startsWith("custom:")) {
    const name = decodeURIComponent(serviceId.slice("custom:".length));
    return entries.find((e) => e.service === "custom" && (e.name ?? "") === name);
  }
  return entries.find((e) => e.service === serviceId);
}

const GROUP_LABELS: Readonly<Record<string, string>> = {
  aggregator: "中转 / 聚合",
  overseas: "海外",
  china: "国内",
  custom: "自定义",
};

export function SettingsPage({ tab }: { tab: "models" | "routing" | "account" | "agent" | "costs" }) {
  const { t } = useI18n();
  return (
    <div className="page">
      <header className="page-top">
        <nav className="page-tabs">
        <SegmentThumb />
          <NavLink to="/settings/models" className={({ isActive }) => isActive ? "is-on" : ""}>
            <Plug size={13} /> {t("settings.models")}
          </NavLink>
          <NavLink to="/settings/routing" className={({ isActive }) => isActive ? "is-on" : ""}>
            <Route size={13} /> {t("settings.routing")}
          </NavLink>
          <NavLink to="/settings/account" className={({ isActive }) => isActive ? "is-on" : ""}>
            <User size={13} /> {t("settings.account")}
          </NavLink>
          <NavLink to="/settings/agent" className={({ isActive }) => isActive ? "is-on" : ""}>
            <Bot size={13} /> {t("layout.agent_settings")}
          </NavLink>
          <NavLink to="/settings/costs" className={({ isActive }) => isActive ? "is-on" : ""}>
            <Zap size={13} /> LLM 账本
          </NavLink>
        </nav>
      </header>
      <div className="page-body">
        {tab === "models" && <NavLink className={buttonClass({ variant: "ghost", size: "sm" })} to="/model-eval">模型评测</NavLink>}
        {tab === "models" ? <ModelsTab />
          : tab === "routing" ? <RoutingTab />
          : tab === "agent" ? <MyAgentTab />
          : tab === "costs" ? <LlmCostsTab />
          : <AccountTab />}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════
   模型配置
   ══════════════════════════════════════════════════════════════════ */
/**
 * 「会员能解锁什么」——与 /pricing、官网定价区同源（usePlansCatalog）：
 * Admin 配置优先，缺省回落内置默认（月卡权益）。
 * 每条按第一个「 · 」拆成 标题 + 说明，最后保留一条快速直出（非会员也可用）。
 */
const QUICK_OUTPUT_PERK = { title: "快速直出", desc: "普通用户可用：六师完成意图卡、大纲到正文的完整编排，不调用天衍仿真" };

function MembershipPerksCard() {
  const catalog = usePlansCatalog();
  const perks = catalog.plans.map((plan) => ({
    title: plan.planCode === "free" ? `${plan.name} · ¥0` : `${plan.name} · ¥${plan.price}/月`,
    desc: plan.tagline,
  }));
  const commonPerks = (catalog.memberBenefits ?? []).map((benefit) => {
    const splitAt = benefit.indexOf(" · ");
    return splitAt > 0
      ? { title: benefit.slice(0, splitAt), desc: benefit.slice(splitAt + 3) }
      : { title: benefit, desc: "" };
  });
  return (
    <section className="st-card">
      <header className="st-card-head">会员能解锁什么</header>
      <ul className="st-perks">
        {[...perks, ...commonPerks].map((perk) => (
          <li key={perk.title}>
            <b>{perk.title}</b>
            <span>{perk.desc}</span>
          </li>
        ))}
        <li>
          <b>{QUICK_OUTPUT_PERK.title}</b>
          <span>{QUICK_OUTPUT_PERK.desc}</span>
        </li>
      </ul>
    </section>
  );
}

function ModelsTab() {
  const byokAllowed = useFeatureAllowed("models.byok");
  const { sub2apiUrl: siteUrl } = useMembership();
  const [services, setServices] = useState<ReadonlyArray<ServiceListItem>>([]);
  const [config, setConfig] = useState<ServicesConfig | null>(null);
  /** 项目顶层生效值：服务条目没写 stream/temperature 时用它兜底显示。 */
  const [projectLlm, setProjectLlm] = useState<ProjectLlmInfo>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [list, cfg, proj] = await Promise.all([
        fetchServices(true),
        fetchServicesConfig(),
        fetchProjectLlm().catch(() => ({} as ProjectLlmInfo)),
      ]);
      setServices(list);
      setConfig(cfg);
      setProjectLlm(proj);
      setSelected((prev) => prev ?? cfg.service ?? list.find((s) => s.connected)?.service ?? list[0]?.service ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取服务配置失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  /** 按分组归类，已连接的排前面。 */
  const grouped = useMemo(() => {
    const map = new Map<string, ServiceListItem[]>();
    for (const s of services) {
      const g = s.group ?? "custom";
      (map.get(g) ?? map.set(g, []).get(g)!).push(s);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(b.connected) - Number(a.connected));
    }
    return [...map.entries()];
  }, [services]);

  const connectedCount = services.filter((s) => s.connected).length;
  const selectedService = services.find((service) => service.service === selected);

  if (loading) {
    return <div className="st-loading"><Loader2 size={20} className="spin" /> 读取配置中…</div>;
  }

  return (
    <div className="st-models">
      <aside className="st-list">
        <div className="st-list-head">
          服务商
          <span className="st-list-count">{connectedCount} 个已连接</span>
        </div>
        {/* 新建自定义服务入口：后端支持 custom 服务，前端此前缺入口。
            自备 Key 接入受「C端功能映射」控制，映射收走时只能用已接入的服务。 */}
        {byokAllowed && (
          <button
            className={`st-svc ${creating ? "is-on" : ""}`}
            onClick={() => { setCreating(true); setSelected(null); setError(null); setNotice(null); }}
          >
            <span className="st-svc-dot" />
            <span className="st-svc-label">＋ 新增自定义服务</span>
          </button>
        )}
        {grouped.map(([group, list]) => (
          <div key={group} className="st-group">
            <div className="st-group-label">{GROUP_LABELS[group] ?? group}</div>
            {list.map((s) => (
              <button
                key={s.service}
                className={`st-svc ${selected === s.service ? "is-on" : ""}`}
                onClick={() => { setSelected(s.service); setCreating(false); setError(null); setNotice(null); }}
              >
                <span className={`st-svc-dot ${s.connected ? "is-connected" : ""}`} />
                <span className="st-svc-label">{s.label}</span>
                {config?.service === s.service && <span className="st-svc-default">默认</span>}
              </button>
            ))}
          </div>
        ))}
      </aside>

      <main className="st-detail">
        {error && <div className="st-error"><AlertCircle size={14} /> {error}</div>}
        {notice && <div className="st-notice"><Check size={14} /> {notice}</div>}
        {creating ? (
          <ServiceDetail
            key="new-custom"
            service={{ service: "custom", label: "新增自定义服务", group: "custom", connected: false }}
            isDefault={false}
            defaultModel={null}
            configEntry={undefined}
            projectLlm={projectLlm}
            siteUrl={siteUrl}
            isCreating
            onCreated={(id) => {
              setCreating(false);
              setSelected(id);
              setNotice(`已新增 ${id}`);
              setTimeout(() => setNotice(null), 2600);
              void reload();
            }}
            onChanged={() => void reload()}
          />
        ) : selectedService ? (
          <ServiceDetail
            key={selectedService.service}
            service={selectedService}
            isDefault={config?.service === selectedService.service}
            defaultModel={config?.defaultModel ?? null}
            configEntry={matchConfigEntry(config?.services ?? [], selectedService.service)}
            projectLlm={projectLlm}
            siteUrl={siteUrl}
            onChanged={() => void reload()}
          />
        ) : (
          <div className="st-empty">左侧选一个服务商，或点「＋ 新增自定义服务」</div>
        )}
      </main>
    </div>
  );
}

/* ── 单个服务商详情 ── */
/**
 * 后端/上游的错误未必是字符串——上游把 `{code, message}` 原样透出时，
 * 直接塞进 JSX 会让整页白屏（"Objects are not valid as a React child"）。
 * 一个连接失败不该炸掉整个设置页，所以在这里统一压成文本。
 */
function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string" && msg) return msg;
    try { return JSON.stringify(error); } catch { /* 循环引用，落到下面 */ }
  }
  return "连接失败";
}

const CUSTOM_SERVICE_TYPES = [
  { id: "api", label: "OpenAI 兼容 API" },
  { id: "ssh", label: "租用 GPU（SSH）" },
] as const;
type CustomServiceType = (typeof CUSTOM_SERVICE_TYPES)[number]["id"];

function ServiceDetail({
  service, isDefault, defaultModel, configEntry, projectLlm, siteUrl, onChanged,
  isCreating, onCreated,
}: {
  readonly service: ServiceListItem;
  readonly isDefault: boolean;
  readonly defaultModel: string | null;
  readonly configEntry: ServiceConfigEntry | undefined;
  readonly projectLlm: ProjectLlmInfo;
  /** 中转站地址，用于「去哪申请 key」的链接。 */
  readonly siteUrl: string | null;
  readonly onChanged: () => void;
  /** 新建态：正在新增一个自定义服务（service 是临时占位）。 */
  readonly isCreating?: boolean;
  /** 新建态保存成功回调，参数为该自定义服务的完整 id（`custom:<name>`）。 */
  readonly onCreated?: (serviceId: string) => void;
}) {
  // 新建态 service.service="custom"，isCreating 时按自定义服务处理
  const [newServiceType, setNewServiceType] = useState<CustomServiceType>("api");
  const serviceTypeId = useId();
  const [newVideoService] = useState(() => isCreating ? "local-h3:" + crypto.randomUUID() : service.service);
  const isVideo = service.kind === "video" || (isCreating && newServiceType === "ssh");
  const isCustom = isVideo || service.service === "custom" || service.service.startsWith("custom:");
  const isGateway = service.service === "gaotk" && !isCreating;
  const [gatewayKey, setGatewayKey] = useState<GatewayKeyInfo | null>(null);

  const [apiKey, setApiKey] = useState("");
  /*
   * 已存的 key **只有状态，没有明文**——后端不提供把 key 读回来的接口。
   * 所以输入框永远从空开始：空 = 不改；填了 = 覆盖。
   */
  const [savedKey, setSavedKey] = useState<ServiceSecretStatus>({ configured: false, last4: "" });
  const [reveal, setReveal] = useState(false);
  // 协议与流式：选错就是连不上。项目里 stream=false 时后端不发 draft:delta，
  // 整段响应走 POST 返回体——前端行为会跟着变，所以必须能在这里看到和改。
  const [apiFormat, setApiFormat] = useState<"chat" | "responses">("chat");
  const [stream, setStream] = useState(true);
  const [temperature, setTemperature] = useState("0.7");
  const [baseUrl, setBaseUrl] = useState("");
  const [customName, setCustomName] = useState("");
  const [sshEndpoint, setSshEndpoint] = useState("");
  const [workerDir, setWorkerDir] = useState("");
  const [comfyDir, setComfyDir] = useState("");
  const [remotePython, setRemotePython] = useState("");

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [result, setResult] = useState<ServiceTestResult | null>(null);
  const [models, setModels] = useState<ReadonlyArray<ModelInfo>>([]);
  const [showVideoModels, setShowVideoModels] = useState(false);
  const [selectedModel, setSelectedModel] = useState(isDefault ? defaultModel ?? "" : "");
  const [loadingModels, setLoadingModels] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const modelLoad = useRef(0);
  const pendingGatewaySync = useRef<string | null>(null);

  useEffect(() => { setSelectedModel(isDefault ? defaultModel ?? "" : ""); }, [service.service, isDefault, defaultModel]);

  // 切换服务时清理提示；保存后的配置回填不抹掉成功反馈。
  useEffect(() => { setResult(null); setMsg(null); setModels([]); }, [service.service, isCreating]);

  // 换服务商或保存后，把数据库配置回填到表单。
  useEffect(() => {
    setApiFormat(configEntry?.apiFormat ?? "chat");
    // 服务条目没写 stream/temperature 时，用项目顶层的生效值回填，
    // 而不是控件默认值——否则会把「实际非流式」显示成「流式开启」，
    // 用户一保存就真把 stream:true 写进去了。
    setStream(configEntry?.stream ?? projectLlm.stream ?? true);
    setTemperature(String(configEntry?.temperature ?? projectLlm.temperature ?? 0.7));
    setBaseUrl(configEntry?.baseUrl ?? "");
    setCustomName(configEntry?.name ?? "");
    setSshEndpoint(configEntry?.sshEndpoint ?? "");
    setWorkerDir(configEntry?.rentalPaths?.workerDir ?? "");
    setComfyDir(configEntry?.rentalPaths?.comfyDir ?? "");
    setRemotePython(configEntry?.rentalPaths?.python ?? "");
    // 新建态不拉已有 secret（占位 id "custom" 会读到别的 custom 服务的状态）
    setApiKey("");
    if (!isCreating) {
      void fetchServiceSecret(service.service)
        .then(setSavedKey)
        .catch(() => setSavedKey({ configured: false, last4: "" }));
    } else {
      setSavedKey({ configured: false, last4: "" });
    }
  }, [service.service, configEntry, projectLlm, isCreating]);

  const loadModels = useCallback(async (refresh = false) => {
    const request = ++modelLoad.current;
    setLoadingModels(true);
    if (refresh) setResult(null);
    try {
      const available = await fetchServiceModels(service.service, refresh, isGateway ? gatewayKey?.id ?? "" : undefined);
      if (request !== modelLoad.current) return;
      setModels(available);
      if (isGateway) setSelectedModel(model => available.some(item => item.id === model) ? model : "");
      if (refresh) notifyModelConfigChanged(false, service.service);
    }
    catch (e) {
      if (request !== modelLoad.current) return;
      setModels([]);
      setResult({ ok: false, error: e instanceof Error ? e.message : "读取模型列表失败" });
    }
    finally { if (request === modelLoad.current) setLoadingModels(false); }
  }, [service.service, isGateway, gatewayKey?.id]);

  useEffect(() => {
    if (isGateway && !gatewayKey) { ++modelLoad.current; setModels([]); setLoadingModels(false); return; }
    const refresh = gatewayKey !== null && pendingGatewaySync.current === gatewayKey.id;
    pendingGatewaySync.current = null;
    if (service.connected || gatewayKey) void loadModels(refresh);
    return () => { ++modelLoad.current; };
  }, [service.connected, gatewayKey?.id, isGateway, loadModels]);

  const selectGatewayKey = useCallback((key: GatewayKeyInfo | null, refreshModels = false) => {
    if (key?.id === gatewayKey?.id) {
      setGatewayKey(key);
      if (refreshModels && key) void loadModels(true);
      return;
    }
    pendingGatewaySync.current = refreshModels ? key?.id ?? null : null;
    ++modelLoad.current;
    setGatewayKey(key); setModels([]); setResult(null); setMsg(null);
  }, [gatewayKey?.id, loadModels]);

  function rentalVideoInput(): RentalVideoServiceInput {
    return {
      service: newVideoService, name: customName.trim(), baseUrl: baseUrl.trim() || "http://127.0.0.1:6006",
      sshEndpoint: sshEndpoint.trim(),
      rentalPaths: { workerDir: workerDir.trim() || undefined, comfyDir: comfyDir.trim() || undefined, python: remotePython.trim() || undefined },
      ...(apiKey.trim() ? { sshCredential: apiKey } : {}),
    };
  }

  const test = async () => {
    const request = modelLoad.current;
    setTesting(true); setResult(null); setMsg(null);
    try {
      const r = await testService(isVideo ? newVideoService : service.service, isVideo
        ? { apiKey: "", ...(sshEndpoint.trim() ? { rentalVideo: rentalVideoInput() } : { baseUrl: baseUrl.trim() }) }
        : { apiKey, apiFormat, stream,
          ...(isGateway ? { gatewayKeyId: gatewayKey?.id ?? "" } : {}),
          ...(isCustom ? { baseUrl: baseUrl.trim() } : {}),
        });
      if (request !== modelLoad.current) return;
      setResult(r);
      const available = r.ok ? r.models ?? [] : [];
      setModels(available);
      if (r.ok && r.catalogSynced) {
        setSelectedModel(model => available.some(item => item.id === model) ? model : "");
        invalidateServiceModels(service.service);
        notifyModelConfigChanged(false, service.service);
      }
      // 后端探测出的真实协议/流式回填表单，用户能看到被纠正成什么
      if (r.ok && r.detected) {
        if (r.detected.apiFormat === "chat" || r.detected.apiFormat === "responses") {
          setApiFormat(r.detected.apiFormat);
        }
        if (typeof r.detected.stream === "boolean") setStream(r.detected.stream);
        if (isCustom && r.detected.baseUrl) setBaseUrl(r.detected.baseUrl);
      }
    } catch (e) {
      if (request !== modelLoad.current) return;
      setModels([]);
      setResult({ ok: false, error: e instanceof Error ? e.message : "测试失败" });
    } finally { setTesting(false); }
  };

  const save = async () => {
    setSaving(true); setMsg(null); setResult(null);
    try {
      if (isVideo) {
        await saveServicesConfig(sshEndpoint.trim()
          ? { rentalVideo: rentalVideoInput() }
          : { services: [{ service: service.service, name: customName.trim(), baseUrl: baseUrl.trim() }] });
        if (isCreating) onCreated?.(newVideoService);
        else onChanged();
        setMsg("配置已保存");
        return;
      }
      // 新建态：用自定义名派生完整服务 id（`custom:<name>`），探测与落盘都用它。
      const svcId = isCreating ? `custom:${customName.trim() || "Custom"}` : service.service;
      const r = await saveServiceFull({
        serviceId: svcId,
        makeDefault: true,
        defaultModel: selectedModel,
        apiKey, apiFormat, stream,
        ...(isGateway ? { gatewayKeyId: gatewayKey?.id ?? "" } : {}),
        temperature: temperature.trim() === "" ? 0.7 : Number(temperature),
        isCustom,
        ...(isCustom ? { baseUrl: baseUrl.trim(), customName: customName.trim() } : {}),
      });
      setResult({ ok: true, modelCount: r.models.length, ...(r.detected ? { detected: r.detected } : {}) });
      if (isCreating) {
        onCreated?.(svcId);
      }
      if (isGateway) setSavedKey(await fetchServiceSecret(service.service));
      setMsg(`全局默认模型已保存：${selectedModel}${gatewayKey ? `，Key ${gatewayKey.name || "未命名"} · 尾号 ${gatewayKey.last4}` : ""}。后续默认请求将使用此配置。`);
      onChanged();
      void loadModels(true);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "保存失败");
    } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!window.confirm(`删除「${service.label}」的配置和密钥？`)) return;
    setDeleting(true); setMsg(null);
    try {
      await deleteService(service.service);
      if (readModelChoice()?.service === service.service) writeModelChoice(null);
      setApiKey(""); setModels([]); setResult(null);
      setMsg("配置已删除");
      onChanged();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "删除失败");
    } finally { setDeleting(false); }
  };

  const busy = saving || testing || deleting;
  const canConnect = isVideo ? Boolean(customName.trim() && (sshEndpoint.trim()
    ? (apiKey.trim() || savedKey.configured) : (!isCreating && !configEntry?.sshEndpoint && baseUrl.trim()))) : isGateway ? Boolean(gatewayKey) : Boolean(apiKey.trim() || savedKey.configured || isCustom);

  function selectServiceType(next: CustomServiceType) {
    if (next === newServiceType) return;
    setNewServiceType(next);
    setApiKey("");
    setReveal(false);
    setBaseUrl("");
    setModels([]);
    setSelectedModel("");
    setResult(null);
    setMsg(null);
  }

  const fields = (
    <>
      {isCustom && (
        <div className="st-grid2">
          <section className="st-field">
            <label htmlFor="model-service-name">服务名称</label>
            <input id="model-service-name" value={customName} onChange={(e) => setCustomName(e.target.value)} placeholder="例如：本地 Ollama" />
          </section>
          {isVideo ? <section className="st-field">
            <label htmlFor="model-service-ssh">SSH 地址</label>
            <input id="model-service-ssh" value={sshEndpoint} onChange={event => setSshEndpoint(event.target.value)}
              placeholder="ssh://root@gpu.example.com:22" spellCheck={false} />
          </section> : <section className="st-field">
            <label htmlFor="model-service-base-url">Base URL</label>
            <input id="model-service-base-url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)}
              placeholder="https://api.example.com/v1" spellCheck={false} />
          </section>}
        </div>
      )}

      {isGateway && (
        <GatewayConnection selected={gatewayKey} onSelected={selectGatewayKey} activeKeyId={savedKey.upstreamId} disabled={busy} />
      )}

      {/* 中转站的 Key 只走上面的授权列表（想手填请用「新增自定义服务」）；其余服务商保留手填。 */}
      {!isVideo && !(service.service === "gaotk" && !isCreating) && (
        <section className="st-field">
          <label>API Key</label>
          <div className="st-key-row">
            <input
              type={reveal ? "text" : "password"} value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={savedKey.configured
                ? `已保存${savedKey.last4 ? ` ····${savedKey.last4}` : ""}，留空则不修改`
                : "粘贴该服务商的 API Key"}
              spellCheck={false}
            />
            <Button size="sm" className={`st-icon-btn`} onClick={() => setReveal((v) => !v)} title={reveal ? "隐藏" : "显示"} aria-label={reveal ? "隐藏" : "显示"}>
              {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
            </Button>
          </div>
        </section>
      )}

      {isVideo && <>
        <section className="st-field">
          <label htmlFor="model-service-base-url">ComfyUI 内部地址</label>
          <input id="model-service-base-url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)}
            placeholder="http://127.0.0.1:6006" spellCheck={false} />
        </section>
        {(isCreating || sshEndpoint || configEntry?.sshEndpoint) && <section className="st-field">
          <label htmlFor="model-service-ssh-credential">SSH 密码或私钥</label>
          <textarea id="model-service-ssh-credential" rows={2} value={apiKey} onChange={event => setApiKey(event.target.value)}
            placeholder={savedKey.configured ? "已保存，留空沿用" : "粘贴 SSH 密码或未加密私钥"} autoComplete="off" spellCheck={false}
            className={reveal ? undefined : "st-masked-credential"} />
          <Button size="sm" variant="ghost" aria-label={reveal ? "隐藏 SSH 凭据" : "显示 SSH 凭据"} onClick={() => setReveal(value => !value)}>
            {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
          </Button>
        </section>}
        {(isCreating || sshEndpoint || configEntry?.sshEndpoint) && <details className="st-advanced">
          <summary>远端路径</summary>
          <section className="st-field">
            <label htmlFor="model-service-h3-dir">H3 工作流目录（含 workflow.json）</label>
            <input id="model-service-h3-dir" value={workerDir} onChange={event => setWorkerDir(event.target.value)} placeholder="/root/skoob-h3/worker" />
          </section>
          <section className="st-field">
            <label htmlFor="model-service-comfy-dir">ComfyUI 目录</label>
            <input id="model-service-comfy-dir" value={comfyDir} onChange={event => setComfyDir(event.target.value)} placeholder="/root/ComfyUI" />
          </section>
          <section className="st-field">
            <label htmlFor="model-service-python">远端 Python</label>
            <input id="model-service-python" value={remotePython} onChange={event => setRemotePython(event.target.value)} placeholder="python3" />
          </section>
        </details>}
      </>}

      {/* 协议 / 流式：踩过坑的两个字段，必须可见可改 */}
      {isVideo ? <section className="st-field">
        <label htmlFor="model-service-protocol">协议类型</label>
        <input id="model-service-protocol" value="ComfyUI" readOnly />
      </section> : <div className="st-grid2">
        <section className="st-field">
          <label>协议类型</label>
          <select value={apiFormat} onChange={(e) => setApiFormat(e.target.value as "chat" | "responses")} disabled={busy}>
            <option value="chat">Chat / Completions</option>
            <option value="responses">Responses</option>
          </select>
          <div className="st-field-hint">选错会直接连不上；测试连接会自动纠正。</div>
        </section>
        <section className="st-field">
          <label>流式响应</label>
          <label className="st-check">
            <input type="checkbox" checked={stream} onChange={(e) => setStream(e.target.checked)} disabled={busy} />
            <span>{stream ? "开启" : "关闭"}</span>
          </label>
          <div className="st-field-hint">
            关闭时后端不发流式增量，整段响应随请求返回。
            {configEntry?.stream === undefined && projectLlm.stream !== undefined
              && `　当前值来自项目全局（${projectLlm.stream ? "开" : "关"}），保存后会固定到本服务商。`}
          </div>
        </section>
      </div>}

      {!isVideo && <section className="st-field">
        <label htmlFor="global-default-model">全局默认模型</label>
        <select id="global-default-model" value={selectedModel} onChange={e => setSelectedModel(e.target.value)} disabled={busy}>
          <option value="">请选择模型</option>
          {selectedModel && !models.some(m => m.id === selectedModel) && <option value={selectedModel}>{selectedModel}（当前不可用，请重新选择）</option>}
          {models.map(m => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
        </select>
        <div className="st-field-hint">保存后覆盖旧默认，对所有书生效。新接入的模型请先测试连接，再选择。</div>
      </section>}

      <div className="st-actions-row">
        <Button size="sm" onClick={() => void test()} disabled={busy || !canConnect}>
          {testing ? <Loader2 size={13} className="spin" /> : <Plug size={13} />} 测试连接
        </Button>
        <Button variant="primary" size="sm" onClick={() => void save()} disabled={busy || loadingModels || !canConnect}>
          {saving ? <Loader2 size={13} className="spin" /> : null} {isVideo ? "保存配置" : "保存并设为默认"}
        </Button>
        {msg && <span className="st-field-msg">{msg}</span>}
      </div>

      {result && !result.ok && <ModelErrorNotice error={errorText(result.error)} title="连接失败" />}
      {result?.ok && (
        <section className="st-result is-ok">
          <Check size={15} />
          <div>
            <div className="st-result-title">连接成功 · 探测到 {result.modelCount} 个模型</div>
            <div className="st-result-meta">
              {result.detected?.apiFormat && <span>协议 {result.detected.apiFormat}</span>}
              {result.detected?.stream !== undefined && <span>流式 {result.detected.stream ? "支持" : "不支持"}</span>}
              {result.detected?.baseUrl && <span className="st-result-url">{result.detected.baseUrl}</span>}
            </div>
          </div>
        </section>
      )}

      <section className="st-field">
        <label>
          可用模型
          <Button variant="ghost" size="sm" className={`st-link-btn`} onClick={() => void loadModels(true)} disabled={busy || loadingModels || (isGateway && !gatewayKey)}>
            <RefreshCw size={11} className={loadingModels ? "spin" : ""} /> 刷新
          </Button>
        </label>
        {loadingModels ? (
          <div className="st-models-empty"><Loader2 size={14} className="spin" /> 探测中…</div>
        ) : models.length === 0 ? (
          <div className="st-models-empty">
            {service.connected ? "未探测到模型，试试「测试连接」或刷新" : "先配置 API Key"}
          </div>
        ) : (
          <div className="st-model-grid">
            {models.map((m) => isVideo ? <span key={m.id} className="st-model"><span className="st-model-name">{m.id}</span></span> : (
              <button
                key={m.id}
                className={`st-model ${selectedModel === m.id ? "is-on" : ""}`}
                onClick={() => setSelectedModel(m.id)}
                disabled={busy}
                title={`选择后点击保存${m.contextWindow ? ` · 上下文 ${m.contextWindow.toLocaleString()}` : ""}`}
              >
                <span className="st-model-name">{m.name || m.id}</span>
                {m.contextWindow ? <span className="st-model-ctx">{Math.round(m.contextWindow / 1000)}k</span> : null}
                {selectedModel === m.id && <Check size={12} className="st-model-check" />}
              </button>
            ))}
          </div>
        )}
      </section>

      {!isCreating && !isVideo && service.connected && <details className="st-advanced" onToggle={event => setShowVideoModels(event.currentTarget.open)}>
        <summary>视频模型</summary>
        {showVideoModels && <ServiceVideoModels service={service.service} />}
      </details>}

      {!isVideo && <details className="st-advanced">
        <summary>高级参数</summary>
        <section className="st-field">
          <label>temperature</label>
          <div className="st-range-row">
            <input
              type="range" min="0" max="2" step="0.05"
              value={temperature} onChange={(e) => setTemperature(e.target.value)}
            />
            <input
              type="number" min="0" max="2" step="0.05"
              value={temperature} onChange={(e) => setTemperature(e.target.value)}
              className="st-range-num"
            />
          </div>
          <div className="st-field-hint">保存时随服务配置一起写入。</div>
        </section>
      </details>}
    </>
  );

  return (
    <div className="st-svc-detail">
      <header className="st-svc-head">
        <div>
          <h2>{service.label}</h2>
          {!isCreating && <div className="st-svc-id">{service.service}</div>}
          <ServiceQuickLinks serviceId={service.service} siteUrl={siteUrl} />
        </div>
        <div className="st-svc-actions">
          {isDefault && <span className="st-tag is-ok"><Check size={12} /> 当前全局默认：{defaultModel || "未设置"}</span>}
          {!isCreating && (service.connected || isCustom) && (
            <Button variant="danger" size="sm" onClick={() => void remove()} disabled={busy}>
              <Trash2 size={13} /> 删除配置
            </Button>
          )}
        </div>
      </header>

      {isCreating ? <>
        <section className="page-tabs st-field" role="tablist" aria-label="接入方式" onKeyDown={event => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? "api" : event.key === "End" ? "ssh"
            : newServiceType === "api" ? "ssh" : "api";
          selectServiceType(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`[id="${serviceTypeId}-${next}"]`)?.focus();
        }}>
          <SegmentThumb />
          {CUSTOM_SERVICE_TYPES.map(type => (
            <Button key={type.id} id={`${serviceTypeId}-${type.id}`} variant="ghost" role="tab"
              className={type.id === newServiceType ? "is-on" : undefined}
              aria-selected={type.id === newServiceType} aria-controls={`${serviceTypeId}-panel`}
              tabIndex={type.id === newServiceType ? 0 : -1} onClick={() => selectServiceType(type.id)}>
              {type.label}
            </Button>
          ))}
        </section>
        <section id={`${serviceTypeId}-panel`} role="tabpanel" aria-labelledby={`${serviceTypeId}-${newServiceType}`}>
          {fields}
        </section>
      </> : fields}
    </div>
  );
}

function ServiceVideoModels({ service }: { service: string }) {
  const [catalog, setCatalog] = useState<ProductionVideoModelCatalog>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCatalog(undefined);
    setError("");
    void listProductionVideoModels(service, controller.signal)
      .then(value => { if (!controller.signal.aborted) setCatalog(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "读取视频模型失败"); });
    return () => controller.abort();
  }, [service, revision]);
  return <section className="st-field" aria-label="当前服务的视频能力">
    <Button size="sm" variant="ghost" className="st-link-btn" aria-label="刷新视频能力" disabled={!catalog && !error} onClick={() => setRevision(value => value + 1)}><RefreshCw size={12} /> 刷新</Button>
    {error ? <p role="alert" className="st-models-empty">{error}</p>
      : !catalog ? <p role="status" className="st-models-empty">读取视频能力中…</p>
      : !catalog.models.length ? <p className="st-models-empty">{catalog.message || "当前服务没有可用的视频模型"}</p>
      : <div className="st-model-grid">{catalog.models.map(model => <span className="st-model st-model--video" key={model.id}>
        <span className="st-model-name">{model.id}</span>
        <small className="st-model-ctx">{model.resolutions.join(" / ")} · {model.durationRange.min}–{model.durationRange.max} 秒</small>
      </span>)}</div>}
  </section>;
}

/* ══════════════════════════════════════════════════════════════════
   模型路由：每个 agent 走哪个模型
   ══════════════════════════════════════════════════════════════════ */
/** 下拉里一个选项 = 服务商 + 模型；用不可能出现在 id 里的分隔符编码。 */
const PICK_SEP = "\u001f";

interface RoutePick {
  /** null = 默认服务商；否则是 secrets / llm.services 的 key（deepseek / custom:openrouter）。 */
  readonly service: string | null;
  readonly model: string;
}

function encodePick(p: RoutePick): string {
  return `${p.service ?? ""}${PICK_SEP}${p.model}`;
}

function decodePick(v: string): RoutePick {
  const idx = v.indexOf(PICK_SEP);
  if (idx < 0) return { service: null, model: v };
  return { service: v.slice(0, idx) || null, model: v.slice(idx + 1) };
}

function RoutingTab() {
  /**
   * 用途清单来自后端（llm_route_purpose 表）。
   *
   * 拿不到就用前端内置的那份兜底——全新部署没跑种子脚本时表是空的，
   * 那时也得能配路由，不能白屏。
   */
  const [purposes, setPurposes] = useState<ReadonlyArray<RoutePurpose>>(
    OVERRIDABLE_AGENTS.map((a) => ({
      id: a.id, label: a.label, description: a.description, needsStrong: a.needsStrong ?? false,
    })),
  );
  useEffect(() => {
    let live = true;
    void fetchRoutePurposes().then((list) => {
      if (live && list.length > 0) setPurposes(list);
    });
    return () => { live = false; };
  }, []);

  const [picks, setPicks] = useState<Record<string, RoutePick>>({});
  /** 原始值：用户没动的行原样写回（手写 baseUrl 的旧形态不能被抹掉）。 */
  const [raw, setRaw] = useState<Record<string, ModelOverrideValue>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [groups, setGroups] = useState<ReadonlyArray<ModelGroup>>([]);
  const [imageGroups, setImageGroups] = useState<ReadonlyArray<ModelGroup>>([]);
  const [defaultService, setDefaultService] = useState<string | null>(null);
  const [defaultModel, setDefaultModel] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [ov, cfg, allGroups, allImageGroups] = await Promise.all([
          fetchModelOverrides(),
          fetchServicesConfig(),
          fetchAllModelGroups().catch(() => [] as ReadonlyArray<ModelGroup>),
          typeof fetchImageModelGroups === "function" ? fetchImageModelGroups(false, faults => setError(Object.values(faults).join("\n") || null)).catch(error => { setError(error instanceof Error ? error.message : String(error)); return []; }) : Promise.resolve([] as ReadonlyArray<ModelGroup>),
        ]);
        const next: Record<string, RoutePick> = {};
        for (const [agent, v] of Object.entries(ov)) {
          next[agent] = typeof v === "string"
            ? { service: null, model: v }
            : { service: v.service ?? null, model: v.model };
        }
        setPicks(next);
        setRaw(ov);
        setDefaultService(cfg.service);
        setDefaultModel(cfg.defaultModel);
        setGroups(allGroups);
        setImageGroups(allImageGroups);
      } catch (e) {
        setError(e instanceof Error ? e.message : "读取失败");
      } finally { setLoading(false); }
    })();
  }, []);

  const syncRoutingModels = async () => {
    setSyncing(true); setError(null); setNotice(null);
    let imageError = "";
    try {
      const [allGroups, allImageGroups] = await Promise.all([
        fetchAllModelGroups(true),
        typeof fetchImageModelGroups === "function" ? fetchImageModelGroups(true, faults => { imageError = Object.values(faults).join("\n"); }).catch(error => { imageError = error instanceof Error ? error.message : String(error); return null; }) : Promise.resolve([] as ReadonlyArray<ModelGroup>),
      ]);
      setGroups(allGroups);
      if (allImageGroups) setImageGroups(allImageGroups);
      for (const g of allGroups) invalidateServiceModels(g.service);
      notifyModelConfigChanged(false, "*");
      if (imageError) { setError(imageError); return; }
      setNotice("模型列表已同步");
      setTimeout(() => setNotice(null), 2600);
    } catch (e) {
      setError(e instanceof Error ? e.message : "同步模型列表失败");
    } finally { setSyncing(false); }
  };

  const setPick = (agent: string, pick: RoutePick | null) => {
    setTouched((prev) => new Set(prev).add(agent));
    setPicks((prev) => {
      const n = { ...prev };
      if (pick && pick.model.trim()) n[agent] = pick; else delete n[agent];
      return n;
    });
  };

  const save = async () => {
    setSaving(true); setError(null);
    try {
      const payload: Record<string, ModelOverrideValue> = {};
      for (const agent of new Set([...Object.keys(raw), ...Object.keys(picks)])) {
        if (!touched.has(agent)) {
          if (raw[agent] !== undefined) payload[agent] = raw[agent]!;
          continue;
        }
        const p = picks[agent];
        if (!p || !p.model.trim()) continue;
        // 默认服务商只存模型 id（旧形态，处处兼容）；别家服务商存 { model, service }。
        payload[agent] = !p.service || p.service === defaultService
          ? p.model.trim()
          : { model: p.model.trim(), service: p.service };
      }
      await saveModelOverrides(payload);
      setRaw(payload);
      setTouched(new Set());
      setNotice("模型路由已保存");
      setTimeout(() => setNotice(null), 2600);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally { setSaving(false); }
  };

  if (loading) return <div className="st-loading"><Loader2 size={20} className="spin" /> 读取模型路由…</div>;

  const configured = Object.values(picks).filter((v) => v.model.trim()).length;
  const textKnown = new Set(groups.flatMap((g) => g.models.map((m) => encodePick({ service: g.service === defaultService ? null : g.service, model: m.id }))));
  const imageKnown = new Set(imageGroups.flatMap((g) => g.models.map((m) => encodePick({ service: g.service === defaultService ? null : g.service, model: m.id }))));
  const labelOf = (service: string | null) => service
    ? (groups.find((g) => g.service === service)?.label ?? imageGroups.find((g) => g.service === service)?.label ?? service)
    : "默认服务商";

  return (
    <div className="st-routing">
      {error && <div className="st-error"><AlertCircle size={14} /> {error}</div>}
      {notice && <div className="st-notice"><Check size={14} /> {notice}</div>}

      <section className="st-card">
        <header className="st-card-head">
          <Route size={15} /> Agent 模型路由
          <span className="st-card-count">{configured} / {purposes.length} 已指定</span>
          <Button size="sm" variant="secondary" disabled={syncing || saving} onClick={() => void syncRoutingModels()} style={{ marginLeft: "auto" }}>
            <RefreshCw size={12} className={syncing ? "spin" : ""} /> 同步模型
          </Button>
        </header>
        <p className="st-routing-hint">
          不指定就用全局默认模型（当前 <code>{defaultService ?? "?"} / {defaultModel ?? "未设置"}</code>）。
          下拉列出<b>所有已接入服务商</b>的模型：选了别家（中转站、OpenRouter…）会连同服务商一起保存，请求走那家的端点与 Key。
          贵模型写正文、便宜模型审稿，能省不少额度。
          <b>建书架构师和执笔师别用弱模型</b>——它们要一次写全结构化设定，弱模型经常漏 section。
          {groups.length === 0 && imageGroups.length === 0 && <><br /><b>没有拿到任何服务商的模型列表</b>：先到「模型配置」填 Key 并测通，再回来选。</>}
        </p>

        <div className="st-routing-list">
          {purposes.map((a) => {
            const isImagePurpose = a.id === "image";
            const activeGroups = isImagePurpose ? (imageGroups.length > 0 ? imageGroups : groups) : groups;
            const activeKnown = isImagePurpose && imageGroups.length > 0 ? imageKnown : textKnown;
            const pick = picks[a.id] ?? null;
            const encoded = pick ? encodePick({ service: pick.service === defaultService ? null : pick.service, model: pick.model }) : "";
            const inList = encoded ? activeKnown.has(encoded) : true;
            return (
              <div key={a.id} className={`st-routing-row ${a.needsStrong ? "is-key" : ""}`}>
                <div className="st-routing-agent">
                  <span className="st-routing-name">
                    {a.label}
                    {a.needsStrong && <Zap size={11} className="st-routing-zap" />}
                  </span>
                  <span className="st-routing-desc">{a.description}</span>
                  <code className="st-routing-id">{a.id}</code>
                </div>
                <div className="st-routing-pick">
                  {activeGroups.length > 0 ? (
                    <div>
                      <select
                        value={inList ? encoded : "__custom__"}
                        onChange={(e) => {
                          const v = e.target.value;
                          if (v === "__custom__") return;
                          setPick(a.id, v ? decodePick(v) : null);
                        }}
                      >
                        <option value="">{isImagePurpose ? "未指定（按渠道默认生图模型）" : `默认模型${defaultModel ? `（${defaultModel}）` : ""}`}</option>
                        {activeGroups.map((g) => (
                          <optgroup key={g.service} label={`${g.label}${g.service === defaultService ? "（默认）" : ""}`}>
                            {g.models.map((m) => {
                              const val = encodePick({ service: g.service === defaultService ? null : g.service, model: m.id });
                              return <option key={val} value={val}>{m.name || m.id}</option>;
                            })}
                          </optgroup>
                        ))}
                        {!inList && pick && (
                          <option value="__custom__">{pick.model}（{labelOf(pick.service)}，不在列表）</option>
                        )}
                      </select>
                      {pick?.service && pick.service !== defaultService && (
                        <div className="st-routing-svc">via {labelOf(pick.service)} · {pick.service}</div>
                      )}
                    </div>
                  ) : (
                    <input
                      value={pick?.model ?? ""}
                      onChange={(e) => setPick(a.id, { service: null, model: e.target.value })}
                      placeholder="模型 id（留空=默认）"
                      spellCheck={false}
                    />
                  )}
                  {pick && (
                    <Button
                      size="sm"
                      className={`st-icon-btn`}
                      title="清除"
                      aria-label="清除"
                      onClick={() => setPick(a.id, null)}
                    >
                      <Trash2 size={13} />
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div className="st-card-actions">
          <Button variant="primary" size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? <Loader2 size={13} className="spin" /> : null} 保存路由
          </Button>
        </div>
      </section>

    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════
   账号会员 —— 只做授权登录
   ══════════════════════════════════════════════════════════════════ */
/**
 * 产品规范：本端不做登录/注册表单，账号体系在中转站（OpenSkoob）。
 * 唯一登录方式是 OAuth 授权跳转；注册也在中转站完成（未注册用户
 * 走授权时会自然落到它的注册页）。
 */
/**
 * 客户端云端同步开关（老板 2026-10-06 拍板：做成开关由用户选择）。
 * 开=创作每完成一章把进度与正文同步到云端，手机/网页端「我的书库 → 云端同步」可看；
 * 关（默认）=纯本地跑，什么都不上传。仅客户端壳显示——网页端没有本地创作。
 */
function ClientSyncCard() {
  const shell = useContext(UiShellContext);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (shell !== "desktop") return;
    void fetchJson<{ cloudEnabled: boolean }>("/client-sync/config")
      .then((d) => setEnabled(d.cloudEnabled)).catch(() => setEnabled(false));
  }, [shell]);
  if (shell !== "desktop" || enabled === null) return null;
  const toggle = async () => {
    setBusy(true);
    try {
      const next = !enabled;
      await fetchJson("/client-sync/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cloudEnabled: next }) });
      setEnabled(next);
    } catch { /* 开关失败保持原值 */ } finally { setBusy(false); }
  };
  return (
    <section className="st-card">
      <header className="st-card-head"><CloudUpload size={15} />云端同步</header>
      <p className="st-auth-note">打开后，创作每完成一章会把进度和章节正文同步到云端，手机/网页端登录同一账号即可查看。关闭则全部只在本地，不上传任何内容。</p>
      <div className="st-card-actions">
        <button type="button" className="st-sync-toggle" disabled={busy} onClick={() => void toggle()} aria-pressed={enabled}>
          <span className={`st-sync-knob${enabled ? " is-on" : ""}`} aria-hidden="true" />
          {enabled ? "云端同步已开启" : "云端同步已关闭"}
        </button>
      </div>
    </section>
  );
}

function AccountTab() {
  const m = useMembership();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 授权回跳：读一次 ?oauth=success|error 并清掉，再刷新会员状态
  useEffect(() => {
    const result = consumeOAuthResult();
    if (!result) return;
    if (result.ok) {
      setNotice("授权成功");
      void m.refresh();
      setTimeout(() => setNotice(null), 3000);
    } else {
      setError(oauthReasonText(result.reason));
    }
    // 只在挂载时消费一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doLogout = async () => {
    setBusy(true);
    try { await logout(); await m.refresh(); }
    catch (e) { setError(e instanceof Error ? e.message : "登出失败"); }
    finally { setBusy(false); }
  };

  if (m.loading) {
    return <div className="st-loading"><Loader2 size={20} className="spin" /> 读取账号状态…</div>;
  }

  return (
    <div className="st-account">
      <section className="st-card">
        <header className="st-card-head">
          {m.isMember ? <Crown size={15} className="st-crown" /> : <User size={15} />}
          {m.loggedIn ? (m.user?.email ?? m.user?.username ?? "已登录") : "未登录"}
        </header>

        {error && <div className="st-error"><AlertCircle size={14} /> {error}</div>}
        {notice && <div className="st-notice"><Check size={14} /> {notice}</div>}

        {m.loggedIn ? (
          <>
            <div className="st-member-row">
              {m.isMember ? (
                <span className="st-tag is-member"><Crown size={12} /> {m.plan ?? "会员"}</span>
              ) : m.plan ? (
                /* Free 订阅者：发了免费套餐权益但不计会员，别把到期时间显示成会员到期。 */
                <span className="st-tag"><Check size={12} /> {m.plan}（免费）</span>
              ) : (
                <span className="st-tag">未开通会员</span>
              )}
              {m.isMember && m.expiresAt && <span className="st-member-exp">到期 {m.expiresAt.slice(0, 10)}</span>}
            </div>
            <div className="st-card-actions">
              {!m.isMember && (
                // 走站内承接页选套餐，不直接跳收银台
                <NavLink className={buttonClass({ variant: "primary", size: "sm" })} to="/pricing">
                  <Crown size={13} /> 查看会员套餐
                </NavLink>
              )}
              <Button size="sm" onClick={() => void m.refresh()}>
                <RefreshCw size={13} /> 刷新状态
              </Button>
              <Button size="sm" onClick={() => void doLogout()} disabled={busy}>
                <LogOut size={13} /> 退出登录
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="st-auth-note">
              账号、订阅与支付都在 <b>OpenSkoob 中转站</b> 完成，这里只做授权。
              点下面的按钮会跳转到中转站，<b>没有账号会直接落到注册页</b>，注册完成后自动回来。
            </p>
            <div className="st-card-actions">
              <Button variant="primary" size="sm" onClick={() => startOAuthLogin()}>
                <LogIn size={13} /> 授权登录 <ExternalLink size={11} />
              </Button>
              <Button size="sm" onClick={() => openRelay(m.sub2apiUrl, "register")}>
                去注册 <ExternalLink size={11} />
              </Button>
            </div>
          </>
        )}
      </section>

      <MembershipPerksCard />
      <ClientSyncCard />
      <section className="st-card"><header className="st-card-head"><Bot size={15} />我的智能体 · 账号基础权益</header>
        <p className="st-auth-note">每个账号都有一个专属创作化身，可以设置名字、简介、性格与剧情引导风格。</p>
        <div className="st-card-actions"><NavLink className={buttonClass({ variant: "primary", size: "sm" })} to="/settings/agent">设置我的智能体</NavLink></div>
      </section>

    </div>
  );
}

/* ══════════════════════════════════════════════════════════════════
   LLM 物理调用账本 — 只读统计面板
   后端：/api/admin/llm-calls + aggregate（platform-admin 守卫）
   ────────────────────────────────────────────────────────────────── */

const COST_GROUP_LABELS: Readonly<Record<string, string>> = {
  service: "服务",
  node: "节点（Agent）",
  step: "步骤",
  book_id: "书籍",
  model: "模型",
  stage: "阶段",
  chapter_number: "章节",
};

function LlmCostsTab() {
  const [groupBy, setGroupBy] = useState<LlmCallAggregateGroup>("service");
  const [rows, setRows] = useState<ReadonlyArray<LlmCallAggregateRow>>([]);
  const [loading, setLoading] = useState(true);
  const [recentCalls, setRecentCalls] = useState<ReadonlyArray<LlmCallListRow>>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [agg, recent] = await Promise.all([
        fetchLlmCallAggregate(groupBy),
        fetchLlmCalls({ limit: 20 }),
      ]);
      setRows(agg);
      setRecentCalls(recent);
      setLastUpdated(new Date());
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [groupBy]);

  useEffect(() => { reload(); }, [reload]);

  const totals = useMemo(() => {
    // Number() 兜底：旧后端曾把 bigint 以字符串下发，0 + "123" 会拼成 "0123"。
    const sum = (pick: (r: LlmCallAggregateRow) => number) => rows.reduce((s, r) => s + (Number(pick(r)) || 0), 0);
    const totalFresh = sum(r => r.totalPromptTokens);
    const totalCacheRead = sum(r => r.totalCacheReadTokens);
    const totalCacheWrite = sum(r => r.totalCacheWriteTokens);
    const totalCompletion = sum(r => r.totalCompletionTokens);
    const totalCalls = sum(r => r.callCount);
    // 与后端行级口径一致：prompt_tokens 是扣除缓存后的新鲜输入，全部输入 = 新鲜 + 缓存读 + 缓存写
    const totalPrompt = totalFresh + totalCacheRead + totalCacheWrite;
    const overallHitRate = totalPrompt > 0 ? Math.round((totalCacheRead / totalPrompt) * 100) : 0;
    return { totalPrompt, totalCacheRead, totalCacheWrite, totalCompletion, totalCalls, overallHitRate };
  }, [rows]);

  return (
    <div className="llm-costs-tab">
      <div className="page-top" style={{ borderBottom: "none", marginBottom: 12 }}>
        <h2>LLM 物理调用账本</h2>
        <p style={{ color: "var(--muted)", fontSize: 13, margin: "4px 0 0" }}>
          Prompt Caching 命中情况 · Token 消耗分布 · 按服务/节点/书籍/步骤聚合
        </p>
      </div>

      {/* 顶部四个 KPI 卡片 */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 12, marginBottom: 20 }}>
        <KpiCard label="总调用次数" value={totals.totalCalls.toLocaleString()} />
        <KpiCard label="总输入 tokens（含缓存）" value={totals.totalPrompt.toLocaleString()} />
        <KpiCard
          label="缓存命中 tokens"
          value={totals.totalCacheRead.toLocaleString()}
          accent="var(--ok)"
        />
        <KpiCard
          label="缓存命中率"
          value={`${totals.overallHitRate}%`}
          accent={totals.overallHitRate >= 30 ? "var(--ok)" : totals.overallHitRate >= 10 ? "var(--warn)" : "var(--danger)"}
        />
        <KpiCard label="总输出 tokens" value={totals.totalCompletion.toLocaleString()} />
        <KpiCard
          label="缓存写入 tokens"
          value={totals.totalCacheWrite.toLocaleString()}
          accent="var(--warn)"
        />
      </div>

      {/* 聚合表：分组选择 + 表格 */}
      <section style={{ background: "var(--panel2)", border: "1px solid var(--line)", borderRadius: 8, padding: 16, marginBottom: 20 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}>聚合统计（按 {COST_GROUP_LABELS[groupBy]}）</h3>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <label style={{ fontSize: 13, color: "var(--muted)" }}>分组：</label>
            <select
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as typeof groupBy)}
              style={{ fontSize: 13, padding: "4px 8px" }}
            >
              <option value="service">服务</option>
              <option value="node">节点（Agent）</option>
              <option value="step">步骤</option>
              <option value="model">模型</option>
              <option value="book_id">书籍</option>
              <option value="stage">阶段</option>
              <option value="chapter_number">章节</option>
            </select>
            <button
              onClick={reload}
              disabled={loading}
              style={{ fontSize: 13, padding: "4px 12px", cursor: loading ? "wait" : "pointer" }}
            >
              ↻ {loading ? "加载中" : "刷新"}
            </button>
          </div>
        </div>

        {errorMsg ? (
          <div style={{ color: "var(--danger)", padding: 12 }}>
            <strong>加载失败：</strong>{errorMsg}
            <div style={{ marginTop: 4, fontSize: 12, color: "var(--muted)" }}>
              确认当前账号有 platform-admin 权限。
            </div>
          </div>
        ) : loading ? (
          <div style={{ padding: 20, color: "var(--muted)" }}>加载中…</div>
        ) : rows.length === 0 ? (
          <div style={{ padding: 20, color: "var(--muted)" }}>暂无 LLM 调用记录。跑一轮 Writer 就有数据了。</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: "2px solid var(--line)", textAlign: "left" }}>
                <th style={{ padding: "6px 8px" }}>{COST_GROUP_LABELS[groupBy]}</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>调用</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>成功</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>失败</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>输入 tokens（含缓存）</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>缓存命中</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>命中率</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                // 后端 cacheHitRate 是 0..1 比率
                const hitRatePct = (r.cacheHitRate ?? 0) * 100;
                const hitColor = hitRatePct >= 30 ? "var(--ok)" : hitRatePct >= 10 ? "var(--warn)" : "var(--muted)";
                return (
                  <tr key={r.groupValue ?? `row-${i}`} style={{ borderBottom: "1px solid var(--line)" }}>
                    <td style={{ padding: "6px 8px", fontFamily: "monospace" }}>{r.groupValue ?? "（空）"}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right" }}>{r.callCount.toLocaleString()}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", color: "var(--ok)" }}>{r.successCount.toLocaleString()}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", color: r.failCount > 0 ? "var(--danger)" : "var(--muted)" }}>{r.failCount.toLocaleString()}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right" }}>{Number(r.totalInputTokens ?? r.totalPromptTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens).toLocaleString()}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right" }}>{r.totalCacheReadTokens.toLocaleString()}</td>
                    <td style={{ padding: "6px 8px", textAlign: "right", color: hitColor, fontWeight: 500 }}>{hitRatePct.toFixed(1)}%</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {lastUpdated && !loading && (
          <div style={{ marginTop: 8, fontSize: 12, color: "var(--faint)", textAlign: "right" }}>
            更新于 {lastUpdated.toLocaleTimeString()}
          </div>
        )}
      </section>

      {/* 最近 20 次调用 */}
      <section style={{ background: "var(--panel2)", border: "1px solid var(--line)", borderRadius: 8, padding: 16 }}>
        <h3 style={{ margin: "0 0 12px" }}>最近 20 次 LLM 调用</h3>
        {recentCalls.length === 0 ? (
          <div style={{ padding: 20, color: "var(--muted)" }}>暂无记录。</div>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr style={{ borderBottom: "2px solid var(--line)", textAlign: "left" }}>
                <th style={{ padding: "6px 8px" }}>时间</th>
                <th style={{ padding: "6px 8px" }}>服务 / 模型</th>
                <th style={{ padding: "6px 8px" }}>节点 / 步骤</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>输入</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>命中</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>输出</th>
                <th style={{ padding: "6px 8px", textAlign: "right" }}>耗时</th>
                <th style={{ padding: "6px 8px", textAlign: "center" }}>状态</th>
              </tr>
            </thead>
            <tbody>
              {recentCalls.map((c) => (
                <tr key={c.id} style={{ borderBottom: "1px solid var(--line)" }}>
                  <td style={{ padding: "6px 8px", color: "var(--muted)", whiteSpace: "nowrap" }}>
                    {new Date(c.startedAt).toLocaleString("zh-CN", { hour12: false })}
                  </td>
                  <td style={{ padding: "6px 8px" }}>
                    <div>{c.service}</div>
                    <div style={{ color: "var(--muted)", fontSize: 12 }}>{c.model}</div>
                  </td>
                  <td style={{ padding: "6px 8px", fontFamily: "monospace", fontSize: 12 }}>
                    {c.node ?? "-"}
                    {c.step ? ` / ${c.step}` : ""}
                  </td>
                  <td style={{ padding: "6px 8px", textAlign: "right" }}>{(Number(c.promptTokens ?? 0) + Number(c.cacheReadTokens ?? 0) + Number(c.cacheWriteTokens ?? 0)).toLocaleString()}</td>
                  <td style={{ padding: "6px 8px", textAlign: "right", color: (c.cacheReadTokens ?? 0) > 0 ? "var(--ok)" : "var(--faint)" }}>
                    {(c.cacheReadTokens ?? 0).toLocaleString()}
                  </td>
                  <td style={{ padding: "6px 8px", textAlign: "right" }}>{(c.completionTokens ?? 0).toLocaleString()}</td>
                  <td style={{ padding: "6px 8px", textAlign: "right" }}>{c.durationMs}ms</td>
                  <td style={{ padding: "6px 8px", textAlign: "center" }}>
                    {c.status === "succeeded" ? (
                      <span style={{ color: "var(--ok)" }}>●</span>
                    ) : (
                      <span style={{ color: "var(--danger)" }} title={c.error ?? ""}>●</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function KpiCard({
  label, value, accent = "var(--text)",
}: { readonly label: string; readonly value: string; readonly accent?: string }) {
  return (
    <div style={{
      background: "var(--panel)",
      border: "1px solid var(--line)",
      borderRadius: 8,
      padding: "14px 16px",
      display: "flex", flexDirection: "column", gap: 4,
    }}>
      <div style={{ fontSize: 12, color: "var(--muted)" }}>{label}</div>
      <div style={{ fontSize: "var(--fs-xl)", fontWeight: 600, color: accent, fontVariantNumeric: "tabular-nums" }}>
        {value}
      </div>
    </div>
  );
}
