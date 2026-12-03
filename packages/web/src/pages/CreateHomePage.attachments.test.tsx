// @vitest-environment jsdom
import { I18nProvider } from "../i18n";
import { UiShellContext } from "../lib/ui-shell";
import { CREATE_RESOURCES } from "../lib/create-resources";
import { act, StrictMode, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Composer } from "../components/Composer";
import { writeModelChoice } from "../lib/model-choice";
import { ApiError, fetchBrainstormCardPage, fetchHotboards, fetchScanPlatforms, fetchModelEvalReports, type GenreInfo, type SkillInfo } from "../lib/api";
import { CreateHomePage, TemplateCard } from "./CreateHomePage";
import { createGeneralSession, sendGeneralMessage, uploadGeneralAttachment } from "../lib/general-agent-api";

const fixture = vi.hoisted(() => ({
  catalog: vi.fn(), prototypes: vi.fn(), prototypeDetail: vi.fn(), unlock: vi.fn(), assets: vi.fn(), graph: vi.fn(),
  navigate: vi.fn(), send: vi.fn(), match: vi.fn(), digest: vi.fn(), useTemplate: vi.fn(), allowed: true, query: "",
  loggedIn: true, login: vi.fn(),
  routeState: null as { scanSeed?:string; summonedSkillIds?: string[]; summonedCaps?: {kind:"book-agent";id:string;label?:string}[] } | null,
  file: { id: "original-book", filename: "半夜和镜子猜拳.txt", mediaType: "text/plain", size: 9, deconstructable: true, dataUrl: "data:text/plain;base64,56ys5LiA56ug" },
  data: { loadDirectory: vi.fn(), skills: [] as SkillInfo[], agents: [], genres: [] as GenreInfo[], templates: [], installed: [], models: [], selected: { service: "chosen-service", id: "chosen-model" }, selectModel: vi.fn(), directoryFailures: { skills: false, genres: false, templates: false }, reloadDirectory: vi.fn() },
}));
vi.mock("react-router-dom", () => ({ useNavigate: () => fixture.navigate, useSearchParams: () => [new URLSearchParams(fixture.query), (next: URLSearchParams | ((previous: URLSearchParams) => URLSearchParams)) => { fixture.query = (typeof next === "function" ? next(new URLSearchParams(fixture.query)) : next).toString(); }], Link: ({to, children}: {to: string; children: React.ReactNode}) => <a href={to}>{children}</a>, useLocation: () => ({ pathname: "/create", state: fixture.routeState }) }));
vi.mock("../lib/auth-storage", () => ({ readAuth: () => fixture.loggedIn ? ({ userId: "test", token: "test" }) : null, getVisitorId: () => "test", AUTH_CHANGED_EVENT: "skoob:auth-changed" }));
vi.mock("../lib/account", async original => ({ ...await original<object>(), startOAuthLogin: fixture.login }));
vi.mock("../hooks/use-composer-data", () => ({ useComposerData: () => fixture.data, withInstalledSkills: (value: unknown) => value }));
vi.mock("../hooks/use-membership", () => ({ useMembership: () => ({ loggedIn: fixture.loggedIn }) }));
vi.mock("../hooks/use-features", () => ({ useFeatureAllowed: () => fixture.allowed }));
vi.mock("../lib/api", async original => ({ ...await original<object>(),
  fetchSkills: async () => fixture.data.skills,
  fetchTianwangCatalog: (...args: unknown[]) => fixture.catalog(...args),
  fetchAssetPage: (...args: unknown[]) => fixture.assets(...args),
  fetchGraphData: (...args: unknown[]) => fixture.graph(...args),
  fetchAgentTeamSummaries: vi.fn().mockResolvedValue([]),
  fetchAgentPrototypes: (...args: unknown[]) => fixture.prototypes(...args),
  fetchAgentPrototypeDetail: (...args: unknown[]) => fixture.prototypeDetail(...args),
  fetchScanPlatforms: vi.fn().mockResolvedValue([]), fetchHotboards: vi.fn().mockResolvedValue({ boards: [] }),
  fetchModelEvalReports: vi.fn().mockResolvedValue({ reports: [] }), fetchBrainstormCardPage: vi.fn().mockResolvedValue({ cards: [], nextCursor: null }),
  fetchJson: (path: string, ...args: unknown[]) => path.startsWith("/template-resources?") ? Promise.resolve({ items: [] }) : fixture.match(path, ...args),
  useTianwangBook: (...args: unknown[]) => fixture.useTemplate(...args),
  postBookUnlock: (...args: unknown[]) => fixture.unlock(...args),
}));
vi.mock("../lib/general-agent-api", async original => ({ ...await original<object>(), createGeneralSession: vi.fn(), sendGeneralMessage: vi.fn(), uploadGeneralAttachment: vi.fn(), fetchGeneralSkills: vi.fn().mockResolvedValue([]) }));
vi.mock("../lib/home-agent", () => ({ sendHomeAgent: (...args: unknown[]) => fixture.send(...args) }));
vi.mock("./ModelEvalPage", () => ({ ModelEvalPage: ({ embedded }: { embedded: boolean }) => <section aria-label="模型评测报告">{embedded ? "内嵌模型报告" : "独立模型报告"}</section> }));
vi.mock("../components/HotboardPanel", () => ({ HotboardPanel: (props: { onPick: (seed: string, cardId?: string) => void }) => <button onClick={() => props.onPick("选择的故事素材", "source-card")}>选择测试脑洞</button> }));
vi.mock("../components/ScanPanel", () => ({ ScanPanel: (props:{onPick:(seed:string)=>void}) => <button onClick={()=>props.onPick("扫榜新种子B")}>选择测试扫榜</button> }));
vi.mock("../components/OnboardingModal", () => ({ OnboardingModal: () => null }));
vi.mock("../components/Composer", () => ({ Composer: (props: ComponentProps<typeof Composer>) => <div>
  <textarea readOnly={props.readOnly || props.disabled} aria-label="创作输入" placeholder={props.placeholderExamples?.[0] ?? props.placeholder} value={props.value} onChange={event => props.onChange(event.target.value)} />
  <button disabled={props.readOnly || props.disabled} onClick={() => props.onFilesChange([fixture.file])}>添加测试小说</button>
  <button disabled={props.readOnly || props.disabled} onClick={() => props.onChange("重点拆人物关系")}>填写拆书要求</button>
  <span data-testid="selected-model">{props.selected?.id}</span>
  {props.banner}
  <output>{props.value}</output><output>{props.files.map(file => file.filename).join(",")}</output>
  <output data-testid="selected-skills">{props.summoned.skills.map(skill => skill.id).join(",")}</output>
  <button onClick={() => props.onSummonedChange({ ...props.summoned, skills: [] })}>移除测试专家</button>
  <button data-testid="submit" disabled={props.disabled} onClick={props.onSend}>{props.sendLabel}</button>
</div> }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // The real home background reads the browser's theme and motion preferences.
  vi.stubGlobal("matchMedia", (media: string) => ({
    media, matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  // 默认落分身页，资源切换保持同一个输入台。
  vi.mocked(fetchBrainstormCardPage).mockClear(); vi.mocked(fetchHotboards).mockClear(); vi.mocked(fetchScanPlatforms).mockClear(); vi.mocked(fetchModelEvalReports).mockClear();
  fixture.allowed = true; fixture.query = "tianmo=agent"; fixture.navigate.mockReset(); fixture.send.mockReset(); fixture.match.mockReset(); fixture.digest.mockReset(); fixture.useTemplate.mockReset();
  fixture.loggedIn = true; sessionStorage.clear(); localStorage.clear(); fixture.login.mockReset().mockImplementation(() => window.dispatchEvent(new Event("skoob:oauth-start", { cancelable: true })));
  fixture.routeState = null; fixture.data.skills = []; fixture.data.genres = [];
  fixture.catalog.mockReset().mockResolvedValue({ authors: [{ name: "作者", books: [{ slug: "matched-book", title: "已有模板小说", tags: [], deconstructionStatus: "ready" }] }] });
  fixture.assets.mockReset().mockResolvedValue({ items: [], total: 0 });
  fixture.graph.mockReset().mockResolvedValue({ nodes: [], edges: [] });
  fixture.prototypes.mockReset().mockResolvedValue([]);
  fixture.prototypeDetail.mockReset().mockResolvedValue({ name: "主角", content: "原型正文" });
  fixture.unlock.mockReset().mockResolvedValue({ ok: true });
  // 使用态选择是窗口内存单例，先复位保证用例互不影响。
  writeModelChoice(null);
  fixture.match.mockResolvedValue({ templates: [] });
  fixture.digest.mockResolvedValue(new Uint8Array(32).fill(1).buffer);
  let uuid=0; vi.stubGlobal("crypto", { randomUUID: () => `home-test-${++uuid}`, subtle: { digest: fixture.digest } });
  vi.mocked(createGeneralSession).mockReset().mockResolvedValue({sessionId:"durable-home"});
  vi.mocked(uploadGeneralAttachment).mockReset().mockResolvedValue({id:"original-material",revision:2,filename:fixture.file.filename,mimeType:"text/plain",byteLength:9,status:"ready"});
  vi.mocked(sendGeneralMessage).mockReset().mockResolvedValue({runId:"run",messageId:"accepted",status:"queued"});
  Object.assign(HTMLDialogElement.prototype, { showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); }, close(this: HTMLDialogElement) { this.removeAttribute("open"); } });
  fixture.send.mockResolvedValue({ sessionId: "uploaded-session", runId: "run" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>); });
});
it("keeps an uncertain home turn frozen and retries the exact original message, model and uploaded material",async()=>{
  const actual=await vi.importActual<typeof import("../lib/home-agent")>("../lib/home-agent");
  fixture.send.mockImplementation(actual.sendHomeAgent);
  fixture.routeState={summonedCaps:[{kind:"book-agent",id:"original-role-uid",label:"原角色"}]};
  await act(async()=>root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  writeModelChoice({service:"original-service",serviceLabel:"原服务",id:"original-model",name:"原模型"});
  vi.mocked(sendGeneralMessage).mockRejectedValueOnce(new TypeError("回执网络中断"));
  await click("添加测试小说");await click("填写拆书要求");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  const original=structuredClone(vi.mocked(sendGeneralMessage).mock.calls[0]![0]);
  expect(host.querySelector<HTMLButtonElement>('[data-testid="submit"]')?.textContent).toBe("重试确认");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.readOnly).toBe(true);
  // 通用模式是默认表单、没有挡位下拉（用户裁决 2026-10-19）。
  expect(host.querySelector(".sim-engine-trigger")).toBeNull();
  expect(host.querySelector('[data-testid="selected-model"]')?.textContent).toBe("original-model");
  await act(async()=>root.unmount());root=createRoot(host);
  await act(async()=>root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector<HTMLButtonElement>('[data-testid="submit"]')?.textContent).toBe("重试确认");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(host.querySelector('[data-testid="selected-model"]')?.textContent).toBe("original-model");
  writeModelChoice({service:"changed",serviceLabel:"changed",id:"changed",name:"changed"});
  await click("短篇小说");await click("填写拆书要求");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(sendGeneralMessage).toHaveBeenCalledTimes(2);
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0]).toEqual(original);
  expect(original.parts).toContainEqual({type:"resource",ref:{kind:"attachment",id:"original-material",revision:2}});
  expect(original.capabilityRefs).toContainEqual({kind:"book-agent",id:"original-role-uid"});
  expect(uploadGeneralAttachment).toHaveBeenCalledOnce();
  expect(fixture.navigate).toHaveBeenCalledWith("/agent/durable-home");
});
it("disposes the old home draft on identity change and ignores its late receipt",async()=>{
  const actual=await vi.importActual<typeof import("../lib/home-agent")>("../lib/home-agent");fixture.send.mockImplementation(actual.sendHomeAgent);
  writeModelChoice({service:"original-service",serviceLabel:"原服务",id:"original-model",name:"原模型"});
  let accepted!:(value:Awaited<ReturnType<typeof sendGeneralMessage>>)=>void;
  vi.mocked(sendGeneralMessage).mockImplementationOnce(()=>new Promise(resolve=>{accepted=resolve;}));
  await click("填写拆书要求");await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  const signal=vi.mocked(sendGeneralMessage).mock.calls[0]![1]!;expect(signal.aborted).toBe(false);
  fixture.loggedIn=false;await act(async()=>window.dispatchEvent(new Event("skoob:auth-changed")));
  expect(signal.aborted).toBe(true);
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.readOnly).toBe(false);
  await act(async()=>accepted({runId:"old-run",messageId:"old-message",status:"queued"}));
  expect(fixture.navigate).not.toHaveBeenCalled();expect(host.textContent).not.toContain("operation was aborted");
});
it("keeps pending original content visible when inspiration, scan and route seeds are picked, then retries that exact turn",async()=>{
  const actual=await vi.importActual<typeof import("../lib/home-agent")>("../lib/home-agent");fixture.send.mockImplementation(actual.sendHomeAgent);
  writeModelChoice({service:"original-service",serviceLabel:"原服务",id:"original-model",name:"原模型"});
  vi.mocked(sendGeneralMessage).mockRejectedValueOnce(new TypeError("回执网络中断"));
  await click("添加测试小说");await click("填写拆书要求");await click("拆书入库");
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  const original=structuredClone(vi.mocked(sendGeneralMessage).mock.calls[0]![0]);
  const originalText=original.parts.filter(part=>part.type==="text").map(part=>part.text).join("\n\n");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe(originalText);
  for(const [resource,label] of [["hot","选择测试脑洞"],["scan","选择测试扫榜"]]){
    fixture.query=`tianmo=${resource}`;
    await act(async()=>root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
    await click(label!);
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe(originalText);
  }
  fixture.routeState={scanSeed:"跨页种子C"};
  await act(async()=>root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe(originalText);
  expect(fixture.navigate).not.toHaveBeenCalled();
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(vi.mocked(sendGeneralMessage).mock.calls[1]![0]).toEqual(original);expect(uploadGeneralAttachment).toHaveBeenCalledOnce();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === label || button.getAttribute("aria-label") === label);
  if (button) { await act(async () => button.click()); return; }
  const option = [...host.querySelectorAll("option")].find(option => option.textContent === label);
  // Desktop resource navigation now belongs to AppLayout's sidebar. Reproduce
  // the resulting route here; Navigation.integration tests exercise the links.
  const resource = CREATE_RESOURCES.find(item => item.label === label);
  if (!option && resource) {
    const query = new URLSearchParams(fixture.query); query.set("tianmo", resource.key); fixture.query = query.toString();
    await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
    return;
  }
  expect(option, `action ${label}`).toBeDefined();
  await act(async () => {
    const select = option!.closest("select")!; select.value = option!.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
}

async function pickEngine(name: string) {
  await act(async () => host.querySelector<HTMLButtonElement>(".sim-engine-trigger")!.click());
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
    .find(item => item.querySelector(".sim-engine-option-name")?.textContent === name)!;
  await act(async () => option.click());
}

it.each(["web", "desktop"] as const)("keeps the %s engine selection exclusive and preserves the draft when switching", async shell => {
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value={shell}><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  // 挡位只属于长篇（用户裁决 2026-10-19）：先选长篇芯片，挡位下拉只有两档。
  await click("长篇小说");
  expect(host.querySelector(".sim-engine-trigger")).not.toBeNull();
  await click("填写拆书要求"); await click("添加测试小说");
  for (const name of ["快速直出", "仿真推演"]) {
    await pickEngine(name);
    const trigger = host.querySelector<HTMLButtonElement>(".sim-engine-trigger")!;
    expect(trigger.textContent).toBe(name);
    expect(trigger.classList.contains("is-current")).toBe(true);
    await act(async () => trigger.click());
    const selected = document.querySelectorAll('[role="menuitemradio"][aria-checked="true"]');
    expect(selected).toHaveLength(1);
    expect(selected[0].querySelector(".sim-engine-option-name")?.textContent).toBe(name);
    expect(document.querySelectorAll(".sim-engine-option-check")).toHaveLength(1);
    await act(async () => trigger.click());
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
    expect(host.textContent).toContain(fixture.file.filename);
  }
  // 通用模式是芯片不是挡位：切过去挡位下拉消失，切回长篇回落快速直出。
  await click("通用模式");
  expect(host.querySelector(".sim-engine-trigger")).toBeNull();
  await click("长篇小说");
  expect(host.querySelector(".sim-engine-trigger")?.textContent).toBe("快速直出");
  expect(fixture.send).not.toHaveBeenCalled();
});

it.each(["长篇小说", "短篇小说", "互动影游"])("selects the 通用模式 chip from the %s form and sends through the general agent", async form => {
  await click(form); await click("通用模式");
  await click("填写拆书要求"); await click("添加测试小说");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.placeholder).toContain("聊点什么");
  expect(host.querySelector(".sim-engine-trigger")).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(fixture.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: "重点拆人物关系", files: [fixture.file] }), expect.anything(), "coding");
  expect(fixture.navigate).toHaveBeenCalledWith("/agent/uploaded-session");
});

it.each(["web", "desktop"] as const)("keeps the same %s composer, attachments and draft across every resource route", async shell => {
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value={shell}><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  await click("填写拆书要求"); await click("添加测试小说");
  const input = host.querySelector('[aria-label="创作输入"]');
  for (const resource of CREATE_RESOURCES) {
    fixture.query = `tianmo=${resource.key}`;
    await act(async () => root.render(<I18nProvider><UiShellContext.Provider value={shell}><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
    expect(host.querySelector('[aria-label="创作输入"]')).toBe(input);
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
    expect(host.textContent).toContain(fixture.file.filename);
  }
  expect(fixture.send).not.toHaveBeenCalled();
});

it.each(["web", "desktop"] as const)("switches source tabs through the shared %s tab rail", async shell => {
  fixture.query = "tianmo=book";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value={shell}><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  const tab = host.querySelector<HTMLButtonElement>('.ch-tab[data-tab="genre"]')!;
  await act(async () => tab.click());
  expect(new URLSearchParams(fixture.query).get("tianmo")).toBe("genre");
  fixture.query = "tianmo=genre";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value={shell}><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.ch-tab[data-tab="genre"]')?.getAttribute("aria-pressed")).toBe("true");
});

it("keeps one form picker in the bottom composer and preserves attachments and instructions across forms", async () => {
  const input = () => host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')!;
  // 通用模式是默认表单（用户裁决 2026-10-19）。
  expect(input().placeholder).toBe("聊点什么，或描述你想创建的技能与任务…");
  const picker = host.querySelector('[aria-label="创作方式"]')!;
  // 客户端首页形态下模式选择器在输入台 section 顶部（非首页形态在 cw-card 内）——两种形态都算「在输入台上」。
  expect(picker.closest(".create-dock")).not.toBeNull();
  expect(host.querySelector('.create-browse')?.nextElementSibling?.classList.contains('create-dock')).toBe(true);
  await click("添加测试小说"); await click("填写拆书要求"); await click("拆书入库");
  expect(input().placeholder).toContain("补充拆书要求");
  await click("长篇小说");
  // 路由 mock 只记录 query；模拟真实 Router 在 query 改变后重新渲染。
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(input().placeholder).toBe("写一个想法，或先选上面的故事方向……");
  expect(input().value).toBe("重点拆人物关系");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(fixture.send).not.toHaveBeenCalled();
});

it("restores a summoned advisor from the directory and does not re-add it after removal and catalog refresh", async () => {
  fixture.routeState = { summonedSkillIds: ["strategist-romance"] };
  fixture.data.skills = [{ id: "strategist-romance", name: "狗头军师" }];
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('[data-testid="selected-skills"]')?.textContent).toBe("strategist-romance");
  await click("移除测试专家");
  fixture.data.skills = [...fixture.data.skills];
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('[data-testid="selected-skills"]')?.textContent).toBe("");
});

it.each(["快速直出", "仿真推演"])("keeps anonymous input, attachments and %s across authorization without starting creation", async engine => {
  await click("长篇小说"); await pickEngine(engine);
  fixture.loggedIn = false;
  await click("添加测试小说"); await click("填写拆书要求");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(fixture.login).toHaveBeenCalledOnce(); expect(fixture.send).not.toHaveBeenCalled();
  await act(async () => root.unmount()); root = createRoot(host);
  fixture.loggedIn = true;
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.textContent).toContain("重点拆人物关系");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(host.querySelector(".sim-engine-trigger")?.textContent).toBe(engine);
  expect(fixture.send).not.toHaveBeenCalled(); expect(fixture.navigate).not.toHaveBeenCalled();
});

