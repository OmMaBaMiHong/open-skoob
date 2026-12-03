import { runAsUser } from "./auth-context.js";
import { ApiError } from "./errors.js";
import { getBookPersistence, PgWorkflowEventStore } from "@skoob/core";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createCreationLoopRuntime, advanceInBackground, type CreationCyclePort } from "./creation-loop-routes.js";
import { __setS3ForTest, readBook, requirePool } from "@skoob/core/db";
import { saveBook } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import type {
  CreationFoundationPort,
} from "@skoob/core";

const START_BODY = {
  inspiration: "少城主隐忍复仇",
  genreId: "玄幻",
  platform: "qidian",
  language: "zh",
  targetChapters: 2,
  chapterWordCount: 1000,
  approvalPolicy: "review",
  intentCard: { title: "少城主", instruction: "被灭门的少城主在边城隐忍复仇" },
};

function fakeFoundation(worldviewDelayMs = 0): CreationFoundationPort {
  return {
    async generateWorldview() {
      // 模拟长 LLM:用于验证后台推进期间会广播 running 快照。
      if (worldviewDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, worldviewDelayMs));
      }
      return { output: { storyFrame: "边城玄幻世界", bookRules: "灵气决定境界" }, usage: { tokens: 10, costUsd: 0 } };
    },
    async generateTitleSynopsis() {
      return { output: { title: "少城主", synopsis: "被灭门的少城主在边城隐忍复仇" }, usage: { tokens: 10, costUsd: 0 } };
    },
    async generateOutline() {
      /* roles 随大纲一次产出 —— 「角色设计」独立步已移除（智能体与角色合二为一），
         物化章节时直接从大纲产物读 roles（core 的 chapter-adapter）。
         这个夹具原来把 roles 放在 generateCharacters 里，那条路已经没人走了。 */
      return {
        output: {
          volumeMap: "第一卷:立足边城",
          pendingHooks: "副城主令牌",
          roles: [{ tier: "major", name: "主角", content: "少城主,隐忍果决" }],
        },
        usage: { tokens: 10, costUsd: 0 },
      };
    },
    async generateCharacters() {
      // 端口上仍有这个方法，但六步编排不再调它。留一个空实现满足接口。
      return { output: { roles: [] }, usage: { tokens: 0, costUsd: 0 } };
    },
  };
}

/** 章节两步的桩：一卷两章的章纲 + 固定正文，不调模型。 */
const fakeCycleAgent: CreationCyclePort = {
  async generateCyclePlan({ activeChapterNum }) {
    const chapters = [1, 2].map((n) => ({ id: `C${n}`, chapter_num: n, title: `第${n}章`, summary: `第${n}章梗概` }));
    return {
      output: {
        cycle: { id: "B1-S1", index: 1, title: "边城", chapter_range: "1-2" },
        chapters,
        active_chapter: { chapter_num: activeChapterNum, title: `第${activeChapterNum}章`, scenes: [] },
      } as never,
      usage: { tokens: 1, costUsd: 0 },
    };
  },
  async writeChapter() {
    return { content: "少城主在边城落脚。", usage: { tokens: 1, costUsd: 0 } };
  },
};

let root: string;

// Runtime-owned workflow tables use the same migration as server startup.
beforeAll(async () => { await new PgWorkflowEventStore({ pool: requirePool() }).migrate(); });

beforeEach(async () => {
  __setS3ForTest(fakeS3() as never);
  root = await mkdtemp(join(tmpdir(), "creation-loop-routes-"));
});

afterEach(async () => {
  __setS3ForTest(null);
  // 确认后的后台 advance(advanceInBackground)是异步的,可能仍在写入
  // artifacts;立即 rm(root) 会撞上目录非空(ENOTEMPTY)。等一拍再清理。
  await new Promise((resolve) => setTimeout(resolve, 50));
  await rm(root, { recursive: true, force: true });
});

