import { beforeEach, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import { composeGovernedChapter } from "../agents/composer.js";
import { ContinuityAuditor } from "../agents/continuity.js";
import { WriterAgent } from "../agents/writer.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { chatCompletion } from "../llm/provider.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";
import { setBookPersistence } from "../state/book-persistence.js";
import { readGenreProfile, readBookLanguage } from "../agents/rules-reader.js";
import { loadWritingAgentSkill } from "../agents/prompt-skills.js";
import { loadPromptPackPrompt } from "../skills/prompt-pack.js";
import { ReviserAgent } from "../agents/reviser.js";
import { createChapterCheckpoints } from "../creation-loop/chapter-checkpoints.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", async original => ({ ...await original<typeof import("../creation-loop/skill-assembly.js")>(), renderSkill: () => "写正文", getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "写正文" }), getSettlementSummarySpec: vi.fn().mockResolvedValue(""), getSceneBeatSpec: vi.fn().mockResolvedValue(""), getChapterOutlineDirectorySpec: vi.fn().mockResolvedValue("") }));
vi.mock("../creation-loop/source-reference.js", () => ({ sourceReferenceBase: () => ({}), sourceReferenceOrSkip: vi.fn().mockResolvedValue("") }));
vi.mock("../agents/creation-chapter-detail.js", () => ({ ensureCreationChapterOutline: vi.fn(async (_context, input) => ({ cyclePlan: input.cyclePlan, usage: { tokens: 0, costUsd: 0 } })) }));
vi.mock("../agents/composer.js", async original => ({ ...await original<typeof import("../agents/composer.js")>(), composeGovernedChapter: vi.fn() }));
vi.mock("../agents/continuity.js", () => ({ ContinuityAuditor: vi.fn() }));
vi.mock("../agents/writer.js", () => ({ WriterAgent: vi.fn() }));
vi.mock("../agents/state-validator.js", () => ({ StateValidatorAgent: vi.fn() }));
vi.mock("../agents/rules-reader.js", async original => ({ ...await original<typeof import("../agents/rules-reader.js")>(), readGenreProfile: vi.fn(), readBookLanguage: vi.fn() }));
vi.mock("../agents/prompt-skills.js", async original => { const actual = await original<typeof import("../agents/prompt-skills.js")>(); return { ...actual, loadWritingAgentSkill: vi.fn(actual.loadWritingAgentSkill) }; });
vi.mock("../skills/prompt-pack.js", async original => { const actual = await original<typeof import("../skills/prompt-pack.js")>(); return { ...actual, loadPromptPackPrompt: vi.fn(actual.loadPromptPackPrompt) }; });


vi.mock("../agents/chapter-writing-session.js", () => ({ runChapterWritingSession: vi.fn(async options => {
  const response = await chatCompletion(options.context.client, options.context.model, [{ role: "system", content: options.instructions }, { role: "user", content: options.materials }]);
  return { content: response.content, usage: { tokens: response.usage.totalTokens, costUsd: 0 } };
}) }));

const content = "# 第2章 来信\n" + "他推开门，看见屋内的灯还亮着。".repeat(140);
const responseContent=content+'<CHAPTER_CHANGES_JSON>'+JSON.stringify({runtimeStateDelta:{chapter:2,currentStatePatch:{currentLocation:"新状态"},newHookCandidates:[{type:"伏笔",expectedPayoff:"解答来信",notes:"伏笔"}],chapterSummary:{chapter:2,title:"来信",events:"他推开门。"}},profiles:[]})+'</CHAPTER_CHANGES_JSON>';
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const audit = vi.fn();
const settle = vi.fn();
const validate = vi.fn();
const save = vi.fn();
const context = { model: "current-model", client: { _piModel: { contextWindow: 128_000 }, defaults: { maxTokens: 8_000 } }, projectRoot: "/tmp" };
const request = () => ({
  input: { bookId: "recovery-book", chapterNumber: 2, chapterWordCount: 2000, language: "zh", chapterGenerationRevision: "workflow:initial" },
  signal: new AbortController().signal,
  parentExecution: { workflowId: "recovery-workflow", stepId: "chapter_write-2", attempt: 1 },
  cyclePlan: { active_chapter: { title: "来信", goal: "寻找来信的主人" } },
  worldview: { rules: "来信不得丢失" }, character: { roles: [] }, tianyanContext: "",
});