it("uses the attached book after switching from guided writing to deconstruction", async () => {
  await click("添加测试小说"); await click("填写拆书要求"); await click("拆书入库");
  expect(host.querySelector('[data-testid="submit"]')?.textContent).toBe("开始拆书");
  // 发送携带的是窗口使用态选择（readModelChoice），不是下拉展示的库默认。
  writeModelChoice({ service: "chosen-service", serviceLabel: "chosen-service", id: "chosen-model", name: "chosen-model" });
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(fixture.send).toHaveBeenCalledOnce();
  expect(fixture.send.mock.calls[0][1]).toMatchObject({ files: [fixture.file], model: fixture.data.selected });
  expect(fixture.send.mock.calls[0][1].text).toContain("拆书");
  expect(fixture.send.mock.calls[0][1].text).toContain("重点拆人物关系");
  // 拆书任务按真实目的地进拆书会话页，普通创作仍进通用会话页。
  expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/session/uploaded-session");
});
it("submits an attached book without requiring extra text and keeps it on failure", async () => {
  fixture.send.mockRejectedValue(new Error("上传暂时失败"));
  await click("添加测试小说"); await click("拆书入库"); await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(fixture.send.mock.calls[0][1].text).toContain("拆书");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("上传暂时失败");
  expect(fixture.navigate).not.toHaveBeenCalled();
});
it("preserves the normal guided attachment entry", async () => {
  await click("长篇小说"); await click("添加测试小说"); await click("开始创作");
  expect(fixture.send.mock.calls[0][1]).toMatchObject({ text: "", files: [fixture.file] });
});
it("keeps the deconstruction entry open and explains how to add material", async () => {
  await click("拆书入库"); await click("上传或选择待拆书");
  expect(fixture.navigate).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("上传小说");
  expect(fixture.send).not.toHaveBeenCalled();
});
it("opens in deconstruction mode from the new-task deep link", async () => {
  fixture.query = "intent=deconstruct";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="deconstruct-link" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector("h1")?.textContent).toBe("读一本，拆懂一个故事。");
  await click("添加测试小说");
  expect(host.querySelector('[data-testid="submit"]')?.textContent).toBe("开始拆书");
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="submit"]')!.click());
  expect(fixture.send.mock.calls[0][1].text).toContain("拆书");
  expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/session/uploaded-session");
});

