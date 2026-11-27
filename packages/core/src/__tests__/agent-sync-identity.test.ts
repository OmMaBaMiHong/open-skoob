import { beforeEach, expect, it, vi } from "vitest";

const { files, chat, snapshotWrites } = vi.hoisted(() => ({ files: new Map<string, string>(), chat: vi.fn(), snapshotWrites: vi.fn() }));
vi.mock("../state/book-fs.js", () => ({
  createBookFs: () => ({
    readFile: async (path: string) => {
      if (!files.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return files.get(path)!;
    },
    writeFile: async (path: string, value: string) => { snapshotWrites(path, value); files.set(path, value); },
    mkdir: async () => undefined,
  }),
}));
vi.mock("../llm/provider.js", () => ({ chatCompletion: chat }));

import { AgentSync, agentProfileExtra, parseAgentRewrite, mergeRewrittenCard, AgentCardSchema, resolveBookProfileUid, type AgentCard } from "../agents/agent-sync.js";
import { createOutlineCheckpoints } from "../creation-loop/outline-checkpoints.js";
import { ProfileReadCache } from '../agents/profile-read-cache.js';

const profile = { uid: "a_known", name: "旧名", persona: "谨慎", bio: "已有经历", relationships: "同伴", sourceAssetRefs: ["original:1"] };
const path = "/fixture/books/book-1/story/tianyan/agent_cards.json";
beforeEach(() => { files.clear(); chat.mockReset(); snapshotWrites.mockClear(); });

it('reuses complete and defective current-book load results only behind an invalidatable cache scope', async () => {
  const cache=new ProfileReadCache();
  const listProfiles=vi.fn(async()=>[profile,{name:'残缺',flow_tags:42}]);
  const service=new AgentSync({projectRoot:'/fixture',profileCache:cache,graph:{cacheScope:async()=> 'source/graph-one',listProfiles}} as never);
  const first=await service.loadWithDefects('book-1');
  await service.load('book-1');
  expect(listProfiles).toHaveBeenCalledOnce();
  expect((await service.loadWithDefects('book-1')).defects).toEqual(first.defects);
  service.invalidate('book-1');
  await service.load('book-1');
  expect(listProfiles).toHaveBeenCalledTimes(2);
  cache.close();
});

it("starts independent profile UID writes together and saves successful neighbors in one snapshot", async () => {
  const graph: Record<string, unknown>[] = [profile, { ...profile, uid: "a_second", name: "乙" }, { ...profile, uid: "a_failed", name: "失败项" }];
  const broken = { uid: "a_broken", name: "原始坏档案", flow_tags: 42, original: "保留" };
  files.set(path, JSON.stringify([...graph, broken]));
  let release!: () => void, firstStarted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<void>(resolve => { firstStarted = resolve; });
  const started: string[] = [];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => {
    started.push(card.uid!); firstStarted();
    await gate;
    if (card.uid === "a_failed") throw new Error("图投影暂不可用");
    graph[graph.findIndex(row => row.uid === card.uid)] = { ...card };
    return { uid: card.uid! };
  });
  const operation = sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", profileChanges: [
    { uid: "a_known", name: "旧名", fields: { goal: "甲新目标" } },
    { uid: "a_second", name: "乙", fields: { bio: "乙新经历" } },
    { uid: "a_failed", name: "失败项", fields: { goal: "未投影目标" } },
  ] });
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  const inFlight = [...started];
  release();
  const result = await operation;
  expect(inFlight).toEqual(["a_known", "a_second", "a_failed"]);
  expect(result).toMatchObject({ status: "partial", evolved: 2 });
  expect(result.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ uid: "a_known", status: "applied" }),
    expect.objectContaining({ uid: "a_second", status: "applied" }),
    expect.objectContaining({ uid: "a_failed", status: "pending" }),
  ]));
  expect(snapshotWrites).toHaveBeenCalledOnce();
  expect(JSON.parse(files.get(path)!)).toEqual(expect.arrayContaining([
    expect.objectContaining({ uid: "a_known", goal: "甲新目标" }),
    expect.objectContaining({ uid: "a_second", bio: "乙新经历" }),
    expect.objectContaining(broken),
  ]));
  expect(chat).not.toHaveBeenCalled();
});

it("merges repeated UID changes in source order with the latest name and all evidence", async () => {
  const graph: Record<string, unknown>[] = [{ ...profile, goal: "原目标" }];
  const facts: Array<{ key: string; value: unknown }> = [];
  const checkpoints = { appendFact: async (key: string, value: unknown) => { facts.push({ key, value }); return `receipt:${facts.length}`; } };
  const write = vi.fn(async ({ card }: { card: AgentCard }) => { graph[0] = { ...card }; return { uid: card.uid! }; });
  const result = await sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", checkpoints, profileChanges: [
    { uid: "a_known", name: "旧名", fields: { goal: "中间目标", appearance: "第一条更新", fieldStates: { goal: "known" }, sourceAssetRefs: ["chapter:1"], profileExtra: { camp: "同盟" } }, before: { goal: "原目标" }, evidence: [{ quote: "第一处依据" }] },
    { uid: "a_known", name: "新名", fields: { goal: "最终目标", bio: "新经历", appearance: "", fieldStates: { bio: "known" }, sourceAssetRefs: ["chapter:2"], profileExtra: { weapon: "长剑" } }, before: { goal: "原目标", bio: "已有经历" }, evidence: { quote: "第二处依据" } },
  ] });
  expect(result).toMatchObject({ status: "complete", evolved: 1, items: [{ uid: "a_known", name: "新名", status: "applied" }] });
  expect(write).toHaveBeenCalledOnce();
  expect(write.mock.calls[0]?.[0].card).toMatchObject({ uid: "a_known", name: "新名", goal: "最终目标", bio: "新经历", persona: "谨慎", appearance: "第一条更新", fieldStates: { goal: "known", bio: "known" }, sourceAssetRefs: ["original:1", "chapter:1", "chapter:2"], profileExtra: { camp: "同盟", weapon: "长剑" } });
  expect(facts.find(fact => fact.key === "agent-profile-intents")?.value).toMatchObject({ evidence: [{ quote: "第一处依据" }, { quote: "第二处依据" }] });
  expect(snapshotWrites).toHaveBeenCalledOnce();
});

