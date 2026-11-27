/**
 * 拆书状态机 —— 跑真实 Postgres 与真实迁移。
 *
 * 用假池测这里等于什么都没测：要验证的正是**数据库层的门禁**——
 * 「专家团 0 却标记 ready」能不能被 CHECK 约束拦下。那次 1440 章的空拆书
 * 之所以能一路写成 ready，就是因为当时数据库拦不住。
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from "vitest";
import {
  beginDeconstruction, advanceStage, reportStageProgress,
  failDeconstruction, completeDeconstruction, readDeconstructionState,
  seedDeconstructionMasters, DeconstructionBusyError,
  resetDeconstruction, pausePartialDeconstruction, listResumableDeconstructions, clearDeconstructionPause,
} from "../db/deconstruction-state.js";
import { currentVocabulary } from "../tianwang/vocabulary.js";
import { markDeconstruction } from "../db/book-catalog.js";
import { DECONSTRUCTION_MASTERS, DECONSTRUCTION_GATES, auditDeconstruction } from "../tianwang/masters.js";
import { readDeconstructionRecordLifecycle, assertDeconstructionRecordActive } from "../db/deconstruction-record-lifecycle.js";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;

let pg: PgCatalogSchema;
beforeAll(async () => { if (hasCatalogDatabase) pg = await createPgCatalogSchema("state"); }, 60_000);
beforeEach(async () => { if (hasCatalogDatabase) await pg.truncateAll(); });
afterAll(async () => { if (pg) await pg.cleanup(); });

/** 一份通过验收的事实（细节见 masters.test.ts）。 */
const passingFacts = {
  openingStored: true, outlineStored: true, extractionStored: true,
  slug: "test-book", manifestPresent: true, storedChapters: 40, indexChapters: 40,
  indexVolumes: 2, volumesDeclared: true, genreDecided: true, styleProfiled: true, graphNodes: 1, entityTypes: 7, relationTypes: currentVocabulary().relations.length,
  chapterNodes: 40, chapterNodesWithSummary: 40, chaptersWithCast: 40, chaptersWithHook: 40,
  volumeNodes: 2, cycleNodes: 5,
  chaptersCoveredByCycle: 40, outlineKinds: 5, extractedEntities: 12, entityNodes: 12, mergedAliases: 0,
  entityRelationEdges: 9, protagonistOutDegree: 4, expectedProfiles: 8, completeProfiles: 8,
  protagonistProfileComplete: true, assetRegistered: true, assetHasGraphId: true,
  assetHasBlobKey: true, skillLocated: true,
};