beforeEach(async () => {
  vi.clearAllMocks(); __resetBookPersistence();
  vi.mocked(readGenreProfile).mockReset().mockResolvedValue({ profile: { numericalSystem: false, language: "zh", name: "测试流派" }, body: "固定规则" } as never);
  vi.mocked(readBookLanguage).mockReset().mockResolvedValue("zh");
  const actualSkills = await vi.importActual<typeof import("../agents/prompt-skills.js")>("../agents/prompt-skills.js");
  const actualPacks = await vi.importActual<typeof import("../skills/prompt-pack.js")>("../skills/prompt-pack.js");
  vi.mocked(loadWritingAgentSkill).mockReset().mockImplementation(actualSkills.loadWritingAgentSkill);
  vi.mocked(loadPromptPackPrompt).mockReset().mockImplementation(actualPacks.loadPromptPackPrompt);
  await getBookPersistence().saveBook({ id: "recovery-book", title: "书", genre: "fantasy", language: "zh" } as never);
  // 草稿行在 PG,不随内存持久层重置——用例间必须显式清,否则上个用例的草稿被下一个复用。
  await import("../db/chapter-draft-store.js").then(store => store.deleteChapterDraft("recovery-book", 2)).catch(() => undefined);
  await getBookPersistence().putFile("recovery-book", "chapters/0001_前章.md", "已经确认的前章");
  await getBookPersistence().putFile("recovery-book", "story/current_state.md", "旧状态");
  vi.mocked(composeGovernedChapter).mockResolvedValue({ contextPackage: { chapter: 2, selectedContext: [] }, ruleStack: { chapter: 2, rules: [] } } as never);
  vi.mocked(chatCompletion).mockResolvedValue({ content:responseContent, usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } });
  audit.mockReset().mockResolvedValue({ passed: true, issues: [] });
  settle.mockReset().mockResolvedValue({ chapterNumber: 2, title: "来信", content, updatedState: "新状态", updatedHooks: "伏笔", profileChanges: [], workflowUsage: { tokens: 3, costUsd: 0 } });
  validate.mockReset().mockResolvedValue({ passed: true, warnings: [], workflowUsage: { tokens: 4, costUsd: 0 } });
  save.mockReset().mockImplementation(async () => {
    await getBookPersistence().putFile("recovery-book", "chapters/0002_来信.md", content);
  });
  vi.mocked(ContinuityAuditor).mockImplementation(() => ({ auditChapter: audit }) as never);
  vi.mocked(WriterAgent).mockImplementation(() => ({ settleChapterState: settle, saveChapter: save, saveNewTruthFiles: vi.fn() }) as never);
  vi.mocked(StateValidatorAgent).mockImplementation(() => ({ validate }) as never);
});

it("resumes a failed final commit without regenerating the Agent result", async () => {
  save.mockRejectedValueOnce(new Error("injected-persist"));
  await expect(new CreationCycleAgent(context as never).writeChapter(request())).rejects.toThrow("injected-persist");
  const result = await new CreationCycleAgent(context as never).writeChapter({ ...request(), parentExecution: { ...request().parentExecution, attempt: 2 } });
  expect(result.content).toBe(content);
  expect(chatCompletion).toHaveBeenCalledOnce();
  expect(settle).not.toHaveBeenCalled();
  expect(await getBookPersistence().readFile("recovery-book", "chapters/0001_前章.md")).toBe("已经确认的前章");
});

it('keeps missing metadata visible on recovery without automatically paying for settlement',async()=>{
  vi.mocked(chatCompletion).mockResolvedValue({content,usage:{promptTokens:10,completionTokens:20,totalTokens:30}});
  settle.mockRejectedValueOnce(new Error('temporary reflector unavailable'));
  save.mockImplementation(async(_dir:string,output:{content:string;updatedState:string},_num:boolean,_lang:string,opts?:{skipStateFiles?:boolean})=>{
    await getBookPersistence().putFile('recovery-book','chapters/0002_来信.md',output.content);
    if(!opts?.skipStateFiles) await getBookPersistence().putFile('recovery-book','story/current_state.md',output.updatedState);
  });
  await new CreationCycleAgent(context as never).writeChapter(request());
  expect(await getBookPersistence().readFile('recovery-book','story/current_state.md')).toBe('旧状态');
  const restored=await new CreationCycleAgent(context as never).writeChapter({...request(),parentExecution:{...request().parentExecution,attempt:2}});
  expect(restored.content).toBe(content);
  expect(chatCompletion).toHaveBeenCalledOnce();
  expect(settle).not.toHaveBeenCalled();
  expect(await getBookPersistence().readFile('recovery-book','story/current_state.md')).toBe('旧状态');
});