it.each(['worldview','outline'] as const)('starts independent %s roles together and saves successful neighbors once',async(stepType)=>{
  const graph:Record<string,unknown>[]=[profile,{...profile,uid:'a_second',name:'乙'},{...profile,uid:'a_failed',name:'失败项'}];
  let release!:()=>void,firstStarted!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),first=new Promise<void>(resolve=>{firstStarted=resolve;});
  const started:string[]=[];
  const write=vi.fn(async({card}:{card:AgentCard})=>{
    started.push(card.uid!);firstStarted();await gate;
    if(card.uid==='a_failed')throw new Error('单项投影不可用');
    graph[graph.findIndex(row=>row.uid===card.uid)]={...card};return {uid:card.uid!};
  });
  const operation=sync(graph,write).syncAfterStep('book-1',{stepType,outputText:'',roles:[
    {uid:'a_known',name:'旧名',goal:'甲目标'},{uid:'a_second',name:'乙',bio:'乙经历'},{uid:'a_failed',name:'失败项',goal:'待恢复'},
  ]});
  await first;await new Promise(resolve=>setTimeout(resolve,0));const inFlight=[...started];release();
  const result=await operation;
  expect(inFlight).toEqual(['a_known','a_second','a_failed']);
  expect(result).toMatchObject({status:'partial',evolved:2});expect(snapshotWrites).toHaveBeenCalledOnce();
  expect(result.items).toEqual(expect.arrayContaining([expect.objectContaining({uid:'a_failed',status:'pending'})]));
  expect(JSON.parse(files.get(path)!)).toEqual(expect.arrayContaining([expect.objectContaining({uid:'a_known',goal:'甲目标'}),expect.objectContaining({uid:'a_second',bio:'乙经历'})]));
  expect(chat).not.toHaveBeenCalled();
});

it('merges repeated full roles by known UID or new name without losing earlier valid fields',async()=>{
  const graph:Record<string,unknown>[]=[profile];
  const write=vi.fn(async({card}:{card:AgentCard})=>{
    const uid=card.uid??'a_new';const index=graph.findIndex(row=>row.uid===uid);
    if(index<0)graph.push({...card,uid});else graph[index]={...card};return {uid};
  });
  const result=await sync(graph,write).syncAfterStep('book-1',{stepType:'outline',outputText:'',roles:[
    {uid:'a_known',name:'旧名',goal:'中间目标',appearance:'第一条外貌',tier:'major',plot_weight:35,flow_tags:['联盟'],fieldStates:{goal:'known'},profileExtra:{camp:'同盟'},sourceAssetRefs:['part:1']},
    {uid:'a_known',name:'新名',goal:'最终目标',appearance:'',bio:'第二条经历',tier:'minor',flow_tags:['追踪'],fieldStates:{bio:'known'},profileExtra:{weapon:'长剑'},sourceAssetRefs:['part:2']},
    {name:'新角色',persona:'第一条人设',flow_tags:['调查']},{name:'新角色',persona:'',goal:'新目标',flow_tags:['同盟']},
  ]});
  expect(result).toMatchObject({status:'complete',evolved:1,added:1});expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls.find(([input])=>input.card.uid==='a_known')?.[0].card).toMatchObject({name:'新名',goal:'最终目标',appearance:'第一条外貌',bio:'第二条经历',tier:'major',plot_weight:35,flow_tags:['联盟','追踪'],fieldStates:{goal:'known',bio:'known'},profileExtra:{camp:'同盟',weapon:'长剑'},sourceAssetRefs:['original:1','part:1','part:2']});
  expect(write.mock.calls.find(([input])=>input.card.name==='新角色')?.[0].card).toMatchObject({persona:'第一条人设',goal:'新目标',flow_tags:['调查','同盟']});
  expect(snapshotWrites).toHaveBeenCalledOnce();
});

it('records every in-flight full role before propagating pause without writing a partial shared snapshot',async()=>{
  const graph:Record<string,unknown>[]=[profile,{...profile,uid:'a_second',name:'乙'}];
  const controller=new AbortController(),facts:Array<{key:string;value:unknown}>=[];
  let release!:()=>void,firstStarted!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),first=new Promise<void>(resolve=>{firstStarted=resolve;});
  const started:string[]=[];
  const write=vi.fn(async({card}:{card:AgentCard})=>{started.push(card.uid!);firstStarted();await gate;graph[graph.findIndex(row=>row.uid===card.uid)]={...card};controller.abort(new Error('作者暂停'));return {uid:card.uid!};});
  const operation=sync(graph,write).syncAfterStep('book-1',{stepType:'worldview',outputText:'',signal:controller.signal,checkpoints:{appendFact:async(key,value)=>{facts.push({key,value});return key;}},roles:[{uid:'a_known',name:'旧名',goal:'甲目标'},{uid:'a_second',name:'乙',goal:'乙目标'}]});
  await first;await new Promise(resolve=>setTimeout(resolve,0));release();await expect(operation).rejects.toThrow('作者暂停');
  expect(started).toEqual(['a_known','a_second']);expect(facts.filter(fact=>fact.key.startsWith('profile-result:'))).toHaveLength(2);expect(snapshotWrites).not.toHaveBeenCalled();
});

