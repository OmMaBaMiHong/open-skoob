/**
 * 知识库问答测试。
 *
 * 盯死三件事，因为这三件事错了用户是**看不出来**的——答案照样通顺，只是错的：
 *   1. 分诊对不对（问发展过程不能只回档案）；
 *   2. 没落地的实体绝不进上下文（幻觉入口）；
 *   3. 没事实时不调模型（宁可说不知道）。
 */
import { describe, it, expect, vi } from "vitest";
import {
  askKnowledgeBase, planDeterministically, extractChapterNumbers, extractEntityHints,
  assembleContext,
  resolveEntities,
  type KbGraphPort, type KbQaPorts, type EntityRef, type EntityDossier,
  type TimelineEntry, type StructureView,
} from "../tianwang/kb-qa.js";

/* ── 假图谱 ── */

const 朱慈: EntityRef = {
  name: "朱慈", type: "Character", tier: "major",
  plotWeight: 95, appearanceCount: 87, firstChapter: 3,
};

it("主角的神通与境界问题不能被同名功法/规则抢占", async () => {
  const rule: EntityRef = { ...朱慈, name: "赏善罚恶神通", type: "Rule" };
  const graph = makeGraph({ resolveEntities: async () => [rule] });
  const plan = planDeterministically("主角是谁？会什么武功神通？最高境界是什么？");
  expect(await resolveEntities(plan, "mother", graph)).toEqual([朱慈]);
});

const 朱慈档案: EntityDossier = {
  ...朱慈, agentType: "protagonist",
  summary: "穿越成贾府新主人的落魄太子",
  persona: "隐忍、擅长借势", appearance: "眉眼清冷",
  bio: "抄家后接手贾府", goal: "重掌权柄",
  conflict: "身份暴露即死", abilities: "过目不忘、识人",
  relationships: "与林黛玉互为倚仗", growth: "从任人拿捏到执掌全局",
  flowTags: ["权谋", "宅斗"], aliases: ["太子", "朱慈烺"],
};

function makeGraph(overrides: Partial<KbGraphPort> = {}): KbGraphPort {
  return {
    resolveEntities: async (_g, names) =>
      names.some((n) => ["朱慈", "太子", "朱慈烺"].includes(n)) ? [朱慈] : [],
    topEntities: async () => [朱慈],
    entityDossier: async (_g, name) => (name === "朱慈" ? 朱慈档案 : null),
    entityTimeline: async () => [
      { chapter: 3, chapterTitle: "登场", summary: "接手贾府", emotionIntensity: 60, climaxLevel: "none", cycleTitle: "初掌贾府" },
      { chapter: 30, chapterTitle: "立威", summary: "整肃管事", emotionIntensity: 85, climaxLevel: "medium", cycleTitle: "初掌贾府" },
      { chapter: 88, chapterTitle: "出关", summary: "北上", emotionIntensity: 92, climaxLevel: "large", cycleTitle: "关外" },
    ] satisfies TimelineEntry[],
    entityRelations: async () => [
      { from: "朱慈", type: "倚仗", to: "林黛玉", description: "互为奥援" },
    ],
    structure: async () => ({
      genre: "权谋宅斗", goldFinger: "过目不忘", worldviewSeed: "红楼抄家后",
      storyFrame: "架空大明未亡的红楼世界，皇子接手被抄的贾府",
      bookRules: "君主立宪，皇子无诏不得掌兵",
      coreConflict: "朱慈与勋贵集团争夺外东北控制权",
      protagonist: "朱慈", antagonist: "勋贵集团",
      chapterCount: 174,
      arcs: [{
        name: "第一卷", title: "初掌贾府", goal: "站稳脚跟",
        chapterRange: "1-80章", region: "贾府",
        stageGoal: "开局立足", coreConflict: "外有勋贵，内有主母",
        startState: "白身入府", endState: "执掌中馈",
        turningPoint: "祠堂对质那一循环", remainingGoal: "兵权仍未到手",
      }],
      cycles: [{
        title: "初掌贾府", summary: "接手到立威", goal: "站稳",
        chapterStart: 1, chapterEnd: 40, boundaryReason: "大爽点",
        coreConflict: "管事阳奉阴违，主母虎视眈眈",
        startState: "刚接手，无人服他",
        endState: "整肃管事，府中初定",
        escalations: "先被克扣月钱，再被当众下不来台，最后账房失窃",
        midpointReversal: "查账发现主母才是幕后",
        climax: "祠堂当众对质",
        settlement: "撤换管事，收回账房",
        nextHook: "主母暗中送信出府",
      }],
      outlines: [{ kind: "主线", title: "复位", summary: "从贾府到朝堂" }],
    } satisfies StructureView),
    chapters: async (_g, numbers) => numbers.map((n) => ({
      number: n, title: `第${n}章`, summary: `第${n}章内容`,
      hooks: ["下章有变"], events: ["事件A"], cast: ["朱慈"],
      purpose: "推进主线", stateChanges: ["贾府易主"], nextBridge: "引出入宫",
    })),
    foreshadows: async () => [
      { title: "玉佩", setup: "第3章掉落", payoff: "", status: "未回收", chapterStart: 3, chapterEnd: null },
    ],
    ...overrides,
  };
}

