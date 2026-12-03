import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { CreationCycleAgent } from "../agents/creation-cycle.js";
import { composeGovernedChapter } from "../agents/composer.js";
import { ContinuityAuditor } from "../agents/continuity.js";
import { WriterAgent } from "../agents/writer.js";
import { StateValidatorAgent } from "../agents/state-validator.js";
import { chatCompletion } from "../llm/provider.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";
import { setBookPersistence } from "../state/book-persistence.js";

vi.mock("../llm/provider.js", async original => ({ ...await original<typeof import("../llm/provider.js")>(), chatCompletion: vi.fn() }));
vi.mock("../creation-loop/skill-assembly.js", async original => ({ ...await original<typeof import("../creation-loop/skill-assembly.js")>(), renderSkill: () => "写正文", getStepSkillProtocol: vi.fn().mockResolvedValue({ markdown: "写正文" }), getSettlementSummarySpec: vi.fn().mockResolvedValue(""), getSceneBeatSpec: vi.fn().mockResolvedValue(""), getChapterOutlineDirectorySpec: vi.fn().mockResolvedValue("") }));
vi.mock("../creation-loop/source-reference.js", () => ({ sourceReferenceBase: () => ({}), sourceReferenceOrSkip: vi.fn().mockResolvedValue("") }));
vi.mock("../agents/creation-chapter-detail.js", () => ({ ensureCreationChapterOutline: vi.fn(async (_context, input) => ({ cyclePlan: input.cyclePlan, usage: { tokens: 0, costUsd: 0 } })) }));
vi.mock("../agents/composer.js", async original => ({ ...await original<typeof import("../agents/composer.js")>(), composeGovernedChapter: vi.fn() }));
vi.mock("../agents/continuity.js", () => ({ ContinuityAuditor: vi.fn() }));
vi.mock("../agents/writer.js", () => ({ WriterAgent: vi.fn() }));
vi.mock("../agents/state-validator.js", () => ({ StateValidatorAgent: vi.fn() }));
vi.mock("../agents/rules-reader.js", async original => ({ ...await original<typeof import("../agents/rules-reader.js")>(), readGenreProfile: vi.fn().mockResolvedValue({ profile: { numericalSystem: false } }) }));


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
  input: { bookId: "recovery-book", chapterPlanStepId: "chapter_plan-2", chapterNumber: 2, chapterWordCount: 2000, language: "zh", chapterGenerationRevision: "workflow:initial" },
  signal: new AbortController().signal,
  parentExecution: { workflowId: "recovery-workflow", stepId: "chapter_write-2", attempt: 1 },
  cyclePlan: { active_chapter: { title: "来信", goal: "寻找来信的主人" } },
  worldview: { rules: "来信不得丢失" }, character: { roles: [] }, tianyanContext: "",
});

beforeEach(async () => {
  vi.clearAllMocks(); __resetBookPersistence();
  await getBookPersistence().saveBook({ id: "recovery-book", title: "书", genre: "fantasy", language: "zh" } as never);
  await getBookPersistence().putFile("recovery-book", "chapters/0001_前章.md", "已经确认的前章");
  await getBookPersistence().putFile("recovery-book", "story/current_state.md", "旧状态");
  vi.mocked(composeGovernedChapter).mockResolvedValue({ contextPackage: { chapter: 2, selectedContext: [] }, ruleStack: { chapter: 2, rules: [] } } as never);
  vi.mocked(chatCompletion).mockResolvedValue({ content:responseContent, usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } });
  audit.mockReset().mockResolvedValue({ passed: true, issues: [] });
  settle.mockReset().mockResolvedValue({ chapterNumber: 2, title: "来信", content, updatedState: "新状态", updatedHooks: "伏笔", workflowUsage: { tokens: 3, costUsd: 0 } });
  validate.mockReset().mockResolvedValue({ passed: true, warnings: [], workflowUsage: { tokens: 4, costUsd: 0 } });
  save.mockReset().mockImplementation(async () => {
    await getBookPersistence().putFile("recovery-book", "chapters/0002_来信.md", content);
  });
  vi.mocked(ContinuityAuditor).mockImplementation(() => ({ auditChapter: audit }) as never);
  vi.mocked(WriterAgent).mockImplementation(() => ({ settleChapterState: settle, saveChapter: save, saveNewTruthFiles: vi.fn() }) as never);
  vi.mocked(StateValidatorAgent).mockImplementation(() => ({ validate }) as never);
});