it("retains every already in-flight profile result before propagating pause", async () => {
  const graph: Record<string, unknown>[] = [profile, { ...profile, uid: "a_second", name: "乙" }];
  const controller = new AbortController();
  const facts: Array<{ key: string; value: unknown }> = [];
  const checkpoints = { appendFact: async (key: string, value: unknown) => { facts.push({ key, value }); return `receipt:${facts.length}`; } };
  let release!: () => void, firstStarted!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = new Promise<void>(resolve => { firstStarted = resolve; });
  const started: string[] = [];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => {
    started.push(card.uid!); firstStarted();
    await gate;
    graph[graph.findIndex(row => row.uid === card.uid)] = { ...card };
    controller.abort(new Error("作者已暂停"));
    return { uid: card.uid! };
  });
  const operation = sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", signal: controller.signal, checkpoints, profileChanges: [
    { uid: "a_known", name: "旧名", fields: { goal: "甲新目标" } },
    { uid: "a_second", name: "乙", fields: { bio: "乙新经历" } },
  ] });
  await first;
  await new Promise(resolve => setTimeout(resolve, 0));
  release();
  await expect(operation).rejects.toThrow("作者已暂停");
  expect(started).toEqual(["a_known", "a_second"]);
  expect(facts.filter(fact => fact.key.startsWith("profile-result:"))).toHaveLength(2);
  expect(snapshotWrites).not.toHaveBeenCalled();
  expect(await sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", profileChanges: [
    { uid: "a_known", name: "旧名", fields: { goal: "甲新目标" } },
    { uid: "a_second", name: "乙", fields: { bio: "乙新经历" } },
  ] })).toMatchObject({ status: "complete", items: [expect.objectContaining({ status: "unchanged" }), expect.objectContaining({ status: "unchanged" })] });
  expect(write).toHaveBeenCalledTimes(2);
  expect(snapshotWrites).toHaveBeenCalledOnce();
});

it("keeps same-name different-UID patches separate and persists kind-only changes", async () => {
  const graph: Record<string, unknown>[] = [{ ...profile, kind: "character" }, { ...profile, uid: "a_second", kind: "character" }];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => {
    graph[graph.findIndex(row => row.uid === card.uid)] = { ...card };
    return { uid: card.uid! };
  });
  expect(await sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", profileChanges: [
    { uid: "a_known", name: "旧名", fields: { kind: "organization" } },
    { uid: "a_second", name: "旧名", fields: { goal: "另一个身份的目标" } },
  ] })).toMatchObject({ status: "complete", evolved: 2 });
  expect(write).toHaveBeenCalledTimes(2);
  expect(JSON.parse(files.get(path)!)).toEqual(expect.arrayContaining([
    expect.objectContaining({ uid: "a_known", kind: "organization" }),
    expect.objectContaining({ uid: "a_second", kind: "character", goal: "另一个身份的目标" }),
  ]));
});

it("treats an implicit and explicit character kind as the same persisted classification", async () => {
  const write = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: card.uid! }));
  expect(await sync([AgentCardSchema.parse(profile)], write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", profileChanges: [
    { uid: "a_known", name: "旧名", fields: { kind: "Character" } },
  ] })).toMatchObject({ status: "complete", items: [{ status: "unchanged" }] });
  expect(write).not.toHaveBeenCalled();
});

it("preserves untouched malformed records in one snapshot write", async () => {
  const broken = { uid: "a_broken", name: "残缺", bio: "不得丢失", flow_tags: 123, unknownFact: { kept: true } };
  files.set(path, JSON.stringify([profile, broken]));
  await sync([profile], async () => ({ uid: "a_known" })).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "" });
  expect(JSON.parse(files.get(path)!)).toEqual(expect.arrayContaining([expect.objectContaining(broken)]));
});

it("returns newly read authoritative data instead of a stale cache hit", async () => {
  const graph = [{ ...profile }];
  const service = sync(graph, async () => ({ uid: "a_known" }));
  await service.load("book-1");
  graph[0]!.persona = "最新事实";
  expect((await service.loadWithDefects("book-1")).cards[0]?.persona).toBe("最新事实");
});

it("passes cancellation into the model and never writes a returned result after pause", async () => {
  const controller = new AbortController();
  chat.mockImplementation(async (...args: unknown[]) => {
    expect(args[3]).toMatchObject({ signal: controller.signal });
    controller.abort(new Error("author paused"));
    return { content: JSON.stringify({ entities: [{ name: "新角色", status: "new", entityType: "Character" }] }), usage: { totalTokens: 3, promptTokens: 2, completionTokens: 1 } };
  });
  const write = vi.fn(async () => ({ uid: "a_new" }));
  await expect(sync([], write).syncAfterStep("book-1", { stepType: "outline", outputText: "正文", signal: controller.signal })).rejects.toThrow("author paused");
  expect(write).not.toHaveBeenCalled();
});

