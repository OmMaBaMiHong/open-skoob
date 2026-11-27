/**
 * 拆书编排器测试。
 *
 * 这里要证明的核心不是「顺序对不对」，而是**「门禁真的会拦住空产出」**——
 * 前两次拆书（苟在初圣魔门 1440 章、红楼 174 章）都是全绿收工、图谱空库，
 * 根因就是没有任何一处在做回读校验。所以每一条断言都围绕这个。
 *
 * 全部用假 ports，不连 Neo4j/Postgres：门禁逻辑是纯函数，编排逻辑也该是纯的，
 * 要起数据库才能测的编排器等于没法测。
 */
import { NOVEL_RELATION_TYPES } from "../tianwang/masters-seed.js";
import { describe, it, expect, vi } from "vitest";
import {
  runDeconstruction,
  type DeconstructionStatePort,
  type DeconstructionEvent,
  type MasterHandler,
  type AdvanceableStage,
} from "../tianwang/deconstruction-pipeline.js";
import {
  DECONSTRUCTION_MASTERS,
  type DeconstructionFacts,
  type DeconstructionMasterId,
} from "../tianwang/masters.js";

/** 一份「全都做对了」的事实——所有 18 道门禁都过。 */
const GOOD: DeconstructionFacts = {
  openingStored:true,outlineStored:true,extractionStored:true,
  slug: "test-book",
  manifestPresent: true,
  storedChapters: 100,
  indexChapters: 100,
  indexVolumes: 4,
  volumesDeclared: true,
  genreDecided: true,
  styleProfiled: true,
  graphNodes: 1,
  entityTypes: 7,
  relationTypes: NOVEL_RELATION_TYPES.length,
  chapterNodes: 100,
  chapterNodesWithSummary: 100,
  chaptersWithCast: 100, chaptersWithHook: 100,
  volumeNodes: 4,
  cycleNodes: 10,
  chaptersCoveredByCycle: 100,
  outlineKinds: 5,
  foreshadowNodes: 3,
  extractedEntities: 18,
  mergedAliases: 0,
  entityNodes: 18,
  entityRelationEdges: 30,
  protagonistOutDegree: 6,
  expectedProfiles: 18,
  completeProfiles: 18,
  protagonistProfileComplete: true,
  assetRegistered: true,
  assetHasGraphId: true,
  assetHasBlobKey: true,
  skillLocated: true,
};

/** 记录状态机被怎么调用的假实现。 */
function fakeState() {
  const stages: AdvanceableStage[] = [];
  const progress: Array<readonly [number, number]> = [];
  let failed: { stage: string; reason: string } | null = null;
  let completed: { agentCount: number; graphId: string } | null = null;
  let partial: { scopeChapters: number; bookChapters: number } | null = null;
  const port: DeconstructionStatePort = {
    advanceStage: async ({ stage }) => { stages.push(stage); },
    reportStageProgress: async (_slug, done, total) => { progress.push([done, total] as const); },
    reportUsage: async () => {},
    failDeconstruction: async ({ stage, reason }) => { failed = { stage, reason }; },
    completeDeconstruction: async ({ agentCount, graphId }) => { completed = { agentCount, graphId }; },
    pausePartialDeconstruction: async (input) => { partial = input; },
  };
  return {
    port, stages, progress,
    get failed() { return failed; },
    get completed() { return completed; },
    get partial() { return partial; },
  };
}