function makeApp(overrides?: {
  worldviewDelayMs?: number;
  resolveExecutionModel?: () => Promise<{ service: string; model: string } | null>;
  recoverWorkflow?: (bookId: string, loopId: string) => Promise<never>;
}) {
  const events: Array<{ event: string; payload: unknown }> = [];
  const runtime = createCreationLoopRuntime({
    projectRoot: root,
    resolveExecutionModel: overrides?.resolveExecutionModel,
    foundation: fakeFoundation(overrides?.worldviewDelayMs ?? 0),
    cycleAgent: fakeCycleAgent,
    broadcast: (event, payload) => events.push({ event, payload }),
    ...(overrides?.recoverWorkflow ? { recoverWorkflow: overrides.recoverWorkflow as never } : {}),
  });
  return { app: runtime.app, service: runtime.service, pauseForTransfer: runtime.pauseForTransfer, events };
}

it.each(["failed", "awaiting_review", "paused"] as const)("申请执行权保留 %s 状态和工作流版本", async (status) => {
  const runtime = makeApp();
  vi.spyOn(runtime.service, "status").mockResolvedValue({ status } as never);
  const pause = vi.spyOn(runtime.service, "pause").mockResolvedValue({ status: "paused" } as never);
  await runtime.pauseForTransfer("existing-loop");
  expect(pause).not.toHaveBeenCalled();
});

/** 写一份只带 creationLoop.status 的 book.json——GET 的重建判定只看这个字段。 */
async function writeBookStatus(bookId: string, status: string): Promise<void> {
  // readPersistedLoopStatus 读的是 PG book 表的配置（不再有 book.json 文件）。
  await saveBook({ id: bookId, title: bookId, creationLoop: { loopId: "missing-loop", status } } as never, "owner");
}

/**
 * 启动循环(/creation-loop/start 路由已删除;生产唯一入口是 server.ts 的
 * create_book 确认分支)。测试直接用同一 service.start 自举,校验过的 body
 * 字段透传,与旧路由的 readStartInput 行为一致。
 */