it("reuses one batch while extracting every long-text segment", async () => {
  chat.mockResolvedValue({ content: '{"entities":[]}', usage: { totalTokens: 3, promptTokens: 2, completionTokens: 1 } });
  const original = vi.fn(async () => []);
  const batched = vi.fn(async () => []);
  const service = new AgentSync({ projectRoot: "/fixture", client: {} as never, model: "stub", graph: { listProfiles: original, forBatch: async () => ({ listProfiles: batched }) } });
  await service.syncAfterStep("book-1", { stepType: "outline", outputText: "章".repeat(13000) });
  expect(original).not.toHaveBeenCalled();
  expect(batched).toHaveBeenCalledOnce();
});

it("writes only shared field changes, preserving weight, malformed neighbors and evidence without model calls", async () => {
  const broken = { uid: "a_broken", name: "残缺", abilities: { raw: "原始属性" }, bio: "保留" };
  files.set(path, JSON.stringify([{ ...profile, plot_weight: 93 }, broken]));
  const graph: Record<string, unknown>[] = [{ ...profile, plot_weight: 93 }];
  const checkpointFiles = new Map<string, string>();
  const checkpoints = await createOutlineCheckpoints({ bookId: "book-1", buildKey: "patch", model: "model", metadata: {}, persistence: {
    readFile: async (_book, name) => checkpointFiles.get(name) ?? null,
    putFile: async (_book, name, value) => { checkpointFiles.set(name, value); },
  } });
  const write = vi.fn(async ({ card }: { card: AgentCard }) => { graph[0] = { ...card }; return { uid: "a_known" }; });
  const result = await sync(graph, write).syncAfterStep("book-1", { stepType: "chapter_write", outputText: "本章正文", checkpoints,
    profileChanges: [{ uid: "a_known", name: "旧名", fields: { goal: "保护同伴" }, evidence: [{ quote: "他挡在同伴面前" }] }] });
  expect(result).toMatchObject({ status: "complete", evolved: 1, items: [{ uid: "a_known", status: "applied" }] });
  expect(write.mock.calls[0]?.[0].card).toMatchObject({ goal: "保护同伴", plot_weight: 93, persona: "谨慎", bio: "已有经历" });
  expect(JSON.parse(files.get(path)!)).toEqual(expect.arrayContaining([expect.objectContaining(broken)]));
  expect([...checkpointFiles.values()].some(value => value.includes("他挡在同伴面前"))).toBe(true);
  expect(chat).not.toHaveBeenCalled();
});

it("empty shared changes perform no graph profile reads or writes", async () => {
  const read = vi.fn(async () => []), write = vi.fn(async () => ({ uid: "unused" }));
  const graph = { readProfilesByIdentity: read, listProfiles: vi.fn(async () => []), writeProfile: write };
  const service = new AgentSync({ projectRoot: "/fixture", graph });
  expect(await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "本章正文", profileChanges: [] })).toMatchObject({ status: "complete", items: [] });
  expect(graph.listProfiles).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(chat).not.toHaveBeenCalled();
});

it("keeps an unreadable legacy snapshot instead of replacing it with a filtered empty list", async () => {
  const raw = '{"broken":';
  files.set(path, raw);
  const write = vi.fn(async () => ({ uid: "a_new" }));
  await expect(sync([], write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "甲" }] })).rejects.toThrow("原始内容已保留");
  expect(files.get(path)).toBe(raw);
  expect(write).not.toHaveBeenCalled();
});

it("reports one malformed target as failed while applying its valid neighbor", async () => {
  const write = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: `a_${card.name}` }));
  const result = await sync([], write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "坏目标", abilities: { invalid: true } }, { name: "正常", persona: "真实事实" }] });
  expect(result).toMatchObject({ status: "partial", added: 1, items: [{ name: "坏目标", status: "failed" }, { name: "正常", status: "applied" }] });
  expect(write).toHaveBeenCalledOnce();
});

it("preserves later author changes instead of replaying an old field delta over them", async () => {
  const current = { ...profile, persona: "作者后来确认的人设" };
  const write = vi.fn(async () => ({ uid: "a_known" }));
  const service = sync([current], write);
  const result = await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "原正文",
    profileChanges: [{ uid: "a_known", name: "旧名", before: { persona: "谨慎" }, fields: { persona: "本章新变化" } }] });
  expect(result).toMatchObject({ status: "partial", items: [{ status: "pending", error: expect.stringContaining("persona") }] });
  expect(write).not.toHaveBeenCalled();
  expect((await service.load("book-1"))[0]?.persona).toBe("作者后来确认的人设");
});

it("uses current PG fields even when a legacy row is not yet bound to the book", async () => {
  const graph = [{ ...profile, persona: "过时图投影" }];
  const registered = [{ ...profile, persona: "当前PG事实" }];
  const writeProfile = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: card.uid! }));
  const service = new AgentSync({ projectRoot: "/fixture", graph: {
    readProfilesByIdentity: async () => graph, listBoundProfiles: async () => [], readRegisteredProfiles: async () => registered, writeProfile,
  } });
  expect(await service.readProfilesForObservation("book-1", [{ uid: "a_known", name: "旧名" }])).toEqual([expect.objectContaining({ persona: "当前PG事实" })]);
  const result = await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "本章正文",
    profileChanges: [{ uid: "a_known", name: "旧名", fields: { goal: "保护同伴" }, before: { goal: null } }] });
  expect(result.status).toBe("complete");
  expect(writeProfile.mock.calls[0]?.[0].card).toMatchObject({ uid: "a_known", persona: "当前PG事实", goal: "保护同伴" });
});

