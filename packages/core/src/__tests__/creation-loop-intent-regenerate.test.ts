/**
 * 重新生成意图卡（及建书前半段任一步）：
 *   - 按作者意见改写**上一版**，不是原样重写建书时冻结的那张；
 *   - 后面已生成的步骤全部作废，按流程从这一步重新往下走；
 *   - 后面每一步的创作灵感取已确认的最新意图卡；
 *   - 待确认的产出也能直接带意见重新生成。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CreationLoopStartInput } from "../creation-loop/model.js";
import { CreationLoopService, createCreationLoopExecutors, type CreationLoopStepHandler } from "../creation-loop/service.js";
import { createIntentHandler, setIntentReviser } from "../creation-loop/intent-adapter.js";
import { ArtifactStore } from "../workflow/artifact-store.js";
import { WorkflowHarness } from "../workflow/harness.js";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./helpers/pg-store.js";
import { __setS3ForTest } from "../db/source-store.js";
import { fakeS3 } from "./helpers/fake-s3.js";

const START: CreationLoopStartInput = {
  loopId: "loop-intent", bookId: "book-intent", platform: "tomato", language: "zh",
  inspiration: "旧卡：魅魔体 + 轮回重开", genreId: "xianxia", style: "克制",
  templateIds: [], targetChapters: 1, chapterWordCount: 2_000, approvalPolicy: "review",
  intentCard: { title: "骗进仙门当魅魔", instruction: "旧卡：魅魔体 + 轮回重开" },
};

const stores: PgTestStore[] = [];
const roots: string[] = [];

beforeEach(() => { __setS3ForTest(fakeS3() as never); });

afterEach(async () => {
  __setS3ForTest(null);
  setIntentReviser(null);
  await Promise.all(stores.splice(0).map((s) => s.cleanup()));
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe.skipIf(!hasTestDatabase)("重新生成意图卡", () => {
  it("按意见改写上一版，作废后面的步骤并按新卡重跑", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-intent-regen-"));
    roots.push(root);
    const pg = await createPgTestStore("intent-regen");
    stores.push(pg);

    const revisions: Array<{ previous: string; feedback: string }> = [];
    setIntentReviser(async ({ previous, feedback }) => {
      revisions.push({ previous: previous.instruction, feedback });
      return { title: previous.title, instruction: `${feedback}（第${revisions.length}版）` };
    });
    const inspirations: Array<[string, unknown]> = [];
    const other: CreationLoopStepHandler = async ({ context, input }) => {
      inspirations.push([context.stepId, input.inspiration]);
      return { artifacts: [], output: { by: context.stepId } };
    };
    const harness = new WorkflowHarness({
      eventStore: pg.store,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: createCreationLoopExecutors(pg.store, {
        intent: createIntentHandler(), worldview: other, title_synopsis: other, outline: other,
        character: other, chapter_plan: other, chapter_write: other,
      }),
    });
    const service = new CreationLoopService(harness);
    await service.start(START);
    for (const stepId of ["intent", "worldview", "title_synopsis"]) {
      await service.runNext("loop-intent");
      await service.review("loop-intent", stepId, { decision: "confirm" });
    }
    await service.runNext("loop-intent"); // 大纲待确认

    // 已走到大纲，作者要求重写意图卡。
    await service.rejectStep("loop-intent", "intent", "金手指改成天魔惑心术");
    let snapshot = await service.status("loop-intent");
    const statusOf = (id: string) => snapshot.steps.find((s) => s.id === id)?.status;
    expect(statusOf("intent")).toBe("rejected");
    expect(["worldview", "title_synopsis", "outline"].map(statusOf)).toEqual(["stale", "stale", "stale"]);

    await service.resume("loop-intent");
    await service.runNext("loop-intent");
    snapshot = await service.status("loop-intent");
    const intentOutput = snapshot.steps.find((s) => s.id === "intent")?.output as { intent: { instruction: string; title: string } };
    expect(intentOutput.intent.instruction).toBe("金手指改成天魔惑心术（第1版）");
    expect(intentOutput.intent.title).toBe("骗进仙门当魅魔");
    expect(revisions[0]!.previous).toBe("旧卡：魅魔体 + 轮回重开");

    // 待确认状态下再改一次：基于上一版，不回到初版，也不报「不能重新生成」。
    await service.rejectStep("loop-intent", "intent", "主角身份改成魔盟暗子");
    await service.resume("loop-intent");
    await service.runNext("loop-intent");
    expect(revisions[1]!.previous).toBe("金手指改成天魔惑心术（第1版）");

    // 确认新卡后，从世界观开始按新卡重新往下走。
    await service.review("loop-intent", "intent", { decision: "confirm" });
    inspirations.length = 0;
    await service.runNext("loop-intent");
    expect(inspirations).toEqual([["worldview", "主角身份改成魔盟暗子（第2版）"]]);
  });

  it("没装配改写能力时如实报错，不悄悄给回旧卡", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-intent-regen-"));
    roots.push(root);
    const pg = await createPgTestStore("intent-regen");
    stores.push(pg);
    const noop: CreationLoopStepHandler = async ({ context }) => ({ artifacts: [], output: { by: context.stepId } });
    const service = new CreationLoopService(new WorkflowHarness({
      eventStore: pg.store,
      artifactStore: new ArtifactStore(join(root, "artifacts")),
      executors: createCreationLoopExecutors(pg.store, {
        intent: createIntentHandler(), worldview: noop, title_synopsis: noop, outline: noop,
        character: noop, chapter_plan: noop, chapter_write: noop,
      }),
    }));
    await service.start(START);
    await service.runNext("loop-intent");
    await service.rejectStep("loop-intent", "intent", "改一下");
    await service.resume("loop-intent");
    await expect(service.runNext("loop-intent")).rejects.toThrow(/意图卡改写未装配/u);
  });
});
