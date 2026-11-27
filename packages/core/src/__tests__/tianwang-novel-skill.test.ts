import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { TianwangNovelIndex } from "@skoob/tianwang";
import { buildAgentSystemPrompt } from "../agent/agent-system-prompt.js";
import { normalizeSkillIdList } from "../interaction/action-envelope.js";
import { createSkillRegistry } from "../skills/registry.js";
import { createTianwangNovelSkillAgentTools } from "../tianwang/novel-skill-tools.js";
import { TianwangNovelSkillTools, type NovelSourcePort } from "../tianwang/novel-skill.js";
import { createUnifiedBookSkill, renderUnifiedBookSkillFiles, type BookTemplateData, type UnifiedBookSkill } from "../tianwang/template.js";
import { buildSourceLocator, type NovelSourceLocator } from "../tianwang/source-locator.js";
import type { AgentCard } from "../agents/agent-sync.js";
import { tianwangIndexFixture } from "./tianwang-index-fixture.js";

/**
 * 小说 Skill 是入口：skill → 书记录上的索引目录（链接）→ 原处。
 * 这里用内存里的「PG / 对象存储 / 图谱」替身，断言每一次读取都按目录里的链接走，
 * 不碰本机磁盘，也不从 skill 里读任何内容副本。
 */
describe("Tianwang novel Skill", () => {
  it("publishes a link-only Skill bound to one book record and index revision", () => {
    const fixture = createFixture();
    const skill = createUnifiedBookSkill(buildBookData(fixture), { kind: "source", id: "mystery" });

    expect(skill.name).toBe("雨城录 Skill");
    expect(skill.version).toBe(3);
    expect(skill.locator).toEqual({ kind: "source", id: "mystery" });
    expect(skill).not.toHaveProperty("summary");
    expect(skill).not.toHaveProperty("bookPath");
    expect(normalizeSkillIdList([skill.id])).toEqual([skill.id]);
    expect(skill.capabilities).toEqual(expect.arrayContaining(["query-index", "read-asset", "read-evidence", "explore-graph"]));
    expect(skill.indexRevision).toBe(fixture.index.sourceRevision);
    expect(createUnifiedBookSkill(buildBookData(fixture, { ...fixture.index, sourceRevision: "f".repeat(64) }), { kind: "source", id: "mystery" }).id)
      .not.toBe(skill.id);
    // SKILL.md 的 frontmatter 同样只有链接，没有磁盘路径。
    const manifest = renderUnifiedBookSkillFiles(skill).find((file) => file.name === "SKILL.md")!.content;
    expect(manifest).not.toContain("bookPath");
    expect(manifest).toContain("locator:");
  });

  it("injects source query guidance only when selected and leaves orchestration to the creation mode", () => {
    const fixture = createFixture();
    const skill = createUnifiedBookSkill(buildBookData(fixture), { kind: "source", id: "mystery" });
    const registry = createSkillRegistry({ skills: [skill] });
    const unselected = registry.resolveSkills({ sessionKind: "chat", instruction: "讨论雨城录的写法。" });
    const selected = registry.resolveSkills({ requestedSkills: [skill.id], sessionKind: "chat", instruction: "用这本小说做新故事。" });

    expect(unselected.usedSkills.map((candidate) => candidate.id)).not.toContain(skill.id);
    expect(skill.body).toContain("查询走图谱");
    expect(skill.body).not.toContain("混改");
    expect(skill.body).not.toContain("先确认");
    expect(buildAgentSystemPrompt(null, "zh", "chat", { skills: unselected })).not.toContain("查询走图谱");
    expect(buildAgentSystemPrompt(null, "zh", "chat", { skills: selected })).toContain("查询走图谱");
  });

  it("reads index, evidence, assets and graph through the book record's locator — never local disk", async () => {
    const fixture = createFixture();
    const tools = new TianwangNovelSkillTools({ port: fixture.port });

    const found = await tools.queryIndex({ skillId: fixture.skill.id, query: "沈砚", limit: 1 });
    expect(found).toMatchObject({
      skillId: fixture.skill.id,
      searchMode: "hybrid",
      results: [expect.objectContaining({
        nodeId: "chapter-1",
        // 摘要来自图谱章节卡，不是索引里的原文前缀。
        summary: "沈砚夜入雨城，听见钟声",
        citations: [expect.objectContaining({ nodeId: "chapter-1" })],
      })],
    });
    await expect(tools.readEvidence({ skillId: fixture.skill.id, nodeId: "chapter-1", maxCharacters: 12 })).resolves.toMatchObject({
      text: "第一章 雨夜\n沈砚进入雨",
      citation: expect.objectContaining({ nodeId: "chapter-1" }),
    });
    await expect(tools.readAsset({ skillId: fixture.skill.id, assetId: "沈砚" })).resolves.toMatchObject({
      found: true, asset: expect.objectContaining({ name: "沈砚", kind: "人物" }),
    });
    await expect(tools.exploreGraph({ skillId: fixture.skill.id, nodeId: "沈砚" })).resolves.toMatchObject({
      node: expect.objectContaining({ name: "沈砚" }),
      neighbors: [expect.objectContaining({ name: "雨城" })],
    });
    // 读到的每一个对象键都来自索引目录。
    expect([...new Set(fixture.reads)]).toEqual(expect.arrayContaining([
      "tianwang/sources/mystery/analysis-book/story/index/tianwang-index.v2.json",
      "tianwang/sources/mystery/analysis-book/chapters/1.md",
    ]));
    expect(fixture.reads.every((key) => key.startsWith("tianwang/sources/mystery/"))).toBe(true);
    expect(fixture.graphCalls).toEqual(expect.arrayContaining(["mystery"]));
    // 检索走的是拆书入库的章节卡集合（索引目录里的键）。
    expect(fixture.ragCalls).toEqual(["book:mystery:chapters"]);
  });

  it("reads a long evidence node in exact, idempotent pages through its tail", async () => {
    const sourceText = Array.from({ length: 900 }, (_, index) => "证据段" + index + "：人物转身，留下新的线索。\n").join("");
    const fixture = createFixture({ sourceText });
    const tools = new TianwangNovelSkillTools({ port: fixture.port });
    const node = fixture.index.chapters[0]!;
    await expect(tools.readEvidence({ skillId: fixture.skill.id, nodeId: node.id })).resolves.toMatchObject({
      found: true,
      offset: 0,
      text: sourceText.slice(0, 2_000),
      totalCharacters: sourceText.length,
      hasMore: true,
      nextOffset: 2_000,
    });
    const pages: string[] = [];
    let offset = 0;
    let firstPage: Awaited<ReturnType<typeof tools.readEvidence>> | undefined;

    while (true) {
      const page = await tools.readEvidence({ skillId: fixture.skill.id, nodeId: node.id, offset, maxCharacters: 1_000 });
      expect(page).toMatchObject({
        found: true,
        offset,
        totalCharacters: sourceText.length,
        citation: {
          nodeId: node.id,
          startOffset: node.startOffset,
          endOffset: node.endOffset,
          contentSha256: node.contentSha256,
          pageStartOffset: node.startOffset + offset,
          pageEndOffset: node.startOffset + offset + page.text.length,
        },
      });
      if (firstPage === undefined) {
        firstPage = page;
        await expect(tools.readEvidence({ skillId: fixture.skill.id, nodeId: node.id, offset, maxCharacters: 1_000 })).resolves.toEqual(firstPage);
      }
      pages.push(page.text);
      expect(page.hasMore).toBe(page.nextOffset !== null);
      if (!page.hasMore) break;
      expect(page.nextOffset).toBe(offset + page.text.length);
      offset = page.nextOffset!;
    }

    expect(pages.join("")).toBe(sourceText);
    expect(pages.length).toBeGreaterThan(1);
    expect(offset + pages.at(-1)!.length).toBe(sourceText.length);
  });

  it("treats misses as answers, not errors: notes, suggestions, near matches, clamped limits", async () => {
    const fixture = createFixture();
    const tools = new TianwangNovelSkillTools({ port: fixture.port });

    // 名字没对上：不抛错，给候选并说明查询正常。
    const missing = await tools.readAsset({ skillId: fixture.skill.id, assetId: "不存在的人" });
    expect(missing).toMatchObject({ found: false, suggestions: [{ name: "沈砚" }] });
    expect((missing as { message: string }).message).toMatch(/查询正常.*沈砚/u);
    // 同音错字：直接给真实档案，并说明怎么匹配的。
    await expect(tools.readAsset({ skillId: fixture.skill.id, assetId: "沈燕" })).resolves.toMatchObject({
      found: true, asset: { name: "沈砚" }, note: "「沈燕」按拼音相近匹配到「沈砚」。",
    });
    await expect(tools.exploreGraph({ skillId: fixture.skill.id, nodeId: "谁" })).resolves.toMatchObject({ found: false });
    // 条数、字数超上限：按上限给，不报错。
    await expect(tools.queryIndex({ skillId: fixture.skill.id, query: "沈砚", limit: 50 })).resolves.toMatchObject({ results: [expect.anything()] });
    await expect(tools.readEvidence({ skillId: fixture.skill.id, nodeId: "第1章", maxCharacters: 99_999 })).resolves.toMatchObject({ found: true });
    // 章节不存在：说明原因与范围，不报错。
    await expect(tools.readEvidence({ skillId: fixture.skill.id, nodeId: "chapter-99", maxCharacters: 10 })).resolves.toMatchObject({
      found: false, message: expect.stringMatching(/共 1 章/u),
    });
  });

  it("says nothing was found when retrieval comes back empty — instead of implying the index is broken", async () => {
    const fixture = createFixture();
    const port = { ...fixture.port, searchRag: async () => [] };
    const result = await new TianwangNovelSkillTools({ port }).queryIndex({ skillId: fixture.skill.id, query: "海中水 纳音", limit: 5 });
    expect(result.results).toEqual([]);
    expect((result as { note?: string }).note).toMatch(/检索正常完成.*海中水 纳音/u);
  });

  it("says which link is missing when the book record has no locator", async () => {
    const fixture = createFixture({ withLocator: false });
    await expect(new TianwangNovelSkillTools({ port: fixture.port }).queryIndex({ skillId: fixture.skill.id, query: "沈砚", limit: 1 }))
      .rejects.toThrow(/索引目录（source:mystery）/u);
  });

  it("fails closed when the locator or the chapter index drifts from the Skill revision", async () => {
    const stale = createFixture({ locatorRevision: "e".repeat(64) });
    await expect(new TianwangNovelSkillTools({ port: stale.port }).readEvidence({ skillId: stale.skill.id, nodeId: "chapter-1", maxCharacters: 10 }))
      .rejects.toThrow(/版本不一致/u);

    const drifted = createFixture({ storedIndexRevision: "f".repeat(64) });
    await expect(new TianwangNovelSkillTools({ port: drifted.port }).readEvidence({ skillId: drifted.skill.id, nodeId: "chapter-1", maxCharacters: 10 }))
      .rejects.toThrow(/漂移/u);
  });

  it("exposes the bounded read tools only for explicitly selected Skills, on the shared service", async () => {
    const fixture = createFixture();
    const service = new TianwangNovelSkillTools({ port: fixture.port });
    expect(() => createTianwangNovelSkillAgentTools({ allowedSkillIds: [fixture.skill.id] })).toThrow(/未装配/u);
    const saved: unknown[] = [];
    // 会话绑了书时，参考方案同时存到书上（创作步骤按它执行）。
    const tools = createTianwangNovelSkillAgentTools({ allowedSkillIds: [fixture.skill.id], service, onReferencePlanned: async (artifact) => { saved.push(artifact); } });

    expect(tools.map((tool) => tool.name)).toEqual([
      "query_novel_index", "read_novel_asset", "read_novel_evidence", "explore_novel_graph", "plan_novel_reference",
    ]);
    await expect(tools[0]!.execute("call-1", { skillId: "novel-source-other-aaaaaaaaaaaa", query: "沈砚", limit: 1 }))
      .rejects.toThrow(/selected/i);

    const evidence = await tools[2]!.execute("call-evidence", { skillId: fixture.skill.id, nodeId: "chapter-1", offset: 5, maxCharacters: 3 });
    expect(evidence.details).toMatchObject({
      kind: "tianwang_novel_evidence",
      offset: 5,
      text: SOURCE_TEXT.slice(5, 8),
      hasMore: true,
      nextOffset: 8,
    });

    const planned = await tools[4]!.execute("call-2", {
      mode: "fanfic",
      skillIds: [fixture.skill.id],
      branchEvidenceNodeId: "chapter-1",
      entrant: "异界访客",
    });
    expect(planned.details).toMatchObject({
      kind: "tianwang_novel_reference",
      artifact: { mode: "fanfic", sourceSkillIds: [fixture.skill.id], sourceFactsImmutable: true },
    });
    expect(saved).toEqual([expect.objectContaining({ mode: "fanfic" })]);
  });
});