it("does not turn registered-row or graph transport metadata into editable profile extras", () => {
  expect(agentProfileExtra({ ...profile, origin: "book:book-1", ownerUserId: "owner", status: "active", createdAt: "old", updatedAt: "new", parentUid: null,
    fromTemplate: null, coverKey: "cover", entityUid: "legacy", nodeId: "node", mythRule: "真实设定" })).toEqual({ mythRule: "真实设定" });
});

it("keeps PG empty-value merge semantics in the snapshot instead of pretending an explicit clear", async () => {
  const existing = { ...profile, flow_tags: ["既有标签"] };
  const writeProfile = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: card.uid! }));
  const service = new AgentSync({ projectRoot: "/fixture", graph: { readProfilesByIdentity: async () => [existing], readRegisteredProfiles: async () => [existing], listBoundProfiles: async () => [existing], writeProfile } });
  const result = await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "正文",
    profileChanges: [{ uid: "a_known", name: "旧名", fields: { persona: "", flow_tags: [], goal: "本章目标" }, before: { persona: "谨慎", flow_tags: ["既有标签"], goal: null } }] });
  expect(result.status).toBe("complete");
  expect(writeProfile.mock.calls[0]?.[0].card).toMatchObject({ persona: "谨慎", flow_tags: ["既有标签"], goal: "本章目标" });
  expect(JSON.parse(files.get(path)!)[0]).toMatchObject({ persona: "谨慎", flow_tags: ["既有标签"], goal: "本章目标" });
});

it("persists provenance-only changes with existing metadata merge semantics", async () => {
  const graph: Record<string, unknown>[] = [{ ...profile, fieldStates: { bio: "known" }, sourceRevision: "revision-1" }];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => { graph[0] = { ...card }; return { uid: card.uid! }; });
  const service = sync(graph, write);
  const opts = { stepType: "outline" as const, outputText: "", roles: [{ uid: "a_known", name: "旧名", fieldStates: { goal: "not-mentioned" }, sourceAssetRefs: ["chapter:2"], sourceRevision: "revision-2" }] };
  expect(await service.syncAfterStep("book-1", opts)).toMatchObject({ evolved: 1, items: [{ status: "applied" }] });
  expect(write.mock.calls[0]?.[0].card).toMatchObject({ fieldStates: { bio: "known", goal: "not-mentioned" }, sourceAssetRefs: ["original:1", "chapter:2"], sourceRevision: "revision-2" });
  expect(JSON.parse(files.get(path)!)[0]).toMatchObject({ fieldStates: { bio: "known", goal: "not-mentioned" }, sourceAssetRefs: ["original:1", "chapter:2"], sourceRevision: "revision-2" });
  expect(await service.syncAfterStep("book-1", opts)).toMatchObject({ items: [{ status: "unchanged" }] });
  expect(write).toHaveBeenCalledOnce();
  expect(chat).not.toHaveBeenCalled();
});

it("observations read exact targets and prefer the current registered profile while retaining graph-only legacy targets", async () => {
  const readProfilesByIdentity = vi.fn(async () => [{ ...profile, persona: "旧投影" }, { uid: "a_legacy", name: "旧资产", bio: "只有图谱" }]);
  const listBoundProfiles = vi.fn(async () => [{ ...profile, persona: "当前画像" }]);
  const listProfiles = vi.fn(async () => { throw new Error("must not read whole book"); });
  const service = new AgentSync({ projectRoot: "/fixture", graph: { readProfilesByIdentity, listBoundProfiles, listProfiles } });
  expect(await service.readProfilesForObservation("book-1", [{ name: "旧名", uid: "a_known" }, { name: "旧资产" }])).toEqual(expect.arrayContaining([
    expect.objectContaining({ uid: "a_known", persona: "当前画像" }), expect.objectContaining({ uid: "a_legacy", bio: "只有图谱" }),
  ]));
  expect(readProfilesByIdentity).toHaveBeenCalledWith(expect.objectContaining({ bookId: "book-1", agentUids: ["a_known"], names: ["旧资产"] }));
  expect(listBoundProfiles).toHaveBeenCalledWith(expect.objectContaining({ agentUids: ["a_known"], names: ["旧资产"] }));
  expect(listProfiles).not.toHaveBeenCalled();
});

it("claims only a verified same-book graph identity when the roster entry is missing", async () => {
  const readAgent = vi.fn(async () => null);
  const input = { bookId: "book-1", uid: "a_known", graphProfiles: [profile], readAgent };
  expect(await resolveBookProfileUid(input)).toBe("a_known");
  expect(await resolveBookProfileUid({ ...input, uid: "a_unknown" })).toBeUndefined();
  expect(await resolveBookProfileUid({ ...input, graphProfiles: [] })).toBeUndefined();
  await expect(resolveBookProfileUid({ ...input, readAgent: async () => ({ uid: "a_known", origin: "book:foreign" }) })).rejects.toThrow("当前作品不一致");
});