// The protocol is tested on a durable PG facade in an isolated schema. This does not
// claim production object-store conditional writes or provider-model acceptance.
import { createPgTestStore, hasTestDatabase } from "./helpers/pg-store.js";
import { WorkflowHarness } from "../workflow/harness.js";
import { createCreationLoopExecutors, type CreationLoopStepHandler } from "../creation-loop/service.js";
import { createChapterWriteHandler } from "../creation-loop/chapter-write-adapter.js";
import { registerSimulationHooks, unregisterSimulationHooks } from "../creation-loop/simulation-hooks-registry.js";
import type { BookPersistence } from "../state/book-persistence.js";
import type { WorkflowArtifactWriter, WorkflowStepExecutor } from "../workflow/contracts.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { unregisterSimulationHooks("recovery-book"); __resetBookPersistence(); await Promise.all(cleanups.splice(0).map(cleanup => cleanup())); });

describe.runIf(hasTestDatabase)("chapter durable restart with PG workflow leases and PG-backed source facade", () => {
  it("derives a stable chapter generation from the persisted rejection event, independently of attempt", async () => {
    const pg = await createPgTestStore("chapter-generation"); cleanups.push(pg.cleanup);
    const seen: Array<{ attempt: number; revision: unknown }> = [];
    const handler: CreationLoopStepHandler = async execution => {
      seen.push({ attempt: execution.context.attempt, revision: execution.input.chapterGenerationRevision });
      if (seen.length === 1) throw new Error("503 interrupted");
      return { artifacts: [], output: { content } };
    };
    const artifactStore: WorkflowArtifactWriter = { write: async () => { throw new Error("unused"); }, verify: async () => true };
    const reopen = () => { const store=pg.reopen(); return new WorkflowHarness({ eventStore: store, artifactStore, executors: createCreationLoopExecutors(store, { intent: handler, worldview: handler, title_synopsis: handler, outline: handler, character: handler, chapter_plan: handler, chapter_write: handler }) }); };
    const first = reopen();
    await first.start({ id: "generation", mode: "write", steps: [{ id: "chapter_write-2", type: "chapter_write", version: 1, input: request().input, requiresReview: true }] });
    await expect(first.runNext("generation")).rejects.toThrow("503 interrupted");
    const restarted = reopen(); await restarted.resume("generation"); await restarted.runNext("generation");
    expect(seen).toEqual([{ attempt: 1, revision: "generation:initial" }, { attempt: 2, revision: "generation:initial" }]);
    await restarted.review("generation", "chapter_write-2", { decision: "reject", feedback: "" });
    const rejection = (await pg.store.read("generation")).at(-1)!;
    const afterRejection = reopen(); await afterRejection.resume("generation"); await afterRejection.runNext("generation");
    expect(seen.at(-1)).toEqual({ attempt: 3, revision: rejection.id });
  });

  it.each([ ["fast", "review"], ["fast", "auto"], ["simulate", "review"], ["simulate", "auto"] ] as const)("%s/%s reopens the store and retries persistence from the saved prose without regenerating", async (strategy, policy) => {
    const pg = await createPgTestStore("chapter-recovery"); cleanups.push(pg.cleanup);
    await pg.schema.pool.query("CREATE TABLE chapter_test_files(book_id text NOT NULL, path text NOT NULL, content text NOT NULL, PRIMARY KEY(book_id,path)); CREATE TABLE chapter_test_books(book_id text PRIMARY KEY, config jsonb NOT NULL)");
    let fail = true;
    function durablePersistence(): BookPersistence {
      return {
        async saveBook(config) { await pg.schema.pool.query("INSERT INTO chapter_test_books VALUES ($1,$2) ON CONFLICT(book_id) DO UPDATE SET config=excluded.config", [config.id, config]); },
        async loadBook(bookId) { return (await pg.schema.pool.query("SELECT config FROM chapter_test_books WHERE book_id=$1", [bookId])).rows[0]?.config ?? null; },
        async listBooks() { return (await pg.schema.pool.query("SELECT book_id FROM chapter_test_books")).rows.map(row => row.book_id); },
        async deleteBook() { throw new Error("test scope forbids deleting books"); },
        async listChapters() { return []; }, async saveChapters() { throw new Error("test scope has no chapter index writer"); },
        async readFile(bookId,path) { return (await pg.schema.pool.query("SELECT content FROM chapter_test_files WHERE book_id=$1 AND path=$2", [bookId,path])).rows[0]?.content ?? null; },
        async putFile(bookId,path,text) {
          if (fail && path === "story/pending_hooks.md") { fail=false; throw new Error("formal hooks write interrupted"); }
          await pg.schema.pool.query("INSERT INTO chapter_test_files VALUES($1,$2,$3) ON CONFLICT(book_id,path) DO UPDATE SET content=excluded.content",[bookId,path,text]);
        },
        async listFiles(bookId) { return (await pg.schema.pool.query("SELECT path FROM chapter_test_files WHERE book_id=$1",[bookId])).rows.map(row => row.path); },
        async deleteFile(bookId,path) { await pg.schema.pool.query("DELETE FROM chapter_test_files WHERE book_id=$1 AND path=$2",[bookId,path]); },
      };
    }
    setBookPersistence(durablePersistence());
    await getBookPersistence().saveBook({ id: "recovery-book", title: "书", genre: "fantasy", language: "zh" } as never);
    await getBookPersistence().putFile("recovery-book", "story/current_state.md", "旧状态");
    await getBookPersistence().putFile("recovery-book", "chapters/0001_前章.md", "已经确认的前章");
    const simulation = vi.fn().mockResolvedValue("仿真证据");
    registerSimulationHooks("recovery-book", { preChapterSimulation: simulation } as never);
    const artifacts = new Map<string,string>();
    const artifactStore: WorkflowArtifactWriter = {
      async write(req) { const text=String(req.content); const key=`${req.workflowId}/${req.stepId}/${req.artifactId}`; artifacts.set(key,text); return { id:req.artifactId,workflowId:req.workflowId,stepId:req.stepId,kind:req.kind,key,sha256:digest(text),schemaVersion:req.schemaVersion,size:Buffer.byteLength(text) }; },
      async verify(ref) { const text=artifacts.get(ref.key); return text!==undefined && digest(text)===ref.sha256; },
    };
    const cyclePlan = { active_chapter: request().cyclePlan.active_chapter, chapters: [{ chapter_num:2, ...request().cyclePlan.active_chapter }] };
    function makeHarness(store: typeof pg.store) {
      const agent = new CreationCycleAgent(context as never);
      const handler = createChapterWriteHandler(agent).chapter_write;
      const chapter: WorkflowStepExecutor = { type:"chapter_write",version:1,fingerprint:input=>digest(JSON.stringify(input)),
        execute(ctx,input) { return handler({ context:ctx,input,confirmedOutputs:{ "chapter_plan-2":cyclePlan, worldview:request().worldview, outline:{entities:[]} } }); } };
      return new WorkflowHarness({eventStore:store,artifactStore,executors:[chapter]});
    }
    const wf=`recovery-${strategy}-${policy}`;
    const first=makeHarness(pg.store);
    await first.start({id:wf,mode:"write",steps:[{id:"chapter_write-2",type:"chapter_write",version:1,input:{...request().input,chapterGenerationRevision:`${wf}:initial`,targetChapters:2,strategy,approvalPolicy:policy},requiresReview:policy==="review"}]});
    await expect(first.runNext(wf)).rejects.toThrow("formal hooks write interrupted");
    expect((await first.status(wf)).steps[0]?.attempt).toBe(1);
    await pg.store.close(); __resetBookPersistence(); setBookPersistence(durablePersistence());
    const reopened=makeHarness(pg.reopen());
    await reopened.resume(wf); await reopened.runNext(wf);
    const final=await reopened.status(wf);
    expect(final.steps[0]).toMatchObject({attempt:2,status:policy==="review"?"awaiting_review":"confirmed"});
    expect(chatCompletion).toHaveBeenCalledOnce(); expect(settle).not.toHaveBeenCalled(); expect(validate).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    expect((await getBookPersistence().readFile("recovery-book","story/pending_hooks.md"))).toContain("伏笔");
    expect(await getBookPersistence().readFile("recovery-book","chapters/0001_前章.md")).toBe("已经确认的前章");
    expect(await getBookPersistence().readFile("recovery-book","chapters/0002_来信.md")).toBe(content);
    if(policy==="review") { await reopened.review(wf,"chapter_write-2",{decision:"confirm"}); expect((await reopened.status(wf)).steps[0]?.status).toBe("confirmed"); }
    expect(simulation).toHaveBeenCalledTimes(strategy==="simulate"?1:0);
  });
});
