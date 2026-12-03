import { chapterSkillTemplate, promptDisplayLabel } from "../lib/prompt-library";
import { skillSelectionKey } from "../types/composer";
import { agentKindLabel } from "../../../engine-contracts/src/catalog-classification";
/**
 * Composer —— 聊天输入框（编队 + 附件 + 斜杠菜单 + 模型 + 发送）。
 *
 * 结构对齐老前端 ChatPage 与主流 Agent 产品的惯例：
 *
 *   ┌──────────────────────────────────────────┐
 *   │ [编队 chips：专家 / 技能 / 流派模板]        │
 *   │ [附件 chips]                              │
 *   │ textarea（多行自增高，Enter 发送）          │
 *   ├──────────────────────────────────────────┤
 *   │ [＋]                      模型 ▾   [发送]  │
 *   └──────────────────────────────────────────┘
 *          ↑ 菜单在这一行上方向上弹出
 *
 * 三处与旧版 SummonBar 的关键差别：
 *   1. 触发符**留在输入框里**。旧版检测到行首 `/` 就吞掉字符再开菜单，用户打了
 *      一个字却什么都没出现，手感是坏的。现在 `/` `@` 照常输入，后续字符实时
 *      过滤菜单，选中后再把这段 token 整体替换掉 —— 与主流 Agent 一致。
 *   2. 支持**句中触发**：`写一段 @` 也能唤出，不再要求输入框为空。
 *   3. 键盘可用：↑↓ 选择、Enter 确认、Esc 关闭。菜单开着时 Enter 不发送消息。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  X, Wrench, Users, UserRound, BookMarked, Check, ChevronDown,
  FileText, Image as ImageIcon, Loader2, Zap, ListChecks, Grid2X2, Feather, Sparkles,
} from "lucide-react";
import { ComposerCapabilityMenu, ComposerAddButton, COMPOSER_MENU_ITEMS, type ComposerMenuKind } from "./ComposerCapabilityMenu";
import type { ModelPickerVideoOption, ModelThinkingControl } from "./ModelPicker";
import { useComposerTeams } from "../hooks/use-composer-teams";
import { ComposerInput } from "./ComposerInput";
import type { SkillInfo, GraphAgent, GenreInfo, AgentTemplateInfo, CapabilityRef } from "../lib/api";
import { fetchAgentProfile, fetchStyleAssets, setBookStyleAssets, distillStyleAssetRequest, type StyleAssetItem } from "../lib/api";
import { AUTH_CHANGED_EVENT } from "../lib/auth-storage";
import { ComposerSelector, type ComposerSelectorHandle } from "./ComposerSelector";
import { Button, buttonClass } from "./ui/Button";
import { composerCommandDraft, describePrompt, findSlashTrigger, isPromptRef, promptSelection, promptScopeLabel, PROMPT_BUSINESS_LABELS, type ComposerPromptCommand,
  samePromptSlot, searchPromptTemplates, usePromptLibrary } from "../lib/prompt-library";
import { agentTypeOf } from "../types/experts";
import { GENERAL_ATTACHMENT_LIMIT, GENERAL_ATTACHMENT_MAX_BYTES } from "../lib/general-agent-contracts";
import type { Summoned, PendingFile, ComposerSkill, ComposerAttachment, ComposerAttachmentControl } from "../types/composer";
import type { ModelChoice, ComposerDirectory } from "../hooks/use-composer-data";
import { removeCapability } from "../lib/template-resource-capabilities";

/* ── 风格资产（拆书/蒸馏的文风）：会话级缓存 + 开书前的待挂清单 ── */
export const STYLE_ASSETS_CHANGED_EVENT = "skoob:style-assets-changed";
const PENDING_STYLE_KEY = "skoob.pending-style-assets";
let styleAssetsCache: { at: number; items: ReadonlyArray<StyleAssetItem> } | null = null;
function readPendingStyleAssets(): string[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(PENDING_STYLE_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : [];
  } catch { return []; }
}
function writePendingStyleAssets(ids: readonly string[]): void {
  try { sessionStorage.setItem(PENDING_STYLE_KEY, JSON.stringify(ids)); } catch { /* 隐私模式没有草稿存储，跳过 */ }
}
function togglePendingStyleAsset(slug: string): string[] {
  const cur = readPendingStyleAssets();
  return cur.includes(slug) ? cur.filter(id => id !== slug) : [...cur, slug];
}

/** 副标题只放具体能力描述（用户裁决：要么写清楚它是什么，要么空着，不写类型标签废话）。 */
const brief = (text: string | null | undefined, max = 64): string => {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  // YAML 折叠符残留（历史数据里 description: >- 被按字面量存进库）不是描述，当空处理。
  if (!flat || /^(?:>|[|])[\-+]?\d*$/.test(flat)) return "";
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
import { useComposerPersonas, findComposerPersona } from "../hooks/use-composer-personas";
import { personaStageLabel } from "../../../engine-contracts/src/persona-profile";
import { isWritingAdvisor, isSourceTeam } from "../types/skills";

/**
 * 加号菜单沿用既有名称；只进入当前分类，不重复展示分类导航。
 * 人物、设定、顾问和本人化身统一按身份列出；用途与成长阶段分别展示。
 */
type MenuKind = ComposerMenuKind;
export interface ComposerMenuControl {
  close(): void;
  insertCommand(command: ComposerPromptCommand): void;
}
const MENU_ITEMS = COMPOSER_MENU_ITEMS;
const memberKey = (a: GraphAgent) => a.uid ?? `${a.graphId}:${a.name}`;
const memberKind = (a: GraphAgent) => agentKindLabel(a.kind);

/** 一个可选条目（三类统一成同一形状，键盘导航才能一视同仁）。 */
interface Option {
  readonly key: string;
  readonly title: string;
  readonly sub?: string;
  readonly desc?: string;
  readonly tone?: string;
  /** 成员卡按智能体类型分组的小节标题（仅三级成员列表用）。 */
  readonly group?: string;
  readonly icon?: React.ReactNode;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly action?: { label: string; onClick: () => void };
  readonly command?: ComposerPromptCommand;
  readonly apply: () => void | Promise<void>;
}

// 与智能体附件同一上限：后端按流式接收 80 MiB，前端校验共用同一常量，避免两头不一致。
const MAX_BYTES = GENERAL_ATTACHMENT_MAX_BYTES;
const MAX_FILES = GENERAL_ATTACHMENT_LIMIT;
const DECONSTRUCT_MIN_BYTES = 50_000;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result ?? ""));
    fr.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    fr.readAsDataURL(file);
  });
}

/**
 * 找光标前最近的触发 token。
 *
 * `/` 只在**行首**算命令（句中的斜杠通常是日期或路径，不该弹菜单）；
 * `@` 允许句中，前面是空白即可 —— 与老前端 `/(^|\s)@([\w-]*)$/` 同口径。
 */
export function findTrigger(text: string, caret: number): { kind: MenuKind; start: number; query: string } | null {
  const before = text.slice(0, caret);
  const at = /(?:^|\s)@([^\s@/]*)$/.exec(before);
  if (at) return { kind: "team", start: caret - at[1]!.length - 1, query: at[1]! };
  const slash = findSlashTrigger(text, caret);
  if (slash) return { kind: "skill", ...slash };
  return null;
}

