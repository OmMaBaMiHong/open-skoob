import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, createModels, getCurrentSystemPrompt, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import { Harness, createRegistry, createSession, defineDoc, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runChapterWritingSession, type ChapterWritingSessionOptions } from "../agents/chapter-writing-session.js";
import { parseChapterChanges } from "../agents/chapter-changes.js";
import { PostgresDurableStorage } from "../agent/runtime/durable-storage.js";
import { getBookPersistence, __resetBookPersistence } from "../state/book-persistence.js";

const pool = new Pool({ connectionString: process.env.SKOOB_DATABASE_URL });
afterAll(() => pool.end());
beforeEach(() => __resetBookPersistence());
const model: Model<Api> = { id: "fixture", provider: "fixture", name: "Fixture", api: "openai-completions", baseUrl: "http://unused.invalid", input: ["text"], reasoning: false, contextWindow: 100000, maxTokens: 4000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const call = (name: string, args: Record<string, unknown> = {}, id = randomUUID()): Pick<AssistantMessage, "content" | "stopReason"> => ({ stopReason: "toolUse", content: [{ type: "toolCall", id, name, arguments: args }] });
function fixture(answers: Array<Pick<AssistantMessage, "content" | "stopReason">>) {
  const requests: Parameters<StreamFn>[1][] = [];
  const stream: StreamFn = (_model, transcript) => {
    requests.push(structuredClone(transcript));
    const answer = answers.shift();
    const message: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
      timestamp: Date.now(), usage, ...(answer ?? { content: [], stopReason: "error", errorMessage: "fixture exhausted" }) };
    const result = createAssistantMessageEventStream();
    queueMicrotask(() => { result.push({ type: "start", partial: message });
      if (message.stopReason === "error") result.push({ type: "error", reason: "error", error: message });
      else result.push({ type: "done", reason: message.stopReason as "stop" | "toolUse" | "length", message });
      result.end(message); });
    return result;
  };
  return { requests, stream };
}
function setup(stream: StreamFn): ChapterWritingSessionOptions {
  const scope = `chapter-test:${randomUUID()}`;
  return { context: { client: { _piModel: model, defaults: { temperature: 1, maxTokens: 4000 } } as never, model: model.id, projectRoot: "/tmp" },
    bookId: "chapter-test", chapterNumber: 2, language: "zh", targetLength: 2000,
    instructions: "遵循作者要求，保留第一章事实。", materials: "写第二章。", maxTokens: 4000, temperature: 1,
    signal: new AbortController().signal, identity: scope, attempt: 1, stream,
    openStorage: () => PostgresDurableStorage.open(pool, scope),
    check: vi.fn().mockResolvedValue({ issues: [] }), normalize: vi.fn(async content => ({ content, applied: false })),
  };
}
it("automatically saves an ordinary assistant chapter and ends without a storage-tool turn", async () => {
  const prose = "# 第二章\n普通正文输出由程序保存。";
  const f = fixture([{ content: [{ type: "text", text: prose }], stopReason: "stop" }]);
  const config = setup(f.stream);
  const output = await runChapterWritingSession(config);
  expect(output.content).toBe(prose);
  expect(f.requests).toHaveLength(1);
  expect(config.check).not.toHaveBeenCalled();
  expect(config.normalize).not.toHaveBeenCalled();
  const replay = fixture([]);
  expect((await runChapterWritingSession({ ...config, stream: replay.stream, attempt: 2 })).content).toBe(prose);
  expect(replay.requests).toHaveLength(0);
});

it("saves a short chapter unchanged without asking the model to extend it", async () => {
  const prose = "# 第二章\n" + "灯".repeat(1500);
  const f = fixture([{ content: [{ type: "text", text: prose }], stopReason: "stop" }]);
  const output = await runChapterWritingSession(setup(f.stream));
  expect(output.content).toBe(prose);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]?.tools?.map(tool => tool.name)).not.toEqual(expect.arrayContaining(["save_draft", "append_draft", "edit_draft", "finish_chapter", "check_draft", "normalize_length"]));
  expect(getCurrentSystemPrompt(f.requests[0]!.messages)).toContain("2000 字左右");
});

const text = (value: string): Pick<AssistantMessage,"content"|"stopReason"> => ({stopReason:"stop",content:[{type:"text",text:value}]});
const placeholderChanges = '<CHAPTER_CHANGES_JSON>...</CHAPTER_CHANGES_JSON>';