// 拆书入口保持聊天输入框为主体（用户裁决 2026-10-19）：web 深链不再切成拆书工作台，
// 天王模板展示区永远全量网格+原筛选 chips（首页不放推荐，推荐只属于工作台），
// 任务发出后仍按目的地进拆书会话页。
it("keeps the web deconstruction entry on the normal composer with the full tianwang grid", async () => {
  fixture.query = "intent=deconstruct";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="web"><CreateHomePage key="web-deconstruct-link" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector("h1")?.getAttribute("aria-label")).toBe("读一本好书，拆出创作的门道");
  expect(host.querySelector(".dcw-chat")).toBeNull();
  expect(host.querySelector('[aria-label="待拆书推荐"]')).toBeNull();
  expect(host.querySelector(".category-bar")).not.toBeNull();
  expect(host.querySelector(".template-grid")).not.toBeNull();
  expect(host.querySelectorAll("[data-testid=submit]")).toHaveLength(1);
  expect(host.querySelector(".create-workspace")).toBeNull();
  expect(host.querySelector(".dh")).toBeNull();
  expect(fixture.send).not.toHaveBeenCalled();
  await click("添加测试小说"); await click("开始拆书");
  expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/session/uploaded-session");
});

it("keeps explicit deconstruction intent after choosing short-story mode", async () => {
  await click("短篇小说"); await click("添加测试小说"); await click("拆书入库"); await click("开始拆书");
  expect(fixture.send.mock.calls[0][1].text).toContain("拆书");
  expect(fixture.send.mock.calls[0][1].text).not.toContain("短篇小说模式");
  expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/session/uploaded-session");
});

