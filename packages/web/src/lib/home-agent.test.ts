import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sendHomeAgent } from "./home-agent";
import { GeneralAgentDraft } from "./general-agent-draft";
import { EMPTY_SUMMON } from "../types/composer";

const api = vi.hoisted(() => ({ upload: vi.fn(), send: vi.fn(), skills: vi.fn(async (): Promise<{ id: string; assetId: string; title: string; version: number }[]> => []), model: vi.fn(async () => ({ service: "db-service", id: "db-model" })) }));
const choice = vi.hoisted(() => ({thinking:null as boolean | null}));
vi.mock("./model-choice",()=>({readThinkingChoice:()=>choice.thinking}));
// general-agent-draft 从 ./api 导入 ApiError 做 throw/instanceof，mock 必须提供同名类。
// vi.mock 工厂会被提升到文件顶部，class 声明不提升——必须放进 vi.hoisted。
const { ApiError } = vi.hoisted(() => ({
  ApiError: class ApiError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); this.name = "ApiError"; } },
}));
vi.mock("./api", () => ({ fetchRequestModel: api.model, ApiError }));
vi.mock("./auth-storage", () => ({ readAuth: () => ({ userId: "owner", token: "test" }) }));
vi.mock("./general-agent-api", () => ({
  createGeneralSession: async () => ({ sessionId: "book-session" }),
  uploadGeneralAttachment: (...args: unknown[]) => api.upload(...args),
  sendGeneralMessage: (...args: unknown[]) => api.send(...args),
  fetchGeneralSkills: api.skills, answerGeneralQuestion: vi.fn(),
}));
beforeEach(() => {api.send.mockClear();choice.thinking=null;});
afterEach(() => vi.unstubAllGlobals());

it("retries the same uncertain message without creating another request", async () => {
  const pending = { parts: [{ type: "text", text: "继续写长篇，请先确认" }] };
  const send = vi.fn().mockResolvedValue({ sessionId: "existing", runId: "same" });
  const draft = { getSnapshot: () => ({ pending }), send } as unknown as GeneralAgentDraft;
  await expect(sendHomeAgent(draft, { text: "新想法", files: [], summoned: EMPTY_SUMMON, model: null }, "guided", "fast"))
    .resolves.toEqual({ sessionId: "existing", runId: "same" });
  expect(send).toHaveBeenCalledWith(pending);
});

it.each(["guided", "conversation", "film", "short"] as const)("does not bind general tasks to the %s home form", async mode => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  api.send.mockResolvedValue({ runId: "general-run" });
  const draft = new GeneralAgentDraft(null, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  await sendHomeAgent(draft, { text: "创建一个技能", files: [], summoned: EMPTY_SUMMON,
    model: { service: "chosen-service", id: "chosen-model", name: "模型", serviceLabel: "服务" } }, mode, "coding");
  expect(api.send.mock.calls.at(-1)?.[0]).toMatchObject({ creationStrategy: "coding", parts: [{ type: "text", text: "创建一个技能" }] });
  expect(api.send.mock.calls.at(-1)?.[0].creationMode).toBeUndefined();
});
it("sends a short-story conversation with the chosen model and without a novel creation mode",async () => {
  vi.stubGlobal("window", { location:{ href:"https://skoob.cc/create" } }); api.send.mockResolvedValue({ runId:"short-chat" });
  const draft=new GeneralAgentDraft(null,{ getItem:()=>null,setItem:()=>{},removeItem:()=>{} });
  await sendHomeAgent(draft,{ text:"写一篇短篇",files:[],summoned:EMPTY_SUMMON,model:{ service:"chosen",id:"model",name:"模型",serviceLabel:"服务" } },"short","fast");
  expect(api.send.mock.calls.at(-1)?.[0]).toMatchObject({ model:{ service:"chosen",model:"model" },parts:[{ type:"text",text:"写一篇短篇" }] });
  expect(api.send.mock.calls.at(-1)?.[0].creationMode).toBeUndefined();
});
it.each([true,false,null])("keeps the original thinking choice %s when the homepage hands off a conversation",async thinking=>{
  vi.stubGlobal("window",{location:{href:"https://skoob.cc/create"}});choice.thinking=thinking;api.send.mockResolvedValue({runId:"same-model"});
  const draft=new GeneralAgentDraft(null,{getItem:()=>null,setItem:()=>{},removeItem:()=>{}});
  await sendHomeAgent(draft,{text:"保留本次模型设置",files:[],summoned:EMPTY_SUMMON,model:{service:"chosen",id:"chosen-model",name:"模型",serviceLabel:"服务"}},"guided","fast");
  const sent=api.send.mock.calls.at(-1)?.[0];
  expect(sent).toHaveProperty("thinking",thinking !== false);
});
it.each(["base64", "percent"])("uploads the original %s book bytes under production CSP with the chosen model", async encoding => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  // Keep Blob and the constructed File in the same realm under jsdom.
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("File", NodeFile);
  const fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
  vi.stubGlobal("fetch", fetch);
  api.upload.mockClear();
  const text = "第一章 雨桥\n暗号是北岸九灯。";
  api.upload.mockImplementation(async (_session, _upload, file: File) => {
    expect(await file.text()).toBe(text);
    expect(file.size).toBe(new TextEncoder().encode(text).length);
    expect(file.name).toBe("我的小说.txt");
    return { id: "stored-original", revision: 1 };
  });
  api.send.mockResolvedValue({ runId: "deconstruction-run" });
  const store = new Map<string, string>();
  const draft = new GeneralAgentDraft(null, { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); }, removeItem: key => { store.delete(key); } });
  const result = await sendHomeAgent(draft, {
    text: "请对本次上传的书籍进行拆书。", summoned: EMPTY_SUMMON,
    files: [{ id: "local-file", filename: "我的小说.txt", mediaType: "text/plain", size: new TextEncoder().encode(text).length, deconstructable: true, dataUrl: encoding === "base64" ? `data:text/plain;base64,${Buffer.from(text).toString("base64")}` : `data:text/plain;charset=utf-8,${encodeURIComponent(text)}` }],
    model: { service: "selected-service", id: "selected-model", name: "所选模型", serviceLabel: "所选服务" },
  }, "guided", "fast");
  expect(result).toEqual({ sessionId: "book-session", runId: "deconstruction-run" });
  expect(api.upload).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(api.send.mock.calls[0][0]).toMatchObject({
    model: { service: "selected-service", model: "selected-model" },
    parts: [{ type: "text", text: "请对本次上传的书籍进行拆书。" }, { type: "resource", ref: { kind: "attachment", id: "stored-original", revision: 1 } }],
  });
});

