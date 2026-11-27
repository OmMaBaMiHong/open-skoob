import { mkdtemp, rm } from "node:fs/promises";
// 书稿夹具写进真相源（门面），与服务端读写同一处（2026-09-24 统一真相源）。
import { mkdir, readFile, writeFile } from "@skoob/core";
import { bookFs as seedBookFs } from "@skoob/core";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, afterAll } from "vitest";
import { __setS3ForTest } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import {
  TianwangNovelIndexStore,
  type TianwangChunkInput,
  type TianwangChunkStore,
  type TianwangEmbedder,
} from "@skoob/tianwang";
import {
  ArtifactStore,
  WorkflowHarness,
} from "@skoob/core";
import { createPgTestStore, hasTestDatabase, type PgTestStore } from "./test-helpers/pg-store.js";
import {
  buildTianwangIndexWorkflowPlan,
  createTianwangIndexWorkflowExecutor,
} from "./tianwang-index-workflow.js";

// The real transformers.js module eagerly loads `sharp`, whose native binding
// is absent when dependencies are installed with --ignore-scripts. These tests
// inject a fake embedder and never call the real pipelines.
vi.mock("@xenova/transformers", () => ({
  pipeline: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  },
  AutoTokenizer: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
  AutoModelForSequenceClassification: { from_pretrained: async () => {
    throw new Error("unit tests must inject pipelineFactory");
  } },
}));

const roots: string[] = [];
afterEach(async () => {
  __setS3ForTest(null);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/* 事件存储是真的 Postgres（隔离 schema），没配 DB 就整体跳过。 */
const describeDb = hasTestDatabase ? describe : describe.skip;

describeDb("Tianwang index workflow adapter", () => {
  let pg: PgTestStore;
  beforeEach(async () => {
  __setS3ForTest(fakeS3() as never); pg = await createPgTestStore("index-workflow"); });
  afterAll(async () => { await pg.cleanup(); });

  it("ingests persisted novel chapters and publishes one durable index artifact", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "skoob-index-workflow-"));
    roots.push(projectRoot);
    const bookDir = join(projectRoot, "books", "book-1");
    const chapter = "林簿在雨城打开玄镜。";
    await mkdir(join(bookDir, "chapters"), { recursive: true });
    // book.json 的真相在 PG（bookFs 键特例），用门面写；引擎（@skoob/tianwang）
    // 按本机文件契约读章节与配置，所以同一份内容再裸 fs 落一份本地副本。
    await writeFile(join(bookDir, "book.json"), `${JSON.stringify({
      id: "book-1",
      title: "雨城录",
      platform: "other",
      genre: "悬疑",
      status: "active",
      targetChapters: 1,
      chapterWordCount: 3_000,
      language: "zh",
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    })}\n`, "utf-8");
    await seedBookFs.writeFile(join(bookDir, "book.json"), `${JSON.stringify({
      id: "book-1",
      title: "雨城录",
      platform: "other",
      genre: "悬疑",
      status: "active",
      targetChapters: 1,
      chapterWordCount: 3_000,
      language: "zh",
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
    })}\n`);
    await writeFile(join(bookDir, "chapters", "0001_第一章.md"), chapter, "utf-8");
    await writeFile(join(bookDir, "chapters", "index.json"), `${JSON.stringify([{
      number: 1,
      title: "第一章",
      status: "imported",
      wordCount: chapter.length,
      createdAt: "2026-07-28T00:00:00.000Z",
      updatedAt: "2026-07-28T00:00:00.000Z",
      auditIssues: [],
      lengthWarnings: [],
    }])}\n`, "utf-8");
    const written: Array<{ readonly bookId: string; readonly sourceRevision: string | undefined; readonly chunks: ReadonlyArray<TianwangChunkInput> }> = [];
    const ensuredDimensions: number[] = [];
    const chunkStore: Pick<TianwangChunkStore, "replaceBookChunks" | "ensureSchema" | "linkChunkGraph"> = {
      async ensureSchema(dimensions) {
        ensuredDimensions.push(dimensions ?? 0);
      },
      async replaceBookChunks(bookId, sourceRevision, chunks) {
        written.push({ bookId, sourceRevision, chunks });
      },
      async linkChunkGraph() {
        return 0;
      },
    };
    const embedded: string[] = [];
    const embedder: TianwangEmbedder = {
      modelId: "fixture",
      dimensions: 4,
      async embed(texts) {
        embedded.push(...texts);
        return texts.map(() => [0, 0, 0, 0]);
      },
    };
    /* 工作流事件只有一份实现了（Postgres）—— 这里原来用的 SQLite 版是它的
       第二套语义，删了。用例改打隔离 schema 上的真存储。 */
    const eventStore = pg.store;
    /*
     * 产物存在共享的对象存储里，不再是每个用例一个临时目录——
     * workflowId 写死会跟上一轮留下的产物撞，报「already exists with
     * different content」，看起来像不可变保护误伤。
     */
    const artifactStore = new ArtifactStore();
    const harness = new WorkflowHarness({
      eventStore,
      artifactStore,
      executors: [createTianwangIndexWorkflowExecutor({
        projectRoot,
        bookDir,
        chunkStore,
        embedder,
      })],
    });
    const plan = buildTianwangIndexWorkflowPlan({
      workflowId: `index-book-1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      projectRoot,
      bookDir,
      bookId: "book-1",
      title: "雨城录",
    });

    await harness.start(plan);
    const completed = await harness.runNext(plan.id);

    expect(completed).toMatchObject({
      status: "succeeded",
      steps: [{
        type: "tianwang-index-build",
        status: "confirmed",
        output: { bookId: "book-1", chapterCount: 1, chunkCount: 1 },
        artifacts: [{ id: "tianwang-index", kind: "tianwang-index" }],
      }],
    });
    expect(embedded).toEqual([chapter]);
    expect(ensuredDimensions).toEqual([4]);
    expect(written).toHaveLength(1);
    expect(written[0]!.bookId).toBe("book-1");
    expect(written[0]!.sourceRevision).toMatch(/^[a-f0-9]{64}$/u);
    expect(written[0]!.chunks).toHaveLength(1);
    expect(written[0]!.chunks[0]).toMatchObject({
      id: "book-1:1:0",
      chapterNumber: 1,
      chunkIndex: 0,
      title: "第一章",
      text: chapter,
      embedding: [0, 0, 0, 0],
    });
    // 索引写进真相源（门面）而不是本机盘。
    const indexPath = join(bookDir, "story", "index", "tianwang-index.v2.json");
    await expect(new TianwangNovelIndexStore(bookDir, {
      readIndex: () => readFile(indexPath, "utf-8"), writeIndex: async () => undefined, readSource: (rel) => readFile(join(bookDir, rel), "utf-8"),
    }).load()).resolves.toMatchObject({
      schemaVersion: 2,
      bookId: "book-1",
      title: "雨城录",
      chapters: [{ id: "chapter-1", sourcePath: "chapters/0001_第一章.md" }],
    });
    expect(await artifactStore.verify(completed.steps[0]!.artifacts[0]!)).toBe(true);
    eventStore.close();
  });
});