it("keeps the web deconstruction context accurate and does not reserve an absent gallery", async () => {
  fixture.query = "intent=deconstruct";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="web"><CreateHomePage key="web-deconstruct-link" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector("h1")?.getAttribute("aria-label")).toBe("读一本好书，拆出创作的门道");
  expect(host.querySelector(".create-workspace")).toBeNull();
  expect(host.querySelector(".dh")).toBeNull();
  expect(fixture.send).not.toHaveBeenCalled();
});

it("shows real template, brain and agent entrypoints on the client home while keeping the original web shell", async () => {
  fixture.query = "";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="client-home" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector(".dh-brain")).not.toBeNull();
  expect(host.querySelector(".dh-tpl")?.textContent).toContain("已有模板小说");
  expect(host.querySelector(".dh-team")?.textContent).toContain("写书创作专家团");
  expect(fixture.catalog).toHaveBeenCalled();
  await click("查看《已有模板小说》模板");
  expect(document.querySelector('[aria-label="天王模板详情"]')?.textContent).toContain("已有模板小说");
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  await click("关闭模板详情");
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="web"><CreateHomePage key="original-web" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector(".dh")).toBeNull();
  expect(host.querySelector("h1")?.textContent).toBe("让每一个脑洞，长成一本小说");
  expect(host.querySelector('[aria-label="创作方式"]')).toBeNull();
  expect(host.querySelector(".create-workspace")).toBeNull();
});