async function startLoop(
  service: ReturnType<typeof makeApp>["service"],
  body: Record<string, unknown>,
) {
  const loopId = `creation-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const snapshot = await service.start({
    bookId: "b1",
    platform: body.platform,
    language: body.language,
    inspiration: body.inspiration as string,
    genreId: body.genreId as string,
    style: (body.style as string) ?? "",
    templateIds: [],
    targetChapters: body.targetChapters as number,
    chapterWordCount: body.chapterWordCount as number,
    approvalPolicy: body.approvalPolicy === "auto" ? "auto" : "review",
    /* 这些用例测的是**循环本身**（推进、确认、驳回、并发），不是仿真编排。
       非 fast 策略要求 outline 步必须有仿真钩子（foundation-adapter 的「仿真必达」），
       没注册就抛 —— 那是另一件事的覆盖，别混进来。 */
    strategy: (body.strategy as string) ?? "fast",
    ...(body.tianyanSimDir ? { tianyanSimDir: body.tianyanSimDir } : {}),
    ...(body.intentCard ? { intentCard: body.intentCard } : {}),
    loopId,
  } as never);
  await saveBook({ id: "b1", title: "b1", creationLoop: { loopId, status: snapshot.status } } as never, "owner");
  return { loopId, snapshot };
}

/** 轮询本地断言(用于等待后台广播落地)。 */
async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

/**
 * 轮询 status 端点,直到 predicate 成立(确认后的后台 advance 是异步的,
 * 不能同步读 /review 的响应来断言下一步状态)。
 */
async function pollUntil(
  app: ReturnType<typeof makeApp>["app"],
  loopId: string,
  predicate: (snapshot: { currentStepId: string | null; status: string; steps: Array<{ id: string; status: string }> }) => boolean,
  timeoutMs = 5000,
): Promise<{ currentStepId: string | null; status: string; steps: Array<{ id: string; status: string }> }> {
  const deadline = Date.now() + timeoutMs;
  let last = { currentStepId: null as string | null, status: "", steps: [] as Array<{ id: string; status: string }> };
  while (Date.now() < deadline) {
    const res = await runAsUser("owner", () => app.request(`/api/v1/books/b1/creation-loop/${loopId}`));
    const data = (await res.json()) as { snapshot: { currentStepId: string | null; status: string; steps: Array<{ id: string; status: string }> } };
    last = data.snapshot;
    if (predicate(data.snapshot)) return data.snapshot;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return last;
}

describe("creation loop routes", () => {
  it("starts a progressive six-step loop (foundation + cycle plan + first chapter)", async () => {
    const { service } = makeApp();
    const { loopId, snapshot } = await startLoop(service, START_BODY);
    expect(loopId).toMatch(/^creation-test-/);
    expect(snapshot.steps.map((s) => s.id)).toEqual([
      "intent",
      "worldview",
      "title_synopsis",
      "outline",
      // 「角色设计」独立步已移除：智能体与角色合二为一，由世界观/大纲的结构化
      // 实体逐步生成增强，正文直接消费画像（见 core 的 CREATION_LOOP_STEP_TYPES）。
      "chapter_plan-1",
      "chapter_write-1",
      "anchor",
    ]);
  });

  it("rejects invalid start input", async () => {
    const { service } = makeApp();
    await expect(startLoop(service, { ...START_BODY, targetChapters: 0 })).rejects.toThrow();
  });

  it("accepts tianyanSimDir for outline/character/chapter_plan injection", async () => {
    const { service } = makeApp();
    const { snapshot } = await startLoop(service, { ...START_BODY, tianyanSimDir: "/tmp/runs/sim-1" });
    // tianyanSimDir 透传进七步 plan 的 sharedInput(core model.ts 负责),
    // 快照投影不含 input 字段;此处验证 start 成功即可
    expect(snapshot.steps[0]?.type).toBe("intent");
  });

  it("advances into awaiting_review under review policy", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);

    /* 路由已删（同 start），直接调 service。注意 service.advance 是**阻塞**的：
       它一路推到「停下来的那个状态」才返回，不像老路由立即返回快照。 */
    await service.advance(loopId);
    const settled = await pollUntil(app, loopId, (s) => s.status === "awaiting_review");
    expect(settled.status).toBe("awaiting_review");
    expect(settled.currentStepId).toBe("intent");
  });

  it("后台推进期间要广播带 running 步骤的快照（否则前端不进「执行中」态）", async () => {
    const { app, service, events } = makeApp({ worldviewDelayMs: 600 });
    const { loopId } = await startLoop(service, START_BODY);
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "intent" && s.status === "awaiting_review");

    /* 确认意图卡 → 后台推进世界观（慢 LLM）。
       这条以前打的是 /creation-loop/advance 路由「立即返回、后台跑」的契约；
       路由删了，但那个后台推进器还在（现由 server.ts 的 loop_review 分支触发）。
       直接调它 —— 要验的是**推进期间有没有 running 快照广播出去**。 */
    await service.review(loopId, "intent", { decision: "confirm" });
    advanceInBackground("b1", loopId, service, (event, payload) => events.push({ event, payload }), root);

    const sawRunning = await waitFor(() =>
      events.some((entry) => {
        if (entry.event !== "creation-loop:advanced") return false;
        const payload = entry.payload as { progress?: { steps?: Array<{ id: string; status: string }> } };
        return (payload.progress?.steps ?? []).some((step) => step.status === "running");
      }),
    );
    expect(sawRunning).toBe(true);

    // 后台推进默认自动确认各步并推进至完成。
    const settled = await pollUntil(
      app,
      loopId,
      (s) => s.status === "succeeded",
      10_000,
    );
    expect(settled.status).toBe("succeeded");
  });

  it("confirming a step auto-advances and runs the next step (worldview LLM)", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "intent" && s.status === "awaiting_review");
    /* 确认意图卡 → 再 advance 一次，世界观 LLM 被调用并进入待确认。
       「确认后自动推进」是 server.ts 的 loop_review 分支做的编排，不是循环运行时
       的语义 —— 这个文件测的是运行时：review 只标确认，往前走靠 advance。 */
    await service.review(loopId, "intent", { decision: "confirm" });
    await service.advance(loopId);
    const afterIntent = await pollUntil(
      app,
      loopId,
      (s) => s.currentStepId === "worldview" && s.status === "awaiting_review",
    );
    expect(afterIntent.steps.find((s) => s.id === "worldview")?.status).toBe("awaiting_review");

    // 书名简介独立生成，先确认它，再由大纲承接已确认的世界观和简介。
    await service.review(loopId, "worldview", { decision: "confirm" });
    await service.advance(loopId);
    const afterWorldview = await pollUntil(
      app,
      loopId,
      (s) => s.currentStepId === "title_synopsis" && s.status === "awaiting_review",
    );
    expect(afterWorldview.steps.find((s) => s.id === "worldview")?.status).toBe("confirmed");
    expect(afterWorldview.steps.find((s) => s.id === "title_synopsis")?.status).toBe("awaiting_review");
    expect(afterWorldview.steps.find((s) => s.id === "outline")?.status).toBe("pending");
    await service.review(loopId, "title_synopsis", { decision: "confirm" });
    const afterSynopsis = await service.advance(loopId);
    expect(afterSynopsis.steps.find(s => s.id === "outline")?.status).toBe("awaiting_review");
  });

  it("confirms a reviewed step and advances to the next", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "intent" && s.status === "awaiting_review");
    await service.review(loopId, "intent", { decision: "confirm" });
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "worldview" && s.status === "awaiting_review");

    const snapshot = await service.review(loopId, "worldview", { decision: "confirm" });
    // 确认之后 workflow 回到 running、currentStepId=null —— 下一步要再 advance 才跑。
    expect(snapshot.status).toBe("running");
    expect(snapshot.currentStepId).toBeNull();
    expect(snapshot.steps.find((s) => s.id === "worldview")?.status).toBe("confirmed");
  });

  it("rejects a reviewed step with feedback so it can rerun", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "intent" && s.status === "awaiting_review");
    // 先确认意图卡 + 推进生成世界观，再驳回它。
    await service.review(loopId, "intent", { decision: "confirm" });
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "worldview" && s.status === "awaiting_review");

    const snapshot = await service.review(loopId, "worldview", { decision: "reject", feedback: "世界规则太薄弱" });
    expect(snapshot.steps.find((s) => s.id === "worldview")?.status).toBe("rejected");

    /* 驳回会把工作流置为 paused —— 得先 resume 才推得动。
       （生产上这一步由 server.ts 的 loop_review 分支代劳。）*/
    expect(snapshot.status).toBe("paused");
    await service.resume(loopId);
    await service.advance(loopId);
    const advanced = await pollUntil(
      app,
      loopId,
      (s) => s.currentStepId === "worldview" && s.status === "awaiting_review",
    );
    expect(advanced.status).toBe("awaiting_review");
  });

  it("runs to completion under auto policy", async () => {
    const { app, service } = makeApp();
    // fast：不走仿真编排，章节两步直接用桩。
    const { loopId } = await startLoop(service, { ...START_BODY, approvalPolicy: "auto", strategy: "fast" });

    await service.advance(loopId);
    const settled = await pollUntil(app, loopId, (s) => s.status === "succeeded", 10_000);
    expect(settled.status).toBe("succeeded");
  });

  it("全书写完(后台推进落 succeeded)自动把书翻成已完结", async () => {
    // 书先存在且是连载中——完结翻转要改的是这一行的 status 列。
    await saveBook({ id: "b1", title: "完本书", status: "active", creationLoop: {} } as never, "owner");
    const { service } = makeApp();
    const { loopId } = await startLoop(service, { ...START_BODY, approvalPolicy: "auto", strategy: "fast" });

    // 生产路径：后台推进器在 advance 落 succeeded 时负责把书置 completed。
    advanceInBackground("b1", loopId, service, () => {}, root);
    const deadline = Date.now() + 15_000;
    let status = "";
    while (Date.now() < deadline) {
      status = (await readBook("b1"))?.status ?? "";
      if (status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(status).toBe("completed");
  });

  it("exposes status by loop id", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);

    const status = await runAsUser("owner", () => app.request(`/api/v1/books/b1/creation-loop/${loopId}`));
    expect(status.status).toBe(200);
    const data = (await status.json()) as { snapshot: { workflowId: string } };
    expect(data.snapshot.workflowId).toBe(loopId);
  });

  it("does not read a workflow when its persisted book is bound to another loop id", async () => {
    const recover = vi.fn(async () => ({ status: "awaiting_review", currentStepId: "intent", version: 1, steps: [] }));
    const { app, service } = makeApp({ recoverWorkflow: recover as never });
    const { loopId } = await startLoop(service, START_BODY);
    await saveBook({ id: "b1", title: "b1", creationLoop: { loopId: "another-loop", status: "starting" } } as never, "owner");
    const status = vi.spyOn(service, "status");

    const response = await runAsUser("owner", () => app.request(`/api/v1/books/b1/creation-loop/${loopId}`));
    expect(response.status).toBe(200);
    expect((await response.json() as { snapshot: unknown }).snapshot).toBeNull();
    expect(status).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it("工作台每次显示当前用户默认模型，不显示旧书绑定", async () => {
    let selected = { service: "gaotk", model: "current" };
    const { app } = makeApp({ resolveExecutionModel: async () => selected });
    await saveBook({ id: "default-model-book", title: "旧书", creationLoop: { service: "custom:deleted", model: "old" } } as never);
    const read = async () => (await (await app.request("/api/v1/books/default-model-book/creation-loop-state")).json()) as { executionModel: unknown; title: string };
    expect((await read()).title).toBe("旧书");
    expect((await read()).executionModel).toEqual(selected);
    selected = { service: "gaotk", model: "changed" };
    const { renameBook } = await import("@skoob/core/db");
    await saveBook({ id: "default-model-book", title: "旧书" } as never, "owner");
    await renameBook("default-model-book", "新书名", "owner");
    expect((await read()).title).toBe("新书名");
    expect((await read()).executionModel).toEqual(selected);
  });

  it("空 loopId 的 review 要报错，不能静默当成别的循环", async () => {
    // 原来这条打的是 /creation-loop/review 路由（已删，入口改成 server.ts 的
    // loop_review 意图）。守卫本身仍要在：空 id 落到 harness 必须抛，
    // 而不是匹配上某个「刚好为空」的工作流。
    const { service } = makeApp();
    await expect(service.review("", "intent", { decision: "confirm" })).rejects.toThrow();
  });

  it("同一个循环重复触发后台推进：忽略后来的，不会双跑", async () => {
    const { app, service } = makeApp();
    const { loopId } = await startLoop(service, START_BODY);
    await service.advance(loopId);
    await pollUntil(app, loopId, (s) => s.currentStepId === "intent" && s.status === "awaiting_review");

    /* 这条以前打的是路由层的 409（重复 review 撞锁）。路由删了，但保护还在，
       换了位置：`advanceInBackground` 对同一个 loopId 重复触发直接忽略。
       要验的是**不会双跑**，不是某个状态码。 */
    await service.review(loopId, "intent", { decision: "confirm" });
    const events: Array<{ event: string; payload: unknown }> = [];
    const bc = (event: string, payload: unknown) => { events.push({ event, payload }); };
    advanceInBackground("b1", loopId, service, bc, root);
    advanceInBackground("b1", loopId, service, bc, root);   // 应被忽略

    const settled = await pollUntil(
      app, loopId,
      (s) => s.status === "succeeded",
      10_000,
    );
    expect(settled.status).toBe("succeeded");
    // 双跑的话世界观会被生成两次 —— attempt 会涨到 2。
    expect(settled.steps.find((s) => s.id === "worldview")).toMatchObject({ status: "confirmed", attempt: 1 });
  });
});

/*
 * workflow 活在 Postgres 事件日志里，而 book.json 记的是「这本书走到哪一步」。
 * 服务重启、或者流水线在建 workflow 之前挂掉，两者就对不上。
 *
 * 以前 GET 一律返回 null，于是 book.json 说「等你确认」、前端却拿不到任何
 * 可点的步骤 —— 书永久搁浅，而且没有出口：重建只发生在确认路径上，
 * 用户根本走不到确认路径。实测三本书全卡在这儿。
 */
describe("GET 快照：workflow 不见了怎么办", () => {
  it.each(["creation-loop/missing-loop", "creation-loop-state"])("已确认的 starting 在 %s 交给带锁恢复入口", async (path) => {
    const snapshot = { status: "awaiting_review", currentStepId: "worldview", version: 3, steps: [] };
    const recover = vi.fn(async () => snapshot);
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "starting");
    const res = await runAsUser("owner", () => app.request(`http://localhost/api/v1/books/b1/${path}`));
    expect((await res.json()).snapshot).toEqual(snapshot);
    expect(recover).toHaveBeenCalledWith("b1", "missing-loop");
  });

  it("book.json 说 awaiting_review —— 重建，别让书搁浅", async () => {
    const recover = vi.fn(async () => ({
      status: "awaiting_review", currentStepId: "worldview-1", version: 3,
      steps: [{ id: "worldview-1", type: "worldview", status: "awaiting_review" }],
    }));
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "awaiting_review");

    const res = await runAsUser("owner", () => app.request("http://localhost/api/v1/books/b1/creation-loop/missing-loop"));
    expect(res.status).toBe(200);
    const body = await res.json() as { snapshot: { currentStepId?: string } | null };
    expect(body.snapshot?.currentStepId).toBe("worldview-1");
    expect(recover).toHaveBeenCalledWith("b1", "missing-loop");
  });

  it("book.json 说 pending —— 流水线还在跑，workflow 本来就还没建，不要抢在 start 前面造空壳", async () => {
    const recover = vi.fn();
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "pending");

    const res = await runAsUser("owner", () => app.request("http://localhost/api/v1/books/b1/creation-loop/missing-loop"));
    const body = await res.json() as { snapshot: unknown };
    expect(body.snapshot).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it("没有 book.json —— 同样不重建", async () => {
    const recover = vi.fn();
    const { app } = makeApp({ recoverWorkflow: recover as never });

    const res = await app.request("http://localhost/api/v1/books/无此书/creation-loop/missing-loop");
    expect((await res.json() as { snapshot: unknown }).snapshot).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });

  it.each(["creation-loop/missing-loop", "creation-loop-state"])("重建失败在 %s 明确报错，不伪装空状态", async (path) => {
    const recover = vi.fn(async () => { throw new Error("事件库连不上"); });
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "error");

    const res = await runAsUser("owner", () => app.request(`http://localhost/api/v1/books/b1/${path}`));
    expect(res.status).toBe(500);
  });

  it.each(["creation-loop/missing-loop", "creation-loop-state"])("活跃初始化在 %s 正常返回等待状态", async (path) => {
    const recover = vi.fn(async () => { throw new ApiError(409, "CREATION_INITIALIZING", "初始化仍在执行"); });
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "starting");
    const res = await runAsUser("owner", () => app.request(`http://localhost/api/v1/books/b1/${path}`));
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot).toBeNull();
  });

  it.each(["creation-loop/missing-loop", "creation-loop-state"])("旁观者查询 %s 不触发工作流恢复写", async (path) => {
    const recover = vi.fn(async () => ({ status: "awaiting_review", currentStepId: "worldview", version: 3, steps: [] }));
    const { app } = makeApp({ recoverWorkflow: recover as never });
    await writeBookStatus("b1", "starting");

    const res = await runAsUser("spectator", () => app.request(`http://localhost/api/v1/books/b1/${path}`));
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot).toBeNull();
    expect(recover).not.toHaveBeenCalled();
  });
});