export function Composer({
  value, onChange: onText, onSend, onAbort, busy, disabled, placeholder,
  summoned, onSummonedChange, skills, genres, templates,
  files, onFilesChange,
  model, models, selected, imageModels, selectedImage, onImageModelChange, thinkingWhileBusy, thinkingControl, onModelChange, onManageModels, modelNotice, modelsLoading, onLoadModels, onLoadDirectory, videoModelOptions,
  sendLabel, submitOn = "enter", banner, allowEmpty = false, presentation, homeToolStyle = "expanded", placeholderExamples, showSourceHint = true, tools = true,
  autoRun, onAutoRunChange, autoRunDisabled, toolbar,
  readOnly, textareaRef, inputLabel = "创作内容", rows, attachmentControl, attachmentButton = true, capabilityMenuKinds, onMenuControl, agentSelection = "profile",
  skillDirectoryLoading, skillDirectoryError, sendClassName, busyLabel, bookId, initialDistill, distillRedirect,
  promptCommands, onPromptCommand,
}: {
  readonly tools?: boolean;
  readonly value: string;
  readonly onChange: (v: string) => void;
  readonly onSend: () => void;
  readonly onAbort?: () => void;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  /** Frozen pending receipts stay retryable; editing controls are still locked. */
  readonly readOnly?: boolean;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly inputLabel?: string;
  readonly rows?: number;
  readonly attachmentControl?: ComposerAttachmentControl;
  readonly attachmentButton?: boolean;
  /** Restrict the plus-menu capability shortcuts for a domain view; attachments stay available. */
  readonly capabilityMenuKinds?: readonly ComposerMenuKind[];
  readonly onMenuControl?: (control:ComposerMenuControl|null)=>void;
  readonly promptCommands?: readonly ComposerPromptCommand[];
  readonly onPromptCommand?: (command: ComposerPromptCommand) => void;
  /** Legacy transport needs a full profile; durable messages retain its UID. */
  readonly agentSelection?: "profile" | "reference";
  readonly skillDirectoryLoading?: boolean;
  readonly skillDirectoryError?: string | null;
  readonly sendClassName?: string;
  readonly busyLabel?: string;
  /** 当前书号：风格面板里选风格资产即挂到这本书；没有（开书前的构思）则先记下、开书后生效。 */
  readonly bookId?: string;
  /** 初始即开启蒸馏模式（从专项流程跳转过来时带着）。 */
  readonly initialDistill?: boolean;
  /** 专项流程（书会话）里点蒸馏时改走这里：宿主负责切到通用模式，而不是原地开启。 */
  readonly distillRedirect?: () => void;
  readonly placeholder?: string;
  readonly presentation?: "home";
  readonly homeToolStyle?: "compact" | "expanded";
  readonly placeholderExamples?: readonly string[];
  readonly showSourceHint?: boolean;
  readonly summoned: Summoned;
  readonly onSummonedChange: (s: Summoned) => void;
  readonly skills: ReadonlyArray<ComposerSkill>;
  readonly agents: ReadonlyArray<GraphAgent>;
  /** 创作首页只在打开选择器后查短卡；选中时再查完整资料。 */
  readonly remoteAgents?: boolean;
  readonly genres: ReadonlyArray<GenreInfo>;
  readonly templates: ReadonlyArray<AgentTemplateInfo>;
  readonly files: ReadonlyArray<PendingFile>;
  readonly onFilesChange: (f: ReadonlyArray<PendingFile>) => void;
  /** 当前选中的模型。传了 models 就是可切换下拉，只传 model 则是只读展示。 */
  readonly selected?: ModelChoice | null;
  readonly models?: ReadonlyArray<ModelChoice>;
  readonly onModelChange?: (m: ModelChoice) => void;
  readonly imageModels?: ReadonlyArray<ModelChoice>;
  readonly selectedImage?: ModelChoice | null;
  readonly onImageModelChange?: (m: ModelChoice | null) => void;
  readonly thinkingWhileBusy?: boolean;
  readonly thinkingControl?: ModelThinkingControl;
  /** 只读展示用（没有可选清单时的兜底，例如服务未配置）。 */
  readonly model?: string;
  readonly onManageModels?: () => void;
  /** 使用态模型选择失效回落默认时的提示（amber 一行，见 model-choice.ts）。 */
  readonly modelNotice?: string | null;
  readonly modelsLoading?: boolean;
  readonly onLoadModels?: (refresh?: boolean) => void;
  readonly videoModelOptions?: readonly ModelPickerVideoOption[];
  readonly onLoadDirectory?: (kind: ComposerDirectory) => void;
  /** 发送按钮文案。给了就显示文字（首页的「开始创作」），否则只显示图标。 */
  readonly sendLabel?: string;
  /**
   * 允许空输入就发送。
   *
   * 拆书要的输入不是文字——拆哪本书已经由选中的书决定了，再逼用户敲一句
   * 「请拆解这本书」只是走过场。
   */
  readonly allowEmpty?: boolean;
  /**
   * 发送快捷键。
   * `enter` —— 对话场景，一句一发（Shift+Enter 换行）。
   * `mod-enter` —— 首页那种「写一段完整描述」的场景，Enter 只换行，⌘/Ctrl+Enter 才发。
   */
  readonly submitOn?: "enter" | "mod-enter";
  /** 输入框顶部插槽（首页的「已选模板」提示条）。 */
  readonly banner?: React.ReactNode;
  /** Page-specific discussion actions share the existing toolbar. */
  readonly toolbar?: React.ReactNode;
  /**
   * 推进方式（自动/逐步）。传了 onAutoRunChange 才显示加号菜单入口，
   * 与斜杠搜索和工作台顶栏共用 autoRun 偏好。
   */
  readonly autoRun?: boolean;
  readonly onAutoRunChange?: (on: boolean) => void;
  readonly autoRunDisabled?: boolean;
}) {
  const locked = !!(disabled || readOnly || busy);
  const [focused, setFocused] = useState(false);
  const [example, setExample] = useState(placeholderExamples?.[0] ?? "");
  useEffect(() => {
    if (!placeholderExamples?.length || focused || value) return;
    if (placeholderExamples.length === 1) { setExample(placeholderExamples[0]!); return; }
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let timer: ReturnType<typeof setTimeout>;
    let index = 0, length = placeholderExamples[0]!.length, deleting = true;
    const tick = () => {
      const prompt = placeholderExamples[index]!;
      length += deleting ? -1 : 1;
      setExample(prompt.slice(0, length));
      let delay = deleting ? 26 : 74;
      if (length === prompt.length) { deleting = true; delay = 1900; }
      if (length === 0) { deleting = false; index = (index + 1) % placeholderExamples.length; }
      timer = setTimeout(tick, delay);
    };
    const restart = () => {
      clearTimeout(timer);
      index = 0; length = placeholderExamples[0]!.length; deleting = true;
      setExample(placeholderExamples[0]!);
      if (!preference.matches) timer = setTimeout(tick, 1900);
    };
    restart();
    preference.addEventListener("change", restart);
    return () => { clearTimeout(timer); preference.removeEventListener("change", restart); };
  }, [placeholderExamples, focused, value]);
  const [menu, setMenu] = useState<MenuKind | null>(null);
  /* 推进方式 pill 的下拉（自动/逐步）：点 pill 弹菜单选模式，不直接切换（用户裁决 2026-10-20）。 */
  const [modeOpen, setModeOpen] = useState(false);
  const modeBtnRef = useRef<HTMLButtonElement>(null);
  const modeRootRef = useRef<HTMLDivElement>(null);
  const modeMenuId = useRef(`cp-mode-menu-${Math.random().toString(36).slice(2, 8)}`);
  const [modePos, setModePos] = useState<{ right: number; bottom: number } | null>(null);
  /** 触发 token 在文本里的起点；从 `/` `@` 唤起时有值，点按钮唤起时为 null。 */
  const [tokenStart, setTokenStart] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const section = menu;
  const { teams, team, setTeam, teamQuery, setTeamQuery, bookExperts, agentCards, setAgentCards,
    agentLoading, agentError, setAgentError, agentMore, setAgentRevision, setDirectoryRevision, agentRequest, loadMoreAgents } = useComposerTeams(menu === "team", query, composing);
  const [pickingAgent, setPickingAgent] = useState(false);
  const picking = useRef(false), latestSummoned = useRef(summoned);
  latestSummoned.current = summoned;
  useEffect(() => {
    const reset = () => setMenu(null);
    window.addEventListener(AUTH_CHANGED_EVENT, reset);
    return () => window.removeEventListener(AUTH_CHANGED_EVENT, reset);
  }, []);
  useEffect(() => {
    if (menu === "skill" || menu === "expert" || menu === "team" || menu === "prompt") onLoadDirectory?.("skills");
    if (menu === "cap") onLoadDirectory?.("genres");
  }, [menu, onLoadDirectory]);
  const selectorRef = useRef<ComposerSelectorHandle>(null);
  const [once, setOnce] = useState(false);
  const promptCatalog = usePromptLibrary(menu === "prompt" || menu === "style");
  const promptReady = promptCatalog.library.templates.length > 0;
  /* ── 风格资产（拆书/蒸馏出来的文风）：进「风格」面板，选中即挂本书 ── */
  const [styleAssets, setStyleAssets] = useState<ReadonlyArray<StyleAssetItem>>(() => styleAssetsCache?.items ?? []);
  const [mountedStyles, setMountedStyles] = useState<ReadonlyArray<string>>([]);
  const [styleBusy, setStyleBusy] = useState(false);
  const [styleRefresh, setStyleRefresh] = useState(0);
  /* ── 蒸馏模式：输入框即入口（无弹窗）。开启后粘贴一段文字或传 txt/md，
   * 发送＝提炼风格资产；传的是整本书则交还拆书流程（拆完自动产出风格）。 ── */
  const [distillMode, setDistillMode] = useState(Boolean(initialDistill));
  const [distillBusy, setDistillBusy] = useState(false);
  const [distillNotice, setDistillNotice] = useState<string | null>(null);
  const distillFile = useRef<{ name: string; text: string } | null>(null);
  useEffect(() => {
    if (menu !== "style") return;
    let active = true;
    if (!styleAssetsCache || Date.now() - styleAssetsCache.at > 60_000) {
      void fetchStyleAssets().then(items => { styleAssetsCache = { at: Date.now(), items }; setStyleAssets(items); }).catch(() => undefined);
    }
    if (bookId) {
      void import("../lib/api").then(({ fetchWorkbenchAssets }) => fetchWorkbenchAssets(bookId)).then(d => {
        if (!active) return;
        const ids = d.styleAssetIds;
        if (Array.isArray(ids)) setMountedStyles(ids.filter((id): id is string => typeof id === "string"));
      }).catch(() => undefined);
    } else {
      setMountedStyles(readPendingStyleAssets());
    }
    return () => { active = false; };
  }, [menu, bookId, styleRefresh]);
  const toggleStyleAsset = useCallback((slug: string) => {
    if (styleBusy) return;
    setStyleBusy(true);
    const done = () => setStyleBusy(false);
    if (!bookId) {
      // 开书前的构思：先记下，书工作台打开时自动挂上。
      writePendingStyleAssets(togglePendingStyleAsset(slug));
      setMountedStyles(readPendingStyleAssets());
      done();
      return;
    }
    const next = mountedStyles.includes(slug) ? mountedStyles.filter(id => id !== slug) : [...mountedStyles, slug];
    setMountedStyles(next);
    void setBookStyleAssets(bookId, next)
      .then(() => { window.dispatchEvent(new Event(STYLE_ASSETS_CHANGED_EVENT)); })
      .catch(() => undefined)
      .finally(done);
  }, [bookId, mountedStyles, styleBusy]);
  const [uploading, setUploading] = useState(false);
  const [sendAfterUpload, setSendAfterUpload] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const localTextarea = useRef<HTMLTextAreaElement>(null);
  const taRef = textareaRef ?? localTextarea;
  const fileRef = useRef<HTMLInputElement>(null);
  const replacement = useRef<string | null>(null);

  /*
   * 蒸馏模式的发送分流（用户裁决：输入框干所有事，不另做弹窗）：
   *   · 整本书（章节数多/超长）→ 不轻蒸，退回正常发送走拆书流程，拆完自动产出风格资产；
   *   · 普通一段文章/文案 → 直接调蒸馏接口，采样分析出风格资产；
   *   · 文本不足 1000 字 → 如实提示怎么补。
   */
  const runDistill = useCallback(async () => {
    const file = distillFile.current;
    const pasted = value.trim();
    const text = file?.text ?? pasted;
    setDistillNotice(null);
    if (!text) {
      setDistillNotice("蒸馏需要文本：粘贴一段至少 1000 字的文章，或上传 txt / md 文件后再发送。");
      return;
    }
    const chapterHits = (text.match(/第[0-9一二三四五六七八九十百千]+[章回节]/gu) ?? []).length;
    if (chapterHits >= 20 || text.length > 200_000) {
      // 整本书：轻蒸会失真，交还拆书（风格资产由拆书收口自动产出）。
      setDistillMode(false);
      distillFile.current = null;
      if (!pasted) onText("拆书蒸馏这本书");
      setDistillNotice("检测到整本书——已切换为拆书流程：拆完会自动产出这本书的风格资产，直接发送即可。");
      return;
    }
    if (text.length < 1000) {
      setDistillNotice(`当前样本 ${text.length} 字，至少需要 1000 字才能蒸馏出可靠风格。`);
      return;
    }
    /*
     * 命名：传文件时输入框写的就是名字/要求；纯粘贴时第一行 ≤20 字视为风格名，
     * 其余为样本正文；都没给就交给后端按风格概述自动命名。
     */
    let name = "", note: string | undefined, sampleText = text;
    if (file) {
      name = pasted.slice(0, 40) || file.name;
      note = pasted.length > 40 ? pasted.slice(40, 240) : undefined;
    } else {
      const firstLine = pasted.split("\n")[0]!.trim();
      if (firstLine.length <= 20 && pasted.length - firstLine.length >= 1000) {
        name = firstLine;
        sampleText = pasted.slice(firstLine.length).trim();
      }
    }
    setDistillBusy(true);
    try {
      await distillStyleAssetRequest({ name, text: sampleText, ...(note ? { note } : {}) });
      styleAssetsCache = null;
      setStyleRefresh(n => n + 1);
      setDistillMode(false);
      distillFile.current = null;
      if (!file) onText("");
      setDistillNotice(`风格「${name}」已生成：在加号「风格」里选中即挂到本书。`);
    } catch (cause) {
      setDistillNotice(cause instanceof Error ? cause.message : "蒸馏失败，请稍后再试。");
    } finally {
      setDistillBusy(false);
    }
  }, [value, onText]);

  const requestSend = useCallback(() => {
    if (busy || disabled || picking.current) return;
    if (uploading) { setSendAfterUpload(true); return; }
    if (distillMode && !distillBusy) { void runDistill(); return; }
    if (allowEmpty || value.trim() || files.length || attachmentControl?.items.length) onSend();
  }, [busy, disabled, uploading, allowEmpty, value, files, attachmentControl, onSend, distillMode, distillBusy, runDistill]);

  useEffect(() => {
    if (!sendAfterUpload || uploading) return;
    setSendAfterUpload(false);
    // The parent's files prop now includes the completed reads. A failed read
    // retains the draft instead of silently submitting only some attachments.
    if (!err) requestSend();
  }, [sendAfterUpload, uploading, err, requestSend]);

  const closeMenu = useCallback(() => { setMenu(null); setTeam(null); setTokenStart(null); setQuery(""); setOnce(false); }, []);
  const insertCommand = useCallback((command: ComposerPromptCommand, tokenStart?: number) => {
    if (locked) return;
    const textarea = taRef.current;
    const next = composerCommandDraft(value, command, promptCommands ?? [],
      tokenStart === undefined ? undefined : { token: { start: tokenStart, end: textarea?.selectionStart ?? value.length } });
    onText(next.text);
    closeMenu();
    requestAnimationFrame(() => {
      textarea?.focus();
      if (textarea?.value === next.text) textarea.setSelectionRange(next.start, next.end);
    });
    onPromptCommand?.(command);
  }, [locked, taRef, value, promptCommands, onText, closeMenu, onPromptCommand]);
  useEffect(() => {
    onMenuControl?.({ close: closeMenu, insertCommand });
    return () => onMenuControl?.(null);
  }, [onMenuControl, closeMenu, insertCommand]);
  /* 推进方式菜单：portal 到 body（右缘对齐触发器、贴其上方），外点/Esc/滚动关闭。 */
  useEffect(() => {
    if (!modeOpen) return;
    const sync = () => {
      const r = modeBtnRef.current?.getBoundingClientRect();
      if (r) setModePos({ right: Math.max(12, window.innerWidth - r.right), bottom: window.innerHeight - r.top + 8 });
    };
    sync();
    const off = (e: MouseEvent) => {
      const t = e.target as Node;
      // 菜单 portal 到 body，不算「外点」——否则 mousedown 先关菜单、click 落空，
      // 选项一次都点不中（SimulationEnginePicker 2026-10-05 实测踩过同款坑）。
      if (modeRootRef.current?.contains(t) || document.getElementById(modeMenuId.current)?.contains(t)) return;
      setModeOpen(false);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setModeOpen(false); };
    const dismiss = () => setModeOpen(false);
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    window.addEventListener("scroll", dismiss, { capture: true, passive: true });
    window.addEventListener("resize", dismiss);
    return () => {
      document.removeEventListener("mousedown", off);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("scroll", dismiss, { capture: true });
      window.removeEventListener("resize", dismiss);
    };
  }, [modeOpen]);
  useEffect(() => { if (locked) closeMenu(); }, [locked, closeMenu]);
  useEffect(() => {
    if (!menu || tokenStart === null) return;
    const off = (event: MouseEvent) => { if (!rootRef.current?.contains(event.target as Node)) closeMenu(); };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [menu, tokenStart, closeMenu]);

  /** 选中条目后，把触发 token（`/out` `@沈`）从输入框抹掉。 */
  const consumeToken = useCallback(() => {
    if (tokenStart === null) return;
    const el = taRef.current;
    const caret = el?.selectionStart ?? value.length;
    onText(value.slice(0, tokenStart) + value.slice(caret));
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(tokenStart, tokenStart);
    });
  }, [tokenStart, value, onText]);

  /* ── 三类条目统一成 Option[] ── */
  const kw = query.trim().toLowerCase();
  /** 推进方式两条：加号菜单与斜杠搜索共用，勾在当前态上。 */
  const modeOptions = useMemo<ReadonlyArray<Option>>(() => {
    if (!onAutoRunChange) return [];
    return [
      { key: "mode-auto", title: "自动 · 一路到底", sub: "从当前步直接烧到成品，不再每步停下等确认", icon: <Zap size={12} />, selected: autoRun === true,
        desc: "从当前步直接烧到成品，不再每步停下等确认", apply: () => onAutoRunChange(true) },
      { key: "mode-step", title: "逐步 · 每步确认", sub: "每步生成完停下等你审阅，聊天讨论后重写或通过", icon: <ListChecks size={12} />, selected: autoRun === false,
        desc: "每步生成完停下等你审阅，聊天讨论后重写或通过", apply: () => onAutoRunChange(false) },
    ];
  }, [autoRun, onAutoRunChange]);

  const selectSkill = (skill: SkillInfo) => onSummonedChange({ ...summoned,
    skills: summoned.skills.some(selected => skillSelectionKey(selected) === skillSelectionKey(skill))
      ? summoned.skills.filter(selected => skillSelectionKey(selected) !== skillSelectionKey(skill))
      : [...summoned.skills, skill] });

  const teamOptions = useMemo<ReadonlyArray<Option>>(() => {
    const term = (team ? teamQuery : query).trim().toLowerCase();
    return [...[...teams].sort((a, b) => Number(summoned.skills.some(s => s.sourceGraphId === b.bookId)) - Number(summoned.skills.some(s => s.sourceGraphId === a.bookId)))
        .filter(t => !term || t.title.toLowerCase().includes(term)).map(t => ({ key: t.bookId, title: t.title,
          // 副标题先说这本书是什么（无限流/规则怪谈…），没标签再报资料条数。
          sub: t.tags?.length ? brief(t.tags.join(" · "), 72) : `${t.agentCount} 条人物与设定资料`, icon: <Users size={18} />,
          desc: t.sourceScope ? `已分析 ${t.sourceScope.analyzedChapters ?? "待确认"} / ${t.sourceScope.totalChapters} 章` : "作品专家团",
          selected: summoned.caps.some(c => c.ref.kind === "book-team" && c.ref.id === t.bookId) || summoned.skills.some(s => s.sourceGraphId === t.bookId),
          action: { label: "召唤整团", onClick: () => { if (!summoned.skills.some(s => s.sourceGraphId === t.bookId)) onSummonedChange({ ...summoned,
            caps: [...summoned.caps.filter(c => c.ref.kind !== "book-team" || c.ref.id !== t.bookId), { ref: { kind: "book-team", id: t.bookId }, label: `专家团：${t.title}` }] }); consumeToken(); closeMenu(); } },
          apply: () => { setTeamQuery(team ? teamQuery : query); setTeam(t); setQuery(""); setAgentCards([]); } })),
      ...skills.filter(skill => isSourceTeam(skill) && !teams.some(team => skill.sourceGraphId === team.bookId)
        && (!term || `${skill.name} ${skill.id} ${skill.assetId ?? ""} ${skill.creatorName ?? ""} ${skill.description ?? ""}`.toLowerCase().includes(term)))
        .map(skill => ({ key: skillSelectionKey(skill), title: skill.name, sub: brief(skill.description),
          selected: summoned.skills.some(selected => skillSelectionKey(selected) === skillSelectionKey(skill)), apply: () => selectSkill(skill) }))];
  }, [teams, team, teamQuery, query, summoned, skills, onSummonedChange, consumeToken, closeMenu]);

  const personas = useComposerPersonas(
    menu === "expert" || menu === "agent" || summoned.caps.some(cap => ["persona", "template-resource", "user-agent", "soul-bot"].includes(cap.ref.kind)),
    agentSelection === "reference" ? "enabled" : undefined,
  );

  const options = useMemo<ReadonlyArray<Option>>(() => {
    const hit = (...fields: Array<string | undefined>) =>
      !kw || fields.some((f) => (f ?? "").toLowerCase().includes(kw));

    if (menu === "mode") return modeOptions;

    if (section === "prompt" || section === "style") {
      // 风格面板＝所有「风格」一个列表：拆书/蒸馏出来的风格资产在前（挂书生效），
      // 平台预置的口吻在后（即时生效）。用户只看「风格」，不看分类术语。
      const assetOptions = section === "style"
        ? styleAssets
            .filter(a => !kw || a.title.toLowerCase().includes(kw) || a.summary.toLowerCase().includes(kw))
            .map(a => ({
              key: `style:${a.slug}`, title: a.title,
              // 副标题写风格本身是什么（悬疑诡秘/轻松搞笑…），不写资产结构废话。
              sub: a.summary,
              desc: a.summary, icon: <Feather size={16} />,
              selected: mountedStyles.includes(a.slug),
              apply: () => { toggleStyleAsset(a.slug); },
            }))
        : [];
      const steps = searchPromptTemplates({ ...promptCatalog.library, templates: [...promptCatalog.library.templates,
        ...(section === "prompt" ? skills.filter(s => !isSourceTeam(s) && !isWritingAdvisor(s)).flatMap(s => { const t = chapterSkillTemplate(s); return t ? [t] : []; }) : [])] }, section === "style" ? "style" : "template", query).map(template => ({
        key: template.id, title: promptDisplayLabel(template),
        // 副标题＝这个模板/风格本身是干什么的；说不清楚就空着。
        sub: template.business === "style" ? brief(template.description)
          : template.id.startsWith("chapter-skill-") ? brief(template.description)
          : brief(template.description) || `用于${promptCatalog.library.steps[template.business]?.[template.step] ?? template.step}步骤${template.isDefault ? "（默认）" : ""}`,
        desc: [template.description, ...template.tags].filter(Boolean).join(" · "),
        apply: () => {
          const next = promptSelection(template, once);
          onSummonedChange({ ...summoned, caps: [...summoned.caps.filter(cap => !isPromptRef(cap.ref) ||
            (cap.ref.id !== next.ref.id && !samePromptSlot(cap.prompt ?? describePrompt(cap.ref, promptCatalog.library), next))),
            { ref: next.ref, label: next.label, prompt: { business: template.business, step: template.step } }] });
        },
      }));
      return [...assetOptions, ...steps];
    }
    if (menu === "expert" || menu === "agent") return [...personas.items.filter(item => hit(item.name, item.summary)).map(item => ({
      key: `${item.ref.kind}:${item.ref.id}`, title: `${item.name} · ${item.bot?.stageLabel ?? personaStageLabel(item.evolution?.stage)}`,
      sub: brief(item.summary), desc: item.summary, icon: <UserRound size={16} />,
      selected: summoned.caps.some(cap => cap.ref.kind === item.ref.kind && cap.ref.id === item.ref.id),
      disabled: item.disabled,
      apply: () => onSummonedChange({ ...summoned, caps: [...summoned.caps.filter(cap => cap.ref.kind !== "soul-bot"
        && (item.ref.kind !== "soul-bot" || !["persona", "template-resource", "template", "user-agent"].includes(cap.ref.kind))
        && (cap.ref.kind !== item.ref.kind || cap.ref.id !== item.ref.id)),
        { ref: item.ref, label: item.name }] }),
    })), ...skills.filter(s => isWritingAdvisor(s) && !personas.items.some(item => item.skillAssetIds?.includes(s.assetId ?? "")) && hit(s.name, s.id, s.assetId, s.creatorName, s.description, s.whenToUse, ...(s.triggers ?? []))).map(s => ({
      key: skillSelectionKey(s), title: `${s.name} · ${personaStageLabel(1)}`, sub: brief(s.whenToUse || s.description), icon: <UserRound size={16} />,
      selected: summoned.skills.some(x => skillSelectionKey(x) === skillSelectionKey(s)),
      apply: () => selectSkill(s),
    }))];
    if (menu === "skill") {
      const commands = tokenStart === null ? [] : (promptCommands ?? [])
        .filter(command => hit(command.name, command.description))
        .map(command => ({ key: `command:${command.name}`, title: `/${command.name}`, sub: command.description,
          icon: <Wrench size={16} />, command, apply: () => {} }));
      return [...commands, ...(kw ? modeOptions.filter(m => hit(m.title, "模式", "auto")) : []), ...skills
        // 风格资产只进「风格」面板（一个概念一个入口）。subtype 可能被个别管线丢掉，
        // slug 前缀 style- 是稳定契约，双保险过滤。
        .filter(s => s.subtype !== "style" && !s.id.startsWith("style-") && !isWritingAdvisor(s) && !isSourceTeam(s) && hit(s.name, s.id, s.assetId, s.creatorName, s.description, s.whenToUse))
        .map(s => ({ key: skillSelectionKey(s), title: s.name,
          sub: brief(s.whenToUse || s.description),
          desc: s.whenToUse || s.description, icon: <Wrench size={16} />,
          selected: summoned.skills.some(x => skillSelectionKey(x) === skillSelectionKey(s)),
          apply: () => selectSkill(s) }))];
    }
    if (menu === "team" && !team) return teamOptions;
    if (bookExperts) return agentCards.map(a => ({
        key: memberKey(a), title: a.name, sub: `${memberKind(a)} · ${a.bookTitle ?? team?.title ?? "作品资料"}`,
        desc: a.bio || a.persona, icon: <Users size={16} />, group: memberKind(a),
        selected: summoned.agents.some(selected => memberKey(selected) === memberKey(a)) || summoned.caps.some(cap => cap.ref.kind === "book-agent" && cap.ref.id === memberKey(a)),
        apply: () => undefined,
      }));
    if (section === "cap") {
      const items = [
        ...genres.map((g) => ({ ref: { kind: "genre" as const, id: g.id }, label: g.name, sub: brief(g.summary) || (g.bookCount ? `${g.bookCount} 本书同流派` : "") })),
      ];
      return items
        .filter((i) => !summoned.caps.some((c) => c.ref.kind === i.ref.kind && c.ref.id === i.ref.id) && hit(i.label, i.ref.id))
        .map((i) => ({
          key: `${i.ref.kind}-${i.ref.id}`, title: i.label, sub: i.sub, desc: i.sub,
          icon: <BookMarked size={12} />,
          apply: () => onSummonedChange({ ...summoned, caps: [...summoned.caps, { ref: i.ref as CapabilityRef, label: i.label }] }),
        }));
    }
    return [];
  }, [menu, section, kw, skills, teams, team, agentCards, genres, templates, summoned, onSummonedChange, promptCatalog.library, query, once, modeOptions, bookExperts, teamOptions, personas.items, styleAssets, mountedStyles, promptCommands, tokenStart]);
  const hasPromptScope = (section === "prompt" || section === "style") && options.length > 0;

  const pick = useCallback(async (opt: Option) => {
    if (locked || picking.current) return;
    if (opt.command) { insertCommand(opt.command, tokenStart ?? undefined); return; }
    if (menu === "add" || (menu === "team" && !team && opt.action)) { opt.apply(); return; }
    if (bookExperts && agentCards.some(card => memberKey(card) === opt.key)) {
      if (agentSelection === "reference") {
        onSummonedChange({ ...summoned, caps: [...summoned.caps.filter(cap => cap.ref.kind !== "book-agent" || cap.ref.id !== opt.key),
          { ref: { kind: "book-agent", id: opt.key }, label: opt.title }] });
        consumeToken(); closeMenu(); return;
      }
      const revision = agentRequest.current;
      picking.current = true; setPickingAgent(true); setErr(null);
      try {
        const profile = await fetchAgentProfile(opt.key);
        if (revision !== agentRequest.current) return;
        const current = latestSummoned.current;
        onSummonedChange({ ...current, agents: [...current.agents.filter(a => memberKey(a) !== memberKey(profile)), profile] });
      } catch (e) {
        if (revision === agentRequest.current) setErr(e instanceof Error ? e.message : "角色档案读取失败，请再次选择重试。");
        return;
      } finally { picking.current = false; setPickingAgent(false); }
    } else {
      picking.current = true;
      try { await opt.apply(); }
      catch (cause) { setErr(cause instanceof Error ? cause.message : "模板选用失败"); return; }
      finally { picking.current = false; }
    }
    consumeToken();
    closeMenu();
  }, [consumeToken, closeMenu, menu, team, onSummonedChange, bookExperts, locked, agentSelection, summoned, agentCards, insertCommand, tokenStart]);

  const switchSection = (kind: MenuKind) => { setMenu(kind); setQuery(""); setTeam(null); setAgentCards([]); };

  /* ── 输入：实时识别触发符 ── */
  const handleChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (locked) return;
    const next = e.target.value;
    onText(next);
    const t = tools ? findTrigger(next, e.target.selectionStart ?? next.length) : null;
    if (t) {
      setMenu(previous => t.kind === "team" && previous === "team" && team ? "team"
        : t.kind === "skill" && (previous === "prompt" || previous === "style" || previous === "cap") ? previous : t.kind);
      setTokenStart(t.start);
      setQuery(t.query);
    } else if (tokenStart !== null) {
      closeMenu();   // token 被删掉/离开了，菜单跟着收
    }
  }, [onText, tokenStart, closeMenu, team, tools, locked]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (menu && tokenStart === null && e.key === "Escape") { e.preventDefault(); closeMenu(); taRef.current?.focus(); return; }
    if (menu && selectorRef.current?.handleKeyDown(e)) return;
  }, [menu, tokenStart, closeMenu]);

  /* ── 附件 ── */
  /* 蒸馏模式下先抓一份 txt/md 的纯文本（发送时直接喂蒸馏接口，不弹任何窗）。 */
  const captureDistillFile = async (list: File[]) => {
    const textFile = list.find(f => /\.(txt|md|markdown)$/i.test(f.name) && f.size <= 50 * 1024 * 1024);
    if (textFile) {
      try { distillFile.current = { name: textFile.name.replace(/\.(txt|md|markdown)$/i, ""), text: await textFile.text() }; }
      catch { distillFile.current = null; }
    }
  };
  const pickFiles = useCallback(async (list: File[]) => {
    if (!list?.length || locked) return;
    if (distillMode) await captureDistillFile(list);
    if (attachmentControl) {
      try {
        if (replacement.current) { const id = replacement.current; replacement.current = null; await attachmentControl.onRetry(id, list[0]); }
        else await attachmentControl.onPick(list);
        setErr(null);
      } catch (cause) { setErr(cause instanceof Error ? cause.message : "上传失败"); }
      return;
    }
    setErr(null);
    const room = MAX_FILES - files.length;
    if (room <= 0) { setErr(`一条消息最多 ${MAX_FILES} 个附件`); return; }
    setUploading(true);
    try {
      const next: PendingFile[] = [];
      for (const file of Array.from(list).slice(0, room)) {
        if (file.size > MAX_BYTES) { setErr(`${file.name} 超过 ${MAX_BYTES / 1024 / 1024}MB`); continue; }
        const dataUrl = await readAsDataUrl(file);
        const mediaType = file.type || "application/octet-stream";
        next.push({
          id: `${Date.now()}-${next.length}-${file.name}`,
          filename: file.name, mediaType, dataUrl, size: file.size,
          deconstructable: !mediaType.startsWith("image/") && file.size >= DECONSTRUCT_MIN_BYTES,
        });
      }
      if (next.length) onFilesChange([...files, ...next]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "读取文件失败");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }, [files, onFilesChange, attachmentControl, locked, distillMode]);



  const teamCount = summoned.skills.length + summoned.agents.length + summoned.caps.length;
  const hasSource = files.some((f) => f.deconstructable) || !!attachmentControl?.items.some(file => file.deconstructable);
  const attachments: readonly ComposerAttachment[] = attachmentControl?.items ?? files;
  const openFiles = () => { replacement.current = null; closeMenu(); };

  return (
    <div className="cp" ref={rootRef}>
      <ComposerInput className="cp-box" textareaRef={taRef}
        input={{ value, onChange: handleChange, onKeyDown: handleKeyDown,
          onCompositionStart: () => setComposing(true), onCompositionEnd: () => setComposing(false),
          "aria-label": inputLabel, rows, onFocus: () => setFocused(true), onBlur: () => setFocused(false),
          placeholder: placeholderExamples?.length && !focused && !value ? example : placeholder ?? "描述你想写的故事…（/ 选技能，@ 找专家团）",
          disabled, readOnly: readOnly || busy }}
        onSend={requestSend} submitOn={submitOn} busy={busy} onAbort={onAbort} sendLabel={sendLabel} busyLabel={busyLabel}
        sendDisabled={!!disabled || pickingAgent || (!allowEmpty && !value.trim() && !attachments.length && !uploading)}
        presentation={presentation} homeToolStyle={homeToolStyle} attachmentButton={attachmentButton}
        sendClassName={sendClassName ?? (presentation === "home" && homeToolStyle === "expanded" ? buttonClass({ variant: "primary" }) : undefined)}
        extraTools={distillMode ? (
          <Button surface="composerTool" className="cp-distill is-on" disabled={distillBusy}
            title={distillBusy ? "正在蒸馏文风…" : "蒸馏模式开启中：粘贴一段文章或传 txt/md 后发送即提炼风格；点击关闭"}
            aria-pressed="true" onClick={() => { setDistillMode(false); setDistillNotice(null); }}>
            {distillBusy ? <Loader2 size={12} className="cp-spin" /> : <Sparkles size={12} />}蒸馏
          </Button>
        ) : undefined}
        files={tools ? { onPick: pickFiles, onOpen: openFiles, inputRef: fileRef, uploading, accept: attachmentControl ? undefined : ".txt,.md,.markdown,.json,.csv,image/*" } : undefined}
        model={models ? { models, allowThinkingWhileDisabled: thinkingWhileBusy && !disabled, thinkingControl, selected: selected ?? null, onChange: m => onModelChange?.(m),
          imageModels, selectedImage, onImageChange: onImageModelChange,
          onManage: onManageModels, fallback: model, notice: modelNotice, loading: modelsLoading, onLoadModels, videoOptions: videoModelOptions,
          triggerClassName: presentation === "home" && homeToolStyle === "expanded" ? buttonClass() : undefined } : model}
        onManageModels={onManageModels}
        actions={tools && <ComposerAddButton className="ga-skill-trigger" open={menu !== null} disabled={locked} loading={uploading}
          count={teamCount}
          more={presentation === "home" && homeToolStyle === "expanded"}
          onClick={() => { if (menu) closeMenu(); else { setMenu("add"); setTokenStart(null); setQuery(""); setTeam(null); } }} />}
        toolbar={tools && <>
            {/* 推进方式常显 pill（用户裁决 2026-10-20）：挂在附件旁，点开菜单选模式；
                自动态橙色点亮，斜杠菜单两条目与它共用同一状态。 */}
            {onAutoRunChange && <div ref={modeRootRef} style={{ display: "inline-flex" }}>
              <button type="button" ref={modeBtnRef}
                className={buttonClass({ surface: "composerTool" }, autoRun ? "cp-mode is-auto" : "cp-mode")}
                disabled={autoRunDisabled}
                aria-haspopup="menu" aria-expanded={modeOpen}
                title="选择推进方式：自动一路到底，或每步停下等确认"
                onClick={() => setModeOpen(v => !v)}>
                <Zap size={12} aria-hidden="true" />{autoRun ? "自动" : "逐步"}
                <ChevronDown size={11} aria-hidden="true" />
              </button>
              {modeOpen && createPortal(
                <div className="cp-mode-menu" id={modeMenuId.current} role="menu" aria-label="推进方式"
                  style={modePos ? { right: modePos.right, bottom: modePos.bottom } : undefined}>
                  <button type="button" role="menuitemradio" aria-checked={autoRun === true}
                    className={`cp-mode-option${autoRun ? " is-current" : ""}`}
                    onClick={() => { onAutoRunChange(true); setModeOpen(false); }}>
                    <span className="cp-mode-option-head"><Zap size={13} aria-hidden="true" />自动 · 一路到底
                      {autoRun && <Check size={13} className="cp-mode-option-check" aria-hidden="true" />}</span>
                    <span className="cp-mode-option-desc">从当前步直接跑到目标章节完本，中途不再停下等确认；失败会停下交回给你。</span>
                  </button>
                  <button type="button" role="menuitemradio" aria-checked={autoRun !== true}
                    className={`cp-mode-option${autoRun ? "" : " is-current"}`}
                    onClick={() => { onAutoRunChange(false); setModeOpen(false); }}>
                    <span className="cp-mode-option-head"><ListChecks size={13} aria-hidden="true" />逐步 · 每步确认
                      {!autoRun && <Check size={13} className="cp-mode-option-check" aria-hidden="true" />}</span>
                    <span className="cp-mode-option-desc">每步生成完停下等你审阅，可以先讨论再决定重写或通过。</span>
                  </button>
                </div>, document.body)}
            </div>}
            {presentation === "home" && homeToolStyle === "expanded" && <>
              <Button variant="ghost" className="cp-labeled-tool" disabled={locked} aria-expanded={menu === "expert"} aria-haspopup="dialog"
                onClick={() => { if (menu === "expert") closeMenu(); else { setMenu("expert"); setTokenStart(null); setQuery(""); setTeam(null); } }}><UserRound size={18} strokeWidth={1.5} />智能体</Button>
              <Button variant="ghost" className="cp-labeled-tool" disabled={locked} aria-expanded={menu === "skill"} aria-haspopup="dialog"
                onClick={() => { if (menu === "skill") closeMenu(); else { setMenu("skill"); setTokenStart(null); setQuery(""); setTeam(null); } }}><Grid2X2 size={18} strokeWidth={1.5} />技能</Button>
            </>}
            {toolbar}
            {/* typed（/ @ 触发符）自动补全：沿用单面板；点选菜单走下面的级联浮卡 */}
            {menu !== null && tokenStart !== null && <ComposerSelector ref={selectorRef} tabs={[]} tab={menu} onTab={() => {}}
              compact searchable={false} typed
              query={query} onQuery={setQuery} options={options}
              onPick={pick} onClose={() => { closeMenu(); taRef.current?.focus(); }}
              onCompositionChange={setComposing}
              title={menu === "team" ? "专家团" : (menu === "agent" || menu === "expert") ? "智能体" : menu === "mode" ? "推进方式" : MENU_ITEMS.find(item => item.kind === menu)?.label ?? "选择"}
              promptScope={hasPromptScope ? { once, onChange: setOnce } : undefined}
              loading={(menu === "agent" || menu === "expert") ? (personas.loading || !!skillDirectoryLoading) && !options.length : menu === "skill" || menu === "team" ? skillDirectoryLoading : (section === "prompt" || section === "style") && promptCatalog.loading}
              error={(menu === "agent" || menu === "expert") ? !options.length ? personas.error ?? skillDirectoryError : null : menu === "skill" || menu === "team" ? skillDirectoryError : (section === "prompt" || section === "style") ? promptCatalog.error : null}
              toolbar={menu === "agent" && options.length > 0 && personas.error ? <p role="alert">{personas.error}</p> : undefined}
              pickLabel="选择" />}
            {menu !== null && tokenStart === null && <ComposerCapabilityMenu menu={menu} root={rootRef} textarea={taRef}
              onSection={switchSection} onClose={closeMenu} onFiles={() => { openFiles(); fileRef.current?.click(); }} showMode={!!onAutoRunChange}
              menuItems={capabilityMenuKinds}
              distill={{ active: distillMode, onToggle: () => {
                // 专项流程（书会话）里选蒸馏＝切到通用模式去蒸（宿主给跳转），通用对话里原地开关。
                if (distillRedirect) { distillRedirect(); return; }
                setDistillMode(v => !v); setDistillNotice(null);
              } }}
              section={{ options: menu === "team" ? teamOptions : options, onPick: option => { if (menu === "team" && option.action) void option.apply(); else void pick(option); },
                query: menu === "team" && team ? teamQuery : query, onQuery: menu === "team" && team ? setTeamQuery : setQuery,
                searchPlaceholder: menu === "team" ? "搜索专家团名称…" : (menu === "expert" || menu === "agent") ? "搜索智能体名称或用途…" : "搜索名称、步骤或标签…",
                scope: hasPromptScope ? { once, onChange: setOnce } : undefined,
                loading: menu === "team" ? (agentLoading || skillDirectoryLoading) && !teamOptions.length : (menu === "agent" || menu === "expert") ? personas.loading || skillDirectoryLoading : menu === "skill" ? skillDirectoryLoading : (menu === "prompt" || menu === "style") && promptCatalog.loading,
                error: menu === "team" ? !team ? agentError ?? skillDirectoryError : null : (menu === "agent" || menu === "expert") ? personas.error ?? skillDirectoryError : menu === "skill" ? skillDirectoryError : (menu === "prompt" || menu === "style") ? promptCatalog.error : null,
                onRetry: menu === "team" ? () => { setAgentError(null); setDirectoryRevision(n => n + 1); if (skillDirectoryError) onLoadDirectory?.("skills"); }
                  : (menu === "skill" || menu === "expert") && skillDirectoryError ? () => onLoadDirectory?.("skills") : undefined,
                empty: menu === "team" ? (team ? teamQuery : query) ? "没有匹配的专家团" : "书库还没有可召唤的作品资料" : undefined }}
              members={menu === "team" && team ? { options, onPick: option => void pick(option), query, onQuery: setQuery, onCompositionChange: setComposing,
                searchPlaceholder: "搜索本书人物或设定…", loading: agentLoading || pickingAgent, error: agentError,
                onRetry: () => { if (agentCards.length && agentMore) void loadMoreAgents(); else setAgentRevision(n => n + 1); },
                onMore: agentMore ? () => void loadMoreAgents() : undefined,
                empty: query ? `没有匹配「${query}」的资料` : "这本书还没有沉淀人物与设定" } : undefined} />}

        </>}>
        {banner}
        {/* ── 编队 chips ── */}
        {(teamCount > 0 || mountedStyles.length > 0) && (
          <div className="cp-team composer-selection-chips">
            {/* 挂载中的风格：书级生效，chip 展示与移除（与技能 chip 同排，即时可见）。 */}
            {mountedStyles.map((slug) => {
              const name = styleAssets.find(a => a.slug === slug)?.title ?? slug;
              return (
                <span key={`style-${slug}`} className="cp-chip composer-selection-chip is-cap">
                  <Feather size={10} /><span className="cp-chip-n">风格：{name}</span>
                  {!bookId && <small>开书后生效</small>}
                  <button type="button" disabled={locked} onClick={() => toggleStyleAsset(slug)}
                    aria-label={`移除风格 ${name}`}><X size={11} /></button>
                </span>
              );
            })}
            {summoned.agents.map((a) => {
              const t = agentTypeOf(a.agentType || a.tier);
              return (
                <span key={`a-${memberKey(a)}`} className={`cp-chip composer-selection-chip is-${t.tone}`}>
                  <span>{t.emoji}</span><span className="cp-chip-n" title={a.bookTitle}>{a.name}{a.bookTitle && <small> · {a.bookTitle}</small>}</span>
                  <button type="button" disabled={locked} onClick={() => onSummonedChange({ ...summoned, agents: summoned.agents.filter((x) => memberKey(x) !== memberKey(a)) })}
                    aria-label={`移除 ${a.name}`}><X size={11} /></button>
                </span>
              );
            })}
            {summoned.skills.map((s) => (
              <span key={`s-${skillSelectionKey(s)}`} className="cp-chip composer-selection-chip is-skill">
                {isSourceTeam(s) ? <Users size={10} /> : isWritingAdvisor(s) ? <UserRound size={10} /> : <Wrench size={10} />}<span className="cp-chip-n">{isSourceTeam(s) ? `专家团：${s.name.replace(/\s*Skill$/u, "")}` : isWritingAdvisor(s) ? `智能体：${s.name}` : s.name}</span>
                <button type="button" disabled={locked} onClick={() => onSummonedChange({ ...summoned, skills: summoned.skills.filter((x) => skillSelectionKey(x) !== skillSelectionKey(s)) })}
                  aria-label={`移除 ${s.name}`}><X size={11} /></button>
              </span>
            ))}
            {summoned.caps.map((c) => {
              const label = findComposerPersona(personas.items, c.ref)?.name
                ?? (isPromptRef(c.ref) ? (() => { const t = promptCatalog.library.templates.find(template => template.id === c.ref.id); return t ? promptDisplayLabel(t) : undefined; })() : undefined) ?? c.label;
              return <span key={`c-${c.ref.kind}-${c.ref.id}`} className="cp-chip composer-selection-chip is-cap">
                <BookMarked size={10} /><span className="cp-chip-n">{label}</span>{isPromptRef(c.ref) && <small>{promptScopeLabel(c.ref)}</small>}
                <button type="button" disabled={locked} onClick={() => onSummonedChange(removeCapability(summoned, c.ref))}
                  aria-label={`移除 ${label}`}><X size={11} /></button>
              </span>
            })}
          </div>
        )}

        {/* ── 附件 chips ── */}
        {attachments.length > 0 && (
          <div className="cp-files ga-files">
            {attachments.map((f) => (
              <div key={f.id} className={`cp-chip ga-file is-file${f.deconstructable ? " is-src" : ""}`}>
                {f.mediaType?.startsWith("image/") ? <ImageIcon size={11} /> : <FileText size={11} />}
                <div><span className="cp-chip-n">{f.filename}</span>{f.status && <small>{f.size !== undefined ? `${(f.size / 1024).toFixed(1)} KB · ` : ""}{f.status}</small>}</div>
                {f.error && <span className="ga-error">{f.error}</span>}
                {f.retry && <button type="button" disabled={locked} onClick={() => {
                  if (f.retry === "replace") { replacement.current = f.id; fileRef.current?.click(); }
                  else attachmentControl?.onRetry(f.id);
                }}>重试上传</button>}
                <button type="button" disabled={locked} onClick={() => attachmentControl ? attachmentControl.onRemove(f.id) : onFilesChange(files.filter((x) => x.id !== f.id))}
                  aria-label={`移除 ${f.filename}`}><X size={11} /></button>
              </div>
            ))}
          </div>
        )}

      </ComposerInput>

      {hasSource && showSourceHint && (
        <div className="cp-hint">
          检测到长文本，可以说「拆这本书」让天王拆成世界观 / 大纲 / 角色资产并生成二创 Skill。
        </div>
      )}
      {err && <div className="cp-err">{err}</div>}
      {distillNotice && <div className="cp-hint" role="status">{distillNotice}</div>}
    </div>
  );
}