it.each([
  "",
  '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":</CHAPTER_CHANGES_JSON>',
  '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"新地点"}}}</CHAPTER_CHANGES_JSON>',
])("delivers the new chapter without another model call when regenerated with changes %s", async changes => {
  const prose = "# 第二章\n这次她把信送出了城。\n";
  const f = fixture([text(prose + changes)]);
  const result = await runChapterWritingSession({ ...setup(f.stream), skipFormatRepair: true });
  expect(result.content).toBe(prose + changes);
  expect(f.requests).toHaveLength(1);
});

it("accepts real changes when a repair response echoes the old format example", async () => {
  const prose = "# 第二章\n姐姐说：等一等...\n";
  const broken = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":</CHAPTER_CHANGES_JSON>';
  const changes = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"chapterSummary":{"events":"等一等..."}}}</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + broken), text(placeholderChanges + changes + placeholderChanges)]);
  const recovered = await runChapterWritingSession(setup(f.stream));
  expect(recovered.content).toBe(prose + changes);
  expect(f.requests).toHaveLength(2);
  expect(getCurrentSystemPrompt(f.requests[1]!.messages)).not.toContain(placeholderChanges);
});

it("keeps the actual malformed changes available when a repair returns only a placeholder", async () => {
  const prose = "# 第二章\n姐姐关上了门。\n";
  const broken = '<CHAPTER_CHANGES_JSON>{"events":["关门",</CHAPTER_CHANGES_JSON>';
  const changes = '<CHAPTER_CHANGES_JSON>{"events":["关门"]}</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + broken), text(placeholderChanges), text(changes)]);
  const recovered = await runChapterWritingSession(setup(f.stream));
  expect(recovered.content).toBe(prose + changes);
  expect(f.requests).toHaveLength(3);
  expect(getCurrentSystemPrompt(f.requests[2]!.messages)).toContain(broken);
  expect(getCurrentSystemPrompt(f.requests[2]!.messages)).not.toContain(placeholderChanges);
});

it("corrects a placeholder-only response using the saved prose", async () => {
  const prose = "# 第二章\n姐姐关上了门。\n";
  const changes = '<CHAPTER_CHANGES_JSON>{"events":["关门"]}</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + placeholderChanges), text(changes)]);
  const recovered = await runChapterWritingSession(setup(f.stream));
  expect(recovered.content).toBe(prose + changes);
  expect(f.requests).toHaveLength(2);
  expect(getCurrentSystemPrompt(f.requests[1]!.messages)).toContain("根据已保存正文");
  expect(getCurrentSystemPrompt(f.requests[1]!.messages)).not.toContain(placeholderChanges);
});

it("repairs a genuine malformed block alongside valid changes and a placeholder", async () => {
  const prose = "# 第二章\n姐姐在院子里关上了门。\n";
  const location = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子"}}}</CHAPTER_CHANGES_JSON>';
  const broken = '<CHAPTER_CHANGES_JSON>{"events":["关门",</CHAPTER_CHANGES_JSON>';
  const repaired = '<CHAPTER_CHANGES_JSON>{"events":["关门"]}</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + location + placeholderChanges + broken), text(repaired)]);
  const recovered = await runChapterWritingSession(setup(f.stream));
  expect(recovered.content).toBe(prose + location + repaired);
  expect(f.requests).toHaveLength(2);
});

it("closes an explicitly delimited JSON object locally before paying for a repair", async () => {
  const prose = "# 第二章\n姐姐在院子里关上了门。\n";
  const data = '{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子"},"profiles":[{"ref":"new:姐姐","fields":{"bio":"姐姐关上了门"},"evidence":[{"field":"bio","quote":"关上了门"}]}],"relations":[]}';
  const start = "<CHAPTER_CHANGES_JSON>";
  const end = "</CHAPTER_CHANGES_JSON>";
  const f = fixture([text(prose + start + data + end)]);
  const recovered = await runChapterWritingSession(setup(f.stream));
  expect(recovered.content).toBe(prose + start + data + "}" + end);
  expect(parseChapterChanges(recovered.content, { chapterNumber: 2, profiles: [] })).toMatchObject({
    runtimeStateDelta: { chapter: 2, currentStatePatch: { currentLocation: "院子" } },
    relations: [], profileChanges: [{ name: "姐姐", fields: { bio: "姐姐关上了门" } }], warnings: [],
  });
  expect(f.requests).toHaveLength(1);
});

