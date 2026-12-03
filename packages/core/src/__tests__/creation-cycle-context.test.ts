import { beforeEach, expect, it, vi } from "vitest";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import { runChapterWritingSession, type ChapterWritingSessionOptions } from "../agents/chapter-writing-session.js";
import { composeGovernedChapter } from "../agents/composer.js";
import { ContinuityAuditor } from "../agents/continuity.js";
import { ensureCreationChapterOutline } from "../agents/creation-chapter-detail.js";
import { LengthNormalizerAgent } from "../agents/length-normalizer.js";
import { settleCreationChapter } from "../agents/creation-settlement.js";
import { getStepSkillProtocol } from "../creation-loop/skill-assembly.js";
import { sourceReferenceOrSkip } from "../creation-loop/source-reference.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";
vi.mock("../agents/chapter-writing-session.js", () => ({ runChapterWritingSession: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", async original => ({ ...await original<typeof import("../creation-loop/skill-assembly.js")>(), renderSkill: () => "写正文", getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "写正文" }), getSettlementSummarySpec: vi.fn().mockResolvedValue(""), getSceneBeatSpec: vi.fn().mockResolvedValue(""), getChapterOutlineDirectorySpec: vi.fn().mockResolvedValue("") }));
vi.mock("../creation-loop/source-reference.js", async original => ({ ...await original<typeof import("../creation-loop/source-reference.js")>(), sourceReferenceOrSkip: vi.fn().mockResolvedValue("") }));
vi.mock("../agents/creation-chapter-detail.js", () => ({ ensureCreationChapterOutline: vi.fn(async (_context, input) => ({ cyclePlan: input.cyclePlan })) }));
vi.mock("../agents/composer.js", async original => ({ ...await original<typeof import("../agents/composer.js")>(), composeGovernedChapter: vi.fn() }));
vi.mock("../agents/continuity.js", () => ({ ContinuityAuditor: vi.fn() }));
vi.mock("../agents/creation-settlement.js", () => ({ settleCreationChapter: vi.fn().mockResolvedValue({ settled: true }) }));
const content = "# 第2章 来信\n" + "姐姐保管钥匙。".repeat(200);
const context = { model: "selected-model", client: { _piModel: { contextWindow: 128_000 }, defaults: { maxTokens: 8_000 } }, projectRoot: "/tmp" };
const composed = { contextPackage: { chapter: 2, selectedContext: [{ source: "story/current_state.md", reason: "fact", excerpt: "钥匙在姐姐手里。" }] }, ruleStack: { chapter: 2, rules: [] } };
const request = () => ({ input: { bookId: "context-book", chapterNumber: 2, chapterWordCount: 2000, language: "zh", inspiration: "原始要求：章末有人用父亲口吻敲门" },
  signal: new AbortController().signal, cyclePlan: { active_chapter: { title: "来信", goal: "寻找主人", scenes: [] } },
  worldview: { rules: "世界设定。".repeat(400) + "世界规则末尾约束" }, character: { roles: "人物设定。".repeat(400) + "人物档案末尾约束" }, tianyanContext: "已有推演事实" });
const invoke = (o: ChapterWritingSessionOptions, name: string, args = {}) => o.extraTools!.find(t => t.name === name)!.execute(name, args);
beforeEach(async () => {
  vi.clearAllMocks(); __resetBookPersistence();
  // 草稿行在 PG,不随内存持久层重置:用例间必须显式清(且要等清完),否则同书同章复用上一用例正文。
  await import("../db/chapter-draft-store.js").then(store => store.deleteChapterDraft("context-book", 2)).catch(() => undefined);
  vi.mocked(runChapterWritingSession).mockResolvedValue({ content, usage: { tokens: 2, costUsd: 0 } });
  vi.mocked(composeGovernedChapter).mockResolvedValue(composed as never);
  vi.mocked(ContinuityAuditor).mockImplementation(() => ({ auditChapter: vi.fn().mockResolvedValue({ passed: true, issues: [] }) }) as never);
});
it.each([2000, 3000, 20000])("keeps the author's %i-character target without deriving a model output limit", async chapterWordCount => {
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, chapterWordCount } });
  const options = vi.mocked(runChapterWritingSession).mock.calls[0]![0];
  expect(options.targetLength).toBe(chapterWordCount);
  expect(options.materials).not.toContain("必须大于");
  expect(options).not.toHaveProperty("maxTokens");
});
it("uses words for an English chapter target and preserves the author's newer length request", async () => {
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, language: "en" }, reviewFeedback: "Write this chapter in 3000 words." });
  const options = vi.mocked(runChapterWritingSession).mock.calls[0]![0];
  expect(options.language).toBe("en");
  expect(options.targetLength).toBe(2000);
  expect(options.materials).toContain("Write this chapter in 3000 words.");
});
it("starts consecutive chapters with a stable L1 skill+style cache prefix, inlines L2 previous ending, and loads L3 materials on request", async () => {
  const book = getBookPersistence();
  await book.putFile("context-book", "chapters/0001.md", "先前情节。\n门外有人敲了三下。");
  await book.putFile("context-book", "chapters/0002.md", "她在门缝下看见了失踪多年的戒指。");
  await book.putFile("context-book", "chapters/0004.md", "未来章节不进入本次写作。");
  await book.putFile("context-book", "story/style_guide.md", "本书文风是短句。");
  await book.saveChapters("context-book", [1, 2, 4].map(number => ({
    meta: { number, title: "本章", status: "ready-for-review", wordCount: 12, createdAt: "now", updatedAt: "now" },
    contentSha256: "saved", objectPath: `chapters/${String(number).padStart(4,"0")}.md`,
  })));
  const agent = new CreationCycleAgent(context as never);
  await agent.writeChapter(request());
  await agent.writeChapter({ ...request(), input: { ...request().input, chapterNumber: 3 } });
  const [second, third] = vi.mocked(runChapterWritingSession).mock.calls.map(([options]) => options);
  expect(getStepSkillProtocol).toHaveBeenCalledTimes(2);
  // L1 system prompt stays byte-identical across chapters for Prompt Cache reuse, and includes skill + book style without bookId prefix.
  expect(second!.instructions).toContain("本书资料索引");
  expect(second!.instructions).toContain("本书文风是短句");
  expect(second!.instructions).toContain("写正文");
  expect(second!.instructions).not.toMatch(/^# context-book/u);
  expect(third!.instructions).toBe(second!.instructions);
  // L2 user prompt directly provides the prior chapter ending so routine chapters don't waste an LLM tool round-trip.
  expect(second!.materials).toContain("门外有人敲了三下");
  expect(third!.materials).toContain("本章已确认章纲 · 3");
  expect(third!.materials).toContain("失踪多年的戒指");
  expect(second!.materials).not.toContain("未来章节不进入本次写作");
  expect(JSON.stringify(await invoke(second!, "read_skill_resource", { path: "book/previous" }))).toContain("门外有人敲了三下");
  expect(JSON.stringify(await invoke(third!, "read_skill_resource", { path: "book/previous" }))).toContain("失踪多年的戒指");
  expect(JSON.stringify(await invoke(second!, "read_skill_resource", { path: "book/style" }))).toContain("本书文风是短句");
  const skill = JSON.stringify(await invoke(second!, "read_skill_resource", { path: "SKILL.md" }));
  expect(skill).toContain("写正文");
  expect(skill).not.toContain("本书资料索引");
});
it.each(["zh", "en"])("keeps full author/confirmed inputs and selected model without a mandatory recipe (%s)", async language => {
  const input = { ...request().input, language, authorInstruction: "第一人称，不改钥匙归属" };
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input, reviewFeedback: "保留姐姐的秘密" });
  const options = vi.mocked(runChapterWritingSession).mock.calls[0]![0];
  expect(options.context.model).toBe("selected-model");
  for (const text of ["原始要求：章末有人用父亲口吻敲门", "第一人称，不改钥匙归属", "保留姐姐的秘密"]) expect(options.materials).toContain(text);
  // Heavy L3 materials stay lazy until explicitly read; already-paid simulation is inlined in L2.
  for (const [section, marker] of [["worldview","世界规则末尾约束"],["characters","人物档案末尾约束"]]) {
    expect(options.materials).not.toContain(marker);
    expect(options.instructions).not.toContain(marker);
    expect(JSON.stringify(await invoke(options, "read_skill_resource", {path: `book/${section}`}))).toContain(marker);
  }
  expect(options.materials).toContain("已有推演事实");
  expect(JSON.stringify(await invoke(options, "read_skill_resource", {path: "book/simulation"}))).toContain("已有推演事实");
  expect(ensureCreationChapterOutline).not.toHaveBeenCalled();
  expect(composeGovernedChapter).not.toHaveBeenCalled();
  expect(ContinuityAuditor).not.toHaveBeenCalled();
  expect(settleCreationChapter).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ content }));
});
it("offers program-selected chapter context without a hidden planning or composition model",async()=>{
 await new CreationCycleAgent(context as never).writeChapter(request());
 const options=vi.mocked(runChapterWritingSession).mock.calls[0]![0];
 expect(options.extraTools?.some(tool=>tool.name==="expand_chapter_outline")).toBe(false);
 const result=await invoke(options,"read_skill_resource",{path:"book/state"});
 expect(JSON.stringify(result)).toContain("currentState");
 expect(composeGovernedChapter).not.toHaveBeenCalled();expect(ensureCreationChapterOutline).not.toHaveBeenCalled();
});
it("reads only the named character's material when the writer follows a book reference", async () => {
  const roles = [{ name: "姐姐", uid: "a1", bio: "保管钥匙" }, { name: "信使", uid: "a2", bio: "送来家书" }];
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), character: { roles } });
  const options = vi.mocked(runChapterWritingSession).mock.calls[0]![0];
  const roster = JSON.stringify(await invoke(options, "read_skill_resource", { path: "book/characters" }));
  expect(roster).toContain("信使");
  expect(roster).not.toContain("送来家书");
  const selected = JSON.stringify(await invoke(options, "read_skill_resource", { path: "book/characters", names: ["姐姐"] }));
  expect(selected).toContain("保管钥匙");
  expect(selected).not.toContain("信使");
});
it("audits the current draft against the composer context and returns findings without forced revision", async () => {
  const audit = vi.fn().mockResolvedValue({ passed: false, issues: [{ description: "检查钥匙归属" }], tokenUsage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 } });
  vi.mocked(ContinuityAuditor).mockImplementation(() => ({ auditChapter: audit }) as never);
  vi.mocked(runChapterWritingSession).mockImplementation(async options => {
    expect(await options.check!("continuity", content)).toMatchObject({ passed: false });
    return { content, usage: { tokens: 2, costUsd: 0 } };
  });
  const result = await new CreationCycleAgent(context as never).writeChapter(request());
  expect(audit).toHaveBeenCalledWith("/tmp/books/context-book", content, 2, undefined, expect.objectContaining({ chapterIntent: expect.any(String) }));
  expect(result.content).toBe(content);
  expect((result.usage as { tokens: number }).tokens).toBe(6);
});
it("returns short length candidates to the model instead of silently vetoing them", async () => {
  const normalizer = vi.spyOn(LengthNormalizerAgent.prototype, "normalizeChapter").mockResolvedValue({ normalizedContent: "精简候选", applied: true, finalCount: 4 } as never);
  vi.mocked(runChapterWritingSession).mockImplementation(async options => {
    expect((await options.normalize!("长".repeat(20000))).content).toBe("精简候选");
    return { content, usage: { tokens: 0, costUsd: 0 } };
  });
  try { expect((await new CreationCycleAgent(context as never).writeChapter(request())).content).toBe(content); }
  finally { normalizer.mockRestore(); }
});
it("passes the chapter Agent's explicit length target to the existing normalizer", async () => {
  const normalizer = vi.spyOn(LengthNormalizerAgent.prototype, "normalizeChapter").mockResolvedValue({ normalizedContent: "修订候选。", applied: true, finalCount: 6 } as never);
  vi.mocked(runChapterWritingSession).mockImplementation(async options => {
    await options.normalize!("长".repeat(6000), 3000);
    return { content, usage: { tokens: 0, costUsd: 0 } };
  });
  try {
    await new CreationCycleAgent(context as never).writeChapter(request());
    expect(normalizer).toHaveBeenCalledWith(expect.objectContaining({ lengthSpec: expect.objectContaining({ target: 3000 }) }));
  } finally { normalizer.mockRestore(); }
});
it("starts from the selected mother-book index even if retrieval is unavailable until explicitly requested", async () => {
  vi.mocked(sourceReferenceOrSkip).mockResolvedValue("母本查证片段");
  vi.mocked(runChapterWritingSession).mockImplementation(async options => {
    expect(sourceReferenceOrSkip).not.toHaveBeenCalled();
    expect(options.materials).not.toContain("母本查证片段");
    expect(options.instructions).toContain("novel-source-selected");
    await invoke(options, "read_skill_resource", { path: "book/mother-source", query: "对应转折" });
    return { content, usage: { tokens: 0, costUsd: 0 } };
  });
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, templateIds: ["novel-source-selected"] } });
  expect(sourceReferenceOrSkip).toHaveBeenLastCalledWith(expect.objectContaining({ query: "对应转折", chapterStart: 2 }));
});

