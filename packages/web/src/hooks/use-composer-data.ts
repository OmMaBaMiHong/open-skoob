import type { SkillCreationDomain } from "../../../engine-contracts/src/skill-classification";
import { modelErrorMessage } from "@skoob/core/model-error";
import { readAuth, AUTH_CHANGED_EVENT } from "../lib/auth-storage";
/**
 * Composer 各目录独立加载，谁先返回谁先显示。
 *
 * 输入框是**统一入口**：首页、对话页、引导向导右栏、重铸反馈……凡是与智能体
 * 交互的地方都用同一个 Composer，那它要的数据（技能 / 智能体 / 流派模板 / 当前
 * 模型）也不该由每个页面各拉一遍。集中在这里，页面只管用。
 *
 * 顺带统一了两条语义：
 *   - 已安装技能（技能栏点 ＋ 的）自动预置进编队；
 *   - 任一接口失败只让那一项为空，不影响输入框本身可用。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchSkills, fetchGraphAgents, fetchGenres, fetchAgentTemplates,
  fetchServices, fetchServiceModels, fetchDefaultModel,
  type SkillInfo, type GraphAgent, type GenreInfo, type AgentTemplateInfo, type ProjectLlmInfo,
} from "../lib/api";
import {
  readModelChoice, writeModelChoice, subscribeModelChoice, MODEL_CONFIG_CHANGED,
} from "../lib/model-choice";
import { useInstalledSkills } from "./use-installed-skills";
import { EMPTY_SUMMON } from "../types/composer";

/**
 * 可选模型（按服务分组）。
 *
 * 后端临时选择要求 service + model 成对传递；未选择时读取用户数据库默认。
 */
export interface ModelChoice {
  readonly service: string;
  readonly serviceLabel: string;
  readonly id: string;
  readonly name: string;
  /** Effective capability supplied by the service's shared request policy. */
  readonly thinkingAlwaysOn?: boolean;
}

export type ComposerDirectory = "skills" | "genres" | "templates";

export interface ComposerData {
  readonly skills: ReadonlyArray<SkillInfo>;
  readonly agents: ReadonlyArray<GraphAgent>;
  readonly genres: ReadonlyArray<GenreInfo>;
  readonly templates: ReadonlyArray<AgentTemplateInfo>;
  readonly llm: ProjectLlmInfo | null;
  readonly loadDirectory: (kind: ComposerDirectory) => void;
  /** 已连接服务下的全部可选模型。 */
  readonly models: ReadonlyArray<ModelChoice>;
  /** 当前窗口的临时选择；未选择时显示用户数据库默认。 */
  readonly selected: ModelChoice | null;
  /** 当前选择的模型服务错误；保持所选模型，不自动回落。 */
  readonly modelNotice: string | null;
  readonly modelsLoading: boolean;
  /** 打开菜单时按需读取目录，refresh=true 为用户主动重载。 */
  readonly loadModels: (refresh?: boolean) => void;
  readonly selectModel: (m: ModelChoice) => void;
  /** 已安装技能 id（技能栏点 ＋ 装的）。 */
  readonly installed: ReadonlyArray<string>;
}

