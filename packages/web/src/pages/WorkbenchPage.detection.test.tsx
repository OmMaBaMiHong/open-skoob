// @vitest-environment jsdom
import { act, forwardRef, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentInteractionActions } from "../components/agent/AgentInteractionActions";
import type { AgentConversationController } from "../hooks/use-agent-conversation";
import { workflowInteraction } from "../lib/general-agent-contracts";
import { WorkbenchPage } from "./WorkbenchPage";

const state = vi.hoisted(() => ({ verdict: vi.fn(), rewrite: vi.fn(), command: vi.fn(), regenerate: vi.fn(async () => null), token: "test", saved: "", auditOutput: {} as Record<string, unknown>, phase: "awaiting_review", preview: "", previewReads: vi.fn(), hasOutput: true, emptyOutput: false, outline: "", step: "chapter_write", simulation: false, simEnabled: true, simSave: vi.fn(), pause: vi.fn(), events: new Set<(event: { type: string; data: Record<string, unknown> }) => void>() }));
const content = "夜雨落在门前。他攥紧了手里的钥匙。\n".repeat(35);
const catalog = vi.hoisted(() => ({ reload: vi.fn(), error: "", chapters: vi.fn(async () => ({ chapters: [] as Array<{number: number; title: string; status: string}>, cursor: 3 })) }));
const directorySettings = vi.hoisted(() => ({
  mode: "cycle" as "cycle" | "full",
  save: vi.fn(),
}));
const creationSettings = vi.hoisted(() => ({
  thinking: false, autoRun: false, saveThinking: vi.fn(), saveAutoRun: vi.fn(),
}));
vi.mock("../lib/api", async original => {
  const api = await original<object>();
  const text = "夜雨落在门前。他攥紧了手里的钥匙。\n".repeat(35);
  return { ...api, reviewLoopStep: vi.fn(), regenerateLoopStep: state.regenerate, deAiVerdict: state.verdict, deAiRewrite: state.rewrite,
    pauseLoop: state.pause,
    fetchSimulationSettings: async () => ({ enabled: state.simEnabled, cast: [], roster: [], stages: Object.fromEntries(["worldview", "outline", "chapterPlan", "volume", "chapterWrite", "simulate"].map(stage => [stage, { enabled: state.simEnabled, platform: "reddit", rounds: 6 }])) }),
    saveSimulationSettings: async (book: string, patch: { enabled?: boolean }) => { state.simSave(book, patch); if (patch.enabled !== undefined) state.simEnabled = patch.enabled; },
    fetchAutoRun: async () => creationSettings.autoRun,
    setAutoRun: async ({ bookId, autoRun }: { bookId: string; autoRun: boolean }) => {
      await creationSettings.saveAutoRun(bookId, autoRun);
      creationSettings.autoRun = autoRun;
      return { autoRun };
    },
    fetchBookCreationThinking: async () => creationSettings.thinking,
    saveBookCreationThinking: async (book: string, thinking: boolean) => {
      await creationSettings.saveThinking(book, thinking);
      creationSettings.thinking = thinking;
      return thinking;
    },
    fetchChapterCatalogMode: async () => directorySettings.mode,
    saveChapterCatalogMode: async (book: string, mode: "cycle" | "full") => {
      await directorySettings.save(book, mode);
      directorySettings.mode = mode;
      return mode;
    },
    restoreWorkbenchSession: async () => ({ sessionId: "session", messages: [] }),
    fetchLoopState: async () => ({ loopId: "loop", title: "交互测试", strategy: state.simulation ? "simulate" : "fast", hasSimulation: true,
      snapshot: { workflowId: "workflow", version: 1, status: state.phase, currentStepId: state.step === "chapter_write" ? "chapter_write-1" : state.step,
        steps: (state.step === "chapter_write" ? [1, 2] : [1]).map(number => ({ id: state.step === "chapter_write" ? `chapter_write-${number}` : state.step, type: state.step, status: number === 1 ? state.phase : "confirmed", attempt: 1,
          error: number === 1 ? catalog.error : undefined,
          output: state.hasOutput ? state.emptyOutput ? {} : { content: number === 1 ? text : "第二章正文", wordCount: number === 1 ? text.length : 5, agentSync: { ok: true }, ...state.auditOutput } : null })) } }),
    fetchCreationPreview: async (book: string, stepId?: string) => {
      state.previewReads(book, stepId);
      return { preview: state.preview ? { bookId: "book", stepId: state.step === "chapter_write" ? "chapter_write-1" : state.step, requestId: "preview", stage: "writer", text: state.preview, draft: true } : null, activity: null, outline: state.outline ? { text: state.outline, done: 3, total: 3, phase: "syncing", charactersDone: 1, charactersTotal: 4 } : null };
    },
    fetchLiveChapter: async (_book: string, number: number) => ({ content: number === 1 ? state.saved || text : "第二章正文", title: `章名${number}`, wordCount: text.length }),
    fetchChapterCatalog: catalog.chapters, fetchWorkbenchAssets: async () => ({ styleAssetIds: [] }),
    fetchChatSessions: async () => [], fetchRoundSessionsWithCursor: async () => ({ sessions: [], cursor: 3 }),
    saveChapterText: async (_book: string, _chapter: number, value: string) => { state.saved = value; },
    fetchStepPreviewText: async (book: string, stepId: string) => {
      state.previewReads(book, stepId, "textOnly");
      return {preview:{bookId:book, stepId, stage:"chapter_write", requestId:"preview", callId:"writer", revision:9, text:state.preview}};
    },
    AgentEventSource: class {
      constructor(private handle: (event: { type: string; data: Record<string, unknown> }) => void) {}
      connect() { state.events.add(this.handle); }
      disconnect() { state.events.delete(this.handle); }
    },
  };
});
const interaction=()=>workflowInteraction({kind:"book",id:"book"},{workflowId:"workflow",version:1,status:state.phase,currentStepId:state.step === "chapter_write" ? "chapter_write-1" : state.step},state.step === "chapter_write" ? "第 1 章" : state.step);
vi.mock("../lib/general-agent-api",async original=>({...await original<object>(),openAgentInteraction:async()=>({sessionId:"session"}),fetchAgentInteraction:async()=>interaction(),executeAgentInteraction:async(command:unknown)=>{await state.command(command);return interaction();}}));
vi.mock("../hooks/use-general-agent",()=>({useGeneralAgent:()=>({state:null,connection:"connected",error:null,refresh:async()=>{},cancel:async()=>{},reconnect:()=>{}})}));
vi.mock("../lib/auth-storage", async original => ({ ...await original<object>(), readAuth: () => ({ userId: "author", token: state.token }) }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: true, loading: false, featureAccess: { "deai.check": true, "deai.rewrite.tool": true } }) }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => ({ models: [], selected: {service:"gaotk",id:"deepseek-flash",name:"deepseek-flash"}, loadModels: catalog.reload }) }));
vi.mock("../components/WritersRoomPanel", () => ({ WritersRoomPanel: () => null }));
vi.mock("../components/FluidFire", () => ({ FluidFire: () => null }));
vi.mock("../components/BlockWallBackground", () => ({ BlockWallBackground: () => null }));
vi.mock("../components/BranchesPanel", () => ({ BranchesPanel: () => null }));
vi.mock("../pages/WorkbenchGraphPage", () => ({ WorkbenchGraphPage: () => null }));
vi.mock("../components/CastPanel", () => ({ CastPanel: ({ onPickChapter, chapters }: { onPickChapter: (id: string) => void; chapters: Array<{ number: number; state: string }> }) => <aside className="cast" data-chapters={JSON.stringify(chapters.map(({ number, state }) => [number, state]))}>
  {[1, 2].map(number => <button key={number} onClick={() => onPickChapter(`chapter_write-${number}`)}>选第{number}章</button>)}
</aside> }));
vi.mock("../components/CopilotPanel",()=>({CopilotPanel:forwardRef((props:{conversation:AgentConversationController;reviewDisabled?:boolean;onView?:()=>void;taskActions?:ReactNode;toolbarActions?:ReactNode;quickActions:ReadonlyArray<string>},_ref)=><aside className="cop"><div className="cop-in">
 {props.conversation.interaction?.snapshot.actions.length ? <AgentInteractionActions actions={props.conversation.interaction.snapshot.actions} title={props.conversation.interaction.snapshot.message} busy={props.conversation.interaction.busy} reviewDisabled={props.reviewDisabled || !props.conversation.reviewReady} onAction={props.conversation.action}/> : <div className="cop-quick">{props.quickActions.join(" · ")}</div>}
 <p data-workflow-activity>{props.conversation.activity?.message}</p>{props.conversation.error && <p role="alert">{props.conversation.error}</p>}<textarea aria-label="助手草稿" defaultValue="保留我的讨论草稿"/>{props.toolbarActions}</div></aside>)}));

