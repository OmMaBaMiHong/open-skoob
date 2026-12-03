import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { Type, createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, type AssistantMessage, type Model, type Api } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { runChapterWritingSession, type ChapterWritingSessionOptions } from "../agents/chapter-writing-session.js";
import { parseChapterChanges } from "../agents/chapter-changes.js";
import { PostgresRuntimeStateStore } from "../agent/runtime/state-store.js";
import { chapterDigest } from "../creation-loop/chapter-checkpoints.js";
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
    openStateStore: () => new PostgresRuntimeStateStore(pool),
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

it("delivers saved prose when the changes repair exhausts its output on thinking", async () => {
  const prose = "# 第二章\n已经生成的正文。";
  const broken = '<CHAPTER_CHANGES_JSON>{"broken":</CHAPTER_CHANGES_JSON>';
  const f = fixture([text(prose + broken), {
    stopReason: "length", content: [{ type: "thinking", thinking: "仍在分析章节变化" }],
  }]);
  const config = setup(f.stream);
  const onStageText = vi.fn();
  config.context.onStageText = onStageText;
  const result = await runChapterWritingSession(config);
  expect(result.content).toBe(prose + broken);
  expect(onStageText).toHaveBeenLastCalledWith(expect.objectContaining({
    phase: "complete", label: "正文已保存，部分章节变化待补", text: prose,
  }));
  expect(f.requests).toHaveLength(2);
  const replay = fixture([]);
  expect((await runChapterWritingSession({ ...config, stream: replay.stream, attempt: 2 })).content).toBe(result.content);
  expect(replay.requests).toHaveLength(0);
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

function chapterScope(config: ChapterWritingSessionOptions) {
  return JSON.stringify(["chapter-writing", config.bookId, config.chapterNumber, `book-skill:${chapterDigest(config.identity)}`]);
}

it("resumes an old checkpoint with real changes and a placeholder without a paid model call", async () => {
  const prose = "# 第二章\n已付费正文。\n";
  const changes = '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":{"chapter":2,"currentStatePatch":{"currentLocation":"院子"}}}</CHAPTER_CHANGES_JSON>';
  const saved = prose + changes + placeholderChanges;
  const f = fixture([]);
  const config = setup(f.stream);
  const store = new PostgresRuntimeStateStore(pool);
  await store.write(chapterScope(config), {
    content: saved, revision: 4, complete: false, lastMutation: "", compaction: null, outputContract: "assistant-v1",
    formatRepair: { original: saved, validMetadata: [changes], metadata: placeholderChanges, errors: ["Unexpected token '.'"], attempt: 1, corrections: 3 },
  });

  expect((await runChapterWritingSession({ ...config, attempt: 2 })).content).toBe(prose + changes);
  expect(f.requests).toHaveLength(0);
  const original = await store.read<{ content: string }>(chapterScope(config));
  expect(original?.content).toBe(saved);
});

it("resumes an old exhausted checkpoint through review with saved prose and an unresolved JSON block", async () => {
  const prose = "# 第二章\n已付费正文。\n";
  const broken = '<CHAPTER_CHANGES_JSON>{"profiles":[</CHAPTER_CHANGES_JSON>';
  const saved = prose + broken;
  const f = fixture([]);
  const config = setup(f.stream);
  const store = new PostgresRuntimeStateStore(pool);
  await store.write(chapterScope(config), {
    content: saved, revision: 4, complete: false, lastMutation: "", compaction: null, outputContract: "assistant-v1",
    formatRepair: { original: saved, validMetadata: [], metadata: broken, errors: ["Unfinished array"], attempt: 1, corrections: 3 },
  });

  expect((await runChapterWritingSession({ ...config, attempt: 2 })).content).toBe(saved);
  expect(f.requests).toHaveLength(0);
});

it.each([false,true])("reuses an old saved draft without another save/finish model turn (complete=%s)",async complete=>{
  const f=fixture([]),config=setup(f.stream);
  await new PostgresRuntimeStateStore(pool).write(chapterScope(config), {
    content: "# 第二章\n旧流程已付费正文。", revision: 1, complete, lastMutation: "old-save", compaction: null,
  });
  expect((await runChapterWritingSession(config)).content).toBe("# 第二章\n旧流程已付费正文。");
  expect(f.requests).toHaveLength(0);
});

it("keeps the saved chapter available for an author-requested new revision",async()=>{
  const f=fixture([call("read_draft"),text("# 第二章\n保留开场。父亲在门外。")]);
  const result=await runChapterWritingSession({...setup(f.stream),initialDraft:"# 第二章\n保留开场。旧章末"});
  expect(JSON.stringify(f.requests)).toContain("旧章末");
  expect(getCurrentTools(f.requests[0]!.messages).some(tool => tool.name === "read_draft")).toBe(true);
  expect(result.content).toBe("# 第二章\n保留开场。父亲在门外。");
});

it("requests prose directly from the indexed materials and advertises only existing drafts", async () => {
  const f = fixture([text("# 第二章\n她收起了信。")]);
  const config = setup(f.stream);
  const progress = vi.fn();
  const readers = ["read_skill_resource", "compose_context", "retrieve_source_reference"].map(name => ({
    name, label: name, description: name, parameters: Type.Object({}),
    execute: vi.fn().mockResolvedValue({ content: [], details: null }),
  }));
  const result = await runChapterWritingSession({ ...config, indexedBookMaterials: true, extraTools: readers,
    context: { ...config.context, onExecutionProgress: progress } });
  expect(f.requests).toHaveLength(1);
  const tools = getCurrentTools(f.requests[0]!.messages).map(tool => tool.name);
  expect(tools).toContain("read_skill_resource");
  for (const name of ["read_book_file", "compose_context", "retrieve_source_reference"]) expect(tools).not.toContain(name);
  expect(tools).not.toContain("read_draft");
  expect(tools).not.toContain("list_book_files");
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ message: "已请求写作模型，等待响应" }));
  expect(result.content).toBe("# 第二章\n她收起了信。");
});