export function useComposerData(opts: { graphId?: string; preserveExplicitModel?: boolean; lazyAgents?: boolean; skillDomain?: SkillCreationDomain } = {}): ComposerData {
  const { graphId, lazyAgents = false, skillDomain } = opts;
  const skillKey = JSON.stringify([readAuth()?.userId, skillDomain]);
  const [skillDirectory, setSkillDirectory] = useState<{ key: string; values: ReadonlyArray<SkillInfo> }>({ key: skillKey, values: [] });
  const skills = skillDirectory.key === skillKey ? skillDirectory.values : [];
  const [agents, setAgents] = useState<ReadonlyArray<GraphAgent>>([]);
  const [genres, setGenres] = useState<ReadonlyArray<GenreInfo>>([]);

  const [templates, setTemplates] = useState<ReadonlyArray<AgentTemplateInfo>>([]);
  const [directories, setDirectories] = useState<readonly ComposerDirectory[]>([]);
  const directoryRequests = useRef<{
    skills?: { key: string; promise: Promise<ReadonlyArray<SkillInfo>> };
    genres?: Promise<ReadonlyArray<GenreInfo>>;
    templates?: Promise<ReadonlyArray<AgentTemplateInfo>>;
  }>({});
  const loadDirectory = useCallback((kind: ComposerDirectory) => {
    setDirectories(previous => previous.includes(kind) ? previous : [...previous, kind]);
  }, []);
  const [llm, setLlm] = useState<ProjectLlmInfo | null>(null);
  const [models, setModels] = useState<ReadonlyArray<ModelChoice>>([]);
  const [selected, setSelected] = useState<ModelChoice | null>(null);
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const loadingRef = useRef(false);
  const refreshModelsRef = useRef<(refresh: boolean) => void>(() => {});
  const { installed } = useInstalledSkills();

  // Explicit selections survive catalog failures. Errors belong to the selected service only.
  const resolveRef = useRef<{
    flat: ReadonlyArray<ModelChoice>;
    def: { service: string | null; defaultModel: string | null };
    errors: Record<string, string>;
    loadError: string | null;
    catalogLoaded: boolean;
  }>({ flat: [], def: { service: null, defaultModel: null }, errors: {}, loadError: null, catalogLoaded: false });

  const resolveSelected = useCallback(() => {
    const { flat, def, errors, loadError, catalogLoaded } = resolveRef.current;
    const stored = readModelChoice();
    const choice = stored ?? (def.defaultModel ? {
      service: def.service ?? "", serviceLabel: def.service ?? "",
      id: def.defaultModel, name: def.defaultModel,
    } : null);
    const hit = choice && flat.find(m => m.id === choice.id && (!choice.service || m.service === choice.service));
    setSelected(hit || choice);
    setModelNotice(choice ? errors[choice.service] ?? loadError ?? (catalogLoaded && !hit ? "所选模型暂不可用，请检查模型配置。" : null) : loadError);
  }, []);

  const loadModels = useCallback((refresh = false) => {
    if (!refresh && (loadingRef.current || resolveRef.current.catalogLoaded)) return;
    refreshModelsRef.current(refresh);
  }, []);

  // 本窗口的其他实例改了临时选择：就地重解析，本页下拉立即跟上。
  useEffect(() => subscribeModelChoice(resolveSelected), [resolveSelected]);

  /**
   * 挂载即查询目录（2026-10-07）：模型目录在前端永久缓存（api-cache 白名单，
   * 更新只走授权登录/设置页刷新/保存/全局默认这些显式动作），挂载读取要么命中
   * 本地缓存秒回、要么首次冷拉一次——保证选择器从第一帧起就对着真实目录做
   * 「不可用」校验，已下架的模型不再干净显示到最后撞上游报错。
   *
   * 只查 `connected` 的服务：没配 API key 的服务列出来也用不了，反而让菜单变长。
   * 单个服务拉失败（key 失效/网络）不影响其他服务。
   */
  useEffect(() => {
    let cancelled = false;
    let revision = 0;
    const refresh = async (catalog = false, force = false) => {
      const current = ++revision;
      loadingRef.current = catalog && Boolean(readAuth());
      setModelsLoading(loadingRef.current);
      if (!catalog || !readAuth()) {
        resolveRef.current = { ...resolveRef.current, flat: [], errors: {}, loadError: null, catalogLoaded: false };
        setModels([]); setModelNotice(null);
      }
      if (!readAuth()) {
        resolveRef.current.def = { service: null, defaultModel: null };
        setSelected(null); setLlm(null); return;
      }
      let loadError: string | null = null;
      const errors: Record<string, string> = {};
      const [list, def] = await Promise.all([
        catalog ? fetchServices().catch(error => { loadError = modelErrorMessage(error); return []; }) : Promise.resolve([]),
        fetchDefaultModel().catch(error => { loadError = modelErrorMessage(error); return resolveRef.current.def; }),
      ]);
      const connected = list.filter(s => s.connected && s.kind !== "video");
      if (cancelled || current !== revision) return;
      const choice = readModelChoice() ?? (def.defaultModel ? {
        service: def.service ?? "", serviceLabel: def.service ?? "",
        id: def.defaultModel, name: def.defaultModel,
      } : null);
      setSelected(choice);
      setLlm(def.defaultModel ? { model: def.defaultModel } : null);
      setModelNotice(loadError);
      if (!catalog) {
        resolveRef.current = { ...resolveRef.current, def, loadError };
        resolveSelected();
        return;
      }
      const groups = await Promise.all(connected.map(async svc => {
        try {
          return (await fetchServiceModels(svc.service, force)).map(m => ({
            service: svc.service, serviceLabel: svc.label || svc.service,
            id: m.id, name: m.name || m.id,
            ...(typeof m.thinkingAlwaysOn === "boolean" ? { thinkingAlwaysOn: m.thinkingAlwaysOn } : {}),
          }));
        } catch (error) { errors[svc.service] = modelErrorMessage(error); return []; }
      }));
      if (cancelled || current !== revision) return;
      const stored = readModelChoice();
      // 仅成功读取的服务列表能证明配置已删除；网络故障不能清掉选择。
      if (!loadError && stored && !connected.some(s => s.service === stored.service)) writeModelChoice(null);
      const flat = groups.flat();
      resolveRef.current = { flat, def, errors, loadError, catalogLoaded: true };
      loadingRef.current = false;
      setModelsLoading(false);
      setModels(flat);
      resolveSelected();
    };
    const onRefresh = () => { void refresh(); };
    const onReturn = () => { if (!loadingRef.current) void refresh(true); };
    const onVisible = () => { if (document.visibilityState === "visible") onReturn(); };
    refreshModelsRef.current = force => { void refresh(true, force); };
    void refresh(true);
    window.addEventListener(MODEL_CONFIG_CHANGED, onRefresh);
    window.addEventListener(AUTH_CHANGED_EVENT, onRefresh);
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      window.removeEventListener(MODEL_CONFIG_CHANGED, onRefresh);
      window.removeEventListener(AUTH_CHANGED_EVENT, onRefresh);
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onVisible);
      refreshModelsRef.current = () => {};
    };
  }, [resolveSelected]);

  useEffect(() => {
    let revision = 0;
    let userId = readAuth()?.userId;
    const refresh = () => {
      const current = ++revision;
      const nextUser = readAuth()?.userId;
      if (nextUser !== userId) { setSkillDirectory({ key: JSON.stringify([nextUser, skillDomain]), values: [] }); setGenres([]); setTemplates([]); setLlm(null); }
      userId = nextUser;
      if (directories.includes("skills")) {
        const key = JSON.stringify([nextUser, skillDomain]);
        if (directoryRequests.current.skills?.key !== key) {
          setSkillDirectory({ key, values: [] });
          directoryRequests.current.skills = { key, promise: fetchSkills({ summary: true, ...(skillDomain ? { domain: skillDomain } : {}) }).catch(() => []) };
        }
        void directoryRequests.current.skills.promise.then(data => { if (current === revision) setSkillDirectory({ key, values: data }); });
      }
      if (directories.includes("genres")) void (directoryRequests.current.genres ??= fetchGenres({ card: true }).catch(() => [])).then(data => { if (current === revision) setGenres(data); });
      if (directories.includes("templates")) void (directoryRequests.current.templates ??= fetchAgentTemplates().catch(() => [])).then(data => { if (current === revision) setTemplates(data); });

    };
    const onAuth = () => { directoryRequests.current = {}; refresh(); };
    refresh(); window.addEventListener(AUTH_CHANGED_EVENT, onAuth);
    return () => { revision++; window.removeEventListener(AUTH_CHANGED_EVENT, onAuth); };
  }, [directories, skillDomain]);

  /**
   * 智能体单独拉：本书优先，**本书为空时回落全量**。
   *
   * 智能体是跨书永久资产。新书刚建、世界观还没确认时本书一个都没有，这时候
   * 应该让用户能借用旧书沉淀下来的角色和势力，而不是给他一个空列表。
   */
  useEffect(() => {
    if (lazyAgents) return;
    void fetchGraphAgents(graphId ? { graphId, limit: 500 } : { limit: 500 })
      .then(async (list) => (graphId && list.length === 0 ? fetchGraphAgents({ limit: 500 }) : list))
      .then(setAgents)
      .catch(() => setAgents([]));
  }, [graphId, lazyAgents]);

  /**
   * 切换临时模型：仅本窗口内存与事件同步，
   * 同页其他 useComposerData 实例（工作台+六师随行）立刻同步。
   */
  const selectModel = useCallback((m: ModelChoice) => {
    writeModelChoice({ service: m.service, serviceLabel: m.serviceLabel, id: m.id, name: m.name });
    resolveSelected();
  }, [resolveSelected]);

  return { skills, agents, genres, templates, llm, loadDirectory, installed, models, selected, modelNotice, modelsLoading, loadModels, selectModel };
}

export { EMPTY_SUMMON };