const result = {
  reportVersion: "full-text-v3", verdict: { aigcValue: 0.64, band: "suspect", bandLabel: "疑似 AI", bandMeaning: "建议结合上下文复核。", signals: [], warnings: ["部分信号未取得结果"] },
  coverage: { status: "partial", analyzedChars: 500, totalChars: content.length, ratio: 500 / content.length, scoredTokens: 500, expectedScoredTokens: 600 },
  detection: { score: 36, issues: [{ ruleId: "r1", name: "重复叙述", description: "这一句重复解释了动作", matchedText: "夜雨落在门前", position: { start: 0, end: 6 }, severity: "medium", suggestion: "留下具体动作。" }],
    vocabularyIssues: [], summary: { totalIssues: 1, highSeverity: 0, mediumSeverity: 1, lowSeverity: 0 } },
  judge: null,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const scroll = vi.fn();
const render = () => root.render(<MemoryRouter initialEntries={["/workbench/book"]}><Routes><Route path="/workbench/:bookId" element={<WorkbenchPage />} /></Routes></MemoryRouter>);
const click = async (text: string, parent: ParentNode = document.body) => {
  const button = Array.from(parent.querySelectorAll<HTMLButtonElement>("button")).find(item => (item.textContent?.trim() === text || item.getAttribute("aria-label") === text));
  if (!button) throw new Error(`找不到按钮：${text}`);
  await act(async () => button.click());
};

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  HTMLElement.prototype.scrollIntoView = scroll;
  state.command.mockReset(); state.verdict.mockReset().mockResolvedValue(result); state.rewrite.mockReset(); state.saved = ""; state.token = "test"; state.phase = "awaiting_review"; state.preview = ""; state.step = "chapter_write"; state.simulation = false; state.simEnabled = true; state.simSave.mockReset(); state.pause.mockReset().mockResolvedValue(undefined); scroll.mockClear();
  state.outline = ""; state.auditOutput = {};
  state.hasOutput = true; state.emptyOutput = false; state.previewReads.mockClear();
  catalog.reload.mockClear(); catalog.error = ""; catalog.chapters.mockClear();
  directorySettings.mode = "cycle"; directorySettings.save.mockReset();
  creationSettings.thinking = false; creationSettings.autoRun = false;
  creationSettings.saveThinking.mockReset(); creationSettings.saveAutoRun.mockReset();
  localStorage.clear();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => render());
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it("shares the initial chapter index and reconciles a committed catalog after an overlapping read", async () => {
  expect(catalog.chapters).toHaveBeenCalledTimes(1);
  const send = async (sequence: number) => {
    await act(async () => {
      for (const handler of state.events) handler({ type: "creation-loop:catalog", sequence, data: { bookId: "book", reloadCatalog: true } } as Parameters<typeof handler>[0]);
    });
  };
  await send(3);
  expect(catalog.chapters).toHaveBeenCalledTimes(1);
  let complete!: (data: Awaited<ReturnType<typeof catalog.chapters>>) => void;
  catalog.chapters.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce({ chapters: [{ number: 3, title: "最新目录", status: "planned" }], cursor: 5 });
  await send(4);
  await send(5);
  await act(async () => complete({ chapters: [], cursor: 4 }));
  expect(catalog.chapters).toHaveBeenCalledTimes(3);
  expect(JSON.parse(host.querySelector(".cast")!.getAttribute("data-chapters")!)).toContainEqual([3, "waiting"]);
});