function makePorts(graph: KbGraphPort, synthesize = vi.fn(async () => "答案 [1]")): KbQaPorts & { synthesize: typeof synthesize } {
  return { graph, llm: { synthesize }, synthesize };
}

/* ══════════════════════ 分诊 ══════════════════════ */

describe("问句分诊", () => {
  it("「发展过程」走 arc，不是 dossier——只回档案就丢了过程", () => {
    expect(planDeterministically("朱慈的发展过程是怎样的").facet).toBe("entity-arc");
    expect(planDeterministically("主角经历了什么").facet).toBe("entity-arc");
  });

  it("「是谁」走 dossier", () => {
    expect(planDeterministically("朱慈是谁").facet).toBe("entity-dossier");
    expect(planDeterministically("谁是主角").facet).toBe("entity-dossier");
  });

  it("关系、结构、伏笔各走各的", () => {
    expect(planDeterministically("朱慈和谁是什么关系").facet).toBe("entity-relations");
    expect(planDeterministically("这本书分几卷").facet).toBe("structure");
    expect(planDeterministically("埋了哪些伏笔还没回收").facet).toBe("foreshadow");
  });

  it("点了章号就走 chapter——不能被「什么」抢走", () => {
    const plan = planDeterministically("第30章讲了什么");
    expect(plan.facet).toBe("chapter");
    expect(plan.chapterNumbers).toEqual([30]);
  });

  it("说不清的问题落到语义兜底", () => {
    expect(planDeterministically("这书好看吗").facet).toBe("semantic");
  });

  it("问「主角」不点名也能识别", () => {
    expect(planDeterministically("主角是谁").wantsProtagonist).toBe(true);
    expect(planDeterministically("朱慈是谁").wantsProtagonist).toBe(false);
  });
});

describe("章号抽取", () => {
  it("认得几种写法", () => {
    expect(extractChapterNumbers("第30章")).toEqual([30]);
    expect(extractChapterNumbers("chapter 12")).toEqual([12]);
    expect(extractChapterNumbers("第3章和第30章")).toEqual([3, 30]);
  });
  it("没有章号就是空", () => {
    expect(extractChapterNumbers("朱慈是谁")).toEqual([]);
  });
});

describe("实体名粗抠", () => {
  it("功能词不能被当成名字——否则「发展过程」会被拿去查角色", () => {
    const hints = extractEntityHints("主角的发展过程");
    expect(hints).not.toContain("发展");
    expect(hints).not.toContain("过程");
    expect(hints).not.toContain("主角");
  });
  it("真名字要抠得到", () => {
    expect(extractEntityHints("朱慈是谁")).toContain("朱慈");
  });

  it("滑窗切出的半截词不能留——「发展过程」会切出一串垃圾候选", () => {
    const hints = extractEntityHints("朱慈的发展过程是怎样的");
    expect(hints).toContain("朱慈");
    // 这些都是滑窗产生的噪声，实测曾原样出现在给用户的报错里
    for (const junk of ["发展过程", "发展过", "展过程", "展过"]) {
      expect(hints).not.toContain(junk);
    }
  });
});