it("reuses completed prose when legacy profile effects have no receipt and change recovered material identity", async () => {
  const original = { ...request(), character: { roles: [{ uid: "a_main", name: "主角", goal: "旧目标" }] } };
  await new CreationCycleAgent(context as never).writeChapter(original);
  const persistence = getBookPersistence();
  await persistence.saveChapters("recovery-book", [{ meta: { number: 2, title: "来信", status: "ready-for-review", createdAt: "now", updatedAt: "now" }, objectPath: "chapters/0002_来信.md", contentSha256: digest(content) }]);
  await persistence.putFile("recovery-book", "story/tianyan/agent_cards.json", JSON.stringify([{ uid: "a_main", name: "主角", goal: "本章更新后的目标" }]));
  const resumed = await new CreationCycleAgent(context as never).writeChapter({ ...original, character: { roles: [{ uid: "a_main", name: "主角", goal: "本章更新后的目标" }] }, parentExecution: { ...original.parentExecution, attempt: 2 } });
  expect(resumed.content).toBe(content);
  expect(chatCompletion).toHaveBeenCalledOnce();
  // 草稿行机制:付费正文保存在 chapter_draft,下游档案变化走重放对账,不再写检查点 facts。
  const draft = await import("../db/chapter-draft-store.js").then(store => store.loadChapterDraft("recovery-book", 2));
  expect(draft?.content).toBe(responseContent);
});

it("does not reopen a completed writer because execution recovery guidance changed", async () => {
  await new CreationCycleAgent(context as never).writeChapter(request());
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, executionGuidance: "只补图谱同步缺项" }, parentExecution: { ...request().parentExecution, attempt: 2 } });
  expect(chatCompletion).toHaveBeenCalledOnce();
});

it.each(["instruction", "feedback", "cyclePlan", "worldview"])("still generates a new writer result for explicit %s changes", async kind => {
  await new CreationCycleAgent(context as never).writeChapter(request());
  const changed = { ...request(),
    ...(kind === "instruction" ? { input: { ...request().input, authorInstruction: "改成第一人称" } } : {}),
    ...(kind === "feedback" ? { reviewFeedback: "重新写章末反转" } : {}),
    ...(kind === "cyclePlan" ? { cyclePlan: { active_chapter: { title: "来信", goal: "先辨认寄信人" } } } : {}),
    ...(kind === "worldview" ? { worldview: { rules: "来信必须在午夜打开" } } : {}),
  };
  await new CreationCycleAgent(context as never).writeChapter(changed);
  expect(chatCompletion).toHaveBeenCalledTimes(2);
});

it("keeps a later author edit to the formal prose during ordinary downstream recovery", async () => {
  await new CreationCycleAgent(context as never).writeChapter(request());
  const persistence = getBookPersistence();
  const edited = "# 第2章 来信\n作者亲自修改过的正文。";
  await persistence.saveChapters("recovery-book", [{ meta: { number: 2, title: "来信", status: "ready-for-review", createdAt: "now", updatedAt: "now" }, objectPath: "chapters/0002_来信.md", contentSha256: digest(edited) }]);
  await persistence.putFile("recovery-book", "chapters/0002_来信.md", edited);
  save.mockImplementation(async (_dir: string, output: { content: string }) => { await getBookPersistence().putFile("recovery-book", "chapters/0002_来信.md", `# 第2章 来信\n${output.content}`); });
  const read = persistence.readFile.bind(persistence);
  const unavailable = vi.spyOn(persistence, "readFile").mockImplementation((book, path) => {
    if (path === "chapters/0002_来信.md") throw new Error("temporarily unavailable");
    return read(book, path);
  });
  try {
    await expect(new CreationCycleAgent(context as never).writeChapter({ ...request(), parentExecution: { ...request().parentExecution, attempt: 2 } })).rejects.toThrow("temporarily unavailable");
    expect(await read("recovery-book", "chapters/0002_来信.md")).toBe(edited);
  } finally { unavailable.mockRestore(); }
  const resumed = await new CreationCycleAgent(context as never).writeChapter({ ...request(), parentExecution: { ...request().parentExecution, attempt: 2 } });
  expect(resumed.content).toBe(edited);
  expect(await persistence.readFile("recovery-book", "chapters/0002_来信.md")).toBe(edited);
  expect(chatCompletion).toHaveBeenCalledOnce();
});