it("supplies the current saved chapter as a revision starting point without modifying it before delivery", async () => {
  const persistence = getBookPersistence();
  await persistence.saveChapters("context-book", [{ meta: { number: 2, title: "来信", status: "ready-for-review", wordCount: 8, createdAt: "now", updatedAt: "now" }, objectPath: "chapters/0002.md", contentSha256: "old" }]);
  await persistence.putFile("context-book", "chapters/0002.md", "作者已有正文");
  vi.mocked(runChapterWritingSession).mockImplementation(async options => {
    expect(options.initialDraft).toBe("作者已有正文");
    expect(options.materials).toContain("只修改章末");
    expect(await persistence.readFile("context-book", "chapters/0002.md")).toBe("作者已有正文");
    return { content, usage: { tokens: 0, costUsd: 0 } };
  });
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), reviewFeedback: "只修改章末" });
});

it.each([
  { name: "repeated cards", cards: [{ name: "姐姐", bio: "保管钥匙。" }, { name: "姐姐", bio: "保管钥匙。" }] },
  { name: "distinct cards", cards: [{ name: "姐姐", bio: "保管钥匙。" }, { name: "信使", bio: "送来家书。" }] },
])("separates every closed agent-card block before settlement and final chapter output ($name)", async ({ cards }) => {
  const prose = "# 第2章 来信\n姐姐打开了信。\n```json\n{\"signal\":\"敲门\"}\n```\n信使仍在门外。";
  const tagged = cards.map(card => `<AGENTS_JSON>${JSON.stringify({ roles: [card] })}</AGENTS_JSON>`).join("");
  const onStageText = vi.fn();
  vi.mocked(runChapterWritingSession).mockResolvedValue({ content: prose + tagged, usage: { tokens: 2, costUsd: 0 } });

  const result = await new CreationCycleAgent({ ...context, onStageText } as never).writeChapter(request());

  expect(result.content).toBe(prose);
  expect(result.agents).toEqual(cards.map(card => expect.objectContaining(card)));
  expect(settleCreationChapter).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ content: prose }));
  expect(onStageText).toHaveBeenCalledWith(expect.objectContaining({ phase: "complete", stage: "chapter_write", text: prose }));
});