it("reopens a previously paid native writing session through the original indexed scope on retry", async () => {
  const first = fixture([text("# 第二章\n升级前已经付费的正文。")]);
  const original = { ...setup(first.stream), openStateStore: undefined };
  await runChapterWritingSession(original);
  const replay = fixture([]);
  const legacyIdentity = vi.fn(async () => original.identity);
  const resumed = await runChapterWritingSession({ ...original, identity: randomUUID(), legacyIdentity,
    attempt: 2, indexedBookMaterials: true, stream: replay.stream });
  expect(legacyIdentity).toHaveBeenCalledOnce();
  expect(resumed.content).toBe("# 第二章\n升级前已经付费的正文。");
  expect(replay.requests).toHaveLength(0);
});

it("recovers only the same workflow generation against an unchanged formal chapter", async () => {
  const run = setup(fixture([]).stream);
  const workflow = randomUUID(), generation = workflow + ":initial";
  const first = workflow + ":chapter_write-2:1";
  const next = workflow + ":chapter_write-2:2";
  const checkpointScope = JSON.stringify(["chapter-writing", run.bookId, run.chapterNumber,
    ["workflow", generation, first, chapterDigest(null)]]);
  const savedProse = "# 第二章\n旧案的信封还封着。";
  await new PostgresRuntimeStateStore(pool).write(checkpointScope, {
    content: savedProse, revision: 1, complete: true, lastMutation: "assistant:1", compaction: null, outputContract: "assistant-v1",
  });
  const reopened = { ...run, workflowRequest: { generation, id: next }, priorRequestIds: [first], attempt: 2 };
  const replay = fixture([]);
  expect((await runChapterWritingSession({ ...reopened, stream: replay.stream })).content).toBe(savedProse);
  expect(replay.requests).toHaveLength(0);

  for (const change of [
    { workflowRequest: { generation: randomUUID(), id: next } },
    { workflowRequest: { generation, id: "other:chapter_write-2:1" }, priorRequestIds: [] },
    { initialDraft: "作者已修改正式稿。" },
    { bookId: run.bookId + "-other" },
    { chapterNumber: 3 },
  ]) {
    const fresh = fixture([text("按新指令写的正文。")]);
    const result = await runChapterWritingSession({ ...reopened, ...change, stream: fresh.stream });
    expect(fresh.requests).toHaveLength(1);
    expect(result.content).toBe("按新指令写的正文。");
  }
});

it("reports thinking without writing it and publishes the first prose before the response finishes", async () => {
  const wire = createAssistantMessageEventStream();
  const config = setup(() => wire);
  const phases: string[] = [];
  const deltas: string[] = [];
  const displayed: string[] = [];
  const thinking = Promise.withResolvers<void>();
  const visible = Promise.withResolvers<void>();
  const pending = runChapterWritingSession({ ...config, context: { ...config.context,
    onExecutionProgress: event => {
      phases.push(event.message);
    },
    onThinkingText: delta => {
      displayed.push(delta);
      thinking.resolve();
    },
    onStageText: event => {
      if (event.phase === "delta" && event.text) { deltas.push(event.text); visible.resolve(); }
    },
  } });
  const partial: AssistantMessage = { role: "assistant", api: model.api, model: model.id, provider: model.provider,
    timestamp: Date.now(), usage, content: [{ type: "thinking", thinking: "推理片段" }], stopReason: "pending" };
  wire.push({ type: "start", partial });
  wire.push({ type: "thinking_delta", contentIndex: 0, delta: "推理片段", partial: {...partial, content: [{type:"thinking", thinking:""}]} });
  await thinking.promise;
  expect(displayed).toEqual(["推理片段"]);
  expect(deltas).toEqual([]);
  const prose = "# 第二章\n门外响了一声。";
  const writing: AssistantMessage = { ...partial, content: [...partial.content, { type: "text", text: prose }] };
  wire.push({ type: "text_delta", contentIndex: 1, delta: prose, partial: writing });
  try {
    await visible.promise;
    expect(deltas.join("")).toBe(prose);
  } finally {
    const message: AssistantMessage = { ...writing, stopReason: "stop" };
    wire.push({ type: "done", reason: "stop", message });
    wire.end(message);
  }
  expect((await pending).content).toBe(prose);
  expect(displayed.join("")).toBe("推理片段");
  expect(phases).toContain("正文正在输出");
});