function run(opts: {
  facts: DeconstructionFacts | ((call: number) => DeconstructionFacts);
  handlers?: Partial<Record<DeconstructionMasterId, MasterHandler>>;
  events?: DeconstructionEvent[];
  maxAttempts?: number;
  resumeFromStage?: string;
  state?: ReturnType<typeof fakeState>;
  scope?: { scopeChapters: number; bookChapters: number };
}) {
  const state = opts.state ?? fakeState();
  let calls = 0;
  return {
    state,
    promise: runDeconstruction({
      slug: "test-book",
      title: "测试书",
      graphId: "test-book",
      sourceBlobKey: "test-book/rev1/",
      handlers: opts.handlers ?? {},
      resumeFromStage: opts.resumeFromStage,
      scope: opts.scope,
      state: state.port,
      collectFacts: async () => {
        const f = typeof opts.facts === "function" ? opts.facts(calls) : opts.facts;
        calls += 1;
        return f;
      },
      ...(opts.events ? { onEvent: (e: DeconstructionEvent) => opts.events!.push(e) } : {}),
      ...(opts.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
    }),
  };
}

describe("runDeconstruction", () => {
  it("finishes the selected 30 chapters through weaver and loremaster before pausing without whole-book publication", async () => {
    const reached: DeconstructionMasterId[] = [];
    const handlers = Object.fromEntries(DECONSTRUCTION_MASTERS.map(master => [master.id, async () => { reached.push(master.id); }])) as Record<DeconstructionMasterId, MasterHandler>;
    const pending = run({ facts: GOOD, handlers, scope: { scopeChapters: 30, bookChapters: 120 } });
    expect(await pending.promise).toMatchObject({ ok: true, partial: true, stopped: true });
    expect(reached).toContain("weaver");
    expect(reached).toContain("loremaster");
    expect(reached).not.toContain("auditor");
    expect(pending.state.partial).toMatchObject({ scopeChapters: 30, bookChapters: 120 });
    expect(pending.state.completed).toBeNull();
  });
  it("归并后按本书现有档案计数，不把注册表里的历史别名重复计入", async () => {
    const { state, promise } = run({ facts: { ...GOOD, registeredProfiles: GOOD.completeProfiles + 12 } });
    expect((await promise).ok).toBe(true);
    expect(state.completed?.agentCount).toBe(GOOD.completeProfiles);
  });
  it("全部门禁通过时跑完七关并标记完成", async () => {
    const { state, promise } = run({ facts: GOOD });
    const result = await promise;

    expect(result.ok).toBe(true);
    expect(result.stage).toBe("ready");
    expect(state.failed).toBeNull();
    expect(state.completed).toEqual({ agentCount: 18, graphId: "test-book" });
  });

  it("图谱前置：本体师在任何内容工作之前就跑", async () => {
    const order: DeconstructionMasterId[] = [];
    const handlers = Object.fromEntries(
      DECONSTRUCTION_MASTERS.map((m) => [m.id, async () => { order.push(m.id); }]),
    ) as Record<DeconstructionMasterId, MasterHandler>;

    await run({ facts: GOOD, handlers }).promise;

    // 本体师（建图谱）必须排在纪事师/脉络师/设定师（填内容）之前。
    // 老流程把图谱放在倒数第二步，正是「全绿但空库」的根因。
    expect(order.indexOf("ontologist")).toBeLessThan(order.indexOf("chronicler"));
    expect(order.indexOf("ontologist")).toBeLessThan(order.indexOf("weaver"));
    expect(order.indexOf("ontologist")).toBeLessThan(order.indexOf("loremaster"));
    expect(order).toEqual([
      "archivist", "cartographer", "opener", "ontologist",
      "chronicler", "weaver", "loremaster", "auditor",
    ]);
  });

  it("图谱没建起来就当场停，不会继续往下跑", async () => {
    const reached: DeconstructionMasterId[] = [];
    const handlers = Object.fromEntries(
      DECONSTRUCTION_MASTERS.map((m) => [m.id, async () => { reached.push(m.id); }]),
    ) as Record<DeconstructionMasterId, MasterHandler>;

    const { state, promise } = run({
      facts: { ...GOOD, graphNodes: 0 },   // 本体师没建出 Graph 节点
      handlers,
    });
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("ontologist");
    expect(result.stage).toBe("graph_ready");
    expect(state.failed?.reason).toContain("本体师");
    // 关键：后面三位师傅一次都没被调用过
    expect(reached).not.toContain("chronicler");
    expect(reached).not.toContain("loremaster");
  });

  it("抽出了实体但没落库，会被设定师的门禁拦住", async () => {
    // 这正是红楼和苟在初圣魔门的真实情况：
    // 产物文件里有 18 个角色，Neo4j 里 Entity 是 0。
    const { state, promise } = run({
      facts: { ...GOOD, extractedEntities: 18, entityNodes: 0, entityRelationEdges: 0 },
    });
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("loremaster");
    expect(state.failed?.reason).toContain("设定师");
    expect(state.completed).toBeNull();
  });

  it("调用或保存异常不能被已有产物计数掩盖", async () => {
    const events:DeconstructionEvent[]=[];
    const result=await run({facts:GOOD,handlers:{chronicler:async()=>{throw new Error("provider 503");}},events}).promise;
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("provider 503");
    expect(events.some(e=>e.kind==="master.passed" && e.master==="chronicler")).toBe(false);
  });

  it("师傅抛异常且门禁不过时，失败原因里带上报错", async () => {
    const { state, promise } = run({
      facts: { ...GOOD, graphNodes: 0 },
      handlers: { ontologist: async () => { throw new Error("Neo4j 连不上"); } },
    });
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(state.failed?.reason).toContain("执行中断：Neo4j 连不上");
    expect(state.failed?.reason).toContain("尚未完成：");
    expect(state.failed?.reason).toContain("本体师");
  });

  it("师傅完整跑完后门禁不过不自动重跑：判定即终审，产物保留", async () => {
    const events: DeconstructionEvent[] = [];
    // 完整跑完（不抛）但回读不到 Graph 节点——重跑只会把已有产物再买一遍。
    let ontologistAttempts = 0;
    const result = await run({
      facts: () => ({ ...GOOD, graphNodes: 0 }),
      handlers: { ontologist: async () => { ontologistAttempts += 1; } },
      events,
    }).promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("ontologist");
    expect(ontologistAttempts).toBe(1);
    expect(events.filter((e) => e.kind === "master.retrying")).toHaveLength(0);
  });

  it("脉络师的单元恢复由Agent管理，真实边界错误不再重跑整位师傅", async () => {
    const weaver = vi.fn(async () => { throw new Error("INSUFFICIENT_BALANCE"); });
    const result = await run({ facts: GOOD, handlers: { weaver } }).promise;
    expect(result.failedMaster).toBe("weaver");
    expect(weaver).toHaveBeenCalledOnce();
    expect(result.reason).toContain("INSUFFICIENT_BALANCE");
  });

  it.each(["chronicler", "weaver"] as const)("does not replay %s after a provider requires account verification", async master => {
    const error = 'HTTP 429 {"code":"","message":"请登录platform进行实名认证以获取更高rpm (request id: test)","type":"AgnesAI_error"}';
    const handler = vi.fn(async () => { throw new Error(error); });
    const result = await run({ facts: GOOD, handlers: { [master]: handler } }).promise;
    expect(result.failedMaster).toBe(master);
    expect(handler).toHaveBeenCalledOnce();
    expect(result.reason).toContain(error);
  });

  it("执行中断的师傅才自动补跑；第二次过了就继续", async () => {
    const events: DeconstructionEvent[] = [];
    // 第一次本体师抛异常（执行中断），第二次跑完且产物齐了。
    let ontologistAttempts = 0;
    const result = await run({
      facts: () => (ontologistAttempts >= 2 ? GOOD : { ...GOOD, graphNodes: 0 }),
      handlers: {
        ontologist: async () => {
          ontologistAttempts += 1;
          if (ontologistAttempts === 1) throw new Error("上游 503");
        },
      },
      events,
    }).promise;
    expect(ontologistAttempts).toBe(2);

    expect(result.ok).toBe(true);
    const retried = events.filter((e) => e.kind === "master.retrying");
    expect(retried).toHaveLength(1);
    expect(retried[0]!.master).toBe("ontologist");
  });

  it("onFail=stop 的师傅不重试，一次不过就收", async () => {
    const events: DeconstructionEvent[] = [];
    // archivist 的 onFail 是 stop
    expect(DECONSTRUCTION_MASTERS.find((m) => m.id === "archivist")!.onFail).toBe("stop");

    const result = await run({ facts: { ...GOOD, manifestPresent: false }, events }).promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("archivist");
    expect(events.filter((e) => e.kind === "master.retrying")).toHaveLength(0);
  });

  it("软门禁不过不拦路（未识别到卷结构只告警）", async () => {
    const result = await run({
      // volumesDeclared=false 是软门禁；volumeNodes 跟着 indexVolumes=0 保持一致
      facts: { ...GOOD, volumesDeclared: false, indexVolumes: 0, volumeNodes: 0 },
    }).promise;

    expect(result.ok).toBe(true);
    expect(result.report?.softWarnings.some((w) => w.id === "index-volumes-declared")).toBe(true);
  });

  it("阶段推进顺序与七师声明一致，且设定师会走两个阶段", async () => {
    const { state, promise } = run({
      facts: GOOD,
      handlers: {
        loremaster: async (ctx) => { await ctx.enterStage("profiling"); },
      },
    });
    await promise;

    expect(state.stages).toEqual([
      "stored", "indexed", "opening", "graph_ready", "chaptering",
      "outlining", "extracting", "profiling", "auditing",
    ]);
  });

  it("师傅不能进入自己没声明的阶段", async () => {
    const { state, promise } = run({
      facts: { ...GOOD, chapterNodesWithSummary: 0 },
      handlers: {
        // 纪事师只有 chaptering，跳到 profiling 属越界
        chronicler: async (ctx) => { await ctx.enterStage("profiling"); },
      },
    });
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("chronicler");
    expect(state.failed?.reason).toContain("cannot enter stage profiling");
  });

  it("阶段内进度会透传出去（1440 章要看得到 856/1440）", async () => {
    const { state, promise } = run({
      facts: GOOD,
      handlers: {
        chronicler: async (ctx) => {
          await ctx.report(856, 1440);
          await ctx.report(1440, 1440);
        },
      },
    });
    await promise;

    expect(state.progress).toContainEqual([856, 1440]);
    expect(state.progress).toContainEqual([1440, 1440]);
  });

  it("没注册 handler 的师傅不被跳过——照样在自己的门禁上现原形", async () => {
    // 一位师傅没实现，应该报「本体师：图谱 Graph 节点已建 期望 1 实际 0」，
    // 而不是被静默跳过、最后由验收师报一个看不出源头的错。
    const { promise } = run({ facts: { ...GOOD, graphNodes: 0 }, handlers: {} });
    const result = await promise;

    expect(result.failedMaster).toBe("ontologist");
    expect(result.reason).toContain("图谱 Graph 节点已建");
  });

  it("最终验收不过时不标记完成", async () => {
    // 前六关的门禁都过，但 skill 里 agents 是 0（验收师名下的门禁）
    const { state, promise } = run({ facts: { ...GOOD, assetHasBlobKey: false } });
    const result = await promise;

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("auditor");
    expect(state.completed).toBeNull();
    expect(result.report?.passed).toBe(false);
  });

  it("最终验收不过时先回滚已发布的产物，再判失败", async () => {
    /* 验收师可能已经把 skill 发布出去、把模板登记进库——验收不过就必须撤下来，
       否则「专家团 0 位」的半成品会以已拆成品的身份留在库里。 */
    const g = fakeState();
    const calls: string[] = [];
    const result = await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
      handlers: {}, state: g.port,
      collectFacts: async () => ({ ...GOOD, assetHasBlobKey: false }),
      rollback: {
        unpublishSkill: async ({ slug, graphId }) => { calls.push(`unpublish:${slug}:${graphId}`); },
        unregisterAsset: async ({ slug }) => { calls.push(`unregister:${slug}`); },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.failedMaster).toBe("auditor");
    expect(calls).toContain("unpublish:test-book:g");
    expect(calls).toContain("unregister:test-book");
    // 回滚不能掩盖原失败：失败照常落账，书不转 ready
    expect(g.failed?.reason).toContain("验收");
    expect(g.completed).toBeNull();
  });

  it("回滚自己挂了只告警，验收失败的原因不变", async () => {
    const g = fakeState();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await runDeconstruction({
        slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
        handlers: {}, state: g.port,
        collectFacts: async () => ({ ...GOOD, assetHasBlobKey: false }),
        rollback: {
          unpublishSkill: async () => { throw new Error("磁盘满了删不掉"); },
          unregisterAsset: async () => undefined,
        },
      });

      expect(result.ok).toBe(false);
      expect(result.failedMaster).toBe("auditor");
      expect(g.failed?.reason).toContain("验收");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("发布回滚失败"));
    } finally {
      warn.mockRestore();
    }
  });

  it("验收通过时不回滚——发出去的产物照常保留", async () => {
    const g = fakeState();
    const calls: string[] = [];
    const result = await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
      handlers: {}, state: g.port,
      collectFacts: async () => GOOD,
      rollback: {
        unpublishSkill: async () => { calls.push("unpublish"); },
        unregisterAsset: async () => { calls.push("unregister"); },
      },
    });

    expect(result.ok).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("暂停", () => {
  it.each(["ready", "incomplete"])("验收器内暂停后保留暂停状态，不继续总验收或写终态（事实=%s）", async factsAfterPause => {
    const g = fakeState();
    let paused = false;
    let readsBeforePause = 0;
    const collectFacts = vi.fn(async () => paused && factsAfterPause === "incomplete" ? { ...GOOD, assetRegistered: false } : GOOD);
    const result = await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k", state: g.port,
      handlers: { auditor: async () => { readsBeforePause = collectFacts.mock.calls.length; paused = true; } },
      collectFacts, shouldStop: async () => paused,
    });
    expect(result).toMatchObject({ ok: false, stopped: true, stage: "auditing", reason: "已暂停" });
    expect(collectFacts).toHaveBeenCalledTimes(readsBeforePause);
    expect(paused).toBe(true);
    expect(g.failed).toBeNull();
    expect(g.completed).toBeNull();
  });

  it("被叫停时干净停下，不判失败——暂停不是失败", async () => {
    const g = fakeState();
    const events: DeconstructionEvent[] = [];
    let stop = false;
    const result = await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
      handlers: {
        // 纪事师干到一半被叫停，提前返回：产出不完整是必然的
        chronicler: async () => { stop = true; },
      },
      state: g.port,
      // 章纲只落了一半——门禁必然不过，但那不该被判成失败
      collectFacts: async () => ({ ...GOOD, chapterNodesWithSummary: 90 }),
      shouldStop: async () => stop,
      onEvent: (e) => events.push(e),
    });

    expect(result.stopped).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.stage).toBe("chaptering");
    // 关键：没有写失败，书还停在那一关等着续跑
    expect(g.failed).toBeNull();
    expect(g.completed).toBeNull();
    expect(events.at(-1)).toMatchObject({ kind: "run.paused", stage: "chaptering" });
    expect(events.some(event => event.kind === "run.failed")).toBe(false);
  });

  it("每位师傅之前查一次，叫停后不会再开新的一关", async () => {
    const reached: DeconstructionMasterId[] = [];
    const g = fakeState();
    let stop = false;
    await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
      handlers: Object.fromEntries(
        DECONSTRUCTION_MASTERS.map((m) => [m.id, async () => {
          reached.push(m.id);
          if (m.id === "ontologist") stop = true;
        }]),
      ) as Record<DeconstructionMasterId, MasterHandler>,
      state: g.port,
      collectFacts: async () => GOOD,
      shouldStop: async () => stop,
    });

    // 本体师跑完就叫停：纪事师及以后一个都不该开工
    expect(reached).toEqual(["archivist", "cartographer", "opener", "ontologist"]);
  });

  it("没设 shouldStop 时行为不变", async () => {
    const g = fakeState();
    const result = await runDeconstruction({
      slug: "test-book", title: "测试书", graphId: "g", sourceBlobKey: "k",
      handlers: {}, state: g.port, collectFacts: async () => GOOD,
    });
    expect(result.ok).toBe(true);
    expect(result.stopped).toBeUndefined();
  });
});