it("selects the real advisor asset from the home shortcut instead of only inserting its name", async () => {
  fixture.query = "";
  fixture.data.skills = [{ id: "relationship-coach", assetId: "42", version: 3, name: "狗头军师", catalogGroup: "strategist" }];
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="advisor-shortcut" /></UiShellContext.Provider></I18nProvider>));
  await click("问它");
  expect(host.querySelector('[data-testid="selected-skills"]')?.textContent).toBe("relationship-coach");
  expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="创作输入"]')?.value).not.toContain("@狗头军师");
  await click("长篇小说"); await click("开始创作");
  expect(fixture.send).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    summoned: expect.objectContaining({ skills: [expect.objectContaining({ assetId: "42", version: 3 })] }),
  }), "guided", "fast");
});
const match = { slug: "matched-book", title: "已有模板小说", revision: "v1", href: "/create?tianmo=book&template=matched-book" };
it("looks up database candidates by filename and sends without hashing the attachment", async () => {
  await click("添加测试小说"); await click("拆书入库"); await click("开始拆书");
  expect(fixture.digest).not.toHaveBeenCalled();
  expect(fixture.match).toHaveBeenCalledWith("/deconstruction-template-match", expect.objectContaining({ method: "POST", body: JSON.stringify({ filename: fixture.file.filename }) }));
  expect(fixture.send).toHaveBeenCalledOnce();
});
it("shows matching templates before sending and viewing a template preserves input without binding assets", async () => {
  fixture.match.mockResolvedValue({ templates: [match] });
  await click("添加测试小说"); await click("填写拆书要求"); await click("拆书入库"); await click("开始拆书");
  expect(document.querySelector("dialog")?.textContent).toContain("找到同名拆书模板");
  expect(fixture.send).not.toHaveBeenCalled();
  await click("查看天王模板");
  expect(host.querySelector('.ch-tab[data-tab="book"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector('[aria-label="天王模板详情"]')?.textContent).toContain("已有模板小说");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(host.textContent).toContain("重点拆人物关系");
  expect(fixture.useTemplate).not.toHaveBeenCalled(); expect(fixture.send).not.toHaveBeenCalled();
});
it("sends an explicit independent-attempt instruction only after the user chooses it", async () => {
  fixture.match.mockResolvedValue({ templates: [match] });
  await click("添加测试小说"); await click("拆书入库"); await click("开始拆书");
  expect(fixture.send).not.toHaveBeenCalled();
  await click("仍要独立拆书");
  expect(fixture.send).toHaveBeenCalledOnce();
  expect(fixture.send.mock.calls[0][1].text).toContain("newAttempt=true");
  expect(fixture.send.mock.calls[0][1].text).toContain("保留已有成果");
  expect(fixture.match).toHaveBeenCalledOnce();
});
it("continues sending the attached book when optional candidate discovery fails", async () => {
  fixture.match.mockRejectedValue(new Error("network unavailable"));
  await click("添加测试小说"); await click("拆书入库"); await click("开始拆书");
  expect(fixture.send).toHaveBeenCalledOnce();
  expect(fixture.send.mock.calls[0][1].files).toEqual([fixture.file]);
  expect(host.querySelector('[role="alert"]')?.textContent ?? "").not.toContain("查重失败");
});
it("opens the requested book template from a template deep link without using it", async () => {
  fixture.query = "tianmo=book&template=matched-book";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="template-link" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.ch-tab[data-tab="book"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector('[aria-label="天王模板详情"]')?.textContent).toContain("已有模板小说");
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLAnchorElement>('.desk-template-detail-actions a')?.getAttribute("href")).toBe("/deconstruction/matched-book");
  expect(fixture.send).not.toHaveBeenCalled();
});
it("opens each client's structure button on the same book's real assets and keeps the draft intact", async () => {
  fixture.query = "";
  fixture.assets.mockImplementation(async (_slug: string, kind: string) => ({ items: [{ id: kind, name: `本书${kind}资料`, summary: "真实资料内容" }], total: 1 }));
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="client-structures" /></UiShellContext.Provider></I18nProvider>));
  await click("填写拆书要求");
  // 结构资料在模板详情的页签里：首页书架点中间那本打开详情
  for (const [label, kind] of [["情节脉络", "outlines"], ["角色关系", "relations"], ["世界规则", "entity:Rule"]]) {
    await click("查看《已有模板小说》模板");
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.desk-template-detail-tabs button')].find(b => b.textContent === label)!.click());
    expect(fixture.assets).toHaveBeenLastCalledWith("matched-book", kind);
    expect(document.querySelector('.desk-template-detail-body')?.textContent).toContain(`本书${kind}资料`);
    await click("关闭模板详情");
    expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
  }
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  expect(fixture.send).not.toHaveBeenCalled();
});
it("clears the previous account's template detail and reloads its catalog while preserving the draft", async () => {
  fixture.query = "";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="identity-catalog" /></UiShellContext.Provider></I18nProvider>));
  await click("填写拆书要求"); await click("添加测试小说"); await click("查看《已有模板小说》模板");
  expect(document.querySelector('[aria-label="天王模板详情"]')).not.toBeNull();
  fixture.loggedIn = false;
  fixture.catalog.mockResolvedValue({ authors: [] });
  await act(async () => window.dispatchEvent(new Event("skoob:auth-changed")));
  expect(document.querySelector('[aria-label="天王模板详情"]')).toBeNull();
  expect(host.querySelector('.dh-tpl')?.textContent).not.toContain("已有模板小说");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
  expect(host.textContent).toContain(fixture.file.filename);
  expect(fixture.send).not.toHaveBeenCalled();
});
it("shows real templates after a cold mount with the app's StrictMode effect replay", async () => {
  fixture.query = "";
  await act(async () => root.render(<StrictMode><I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="strict-home" /></UiShellContext.Provider></I18nProvider></StrictMode>));
  expect(host.querySelector('.dh-tpl')?.textContent).toContain("已有模板小说");
  expect(host.querySelector('.dh-tpl')?.textContent).not.toContain("正在读取可用模板");
});
it("preserves files when the match dialog is cancelled", async () => {
  fixture.match.mockResolvedValue({ templates: [match] });
  await click("添加测试小说"); await click("拆书入库"); await click("开始拆书"); await click("取消");
  expect(document.querySelector("dialog")).toBeNull();
  expect(host.textContent).toContain(fixture.file.filename);
  expect(fixture.send).not.toHaveBeenCalled();
});
it("shows read-only match details if the catalog has not yet listed the matching template", async () => {
  fixture.match.mockResolvedValue({ templates: [{ ...match, slug: "not-in-catalog", href: "/create?tianmo=book&template=not-in-catalog" }] });
  await click("添加测试小说"); await click("拆书入库"); await click("开始拆书"); await click("查看天王模板");
  expect(document.querySelector("dialog")?.textContent).toContain("天王模板详情");
  expect(fixture.useTemplate).not.toHaveBeenCalled(); expect(fixture.send).not.toHaveBeenCalled();
  await click("查看拆书资产");
  expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/not-in-catalog");
});

it("updates deconstruction mode when the query changes without remounting", async () => {
  fixture.query = "intent=deconstruct";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('[data-testid="submit"]')?.textContent).toBe("上传或选择待拆书");
  fixture.query = "";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('[data-testid="submit"]')?.textContent).toBe("发送");
});
it("keeps deconstruction intent when switching from the scan deep link", async () => {
  // 扫榜深链保留输入台；进入拆书表单时仍按原路由切换。
  fixture.query = "tianmo=scan";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="scan" /></UiShellContext.Provider></I18nProvider>));
  fixture.query = "tianmo=agent";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  await click("拆书入库");
  expect(new URLSearchParams(fixture.query).get("intent")).toBe("deconstruct");
  expect(new URLSearchParams(fixture.query).get("tianmo")).toBe("book");
  expect(host.querySelector('[data-testid="submit"]')?.textContent).toBe("上传或选择待拆书");
});

it("opens model evaluation inside creation and preserves the composer across tabs", async () => {
  await click("填写拆书要求");
  await click("天魔评测");
  expect(new URLSearchParams(fixture.query).get("tianmo")).toBe("eval");
  expect(fixture.navigate).not.toHaveBeenCalled();
  expect(host.querySelector("output")?.textContent).toBe("重点拆人物关系");
  const report = host.querySelector('[aria-label="模型评测报告"]');
  expect(report?.textContent).toBe("内嵌模型报告");
  expect(host.querySelector('[aria-label="待检测正文"]')).toBeNull();
  await click("天王模板");
  await click("天魔评测");
  expect(host.querySelector('[aria-label="模型评测报告"]')).toBe(report);
  expect(host.textContent).not.toContain("该分类暂无模板");
  fixture.query = "tianmo=eval";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="evaluation-link" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.ch-tab[data-tab="eval"]')?.getAttribute("aria-pressed")).toBe("true");
});

