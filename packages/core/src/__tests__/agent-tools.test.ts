import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateManager } from "../state/manager.js";
import { ArchitectIncompleteFoundationError } from "../agents/architect.js";
import {
  createReadTool,
  createGenerateCoverTool,
  createShortFictionRunTool,
  createPatchChapterTextTool,
  createReplaceChapterTextTool,
  createPlayEditTool,
  createPlayStartTool,
  createProposeActionTool,
  createRenameEntityTool,
  createInteractiveFilmCreationTool,
  createWriteTruthFileTool,
} from "../agent/agent-tools.js";
import { openPlayGraphFor, closePlayGraph } from "../play/play-db-factory.js";
import { PlayStore } from "../play/play-store.js";
import { bookFs } from "../state/book-fs.js";

describe("agent deterministic writing tools", () => {
  let root: string;
  let state: StateManager;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "agent-tools-"));
    state = new StateManager(root);

    await state.saveBookConfig("harbor", {
      id: "harbor",
      title: "Harbor",
      platform: "tomato",
      genre: "other",
      status: "active",
      targetChapters: 20,
      chapterWordCount: 3000,
      createdAt: "2026-04-16T00:00:00.000Z",
      updatedAt: "2026-04-16T00:00:00.000Z",
    });

    await bookFs.mkdir(join(state.bookDir("harbor"), "story", "runtime"), { recursive: true });
    await bookFs.mkdir(join(state.bookDir("harbor"), "chapters"), { recursive: true });
    await bookFs.writeFile(join(state.bookDir("harbor"), "story", "story_bible.md"), "# Story Bible\n\nLin Yue guards the jade seal.\n", "utf-8");
    await bookFs.writeFile(
      join(state.bookDir("harbor"), "chapters", "0003_Storm.md"),
      "# 第3章 风暴\n\nLin Yue kept the jade seal hidden under wet burlap, and she did not tell the guild.\n",
      "utf-8",
    );
    await state.saveChapterIndex("harbor", [{
      number: 3,
      title: "风暴",
      status: "ready-for-review",
      wordCount: 120,
      createdAt: "2026-04-16T00:00:00.000Z",
      updatedAt: "2026-04-16T00:00:00.000Z",
      auditIssues: [],
      lengthWarnings: [],
    }]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes truth files through the deterministic tool path", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");

    const result = await tool.execute("tool-1", {
      fileName: "story_bible.md",
      content: "# Story Bible\n\nLin Yue now distrusts the guild.\n",
    });

    expect(result.content[0]?.type).toBe("text");
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "story_bible.md"), "utf-8"))
      .resolves.toContain("distrusts the guild");
  });

  it("queues parallel writes to the same book instead of failing on its own write lock", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");
    const results = await Promise.all([
      tool.execute("tool-a", { fileName: "story_bible.md", content: "# Story Bible\n\n第一版\n" }),
      tool.execute("tool-b", { fileName: "book_rules.md", content: "# Rules\n\n回头就会触发死亡规律\n" }),
    ]);
    expect(results.map((r) => (r.content[0] as { text: string }).text).join("\n")).not.toMatch(/failed|locked/i);
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "book_rules.md"), "utf-8")).resolves.toContain("死亡规律");
  });

  it("reads book-relative paths against the active book instead of making the model guess", async () => {
    const tool = createReadTool(root, { activeBookId: "harbor" });
    for (const path of ["story/story_bible.md", "story_bible.md", "harbor/story/story_bible.md", "books/harbor/story/story_bible.md"]) {
      const result = await tool.execute("read", { path });
      expect((result.content[0] as { text: string }).text, path).toContain("jade seal");
    }
    const missing = await tool.execute("read", { path: "story/nope.md" });
    expect((missing.content[0] as { text: string }).text).toMatch(/没有找到「story\/nope\.md」（试过：/u);
  });

  it("writes role cards through the deterministic truth-file tool path", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");

    const result = await tool.execute("tool-role", {
      fileName: "roles/主要角色/林月.md",
      content: "# 林月\n\n- 动机：守住码头账册，但不再相信公会。\n",
    });

    expect(result.content[0]?.type).toBe("text");
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "roles", "主要角色", "林月.md"), "utf-8"))
      .resolves.toContain("不再相信公会");
  });

  it("renames entities through the deterministic edit controller", async () => {
    const tool = createRenameEntityTool({} as never, root, "harbor");

    await tool.execute("tool-3", {
      oldValue: "Lin Yue",
      newValue: "Lin Yan",
    });

    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "story_bible.md"), "utf-8"))
      .resolves.toContain("Lin Yan");
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "chapters", "0003_Storm.md"), "utf-8"))
      .resolves.toContain("Lin Yan");
  });

  it("patches chapter text through the deterministic edit controller", async () => {
    const tool = createPatchChapterTextTool({} as never, root, "harbor");

    await tool.execute("tool-4", {
      chapterNumber: 3,
      targetText: "jade seal hidden",
      replacementText: "jade seal locked beneath the altar",
    });

    await expect(bookFs.readFile(join(state.bookDir("harbor"), "chapters", "0003_Storm.md"), "utf-8"))
      .resolves.toContain("locked beneath the altar");
    await expect(state.loadChapterIndex("harbor")).resolves.toEqual([
      expect.objectContaining({
        number: 3,
        status: "audit-failed",
        auditIssues: expect.arrayContaining([
          expect.stringContaining("Manual text edit requires review"),
        ]),
      }),
    ]);
  });

  it("patches a high-confidence paragraph match when the model paraphrases the target text", async () => {
    const tool = createPatchChapterTextTool({} as never, root, "harbor");

    await tool.execute("tool-4-fuzzy", {
      chapterNumber: 3,
      targetText: "Lin Yue kept the jade seal under wet burlap and told no one from the guild.",
      replacementText: "Lin Yue locked the jade seal beneath the altar and let the guild keep guessing.",
    });

    const updated = await bookFs.readFile(join(state.bookDir("harbor"), "chapters", "0003_Storm.md"), "utf-8");
    expect(updated).toContain("beneath the altar");
    expect(updated).not.toContain("wet burlap");
  });

  it("replaces whole chapter text through the deterministic edit controller", async () => {
    const tool = createReplaceChapterTextTool({} as never, root, "harbor");

    await tool.execute("tool-4b", {
      chapterNumber: 3,
      fullText: "# 第3章 整章替换\n\n这是用户提供的完整新正文。",
    });

    await expect(bookFs.readFile(join(state.bookDir("harbor"), "chapters", "0003_Storm.md"), "utf-8"))
      .resolves.toContain("完整新正文");
    await expect(state.loadChapterIndex("harbor")).resolves.toEqual([
      expect.objectContaining({
        number: 3,
        status: "audit-failed",
        wordCount: expect.any(Number),
        auditIssues: expect.arrayContaining([
          expect.stringContaining("Manual chapter replacement requires review"),
        ]),
      }),
    ]);
  });

  it("localizes propose_action fallback copy", async () => {
    const zhTool = createProposeActionTool("zh");
    const enTool = createProposeActionTool("en");

    const zh = await zhTool.execute("proposal-zh", {
      action: "create_book",
      instruction: "写一本港风商战小说",
      createBook: {
        title: "港风商战",
      },
    });
    const en = await enTool.execute("proposal-en", {
      action: "generate_cover",
      instruction: "Generate a cover for Night Ledger.",
      generateCover: {
        title: "Night Ledger",
      },
    });

    expect(zh.content[0]?.type).toBe("text");
    expect(en.content[0]?.type).toBe("text");
    if (zh.content[0]?.type === "text") {
      expect(zh.content[0].text).toContain("创建长篇书籍");
      expect(zh.content[0].text).toContain("确认后会切换到对应入口");
    }
    if (en.content[0]?.type === "text") {
      expect(en.content[0].text).toContain("Generate cover");
      expect(en.content[0].text).toContain("After confirmation");
    }
  });

  it("marks in-surface confirmation proposals when requested", async () => {
    const tool = createProposeActionTool("zh", { sameSession: true });

    const result = await tool.execute("proposal-same-session", {
      action: "short_run",
      instruction: "写一篇婚姻反杀短篇",
    });

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      action: "short_run",
      targetSessionKind: "short",
      sameSession: true,
    });
  });

  it("pins the explicitly selected published template instead of a model-guessed book title", async () => {
    const selected = "novel-source-general-123-81d8775bd4ab";
    const tool = createProposeActionTool("zh", { selectedTemplateIds: [selected] } as never);
    const result = await tool.execute("proposal-selected-book", {
      action: "create_book", instruction: "基于已选择的母本二创",
      createBook: { title: "我在魔门当人材", genre: "xianxia", platform: "tomato",
        targetChapters: 500, chapterWordCount: 2000, language: "zh",
        templateIds: ["novel-source-苟在初圣魔门当人材", "remold-policy"] },
    });
    expect(result.details).toMatchObject({
      actionPayload: { createBook: { templateIds: [selected, "remold-policy"] } },
    });
  });

  it("uses the selected database reference when a model supplies book/graph IDs as templates", async () => {
    const skillId = "novel-source-general-mother-123456789abc";
    const tool = createProposeActionTool("zh", {
      selectedTemplateIds: [skillId],
      selectedNovelSources: [{ skillId, graphId: "general-mother", sourceBookId: "mother-slug", templateAssetId: "41", sourceBookAssetId: "32" }],
    } as never);
    const result = await tool.execute("graph-in-template", { action: "create_book", instruction: "同人支线",
      createBook: { title: "新书", templateIds: ["general-mother", "mother-slug", "32", "41", "fanfic-policy", "cloud:other", "写书-章节正文"] } });
    expect(result.details).toMatchObject({ actionPayload: { createBook: {
      templateIds: [skillId, "fanfic-policy", "cloud:other", "写书-章节正文"],
    } } });
  });

  it("rejects original weak reference after pinning the selected mother", async () => {
    const tool = createProposeActionTool("zh", { selectedTemplateIds: ["novel-source-selected"] });
    await expect(tool.execute("fresh-with-mother", {
      action: "create_book", instruction: "基于母本写新主角",
      createBook: { title: "新主角", templateIds: ["fresh-policy"] },
    })).rejects.toThrow(/已选择母本，不能使用原创弱参考/);
    const pure = createProposeActionTool("zh");
    expect((await pure.execute("pure-original", { action: "create_book", instruction: "原创故事",
      createBook: { title: "原创书", templateIds: ["fresh-policy"] },
    })).details).toMatchObject({ action: "create_book" });
    await expect(pure.execute("cloud-fresh", { action: "create_book", instruction: "云端母本二创",
      createBook: { title: "云端二创", templateIds: ["cloud:mother", "fresh-policy"] },
    })).rejects.toThrow(/已选择母本，不能使用原创弱参考/);
  });

  it.each([undefined, "", "   "])("uses the first candidate when the proposed book title is %s", async title => {
    const candidates = ["大道诡异行", "独行诡途", "诡仙问长生"];
    const result = await createProposeActionTool("zh").execute("candidate-only", {
      action: "create_book", title: "母本融合方案", instruction: "融合母本与规则怪谈，等待用户确认",
      createBook: { title, titleCandidates: candidates, templateIds: ["mixed-policy", "novel-source-mother"], inheritScope: "full" },
    });
    expect(result.details).toMatchObject({ kind: "proposed_action", actionPayload: { createBook: {
      title: candidates[0], titleCandidates: candidates, templateIds: ["mixed-policy", "novel-source-mother"], inheritScope: "full",
    } } });
  });

  it("keeps the explicit book title and reports genuinely missing proposal data as correctable", async () => {
    const tool = createProposeActionTool("zh");
    expect((await tool.execute("explicit", { action: "create_book", instruction: "等待确认",
      createBook: { title: "作者书名", titleCandidates: ["候选一", "候选二"] } })).details)
      .toMatchObject({ actionPayload: { createBook: { title: "作者书名", titleCandidates: ["候选一", "候选二"] } } });
    await expect(tool.execute("missing", { action: "create_book", title: "不能拿卡片标题冒充书名", instruction: "等待确认", createBook: {} }))
      .rejects.toMatchObject({ code: "INVALID_PROPOSED_ACTION", httpStatus: 400 });
  });

  it("carries structured execution payloads in proposed actions", async () => {
    const tool = createProposeActionTool("zh");

    const result = await tool.execute("proposal-book", {
      action: "create_book",
      instruction: "创建《夜间派送》，番茄，100章以内，每章2600字。",
      createBook: {
        title: "夜间派送",
        genre: "urban",
        platform: "tomato",
        targetChapters: 100,
        chapterWordCount: 2600,
        language: "zh",
      },
    });

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      action: "create_book",
      actionPayload: {
        createBook: {
          title: "夜间派送",
          genre: "urban",
          platform: "tomato",
          targetChapters: 100,
          chapterWordCount: 2600,
          language: "zh",
        },
      },
    });
  });

  it("rejects truncated play initial scenes in confirmation payloads", async () => {
    const tool = createProposeActionTool("zh");

    await expect(tool.execute("proposal-play", {
      action: "play_start",
      instruction: "开一个旧戏院检修互动世界，从配电室和后台开始。",
      playStart: {
        title: "旧戏院夜巡",
        premise: "我在县城旧戏院做夜间检修，停电后舞台下传来拍板声。",
        mode: "open",
        initialScene: "剧目是《挑滑车》，主演栏里有个名字叫",
        suggestedActions: ["检查演出表", "走向配电室"],
      },
    })).rejects.toThrow("playStart.initialScene");
  });

  it("keeps play world and visual contracts in the structured confirmation payload", async () => {
    const tool = createProposeActionTool("zh");

    const result = await tool.execute("proposal-play-contract", {
      action: "play_start",
      instruction: "开一个合租屋关系互动世界，物件有心动层级但不要游戏数值。",
      playStart: {
        title: "雨夜合租屋",
        premise: "我刚搬进合租屋，室友们都在隐瞒停电夜的事。",
        mode: "open",
        worldContract: "时间按动作语义推进；室友会自主行动；物件按心动层级表达关系变化，不使用 RPG 稀有度。",
        visualContract: "心动层级通过摆放距离、磨损、光线和人物反应体现，不要绿蓝紫橙边框或游戏 UI。",
        initialScene: "雨刚停，餐桌上多了一只贴着我名字的旧瓷杯。",
        suggestedActions: ["拿起旧瓷杯", "观察室友的反应"],
      },
    });

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      action: "play_start",
      actionPayload: {
        playStart: {
          worldContract: expect.stringContaining("室友会自主行动"),
          visualContract: expect.stringContaining("不要绿蓝紫橙边框"),
        },
      },
    });
  });



  it("keeps interactive-film specs in the structured confirmation payload", async () => {
    const tool = createProposeActionTool("zh");

    const result = await tool.execute("proposal-interactive-film", {
      action: "interactive_film_create",
      instruction: "做一个盛世天下式多结局互动影游，包含剧情树、旗标、剧本和分镜。",
      interactiveFilmCreate: {
        title: "盛世账页",
        sourceKind: "投稿需求",
        requirements: "多分支，多结局，变量记录玩家每次关键抉择。",
        targetAudience: "欧美互动影游用户",
        budget: "5000元",
        referenceMode: "盛世天下式多走向",
      },
    });

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      action: "interactive_film_create",
      targetSessionKind: "interactive-film",
      actionPayload: {
        interactiveFilmCreate: {
          title: "盛世账页",
          budget: "5000元",
        },
      },
    });
  });

  it("drops non-positive placeholder counts from interactive-film confirmation payloads", async () => {
    const tool = createProposeActionTool("zh");

    const result = await tool.execute("proposal-interactive-film-zero-count", {
      action: "interactive_film_create",
      instruction: "做一个多结局互动影游。",
      interactiveFilmCreate: {
        title: "第七阅览室",
        requirements: "多分支，变量记录，至少两个结局。",
        episodeCount: 0,
      },
    });

    expect(result.details).toMatchObject({
      kind: "proposed_action",
      action: "interactive_film_create",
      actionPayload: {
        interactiveFilmCreate: {
          title: "第七阅览室",
          requirements: "多分支，变量记录，至少两个结局。",
        },
      },
    });
    expect(JSON.stringify(result.details)).not.toContain("episodeCount");
  });

  it("falls back to the tool argument when confirmed play payload contains a truncated initial scene", async () => {
    let seededScene = "";
    const pipeline = {
      createAgentContext: vi.fn(() => ({})),
    };
    const tool = createPlayStartTool(pipeline as never, root, "play-session-truncated", "open", {
      actionPayload: {
        playStart: {
          title: "旧戏院夜巡",
          premise: "我在县城旧戏院做夜间检修，停电后舞台下传来拍板声。",
          mode: "open",
          initialScene: "剧目是《挑滑车》，主演栏里有个名字叫",
          suggestedActions: ["检查演出表"],
        },
      },
      runnerFactory: () => ({
        async seedOpening(input) {
          seededScene = input.sceneText;
          return null;
        },
      }),
    });

    await tool.execute("play-start", {
      title: "旧戏院夜巡",
      premise: "我在县城旧戏院做夜间检修，停电后舞台下传来拍板声。",
      mode: "open",
      initialScene: "我站在配电室门口，手电照到泛黄演出表，主演栏写着赵铁生。",
      suggestedActions: ["检查演出表"],
    });

    expect(seededScene).toContain("主演栏写着赵铁生");
    expect(seededScene).not.toContain("名字叫");
    await expect(readFile(join(root, "worlds", "play-session-truncated", "runs", "main", "projections", "scene.md"), "utf-8"))
      .resolves.toContain("主演栏写着赵铁生");
  });

  it("does not emit a confirmation card when the proposed action payload is invalid", async () => {
    const tool = createProposeActionTool("zh");

    await expect(tool.execute("proposal-invalid", {
      action: "create_book",
      instruction: "创建《夜间派送》",
      createBook: {
        title: "夜间派送",
        platform: "tomato",
        unsafeExtra: "must not reach the UI",
      },
    } as never)).rejects.toThrow("Invalid proposed action payload");
  });

  it("rejects Play confirmation cards without structured execution payload", async () => {
    const tool = createProposeActionTool("zh");

    await expect(tool.execute("proposal-play-missing-payload", {
      action: "play_start",
      title: "玄照山外门",
      summary: "卡内已提炼所有长期规则。",
      instruction: "启动玄照山外门开放世界，时间是世界同步轴，角色会自主行动。",
    })).rejects.toThrow("playStart.title");
  });

  it("exposes a standalone short fiction tool without benchmark inputs", () => {
    const pipeline = {
      createAgentContext: vi.fn(),
    };
    const tool = createShortFictionRunTool(pipeline as never, root);
    const schemaText = JSON.stringify(tool.parameters);
    const toolText = JSON.stringify({ description: tool.description, parameters: tool.parameters });

    expect(tool.name).toBe("short_fiction_run");
    expect(schemaText).toContain("direction");
    expect(schemaText).toContain("coverModel");
    expect(schemaText).toContain("charsPerChapter");
    expect(schemaText).not.toContain("\"chars\"");
    expect(toolText).not.toContain("benchmark");
    expect(toolText).not.toContain("deconstruction");
  });

  it("exposes standalone cover generation as its own tool", () => {
    const tool = createGenerateCoverTool(root);
    const schemaText = JSON.stringify(tool.parameters);
    const toolText = JSON.stringify({ description: tool.description, parameters: tool.parameters });

    expect(tool.name).toBe("generate_cover");
    expect(schemaText).toContain("title");
    expect(schemaText).toContain("outputDir");
    expect(schemaText).toContain("coverPrompt");
    expect(toolText).toContain("revise the cover prompt");
    expect(schemaText).toContain("coverModel");
    expect(toolText).not.toContain("short_fiction_run");
  });

  it("exposes interactive-film creation as a standalone production tool", () => {
    const pipeline = {
      createAgentContext: vi.fn(() => ({})),
    };
    const interactiveFilmTool = createInteractiveFilmCreationTool(pipeline as never, root);

    expect(interactiveFilmTool.name).toBe("interactive_film_create");
    expect(JSON.stringify(interactiveFilmTool.parameters)).toContain("referenceMode");
    expect(JSON.stringify(interactiveFilmTool.parameters)).toContain("budget");
    expect(JSON.stringify({ description: interactiveFilmTool.description, parameters: interactiveFilmTool.parameters }))
      .not.toContain("play_start");
  });

  it("keeps read tool scoped to books by default", async () => {
    const outsidePath = join(root, "outside.md");
    await writeFile(outsidePath, "outside secret", "utf-8");
    const tool = createReadTool(root);

    const result = await tool.execute("tool-read-default", {
      path: outsidePath,
    });

    expect(result.content[0]?.type).toBe("text");
    if (result.content[0]?.type === "text") {
      expect(result.content[0].text).toContain("Path traversal blocked");
      expect(result.content[0].text).not.toContain("outside secret");
    }
  });

  it("does not silently truncate long read results", async () => {
    const longContent = `# Long File\n\n${"A".repeat(10_500)}TAIL`;
    await bookFs.writeFile(join(state.bookDir("harbor"), "story", "long.md"), longContent, "utf-8");
    const tool = createReadTool(root);

    const result = await tool.execute("tool-read-long", {
      path: "harbor/story/long.md",
    });

    expect(result.content[0]?.type).toBe("text");
    if (result.content[0]?.type === "text") {
      expect(result.content[0].text).toBe(longContent);
      expect(result.content[0].text).not.toContain("[truncated");
    }
  });

  it("reads absolute system paths when explicitly enabled", async () => {
    const outsidePath = join(root, "outside.md");
    await writeFile(outsidePath, "outside secret", "utf-8");
    const tool = createReadTool(root, { allowSystemPaths: true });

    const result = await tool.execute("tool-read-system", {
      path: outsidePath,
    });

    expect(result.content[0]?.type).toBe("text");
    if (result.content[0]?.type === "text") {
      expect(result.content[0].text).toContain("outside secret");
    }
  });

  it("writes Phase 5 outline truth files through write_truth_file", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");

    const result = await tool.execute("tool-truth-outline", {
      fileName: "outline/story_frame.md",
      content: "# Story Frame\n\nThe harbor debt is the central pressure.\n",
    });

    expect(result.content[0]?.type).toBe("text");
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "outline", "story_frame.md"), "utf-8"))
      .resolves.toContain("central pressure");
  });

  it("writes Phase 5 role truth files through write_truth_file", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");

    const result = await tool.execute("tool-truth-role", {
      fileName: "roles/major/Lin Yan.md",
      content: "# Lin Yan\n\nKeeps the ledger hidden.\n",
    });

    expect(result.content[0]?.type).toBe("text");
    await expect(bookFs.readFile(join(state.bookDir("harbor"), "story", "roles", "major", "Lin Yan.md"), "utf-8"))
      .resolves.toContain("ledger hidden");
  });

  it("rejects unsafe truth file names", async () => {
    const tool = createWriteTruthFileTool({} as never, root, "harbor");

    await expect(tool.execute("tool-truth-unsafe", {
      fileName: "../escape.md",
      content: "escape",
    })).rejects.toThrow(/Invalid truth file name/);
  });

  it("persists Play world, visual, player persona, and entity edits without advancing a turn", async () => {
    const store = new PlayStore(root);
    await store.createWorld({
      id: "play-edit-session",
      title: "雨夜合租屋",
      premise: "我刚搬进合租屋。",
      mode: "open",
      worldContract: "时间按动作语义推进。",
      visualContract: "雨夜冷光，不使用游戏 UI。",
    });
    await store.ensureRun("play-edit-session", "main");
    await store.saveCurrentState("play-edit-session", "main", {
      scene: "餐桌上有一只旧瓷杯。",
    });
    /* 世界图现在存 Postgres（用例里是注册的内存实现），按 (worldId, runId) 开。 */
    const seedDb = await openPlayGraphFor("play-edit-session", "main");
    seedDb.upsertEntity({
      id: "actor_player",
      type: "actor",
      label: "新租客",
      summary: "刚搬进合租屋。",
      status: "观察",
    });
    seedDb.upsertEntity({
      id: "actor_linqing",
      type: "actor",
      label: "室友林青",
      summary: "旧目标",
      status: "观望",
    });
    await closePlayGraph(seedDb);

    const tool = createPlayEditTool(root, "play-edit-session");
    const result = await tool.execute("play-edit-1", {
      worldContractAppend: "室友会自主行动，玩家等待时她也会推进自己的目标。",
      visualContract: "物件情绪重量通过摆放距离、磨损、光线和人物反应体现。",
      playerPersona: "我是刚搬进来的租客，想查清停电夜。",
      entityUpdates: [{
        label: "室友林青",
        type: "actor",
        summary: "隐瞒停电夜真相，目标是试探玩家是否可信。",
        status: "戒备",
      }],
      note: "合租屋规则已更新。",
    });

    expect(result.content[0]?.type).toBe("text");
    expect(result.details).toMatchObject({
      kind: "play_world_updated",
      worldId: "play-edit-session",
      runId: "main",
      updatedWorldContract: true,
      updatedVisualContract: true,
      updatedEntities: 2,
    });
    const world = await store.loadWorld("play-edit-session");
    expect(world?.worldContract).toContain("室友会自主行动");
    expect(world?.visualContract).toContain("物件情绪重量");
    const stateJson = JSON.parse(await readFile(join(root, "worlds", "play-edit-session", "runs", "main", "state", "current.json"), "utf-8"));
    expect(stateJson.worldContract).toContain("室友会自主行动");
    expect(stateJson.visualContract).toContain("物件情绪重量");
    const db = await openPlayGraphFor("play-edit-session", "main");
    const snapshot = db.snapshot(); // 只读，不用 flush
    expect(snapshot.entities).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "actor_player",
        label: "新租客",
        summary: "我是刚搬进来的租客，想查清停电夜。",
      }),
      expect.objectContaining({
        id: "actor_linqing",
        label: "室友林青",
        summary: "隐瞒停电夜真相，目标是试探玩家是否可信。",
        status: "戒备",
      }),
    ]));
  });

  it("replaces Play contract wording instead of appending conflicting rules", async () => {
    const store = new PlayStore(root);
    await store.createWorld({
      id: "play-contract-replace",
      title: "午夜药房",
      premise: "实习药剂师值夜班。",
      mode: "open",
      worldContract: "风险重量：普通差错 / 需要复核 / 可能追责 / 不能公开。时间按动作自然流动。",
      visualContract: "监控冷光。",
    });
    await store.ensureRun("play-contract-replace", "main");
    await store.saveCurrentState("play-contract-replace", "main", {
      turn: 0,
      worldContract: "风险重量：普通差错 / 需要复核 / 可能追责 / 不能公开。时间按动作自然流动。",
    });

    const tool = createPlayEditTool(root, "play-contract-replace");
    const result = await tool.execute("play-edit-replace", {
      worldContractReplacements: [{
        from: "普通差错 / 需要复核 / 可能追责 / 不能公开",
        to: "普通差错 / 需要复核 / 涉及追责 / 需要主任签字",
      }],
      note: "风险重量已替换。",
    });

    expect(result.details).toMatchObject({
      kind: "play_world_updated",
      updatedWorldContract: true,
    });
    const world = await store.loadWorld("play-contract-replace");
    expect(world?.worldContract).toContain("普通差错 / 需要复核 / 涉及追责 / 需要主任签字");
    expect(world?.worldContract).not.toContain("可能追责 / 不能公开");
    const stateJson = JSON.parse(await readFile(join(root, "worlds", "play-contract-replace", "runs", "main", "state", "current.json"), "utf-8"));
    expect(stateJson.turn).toBe(0);
    expect(stateJson.worldContract).toContain("普通差错 / 需要复核 / 涉及追责 / 需要主任签字");
    expect(stateJson.worldContract).not.toContain("可能追责 / 不能公开");
  });
});