/* ══════════════════════ 取数装配 ══════════════════════ */

describe("上下文装配", () => {
  it("发展过程要同时给档案和有序轨迹——缺一个都答不好", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("朱慈的发展过程"),
      graphId: "g1", question: "朱慈的发展过程", ports: makePorts(makeGraph()),
    });
    const kinds = ctx.citations.map((c) => c.kind);
    expect(kinds).toContain("档案");
    expect(kinds).toContain("章节");
    // 轨迹必须保持章号升序
    const timeline = ctx.citations.find((c) => c.kind === "章节")!.detail;
    expect(timeline.indexOf("第3章")).toBeLessThan(timeline.indexOf("第30章"));
    expect(timeline.indexOf("第30章")).toBeLessThan(timeline.indexOf("第88章"));
  });

  it("档案把 14 个字段都摊开——成长弧线不能漏", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("朱慈是谁"),
      graphId: "g1", question: "朱慈是谁", ports: makePorts(makeGraph()),
    });
    const detail = ctx.citations[0]!.detail;
    for (const field of ["目标", "冲突", "能力", "成长弧线", "别名", "首次登场", "出场章数"]) {
      expect(detail).toContain(field);
    }
  });

  it("别名能落到本体——「太子」查得到朱慈", async () => {
    const entities = (await assembleContext({
      plan: planDeterministically("太子是谁"),
      graphId: "g1", question: "太子是谁", ports: makePorts(makeGraph()),
    })).entities;
    expect(entities.map((e) => e.name)).toEqual(["朱慈"]);
  });

  it("问主角不点名时按剧情权重兜底", async () => {
    const topEntities = vi.fn(async () => [朱慈]);
    await assembleContext({
      plan: planDeterministically("主角是谁"),
      graphId: "g1", question: "主角是谁",
      ports: makePorts(makeGraph({ resolveEntities: async () => [], topEntities })),
    });
    expect(topEntities).toHaveBeenCalled();
  });

  it("引用编号和上下文块一一对应——引用错位比答错更难查", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(makeGraph()),
    });
    for (const citation of ctx.citations) {
      expect(ctx.contextText).toContain(`[${citation.index}] ${citation.kind} · ${citation.label}`);
    }
    expect(ctx.citations.map((c) => c.index)).toEqual(ctx.citations.map((_, i) => i + 1));
  });

  it("世界观总纲要进结构问答——对齐写书侧 WorldviewFoundationOutput", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(makeGraph()),
    });
    const overview = ctx.citations.find((c) => c.label === "全书概览")!.detail;
    for (const field of ["故事框架", "硬规则", "核心冲突", "主角：朱慈", "对立面"]) {
      expect(overview).toContain(field);
    }
  });

  it("循环要给出完整故事结构——只给摘要就是空话", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(makeGraph()),
    });
    const cycle = ctx.citations.find((c) => c.kind === "循环")!.detail;
    // 写书侧 CyclePlanOutput.cycle 的那几项，缺一项这个循环就讲不成故事
    for (const field of ["核心冲突", "起始状态", "升级过程", "中点反转", "高潮", "结算", "结束状态", "钩子"]) {
      expect(cycle).toContain(field);
    }
    // 起止状态必须真的不同，否则说明这一段没推进
    expect(cycle).toContain("刚接手，无人服他");
    expect(cycle).toContain("整肃管事，府中初定");
  });

  it("大卷要给出卷级故事弧，不只是名字和范围", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(makeGraph()),
    });
    const arc = ctx.citations.find((c) => c.kind === "大卷")!.detail;
    for (const field of ["在全书里的位置", "核心矛盾", "卷首处境", "卷末处境", "关键转折", "遗留问题"]) {
      expect(arc).toContain(field);
    }
  });

  it("章节问答带回章号，前端才能跳原文", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("第30章讲了什么"),
      graphId: "g1", question: "第30章讲了什么", ports: makePorts(makeGraph()),
    });
    expect(ctx.citations[0]!.chapterNumber).toBe(30);
  });

  it("结构化够厚时不再调语义检索——上下文预算留给答案", async () => {
    const search = vi.fn(async () => []);
    await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷",
      ports: { ...makePorts(makeGraph()), semantic: { search } },
    });
    expect(search).not.toHaveBeenCalled();
  });

  it("语义兜底时才检索，并且按书限定", async () => {
    const search = vi.fn(async () => [
      { id: "c1", title: "片段", text: "原文…", score: 0.8, chapterNumber: 5 },
    ]);
    const ctx = await assembleContext({
      plan: planDeterministically("这书好看吗"),
      graphId: "g1", question: "这书好看吗",
      ports: { ...makePorts(makeGraph()), semantic: { search } },
    });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ graphId: "g1" }));
    expect(ctx.citations[0]!.kind).toBe("原文");
  });
});