const SOURCE_TEXT = "第一章 雨夜\n沈砚进入雨城。\n";

function createFixture(options: { withLocator?: boolean; locatorRevision?: string; storedIndexRevision?: string; sourceText?: string } = {}) {
  const sourceText = options.sourceText ?? SOURCE_TEXT;
  const sourceDigest = sha256(sourceText);
  const index = tianwangIndexFixture({ bookId: "mystery", title: "雨城录", sourceRevision: sourceDigest, chapters: [sourceText] });
  const skill: UnifiedBookSkill = createUnifiedBookSkill(buildBookData({ index }), { kind: "source", id: "mystery" });
  const locator: NovelSourceLocator = buildSourceLocator({
    sourceId: "mystery",
    indexRevision: options.locatorRevision ?? index.sourceRevision,
    graphId: "mystery",
    skill: skill.id,
  });
  const objects = new Map<string, string>([
    [locator.chapterIndex, JSON.stringify({ ...index, sourceRevision: options.storedIndexRevision ?? index.sourceRevision })],
    ["tianwang/sources/mystery/analysis-book/chapters/1.md", sourceText],
  ]);
  const reads: string[] = [];
  const graphCalls: string[] = [];
  const ragCalls: string[] = [];
  const port: NovelSourcePort = {
    readSkillFile: async (id) => (id === skill.id ? JSON.stringify(skill) : null),
    readLocator: async (ref) => (options.withLocator === false || ref.kind !== "source" || ref.id !== "mystery" ? null : locator),
    readObject: async (key) => {
      reads.push(key);
      return objects.get(key) ?? null;
    },
    searchRag: async (key) => {
      ragCalls.push(key);
      return [{ id: "c1", score: 0.9, title: "第一章 雨夜", text: "章节卡：沈砚入城", chapterNumber: 1 }, { id: "x", score: 0.5, title: "设定", text: "非章节", chapterNumber: null }];
    },
    graph: {
      async readAsset(graphId, name) {
        graphCalls.push(graphId);
        if (name === "沈砚") return { found: { kind: "人物", name: "沈砚", record: { summary: "进入雨城的调查者" } } };
        if (name === "沈燕") return { found: { kind: "人物", name: "沈砚", record: {} }, match: { query: "沈燕", matched: "沈砚", by: "拼音相近", score: 0.95 } };
        return { found: null, suggestions: [{ name: "沈砚", kind: "人物" }] };
      },
      async explore(graphId, name) {
        graphCalls.push(graphId);
        return name === "沈砚"
          ? { found: { node: { kind: "人物", name: "沈砚", record: {} }, neighbors: [{ name: "雨城", kind: "地点", relation: "位于", direction: "outgoing" as const, evidence: [] }] } }
          : { found: null, suggestions: [] };
      },
      async chapterCards(graphId, numbers) {
        graphCalls.push(graphId);
        return new Map(numbers.includes(1) ? [[1, { title: "第一章 雨夜", summary: "沈砚夜入雨城，听见钟声" }]] : []);
      },
    },
  };
  return { index, skill, locator, port, reads, graphCalls, ragCalls };
}