it("requires the roster and book binding even when a matching graph profile and receipt exist", async () => {
  const card = AgentCardSchema.parse({ ...profile, plot_weight: 50 });
  const graph = [card];
  const bound: AgentCard[] = [];
  const writeProfile = vi.fn(async ({ card }: { card: AgentCard }) => {
    bound.splice(0, bound.length, { ...card });
    return { uid: "a_known" };
  });
  const checkpointFiles = new Map<string, string>();
  const checkpoints = () => createOutlineCheckpoints({ bookId: "book-1", buildKey: "dual-authority", model: "model", metadata: {}, persistence: {
    readFile: async (_book, name) => checkpointFiles.get(name) ?? null,
    putFile: async (_book, name, value) => { checkpointFiles.set(name, value); },
  } });
  const listBoundProfiles = vi.fn(async () => bound);
  const service = () => new AgentSync({ projectRoot: "/fixture", graph: { listProfiles: async () => graph, listBoundProfiles, writeProfile } });
  const opts = { stepType: "outline" as const, outputText: "", roles: [card] };
  await service().syncAfterStep("book-1", { ...opts, checkpoints: await checkpoints() });
  expect(writeProfile).toHaveBeenCalledTimes(1);
  await service().syncAfterStep("book-1", { ...opts, checkpoints: await checkpoints() });
  expect(writeProfile).toHaveBeenCalledTimes(1);
  bound[0] = { ...card, persona: "过时档案" };
  await service().syncAfterStep("book-1", { ...opts, checkpoints: await checkpoints() });
  expect(writeProfile).toHaveBeenCalledTimes(2);
  bound.splice(0);
  await service().syncAfterStep("book-1", { ...opts, checkpoints: await checkpoints() });
  expect(writeProfile).toHaveBeenCalledTimes(3);
  expect(listBoundProfiles).toHaveBeenCalledTimes(4);
  expect(writeProfile.mock.calls.every(([input]) => input.card.uid === "a_known")).toBe(true);
});

it("accepts complete profile JSON despite a length marker and retains all rewrite data", async () => {
  const text = "完整设定".repeat(300);
  chat.mockResolvedValue({ content: JSON.stringify({ card: { name: "旧名", persona: text }, skills: [], changes: text }), finishReason: "length", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  const service = sync([profile], async ({ card }) => ({ uid: card.uid! }));
  expect((await service.evolveFromMemory("book-1", "旧名", "新经历"))?.card.persona).toBe(text);
  const skills = Array.from({ length: 9 }, () => ({ situation: text, tactic: text, evidence: text }));
  const parsed = parseAgentRewrite({ card: { persona: text }, skills, changes: text }, "旧名")!;
  expect(parsed.skills).toEqual(skills);
  expect(parsed.changes).toBe(text);
  expect(mergeRewrittenCard(AgentCardSchema.parse(profile), parsed.card).persona).toBe(text);
});

it("persists each completed profile and resumes only missing profiles after pause", async () => {
  const graph: Record<string, unknown>[] = [];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => {
    const uid = card.uid ?? `a_${card.name}`;
    graph.push({ ...card, uid });
    if (card.name === "甲") controller.abort();
    return { uid };
  });
  const checkpointFiles = new Map<string, string>();
  const checkpoints = () => createOutlineCheckpoints({ bookId: "book-1", buildKey: "sync-test", model: "model", metadata: {}, persistence: {
    readFile: async (_book, name) => checkpointFiles.get(name) ?? null,
    putFile: async (_book, name, value) => { checkpointFiles.set(name, value); },
  } });
  const controller = new AbortController();
  const roles = [{ name: "甲", persona: "甲的设定" }, { name: "乙", persona: "乙的设定" }];
  await expect(sync(graph, write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles, signal: controller.signal, checkpoints: await checkpoints() })).rejects.toThrow();
  expect(files.has(path)).toBe(false);
  expect([...checkpointFiles.values()].some(value => value.includes('"uid":"a_甲"'))).toBe(true);
  await sync(graph, write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles, checkpoints: await checkpoints() });
  expect(write.mock.calls.map(([input]) => input.card.name)).toEqual(["甲", "乙"]);
});

it("reconciles a saved authoritative profile after its receipt write fails", async () => {
  const graph: Record<string, unknown>[] = [];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => {
    const { type, plot_weight, flow_tags, ...rest } = card;
    graph.push({ ...rest, uid: "a_saved", agentType: type, plotWeight: plot_weight, flowTags: flow_tags });
    return { uid: "a_saved" };
  });
  const checkpointFiles = new Map<string, string>();
  let fail = true;
  const checkpoints = () => createOutlineCheckpoints({ bookId: "book-1", buildKey: "sync-receipt", model: "model", metadata: {}, persistence: {
    readFile: async (_book, name) => checkpointFiles.get(name) ?? null,
    putFile: async (_book, name, value) => {
      if (fail && value.includes('"key":"profile-result:')) { fail = false; throw new Error("receipt unavailable"); }
      checkpointFiles.set(name, value);
    },
  } });
  const roles = [{ name: "角色", type: "supporting", plot_weight: 35, flow_tags: ["同伴"], persona: "全部设定", realm: "扩展设定" }];
  expect(await sync(graph, write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles, checkpoints: await checkpoints() })).toMatchObject({ status: "partial" });
  expect(files.has(path)).toBe(false);
  await sync(graph, write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles, checkpoints: await checkpoints() });
  expect(write).toHaveBeenCalledTimes(1);
  graph.splice(0);
  await sync(graph, write).syncAfterStep("book-1", { stepType: "outline", outputText: "", roles, checkpoints: await checkpoints() });
  expect(write).toHaveBeenCalledTimes(2);
});