it("saves and reloads the book's catalog mode from creation settings without starting a task", async () => {
  await click("创作设置");
  const settings = host.querySelector<HTMLElement>('form[aria-label="创作设置"]')!;
  expect(settings.textContent).toContain("目录生成");
  const full = [...settings.querySelectorAll<HTMLInputElement>("input")].find(input => input.value === "full")!;
  await act(async () => full.click());
  expect(directorySettings.save).not.toHaveBeenCalled();
  await click("保存", settings.closest(".book-creation-settings")!);
  expect(directorySettings.save).toHaveBeenCalledExactlyOnceWith("book", "full");
  expect(state.command).not.toHaveBeenCalled();
  expect(host.querySelector('form[aria-label="创作设置"]')).toBeNull();
  await click("创作设置");
  expect(host.querySelector<HTMLInputElement>('input[value="full"]')?.checked).toBe(true);
});

it("persists the book's thinking and progression choices from the same settings without advancing the workflow", async () => {
  await click("创作设置");
  const settings = host.querySelector<HTMLFormElement>('form[aria-label="创作设置"]')!;
  const thinking = settings.querySelector<HTMLInputElement>('input[name$="-thinking"][value="true"]')!;
  const automatic = [...settings.querySelectorAll<HTMLInputElement>("input")].find(input => input.closest("label")?.textContent === "自动推进")!;
  expect(thinking.checked).toBe(false);
  expect(automatic.checked).toBe(false);
  await act(async () => thinking.click());
  await act(async () => automatic.click());
  expect(creationSettings.saveThinking).toHaveBeenCalledExactlyOnceWith("book", true);
  expect(creationSettings.saveAutoRun).toHaveBeenCalledExactlyOnceWith("book", true);
  expect(state.command).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => render());
  await click("创作设置");
  expect(host.querySelector<HTMLInputElement>('input[name$="-thinking"][value="true"]')?.checked).toBe(true);
  expect([...host.querySelectorAll<HTMLInputElement>('form[aria-label="创作设置"] input')].find(input => input.closest("label")?.textContent === "自动推进")?.checked).toBe(true);
});

it.each([
  ['503: {"message":"All available accounts exhausted","type":"server_error"}', true],
  ["本章附带 JSON 格式修正 3 次后仍失败", false],
])("refreshes the catalog only for model availability failures (%s)", async (error, shouldRefresh) => {
  await act(async () => root.unmount());
  state.phase = "failed";
  catalog.error = error;
  root = createRoot(host);
  await act(async () => render());
  const emit = (version: number, attempt: number) => act(async () => {
    for (const handle of state.events) handle({ type: "creation-loop:advanced", data: { bookId: "book", snapshot: {
      workflowId: "workflow", version, status: "failed", currentStepId: "chapter_write-1",
      steps: [{ id: "chapter_write-1", type: "chapter_write", status: "failed", attempt, error, output: null }],
    } } });
  });
  await emit(2, 1);
  expect(catalog.reload).toHaveBeenCalledTimes(shouldRefresh ? 1 : 0);
  if (shouldRefresh) expect(catalog.reload).toHaveBeenLastCalledWith(true);
  await emit(3, 2);
  expect(catalog.reload).toHaveBeenCalledTimes(shouldRefresh ? 2 : 0);
  expect(state.command).not.toHaveBeenCalled();
});

it("applies a step-start notification without replacing the chapter directory or fetching it again", async () => {
  const previewReads = state.previewReads.mock.calls.length;
  await act(async () => {
    for (const handle of state.events) handle({ type: "creation-loop:advanced", data: { bookId: "book", transition: "started", progress: {
      workflowId: "workflow", version: 2, status: "running", currentStepId: "chapter_write-1",
      steps: [{ id: "chapter_write-1", type: "chapter_write", status: "running", attempt: 2, output: null }],
    } } });
  });
  expect(JSON.parse(host.querySelector(".cast")!.getAttribute("data-chapters")!)).toEqual([[1, "active"], [2, "done"]]);
  expect(state.previewReads).toHaveBeenCalledTimes(previewReads);
  await click("选第2章");
  expect(host.querySelector(".wb-stage-title")?.textContent).toContain("第 2 章");
});

it("shows the saved outline and remaining profile work after pause and page reload", async () => {
  await act(async () => root.unmount());
  state.phase = "paused"; state.step = "outline"; state.outline = "已经保存的大纲正文";
  root = createRoot(host); await act(async () => render());
  expect(host.querySelector(".wb-stage")?.textContent).toContain(state.outline);
  expect(host.querySelector(".wb-stage")?.textContent).toContain("档案同步 1/4");
  expect(host.querySelector(".wb-stage details.so-block")?.hasAttribute("open")).toBe(true);
  expect(host.querySelector(".wb-stage .so")).not.toBeNull();
});