it("loads only the visible card catalog and preserves it on returning without requesting details", async () => {
  expect(fixture.catalog).not.toHaveBeenCalled(); expect(fixture.prototypes).toHaveBeenCalledOnce();
  await click("天王模板"); expect(fixture.catalog).toHaveBeenCalledOnce(); expect(fixture.prototypes).toHaveBeenCalledOnce();
  // 回访天王分身：保留已拉取的名册，不重复请求（preserves when returning）。
  await click("天王分身"); expect(fixture.prototypes).toHaveBeenCalledOnce();
  await click("天王模板"); expect(fixture.catalog).toHaveBeenCalledOnce();
});

it("keeps local and cloud assets with matching numeric IDs distinct and deduplicates card tags", async () => {
  const warning = vi.spyOn(console, "error");
  fixture.catalog.mockResolvedValue({ authors: [{ name: "作者", books: ["local", "cloud:remote"].map(slug => ({
    slug, assetId: "232", title: slug, tags: ["末世", "末世", "悬疑"], deconstructionStatus: "ready",
  })) }] });
  await click("天王模板");
  expect(host.querySelectorAll(".home-template-card")).toHaveLength(2);
  for (const tags of host.querySelectorAll(".home-template-tags")) expect(tags.textContent).toBe("末世悬疑");
  expect(warning.mock.calls.some(args => String(args[0]).includes("same key"))).toBe(false);
  warning.mockRestore();
});

it("uses one mother-book selection and preserves it on the workbench without auto-summoning five profiles", async () => {
  vi.stubGlobal("scrollTo", vi.fn());
  fixture.useTemplate.mockResolvedValue({ title: "已有模板小说", graphId: "mother-graph", skillId: "novel-source-mother-revision",
    agents: Array.from({ length: 5 }, (_, i) => ({ uid: `agent-${i}`, name: `单体${i}` })) });
  await click("天王模板"); await click("去二创"); await click("进入工作台");
  expect(fixture.useTemplate).toHaveBeenCalledWith("matched-book", true);
  expect(fixture.send).not.toHaveBeenCalled();
  expect(fixture.navigate).toHaveBeenCalledWith("/workbench", expect.objectContaining({ state: expect.objectContaining({ initialInput: expect.objectContaining({
    summoned: expect.objectContaining({ agents: [], caps: [], skills: [expect.objectContaining({ id: "novel-source-mother-revision", sourceGraphId: "mother-graph" })] }),
  }) }) }));
});

it.each([false, true])("attaches a catalog reference using the selected book primary key (cloud=%s)", async cloud => {
  vi.stubGlobal("scrollTo", vi.fn());
  fixture.catalog.mockResolvedValue({ authors: [{ name: "作者", books: [{ title: "已有模板小说", slug: cloud ? "cloud:remote" : "local", assetId: "3210",
    deconstructionStatus: "ready", sourceId: "novel-source-mother-revision", graphId: "mother-graph", canUse: true }] }] });
  fixture.useTemplate.mockResolvedValue({ title: "已有模板小说", graphId: "mother-graph", skillId: "novel-source-mother-revision", templateAssetId: "3695", sourceBookAssetId: "3210" });
  await click("天王模板"); await click("去二创"); await click("进入工作台");
  expect(fixture.useTemplate).toHaveBeenCalledWith(cloud ? "cloud:remote" : "3210", true);
  const summoned = fixture.navigate.mock.calls.at(-1)![1].state.initialInput.summoned;
  expect(cloud ? summoned.caps : summoned.skills).toEqual([expect.objectContaining(cloud
    ? { ref: { kind: "cloud-template", id: "cloud:remote" }, label: "《已有模板小说》专家团" }
    : { id: "novel-source-mother-revision", assetId: "3695", sourceBookAssetId: "3210", sourceGraphId: "mother-graph" })]);
});

it("preserves the catalog and draft when a reference is denied, and disables just that book", async () => {
  fixture.useTemplate.mockRejectedValue(new ApiError(403, "请先解锁这本书。", "UNLOCK_REQUIRED"));
  await click("填写拆书要求"); await click("天王模板"); await click("去二创"); await click("进入工作台");
  // 失败（403）不跳页：留在天王模板浏览页看 alert 与禁用卡；草稿在内存里，回创作台仍可见。
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("请先解锁这本书。");
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "暂不可二创")?.disabled).toBe(true);
  fixture.query = "tianmo=agent";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector("output")?.textContent).toContain("重点拆人物关系");
});

it("uses native lazy images for template covers while preserving the accessible detail action", async () => {
  const onSelect = vi.fn();
  await act(async () => root.render(<TemplateCard template={{ kind: "genre", id: "genre", name: "流派", description: "简介", tags: [], coverUrl: "/api/v1/covers/file/asset/1?thumb=1" }} isSelected={false} onSelect={onSelect} />));
  const image = host.querySelector("img")!;
  expect(image.getAttribute("loading")).toBe("lazy"); expect(image.getAttribute("decoding")).toBe("async");
  expect(image.getAttribute("width")).toBe("240");
  const button = host.querySelector<HTMLButtonElement>('[aria-label="查看流派详情"]')!;
  expect(button.style.background).not.toContain("url(");
  await act(async () => button.click()); expect(onSelect).toHaveBeenCalledOnce();
});

it("reads only the opened prototype and ignores its late response after another card is selected", async () => {
  let finishOld!: (value: { name: string; content: string }) => void;
  fixture.prototypes.mockResolvedValue(["主角", "配角"].map((name, index) => ({ id: `prototype-${index}`, name, role: "人物", tags: [], description: "短卡片简介", assetId: `${index + 1}` })));
  fixture.prototypeDetail.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValue({ name: "配角", content: "当前原型正文" });
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="prototype-details" /></UiShellContext.Provider></I18nProvider>));
  expect(fixture.prototypeDetail).not.toHaveBeenCalled();
  await click("查看主角模板原型");
  expect(document.querySelector('.wb2-modal [role="status"]')?.textContent).toContain("正在读取模板正文");
  const oldSignal = fixture.prototypeDetail.mock.calls[0][1] as AbortSignal;
  await click("填写拆书要求");
  expect(fixture.prototypeDetail).toHaveBeenCalledTimes(1);
  await click("查看配角模板原型");
  expect(oldSignal.aborted).toBe(true);
  await act(async () => finishOld({ name: "主角", content: "过期原型正文" }));
  expect(document.querySelector('.wb2-modal')?.textContent).toContain("当前原型正文");
  expect(document.querySelector('.wb2-modal')?.textContent).not.toContain("过期原型正文");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
});

