import { describe, expect, it } from "vitest";
import { applyRuntimeStateDelta } from "../state/state-reducer.js";
import { RuntimeStateDeltaSchema } from "../models/runtime-state.js";

describe("applyRuntimeStateDelta", () => {
  it("applies a chapter-local delta into structured state", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "en",
          lastAppliedChapter: 11,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 11,
          facts: [],
        },
        hooks: {
          hooks: [
            {
              hookId: "mentor-debt",
              startChapter: 1,
              type: "relationship",
              status: "open",
              lastAdvancedChapter: 11,
              expectedPayoff: "Reveal the debt.",
              notes: "Still unresolved.",
            },
          ],
        },
        chapterSummaries: {
          rows: [
            {
              chapter: 11,
              title: "Old Ledger",
              characters: "Lin Yue",
              events: "Lin Yue finds the old ledger.",
              stateChanges: "The debt trail tightens.",
              hookActivity: "mentor-debt advanced",
              mood: "tense",
              chapterType: "mainline",
            },
          ],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 12,
        currentStatePatch: {
          currentGoal: "Trace the debt through the river-port ledger.",
        },
        hookOps: {
          upsert: [
            {
              hookId: "mentor-debt",
              startChapter: 1,
              type: "relationship",
              status: "progressing",
              lastAdvancedChapter: 12,
              expectedPayoff: "Reveal the debt.",
              notes: "The river-port ledger sharpens the clue.",
            },
          ],
          resolve: [],
          defer: [],
        },
        chapterSummary: {
          chapter: 12,
          title: "River-Port Ledger",
          characters: "Lin Yue",
          events: "Lin Yue cross-checks the river-port ledger.",
          stateChanges: "The debt trail narrows.",
          hookActivity: "mentor-debt advanced",
          mood: "tight",
          chapterType: "investigation",
        },
        notes: [],
      }),
    });

    expect(result.manifest.lastAppliedChapter).toBe(12);
    expect(result.currentState.chapter).toBe(12);
    expect(result.currentState.facts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          predicate: "Current Goal",
          object: "Trace the debt through the river-port ledger.",
          sourceChapter: 12,
        }),
      ]),
    );
    expect(result.hooks.hooks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hookId: "mentor-debt",
          status: "progressing",
          lastAdvancedChapter: 12,
        }),
      ]),
    );
    expect(result.chapterSummaries.rows.map((row) => row.chapter)).toEqual([11, 12]);
  });

  it("rejects duplicate summary rows for the same chapter", () => {
    expect(() =>
      applyRuntimeStateDelta({
        snapshot: {
          manifest: {
            schemaVersion: 2,
            language: "zh",
            lastAppliedChapter: 11,
            projectionVersion: 1,
            migrationWarnings: [],
          },
          currentState: {
            chapter: 11,
            facts: [],
          },
          hooks: {
            hooks: [],
          },
          chapterSummaries: {
            rows: [
              {
                chapter: 12,
                title: "河埠对账",
                characters: "林月",
                events: "林月核对货单。",
                stateChanges: "师债线索收束。",
                hookActivity: "mentor-debt 推进",
                mood: "紧绷",
                chapterType: "主线推进",
              },
            ],
          },
        },
        delta: RuntimeStateDeltaSchema.parse({
          chapter: 12,
          hookOps: {
            upsert: [],
            resolve: [],
            defer: [],
          },
          chapterSummary: {
            chapter: 12,
            title: "再写一版河埠对账",
            characters: "林月",
            events: "重复写入。",
            stateChanges: "重复写入。",
            hookActivity: "mentor-debt 推进",
            mood: "紧绷",
            chapterType: "主线推进",
          },
          notes: [],
        }),
      }),
    ).toThrow(/duplicate summary/i);
  });

  it("allows reapplying the same chapter when explicitly enabled", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "zh",
          lastAppliedChapter: 12,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 12,
          facts: [],
        },
        hooks: {
          hooks: [],
        },
        chapterSummaries: {
          rows: [
            {
              chapter: 12,
              title: "旧版河埠对账",
              characters: "林月",
              events: "旧摘要。",
              stateChanges: "旧变化。",
              hookActivity: "旧钩子",
              mood: "紧绷",
              chapterType: "主线推进",
            },
          ],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 12,
        hookOps: {
          upsert: [],
          resolve: [],
          defer: [],
        },
        chapterSummary: {
          chapter: 12,
          title: "新版河埠对账",
          characters: "林月",
          events: "新摘要。",
          stateChanges: "新变化。",
          hookActivity: "新钩子",
          mood: "压抑",
          chapterType: "修订",
        },
        notes: [],
      }),
      allowReapply: true,
    });

    expect(result.manifest.lastAppliedChapter).toBe(12);
    expect(result.chapterSummaries.rows).toEqual([
      expect.objectContaining({
        chapter: 12,
        title: "新版河埠对账",
        events: "新摘要。",
      }),
    ]);
  });

  it("allows rewriting an earlier chapter without touching later chapters' state (2026-10-15 老板裁决)", () => {
    // 场景:第 1~3 章已结算,用户回头重写第 1 章——只替换第 1 章的摘要行,
    // 第 2/3 章的摘要与伏笔推进原样保留,账本游标不回拨。
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "zh",
          lastAppliedChapter: 3,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 3,
          facts: [
            {
              subject: "protagonist",
              predicate: "当前位置",
              object: "宛城官道十里亭",
              validFromChapter: 3,
              validUntilChapter: null,
              sourceChapter: 3,
            },
          ],
        },
        hooks: {
          hooks: [
            {
              hookId: "hidden-gold",
              startChapter: 1,
              type: "evidence",
              status: "progressing",
              lastAdvancedChapter: 2,
              expectedPayoff: "王大麻子膝盖藏金的来历。",
              notes: "第2章已让师爷起疑。",
            },
            {
              hookId: "courier-warning",
              startChapter: 3,
              type: "relationship",
              status: "open",
              lastAdvancedChapter: 3,
              expectedPayoff: "信使为何提前示警。",
              notes: "第3章新开。",
            },
          ],
        },
        chapterSummaries: {
          rows: [
            {
              chapter: 1,
              title: "旧版第一章",
              characters: "顾言",
              events: "旧版开局。",
              stateChanges: "旧版变化。",
              hookActivity: "hidden-gold 开",
              mood: "平缓",
              chapterType: "开局",
            },
            {
              chapter: 2,
              title: "第二章",
              characters: "顾言、师爷",
              events: "师爷起疑。",
              stateChanges: "hidden-gold 推进。",
              hookActivity: "hidden-gold 推进",
              mood: "渐紧",
              chapterType: "主线推进",
            },
            {
              chapter: 3,
              title: "第三章",
              characters: "顾言、信使",
              events: "信使示警。",
              stateChanges: "新开 courier-warning。",
              hookActivity: "courier-warning 开",
              mood: "紧张",
              chapterType: "主线推进",
            },
          ],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 1,
        currentStatePatch: {
          currentLocation: "宛城官道茶摊",
        },
        hookOps: {
          upsert: [
            {
              hookId: "hidden-gold",
              startChapter: 1,
              type: "evidence",
              status: "progressing",
              lastAdvancedChapter: 1,
              expectedPayoff: "王大麻子膝盖藏金的来历。",
              notes: "新版第一章当面点破藏金。",
            },
          ],
          mention: [],
          resolve: [],
          defer: [],
        },
        chapterSummary: {
          chapter: 1,
          title: "新版第一章",
          characters: "顾言",
          events: "顾言当面点破王大麻子膝盖藏金。",
          stateChanges: "开局反差拉满。",
          hookActivity: "hidden-gold 推进",
          mood: "轻快诙谐",
          chapterType: "开局",
        },
        notes: [],
      }),
      allowReapply: true,
    });

    // 游标不回拨:账本仍记录已结算到第 3 章,后续新章照常顺序应用。
    expect(result.manifest.lastAppliedChapter).toBe(3);
    // 第 1 章摘要行被替换,第 2、3 章原样保留。
    expect(result.chapterSummaries.rows.map((row) => [row.chapter, row.title])).toEqual([
      [1, "新版第一章"],
      [2, "第二章"],
      [3, "第三章"],
    ]);
    // 伏笔合并只进不退:第 2 章的推进记录与第 3 章新开的伏笔都不被第 1 章重写拖回去。
    expect(result.hooks.hooks).toEqual([
      expect.objectContaining({ hookId: "hidden-gold", status: "progressing", lastAdvancedChapter: 2 }),
      expect.objectContaining({ hookId: "courier-warning", status: "open", lastAdvancedChapter: 3 }),
    ]);
    // 重写章的当前状态标签照常刷新,校验器约束(currentState.chapter ≤ 游标)不被破坏。
    expect(result.currentState.facts).toEqual([
      expect.objectContaining({ predicate: "当前位置", object: "宛城官道茶摊", sourceChapter: 1 }),
    ]);
    expect(result.currentState.chapter).toBeLessThanOrEqual(result.manifest.lastAppliedChapter);
  });

  it("ignores resolve and defer operations for unknown hooks", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "en",
          lastAppliedChapter: 11,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 11,
          facts: [],
        },
        hooks: {
          hooks: [],
        },
        chapterSummaries: {
          rows: [],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 12,
        hookOps: {
          upsert: [],
          resolve: ["mentor-debt"],
          defer: ["mentor-debt-later"],
        },
        notes: [],
      }),
    });

    expect(result.manifest.lastAppliedChapter).toBe(12);
    expect(result.hooks.hooks).toEqual([]);
  });

  it("keeps mention-only hooks from mutating lastAdvancedChapter", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "en",
          lastAppliedChapter: 11,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 11,
          facts: [],
        },
        hooks: {
          hooks: [
            {
              hookId: "mentor-debt",
              startChapter: 1,
              type: "relationship",
              status: "open",
              lastAdvancedChapter: 8,
              expectedPayoff: "Reveal the debt.",
              notes: "Still unresolved.",
            },
          ],
        },
        chapterSummaries: {
          rows: [],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 12,
        hookOps: {
          upsert: [],
          mention: ["mentor-debt"],
          resolve: [],
          defer: [],
        },
        notes: [],
      }),
    });

    expect(result.hooks.hooks).toEqual([
      expect.objectContaining({
        hookId: "mentor-debt",
        lastAdvancedChapter: 8,
        status: "open",
      }),
    ]);
  });

  it("does not downgrade an existing progressed hook when the next delta restates it as open", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "zh",
          lastAppliedChapter: 2,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 2,
          facts: [],
        },
        hooks: {
          hooks: [
            {
              hookId: "pressure-record",
              startChapter: 1,
              type: "evidence",
              status: "progressing",
              lastAdvancedChapter: 2,
              expectedPayoff: "公开一号泵房压力异常的签字漏洞。",
              notes: "第2章已让主角拿到压力曲线。",
            },
          ],
        },
        chapterSummaries: {
          rows: [],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 3,
        hookOps: {
          upsert: [
            {
              hookId: "pressure-record",
              startChapter: 1,
              type: "evidence",
              status: "open",
              lastAdvancedChapter: 2,
              expectedPayoff: "公开一号泵房压力异常的签字漏洞。",
              notes: "第3章再次提到压力曲线，但没有新推进。",
            },
          ],
          mention: [],
          resolve: [],
          defer: [],
        },
        notes: [],
      }),
    });

    expect(result.hooks.hooks).toEqual([
      expect.objectContaining({
        hookId: "pressure-record",
        status: "progressing",
        lastAdvancedChapter: 2,
      }),
    ]);
  });

  it("does not resurrect a resolved hook when the next delta restates it as open", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "zh",
          lastAppliedChapter: 8,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 8,
          facts: [],
        },
        hooks: {
          hooks: [
            {
              hookId: "sealed-toolbox",
              startChapter: 1,
              type: "evidence",
              status: "resolved",
              lastAdvancedChapter: 8,
              expectedPayoff: "揭开红色封条是谁重新贴上的。",
              notes: "第8章已兑现封条来源。",
            },
          ],
        },
        chapterSummaries: {
          rows: [],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 9,
        hookOps: {
          upsert: [
            {
              hookId: "sealed-toolbox",
              startChapter: 1,
              type: "evidence",
              status: "open",
              lastAdvancedChapter: 8,
              expectedPayoff: "揭开红色封条是谁重新贴上的。",
              notes: "第9章回看封条，不应重开已兑现钩子。",
            },
          ],
          mention: [],
          resolve: [],
          defer: [],
        },
        notes: [],
      }),
    });

    expect(result.hooks.hooks).toEqual([
      expect.objectContaining({
        hookId: "sealed-toolbox",
        status: "resolved",
        lastAdvancedChapter: 8,
      }),
    ]);
  });

  it("merges duplicate restated hook families into the matched active hook", () => {
    const result = applyRuntimeStateDelta({
      snapshot: {
        manifest: {
          schemaVersion: 2,
          language: "en",
          lastAppliedChapter: 11,
          projectionVersion: 1,
          migrationWarnings: [],
        },
        currentState: {
          chapter: 11,
          facts: [],
        },
        hooks: {
          hooks: [
            {
              hookId: "anonymous-source-scope",
              startChapter: 3,
              type: "source-risk",
              status: "open",
              lastAdvancedChapter: 8,
              expectedPayoff: "Reveal how much the anonymous source already knew about the route and address.",
              notes: "Still unresolved anonymous source knowledge question.",
            },
          ],
        },
        chapterSummaries: {
          rows: [],
        },
      },
      delta: RuntimeStateDeltaSchema.parse({
        chapter: 12,
        hookOps: {
          upsert: [
            {
              hookId: "anonymous-source-restated",
              startChapter: 12,
              type: "source-risk",
              status: "open",
              lastAdvancedChapter: 12,
              expectedPayoff: "Reveal how much the anonymous source already knew about the route.",
              notes: "Anonymous source knowledge question restated with slightly different wording.",
            },
          ],
          mention: [],
          resolve: [],
          defer: [],
        },
        notes: [],
      }),
    });

    expect(result.hooks.hooks).toHaveLength(1);
    expect(result.hooks.hooks[0]).toEqual(expect.objectContaining({
      hookId: "anonymous-source-scope",
      lastAdvancedChapter: 12,
    }));
  });
});