it.each(["null", "empty"] as const)("does not call a paused legacy outline draft an empty completed output (%s)", async outputShape => {
  await act(async () => root.unmount());
  state.phase = "paused"; state.step = "outline"; state.hasOutput = outputShape === "empty";
  state.emptyOutput = outputShape === "empty";
  state.outline = "已保存但仍待同步档案的大纲";
  state.preview = "";
  root = createRoot(host); await act(async () => render());
  const stage = host.querySelector(".wb-stage")!;
  expect(stage.querySelector("details.so-block")?.textContent).toContain(state.outline);
  expect(stage.querySelector("details.so-block")?.textContent).toContain("已暂停");
  expect(stage.querySelector(".wb-badge")?.textContent).toBe("已暂停");
  expect(stage.textContent).not.toContain("本步尚无产出");
});

it("keeps the empty-output hint when no saved outline draft exists", async () => {
  await act(async () => root.unmount());
  state.phase = "paused"; state.step = "outline"; state.hasOutput = false; state.outline = "";
  root = createRoot(host); await act(async () => render());
  expect(host.querySelector(".wb-stage .so-empty")?.textContent).toBe("本步尚无产出");
});

it("counts only the current step output when outline advances to chapter planning", async () => {
  await act(async () => root.unmount());
  state.phase = "running"; state.step = "outline"; state.hasOutput = false; state.preview = "档".repeat(1210);
  root = createRoot(host); await act(async () => render());
  const activity = () => host.querySelector("[data-workflow-activity]")?.textContent;
  expect(activity()).toContain("已输出 1210 字");

  await act(async () => {
    state.step = "chapter_plan";
    for (const handle of state.events) handle({ type: "creation-loop:advanced", data: { bookId: "book", snapshot: {
      workflowId: "workflow", version: 2, status: "running", currentStepId: "chapter_plan-1", steps: [
        { id: "outline", type: "outline", status: "confirmed", attempt: 1, output: { volumeMap: "已确认大纲", pendingHooks: "悬念" } },
        { id: "chapter_plan-1", type: "chapter_plan", status: "running", attempt: 1, output: null },
      ],
    } } });
  });
  expect(activity()).toContain("正在执行");
  expect(activity()).not.toContain("已输出");

  const currentText = "本轮正在生成目录";
  await act(async () => {
    for (const handle of state.events) handle({ type: "creation-loop:text", data: {
      bookId: "book", stepId: "chapter_plan-1", requestId: "chapter-plan-request", stage: "directory", phase: "delta", text: currentText,
    } });
  });
  expect(activity()).toContain(`已输出 ${currentText.length} 字`);
});

it.each(["worldview", "title_synopsis", "outline", "chapter_plan", "chapter_write"])("restores the saved incomplete %s draft after pausing and reloading", async step => {
  await act(async () => root.unmount());
  state.phase = "paused"; state.step = step; state.hasOutput = false; state.preview = `${step}已经生成的一半内容`;
  root = createRoot(host); await act(async () => render());
  expect(state.previewReads).toHaveBeenCalledWith("book", step === "chapter_write" ? "chapter_write-1" : step);
  const preview = host.querySelector(".wb-stage [data-generation-preview]");
  expect(preview?.textContent).toContain(state.preview);
  expect(preview?.textContent).toContain("已保存草稿");
  expect(preview?.textContent).toContain("步骤尚未完成");
  if (step !== "chapter_write") expect(host.querySelector(".wb-stage .wb-badge")?.textContent).toBe("已暂停");
});

it("keeps the completed chapter visible when an incomplete preview also exists", async () => {
  await act(async () => root.unmount());
  state.phase = "confirmed"; state.preview = "未确认的另一份生成草稿";
  root = createRoot(host); await act(async () => render());
  await click("选第1章");
  expect(host.querySelector(".wb-stage .so-block-body")?.textContent).toBe(content);
  expect(host.querySelector(".wb-stage [data-generation-preview]")).toBeNull();
});

it("prioritizes the complete chapter and consolidates tools and records without losing the draft", async () => {
  expect(host.querySelector("#wb-sim-feed")).toBeNull();
  const stage = host.querySelector(".wb-stage")!;
  const body = stage.querySelector(".so-block-body")!;
  expect(body.textContent).toBe(content);
  expect(body.classList.contains("is-clamped")).toBe(false);
  expect(stage.querySelector(".so-chapter-head")).toBeNull();
  expect(stage.querySelector(".chapter-activity")).toBeNull();
  expect(stage.querySelector(".wb-proc")).toBeNull();
  expect(stage.querySelector(".is-other")).toBeNull();
  expect(stage.querySelector(".wb-badge")).toBeNull();
  expect(stage.querySelector(".wb-stage-head .so-chapter-actions")?.textContent).toContain("编辑正文");
  const draft = host.querySelector<HTMLTextAreaElement>('[aria-label="助手草稿"]')!;
  const entry = stage.querySelector<HTMLButtonElement>(".wb-task-entry")!;
  await act(async () => entry.click());
  const records = document.querySelector(".wb-chapter-details")!;
  expect(records.textContent).toContain("第 1 章 · 执行与产出");
  expect(records.querySelector(".wb-proc")?.textContent).toContain(`生成时 ${content.length.toLocaleString()} 字`);
  expect(records.querySelector(".is-other")?.textContent).toContain("其他产出");
  expect(records.querySelector(".wb-execution-log")?.hasAttribute("open")).toBe(false);
  await click("关闭任务面板");
  expect(stage.querySelector(".so-block-body")).toBe(body);
  expect(host.querySelector('[aria-label="助手草稿"]')).toBe(draft);
  expect(draft.value).toBe("保留我的讨论草稿");
  await click("选第2章");
  expect(document.querySelector(".wb-chapter-details")?.textContent).toContain("第 2 章 · 执行与产出");
  expect(document.querySelector(".wb-chapter-details .wb-proc")?.textContent).toContain("生成时 5 字");
});