it("ends a prototype timeout and retries after its detail is reopened", async () => {
  vi.useFakeTimers();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("正文读取超时")), ms);
    return controller.signal;
  });
  try {
    fixture.prototypes.mockResolvedValue([{ id: "prototype", name: "主角", role: "人物", tags: [], description: "短卡片简介", assetId: "1" }]);
    fixture.prototypeDetail.mockImplementationOnce((_slug, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })).mockResolvedValue({ name: "主角", content: "重试后的原型正文" });
    await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="prototype-timeout" /></UiShellContext.Provider></I18nProvider>));
    await click("查看主角模板原型");
    expect(timeout).toHaveBeenCalledWith(8000);
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(document.querySelector('.wb2-modal [role="status"]')).toBeNull();
    expect(document.querySelector('.wb2-modal [role="alert"]')?.textContent).toBe("正文读取超时");
    await act(async () => document.querySelector<HTMLButtonElement>('.wb2-modal-x')!.click());
    await click("查看主角模板原型");
    expect(document.querySelector('.wb2-modal')?.textContent).toContain("重试后的原型正文");
    expect(document.querySelector('.wb2-modal [role="alert"]')).toBeNull();
    expect(fixture.prototypeDetail).toHaveBeenCalledTimes(2);
  } finally { timeout.mockRestore(); vi.useRealTimers(); }
});

it("shows the predefined task reward instead of a free-price badge and opens its claim dialog", async () => {
  fixture.catalog.mockResolvedValue({ authors: [{ name: "我吃西红柿", books: [{ slug: "panlong", title: "盘龙", assetId: "103",
    tags: [], visibility: "public", priceYuan: 0, bountyYuan: 5, deconstructionStatus: "preset" }] }] });
  await click("天王模板");
  const cover = host.querySelector(".home-template-cover")!;
  expect(cover.textContent).toContain("奖赏¥5");
  expect(cover.textContent).toContain("待认领");
  expect(cover.textContent).not.toContain("免费");
  await click("去拆书");
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')!;
  expect(dialog.textContent).toContain("《盘龙》拆书任务");
  expect(dialog.textContent).toContain("余额奖励 · 全书仅一份");
  expect(dialog.textContent).toContain("第一个拆完并公开这本书的用户独得");
  expect([...dialog.querySelectorAll("button")].find(button => button.textContent === "上传并开始拆书")?.disabled).toBe(true);
  await click("取消");
  expect(document.querySelector("dialog")).toBeNull();
  expect(host.querySelectorAll(".home-template-card")).toHaveLength(1);
  expect(fixture.send).not.toHaveBeenCalled();
  expect(fixture.unlock).not.toHaveBeenCalled();
});

it("keeps pending catalog books on the desktop home and prepares the existing claim flow from their readable detail", async () => {
  fixture.query = "";
  fixture.catalog.mockResolvedValue({ authors: [{ name: "真实作者", books: [{ slug: "pending-home", title: "待拆的真书", assetId: "103",
    tags: ["仙侠"], shortDescription: "目录里的真实简介", visibility: "public", bountyYuan: 5, canUse: false, deconstructionStatus: "preset" }] }] });
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="pending-home" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.dh-tpl')?.textContent).toContain("待拆的真书");
  expect(host.querySelector('.dh-tpl-status')?.textContent).toContain("待拆书");
  expect(host.querySelector<HTMLButtonElement>('.dh-tpl-action')!.disabled).toBe(false);
  await click("填写拆书要求");
  await click("查看《待拆的真书》模板");
  const detail = document.querySelector('.desk-template-detail')!;
  expect(detail.textContent).toContain("真实作者");
  expect(detail.textContent).toContain("目录里的真实简介");
  expect([...detail.querySelectorAll<HTMLButtonElement>('.desk-template-detail-tabs button')].slice(1).every(button => button.disabled)).toBe(true);
  expect(fixture.assets).not.toHaveBeenCalled();
  expect(fixture.graph).not.toHaveBeenCalled();
  await act(async () => detail.querySelector<HTMLButtonElement>('.desk-template-detail-actions button')!.click());
  expect(document.querySelector('.desk-template-detail')).toBeNull();
  expect(document.querySelector('dialog[open]')?.textContent).toContain("《待拆的真书》拆书任务");
  await click("取消");
  expect(host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')?.value).toBe("重点拆人物关系");
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  expect(fixture.send).not.toHaveBeenCalled();
  expect(fixture.unlock).not.toHaveBeenCalled();
});

it.each([['in_progress', '查看进度'], ['failed', '查看失败原因']] as const)("routes %s homepage books to the existing workflow instead of source selection", async (status, label) => {
  fixture.query = "";
  fixture.catalog.mockResolvedValue({ authors: [{ name: "作者", books: [{ slug: "ongoing-home", title: "未完成的书", tags: [], canUse: false, deconstructionStatus: status }] }] });
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key={status} /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.dh-tpl-action')?.textContent).toContain(label);
  await act(async () => host.querySelector<HTMLButtonElement>('.dh-tpl-action')!.click());
  expect(fixture.navigate).toHaveBeenCalledWith('/deconstruction/ongoing-home');
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  expect(fixture.send).not.toHaveBeenCalled();
});

it("prioritizes usable books while retaining pending recommendations and removing the old graph when switched", async () => {
  fixture.query = "";
  fixture.catalog.mockResolvedValue({ authors: [{ name: "作者", books: [
    { slug: "pending-cover", title: "待拆有封面", coverUrl: '/cover.png', tags: [], canUse: false, deconstructionStatus: "preset" },
    { slug: "ready-home", title: "已拆无封面", tags: [], canUse: true, deconstructionStatus: "ready" },
  ] }] });
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="priority-home" /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('.dh-tpl-title')?.textContent).toBe("已拆无封面");
  const graphReads = fixture.graph.mock.calls.length, assetReads = fixture.assets.mock.calls.length;
  await click("换一本模板");
  expect(host.querySelector('.dh-tpl-title')?.textContent).toBe("待拆有封面");
  expect(fixture.graph).toHaveBeenCalledTimes(graphReads);
  expect(fixture.assets).toHaveBeenCalledTimes(assetReads);
  expect(fixture.useTemplate).not.toHaveBeenCalled();
});

it("keeps the catalog and draft through unlock failures and requires confirmation of a changed price", async () => {
  vi.stubGlobal("scrollTo", vi.fn());
  fixture.catalog.mockResolvedValue({ authors: [{ name: "拆书模板", books: [{ slug: "cloud:paid", title: "付费母本", assetId: "12",
    graphId: "cloud:paid", visibility: "public", priceYuan: 1, unlocked: false, canUse: true, deconstructionStatus: "ready" }] }] });
  await click("填写拆书要求"); await click("天王模板"); await click("去二创");
  await act(async () => document.querySelector<HTMLInputElement>('input[value="novel"]')!.click());
  await click("进入工作台");
  // 付费母本先弹解锁窗：useBook 在解锁闸早退，浏览页不动、草稿仍在内存。
  expect(document.querySelector('dialog[open]')?.getAttribute("aria-label")).toBe("购买公开模板");
  expect(fixture.useTemplate).not.toHaveBeenCalled(); expect(fixture.unlock).not.toHaveBeenCalled();
  fixture.unlock.mockRejectedValueOnce(new Error("解锁暂时失败"));
  await click("支付 1.00 元解锁");
  expect(document.querySelector("dialog")?.textContent).toContain("解锁暂时失败");
  expect(host.querySelectorAll(".home-template-card")).toHaveLength(1);
  fixture.unlock.mockRejectedValueOnce(new ApiError(409, "价格已更新，请重新确认。", "PRICE_CHANGED", { error: { code: "PRICE_CHANGED", unlock: {
    assetId: "12", slug: "private", graphId: "cloud:paid", title: "付费母本", author: null, words: null, entities: null,
    eligible: true, reason: "ok", priceYuan: 2, tierLabel: "",
  } } }));
  await click("支付 1.00 元解锁");
  expect(fixture.unlock).toHaveBeenCalledTimes(2);
  expect(document.querySelector("dialog")?.textContent).toContain("支付 2.00 元解锁");
  fixture.useTemplate.mockResolvedValue({ title: "付费母本", graphId: "paid", skillId: "novel-source-paid" });
  await click("支付 2.00 元解锁");
  expect(fixture.useTemplate).toHaveBeenCalledWith("cloud:paid", true);
  expect(fixture.unlock).toHaveBeenLastCalledWith("cloud:paid", 2, "12");
  expect(document.querySelector("dialog")).toBeNull();
  expect(fixture.navigate.mock.calls.at(-1)![0]).toBe("/workbench");
  expect(fixture.navigate.mock.calls.at(-1)![1].state.initialInput.text).toContain("重点拆人物关系");
  expect(fixture.navigate.mock.calls.at(-1)![1].state.initialInput.summoned.caps).toEqual([
    expect.objectContaining({ ref: { kind: "cloud-template", id: "cloud:paid" }, label: "《付费母本》专家团" }),
  ]);
});