it("restores chapter activity only for its owner and rejects invalid step paths", async () => {
  const bookId = `activity-${Date.now()}`;
  await saveBook({id:bookId,title:"执行进度"} as never,"activity-owner");
  const activity = {bookId,stepId:"chapter_write-2",requestId:"r2",revision:2,updatedAt:Date.now(),items:[{stage:"settler",status:"running",message:"正在结算",updatedAt:Date.now()}]};
  await getBookPersistence().putFile(bookId,".runtime/creation-activity/chapter_write-2.json",JSON.stringify(activity));
  const {app}=makeApp();
  const path=`/api/v1/books/${bookId}/creation-preview?stepId=chapter_write-2`;
  const allowed=await runAsUser("activity-owner",()=>app.request(path));
  expect(allowed.status).toBe(200);expect((await allowed.json()).activity).toEqual(activity);
  expect((await runAsUser("someone-else",()=>app.request(path))).status).toBe(403);
  expect((await app.request(path)).status).toBe(403);
  expect((await runAsUser("activity-owner",()=>app.request(`/api/v1/books/${bookId}/creation-preview?stepId=../secret`))).status).toBe(400);
});

it("keeps an explicit pause resumable and never broadcasts it as an error", async () => {
  const { app, service, events } = makeApp({ worldviewDelayMs: 120 });
  const { loopId } = await startLoop(service, START_BODY);
  await service.runNext(loopId);
  await service.review(loopId, "intent", { decision: "confirm" });
  advanceInBackground("b1", loopId, service, (event, payload) => events.push({ event, payload }), root, undefined, false);
  await vi.waitFor(async () => expect((await service.status(loopId)).steps.find(step => step.id === "worldview")?.status).toBe("running"));
  const response = await app.request("/api/v1/books/b1/creation-loop/pause", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ loopId }) });
  expect(response.status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 180));
  expect((await service.status(loopId)).status).toBe("paused");
  expect(events.filter(entry => entry.event === "creation-loop:error")).toEqual([]);
  await expect(service.resume(loopId)).resolves.toMatchObject({ status: "running" });
});