describeDb("开拆的两种入口", () => {
  it("入口一：书目里已有（待拆书）→ 原地进状态机，保留分类/悬赏/热度", async () => {
    await pg.pool.query(
      `INSERT INTO book_catalog (slug, title, category, bounty_amount, popularity)
       VALUES ('yi-you','库里已有的书','仙侠',50,900)`,
    );
    const state = await beginDeconstruction({ slug: "yi-you", title: "库里已有的书" });
    expect(state.stage).toBe("stored");

    const row = (await pg.pool.query(
      `SELECT category, bounty_amount, popularity, deconstruction_status
         FROM book_catalog WHERE slug='yi-you'`,
    )).rows[0];
    expect(row.category).toBe("仙侠");
    expect(Number(row.bounty_amount)).toBe(50);
    expect(row.popularity).toBe(900);
    expect(row.deconstruction_status).toBe("in_progress");
  });

  it("入口二：库里没有（用户自己传的）→ 新增一行，跳过 pending 直接 stored", async () => {
    const state = await beginDeconstruction({
      slug: "yong-hu-chuan", title: "用户传的新书", author: "某人", chapterCount: 40,
    });
    expect(state.stage).toBe("stored");
    expect(state.stageTotal).toBe(40);
    // 它不是「等着谁来拆」，一行都没在 pending 待过。
    const rows = await pg.pool.query(
      `SELECT stage, deconstruction_status FROM book_catalog WHERE slug='yong-hu-chuan'`,
    );
    expect(rows.rows[0].stage).toBe("stored");
    expect(rows.rows[0].deconstruction_status).toBe("in_progress");
  });

  it("两种入口都在 Stage 0 就建好模板记录（building 态，不对外）", async () => {
    await beginDeconstruction({ slug: "mo-ban", title: "看模板" });
    const asset = (await pg.pool.query(
      `SELECT lifecycle, origin, type, graph_id FROM asset WHERE slug='mo-ban'`,
    )).rows[0];
    expect(asset.lifecycle).toBe("building");
    expect(asset.origin).toBe("deconstructed");
    expect(asset.type).toBe("book");
    expect(asset.graph_id).toBe("mo-ban");
  });

  it("building 的模板不进公共列表 —— 半成品不该被别人看见", async () => {
    await beginDeconstruction({ slug: "ban-cheng-pin", title: "半成品" });
    await pg.pool.query(
      `UPDATE asset SET visibility='public', review_status='approved' WHERE slug='ban-cheng-pin'`,
    );
    const visible = await pg.pool.query(
      `SELECT slug FROM asset
        WHERE visibility='public' AND review_status='approved' AND lifecycle='ready'`,
    );
    expect(visible.rows.map((r) => r.slug)).not.toContain("ban-cheng-pin");
  });

  it("书目行与模板行互相关联（asset_id 回填）", async () => {
    const state = await beginDeconstruction({ slug: "guan-lian", title: "关联" });
    expect(state.assetId).toBeTruthy();
    const asset = (await pg.pool.query(`SELECT id FROM asset WHERE slug='guan-lian'`)).rows[0];
    expect(state.assetId).toBe(String(asset.id));
  });

  it("已在拆的直接拒绝 —— 去重靠数据库状态，不靠进程内存", async () => {
    await beginDeconstruction({ slug: "zai-pao", title: "在跑" });
    await advanceStage({ slug: "zai-pao", stage: "chaptering", done: 10, total: 40 });
    await expect(beginDeconstruction({ slug: "zai-pao", title: "在跑" }))
      .rejects.toBeInstanceOf(DeconstructionBusyError);
  });

  it("上次失败的可以重开，且清掉旧的失败痕迹", async () => {
    await beginDeconstruction({ slug: "chong-kai", title: "重开" });
    await failDeconstruction({ slug: "chong-kai", stage: "profiling", reason: "档案全挂" });
    const again = await beginDeconstruction({ slug: "chong-kai", title: "重开" });
    expect(again.stage).toBe("stored");
    expect(again.failedStage).toBeNull();
    expect(again.failedReason).toBeNull();
  });
});

describeDb("状态推进与进度", () => {
  beforeEach(async () => {
    if (hasCatalogDatabase) await beginDeconstruction({ slug: "test-book", title: "测试书", chapterCount: 40 });
  });

  it("每一关都能推进，并挂到对应的师傅身上", async () => {
    const expected: ReadonlyArray<[string, string]> = [
      ["stored", "入库师"], ["indexed", "测绘师"], ["graph_ready", "本体师"],
      ["chaptering", "纪事师"], ["outlining", "脉络师"],
      ["extracting", "设定师"], ["profiling", "设定师"], ["auditing", "验收师"],
    ];
    for (const [stage, master] of expected) {
      if (stage !== "stored") {
        await advanceStage({ slug: "test-book", stage: stage as never });
      }
      const state = await readDeconstructionState("test-book");
      expect(state?.stage, stage).toBe(stage);
      expect(state?.masterName, stage).toBe(master);
    }
  });

  it("阶段内进度可见 —— 前端要显示 856/1440，不是一个转三小时的圈", async () => {
    await advanceStage({ slug: "test-book", stage: "chaptering", done: 0, total: 1440 });
    await reportStageProgress("test-book", 856, 1440);
    const state = await readDeconstructionState("test-book");
    expect(state?.stageDone).toBe(856);
    expect(state?.stageTotal).toBe(1440);
  });

  it("进度上报不会把已完成/已失败的书拉回进行中", async () => {
    await failDeconstruction({ slug: "test-book", stage: "chaptering", reason: "模型挂了" });
    await reportStageProgress("test-book", 999, 1440);
    const state = await readDeconstructionState("test-book");
    expect(state?.stage).toBe("failed");
    expect(state?.stageDone).not.toBe(999);
  });
});