/* ══════════════════════ 幻觉防线 ══════════════════════ */

describe("不编造", () => {
  it("查不到实体时不调模型，直说没有", async () => {
    const synthesize = vi.fn(async () => "我编一个");
    const ports = makePorts(makeGraph({ resolveEntities: async () => [], topEntities: async () => [] }), synthesize);
    const out = await askKnowledgeBase({ question: "王二狗是谁", graphId: "g1", ports });

    expect(synthesize).not.toHaveBeenCalled();
    expect(out.empty).toBe(true);
    expect(out.answer).toContain("没有找到");
  });

  it("没落地的名字绝不进上下文", async () => {
    const ports = makePorts(makeGraph({ resolveEntities: async () => [], topEntities: async () => [] }));
    const ctx = await assembleContext({
      plan: planDeterministically("王二狗是谁"),
      graphId: "g1", question: "王二狗是谁", ports,
    });
    expect(ctx.contextText).not.toContain("王二狗");
    expect(ctx.citations).toHaveLength(0);
  });

  it("一卷都没有时要说「还没拆到」，不能说「分 0 卷」——那听起来像事实", async () => {
    const graph = makeGraph({
      structure: async () => ({
        genre: "", goldFinger: "", worldviewSeed: "",
        storyFrame: "", bookRules: "", coreConflict: "",
        protagonist: "", antagonist: "",
        chapterCount: 174, arcs: [], cycles: [], outlines: [],
      }),
    });
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(graph),
    });
    expect(ctx.contextText).toContain("尚未拆出卷结构");
    expect(ctx.contextText).toContain("还没走到脉络师");
  });

  it("有卷时不加那句提示", async () => {
    const ctx = await assembleContext({
      plan: planDeterministically("这本书分几卷"),
      graphId: "g1", question: "这本书分几卷", ports: makePorts(makeGraph()),
    });
    expect(ctx.contextText).not.toContain("尚未拆出卷结构");
  });

  it("查不到实体时的报错只列最像名字的，不吐一串半截词", async () => {
    const ports = makePorts(makeGraph({ resolveEntities: async () => [], topEntities: async () => [] }));
    const out = await askKnowledgeBase({ question: "朱慈的发展过程", graphId: "g1", ports });
    expect(out.empty).toBe(true);
    // 实测曾输出「发展过程、发展过、展过程、朱慈、展过」——用户看了只会更困惑
    expect(out.answer).not.toContain("展过");
    expect(out.answer.match(/、/g)?.length ?? 0).toBeLessThanOrEqual(2);
  });

  it("空问题不查库", async () => {
    const graph = makeGraph();
    const spy = vi.spyOn(graph, "resolveEntities");
    const out = await askKnowledgeBase({ question: "   ", graphId: "g1", ports: makePorts(graph) });
    expect(out.empty).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it("系统提示词禁止自己数数和补全", async () => {
    const { KB_QA_SYSTEM_PROMPT } = await import("../tianwang/kb-qa.js");
    expect(KB_QA_SYSTEM_PROMPT).toContain("不要推测");
    expect(KB_QA_SYSTEM_PROMPT).toContain("不要自己数");
  });
});