it("defaults auto-run to true and auto-confirms regenerated steps without leaving them awaiting review", async () => {
  const { app, service } = makeApp();
  const bookId = `auto-confirm-${Date.now()}`;
  await saveBook({ id: bookId, title: "默认自动确认" } as never, "author-1");

  const defaultAutoRun = await runAsUser("author-1", () => app.request(`/api/v1/books/${bookId}/creation-loop/auto-run`));
  expect(defaultAutoRun.status).toBe(200);
  expect(await defaultAutoRun.json()).toEqual({ autoRun: true });

  const { loopId } = await startLoop(service, { ...START_BODY, bookId });
  await saveBook({ id: bookId, title: "默认自动确认", creationLoop: { loopId, status: "running" } } as never, "author-1");
  await service.runNext(loopId);
  await service.review(loopId, "intent", { decision: "confirm" });
  await service.runNext(loopId);
  await service.review(loopId, "worldview", { decision: "confirm" });
  await service.pause(loopId);

  const regen = await runAsUser("author-1", () =>
    app.request(`/api/v1/books/${bookId}/creation-loop/regenerate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ loopId, stepId: "worldview", feedback: "增强世界法则" }),
    }),
  );
  expect(regen.status).toBe(200);
  await vi.waitFor(async () => {
    const snap = await service.status(loopId);
    expect(snap.steps.find(step => step.id === "worldview")?.status).toBe("confirmed");
    expect(snap.status).toBe("paused");
  }, { timeout: 5000 });
});