function buildBookData(fixture: { readonly index: TianwangNovelIndex }, indexOverride?: TianwangNovelIndex): BookTemplateData {
  const index = indexOverride ?? fixture.index;
  const agent: AgentCard = {
    tier: "major", name: "沈砚", type: "protagonist", persona: "进入雨城的调查者", appearance: "普通",
    bio: "进入雨城的调查者", goal: "进入雨城", conflict: "雨城谜团", abilities: "调查", relationships: "无",
    growth: "解开谜团", plot_weight: 90, flow_tags: ["悬疑"],
  };
  return {
    origin: "deconstructed",
    graphId: "mystery",
    title: "雨城录",
    author: "闻川",
    license: "owned",
    genre: "悬疑",
    synopsis: "进入未知世界并追查谜团",
    style: { perspective: "第三人称限知", narrativeDistance: "贴身特写", proseRhythm: "短句快切", dialoguePattern: "潜台词多", suspensePattern: "章末钩子" },
    worldview: { era: "现代", setting: "雨城", socialOrder: "", powerSystem: "", coreConflict: "", hardRules: [] },
    volumes: [],
    cycles: [{ id: "unit-1", title: "入城", goal: "入城", pressure: "钟声", reversal: "地图", climax: "进城", payoff: "线索", chapterStart: 1, chapterEnd: 1 }],
    agents: [agent],
    settings: [],
    index,
  } as BookTemplateData;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