it("delivers saved prose for review after three metadata repairs while keeping the raw pending fields", async () => {
  const prose = "# 第二章\n原正文必须保留。";
  const broken = '<CHAPTER_CHANGES_JSON>{"broken":</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + broken), ...Array.from({length: 6}, () => text(broken))]);
  const config = setup(f.stream);
  const result = await runChapterWritingSession(config);
  expect(result.content).toBe(prose + broken);
  expect(parseChapterChanges(result.content, { chapterNumber: 2, profiles: [] }).warnings).not.toHaveLength(0);
  expect(f.requests).toHaveLength(4);
  const retry = fixture([]);
  const reopened = await runChapterWritingSession({ ...config, attempt: 2, stream: retry.stream });
  expect(reopened.content).toBe(result.content);
  expect(retry.requests).toHaveLength(0);

  const repairedChanges = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2},"profiles":[],"relations":[]}</CHAPTER_CHANGES_JSON>';
  const syncRetry = fixture([text(repairedChanges)]);
  const synced = await runChapterWritingSession({ ...config, attempt: 2, repairPendingMetadata: true, stream: syncRetry.stream });
  expect(synced.content).toBe(prose + repairedChanges);
  expect(parseChapterChanges(synced.content, { chapterNumber: 2, profiles: [] }).warnings).toEqual([]);
  expect(syncRetry.requests).toHaveLength(1);
});

it("lets the Agent correct ordinary source errors within the correction budget",async()=>{
  await getBookPersistence().putFile("chapter-test","chapters/0001.md","已确认：姐姐保管钥匙。");
  const f=fixture([...Array.from({length:2},()=>call("read_book_file",{path:"missing.md"})),call("read_book_file",{path:"chapters/0001.md"}),text("# 第二章\n姐姐保管钥匙。")]);
  const config=setup(f.stream),result=await runChapterWritingSession(config);
  expect(result.content).toBe("# 第二章\n姐姐保管钥匙。");
  expect(f.requests).toHaveLength(4);
  expect(result.usage.tokens).toBe(8);
  expect(JSON.stringify(f.requests)).toContain("资料不存在");
  expect(config.check).not.toHaveBeenCalled();expect(config.normalize).not.toHaveBeenCalled();
  expect(await getBookPersistence().readFile("chapter-test","chapters/0001.md")).toBe("已确认：姐姐保管钥匙。");
});

it("keeps tool-mixed explanations and thinking out of the delivered chapter",async()=>{
  await getBookPersistence().putFile("chapter-test","facts.md","钥匙在姐姐手里。");
  const f=fixture([{stopReason:"toolUse",content:[{type:"thinking",thinking:"内部思考"},{type:"text",text:"我先读取资料。"},{type:"toolCall",id:"read-source",name:"read_book_file",arguments:{path:"facts.md"}}]},text("# 第二章\n姐姐握紧钥匙。")]);
  const onStageText=vi.fn();
  const result=await runChapterWritingSession({...setup(f.stream),context:{...setup(f.stream).context,onStageText}});
  expect(result.content).toBe("# 第二章\n姐姐握紧钥匙。");
  expect(onStageText.mock.calls.map(([event])=>event.text??"").join("")).not.toContain("我先读取");
  expect(onStageText.mock.calls.map(([event])=>event.text??"").join("")).not.toContain("内部思考");
});

it("propagates storage failure without another paid model and reuses the durable response",async()=>{
  const f=fixture([text("# 第二章\n已付费正文。")]),config=setup(f.stream);
  await expect(runChapterWritingSession({...config,context:{...config.context,onStageText:async event=>{if(event.phase==="complete")throw new Error("object storage failed");}}})).rejects.toThrow("object storage failed");
  expect(f.requests).toHaveLength(1);
  const replay=fixture([]);
  expect((await runChapterWritingSession({...config,stream:replay.stream,attempt:2})).content).toContain("已付费正文");
  expect(replay.requests).toHaveLength(0);
});

const LegacyDraft=defineDoc<{content:string;revision:number;complete:boolean;lastMutation:string;compaction:null}>({kind:"skoob.chapter-draft",version:1,scope:"conversation",history:"latest",fork:"current",initial:()=>({content:"",revision:0,complete:false,lastMutation:"",compaction:null})});

