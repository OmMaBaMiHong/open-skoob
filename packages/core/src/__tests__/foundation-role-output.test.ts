import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreationFoundationAgent, type CreationFoundationAgentContext } from "../agents/creation-foundation.js";
import type { AgentSync } from "../agents/agent-sync.js";
import { registerAgentSync, unregisterAgentSync } from "../creation-loop/agent-sync-registry.js";
import { createFoundationHandlers, type CreationFoundationPort, type FoundationRole } from "../creation-loop/foundation-adapter.js";
import { runSummaryOutline, type SummaryOutlineOptions } from "../creation-loop/summary-outline.js";
import { chatCompletion } from "../llm/provider.js";
import { __resetBookPersistence, getBookPersistence } from "../state/book-persistence.js";
import { readFileSync } from "node:fs";
import { createOutlineCheckpoints } from "../creation-loop/outline-checkpoints.js";

vi.mock("../llm/provider.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../llm/provider.js")>(),
  chatCompletion: vi.fn(),
}));

const input = { bookId: "role-output", platform: "qidian", language: "zh", inspiration: "门钥有代价", genreId: "mystery", style: "克制", templateIds: [], targetChapters: 30, chapterWordCount: 2000, strategy: "fast" };
const worldview = { storyFrame: "门钥开启旧城", bookRules: "使用门钥会遗失记忆" };
const titleSynopsis = { title: "旧城门钥", synopsis: "守门人寻找丢失的记忆" };
const target = { name: "门钥", tier: "minor" as const, type: "background", content: "# 门钥\n完整门钥档案", bio: "每次开门遗失一段记忆" };
const extra = { name: "守门人", tier: "major" as const, type: "supporting", content: "# 守门人\n完整额外人物档案", bio: "坚持记录每次失忆" };
const usage = { tokens: 7, costUsd: 0 };

function options(roles: readonly FoundationRole[], events: unknown[] = []): SummaryOutlineOptions {
  return {
    request: { input, signal: new AbortController().signal }, model: "fixture", commonText: "确认事实", skillMarkdown: "总纲", characterSkillMarkdown: "档案",
    worldview, titleSynopsis,
    generate: vi.fn(async (_key, _label, _prompt, schema) => ({
      output: schema.parse({ storyOverview: "完整总纲", bigCycles: [{ title: "开门", goal: "发现开门代价" }], pendingHooks: ["失忆来源"], entities: [{ name: target.name, type: "道具", description: "开启旧城" }], roles }), usage,
    })) as SummaryOutlineOptions["generate"],
    characters: vi.fn(async () => ({ output: { roles }, usage })),
    onStageText: event => { events.push(event); },
  };
}

async function savedStages() {
  const storage = getBookPersistence();
  const files = await storage.listFiles(input.bookId);
  return Promise.all(files.filter(path => path.includes("/" ) && path.endsWith(".json")).map(async path => ({ path, content: (await storage.readFile(input.bookId, path))! })));
}

beforeEach(() => { __resetBookPersistence(); vi.mocked(chatCompletion).mockReset(); unregisterAgentSync(); });
afterEach(() => { unregisterAgentSync(); vi.restoreAllMocks(); __resetBookPersistence(); });