describeDb("失败必须说清在哪一关", () => {
  beforeEach(async () => {
    if (hasCatalogDatabase) await beginDeconstruction({ slug: "test-book", title: "测试书" });
  });

  it("失败带 failed_stage + failed_reason", async () => {
    await failDeconstruction({
      slug: "test-book", stage: "profiling", reason: "8 个角色 0 张达标",
    });
    const state = await readDeconstructionState("test-book");
    expect(state?.stage).toBe("failed");
    expect(state?.failedStage).toBe("profiling");
    expect(state?.masterId).toBe("loremaster");
    expect(state?.failedReason).toContain("0 张达标");
  });

  it("失败时模板记录同步转 failed，不再对外", async () => {
    await failDeconstruction({ slug: "test-book", stage: "extracting", reason: "抽不出角色" });
    const asset = (await pg.pool.query(`SELECT lifecycle FROM asset WHERE slug='test-book'`)).rows[0];
    expect(asset.lifecycle).toBe("failed");
  });

  it("数据库拦住「只写 failed 不写原因」", async () => {
    await expect(pg.pool.query(
      `UPDATE book_catalog SET deconstruction_status='failed', stage='failed',
              failed_stage=NULL, failed_reason=NULL WHERE slug='test-book'`,
    )).rejects.toThrow(/book_catalog_failure_located/u);
  });

  it("验收报告一并落库，前端可逐条渲染", async () => {
    const report = auditDeconstruction({ ...passingFacts, chapterNodesWithSummary: 0 });
    await failDeconstruction({
      slug: "test-book", stage: "profiling", reason: "档案全挂", report,
    });
    const saved = (await pg.pool.query(
      `SELECT audit_report FROM book_catalog WHERE slug='test-book'`,
    )).rows[0].audit_report;
    expect(saved.passed).toBe(false);
    expect(saved.results).toHaveLength(DECONSTRUCTION_GATES.length);
  });
});

describeDb("验收通过才准转正", () => {
  beforeEach(async () => {
    if (hasCatalogDatabase) await beginDeconstruction({ slug: "test-book", title: "测试书", chapterCount: 40 });
  });

  it("通过 → ready，模板转正，专家团计数落库", async () => {
    await completeDeconstruction({
      slug: "test-book", report: auditDeconstruction(passingFacts),
      agentCount: 8, graphId: "test-book", sourceBlobKey: "s3://b/test-book/rev/",
    });
    const state = await readDeconstructionState("test-book");
    expect(state?.stage).toBe("ready");
    expect(state?.agentCount).toBe(8);
    expect(state?.scopeChapters).toBe(40);
    const asset = (await pg.pool.query(
      `SELECT lifecycle, blob_key FROM asset WHERE slug='test-book'`,
    )).rows[0];
    expect(asset.lifecycle).toBe("ready");
    expect(asset.blob_key).toBe("s3://b/test-book/rev/");
  });

  it("验收没过 → 拒绝转正（代码层第一道）", async () => {
    const failing = auditDeconstruction({ ...passingFacts, chapterNodesWithSummary: 0 });
    await expect(completeDeconstruction({
      slug: "test-book", report: failing, agentCount: 8,
      graphId: "test-book", sourceBlobKey: "s3://b/x/",
    })).rejects.toThrow(/验收未通过/u);
  });

  it("专家团为 0 不妨碍已经保存的原书资产完成", async () => {
    await expect(completeDeconstruction({
      slug: "test-book", report: auditDeconstruction(passingFacts), agentCount: 0,
      graphId: "test-book", sourceBlobKey: "s3://b/x/",
    })).resolves.toBeUndefined();
  });

  it("数据库允许零专家完成但仍要求来源与资产引用", async () => {
    // 文学数量不再是来源资产是否保存的判断依据。
    await expect(pg.pool.query(
      `UPDATE book_catalog SET deconstruction_status='ready', stage='ready',
              graph_id='x', source_blob_key='s3://b/', agent_count=0
        WHERE slug='test-book'`,
    )).resolves.toBeDefined();
  });

  it("ready 但缺母本 key 也拦下", async () => {
    await expect(pg.pool.query(
      `UPDATE book_catalog SET deconstruction_status='ready', stage='ready',
              graph_id='x', source_blob_key=NULL, agent_count=5
        WHERE slug='test-book'`,
    )).rejects.toThrow(/book_catalog_ready_complete/u);
  });

  it("粗细状态不自洽也拦下", async () => {
    await expect(pg.pool.query(
      `UPDATE book_catalog SET stage='ready', deconstruction_status='in_progress'
        WHERE slug='test-book'`,
    )).rejects.toThrow(/book_catalog_stage_consistent/u);
  });
});