it("profiling 续跑复核已完成关卡，仅执行设定师和验收", async () => {
  const handlers = Object.fromEntries(DECONSTRUCTION_MASTERS.map(m=>[m.id,vi.fn(async()=>{})]));
  const result = await run({facts:GOOD,handlers,resumeFromStage:"profiling"}).promise;
  expect(result.ok).toBe(true);
  for (const m of DECONSTRUCTION_MASTERS.filter(m=>!['loremaster','auditor'].includes(m.id))) expect(handlers[m.id]).not.toHaveBeenCalled();
  expect(handlers.loremaster).toHaveBeenCalledTimes(1);
});
it("续跑发现前序产物缺失时只补缺失环节，再接回原阶段", async () => {
  const facts={...GOOD,openingStored:false};
  const handlers = Object.fromEntries(DECONSTRUCTION_MASTERS.map(m=>[m.id,vi.fn(async()=>{})]));
  handlers.opener=vi.fn(async()=>{ facts.openingStored=true; });
  const result=await run({facts,handlers,resumeFromStage:"profiling",maxAttempts:1}).promise;
  expect(handlers.opener).toHaveBeenCalledOnce();
  for (const id of ['archivist','cartographer','ontologist','chronicler','weaver']) expect(handlers[id]).not.toHaveBeenCalled();
  expect(handlers.loremaster).toHaveBeenCalledOnce();
  expect(result.ok).toBe(true);
});