it("refreshes an explicit source while keeping deconstruction form, files and typed instructions", async () => {
  await click("添加测试小说"); await click("填写拆书要求"); await click("拆书入库");
  for (const label of ["天王分身", "天王流派", "天魔脑洞"]) {
    await click(label);
    expect(host.querySelector<HTMLSelectElement>('[aria-label="创作方式"]')?.value).toBe("decon");
    expect(host.querySelector('output')?.textContent).toBe("重点拆人物关系");
    expect(host.textContent).toContain(fixture.file.filename);
    expect(fixture.send).not.toHaveBeenCalled();
  }
  const query = fixture.query;
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage key="refreshed-resource" /></UiShellContext.Provider></I18nProvider>));
  expect(fixture.query).toBe(query);
  expect(host.querySelector('.ch-tab[data-tab="hot"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelector<HTMLSelectElement>('[aria-label="创作方式"]')?.value).toBe("decon");
});


it("adds selected inspiration to typed work and keeps its source ID in the creation handoff", async () => {
  // 先在创作台（agent 态）备好草稿与附件，再进脑洞浏览页点灵感：
  // 点灵感经 exitBrowseToComposer 回创作台，种子追加进输入框。
  await click("填写拆书要求"); await click("添加测试小说");
  fixture.query = "tianmo=hot";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  await click("选择测试脑洞");
  fixture.query = ""; // 脑洞经 exitBrowseToComposer 回创作台（Router 应用导航）
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  expect(host.querySelector('output')?.textContent).toBe("重点拆人物关系\n\n选择的故事素材");
  expect(host.textContent).toContain(fixture.file.filename);
  await click("长篇小说"); await click("开始创作");
  expect(fixture.send).not.toHaveBeenCalled();
  expect(fixture.navigate).toHaveBeenCalledWith("/workbench", expect.objectContaining({ state: expect.objectContaining({ brainstormCardId: "source-card" }) }));
});

it("opens the ¥1 genre task as authoring, retaining existing input and attachments", async () => {
  fixture.data.genres = [{ id: "apocalypse-farming", name: "末日种田流", status: "not_started", bountyYuan: 1, bountyAssetId: "123" }];
  await click("添加测试小说"); await click("填写拆书要求"); await click("天王流派");
  expect(host.textContent).toContain("奖赏¥1");
  await click("查看末日种田流详情");
  expect(document.querySelector('.wb2-modal')?.textContent).toContain("虚位以待");
  await click("参与征稿 · 末日种田流");
  fixture.query = "";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  const value = host.querySelector<HTMLTextAreaElement>('[aria-label="创作输入"]')!.value;
  expect(value).toContain("重点拆人物关系"); expect(value).toContain("参与「末日种田流」流派征稿");
  expect(value).toContain("征稿任务编号 123");
  expect(value).not.toContain("bountyAssetId"); expect(host.textContent).toContain(fixture.file.filename);
  await click("发送");
  expect(fixture.send.mock.calls[0][3]).toBe("coding");
  expect(fixture.send.mock.calls[0][1].summoned.caps).toEqual([]);
});

it("pins a completed contributed genre version without a generic genre fallback", async () => {
  fixture.data.genres = [{ id: "resource-genre", name: "定稿流派", status: "ready", assetId: "123", resourceVersion: 2 }];
  await click("天王流派"); await click("查看定稿流派详情");
  await click("用这个流派创作 · 定稿流派");
  fixture.query = "";
  await act(async () => root.render(<I18nProvider><UiShellContext.Provider value="desktop"><CreateHomePage /></UiShellContext.Provider></I18nProvider>));
  await click("长篇小说"); await click("开始创作");
  expect(fixture.navigate.mock.calls.at(-1)![1].state.initialInput.summoned.caps).toEqual([
    expect.objectContaining({ ref: { kind: "template-resource", id: "template-resource:123:2" } }),
  ]);
});


it("requests only summary cards for placeholder titles and leaves unused Tianmo resources lazy", async () => {
  expect(fetchBrainstormCardPage).toHaveBeenCalledWith(12, { summary: true });
  expect(fetchHotboards).not.toHaveBeenCalled();
  expect(fetchScanPlatforms).not.toHaveBeenCalled();
  expect(fetchModelEvalReports).not.toHaveBeenCalled();
});

it.each(["novel", "film", "assets"])("confirms the shared template list before navigating to %s", async action => {
  fixture.useTemplate.mockResolvedValue({ title: "已有模板小说", graphId: "mother-graph", skillId: "novel-source-mother-revision" });
  await click("添加测试小说");
  const model = {service:"chosen-service",serviceLabel:"服务",id:"chosen-model",name:"模型"};
  writeModelChoice(model);
  await click("天王模板"); await click("去二创");
  expect(document.querySelectorAll('.template-book-action')).toHaveLength(3);
  expect(fixture.useTemplate).not.toHaveBeenCalled();
  await act(async () => document.querySelector<HTMLInputElement>(`input[value="${action}"]`)!.click());
  await click(action === "assets" ? "查看拆书资产" : "进入工作台");
  if (action === "assets") {
    expect(fixture.navigate).toHaveBeenCalledWith("/deconstruction/matched-book");
    expect(fixture.useTemplate).not.toHaveBeenCalled();
  } else {
    const path = action === "film" ? "/film" : "/workbench";
    expect(fixture.navigate).toHaveBeenCalledWith(path, expect.objectContaining({ state: expect.objectContaining({ initialInput: expect.objectContaining({ model, files: [fixture.file], summoned: expect.objectContaining({ skills: [expect.objectContaining({ sourceGraphId: "mother-graph" })] }) }) }) }));
  }
  expect(fixture.send).not.toHaveBeenCalled();
});