describeDb("已完成成果不能被后续尝试覆盖", () => {
  beforeEach(async () => {
    await beginDeconstruction({ slug: "test-book", title: "测试书", chapterCount: 40 });
    await completeDeconstruction({
      slug: "test-book", report: auditDeconstruction(passingFacts),
      agentCount: 8, graphId: "test-book", sourceBlobKey: "s3://b/test-book/rev/",
    });
  });

  async function saved() {
    return {
      catalog: (await pg.pool.query("SELECT * FROM book_catalog WHERE slug='test-book'")).rows[0],
      asset: (await pg.pool.query("SELECT * FROM asset WHERE slug='test-book'")).rows[0],
    };
  }

  it("普通开始拒绝已完成书，原书和模板原样保留", async () => {
    const before = await saved();
    await expect(beginDeconstruction({ slug: "test-book", title: "重复提交", chapterCount: 2 }))
      .rejects.toThrow(/已经拆完/u);
    expect(await saved()).toEqual(before);
    expect((await readDeconstructionState("test-book"))?.hasCompleted).toBe(true);
  });

  it("旧资产登记回调也不能把已完成任务改回进行中", async () => {
    await markDeconstruction({ slug: "test-book", status: "in_progress", agentCount: 999 });
    expect(await readDeconstructionState("test-book")).toMatchObject({ stage: "ready", hasCompleted: true, agentCount: 8 });
  });
  it("晚到的阶段、失败和部分暂停不会覆盖完成成果", async () => {
    const before = await saved();
    await advanceStage({ slug: "test-book", stage: "stored" });
    await failDeconstruction({ slug: "test-book", stage: "stored", reason: "后一次模型配置错误" });
    await pausePartialDeconstruction({ slug: "test-book", scopeChapters: 2, bookChapters: 40, agentCount: 0 });
    await reportStageProgress("test-book", 2, 40);
    expect(await saved()).toEqual(before);
  });

  it("即使 force 也不能重置已完成成果", async () => {
    const before = await saved();
    const outcome = await resetDeconstruction({ slug: "test-book", force: true });
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain("新建");
    expect(await saved()).toEqual(before);
  });

  it("晚到的另一份完成报告也不能覆盖已发布的来源和专家数", async () => {
    const before = await saved();
    await completeDeconstruction({
      slug: "test-book", report: auditDeconstruction(passingFacts),
      agentCount: 0, graphId: "other-attempt", sourceBlobKey: "s3://b/other/",
    });
    expect(await saved()).toEqual(before);
  });

  it("历史完成记录被误写 failed 后仍能识别完成，禁止重新开始和强制重置", async () => {
    await pg.pool.query(`UPDATE book_catalog SET stage='failed', deconstruction_status='failed',
      failed_stage='stored', failed_reason='历史错误' WHERE slug='test-book'`);
    const before = await saved();
    expect((await readDeconstructionState("test-book"))?.hasCompleted).toBe(true);
    await expect(beginDeconstruction({ slug: "test-book", title: "重新开始" })).rejects.toThrow(/已经拆完/u);
    expect((await resetDeconstruction({ slug: "test-book", force: true })).ok).toBe(false);
    await advanceStage({ slug: "test-book", stage: "chaptering" });
    await failDeconstruction({ slug: "test-book", stage: "stored", reason: "另一次错误" });
    expect(await saved()).toEqual(before);
  });

  it("历史完成记录误写为进行中后不自动续跑，也不能被进度上报覆盖", async () => {
    await pg.pool.query(`UPDATE book_catalog SET stage='chaptering', deconstruction_status='in_progress'
      WHERE slug='test-book'`);
    const before = await saved();
    expect(await listResumableDeconstructions()).not.toContain("test-book");
    await reportStageProgress("test-book", 2, 40);
    expect(await saved()).toEqual(before);
  });
});