it("one chapter click opens the task report and sends one request; close/reopen retains the report and assistant draft", async () => {
  await click("检测本章", host.querySelector(".wb-stage")!);
  expect(state.verdict).toHaveBeenCalledTimes(1);
  expect(state.verdict).toHaveBeenCalledWith(content, { source: "chapter", sourceLabel: "第 1 章 · 章名1" });
  expect(document.querySelector("#wb-report-panel")?.hasAttribute("hidden")).toBe(false);
  expect(host.querySelector(".so-deai")).toBeNull();
  expect(host.querySelector(".so-block-body mark")).not.toBeNull();
  expect(document.querySelector(".deai-chapter-details")?.hasAttribute("open")).toBe(false);
  expect(document.querySelector("#wb-report-panel")?.textContent).toContain("部分完成");
  expect(document.querySelector("#wb-report-panel")?.textContent).toContain("部分信号未取得结果");
  const draft = host.querySelector<HTMLTextAreaElement>('[aria-label="助手草稿"]')!;
  draft.value = "继续保留草稿";
  await click("关闭任务面板");
  await click("查看报告", host.querySelector(".wb-stage")!);
  expect(document.querySelector("#wb-task-panel")?.hasAttribute("hidden")).toBe(false);
  expect(state.verdict).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[aria-label="助手草稿"]')).toBe(draft);
  expect(draft.value).toBe("继续保留草稿");
});