it("resolves one graph batch and reads the authoritative profiles once", async () => {
  const listProfiles = vi.fn(async () => []);
  const listBoundProfiles = vi.fn(async () => []);
  const writeProfile = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: `a_${card.name}` }));
  const forBatch = vi.fn(async () => ({ listProfiles, listBoundProfiles, writeProfile }));
  const onProgress = vi.fn();
  const service = new AgentSync({ projectRoot: "/fixture", graph: { forBatch }, onProgress });
  await service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "甲" }, { name: "乙" }] });
  expect(forBatch).toHaveBeenCalledTimes(1);
  expect(listProfiles).toHaveBeenCalledTimes(1);
  expect(listBoundProfiles).toHaveBeenCalledTimes(1);
  expect(writeProfile).toHaveBeenCalledTimes(2);
  expect(onProgress.mock.calls.map(([event]) => event.done)).toEqual([0, 1, 2]);
});

function sync(list: ReadonlyArray<Record<string, unknown>>, writeProfile: (input: { card: AgentCard }) => Promise<{ uid: string }>) {
  return new AgentSync({ projectRoot: "/fixture", client: {} as never, model: "stub", graph: { listProfiles: async () => list, writeProfile } });
}

it("已知 UID 改名更新同一卡，保留旧事实与来源引用", async () => {
  const graph: Record<string, unknown>[] = [{ ...profile }];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => { graph[0] = { ...card }; return { uid: card.uid! }; });
  const service = sync(graph, write);
  const result = await service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ uid: "a_known", name: "新名", persona: "谨慎且果断" }] });
  expect(result).toMatchObject({ added: 0, evolved: 1, total: 1 });
  expect(await service.load("book-1")).toMatchObject([{ uid: "a_known", name: "新名", persona: "谨慎且果断", bio: "已有经历", relationships: "同伴", sourceAssetRefs: ["original:1"] }]);
  expect(JSON.parse(files.get(path)!)).toMatchObject([{ uid: "a_known", name: "新名" }]);
  expect(write.mock.calls[0]?.[0].card.uid).toBe("a_known");
  expect(chat).not.toHaveBeenCalled();
});

it.each([[0, 1], [30, 30], [95, 95]])("整卡同步沿原输入 %s 的权重 %s，不因画像合并取高", async (weight, expectedWeight) => {
  const write = vi.fn(async ({ card }: { card: AgentCard }) => ({ uid: card.uid! }));
  const service = sync([{ ...profile, plot_weight: 90 }], write);
  await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", roles: [{ name: "旧名", persona: "新事实", plot_weight: weight }] });
  expect((await service.load("book-1"))[0]).toMatchObject({ uid: "a_known", plot_weight: expectedWeight, bio: "已有经历", relationships: "同伴" });
  expect(write.mock.calls[0]?.[0].card.plot_weight).toBe(expectedWeight);
});

it("同名不同 UID 仅歧义引用待核对，不误认领或阻断其他实体", async () => {
  const profiles = [profile, { ...profile, uid: "a_other" }];
    const write = vi.fn(async () => ({ uid: "a_known" }));
    const service = sync(profiles, write);
    expect(await service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "旧名", persona: "更新" }] })).toMatchObject({ status: "partial", items: [{ name: "旧名", status: "pending" }] });
    expect(write).not.toHaveBeenCalled();
    await expect(sync([profile, { ...profile, name: "另一实体" }], write).load("book-1")).rejects.toThrow("图谱档案身份不唯一");
});

it("快照相同名字的陌生 UID 不覆盖已知图谱身份，原快照保留", async () => {
  const raw = JSON.stringify([{ ...profile, uid: "a_foreign", persona: "其他身份" }]);
  files.set(path, raw);
  const service = sync([profile], async () => ({ uid: "a_known" }));
  await expect(service.load("book-1")).rejects.toThrow("同名快照 UID 与图谱不一致");
  expect(files.get(path)).toBe(raw);
});

it("图谱身份读取失败停止落卡并保留原快照，重试仍能读回同一 UID", async () => {
  const raw = JSON.stringify([profile]);
  files.set(path, raw);
  const failure = new Error("graph unavailable");
  const listProfiles = vi.fn(async (): Promise<ReadonlyArray<Record<string, unknown>>> => { throw failure; });
  const writeProfile = vi.fn(async () => ({ uid: "a_new" }));
  const service = new AgentSync({ projectRoot: "/fixture", client: {} as never, model: "stub", graph: { listProfiles, writeProfile } });
  await expect(service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "新名", persona: "新事实" }] })).rejects.toBe(failure);
  await expect(service.load("book-1")).rejects.toBe(failure);
  expect(files.get(path)).toBe(raw);
  expect(writeProfile).not.toHaveBeenCalled();
  expect(chat).not.toHaveBeenCalled();
  listProfiles.mockResolvedValueOnce([profile]);
  expect(await service.load("book-1")).toMatchObject([{ uid: "a_known", name: "旧名" }]);
  expect(files.get(path)).toBe(raw);
});

it("模型提供陌生 UID 时由服务端分配，后续产出继续使用同一 UID", async () => {
  const received: Array<string | undefined> = [];
  const service = sync([], async ({ card }) => { received.push(card.uid); return { uid: "a_allocated" }; });
  for (let i = 0; i < 2; i++) {
    await service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ uid: "a_foreign", name: "过客", bio: "新事实" }] });
  }
  expect(received).toEqual([undefined, "a_allocated"]);
  expect(await service.load("book-1")).toHaveLength(1);
  expect(JSON.parse(files.get(path)!)[0].uid).toBe("a_allocated");
});