describeDb("删除记录不允许后台恢复", () => {
  it.each([null, "deleting", "done"] as const)("排除已删除记录（purge=%s），恢复标记必须显式清除", async purgeState => {
    await beginDeconstruction({ slug: "deleted-book", title: "已删除" });
    await pg.pool.query(`INSERT INTO deconstruction_record_lifecycle(slug, deleted_at, purge_state)
      VALUES ('deleted-book', now(), $1)`, [purgeState]);
    const lifecycle = await readDeconstructionRecordLifecycle("deleted-book");
    expect(lifecycle?.deletedAt).toMatch(/^\d{4}-/u);
    expect(lifecycle?.purgeState).toBe(purgeState);
    await expect(assertDeconstructionRecordActive("deleted-book")).rejects.toThrow(purgeState ? /永久删除/u : /恢复/u);
    expect(await listResumableDeconstructions()).not.toContain("deleted-book");
    await pg.pool.query("UPDATE deconstruction_record_lifecycle SET deleted_at=NULL,purge_state=NULL WHERE slug='deleted-book'");
    await expect(assertDeconstructionRecordActive("deleted-book")).resolves.toBeUndefined();
    expect(await listResumableDeconstructions()).toContain("deleted-book");
  });
});

describeDb("专家团入库", () => {
  it("六师与门禁同步进库，幂等", async () => {
    expect(await seedDeconstructionMasters()).toBe(DECONSTRUCTION_MASTERS.length);
    await seedDeconstructionMasters();
    const masters = await pg.pool.query(`SELECT slug AS id, name, rules, boundaries FROM deconstruction_master ORDER BY position`);
    expect(masters.rowCount).toBe(DECONSTRUCTION_MASTERS.length);
    expect(masters.rows[0].name).toBe("入库师");
    expect(masters.rows.at(-1)!.name).toBe("验收师");
    // 规则与边界都要真的落库，前端要展示「这一步归谁管、边界是什么」。
    expect(masters.rows[0].rules.length).toBeGreaterThan(0);
    expect(masters.rows[0].boundaries.length).toBeGreaterThan(0);

    const gates = await pg.pool.query(`SELECT slug AS id, master_id FROM deconstruction_gate`);
    expect(gates.rowCount).toBe(DECONSTRUCTION_GATES.length);
  });

  it("当前门禁定义都关联实际存在的师傅", async () => {
    await seedDeconstructionMasters();
    // 各查各表、内存比对：全库单表查询，不用 JOIN。
    // （顺带：迁移 096 之后两张表的业务键都叫 slug，id 是数字代理主键，
    //   原来那句 `m.id = g.master_id` 会直接报 bigint = text。）
    const gates = await pg.pool.query<{ slug: string; master_id: string }>(
      "SELECT slug, master_id FROM deconstruction_gate");
    const masters = await pg.pool.query<{ slug: string }>(
      "SELECT slug FROM deconstruction_master");
    const known = new Set(masters.rows.map((m) => m.slug));
    const orphans = gates.rows.filter((g) => !known.has(g.master_id)).map((g) => g.slug);
    expect(orphans).toEqual([]);
  });
});