describe("complete role output acceptance", () => {
  it("keeps one complete draft near the current target and applies revisions requested by the author", () => {
    const skill = readFileSync(new URL("../creation-loop/skills/小说正文-Skill.md", import.meta.url), "utf8");
    expect(skill).toContain("首次正文按当前生效的目标 N 安排各场篇幅，写到 N 左右");
    expect(skill).toContain("一次输出完整正文；不自行安排审校、篇幅调整、补写或修订，这些仅在作者明确要求时执行");
    expect(skill).toContain("作者本次明确篇幅要求优先于作品默认值");
    expect(skill).not.toContain("字数落在章纲目标允许的浮动范围");
    expect(skill).not.toContain("不合适就自行修改");
    expect(skill).not.toContain("篇幅调整都按实际问题选用");
    for (const retiredTool of ["save_draft", "append_draft", "edit_draft"]) expect(skill).not.toContain(retiredTool);
  });
  it("accepts all 31 same-response outline cards without generating per-entity archives", async () => {
    const roles = Array.from({ length: 31 }, (_, index) => ({ ...target, name: `设定${index + 1}` }));
    const run = options(roles);
    run.generate = vi.fn(async (_key, _label, _prompt, schema) => ({ output: schema.parse({
      storyOverview: "完整总纲", bigCycles: [{ title: "开门", goal: "发现开门代价" }],
      entities: roles.map(role => ({ name: role.name, type: "道具", description: "已有事实" })), roles,
    }), usage })) as SummaryOutlineOptions["generate"];

    const result = await runSummaryOutline(run);

    expect(result.output.roles).toEqual(roles);
    expect(run.generate).toHaveBeenCalledOnce();
    expect(run.characters).not.toHaveBeenCalled();
  });

  it("preserves a worldview lacking cards without an automatic paid backfill", async () => {
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify(worldview), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "fixture", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);

    const result = await agent.generateWorldview({ input, signal: new AbortController().signal });

    expect(result.output).toMatchObject(worldview);
    expect(chatCompletion).toHaveBeenCalledOnce();
    expect(result.output.roles).toEqual([]);
  });

  it("retains missing outline cards as pending instead of invoking character generation", async () => {
    const run = options([]);
    const result = await runSummaryOutline(run);
    expect(result.output.roles).toEqual([]);
    expect(result.output).toMatchObject({ pendingEntities: [expect.objectContaining({ name: target.name })] });
    expect(run.generate).toHaveBeenCalledOnce();
    expect(run.characters).not.toHaveBeenCalled();
  });

  it("reuses a confirmed complete card when the outline repeats only a partial card", async () => {
    const run = options([{ name: target.name, tier: "minor", content: "# 门钥" }]);
    run.worldview = { ...worldview, roles: [target] };
    expect((await runSummaryOutline(run)).output.roles).toEqual([target]);
    expect(run.characters).not.toHaveBeenCalled();
  });

  it("passes same-response structured facts to graph projection only after profiles are saved", async () => {
    const order: string[] = [];
    const relations = [{ from: target.name, to: extra.name, type: "持有", evidence: "世界设定" }];
    registerAgentSync({ syncAfterStep: vi.fn(async () => { order.push("profiles"); }) } as unknown as AgentSync);
    const enhanceGraph = vi.fn(async (value: { output?: Readonly<Record<string, unknown>> }) => {
      order.push("relations");
      expect(value.output).toMatchObject({ entities: [{ name: target.name }], relations });
    });
    const handlers = createFoundationHandlers({ generateWorldview: async () => ({ output: { ...worldview, roles: [target, extra], entities: [{ name: target.name }], relations }, usage }) } as unknown as CreationFoundationPort, { enhanceGraph });
    const result = await handlers.worldview({ input: { ...input, tianyanGraphId: "this-book-graph" }, confirmedOutputs: {},
      context: { workflowId: "workflow-world-structured", stepId: "worldview", attempt: 1, signal: new AbortController().signal, artifacts: { write: vi.fn(async () => ({ id: "world" })) } },
    } as never);
    expect(order).toEqual(["profiles", "relations"]);
    expect(result.output.relations).toEqual(relations);
  });

  it("accepts additional cards without changing their identities or applying the target's entity type", async () => {
    const cards = [
      { ...extra, persona: "守门人性格", appearance: "灰衣", goal: "保留记忆", conflict: "记忆流失", abilities: "辨认门钥", relationships: "门钥的持有人", plot_weight: 50 },
      { ...target, persona: "旧城的钥匙", appearance: "铜钥", goal: "开启城门", conflict: "消耗记忆", abilities: "开门", relationships: "守门人持有", plot_weight: 20 },
    ];
    vi.mocked(chatCompletion).mockResolvedValue({ content: JSON.stringify({ roles: cards }), usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
    const agent = new CreationFoundationAgent({ model: "fixture", client: {}, skills: {}, projectRoot: "/tmp" } as CreationFoundationAgentContext);

    const result = await agent.generateCharacters({ input, signal: new AbortController().signal, worldview, titleSynopsis,
      outline: { volumeMap: "发现门钥", pendingHooks: "失忆来源" }, characterNames: [target.name], characterContext: "已有总纲",
      archiveEntity: { name: target.name, type: "道具", description: "开启旧城" } });

    expect(result.output.roles.map(role => role.name)).toEqual([extra.name, target.name]);
    expect(result.output.roles[0]).toMatchObject({ name: extra.name, type: extra.type, bio: extra.bio });
    expect(result.output.roles[0].content).not.toContain("设定类型：道具");
    expect(result.output.roles[1].content).toContain("设定类型：道具");
    expect(chatCompletion).toHaveBeenCalledOnce();
  });

  it("stores every same-response card and resumes its checkpoint without another generation", async () => {
    const run = options([extra, target]);
    const result = await runSummaryOutline(run);
    expect(result.output.roles).toEqual([extra, target]);
    expect(run.characters).not.toHaveBeenCalled();
    const checkpoint = (await savedStages()).find(entry => JSON.parse(entry.content).key === "summary")!;
    expect(JSON.parse(checkpoint.content).output.roles).toEqual([extra, target]);
    const resumed = options([]);
    expect((await runSummaryOutline(resumed)).output.roles).toEqual([extra, target]);
    expect(resumed.generate).not.toHaveBeenCalled();
    expect(resumed.characters).not.toHaveBeenCalled();
    expect(await getBookPersistence().readFile(input.bookId, checkpoint.path)).toBe(checkpoint.content);
  });

  it("keeps missing cards pending on ordinary recovery and only applies an explicit new generation", async () => {
    const first = options([extra]);
    const result = await runSummaryOutline(first);
    expect(result.output.roles).toEqual([extra]);
    expect(result.output.pendingEntities).toMatchObject([{ name: target.name }]);
    const checkpoint = (await savedStages()).find(entry => JSON.parse(entry.content).key === "summary")!;
    const resumed = options([target]);
    expect((await runSummaryOutline(resumed)).output.roles).toEqual([extra]);
    expect(resumed.generate).not.toHaveBeenCalled();
    expect(resumed.characters).not.toHaveBeenCalled();
    const rework = options([target]);
    rework.request = { ...rework.request, input: { ...rework.request.input, outlineGenerationRevision: "author-rejected-event" } };
    expect((await runSummaryOutline(rework)).output.roles).toEqual([target]);
    expect(rework.generate).toHaveBeenCalledOnce();
    expect(await getBookPersistence().readFile(input.bookId, checkpoint.path)).toBe(checkpoint.content);
  });

  it("reads a previously paid per-entity archive without rewriting its bytes or generating missing cards", async () => {
    const first = await runSummaryOutline(options([]));
    const { roles: _roles, pendingEntities: _pending, ...outline } = first.output;
    const checkpoint = await createOutlineCheckpoints({ bookId: input.bookId, buildKey: first.output.buildKey!, model: "fixture", metadata: {} });
    await checkpoint.stage(`character-${target.name}`, { entity: first.output.entities![0], outline }, value => value as { roles: FoundationRole[] }, async () => ({ output: { roles: [target] }, usage }));
    const saved = (await savedStages()).find(entry => JSON.parse(entry.content).key === `character-${target.name}`)!;
    const resumed = options([]);
    expect((await runSummaryOutline(resumed)).output.roles).toEqual([target]);
    expect(resumed.generate).not.toHaveBeenCalled();
    expect(resumed.characters).not.toHaveBeenCalled();
    expect(await getBookPersistence().readFile(input.bookId, saved.path)).toBe(saved.content);
  });

  it("keeps every card in the artifact and same-book sync while removing model-selected UIDs", async () => {
    const returned = [{ ...extra, uid: "another-book-uid", agent_uid: "another-book-uid" }, target];
    const syncAfterStep = vi.fn(async () => ({}));
    registerAgentSync({ syncAfterStep } as unknown as AgentSync);
    const write = vi.fn(async () => ({ id: "outline-result" }));
    const handlers = createFoundationHandlers({ generateOutline: async () => runSummaryOutline(options(returned)) } as unknown as CreationFoundationPort);

    const result = await handlers.outline({ input, confirmedOutputs: { worldview, title_synopsis: titleSynopsis },
      context: { workflowId: "workflow-role-output", stepId: "outline", attempt: 1, signal: new AbortController().signal, artifacts: { write }, recordUsage: vi.fn() },
    } as never);

    expect(result.output.roles).toMatchObject([extra, target]);
    const artifact = JSON.parse((write.mock.calls[0] as unknown as [{ content: string }])[0].content);
    expect(artifact.roles).toMatchObject([extra, target]);
    expect(syncAfterStep).toHaveBeenCalledOnce();
    const [bookId, synced] = syncAfterStep.mock.calls[0] as unknown as [string, { roles: Array<Record<string, unknown>> }];
    expect(bookId).toBe(input.bookId);
    expect(synced.roles).toMatchObject([extra, target]);
    expect(synced.roles.every(role => role.uid === undefined && role.agent_uid === undefined)).toBe(true);
  });
});
