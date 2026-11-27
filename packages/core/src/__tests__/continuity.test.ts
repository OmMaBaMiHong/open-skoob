import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContinuityAuditor } from "../agents/continuity.js";
import { __resetBookPersistence } from "../state/book-persistence.js";
import { bookFs } from "../state/book-fs.js";
import { renderReviewEvidence, reviewEvidenceRefs, type ReviewEvidenceRequest } from "../agents/review-evidence.js";
import { assertWithinContextWindow, ContextWindowExceededError, estimateTextTokens, type LLMMessage } from "../llm/provider.js";

const ZERO_USAGE = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
} as const;

describe("ContinuityAuditor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __resetBookPersistence();
  });

  it("returns a critical audit issue instead of throwing when audit output is not JSON", () => {
    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: "/tmp/skoob-auditor-bad-json-test",
    });

    const result = (auditor as any).parseAuditResult("模型只返回了一段散文，没有 JSON。", "zh");

    expect(result.passed).toBe(false);
    expect(result.summary).toContain("审稿输出解析失败");
    expect(result.issues).toEqual([
      expect.objectContaining({
        severity: "critical",
        category: "系统错误",
      }),
    ]);
  });

  it.each([
    ["malformed JSON", "这段作者正文不应出现在报错里 {", "JSON 对象键名必须使用双引号"],
    ["invalid passed schema", JSON.stringify({ passed: "作者正文不应出现在报错里", issues: [], summary: "" }), "passed 字段必须是布尔值"],
  ])("reports a safe concrete reason for %s", (_name, output, reason) => {
    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: "/tmp/skoob-auditor-parse-diagnostic-test",
    });

    const result = (auditor as any).parseAuditResult(output, "zh");
    const description = result.issues[0]?.description as string;

    expect(result.parseFailed).toBe(true);
    expect(description).toContain(reason);
    expect(description).not.toContain("作者正文不应出现在报错里");
  });

  it("parses typed repair_scope from audit JSON", () => {
    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: "/tmp/skoob-auditor-repair-scope-test",
    });

    const result = (auditor as any).parseAuditResult(JSON.stringify({
      passed: false,
      issues: [{
        severity: "critical",
        repair_scope: "structural",
        category: "模型审稿判断",
        description: "核心场面缺失",
        suggestion: "重写场面",
      }],
      summary: "needs rewrite",
    }), "zh");

    expect(result.issues[0]).toMatchObject({
      repairScope: "structural",
      category: "模型审稿判断",
    });
  });

  it("prefers book language override when building audit prompts", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-auditor-lang-test-"));
    const bookDir = join(root, "books", "english-book");
    const storyDir = join(bookDir, "story");
    await bookFs.mkdir(storyDir, { recursive: true });
    await bookFs.mkdir(join(root, "prompt", "longform"), { recursive: true });

    await Promise.all([
      bookFs.writeFile(join(root, "prompt", "longform", "auditor.md"), "PROJECT AUDITOR OVERRIDE", "utf-8"),
      bookFs.writeFile(
        join(bookDir, "book.json"),
        JSON.stringify({
          id: "english-book",
          title: "English Book",
          genre: "xuanhuan",
          platform: "royalroad",
          chapterWordCount: 800,
          targetChapters: 60,
          status: "active",
          language: "en",
          createdAt: "2026-03-23T00:00:00.000Z",
          updatedAt: "2026-03-23T00:00:00.000Z",
        }, null, 2),
        "utf-8",
      ),
      bookFs.writeFile(join(storyDir, "current_state.md"), "# Current State\n\n- Lin Yue keeps the oath token hidden.\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "pending_hooks.md"), "# Pending Hooks\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "chapter_summaries.md"), "# Chapter Summaries\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "subplot_board.md"), "# Subplot Board\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "emotional_arcs.md"), "# Emotional Arcs\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "character_matrix.md"), "# Character Matrix\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "volume_outline.md"), "# Volume Outline\n\n## Chapter 1\nReturn to the mentor debt.\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "style_guide.md"), "# Style Guide\n\n- Keep the prose restrained.\n", "utf-8"),
    ]);

    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: root,
    });

    const chatSpy = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({
      content: JSON.stringify({
        passed: true,
        issues: [],
        summary: "ok",
      }),
      usage: ZERO_USAGE,
    });

    try {
      await auditor.auditChapter(bookDir, "Chapter body.", 1, "xuanhuan", { chapterIntent: "The watch date is an unverified clue, not tomorrow confirmed." });

      const messages = chatSpy.mock.calls[0]?.[0] as
        | ReadonlyArray<{ content: string }>
        | undefined;
      const systemPrompt = messages?.[0]?.content ?? "";
      expect(messages?.[1]?.content).toContain("The watch date is an unverified clue, not tomorrow confirmed.");
      expect(messages?.[1]?.content).toContain("Keep the prose restrained.");
      expect(systemPrompt).toContain("Causal and Knowledge Evidence");

      expect(systemPrompt).toContain("ALL OUTPUT MUST BE IN ENGLISH");
      expect(systemPrompt).toContain("PROJECT AUDITOR OVERRIDE");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("localizes English audit prompts instead of mixing Chinese control text", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-auditor-en-prompt-test-"));
    const bookDir = join(root, "books", "english-book");
    const storyDir = join(bookDir, "story");
    await bookFs.mkdir(storyDir, { recursive: true });

    await Promise.all([
      bookFs.writeFile(
        join(bookDir, "book.json"),
        JSON.stringify({
          id: "english-book",
          title: "English Book",
          genre: "other",
          platform: "royalroad",
          chapterWordCount: 800,
          targetChapters: 60,
          status: "active",
          language: "en",
          createdAt: "2026-03-23T00:00:00.000Z",
          updatedAt: "2026-03-23T00:00:00.000Z",
        }, null, 2),
        "utf-8",
      ),
      bookFs.writeFile(join(storyDir, "current_state.md"), "# Current State\n\n- Mara keeps the warehouse key hidden.\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "pending_hooks.md"), "# Pending Hooks\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "chapter_summaries.md"), "# Chapter Summaries\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "subplot_board.md"), "# Subplot Board\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "emotional_arcs.md"), "# Emotional Arcs\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "character_matrix.md"), "# Character Matrix\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "volume_outline.md"), "# Volume Outline\n\n## Chapter 1\nCheck Warehouse 9.\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "style_guide.md"), "# Style Guide\n\n- Keep the prose restrained.\n", "utf-8"),
    ]);

    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: root,
    });

    const chatSpy = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({
      content: JSON.stringify({
        passed: true,
        issues: [],
        summary: "ok",
      }),
      usage: ZERO_USAGE,
    });

    try {
      await auditor.auditChapter(bookDir, "Chapter body.", 1, "other");

      const messages = chatSpy.mock.calls[0]?.[0] as
        | ReadonlyArray<{ content: string }>
        | undefined;
      const systemPrompt = messages?.[0]?.content ?? "";
      const userPrompt = messages?.[1]?.content ?? "";

      expect(systemPrompt).toContain("Hook Check");
      expect(systemPrompt).toContain("Chapter Memo Drift Check");
      expect(systemPrompt).not.toContain("Outline Drift Check");
      expect(systemPrompt).toContain("stays dormant long enough to feel abandoned");
      expect(systemPrompt).toContain("3-question test");
      expect(systemPrompt).toContain("same mode long enough to flatten rhythm");
      expect(systemPrompt).not.toContain("more than 5 chapters");
      expect(systemPrompt).not.toContain("3 straight chapters");
      expect(systemPrompt).not.toContain("3+ consecutive chapters");
      expect(systemPrompt).not.toContain("伏笔检查");
      expect(systemPrompt).not.toContain("大纲偏离检测");

      expect(userPrompt).toContain("Review chapter 1.");
      expect(userPrompt).toContain("## Current State Card");
      expect(userPrompt).toContain("## Pending Hooks");
      expect(userPrompt).not.toContain("请审查第1章");
      expect(userPrompt).not.toContain("## 当前状态卡");
      expect(userPrompt).not.toContain("## 伏笔池");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses selected summary and hook evidence instead of full long-history markdown in governed mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-auditor-test-"));
    const bookDir = join(root, "books", "english-book");
    const storyDir = join(bookDir, "story");
    await bookFs.mkdir(storyDir, { recursive: true });

    await Promise.all([
      bookFs.writeFile(join(storyDir, "current_state.md"), "# Current State\n\n- Lin Yue still hides the broken oath token.\n", "utf-8"),
      bookFs.writeFile(
        join(storyDir, "pending_hooks.md"),
        [
          "# Pending Hooks",
          "",
          "| hook_id | 起始章节 | 类型 | 状态 | 最近推进 | 预期回收 | 备注 |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          "| guild-route | 1 | mystery | open | 2 | 6 | Merchant guild trail |",
          "| mentor-oath | 8 | relationship | open | 99 | 101 | Mentor oath debt with Lin Yue |",
          "",
        ].join("\n"),
        "utf-8",
      ),
      bookFs.writeFile(
        join(storyDir, "chapter_summaries.md"),
        [
          "# Chapter Summaries",
          "",
          "| 1 | Guild Trail | Merchant guild flees west | Route clues only | None | guild-route seeded | tense | action |",
          "| 99 | Trial Echo | Lin Yue | Mentor left without explanation | Oath token matters again | mentor-oath advanced | aching | fallout |",
          "",
        ].join("\n"),
        "utf-8",
      ),
      bookFs.writeFile(join(storyDir, "subplot_board.md"), "# 支线进度板\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "emotional_arcs.md"), "# 情感弧线\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "character_matrix.md"), "# 角色交互矩阵\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "volume_outline.md"), "# Volume Outline\n\n## Chapter 100\nTrack the merchant guild trail.\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "style_guide.md"), "# Style Guide\n\n- Keep the prose restrained.\n", "utf-8"),
    ]);

    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: root,
    });

    const chatSpy = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({
      content: JSON.stringify({
        passed: true,
        issues: [],
        summary: "ok",
      }),
      usage: ZERO_USAGE,
    });

    try {
      await auditor.auditChapter(
        bookDir,
        "Chapter body.",
        100,
        "xuanhuan",
        {
          chapterIntent: "# Chapter Intent\n\n## Goal\nBring the focus back to the mentor oath conflict.\n",
          contextPackage: {
            chapter: 100,
            selectedContext: [
              {
                source: "story/chapter_summaries.md#99",
                reason: "Relevant episodic memory.",
                excerpt: "Trial Echo | Mentor left without explanation | mentor-oath advanced",
              },
              {
                source: "story/pending_hooks.md#mentor-oath",
                reason: "Carry forward unresolved hook.",
                excerpt: "relationship | open | 101 | Mentor oath debt with Lin Yue",
              },
            ],
          },
          ruleStack: {
            layers: [{ id: "L4", name: "current_task", precedence: 70, scope: "local" }],
            sections: {
              hard: ["current_state"],
              soft: ["current_focus"],
              diagnostic: ["continuity_audit"],
            },
            overrideEdges: [],
            activeOverrides: [],
          },
        },
      );

      const messages = chatSpy.mock.calls[0]?.[0] as
        | ReadonlyArray<{ content: string }>
        | undefined;
      const userPrompt = messages?.[1]?.content ?? "";

      expect(userPrompt).toContain("story/chapter_summaries.md#99");
      expect(userPrompt).toContain("story/pending_hooks.md#mentor-oath");
      expect(userPrompt).not.toContain("| 1 | Guild Trail |");
      expect(userPrompt).not.toContain("guild-route | 1 | mystery");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("injects the chapter memo into the audit prompt for memo-drift checking", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-auditor-memo-drift-"));
    const bookDir = join(root, "books", "english-book");
    const storyDir = join(bookDir, "story");
    await bookFs.mkdir(storyDir, { recursive: true });

    await Promise.all([
      bookFs.writeFile(join(storyDir, "current_state.md"), "# Current State\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "pending_hooks.md"), "# Pending Hooks\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "chapter_summaries.md"), "# Chapter Summaries\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "subplot_board.md"), "# 支线\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "emotional_arcs.md"), "# 情感\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "character_matrix.md"), "# 矩阵\n", "utf-8"),
      bookFs.writeFile(join(storyDir, "style_guide.md"), "# Style\n", "utf-8"),
    ]);

    const auditor = new ContinuityAuditor({
      client: {
        provider: "openai",
        apiFormat: "chat",
        stream: false,
        defaults: {
          temperature: 0.7,
          maxTokens: 4096,
          thinkingBudget: 0,
          extra: {},
        },
      },
      model: "test-model",
      projectRoot: root,
    });

    const chatSpy = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({
      content: JSON.stringify({ passed: true, issues: [], summary: "ok" }),
      usage: ZERO_USAGE,
    });

    const memoBody = [
      "## 当前任务",
      "陆焚在小巷抢回残刃并离开。",
      "",
      "## 读者此刻在等什么",
      "读者想看他怎么脱身。",
      "",
      "## 该兑现的 / 暂不掀的",
      "兑现：残刃归手；暂不掀：身世。",
      "",
      "## 日常/过渡承担什么任务",
      "开篇小巷场景 → 情绪代入 + 信息植入。",
      "",
      "## 关键抉择过三连问",
      "陆焚选择独自动手的理由是什么？",
      "",
      "## 章尾必须发生的改变",
      "陆焚拿回残刃，被人目击。",
      "",
      "## 本章 hook 账",
      "resolve: H11 残刃下落 → 本章找回。defer: H04 幕后主使 → 留到第 50 章。",
      "",
      "## 不要做",
      "不要写成大段打斗。",
    ].join("\n");

    try {
      await auditor.auditChapter(bookDir, "Chapter body.", 42, "xuanhuan", {
        chapterMemo: {
          chapter: 42,
          goal: "陆焚抢回残刃并离开",
          isGoldenOpening: false,
          body: memoBody,
          threadRefs: [],
        },
      });

      const messages = chatSpy.mock.calls[0]?.[0] as
        | ReadonlyArray<{ content: string }>
        | undefined;
      const systemPrompt = messages?.[0]?.content ?? "";
      const userPrompt = messages?.[1]?.content ?? "";

      // Prompt declares structure-only scope and sparse-memo legality.
      expect(systemPrompt).toContain("审稿边界");
      expect(systemPrompt).toContain("你不审文笔");
      expect(systemPrompt).toContain("稀疏 memo 是合法状态");
      expect(systemPrompt).toContain("章节备忘偏离");
      expect(systemPrompt).not.toContain("大纲偏离检测");

      // User prompt injects the memo for drift-checking.
      expect(userPrompt).toContain("## 章节备忘（用于 memo 偏离检测）");
      expect(userPrompt).toContain("goal：陆焚抢回残刃并离开");
      expect(userPrompt).toContain("## 章尾必须发生的改变");
      // Legacy volume-outline block is gone.
      expect(userPrompt).not.toContain("## 卷纲");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("ContinuityAuditor independent evidence", () => {
  afterEach(() => vi.restoreAllMocks());

  async function fixture(language: "zh" | "en" = "zh") {
    const root = await mkdtemp(join(tmpdir(), "skoob-review-evidence-"));
    const bookDir = join(root, "books", `evidence-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const previous = "# Previous\n" + "前章完整线索。".repeat(1200) + "前章结尾证据";
    await bookFs.writeFile(join(bookDir, "book.json"), JSON.stringify({
      id: "path-id", title: "证据测试", genre: "xuanhuan", platform: "qidian", chapterWordCount: 2000,
      targetChapters: 10, status: "active", language, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }));
    await bookFs.writeFile(join(bookDir, "chapters/0001.md"), previous);
    await bookFs.writeFile(join(bookDir, "story/current_state.md"), "# 当前状态\n人物守诺，尚未获知秘密。");
    await bookFs.writeFile(join(bookDir, "story/style_guide.md"), "# Style\nKeep the confirmed narrative voice.");
    const signal = new AbortController().signal;
    const context = { client: { provider: "openai", defaults: { maxTokens: 4096 }, _piModel: { contextWindow: 128_000 } }, model: "selected-model", projectRoot: root, signal };
    const body = "# 本章\n" + "完整正文不能缩减。".repeat(1800) + "本章末尾证据😀";
    const options = {
      parentExecution: { workflowId: "workflow-evidence", stepId: "chapter_write-2", attempt: 4 },
      chapterIntent: "已确认章纲，必须守住视角。".repeat(300) + "章纲尾部约束",
      chapterMemo: { chapter: 2, goal: "履行承诺", isGoldenOpening: true, body: "备忘全文尾部", threadRefs: [] },
      contextPackage: { chapter: 2, selectedContext: [{ source: "story/author_intent.md", reason: "binding", excerpt: "保护设定。".repeat(1500) + "保护设定尾部" }] },
      ruleStack: { layers: [{ id: "L4", name: "current_task", precedence: 70, scope: "local" }],
        sections: { hard: ["current_state"], soft: ["current_focus"], diagnostic: ["continuity_audit"] }, overrideEdges: [], activeOverrides: [] },
    };
    return { root, bookDir, previous, context, body, options };
  }

  it("continues the original audit and marks external evidence unavailable", async () => {
    const data = await fixture();
    const webResearch = {
      search: vi.fn().mockRejectedValue(new Error("selected provider credentials unavailable")),
      read: vi.fn(),
    };
    const context = { ...data.context, webResearch };
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({
      content: JSON.stringify({ passed: true, issues: [], summary: "audit continued" }), usage: ZERO_USAGE,
    });
    try {
      await mkdir(join(data.root, "genres"), { recursive: true });
      await writeFile(join(data.root, "genres", "review-history.md"), "---\nid: review-history\nname: 历史\nlanguage: zh\nchapterTypes: []\nfatigueWords: []\neraResearch: true\n---\n");

      const result = await new ContinuityAuditor(context as never)
        .auditChapter(data.bookDir, data.body, 2, "review-history", data.options as never);

      expect(result.passed).toBe(true);
      expect(webResearch.search).toHaveBeenCalledOnce();
      expect(webResearch.read).not.toHaveBeenCalled();
      const sent = chat.mock.calls[0]![0] as unknown as ReadonlyArray<LLMMessage>;
      expect(sent[0]!.content).toContain("若资料状态标记为不可用");
      expect(sent[1]!.content).toContain("no external sources are available for this audit");
    } finally {
      await rm(data.root, { recursive: true, force: true });
    }
  });

  it.each(["zh", "en"] as const)("preserves all original %s audit inputs and freezes complete source evidence", async language => {
    const data = await fixture(language);
    const finalVerdict = { passed: false, issues: [{ severity: "warning", category: "continuity", description: "原审稿问题", suggestion: "核对" }], summary: "原审稿判定" };
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({ content: JSON.stringify(finalVerdict), usage: ZERO_USAGE });
    try {
      const baseline = await new ContinuityAuditor(data.context as never).auditChapter(data.bookDir, data.body, 2, "xuanhuan", data.options as never);
      const originalMessages = chat.mock.calls[0]![0] as unknown as Array<{ content: string }>;
      const collect = vi.fn(async (request: ReviewEvidenceRequest) => {
        const draft = request.snapshot.sources.find(source => source.id === "draft")!;
        const quote = "本章末尾证据😀";
        return { reviews: [
          { specialist: "character-timeline" as const, status: "completed" as const, value: {
            observations: [{ description: "候选证据需要主审判断", repairScope: "local", quotes: [{
              sourceId: draft.id, sha256: draft.sha256, start: draft.content.indexOf(quote), end: draft.content.length, quote,
            }] }], missing: [], disagreements: ["人物动机存在另一种解释"],
          } },
          { specialist: "hooks-outline" as const, status: "failed" as const, missing: ["第二份核对未完成"] },
        ] };
      });
      const enhanced = await new ContinuityAuditor(data.context as never, { reviewEvidencePort: { collect } })
        .auditChapter(data.bookDir, data.body, 2, "xuanhuan", data.options as never);
      expect(collect).toHaveBeenCalledOnce();
      const request = collect.mock.calls[0]![0];
      expect(request.parentExecution).toEqual(data.options.parentExecution);
      expect(request.signal).toBe(data.context.signal);
      const sources = Object.fromEntries(request.snapshot.sources.map(source => [source.id, source.content]));
      expect(sources.draft).toBe(data.body);
      expect(sources.previousChapter).toBe(data.previous);
      expect(sources.chapterIntent).toBe(data.options.chapterIntent);
      expect(JSON.parse(sources.contextPackage!)).toEqual(data.options.contextPackage);
      expect(JSON.parse(sources.ruleStack!)).toEqual(data.options.ruleStack);
      expect(JSON.parse(sources.chapterMemo!)).toEqual(data.options.chapterMemo);
      expect(sources.systemPrompt).toBe(originalMessages[0]!.content);
      expect(sources.userPrompt).toBe(originalMessages[1]!.content);
      expect(Object.isFrozen(request.snapshot.sources)).toBe(true);
      const enhancedMessages = chat.mock.calls[1]![0] as unknown as Array<{ content: string }>;
      expect(enhancedMessages[0]).toEqual(originalMessages[0]);
      expect(enhancedMessages[1]!.content.startsWith(originalMessages[1]!.content)).toBe(true);
      expect(enhancedMessages[1]!.content).toContain("候选证据需要主审判断");
      expect(enhancedMessages[1]!.content).toContain("第二份核对未完成");
      expect(enhancedMessages[1]!.content).toContain("人物动机存在另一种解释");
      const { reviewEvidence, ...originalResult } = enhanced;
      expect(originalResult).toEqual(baseline);
      expect(enhanced.passed).toBe(false);
      expect(reviewEvidence!.reviews[1]!.status).toBe("failed");
      expect(reviewEvidence!.inclusion).toBe("included");
      expect(chat).toHaveBeenCalledTimes(2); // One original audit model call per run.
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });

  it("continues the original audit after evidence failure but preserves original parseFailed", async () => {
    const data = await fixture();
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockResolvedValue({ content: "invalid audit prose", usage: ZERO_USAGE });
    try {
      const result = await new ContinuityAuditor(data.context as never, { reviewEvidencePort: {
        collect: async () => { throw new Error("review executor unavailable"); },
      } }).auditChapter(data.bookDir, data.body, 2, "xuanhuan", data.options as never);
      expect(chat).toHaveBeenCalledOnce();
      expect(result.parseFailed).toBe(true);
      expect(result.passed).toBe(false);
      expect(result.reviewEvidence!.reviews.every(review => review.status === "failed")).toBe(true);
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });

  it("stops before the original audit model call when the parent cancels during evidence checks", async () => {
    const data = await fixture();
    const controller = new AbortController();
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never);
    try {
      const auditor = new ContinuityAuditor({ ...data.context, signal: controller.signal } as never, { reviewEvidencePort: {
        collect: async () => { controller.abort(); throw new Error("child stopped after cancellation"); },
      } });
      await expect(auditor.auditChapter(data.bookDir, data.body, 2, "xuanhuan", data.options as never)).rejects.toMatchObject({ name: "AbortError" });
      expect(chat).not.toHaveBeenCalled();
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });

  const messageTokens = (messages: ReadonlyArray<LLMMessage>) => messages.reduce((total, message) => total + estimateTextTokens(message.content), 0);
  const collectLargeEvidence = async ({ snapshot }: ReviewEvidenceRequest) => ({ reviews: (["character-timeline", "hooks-outline"] as const).map(specialist => {
    const source = snapshot.sources.find(item => item.id === "draft")!;
    return { specialist, status: "completed" as const, value: { observations: [{ description: "证".repeat(4000), repairScope: "local",
      quotes: [{ sourceId: source.id, sha256: source.sha256, start: 0, end: 1, quote: source.content.slice(0, 1) }],
    }], missing: [], disagreements: [] }, receipt: {
      taskId: specialist, inputDigest: "a".repeat(64), manifestId: "manifest", status: "completed" as const,
      resultRef: `${specialist}-result`, evidenceRefs: [], missing: [], usageRef: "usage", finishReason: "completed",
    } };
  }) });

  it("uses the real 32K provider budget to omit 8K of optional evidence without changing the 27K original input", async () => {
    const data = await fixture();
    const context = { ...data.context, client: { ...data.context.client, _piModel: { contextWindow: 32_000 } } };
    const options = { parentExecution: data.options.parentExecution };
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockImplementation(async (messages: ReadonlyArray<LLMMessage>) => {
      assertWithinContextWindow({ piModel: context.client._piModel as never, model: context.model,
        estimatedInputTokens: messageTokens(messages), reservedOutputTokens: context.client.defaults.maxTokens });
      return { content: JSON.stringify({ passed: true, issues: [], summary: "original audit succeeded" }), usage: ZERO_USAGE };
    });
    try {
      const baselineAuditor = new ContinuityAuditor(context as never);
      await baselineAuditor.auditChapter(data.bookDir, "", 2, "xuanhuan", options);
      const fixed = messageTokens(chat.mock.calls[0]![0] as unknown as ReadonlyArray<LLMMessage>);
      const body = "章".repeat(27_000 - context.client.defaults.maxTokens - fixed);
      const baseline = await baselineAuditor.auditChapter(data.bookDir, body, 2, "xuanhuan", options);
      const baselineMessages = chat.mock.calls[1]![0] as unknown as ReadonlyArray<LLMMessage>;
      expect(messageTokens(baselineMessages) + context.client.defaults.maxTokens).toBe(27_000);
      const collect = vi.fn(collectLargeEvidence);
      const enhanced = await new ContinuityAuditor(context as never, { reviewEvidencePort: { collect } })
        .auditChapter(data.bookDir, body, 2, "xuanhuan", options);
      expect(enhanced.passed).toBe(baseline.passed);
      expect(chat.mock.calls[2]![0]).toEqual(baselineMessages);
      expect(enhanced.reviewEvidence!.inclusion).toBe("omitted-context-budget");
      expect(enhanced.reviewEvidence!.reviews).toHaveLength(2);
      expect(enhanced.reviewEvidence!.reviews[0]!.receipt!.resultRef).toBe("character-timeline-result");
      expect(enhanced.reviewEvidence!.reviews[0]!.observations[0]!.description).toHaveLength(4000);
      expect(27_000 + estimateTextTokens(renderReviewEvidence(enhanced.reviewEvidence!, "zh"))).toBeGreaterThan(32_000);
      expect(reviewEvidenceRefs(enhanced.reviewEvidence!, options.parentExecution)).toEqual([]);
      expect(collect).toHaveBeenCalledOnce();
      expect(chat).toHaveBeenCalledTimes(3);
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });

  it("preserves the original provider error when the original input itself exceeds its context window", async () => {
    const data = await fixture();
    const context = { ...data.context, client: { ...data.context.client, _piModel: { contextWindow: 32_000 } } };
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockImplementation(async (messages: ReadonlyArray<LLMMessage>) => {
      assertWithinContextWindow({ piModel: context.client._piModel as never, model: context.model,
        estimatedInputTokens: messageTokens(messages), reservedOutputTokens: context.client.defaults.maxTokens });
      throw new Error("overflow should have failed before a model request");
    });
    try {
      const body = "章".repeat(32_000);
      const baselineError = await new ContinuityAuditor(context as never).auditChapter(data.bookDir, body, 2, "xuanhuan").catch(error => error);
      expect(baselineError).toBeInstanceOf(ContextWindowExceededError);
      const enhancedError = await new ContinuityAuditor(context as never, { reviewEvidencePort: { collect: collectLargeEvidence } })
        .auditChapter(data.bookDir, body, 2, "xuanhuan").catch(error => error);
      expect(enhancedError).toBeInstanceOf(ContextWindowExceededError);
      expect(enhancedError.message).toBe(baselineError.message);
      expect(chat).toHaveBeenCalledOnce();
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });

  it("checks evidence after original search augmentation and preserves all search text when only the evidence does not fit", async () => {
    const data = await fixture();
    const webResearch = {
      search: vi.fn().mockResolvedValue({
        sources: [{ title: "Original source", url: "https://example.test/source", snippet: "原搜索摘要" }],
        receipt: { provider: "public", authMode: "keyless", requests: 1, usage: { searchRequests: 1 } },
      }),
      read: vi.fn().mockResolvedValue({ content: "搜索全文。".repeat(700) + "搜索完整尾部", requests: 1 }),
    };
    const context = { ...data.context, webResearch, client: { ...data.context.client, provider: "openai", _piModel: { contextWindow: 128_000 } } };
    const options = { parentExecution: data.options.parentExecution };
    // This genre enables the shared host research path.
    await mkdir(join(data.root, "genres"), { recursive: true });
    await writeFile(join(data.root, "genres", "review-history.md"), "---\nid: review-history\nname: 历史\nlanguage: zh\nchapterTypes: []\nfatigueWords: []\neraResearch: true\n---\n");
    const fullContent = "搜索全文。".repeat(700) + "搜索完整尾部";
    const chat = vi.spyOn(ContinuityAuditor.prototype as never, "chat" as never).mockImplementation(async (messages: ReadonlyArray<LLMMessage>) => {
      assertWithinContextWindow({ piModel: context.client._piModel as never, model: context.model,
        estimatedInputTokens: messageTokens(messages), reservedOutputTokens: context.client.defaults.maxTokens });
      return { content: JSON.stringify({ passed: true, issues: [], summary: "ok" }), usage: ZERO_USAGE };
    });
    try {
      const body = "本章历史事件。".repeat(600);
      await new ContinuityAuditor(context as never).auditChapter(data.bookDir, body, 2, "review-history", options);
      const originalMessages = chat.mock.calls[0]![0] as unknown as ReadonlyArray<LLMMessage>;
      expect(originalMessages[1]!.content).toContain(fullContent);
      expect(originalMessages[1]!.content).toContain("Provider: public; authentication: keyless; search HTTP requests: 1; page-read HTTP requests: 1; search usage: searchRequests=1.");
      expect(webResearch.search).toHaveBeenCalledWith(expect.any(String), 3, data.context.signal);
      expect(webResearch.search.mock.calls[0]![0]).toHaveLength(200);
      expect(webResearch.read).toHaveBeenCalledWith("https://example.test/source", 4000, data.context.signal);
      const originalTokens = messageTokens(originalMessages) + context.client.defaults.maxTokens;
      context.client._piModel.contextWindow = originalTokens + 100;
      const result = await new ContinuityAuditor(context as never, { reviewEvidencePort: { collect: collectLargeEvidence } })
        .auditChapter(data.bookDir, body, 2, "review-history", options);
      expect(result.passed).toBe(true);
      expect(result.reviewEvidence!.inclusion).toBe("omitted-context-budget");
      expect(chat.mock.calls[1]![0]).toEqual(originalMessages);
      expect(webResearch.search).toHaveBeenCalledTimes(2);
      expect(chat).toHaveBeenCalledTimes(2);
      context.client._piModel.contextWindow = originalTokens - 1;
      const originalError = await new ContinuityAuditor(context as never)
        .auditChapter(data.bookDir, body, 2, "review-history", options).catch(error => error);
      const enhancedError = await new ContinuityAuditor(context as never, { reviewEvidencePort: { collect: collectLargeEvidence } })
        .auditChapter(data.bookDir, body, 2, "review-history", options).catch(error => error);
      expect(originalError).toBeInstanceOf(ContextWindowExceededError);
      expect(enhancedError).toBeInstanceOf(ContextWindowExceededError);
      expect(enhancedError.message).toBe(originalError.message);
      expect(webResearch.search).toHaveBeenCalledTimes(4);
      expect(chat).toHaveBeenCalledTimes(3); // No second request with discarded search context.
    } finally { await rm(data.root, { recursive: true, force: true }); }
  });
});