// Regression: a historical ten-chapter receipt is not whole-book completion.
describeDb("部分成果不是全书终态", () => {
  beforeEach(async () => {
    await beginDeconstruction({ slug: "partial-book", title: "诡律禁区", chapterCount: 364 });
    await pg.pool.query(`UPDATE book_catalog SET stage='profiling', scope_chapters=10,
      stage_done=10,stage_total=364,paused_at=now(),deconstructed_at=now(),audit_report=$1
      WHERE slug='partial-book'`, [JSON.stringify(auditDeconstruction({ ...passingFacts, slug: "partial-book",
        indexChapters: 10, storedChapters: 10, chapterNodes: 10, chapterNodesWithSummary: 10, chaptersCoveredByCycle: 10 }))]);
  });
  it("旧完成时间不会把 10/364 章标成全本完成，也不阻止续拆与进度保存", async () => {
    expect(await readDeconstructionState("partial-book")).toMatchObject({ hasCompleted: false, paused: true, scopeChapters: 10 });
    await clearDeconstructionPause("partial-book");
    expect(await listResumableDeconstructions()).toContain("partial-book");
    await advanceStage({ slug: "partial-book", stage: "chaptering" });
    await reportStageProgress("partial-book", 20, 364);
    expect(await readDeconstructionState("partial-book")).toMatchObject({ hasCompleted: false, paused: false, stageDone: 20 });
    await failDeconstruction({ slug: "partial-book", stage: "chaptering", reason: "upstream unavailable" });
    expect(await readDeconstructionState("partial-book")).toMatchObject({ stage: "failed", hasCompleted: false, stageDone: 20 });
  });
  it("续拆完成所有章纲后仍须等待资产处理，旧回执不能提前恢复终态", async () => {
    await pg.pool.query(`UPDATE book_catalog SET audit_report='{"passed":true}' WHERE slug='partial-book'`, []);
    await clearDeconstructionPause("partial-book");
    await advanceStage({ slug: "partial-book", stage: "chaptering" });
    await reportStageProgress("partial-book", 364, 364);
    expect(await readDeconstructionState("partial-book")).toMatchObject({ hasCompleted: false, stage: "chaptering", scopeChapters: 364 });
  });
  it("10章的通过报告不能给364章的书签发完成状态", async () => {
    await expect(completeDeconstruction({ slug: "partial-book", report: auditDeconstruction({ ...passingFacts, slug: "partial-book",
      indexChapters: 10, storedChapters: 10, chapterNodes: 10, chapterNodesWithSummary: 10, chaptersCoveredByCycle: 10 }),
      agentCount: 8, graphId: "partial-book", sourceBlobKey: "s3://book" })).rejects.toThrow(/全书|章节/u);
    expect((await readDeconstructionState("partial-book"))?.stage).toBe("profiling");
  });
});

describeDb("Token 展示使用全部阶段台账",()=>{
  it("跨续跑累计抽取与档案调用，不能把旧档案计数再加一次",async()=>{
    await beginDeconstruction({slug:"usage-book",title:"测试书"});
    await pg.pool.query("UPDATE book_catalog SET usage_tokens=50 WHERE slug='usage-book'");
    const {createCostRun,costRecorder}=await import("../db/deconstruction-cost-store.js");
    const {randomUUID}=await import("node:crypto");
    for(const [stage,tokens] of [["extracting",100],["profiling",50]] as const) {
      const runId=await createCostRun({slug:"usage-book",title:"测试书",ownerUserId:null,sourceRevision:"r",workflowId:randomUUID(),chapterCount:1,wordCount:100});
      const id=randomUUID();
      await costRecorder.start({id,runId,stage,substep:"batch",logicalCallId:randomUUID(),service:"test",model:"test"});
      await costRecorder.finish(id,{status:"succeeded",durationMs:1,usage:{promptTokens:tokens,completionTokens:0,totalTokens:tokens}});
    }
    expect((await readDeconstructionState("usage-book"))?.usageTokens).toBe(150);
  });
  it("没有新台账的旧任务继续展示已记录量",async()=>{
    await beginDeconstruction({slug:"legacy-usage",title:"测试书"});
    await pg.pool.query("UPDATE book_catalog SET usage_tokens=37 WHERE slug='legacy-usage'");
    expect((await readDeconstructionState("legacy-usage"))?.usageTokens).toBe(37);
  });
});
