// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { fetchJson, fetchAgentCards, fetchAgentProfile, fetchAgentTeamSummaries, fetchCatalogBooks, useTianwangBook, type GraphAgent } from "../lib/api";
import { EMPTY_SUMMON, type Summoned } from "../types/composer";
import { invalidateApiCache } from "../lib/api-cache";
import { fetchTemplateResources, useTemplateResource, type TemplateResourceCard } from "../lib/template-resources";
vi.mock("../lib/api", () => ({ fetchJson: vi.fn(async () => ({ personas: [] })), fetchAgentCards: vi.fn(), fetchAgentProfile: vi.fn(), fetchAgentTeamSummaries: vi.fn(), fetchCatalogBooks: vi.fn(), useTianwangBook: vi.fn() }));
vi.mock("../lib/prompt-library", async importOriginal => ({ ...await importOriginal<object>(), usePromptLibrary: () => ({ loading: false, error: null, library: { steps: {}, templates: [] } }) }));
vi.mock("../lib/template-resources", async original => ({ ...await original<object>(), fetchTemplateResources: vi.fn(), useTemplateResource: vi.fn() }));
const team = { bookId: "guimi-owned", title: "诡秘之主", agentCount: 2813, sourceScope: { analyzedChapters: 1394, totalChapters: 1394 } };
const member = (uid = "a0", graphId = team.bookId) => ({ uid, name: "克莱恩", graphId, kind: "character", bookTitle: "诡秘之主", bio: "短简介", persona: "" } as GraphAgent);
beforeEach(() => { vi.resetAllMocks(); vi.useFakeTimers(); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.mocked(fetchTemplateResources).mockResolvedValue({ items: [] });
  vi.mocked(fetchJson).mockResolvedValue({ personas: [] });
  invalidateApiCache(); // 成员/目录首屏走缓存库（30s TTL），不清理会跨用例读到脏数据
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValue([team]); vi.mocked(fetchAgentCards).mockResolvedValue([]); });

/*
 * 级联悬浮菜单（2026-10-04 WorkBuddy 式）的 DOM 契约：
 *   一级卡 [data-testid="composer-add-menu"]   —— 分类行，悬浮停留 320ms 或点击展开二级；
 *   二级卡 [data-testid="composer-section-menu"] —— 该分区搜索 + 条目；专家团行点击进三级；
 *   三级卡 [data-testid="composer-members-menu"] —— 成员搜索/筛选/列表。
 * 三张卡都 portal 到 document.body（浮出侧栏压内容），面板内不再下钻（无返回箭头/侧栏导轨）。
 */
const card = (testId: string) => document.body.querySelector(`[data-testid="${testId}"]`);
const addCard = () => card("composer-add-menu");
const sectionCard = () => card("composer-section-menu");
const membersCard = () => card("composer-members-menu");
const rowsIn = (root: Element | null) => [...(root?.querySelectorAll("button") ?? [])];

async function view(initial: Summoned = EMPTY_SUMMON, onAutoRunChange?: (on: boolean) => void, extraSkills: import("../lib/api").SkillInfo[] = []) {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); let selection = initial;
  function View() { const [summoned, setSummoned] = useState(initial); selection = summoned;
    return <Composer value="故事" onChange={vi.fn()} onSend={vi.fn()} summoned={summoned} onSummonedChange={setSummoned}
      skills={[{ id: "novel-source-book", name: "母本" }, { id: "outline", name: "大纲规划" }, { id: "strategist-romance", name: "狗头军师", description: "设计感情线、暧昧对白和关系推进", triggers: ["恋爱", "告白"] }, ...extraSkills]} agents={[]} genres={[]} templates={[]} files={[]} onFilesChange={vi.fn()} presentation="home" remoteAgents onAutoRunChange={onAutoRunChange} />;
  }
  await act(async () => root.render(<View />));
  const hoverDwell = async (el: Element) => {
    await act(async () => el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    await act(async () => vi.advanceTimersByTime(330));
  };
  return { host, selection: () => selection,
    click: async (label: string) => act(async () => (document.body.querySelector(`[aria-label="${label}"]`) as HTMLButtonElement).click()),
    open: async (text: string) => {
      if (addCard()) await act(async () => (host.querySelector('[aria-label="添加"]') as HTMLButtonElement).click());
      await act(async () => (host.querySelector('[aria-label="添加"]') as HTMLButtonElement).click());
      const section = text === "书籍成员" ? "专家团" : text;
      if (text === "添加") return;
      if (text === "附件") { await act(async () => rowsIn(addCard()).find(b => b.textContent === "附件")!.click()); return; }
      await hoverDwell(rowsIn(addCard()).find(b => b.textContent === section)!);
      if (text === "书籍成员") await act(async () => (document.body.querySelector('[aria-label="诡秘之主 · 查看成员"]') as HTMLButtonElement).click());
    },
    button: async (text: string) => act(async () => rowsIn(document.body).find(b => b.textContent === text)!.click()),
    tick: async () => act(async () => vi.advanceTimersByTimeAsync(200)),
    searchIn: async (scope: Element | null, text: string) => act(async () => {
      const input = scope!.querySelector(".cfl-search input") as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text); input.dispatchEvent(new Event("input", { bubbles: true })); }),
    close: async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); },
  };
}