it("locating advice restores hidden annotations, expands the text and returns the mobile pane to reading", async () => {
  await click("检测本章", host.querySelector(".wb-stage")!);
  const checkbox = host.querySelector<HTMLInputElement>(".so-annotations input")!;
  await act(async () => checkbox.click());
  await click("收起", host.querySelector(".so-chapter-actions")!);
  await click("定位正文", document.querySelector("#wb-report-panel")!);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  expect(checkbox.checked).toBe(true);
  expect(host.querySelector(".so-block-body")?.classList.contains("is-clamped")).toBe(false);
  expect(host.querySelector(".wb-body")?.classList.contains("is-mobile-reading")).toBe(true);
  expect(scroll).toHaveBeenCalled();
  const mark = host.querySelector<HTMLElement>("mark")!;
  await act(async () => mark.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(host.querySelector(".deai-ann-pop")?.textContent).toContain("留下具体动作");
});

it("double clicks do not duplicate an in-flight request and completion does not reopen a closed task panel", async () => {
  let finish!: (value: typeof result) => void;
  state.verdict.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const button = Array.from(host.querySelectorAll<HTMLButtonElement>(".wb-stage button")).find(item => item.textContent?.trim() === "检测本章")!;
  await act(async () => { button.click(); button.click(); });
  expect(state.verdict).toHaveBeenCalledTimes(1);
  expect(document.querySelector("#wb-report-panel")?.textContent).toContain("正在检测第 1 章");
  await click("关闭任务面板");
  await act(async () => finish(result));
  expect(document.querySelector("#wb-task-panel")?.hasAttribute("hidden")).toBe(true);
  expect(document.querySelector(".wb-task-report-entry")?.textContent).toContain("已就绪");
  expect(host.querySelector('[aria-label="助手草稿"]')).not.toBeNull();
});

it("an old response stays with its chapter and editing invalidates its annotations without automatically detecting again", async () => {
  let finish!: (value: typeof result) => void;
  state.verdict.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await click("检测本章", host.querySelector(".wb-stage")!);
  await click("选第2章");
  await act(async () => finish(result));
  expect(document.querySelector("#wb-report-panel")?.textContent).not.toContain("疑似 AI");
  expect(host.querySelector(".wb-stage mark")).toBeNull();
  await click("选第1章");
  await click("查看报告", host.querySelector(".wb-stage")!);
  expect(state.verdict).toHaveBeenCalledTimes(1);
  await click("编辑正文", host.querySelector(".wb-stage")!);
  const textarea = host.querySelector<HTMLTextAreaElement>(".wb-edit-panel textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "修改后的新正文");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click("保存并覆盖本章");
  expect(document.querySelector("#wb-report-panel")?.textContent).toContain("正文已更新");
  expect(host.querySelector(".wb-stage mark")).toBeNull();
  expect(document.querySelector("#wb-report-panel .deai-locate")).toBeNull();
  expect(state.verdict).toHaveBeenCalledTimes(1);
});

it("a failed detection retries from the visible report, and a changed account cannot receive the old request result", async () => {
  state.verdict.mockRejectedValueOnce(new Error("检测服务暂不可用"));
  await click("检测本章", host.querySelector(".wb-stage")!);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("检测服务暂不可用");
  await click("重试", document.querySelector("#wb-report-panel")!);
  expect(state.verdict).toHaveBeenCalledTimes(2);
  let finish!: (value: typeof result) => void;
  state.verdict.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await click("重新检测", document.querySelector("#wb-report-panel")!);
  state.token = "other-account";
  await act(async () => { render(); finish(result); });
  expect(document.querySelector("#wb-report-panel")?.textContent).not.toContain("疑似 AI");
  expect(host.querySelector(".wb-stage mark")).toBeNull();
});

it("detects the displayed unfinished draft rather than an older saved chapter", async () => {
  await act(async () => root.unmount());
  state.phase = "failed"; state.preview = "本次未完成的新草稿";
  root = createRoot(host); await act(async () => render());
  expect(host.querySelector(".wb-stage .so-block-body")?.textContent).toBe(state.preview);
  expect(host.querySelector(".so-chapter-actions")?.textContent).not.toContain("编辑正文");
  await click("检测本章", host.querySelector(".wb-stage")!);
  expect(state.verdict).toHaveBeenCalledWith(state.preview, { source: "chapter", sourceLabel: "第 1 章 · 章名1" });
});


it("pending confirmation stays visible when folded; an old chapter cannot approve the current step", async () => {
  expect(host.querySelector(".agent-interaction-actions")?.textContent).toContain("待你审阅 · 第 1 章");
  expect(host.textContent).not.toContain("查看正文");
  expect(host.querySelector(".wb-stage-actions")?.textContent).not.toContain("回到待审正文");
  expect(host.querySelector(".cop-quick")).toBeNull();
  const entry = host.querySelector<HTMLButtonElement>(".wb-stage .wb-task-entry")!;
  expect(entry.textContent).toContain("待确认 1 项");
  await act(async () => entry.click());
  const pending = document.querySelector<HTMLDetailsElement>(".wb-pending-list")!;
  expect(document.querySelectorAll(".wb-task-summary-content button:not(.chapter-activity-head):not(.so-toggle)")).toHaveLength(0);
  expect(pending.open).toBe(true);
  await act(async () => { pending.open = false; pending.dispatchEvent(new Event("toggle")); });
  expect(entry.textContent).toContain("待确认 1 项");
  await click("关闭任务面板");
  await click("选第2章");
  expect(Array.from(host.querySelectorAll<HTMLButtonElement>(".agent-interaction-actions button")).find(button => button.textContent?.includes("通过"))?.disabled).toBe(true);
  expect(entry.textContent).toContain("待确认 1 项");
  await act(async () => entry.click());
  expect(Array.from(document.querySelectorAll(".wb-pending-list button")).some(button => button.textContent?.includes("通过"))).toBe(false);
  const confirm = Array.from(host.querySelectorAll<HTMLButtonElement>(".agent-interaction-actions button")).find(button => button.textContent?.includes("通过"))!;
  expect(confirm.disabled).toBe(true);
  await act(async () => confirm.click());
  expect(state.command).not.toHaveBeenCalled();
  expect(host.querySelector(".agent-interaction-actions")?.textContent).not.toContain("回到待审正文");
  await click("回到待审正文", host.querySelector(".wb-stage-actions")!);
  expect(document.querySelector("#wb-task-panel")?.hasAttribute("hidden")).toBe(true);
  expect(host.querySelector(".wb-stage-title")?.textContent).toContain("第 1 章");
  expect(host.querySelector(".wb-stage-actions")?.textContent).not.toContain("回到待审正文");
});

it("Escape closes the task panel and restores focus to its entry", async () => {
  const entry = host.querySelector<HTMLButtonElement>(".wb-stage .wb-task-entry")!;
  await act(async () => entry.click());
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector("#wb-task-panel")?.hasAttribute("hidden")).toBe(true);
  expect(document.activeElement).toBe(entry);
});


it("a failed confirmation stays pending; success updates the server count and double clicks submit once", async () => {
  const entry = host.querySelector<HTMLButtonElement>(".wb-stage .wb-task-entry")!;
  expect(document.querySelector("#wb-task-panel")?.hasAttribute("hidden")).toBe(true);
  let fail!: (error: Error) => void;
  state.command.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
  const confirmation = () => Array.from(host.querySelectorAll<HTMLButtonElement>(".agent-interaction-actions button")).find(button => button.textContent?.includes("通过"))!;
  await act(async () => { confirmation().click(); confirmation().click(); });
  expect(state.command).toHaveBeenCalledTimes(1);
  expect(state.command.mock.calls[0]![0]).toMatchObject({ binding:{kind:"book",id:"book"},kind:"confirm",target:{workflowId:"workflow",version:1,stepId:"chapter_write-1"} });
  await act(async () => fail(new Error("确认暂时失败，请重试")));
  expect(entry.textContent).toContain("待确认 1 项");
  expect(host.querySelector(".agent-interaction-actions")).not.toBeNull();
  expect(host.querySelector(".cop-quick")).toBeNull();
  expect(host.querySelector(".cop [role=alert]")?.textContent).toContain("确认暂时失败");
  state.command.mockImplementationOnce(async () => { state.phase = "succeeded"; return {}; });
  await act(async () => confirmation().click());
  expect(state.command).toHaveBeenCalledTimes(2);
  expect(entry.textContent).not.toContain("待确认");
  expect(document.querySelector(".wb-pending-list")?.textContent).toContain("暂无待你处理");
  expect(host.querySelector(".agent-interaction-actions")).toBeNull();
  expect(host.querySelector(".cop-quick")?.textContent).toContain("对白多一点");
});

it("opens room and branch operations separately from the read-only summary without losing the draft", async () => {
  const draft = host.querySelector<HTMLTextAreaElement>('[aria-label="助手草稿"]')!;
  await click("编剧室 · 多人评审", host.querySelector(".cop-in")!);
  expect(document.querySelector('#wb-task-panel')?.getAttribute('aria-label')).toBe('编剧室');
  expect(document.querySelector('.wb-task-summary-content')?.hasAttribute('hidden')).toBe(true);
  await click("关闭任务面板");
  await click("拉一条支线", host.querySelector(".cop-in")!);
  expect(document.querySelector('#wb-task-panel')?.getAttribute('aria-label')).toBe('支线');
  expect(host.querySelector('[aria-label="助手草稿"]')).toBe(draft);
  expect(draft.value).toBe('保留我的讨论草稿');
});

it.each([["running", "暂停"], ["paused", "继续生成"], ["failed", "重试"]])("shows %s controls above the composer while the summary has no business operation buttons", async (phase, label) => {
  await act(async () => root.unmount()); state.phase = phase; state.simulation = true; root = createRoot(host);
  await act(async () => render());
  expect(host.querySelector('.agent-interaction-actions')?.textContent).toContain(label);
  expect(host.querySelector('.cop-quick')).toBeNull();
  expect([...host.querySelectorAll<HTMLButtonElement>('#wb-sim-feed button')].find(button=>button.textContent?.includes('创作设置'))).toBeTruthy();
  const entry = host.querySelector<HTMLButtonElement>('.wb-stage .wb-task-entry')!;
  await act(async () => entry.click());
  expect(document.querySelectorAll('.wb-task-summary-content button:not(.chapter-activity-head):not(.so-toggle)')).toHaveLength(0);
});

it("keeps task pause on its existing path without changing simulation settings", async () => {
  await act(async () => root.unmount()); state.phase = "running"; state.simulation = true; root = createRoot(host);
  await act(async () => render());
  await click("暂停", host.querySelector(".agent-interaction-actions")!);
  expect(state.command).toHaveBeenCalledWith(expect.objectContaining({binding:{kind:"book",id:"book"},kind:"pause",target:{workflowId:"workflow",version:1,stepId:"chapter_write-1"}}));expect(state.pause).not.toHaveBeenCalled();
  expect(state.simSave).not.toHaveBeenCalled();
});

it.each(["worldview", "outline", "chapter_plan", "chapter_write"])("shows shared simulation controls above %s output without stopping the task or losing chat drafts", async step => {
  await act(async () => root.unmount());
  state.step = step; state.simulation = true; state.phase = "running"; state.preview = step === "chapter_write" ? "正在写正文" : "";
  root = createRoot(host); await act(async () => render());
  const panel = host.querySelector<HTMLElement>(".wb-stage #wb-sim-feed")!;
  expect(panel).toBeTruthy();
  const content = host.querySelector(".wb-stage .so-block, .wb-stage .wb-running");
  if (content) expect(panel.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(host.querySelector('.agent-interaction-actions')?.textContent).toContain("暂停");
  const draft = host.querySelector<HTMLTextAreaElement>('[aria-label="助手草稿"]')!;
  await click("暂停仿真 · 快速直出", panel);
  expect(state.simSave).toHaveBeenLastCalledWith("book", { enabled: false });
  expect(state.pause).not.toHaveBeenCalled();
  expect(panel.textContent).toContain("创作继续");
  expect(host.querySelector('[aria-label="助手草稿"]')).toBe(draft);
  expect(draft.value).toBe("保留我的讨论草稿");
  const settingsButtons = [...host.querySelectorAll("button")].filter(button => button.textContent?.trim() === "创作设置");
  expect(settingsButtons).toHaveLength(1);
  await click("创作设置", panel);
  expect(panel.querySelector('.book-creation-settings input[name$="-thinking"]')).toBeTruthy();
  expect(panel.querySelector('.book-creation-settings [aria-label="仿真配置"] [aria-label="配置仿真步骤"]')).toBeTruthy();
});

it.each(["intent", "title_synopsis"])("does not add simulation to %s", async step => {
  await act(async () => root.unmount()); state.step = step; state.simulation = true; root = createRoot(host);
  await act(async () => render());
  expect(host.querySelector("#wb-sim-feed")).toBeNull();
});


it("shows saved chapter-change and relation warnings in the existing task audit rows", async () => {
  await act(async () => root.unmount());
  state.auditOutput = {
    chapterChangesWarnings: ["伏笔候选缺少依据，原文已保留。", "人物状态字段缺失，旧记录保持原样。"],
    graphSync: { ok: false, error: "2条关系端点缺失，未自动认领身份" },
  };
  root = createRoot(host); await act(async () => render());
  await act(async () => host.querySelector<HTMLButtonElement>(".wb-task-entry")!.click());
  const rows = Array.from(document.querySelectorAll(".wb-chapter-details .wb-proc-list li"));
  const changes = rows.find(row => row.querySelector(".wb-proc-name")?.textContent?.startsWith("章变化"));
  const graph = rows.find(row => row.querySelector(".wb-proc-name")?.textContent?.startsWith("关系同步"));
  expect(changes?.classList.contains("is-warn")).toBe(true);
  expect(changes?.textContent).toContain("伏笔候选缺少依据，原文已保留。");
  expect(changes?.textContent).toContain("人物状态字段缺失，旧记录保持原样。");
  expect(graph?.classList.contains("is-warn")).toBe(true);
  expect(graph?.textContent).toContain("2条关系端点缺失，未自动认领身份");
  expect(host.querySelector(".so-block-body")?.textContent).toBe(content);
});

it.each([undefined, { ok: true }])("does not invent a relationship warning or success for an absent receipt: %j", async graphSync => {
  await act(async () => root.unmount());
  state.auditOutput = { graphSync, chapterChangesWarnings: [] };
  root = createRoot(host); await act(async () => render());
  await act(async () => host.querySelector<HTMLButtonElement>(".wb-task-entry")!.click());
  const rows = Array.from(document.querySelectorAll(".wb-chapter-details .wb-proc-list li"));
  const graph = rows.find(row => row.querySelector(".wb-proc-name")?.textContent?.startsWith("关系同步"));
  expect(graph?.classList.contains("is-warn")).toBe(false);
  expect(graph?.textContent).toContain(graphSync ? "关系同步已完成" : "未记录关系同步结果");
});

it("clears the old error card and shows new streaming output once a failed step retries", async () => {
  await act(async () => root.unmount());
  state.phase = "failed";
  state.hasOutput = false;
  state.preview = "上一轮中断的残缺正文";
  root = createRoot(host); await act(async () => render());
  expect(host.querySelector(".st-result.is-fail")).not.toBeNull();
  state.command.mockImplementationOnce(async () => {
    state.phase = "running";
    state.preview = "";
    return {};
  });
  expect(host.querySelector(".wb-failed-actions")?.textContent).not.toContain("换模型重试");
  await click("重新生成", host.querySelector(".wb-failed-actions")!);
  expect(state.command).toHaveBeenCalledWith(expect.objectContaining({ kind: "retry", model: { service: "gaotk", model: "deepseek-flash" } }));
  expect(host.querySelector(".st-result.is-fail")).toBeNull();
  await act(async () => {
    for (const listener of state.events) {
      listener({ type: "creation-loop:text", data: { bookId: "book", stepId: "chapter_write-1", requestId: "retry-2", stage: "chapter_write", phase: "delta", text: "新一轮生成的正文内容", revision: 2, updatedAt: Date.now() + 1000 } });
    }
  });
  expect(host.querySelector(".st-result.is-fail")).toBeNull();
  expect(host.querySelector("[data-generation-preview]")?.textContent).toContain("新一轮生成的正文内容");
  expect(host.querySelector("[data-generation-preview]")?.textContent).not.toContain("上一轮中断的残缺正文");
});

it("carries the currently selected model when regenerating a historical confirmed chapter", async () => {
  state.regenerate.mockClear();
  await click("选第2章");
  await click("原样重跑本步");
  expect(state.regenerate).toHaveBeenCalledWith(expect.objectContaining({
    bookId: "book",
    loopId: "loop",
    stepId: "chapter_write-2",
    service: "gaotk",
    model: "deepseek-flash",
  }));
});

it("shows prose during generation and recovers a missing section with one step read", async () => {
  await act(async () => root.unmount());
  state.phase = "running"; state.hasOutput = false;
  root = createRoot(host); await act(async () => render());
  const tag = {bookId:"book", stepId:"chapter_write-1", stage:"chapter_write", requestId:"preview", callId:"writer"};
  const send = (data: Record<string, unknown>) => act(async () => {
    for (const handle of state.events) handle({type:"creation-loop:text", data:{...tag, ...data}});
  });
  const body = () => host.querySelector("[data-generation-preview] .so-block-body")?.textContent;
  const reads = state.previewReads.mock.calls.length;
  await send({phase:"delta", text:"风起。", textOffset:0, revision:3, structured:true});
  expect(body()).toBe("风起。");
  expect(state.previewReads).toHaveBeenCalledTimes(reads);
  state.preview = "风起。钟响。灯灭。";
  await send({phase:"delta", text:"灯灭。", textOffset:6, revision:9});
  expect(state.previewReads).toHaveBeenCalledTimes(reads + 1);
  expect(state.previewReads).toHaveBeenLastCalledWith("book","chapter_write-1","textOnly");
  expect(body()).toBe(state.preview);
});

it.each(["worldview", "title_synopsis", "outline", "chapter_plan", "chapter_write"])("streams %s thinking into the centre panel until renderable output arrives", async step => {
  await act(async () => root.unmount());
  state.phase = "running"; state.hasOutput = false; state.step = step;
  root = createRoot(host); await act(async () => render());
  // The resumption snapshot can still describe attempt 1 when attempt 2 starts streaming.
  const tag = {bookId:"book", workflowId:"workflow", attempt:2, stepId:step === "chapter_write" ? "chapter_write-1" : step, requestId:"writer-attempt", startedAt:2};
  const send = (type: string, data: Record<string, unknown>) => act(async () => {
    for (const handle of state.events) handle({type, data:{...tag, ...data}});
  });
  const thought = () => host.querySelector(".wb-stage [data-chapter-thinking] .so-block-body")?.textContent;
  await send("chapter:thinking",{offset:2,text:"钟声"});
  expect(thought()).toBe("钟声");
  await send("chapter:thinking",{offset:0,text:"先写钟"});
  await send("chapter:thinking",{offset:2,text:"钟声"});
  expect(thought()).toBe("先写钟声");
  await send("chapter:thinking",{attempt:1,startedAt:1,text:"旧思考",offset:0});
  await send("chapter:thinking",{bookId:"other",text:"别人的内容",offset:0});
  expect(thought()).toBe("先写钟声");
  if (step === "chapter_write") {
    await send("creation-loop:text",{stage:step,phase:"delta",callId:"out",revision:2,textOffset:0,text:"远处响起一声钟。"});
  } else {
    await send("creation-loop:text",{stage:step,phase:"delta",callId:"out",revision:2,textOffset:0,structured:true,text:'{"goal":'});
    expect(thought()).toBe("先写钟声");
    await send("creation-loop:text",{stage:step,phase:"delta",callId:"out",revision:3,textOffset:8,structured:true,text:'"远处响起一声钟。"}'});
  }
  expect(thought()).toBeUndefined();
  expect(host.querySelector(".wb-stage [data-generation-preview] .so-block-body")?.textContent).toBe("远处响起一声钟。");
});