it("keeps valid later cards when an earlier closed card block cannot be parsed", async () => {
  const prose = "# 第2章 来信\n姐姐仍保管着钥匙。";
  vi.mocked(runChapterWritingSession).mockResolvedValue({
    content: prose + '<AGENTS_JSON>{"roles":[</AGENTS_JSON><agents_json>{"roles":[{"name":"信使","bio":"送来家书。"}]}</agents_json>',
    usage: { tokens: 2, costUsd: 0 },
  });

  const result = await new CreationCycleAgent(context as never).writeChapter(request());

  expect(result.content).toBe(prose);
  expect(result.agents).toEqual([expect.objectContaining({ name: "信使", bio: "送来家书。" })]);
});

it("inlines lean state/hooks/profile references for CHAPTER_CHANGES_JSON and serves full state via book/state",async()=>{
 const persistence=getBookPersistence();
 await persistence.putFile("context-book","story/current_state.md","## 当前状态\n- 所在地：旧宅\n- 当前目标：寻找钥匙");
 await persistence.putFile("context-book","story/pending_hooks.md","| ID | 起始章 | 类型 | 状态 | 最近推进 | 预计回收 | 备注 |\n| --- | --- | --- | --- | --- | --- | --- |\n| H01 | 1 | 钥匙之谜 | 未回收 | 1 | 揭晓钥匙 | 姐姐藏着钥匙 | ");
 await new CreationCycleAgent(context as never).writeChapter({...request(),character:{roles:[{uid:"sister",name:"姐姐",bio:"守着旧宅。"}]},cyclePlan:{active_chapter:{title:"钥匙",goal:"姐姐寻找钥匙"}}});
 const options=vi.mocked(runChapterWritingSession).mock.calls[0]![0];
 // L2 user prompt carries lean hookId + profile:UID anchor so <CHAPTER_CHANGES_JSON> works in 1 turn; L1 system prompt stays clean.
 for(const marker of ["profile:sister","H01","寻找钥匙"]) expect(options.materials).toContain(marker);
 expect(options.instructions).not.toContain("姐姐藏着钥匙");
 const state=JSON.stringify(await invoke(options,"read_skill_resource",{path:"book/state"}));
 for(const marker of ["profile:sister","姐姐藏着钥匙","寻找钥匙"]) expect(state).toContain(marker);
 expect(composeGovernedChapter).not.toHaveBeenCalled();
});

it("returns same-response changes separately from pure prose without another writing request",async()=>{
 const prose="# 第2章 来信\n姐姐接过钥匙。";
 vi.mocked(runChapterWritingSession).mockResolvedValue({content:prose+'<CHAPTER_CHANGES_JSON>'+JSON.stringify({runtimeStateDelta:{chapter:2,currentStatePatch:{currentLocation:"旧宅"}},profiles:[{ref:"profile:sister",fields:{bio:"姐姐守着旧宅，本章接过钥匙。"},evidence:[{field:"bio",quote:"姐姐接过钥匙"}]}]})+'</CHAPTER_CHANGES_JSON>',usage:{tokens:2,costUsd:0}});
 await new CreationCycleAgent(context as never).writeChapter({...request(),character:{roles:[{uid:"sister",name:"姐姐",bio:"守着旧宅。"}]}});
 expect(runChapterWritingSession).toHaveBeenCalledOnce();
 expect(settleCreationChapter).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({content:prose,changes:expect.objectContaining({profileChanges:[expect.objectContaining({uid:"sister"})],runtimeStateDelta:expect.objectContaining({chapter:2})})}));
});