/* ══════════════════════ 降级 ══════════════════════ */

describe("规划降级", () => {
  it("模型规划挂了就退回确定性规划，不整个失败", async () => {
    const ports: KbQaPorts = {
      graph: makeGraph(),
      llm: {
        plan: async () => { throw new Error("LLM 挂了"); },
        synthesize: async () => "答案 [1]",
      },
    };
    const out = await askKnowledgeBase({ question: "朱慈的发展过程", graphId: "g1", ports });
    expect(out.empty).toBe(false);
    expect(out.facet).toBe("entity-arc");
  });

  it("模型规划可用时听它的", async () => {
    const ports: KbQaPorts = {
      graph: makeGraph(),
      llm: {
        plan: async () => ({ facet: "structure", entityHints: [], chapterNumbers: [], wantsProtagonist: false }),
        synthesize: async () => "答案 [1]",
      },
    };
    const out = await askKnowledgeBase({ question: "随便问问", graphId: "g1", ports });
    expect(out.facet).toBe("structure");
  });
});

/* ══════════════════════ 端到端 ══════════════════════ */

describe("问一句答一句", () => {
  it("「朱慈的发展过程」——这是验收标准里那一问", async () => {
    const synthesize = vi.fn(async () => "朱慈从任人拿捏到执掌全局 [1][2]");
    const ports = makePorts(makeGraph(), synthesize);
    const out = await askKnowledgeBase({ question: "朱慈的发展过程是怎样的", graphId: "g1", ports });

    expect(out.empty).toBe(false);
    expect(out.facet).toBe("entity-arc");
    expect(out.citations.length).toBeGreaterThanOrEqual(2);

    // 交给模型的上下文里必须真的含有这些事实，否则答案再顺也是编的
    const context = synthesize.mock.calls[0]![0]!.context;
    expect(context).toContain("从任人拿捏到执掌全局");  // growth
    expect(context).toContain("第 3 章");                // 首次登场
    expect(context).toContain("87");                     // 出场章数
    expect(context).toContain("第88章");                 // 轨迹末站
  });
});

describe("完整选中资料上下文", () => {
  it("does not discard cycles after the twelfth", async () => {
    const base = await makeGraph().structure("book");
    const cycles = Array.from({ length: 20 }, (_, i) => ({ ...base.cycles[0]!, title: `循环${i + 1}`, summary: `事实${i + 1}` }));
    const result = await assembleContext({ question: "全部大纲", graphId: "book", plan: planDeterministically("全部大纲"), ports: makePorts(makeGraph({ structure: async () => ({ ...base, cycles }) })) });
    expect(result.citations.filter(c => c.kind === "循环")).toHaveLength(20);
    expect(result.contextText).toContain("事实20");
  });
  it("retains passage tails and processes all large context parts", async () => {
    const text = "甲".repeat(9000) + "第九千字后的关键设定" + "乙".repeat(9000) + "最后的真相";
    const seen: string[] = [];
    const synthesize = vi.fn(async ({ context }: { context: string }) => { seen.push(context); return "分段事实 [1]"; });
    const result = await askKnowledgeBase({ question: "这书好看吗", graphId: "book", options: { contextCharacters: 3000 }, ports: { graph: makeGraph(), llm: { synthesize }, semantic: { search: async () => [{ id: "full", title: "完整证据", text, score: 1 }] } } });
    expect(result.citations[0]!.detail).toBe(text);
    expect(seen.join("\n")).toContain("第九千字后的关键设定");
    expect(seen.join("\n")).toContain("最后的真相");
    expect(seen.every(part => part.length <= 3100)).toBe(true);
  });
});