it("重启读图谱后按 UID 承接改名，旧快照不恢复旧名或另造一张卡", async () => {
  files.set(path, JSON.stringify([{ ...profile, name: "旧名", bio: "快照补充" }]));
  const service = sync([{ ...profile, name: "新名" }], async () => ({ uid: "a_known" }));
  expect(await service.load("book-1")).toMatchObject([{ uid: "a_known", name: "新名", bio: "快照补充" }]);
  expect(await service.load("book-1")).toHaveLength(1);
});

it("缓存仍含旧名时，图谱同一 UID 的新事实进化也只更新一张卡", async () => {
  const profiles = [{ ...profile }];
  const service = sync(profiles, async ({ card }) => ({ uid: card.uid! }));
  await service.load("book-1");
  profiles[0]!.name = "新名";
  chat.mockResolvedValue({ content: JSON.stringify({ card: { name: "新名", persona: "果断" }, skills: [], changes: "更新" }), usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  const result = await service.syncAfterStep("book-1", { stepType: "chapter_write", outputText: "", structuredEntities: [{ name: "新名", description: "新经历" }] });
  expect(result).toMatchObject({ added: 0, evolved: 1, total: 1 });
  expect(await service.load("book-1")).toMatchObject([{ uid: "a_known", name: "新名", persona: "果断" }]);
});

it("改写忽略模型 UID 与技能资产归属，记忆回填保存原 UID", async () => {
  chat.mockResolvedValue({ content: JSON.stringify({ card: { uid: "a_foreign", name: "旧名", persona: "果断", skillAssetIds: ["foreign"] }, skills: [], changes: "更新" }), usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  const service = sync([{ ...profile, skillAssetIds: ["existing"] }], async ({ card }) => ({ uid: card.uid! }));
  const result = await service.evolveFromMemory("book-1", "旧名", "新经历");
  expect(result?.card).toMatchObject({ uid: "a_known", persona: "果断", skillAssetIds: ["existing"] });
  expect(JSON.parse(files.get(path)!)[0].uid).toBe("a_known");
  expect(agentProfileExtra({ uid: "a_known", skillAssetIds: ["existing"], profileExtra: { skillAssetIds: ["stale"], memoryDigest: "old", detail: "fact" } })).toEqual({ detail: "fact" });
});

it("新卡生成与派生不采纳模型 UID", async () => {
  chat.mockResolvedValue({ content: JSON.stringify({ roles: [{ uid: "a_foreign", agent_uid: "a_foreign", name: "分身", bio: "线索" }] }), usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
  const received: Array<string | undefined> = [];
  const write = vi.fn(async ({ card }: { card: AgentCard }) => { received.push(card.uid); return { uid: "a_allocated" }; });
  const service = sync([], write);
  expect((await service.generateCard("book-1", { name: "分身", entityType: "Character" }))?.uid).toBeUndefined();
  const [derived] = await service.deriveSubAgents("book-1", { name: "组织", entityType: "Organization", plot_weight: 80 });
  expect(received).toEqual([undefined]);
  expect(derived).toMatchObject({ uid: "a_allocated", belongsTo: "组织" });
});

it("服务端回传不同 UID 时停止快照保存", async () => {
  const service = sync([profile], async () => ({ uid: "a_foreign" }));
  await expect(service.syncAfterStep("book-1", { stepType: "outline", outputText: "", roles: [{ name: "旧名", persona: "更新" }] })).rejects.toThrow("UID 不一致");
  expect(files.has(path)).toBe(false);
});

it("loads current registered PG fields before the old graph and snapshot, filling only missing fields", async () => {
  files.set(path,JSON.stringify([{...profile,name:"快照旧名",persona:"快照性格",abilities:"快照独有能力"}]));
  const service=new AgentSync({projectRoot:"/fixture",graph:{
    listProfiles:async()=>[{...profile,name:"图旧名",bio:"图独有经历",goal:"图目标",plot_weight:88}],
    listBoundProfiles:async()=>[],readRegisteredProfiles:async()=>[{uid:"a_known",name:"当前新名",persona:"PG性格",bio:"",goal:"",plotWeight:0}],
  }});
  expect(await service.load("book-1")).toMatchObject([{uid:"a_known",name:"当前新名",persona:"PG性格",bio:"已有经历",goal:"图目标",abilities:"快照独有能力",plot_weight:1}]);
  expect(snapshotWrites).not.toHaveBeenCalled();
});
it("reads a pending PG profile even when graph projection is unavailable, without submitting a write", async()=>{
  const writeProfile=vi.fn();
  const service=new AgentSync({projectRoot:"/fixture",graph:{listProfiles:async()=>{throw new Error("projection offline");},
    listBoundProfiles:async()=>[{...profile,name:"PG已改名",goal:"PG目标"}],writeProfile}});
  expect(await service.load("book-1")).toMatchObject([{uid:"a_known",name:"PG已改名",goal:"PG目标"}]);
  expect(writeProfile).not.toHaveBeenCalled();expect(snapshotWrites).not.toHaveBeenCalled();
});
it("keeps two trusted current PG identities distinct when they share a name",async()=>{
  const service=new AgentSync({projectRoot:"/fixture",graph:{listProfiles:async()=>[],listBoundProfiles:async()=>[
    {...profile,uid:"a_one",name:"同名",goal:"甲的目标"},{...profile,uid:"a_two",name:"同名",goal:"乙的目标"},
  ]}});
  expect(await service.load("book-1")).toMatchObject([{uid:"a_one",name:"同名",goal:"甲的目标"},{uid:"a_two",name:"同名",goal:"乙的目标"}]);
});