it("resumes an old checkpoint with real changes and a placeholder without a paid model call", async () => {
  const prose = "# 第二章\n已付费正文。\n";
  const changes = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子"}}}</CHAPTER_CHANGES_JSON>';
  const saved = prose + changes + placeholderChanges;
  const f = fixture([]);
  const config = setup(f.stream);
  const harness = await Harness.open(await config.openStorage!(), { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  await conversation.commit(async tx => {
    Object.assign(await tx.doc(LegacyDraft, conversation.id), {
      content: saved, revision: 4, outputContract: "assistant-v1",
      formatRepair: { original: saved, validMetadata: [changes], metadata: placeholderChanges, errors: ["Unexpected token '.'"], attempt: 1, corrections: 3 },
    });
  }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);

  expect((await runChapterWritingSession({ ...config, attempt: 2 })).content).toBe(prose + changes);
  expect(f.requests).toHaveLength(0);
  const replay = await config.openStorage!();
  try {
    const original = await createSession(replay).snapshot(LegacyDraft, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    expect(original?.content).toBe(saved);
  } finally {
    await replay.close(BACKGROUND_CONTEXT);
  }
});

it("resumes an old exhausted checkpoint through review with saved prose and an unresolved JSON block", async () => {
  const prose = "# 第二章\n已付费正文。\n";
  const broken = '<CHAPTER_CHANGES_JSON>{"profiles":[</CHAPTER_CHANGES_JSON>';
  const saved = prose + broken;
  const f = fixture([]);
  const config = setup(f.stream);
  const harness = await Harness.open(await config.openStorage!(), { models: createModels(), registry: createRegistry() }, BACKGROUND_CONTEXT);
  const conversation = await harness.root(BACKGROUND_CONTEXT);
  await conversation.commit(async tx => {
    Object.assign(await tx.doc(LegacyDraft, conversation.id), {
      content: saved, revision: 4, outputContract: "assistant-v1",
      formatRepair: { original: saved, validMetadata: [], metadata: broken, errors: ["Unfinished array"], attempt: 1, corrections: 3 },
    });
  }, BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);

  expect((await runChapterWritingSession({ ...config, attempt: 2 })).content).toBe(saved);
  expect(f.requests).toHaveLength(0);
});

async function legacy(config:ChapterWritingSessionOptions,complete:boolean,pendingAppend=false) {
  const harness=await Harness.open(await config.openStorage!(),{models:createModels(),registry:createRegistry()},BACKGROUND_CONTEXT);
  const conversation=await harness.root(BACKGROUND_CONTEXT);
  await conversation.commit(async tx=>{
    Object.assign(await tx.doc(LegacyDraft,conversation.id),{content:"# 第二章\n旧流程已付费正文。",revision:1,complete,lastMutation:"old-save"});
    const answer:AssistantMessage={role:"assistant",api:model.api,model:model.id,provider:model.provider,timestamp:Date.now(),usage,...call("save_draft",{content:"# 第二章\n旧流程已付费正文。"},"old-save")};
    await tx.appendEntry(conversation.id,{kind:"pi.assistant",data:{},model:[answer]});
    if(pendingAppend) await tx.appendEntry(conversation.id,{kind:"pi.assistant",data:{},model:[{...answer,...call("append_draft",{content:"未执行但已生成的后半段。"},"pending-append")} ]});
  },BACKGROUND_CONTEXT);
  await harness.close(BACKGROUND_CONTEXT);
}

it.each([false,true])("reuses an old durable saved draft without another save/finish model turn (complete=%s)",async complete=>{
  const f=fixture([]),config=setup(f.stream);await legacy(config,complete);
  expect((await runChapterWritingSession(config)).content).toBe("# 第二章\n旧流程已付费正文。");
  expect(f.requests).toHaveLength(0);
});

it("recovers the received content of an old pending draft mutation without repeating a paid request",async()=>{
  const f=fixture([]),config=setup(f.stream);await legacy(config,false,true);
  expect((await runChapterWritingSession(config)).content).toBe("# 第二章\n旧流程已付费正文。未执行但已生成的后半段。");
  expect(f.requests).toHaveLength(0);
});

it("keeps the saved chapter available for an author-requested new revision",async()=>{
  const f=fixture([call("read_draft"),text("# 第二章\n保留开场。父亲在门外。")]);
  const result=await runChapterWritingSession({...setup(f.stream),initialDraft:"# 第二章\n保留开场。旧章末"});
  expect(JSON.stringify(f.requests)).toContain("旧章末");
  expect(result.content).toBe("# 第二章\n保留开场。父亲在门外。");
});
