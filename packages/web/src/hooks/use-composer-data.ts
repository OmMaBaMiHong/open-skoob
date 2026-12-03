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
  fetchServices, fetchServiceModels, fetchImageModelGroups, fetchDefaultModel, fetchModelOverrides,
  invalidateServiceModels, invalidateImageModels,
  type SkillInfo, type GraphAgent, type GenreInfo, type AgentTemplateInfo, type ProjectLlmInfo,
} from "../lib/api";
import {
  readModelChoice, writeModelChoice, subscribeModelChoice,
  readImageModelChoice, writeImageModelChoice, subscribeImageModelChoice,
  isImageOnlyModel, isVideoOnlyModel, notifyModelConfigChanged, MODEL_CONFIG_CHANGED,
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
  /** 已连接服务下的全部可选文本模型（已过滤视频与纯生图模型）。 */
  readonly models: ReadonlyArray<ModelChoice>;
  /** 当前窗口的临时文本模型；未选择时显示用户数据库默认。 */
  readonly selected: ModelChoice | null;
  /** 已连接服务下的全部可选生图模型（含设置页「AI生图」路由项）。 */
  readonly imageModels: ReadonlyArray<ModelChoice>;
  /** 当前生效的生图模型（窗口临时选择优先，否则回显设置页 image 路由）。 */
  readonly selectedImage: ModelChoice | null;
  /** 当前选择的模型服务错误；保持所选模型，不自动回落。 */
  readonly modelNotice: string | null;
  readonly modelsLoading: boolean;
  /** 打开菜单时按需读取目录，refresh=true 为用户主动重载。 */
  readonly loadModels: (refresh?: boolean) => void;
  readonly selectModel: (m: ModelChoice) => void;
  readonly selectImageModel: (m: ModelChoice | null) => void;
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
  const [imageModels, setImageModels] = useState<ReadonlyArray<ModelChoice>>([]);
  const [selectedImage, setSelectedImage] = useState<ModelChoice | null>(null);
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const loadingRef = useRef(false);
  const instanceId = useRef({});
  const refreshModelsRef = useRef<(refresh: boolean) => void>(() => {});
  const verifyServiceRef = useRef<(service: string) => void>(() => {});
  const { installed } = useInstalledSkills();

  // Explicit selections survive catalog failures. Errors belong to the selected service only.
  const resolveRef = useRef<{
    flat: ReadonlyArray<ModelChoice>;
    images: ReadonlyArray<ModelChoice>;
    def: { service: string | null; defaultModel: string | null };
    imageDef: ModelChoice | null;
    errors: Record<string, string>;
    imageErrors: Record<string, string>;
    loadError: string | null;
    catalogLoaded: boolean;
  }>({ flat: [], images: [], def: { service: null, defaultModel: null }, imageDef: null, errors: {}, imageErrors: {}, loadError: null, catalogLoaded: false });

  const resolveSelected = useCallback(() => {
    const { flat, images, def, imageDef, errors, imageErrors, loadError, catalogLoaded } = resolveRef.current;
    const stored = readModelChoice();
    const choice = stored ?? (def.defaultModel ? {
      service: def.service ?? "", serviceLabel: def.service ?? "",
      id: def.defaultModel, name: def.defaultModel,
    } : null);
    const hit = choice && flat.find(m => m.id === choice.id && (!choice.service || m.service === choice.service));
    setSelected(hit || choice);
    const storedImg = readImageModelChoice();
    const imgChoice = storedImg ?? imageDef;
    const imgHit = imgChoice && images.find(m => m.id === imgChoice.id && (!imgChoice.service || m.service === imgChoice.service));
    setSelectedImage(imgHit || imgChoice);
    setModelNotice((choice && errors[choice.service]) ?? (imgChoice && (imageErrors[imgChoice.service] ?? imageErrors["*"])) ?? loadError ?? (choice && catalogLoaded && !hit ? "所选模型暂不可用，请检查模型配置。" : null));
  }, []);

  const loadModels = useCallback((refresh = false) => {
    if (!refresh && (loadingRef.current || resolveRef.current.catalogLoaded)) return;
    refreshModelsRef.current(refresh);
  }, []);

  // 本窗口的其他实例改了临时选择：就地重解析，本页下拉立即跟上。
  useEffect(() => subscribeModelChoice(resolveSelected), [resolveSelected]);
  useEffect(() => subscribeImageModelChoice(resolveSelected), [resolveSelected]);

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
        resolveRef.current = { ...resolveRef.current, flat: [], images: [], errors: {}, imageErrors: {}, loadError: null, catalogLoaded: false };
        setModels([]); setImageModels([]); setModelNotice(null);
      }
      if (!readAuth()) {
        resolveRef.current.def = { service: null, defaultModel: null };
        resolveRef.current.imageDef = null;
        setSelected(null); setSelectedImage(null); setLlm(null); return;
      }
      let loadError: string | null = null;
      const errors: Record<string, string> = {};
      const [list, def, overrides] = await Promise.all([
        catalog ? fetchServices().catch(error => { loadError = modelErrorMessage(error); return []; }) : Promise.resolve([]),
        fetchDefaultModel().catch(error => { loadError = modelErrorMessage(error); return resolveRef.current.def; }),
        typeof fetchModelOverrides === "function" ? fetchModelOverrides().catch(() => ({} as Record<string, unknown>)) : Promise.resolve({} as Record<string, unknown>),
      ]);
      const connected = list.filter(s => s.connected && s.kind !== "video");
      if (cancelled || current !== revision) return;
      const rawImageRoute = overrides && typeof overrides === "object" ? (overrides as Record<string, unknown>).image : undefined;
      const parsedImageRoute: { service: string; model: string } | null = typeof rawImageRoute === "string" && rawImageRoute.trim()
        ? { service: def.service ?? "", model: rawImageRoute.trim() }
        : rawImageRoute && typeof rawImageRoute === "object" && typeof (rawImageRoute as { model?: unknown }).model === "string" && (rawImageRoute as { model: string }).model.trim()
          ? { service: typeof (rawImageRoute as { service?: unknown }).service === "string" && (rawImageRoute as { service: string }).service.trim() ? (rawImageRoute as { service: string }).service.trim() : (def.service ?? ""), model: (rawImageRoute as { model: string }).model.trim() }
          : null;
      const imageServiceLabel = parsedImageRoute
        ? (connected.find(s => s.service === parsedImageRoute.service)?.label ?? parsedImageRoute.service)
        : "";
      const imageDef: ModelChoice | null = parsedImageRoute
        ? { service: parsedImageRoute.service, serviceLabel: imageServiceLabel || parsedImageRoute.service, id: parsedImageRoute.model, name: parsedImageRoute.model }
        : null;
      const choice = readModelChoice() ?? (def.defaultModel ? {
        service: def.service ?? "", serviceLabel: def.service ?? "",
        id: def.defaultModel, name: def.defaultModel,
      } : null);
      setSelected(choice);
      setSelectedImage(readImageModelChoice() ?? imageDef);
      setLlm(def.defaultModel ? { model: def.defaultModel } : null);
      setModelNotice(loadError);
      if (!catalog) {
        resolveRef.current = { ...resolveRef.current, def, imageDef, loadError };
        resolveSelected();
        return;
      }
      let imageErrors: Record<string, string> = {};
      const [groups, backendImageGroups] = await Promise.all([
        Promise.all(connected.map(async svc => {
          try {
            return (await fetchServiceModels(svc.service, force)).map(m => ({
              service: svc.service, serviceLabel: svc.label || svc.service,
              id: m.id, name: m.name || m.id,
              ...(typeof m.thinkingAlwaysOn === "boolean" ? { thinkingAlwaysOn: m.thinkingAlwaysOn } : {}),
            }));
          } catch (error) { errors[svc.service] = modelErrorMessage(error); return []; }
        })),
        typeof fetchImageModelGroups === "function" ? fetchImageModelGroups(force, faults => { imageErrors = faults; }).catch(error => { imageErrors = { "*": modelErrorMessage(error) }; return []; }) : Promise.resolve([]),
      ]);
      if (cancelled || current !== revision) return;
      const stored = readModelChoice();
      const imageServices = new Set(backendImageGroups.map(g => g.service));
      // 仅成功读取的服务列表能证明配置已删除；网络故障不能清掉选择。
      if (!loadError && stored && !connected.some(s => s.service === stored.service)) writeModelChoice(null);
      const storedImg = readImageModelChoice();
      if (!loadError && storedImg && !imageErrors["*"] && !imageErrors[storedImg.service] && !connected.some(s => s.service === storedImg.service) && !imageServices.has(storedImg.service)) {
        writeImageModelChoice(null);
      }
      const allModels = groups.flat();
      const textModels = allModels.filter(m => !isImageOnlyModel(m.serviceLabel, m.service, m.id, m.name) && !isVideoOnlyModel(m.id, m.name));
      const imageMap = new Map<string, ModelChoice>();
      for (const m of resolveRef.current.images) {
        if (imageErrors["*"] || imageErrors[m.service]) imageMap.set(`${m.service}:${m.id}`, m);
      }
      for (const grp of backendImageGroups) {
        for (const m of grp.models) {
          imageMap.set(`${grp.service}:${m.id}`, {
            service: grp.service, serviceLabel: grp.label || grp.service,
            id: m.id, name: m.name || m.id,
          });
        }
      }
      for (const m of allModels) {
        if (isImageOnlyModel(m.serviceLabel, m.service, m.id, m.name)) {
          imageMap.set(`${m.service}:${m.id}`, m);
        }
      }
      if (imageDef && !imageMap.has(`${imageDef.service}:${imageDef.id}`)) {
        const matched = allModels.find(m => m.id === imageDef.id && (!imageDef.service || m.service === imageDef.service));
        imageMap.set(`${matched?.service ?? imageDef.service}:${imageDef.id}`, matched ?? imageDef);
      }
      const resolvedImages = [...imageMap.values()];
      resolveRef.current = { flat: textModels, images: resolvedImages, def, imageDef, errors, imageErrors, loadError, catalogLoaded: true };
      loadingRef.current = false;
      setModelsLoading(false);
      setModels(textModels);
      setImageModels(resolvedImages);
      resolveSelected();
      if (force) {
        for (const svc of connected) notifyModelConfigChanged(false, svc.service, instanceId.current);
        if (connected.length === 0) notifyModelConfigChanged(false, "*", instanceId.current);
      }
    };
    const verifyService = async (service: string) => {
      if (!service || !readAuth() || !resolveRef.current.catalogLoaded) return;
      const current = revision;
      try {
        let imageErrors: Record<string, string> = {};
        const [freshServiceModels, freshImageGroups] = await Promise.all([
          fetchServiceModels(service, true),
          typeof fetchImageModelGroups === "function" ? fetchImageModelGroups(true, faults => { imageErrors = faults; }).catch(error => { imageErrors = { "*": modelErrorMessage(error) }; return null; }) : Promise.resolve(null),
        ]);
        if (cancelled || current !== revision) return;
        const prev = resolveRef.current;
        const serviceLabel = prev.flat.find(m => m.service === service)?.serviceLabel
          ?? prev.images.find(m => m.service === service)?.serviceLabel
          ?? service;
        const mapped = freshServiceModels.map(m => ({
          service, serviceLabel,
          id: m.id, name: m.name || m.id,
          ...(typeof m.thinkingAlwaysOn === "boolean" ? { thinkingAlwaysOn: m.thinkingAlwaysOn } : {}),
        }));
        const nextTextForService = mapped.filter(m => !isImageOnlyModel(m.serviceLabel, m.service, m.id, m.name) && !isVideoOnlyModel(m.id, m.name));
        const keptOtherText = prev.flat.filter(m => m.service !== service);
        const nextFlat = [...keptOtherText, ...nextTextForService];
        let nextImages = prev.images;
        if (freshImageGroups) {
          const imgMap = new Map<string, ModelChoice>();
          for (const m of prev.images) {
            if (imageErrors[m.service]) imgMap.set(`${m.service}:${m.id}`, m);
          }
          for (const grp of freshImageGroups) {
            for (const m of grp.models) {
              imgMap.set(`${grp.service}:${m.id}`, { service: grp.service, serviceLabel: grp.label || grp.service, id: m.id, name: m.name || m.id });
            }
          }
          for (const m of [...keptOtherText, ...mapped]) {
            if (isImageOnlyModel(m.serviceLabel, m.service, m.id, m.name)) imgMap.set(`${m.service}:${m.id}`, m);
          }
          if (prev.imageDef && !imgMap.has(`${prev.imageDef.service}:${prev.imageDef.id}`)) {
            imgMap.set(`${prev.imageDef.service}:${prev.imageDef.id}`, prev.imageDef);
          }
          nextImages = [...imgMap.values()];
        }
        const nextErrors = { ...prev.errors };
        delete nextErrors[service];
        resolveRef.current = { ...prev, flat: nextFlat, images: nextImages, imageErrors, errors: nextErrors };
        setModels(nextFlat);
        setImageModels(nextImages);
        resolveSelected();
        notifyModelConfigChanged(false, service, instanceId.current);
      } catch (error) {
        if (cancelled || current !== revision) return;
        resolveRef.current = {
          ...resolveRef.current,
          errors: { ...resolveRef.current.errors, [service]: modelErrorMessage(error) },
        };
        resolveSelected();
      }
    };
    const onRefresh = (event: Event) => {
      const rawDetail = (event as CustomEvent<unknown>).detail;
      const source = rawDetail && typeof rawDetail === "object" ? (rawDetail as { source?: unknown }).source : undefined;
      if (source !== undefined && source === instanceId.current) return;
      const refreshedService = typeof rawDetail === "string"
        ? rawDetail
        : rawDetail && typeof rawDetail === "object" && typeof (rawDetail as { refreshedService?: unknown }).refreshedService === "string"
          ? (rawDetail as { refreshedService: string }).refreshedService
          : undefined;
      if (refreshedService) {
        if (refreshedService !== "*") invalidateServiceModels(refreshedService);
        else if (typeof invalidateImageModels === "function") invalidateImageModels();
        void refresh(true);
      } else {
        if (typeof invalidateImageModels === "function") invalidateImageModels();
        void refresh();
      }
    };
    const onReturn = () => { if (!loadingRef.current) void refresh(true); };
    const onVisible = () => { if (document.visibilityState === "visible") onReturn(); };
    refreshModelsRef.current = force => { void refresh(true, force); };
    verifyServiceRef.current = service => { void verifyService(service); };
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
      verifyServiceRef.current = () => {};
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
   * 同页其他 useComposerData 实例（工作台+六师随行）立刻同步，
   * 并触发一次所选服务的实时目录核验（停用/下架模型即刻移除并标为不可用）。
   */
  const selectModel = useCallback((m: ModelChoice) => {
    const current = readModelChoice() ?? (resolveRef.current.def.defaultModel ? {
      service: resolveRef.current.def.service ?? "",
      id: resolveRef.current.def.defaultModel,
    } : null);
    const switched = Boolean(m.service) && (m.service !== current?.service || m.id !== current?.id);
    writeModelChoice({ service: m.service, serviceLabel: m.serviceLabel, id: m.id, name: m.name });
    resolveSelected();
    if (switched) verifyServiceRef.current(m.service);
  }, [resolveSelected]);

  const selectImageModel = useCallback((m: ModelChoice | null) => {
    const current = readImageModelChoice() ?? resolveRef.current.imageDef;
    const switched = Boolean(m?.service) && (m!.service !== current?.service || m!.id !== current?.id);
    writeImageModelChoice(m ? { service: m.service, serviceLabel: m.serviceLabel, id: m.id, name: m.name } : null);
    resolveSelected();
    if (switched && m) verifyServiceRef.current(m.service);
  }, [resolveSelected]);

  return { skills, agents, genres, templates, llm, loadDirectory, installed, models, selected, imageModels, selectedImage, modelNotice, modelsLoading, loadModels, selectModel, selectImageModel };
}

export { EMPTY_SUMMON };