it("does not start a separate semantic validator after same-response program projection", async () => {
  const persistence = getBookPersistence();
  validate.mockResolvedValueOnce({ passed: false, warnings: [{ description: "injected-validate" }] });
  // mock 忠实模拟真 saveChapter 的降级契约:skipStateFiles 时只落正文。
  save.mockImplementation(async (_dir: string, _out: unknown, _num: boolean, _lang: string, opts?: { skipStateFiles?: boolean }) => {
    const p = getBookPersistence();
    await p.putFile("recovery-book", "chapters/0002_来信.md", content);
    if (!opts?.skipStateFiles) {
      await p.putFile("recovery-book", "story/current_state.md", "新状态");
      await p.putFile("recovery-book", "story/pending_hooks.md", "伏笔");
    }
  });
  const progress = vi.fn();
  const result = await new CreationCycleAgent({ ...context, onExecutionProgress: progress } as never).writeChapter(request());
  expect(digest(result.content)).toBe(digest(content));
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith(expect.stringContaining("recovery-book"), expect.objectContaining({ chapterNumber: 2 }), false, "zh", { skipStateFiles: true });
  // 状态档案未被这次矛盾结算覆盖。
  expect(await persistence.readFile("recovery-book", "story/current_state.md")).toContain("新状态");
  expect(progress.mock.calls.some(([event])=>event.stage==="state-validator")).toBe(false);
  expect(chatCompletion).toHaveBeenCalledTimes(1);
  expect(settle).not.toHaveBeenCalled();
  expect(validate).not.toHaveBeenCalled();
});

it("explicit rewriting or author material changes regenerate this chapter without changing the previous confirmed chapter", async () => {
  await new CreationCycleAgent(context as never).writeChapter(request());
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, authorInstruction: "第一人称" } });
  await new CreationCycleAgent(context as never).writeChapter({ ...request(), input: { ...request().input, chapterGenerationRevision: "rejected-event" } });
  expect(chatCompletion).toHaveBeenCalledTimes(3);
  expect(await getBookPersistence().readFile("recovery-book", "chapters/0001_前章.md")).toBe("已经确认的前章");
});

it.each([
  "",
  '<CHAPTER_CHANGES_JSON>{"runtimeStateDelta":</CHAPTER_CHANGES_JSON>',
])("settles the newest regenerated draft after an interrupted save with optional metadata %s", async changes => {
  const persistence = getBookPersistence();
  const path = "chapters/0002_来信.md";
  const old = "# 第2章 来信\n旧稿";
  const fresh = "# 第2章 来信\n新稿";
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  await persistence.putFile("recovery-book", path, old);
  await persistence.saveChapters("recovery-book", [{
    meta: { number: 2, title: "来信", status: "ready-for-review", wordCount: 2, createdAt: updatedAt, updatedAt, auditIssues: [], lengthWarnings: [] },
    objectPath: path, contentSha256: digest(old),
  }]);
  vi.mocked(chatCompletion).mockResolvedValue({ content: fresh + changes, usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } });
  save.mockRejectedValueOnce(new Error("formal chapter save interrupted"));
  const revision = { ...request(), input: { ...request().input, chapterGenerationRevision: "new-generation-event" } };
  const agent = new CreationCycleAgent(context as never);

  await expect(agent.writeChapter(revision)).rejects.toThrow("formal chapter save interrupted");
  expect(await persistence.readFile("recovery-book", path)).toBe(old);
  const saved = await agent.writeChapter({ ...revision, parentExecution: { ...revision.parentExecution, attempt: 2 } });
  expect(saved.content).toBe(fresh);
  expect(save).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ content: "新稿" }), false, "zh", { skipStateFiles: true });
  expect(chatCompletion).toHaveBeenCalledOnce();
});

it("retries rewrite the complete bundle from the draft row after a partial write failed (2026-10-29 草稿行裁决)", async () => {
  const real = getBookPersistence(); let fail = true;
  setBookPersistence(Object.assign(Object.create(real), { async putFile(bookId: string, path: string, text: string) {
    if (fail && path === "story/pending_hooks.md") { fail = false; throw new Error("hooks unavailable"); }
    await real.putFile(bookId, path, text);
  } }));
  await expect(new CreationCycleAgent(context as never).writeChapter(request())).rejects.toThrow("hooks unavailable");
  expect(await real.readFile("recovery-book", "story/current_state.md")).toContain("新状态");
  const resumed = await new CreationCycleAgent(context as never).writeChapter({ ...request(), parentExecution: { ...request().parentExecution, attempt: 2 } });
  expect(chatCompletion).toHaveBeenCalledOnce(); expect(settle).not.toHaveBeenCalled(); expect(validate).not.toHaveBeenCalled();
  // 草稿行机制:重试=读库整份重写,不做"只补未写文件"的差别化重放。
  expect(save).toHaveBeenCalledTimes(2);
  expect((resumed.usage as { tokens: number }).tokens).toBe(0);
  expect(await real.readFile("recovery-book", "story/pending_hooks.md")).toContain("伏笔");
});