it("sends a mother book as one team reference without checking a separate Skill subscription", async () => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  api.skills.mockClear(); api.send.mockResolvedValue({ runId: "mother-run" });
  const draft = new GeneralAgentDraft(null, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  await sendHomeAgent(draft, { text: "学母本写一段", files: [], model: null,
    summoned: { skills: [{ id: "novel-source-mother", name: "母本", assetId: "3695", sourceGraphId: "mother-graph" }], agents: [],
      caps: [{ ref: { kind: "book-team", id: "mother-graph" }, label: "母本专家团" }] },
  }, "guided", "fast");
  expect(api.skills).not.toHaveBeenCalled();
  expect(api.send.mock.calls.at(-1)?.[0]).toMatchObject({ selectedSkillAssetIds: ["3695"], capabilityRefs: [{ kind: "book-team", id: "mother-graph" }] });
});

it("reads the current database default when the window has no explicit selection", async () => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  api.send.mockResolvedValue({ runId: "new-run" });
  const draft = new GeneralAgentDraft(null, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  await sendHomeAgent(draft, { text: "写一个故事", files: [], summoned: EMPTY_SUMMON, model: null }, "guided", "fast");
  expect(api.model).toHaveBeenCalled();
  expect(api.send.mock.calls.at(-1)?.[0].model).toEqual({ service: "db-service", model: "db-model" });
});

it("sends a summoned writing advisor as its existing skill asset and version, without inventing a character", async () => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  api.skills.mockResolvedValueOnce([{ id: "strategist-romance", assetId: "42", title: "狗头军师", version: 3 }]);
  api.send.mockResolvedValue({ runId: "advisor-run" });
  const draft = new GeneralAgentDraft(null, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  await sendHomeAgent(draft, { text: "帮我设计感情线", files: [], model: null,
    summoned: { skills: [{ id: "strategist-romance", name: "狗头军师" }], agents: [], caps: [] },
  }, "guided", "fast");
  expect(api.send.mock.calls.at(-1)?.[0]).toMatchObject({ selectedSkillAssetIds: ["42"], selectedSkillVersions: { "42": 3 }, selectedAgentAssetIds: [],
    parts: [{ type: "text", text: "帮我设计感情线" }] });
});

 it("uses the selected asset and version when different owners reuse a slug", async () => {
  vi.stubGlobal("window", { location: { href: "https://skoob.cc/create" } });
  api.skills.mockResolvedValueOnce([{ id: "coach", assetId: "42", title: "专家", version: 4 }, { id: "coach", assetId: "43", title: "专家", version: 8 }]);
  api.send.mockResolvedValue({ runId: "pinned-run" });
  const draft = new GeneralAgentDraft(null, { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  await sendHomeAgent(draft, { text: "使用所选版本", files: [], model: null,
    summoned: { skills: [{ id: "coach", assetId: "43", version: 7, name: "专家" }], agents: [], caps: [] } }, "guided", "fast");
  expect(api.send.mock.calls.at(-1)?.[0]).toMatchObject({ selectedSkillAssetIds: ["43"], selectedSkillVersions: { "43": 7 } });
});