it("finds a book team by title locally and references its ID without reading profiles", async () => {
  const v = await view();
  try {
    await v.open("专家团"); await v.searchIn(sectionCard(), "诡秘");
    expect(sectionCard()!.textContent).toContain("诡秘之主"); expect(sectionCard()!.textContent).toContain("2813 条人物与设定资料");
    // 挂载预热拉过一次目录；进分区不再重复请求（数据已在 state，KV 同步回放）
    expect(fetchAgentTeamSummaries).toHaveBeenCalledTimes(1); expect(fetchAgentCards).not.toHaveBeenCalled();
    await v.click("召唤整团：诡秘之主");
    expect(v.selection().caps).toContainEqual({ ref: { kind: "book-team", id: team.bookId }, label: "专家团：诡秘之主" });
    expect(fetchAgentProfile).not.toHaveBeenCalled(); expect(sectionCard()).toBeNull();
  } finally { await v.close(); }
});
it("reads member cards only on drill-down, retries a failed page, and reads just the picked profile", async () => {
  vi.mocked(fetchAgentCards).mockResolvedValueOnce(Array.from({ length: 100 }, (_, i) => ({ ...member(`a${i}`), name: `角色${i}` })))
    .mockRejectedValueOnce(new Error("列表暂不可用")).mockResolvedValueOnce([]);
  vi.mocked(fetchAgentProfile).mockRejectedValueOnce(new Error("档案暂不可用")).mockResolvedValueOnce({ ...member(), goal: "完整目标" });
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    expect(fetchAgentCards).toHaveBeenCalledWith(team.bookId, 0, "", undefined, undefined);
    await v.button("加载更多"); expect(membersCard()!.querySelectorAll('[role="option"]')).toHaveLength(100);
    await v.button("重试"); expect(fetchAgentCards).toHaveBeenLastCalledWith(team.bookId, 100, "", undefined, undefined);
    await act(async () => (membersCard()!.querySelector('[role="option"]') as HTMLButtonElement).click());
    expect(v.selection().agents).toHaveLength(0); expect(v.host.textContent).toContain("档案暂不可用");
    await act(async () => (membersCard()!.querySelector('[role="option"]') as HTMLButtonElement).click());
    expect(fetchAgentProfile).toHaveBeenLastCalledWith("a0"); expect(v.selection().agents[0]).toMatchObject({ goal: "完整目标" });
  } finally { await v.close(); }
});
it("keeps the team directory beside members and switches books without summoning or collapsing it", async () => {
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValue([team, { ...team, bookId: "other", title: "另一本书" }]);
  const other = { ...team, bookId: "other", title: "另一本书" };
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValue([team, other]);
  vi.mocked(fetchAgentCards).mockImplementation(async graphId => [{ ...member(graphId, graphId), name: graphId === team.bookId ? "克莱恩" : "另一角色" }]);
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    // 二级目录始终在旁，不因下钻消失；成员在独立的三级卡里
    expect(sectionCard()!.textContent).toContain(team.title); expect(sectionCard()!.textContent).toContain(other.title);
    expect(membersCard()!.textContent).toContain("克莱恩");
    await v.click("另一本书 · 查看成员"); await v.tick();
    expect(fetchAgentCards).toHaveBeenLastCalledWith("other", 0, "", undefined, undefined);
    expect(membersCard()!.textContent).toContain("另一角色");
    expect(fetchAgentProfile).not.toHaveBeenCalled(); expect(v.selection()).toEqual(EMPTY_SUMMON);
    await v.click("召唤整团：另一本书");
    expect(v.selection().caps[0]?.ref).toEqual({ kind: "book-team", id: "other" });
  } finally { await v.close(); }
});
it("cascade cards escape the composer as body-level overlays and never drill in place", async () => {
  const v = await view();
  try {
    await v.open("书籍成员");
    // portal 到 body：脱离侧边栏/输入框容器
    expect(addCard()!.parentElement).toBe(document.body);
    expect(sectionCard()!.parentElement).toBe(document.body);
    expect(membersCard()!.parentElement).toBe(document.body);
    // 不许下钻：没有返回箭头，没有侧栏导轨
    expect(document.body.querySelector('[aria-label="返回上一级"]')).toBeNull();
    expect(document.body.querySelector('nav[aria-label="添加分类"]')).toBeNull();
  } finally { await v.close(); }
});
it("opens category data on mouse hover, keeps categories available, and never selects or uploads on hover", async () => {
  const v = await view();
  const hover = async (el: Element) => act(async () => el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
  try {
    const fileClick = vi.spyOn(v.host.querySelector('input[type="file"]') as HTMLInputElement, "click");
    await v.open("添加");
    // 一级常驻：7 行（附件 + 6 分区；该用例未传推进方式开关），此时无二级卡；成员数据零请求
    // 附件 + 蒸馏（输入框即入口的模式开关）+ 六个能力面板 = 8 行。
    expect(rowsIn(addCard()).filter(b => b.className.includes("cfl-row"))).toHaveLength(8);
    expect(sectionCard()).toBeNull();
    expect(fetchAgentCards).not.toHaveBeenCalled();
    // 停留展开二级；一级不消失（WorkBuddy 式并排）
    await hover(rowsIn(addCard()).find(b => b.textContent === "专家团")!);
    await act(async () => vi.advanceTimersByTime(330));
    expect(sectionCard()).not.toBeNull(); expect(sectionCard()!.textContent).toContain("诡秘之主");
    expect(addCard()).not.toBeNull();
    // 快速扫过其它行（每行 <320ms）不切换
    for (const label of ["智能体", "天王流派", "技能", "模板", "风格"]) {
      await hover(rowsIn(addCard()).find(b => b.textContent === label)!);
      await act(async () => vi.advanceTimersByTime(100));
    }
    expect(sectionCard()!.textContent).toContain("诡秘之主");
    // 悬停永不选中
    expect(v.selection()).toEqual(EMPTY_SUMMON);
    // 点附件 = 打开文件选择，整组菜单收起
    await hover(rowsIn(addCard()).find(b => b.textContent === "附件")!);
    await act(async () => vi.advanceTimersByTime(330));
    await act(async () => rowsIn(addCard()).find(b => b.textContent === "附件")!.click());
    expect(fileClick).toHaveBeenCalledOnce();
    expect(addCard()).toBeNull();
  } finally { await v.close(); }
});
it("clicking a category switches the section card immediately and abandons the obsolete member load", async () => {
  let finish!: (cards: ReadonlyArray<GraphAgent>) => void;
  vi.mocked(fetchAgentCards).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    await v.button("智能体");
    await act(async () => finish([{ ...member(), name: "旧角色" }]));
    expect(sectionCard()!.textContent).toContain("狗头军师"); expect(sectionCard()!.textContent).not.toContain("旧角色");
    expect(sectionCard()!.textContent).not.toContain("正在读取"); expect(fetchAgentCards).toHaveBeenCalledOnce();
  } finally { await v.close(); }
});
it("shows members grouped by agent kind with no header chrome and no filters", async () => {
  vi.mocked(fetchAgentCards).mockResolvedValue([
    { ...member("a1"), kind: "character", name: "姜烬" },
    { ...member("a2"), kind: "character", name: "诡律师" },
    { ...member("a3"), kind: "concept", name: "收口器" },
    { ...member("a4"), kind: "organization", name: "清洁工" },
  ]);
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    // 顶部零 chrome：没有团名、没有关闭钮、没有筛选页签
    expect(membersCard()!.querySelector(".cfl-head")).toBeNull();
    expect(membersCard()!.querySelectorAll('[role="tab"]')).toHaveLength(0);
    // 按类型分组小标题，全部资料直接展示
    const groups = [...membersCard()!.querySelectorAll(".cfl-group")].map(g => g.textContent);
    expect(groups).toEqual(["人物", "概念", "组织"]);
    expect(membersCard()!.querySelectorAll('[role="option"]')).toHaveLength(4);
    expect(membersCard()!.textContent).toContain("姜烬");
    expect(fetchAgentProfile).not.toHaveBeenCalled();
  } finally { await v.close(); }
});
it("reopens a visited team instantly with its cached page and keeps search abortable", async () => {
  const other = { ...team, bookId: "other", title: "另一本书" };
  vi.mocked(fetchAgentTeamSummaries).mockResolvedValue([team, other]);
  vi.mocked(fetchAgentCards).mockImplementation(async graphId => [{ ...member(graphId, graphId), name: graphId === team.bookId ? "克莱恩" : "另一角色" }]);
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    await v.click("另一本书 · 查看成员"); await v.tick();
    expect(membersCard()!.textContent).toContain("另一角色");
    await v.click("诡秘之主 · 查看成员"); await v.tick();
    expect(membersCard()!.textContent).toContain("克莱恩");
    // 换团不收目录、不召唤
    expect(sectionCard()!.textContent).toContain("另一本书"); expect(v.selection()).toEqual(EMPTY_SUMMON);
  } finally { await v.close(); }
});
it("cancels obsolete member searches and ignores their late results", async () => {
  let finish!: (cards: ReadonlyArray<GraphAgent>) => void;
  vi.mocked(fetchAgentCards)
    .mockResolvedValueOnce([])  // 首屏（无 signal，走缓存）
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })) // 搜索「克」挂起
    .mockResolvedValueOnce([member("new")]); // 搜索「克莱」
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    await v.searchIn(membersCard(), "克"); await v.tick(); // 打字搜索带 signal（缓存旁路、可中断）
    const oldSignal = vi.mocked(fetchAgentCards).mock.calls.at(-1)![3]!;
    expect(oldSignal).toBeInstanceOf(AbortSignal);
    await v.searchIn(membersCard(), "克莱"); expect(oldSignal.aborted).toBe(true); await v.tick();
    await act(async () => finish([{ ...member("old"), name: "旧角色" }]));
    expect(membersCard()!.textContent).toContain("克莱恩"); expect(membersCard()!.textContent).not.toContain("旧角色");
  } finally { await v.close(); }
});
it("uses one team directory, excludes source links from skills, and preserves an existing source", async () => {
  const source = { id: "novel-source-guimi", name: "诡秘之主", sourceGraphId: team.bookId };
  const v = await view({ ...EMPTY_SUMMON, skills: [source] });
  try {
    await v.open("技能"); expect(sectionCard()!.textContent).toContain("大纲规划");
    expect(sectionCard()!.textContent).not.toContain("母本");
    await v.open("专家团");
    expect(membersCard()).toBeNull(); // 未下钻，没有成员卡，也没有成员筛选页签
    expect(sectionCard()!.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(sectionCard()!.textContent).not.toContain("参考书");
    await v.click("召唤整团：诡秘之主");
    expect(v.selection().skills).toEqual([source]); expect(v.selection().caps).toEqual([]);
    expect(v.host.textContent).toContain("专家团：诡秘之主");
    expect(fetchCatalogBooks).not.toHaveBeenCalled(); expect(useTianwangBook).not.toHaveBeenCalled();
  } finally { await v.close(); }
});
it("uses UID rather than a shared name to select and remove characters from different books", async () => {
  const first = member("first", "one"), second = member("second", "two");
  vi.mocked(fetchAgentCards).mockResolvedValue([second]); vi.mocked(fetchAgentProfile).mockResolvedValue(second);
  const v = await view({ ...EMPTY_SUMMON, agents: [first] });
  try {
    await v.open("书籍成员"); await v.tick();
    await act(async () => (membersCard()!.querySelector('[role="option"]') as HTMLButtonElement).click()); expect(v.selection().agents).toHaveLength(2);
    await act(async () => (v.host.querySelector('[aria-label="移除 克莱恩"]') as HTMLButtonElement).click());
    expect(v.selection().agents.map(a => a.uid)).toEqual(["second"]);
  } finally { await v.close(); }
});
it("keeps search editable on a failed directory and supports retry plus Escape focus restoration", async () => {
  vi.mocked(fetchAgentTeamSummaries)
    .mockRejectedValueOnce(new Error("目录暂不可用"))  // 进分区补拉（透出错误+重试）
    .mockResolvedValue([team]);
  const v = await view();
  try {
    await v.open("专家团"); expect(sectionCard()!.textContent).toContain("目录暂不可用");
    const input = sectionCard()!.querySelector(".cfl-search input") as HTMLInputElement; expect(input.disabled).toBe(false);
    await v.searchIn(sectionCard(), "诡秘"); await v.button("重试"); expect(sectionCard()!.textContent).toContain("诡秘之主");
    await act(async () => v.host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(addCard()).toBeNull(); expect(document.activeElement).toBe(v.host.querySelector("textarea"));
  } finally { await v.close(); }
});
it("waits for Chinese composition before sending a member search", async () => {
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick(); vi.mocked(fetchAgentCards).mockClear();
    const input = membersCard()!.querySelector(".cfl-search input") as HTMLInputElement;
    await act(async () => input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await v.searchIn(membersCard(), "克"); await v.tick(); expect(fetchAgentCards).not.toHaveBeenCalled();
    await v.searchIn(membersCard(), "克莱恩"); await act(async () => input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
    await v.tick(); expect(fetchAgentCards).toHaveBeenCalledTimes(1); expect(vi.mocked(fetchAgentCards).mock.calls[0]?.[2]).toBe("克莱恩");
  } finally { await v.close(); }
});
it("keeps the team query beside the directory while drilled, and mode rows switch with a click", async () => {
  const changeMode = vi.fn(), v = await view(EMPTY_SUMMON, changeMode);
  try {
    await v.open("书籍成员");
    // 下钻前二级搜索绑 query；输入的文字在目录上生效
    await v.searchIn(sectionCard(), "诡秘"); await v.click("诡秘之主 · 查看成员"); await v.tick();
    expect(membersCard()).not.toBeNull();
    // 推进方式：一级行点击直接切分区
    await act(async () => rowsIn(addCard()).find(b => b.textContent === "推进方式")!.click());
    expect(sectionCard()!.textContent).toContain("一路到底");
    await act(async () => rowsIn(sectionCard()).find(b => b.textContent?.includes("逐步"))!.click());
    expect(changeMode).toHaveBeenCalledWith(false);
  } finally { await v.close(); }
});
it("closes every cascade card on outside mousedown", async () => {
  const v = await view();
  try {
    await v.open("书籍成员"); await v.tick();
    expect(sectionCard()).not.toBeNull(); expect(membersCard()).not.toBeNull();
    // 点页面空白（浮卡与输入框之外）
    await act(async () => document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(addCard()).toBeNull(); expect(sectionCard()).toBeNull(); expect(membersCard()).toBeNull();
  } finally { await v.close(); }
});
it("closing also fires when clicking the composer box itself (button opened menus)", async () => {
  const v = await view();
  try {
    await v.open("技能");
    expect(sectionCard()).not.toBeNull();
    // 点输入框卡片内部（rootRef 内、非浮卡）：按钮打开的菜单应收起
    const ta = v.host.querySelector("textarea")!;
    await act(async () => ta.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(addCard()).toBeNull(); expect(sectionCard()).toBeNull();
  } finally { await v.close(); }
});
it("opens the cascade without requesting data and supports Escape dismissal", async () => {
  const v = await view();
  try {
    expect(v.host.querySelectorAll(".cp-foot button")).toHaveLength(5);
    await v.open("添加");
    expect(addCard()).not.toBeNull(); expect(sectionCard()).toBeNull();
    expect(fetchAgentTeamSummaries).not.toHaveBeenCalled();
    const directoryCalls = vi.mocked(fetchAgentTeamSummaries).mock.calls.length;
    expect(fetchAgentCards).not.toHaveBeenCalled();
    expect(vi.mocked(fetchAgentTeamSummaries).mock.calls.length).toBe(directoryCalls);
    await act(async () => v.host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(addCard()).toBeNull(); expect(document.activeElement).toBe(v.host.querySelector("textarea"));
    expect((v.host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("故事");
    const fileClick = vi.spyOn(v.host.querySelector('input[type="file"]') as HTMLInputElement, "click");
    await v.open("附件"); expect(fileClick).toHaveBeenCalledOnce();
    expect(addCard()).toBeNull();
    await v.open("添加"); await v.click("添加附件"); expect(fileClick).toHaveBeenCalledTimes(2);
    expect(addCard()).toBeNull();
  } finally { await v.close(); }
});

it("dismisses the cascade from its portal search and returns focus without changing the draft", async () => {
  const v = await view();
  try {
    await v.open("智能体");
    const search = sectionCard()!.querySelector("input")!;
    search.focus();
    await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(addCard()).toBeNull(); expect(sectionCard()).toBeNull();
    expect(document.activeElement).toBe(v.host.querySelector("textarea"));
    expect((v.host.querySelector("textarea") as HTMLTextAreaElement).value).toBe("故事");
  } finally { await v.close(); }
});
it("finds a writing advisor under experts without reading novel cards, preserves its skill identity, and excludes it from skills", async () => {
  const v = await view();
  try {
    await v.open("智能体");
    expect(sectionCard()!.textContent).toContain("狗头军师");
    expect(fetchAgentCards).not.toHaveBeenCalled();
    await v.searchIn(sectionCard(), "感情线"); expect(sectionCard()!.querySelectorAll('[role="option"]')).toHaveLength(1);
    await act(async () => (sectionCard()!.querySelector('[role="option"]') as HTMLButtonElement).click());
    expect(v.selection().skills).toContainEqual(expect.objectContaining({ id: "strategist-romance" }));
    expect(v.selection().agents).toEqual([]); expect(fetchAgentProfile).not.toHaveBeenCalled();
    expect(v.host.textContent).toContain("智能体：狗头军师");
    await v.open("技能"); expect(sectionCard()!.textContent).not.toContain("狗头军师");
    await v.click("移除 狗头军师"); expect(v.selection().skills).toEqual([]);
  } finally { await v.close(); }
});

it("removes only the chosen asset when same-name methods are selected together", async () => {
  const v = await view({ ...EMPTY_SUMMON, skills: [
    { id: "deslop-zh", assetId: "41", version: 2, name: "用户方法" },
    { id: "deslop-zh", assetId: "42", version: 5, name: "另一个方法" },
  ] });
  try {
    await v.click("移除 用户方法");
    expect(v.selection().skills.map(skill => skill.assetId)).toEqual(["42"]);
    expect(v.host.textContent).toContain("另一个方法");
  } finally { await v.close(); }
});

it("lists advisors and existing role profiles together and selects the original reference", async () => {
  vi.mocked(fetchJson).mockResolvedValue({ personas: [{ name: "智慧导师", summary: "行动有代价", kind: "role", evolution: { stage: 2 }, skillAssetIds: [], ref: { kind: "persona", id: "84" } }] });
  const v = await view();
  try {
    await v.open("智能体");
    expect(sectionCard()!.textContent).toContain("智慧导师 · 觉醒者");
    expect(sectionCard()!.textContent).toContain("狗头军师 · 原型体");
    await act(async () => rowsIn(sectionCard()).find(button => button.textContent?.includes("智慧导师"))!.click());
    expect(v.selection().caps).toContainEqual({ ref: { kind: "persona", id: "84" }, label: "智慧导师" });
    expect(useTemplateResource).not.toHaveBeenCalled();
  } finally { await v.close(); }
});

it("keeps the advisor usable and reports a failed profile directory", async () => {
  vi.mocked(fetchJson).mockRejectedValue(new Error("角色目录不可用"));
  const v = await view();
  try {
    await v.open("智能体");
    expect(sectionCard()!.textContent).toContain("角色目录不可用");
    await act(async () => rowsIn(sectionCard()).find(button => button.textContent?.includes("狗头军师"))!.click());
    expect(v.selection().skills[0]?.id).toBe("strategist-romance");
  } finally { await v.close(); }
});

it("keeps a selected genre resource named correctly across persona menu changes", async () => {
  const capability = { ref: { kind: "template-resource" as const, id: "template-resource:90:1" }, label: "无限流" };
  const v = await view({ ...EMPTY_SUMMON, caps: [capability] });
  try {
    await v.open("智能体");
    expect(v.host.querySelector(".cp-chip-n")?.textContent).toBe("无限流");
    expect(v.selection().caps).toEqual([capability]);
  } finally { await v.close(); }
});


it("explicitly selects a versioned Skill for prose through the shared template picker",async()=>{
 const v=await view(EMPTY_SUMMON,undefined,[{id:"my-prose",assetId:"42",version:3,name:"对白开场",description:"朴素对白写法"}]);
 try {
  await v.open("模板");
  expect(sectionCard()!.textContent).toContain("正文写法：对白开场");
  // 副标题＝技能自身的能力描述（旧文案「替换正文写法」已按用户裁决删除）。
  expect(sectionCard()!.textContent).toContain("朴素对白写法");
  expect(sectionCard()!.textContent).toContain("固定版本 v3");
  await act(async()=>rowsIn(sectionCard()).find(b=>b.textContent?.includes("正文写法：对白开场"))!.click());
  expect(v.selection().caps).toContainEqual({ref:{kind:"prompt-template",id:"chapter-skill-42-v3"},label:"正文写法：对白开场",prompt:{business:"writing",step:"chapter_write"}});
  expect(v.selection().skills).toHaveLength(0);
 }finally{await v.close();}
});
