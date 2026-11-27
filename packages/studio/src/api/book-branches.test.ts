/**
 * 支线（多人共创 3c）：从正史最新章拉支线 → 支线作者独立写 → 快进并入正史。
 *   - 拉支线：复制设定 + 前 N 章（及索引路径），角色分身带记忆、parent 指回正史；正史其他成员当围观者；
 *   - 正史有多位写作者时并入走编剧室评审；只有一位写作者时直接并入；
 *   - 并入：章节接到正史后面并标「已通过」、状态文件带回、角色画像与记忆回流、正史流程重建；
 *   - 正史已经往前写了 → 拒绝（只支持快进）。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgCatalogSchema, hasCatalogDatabase, type PgCatalogSchema } from "../../../core/src/__tests__/helpers/pg-catalog-schema.js";
import {
  acceptBookInvite, bookRole, createBookInvite, getAgent, listAgents, listChapters, saveBook, setAgentProfileExtraKey,
  upsertAgent, upsertChapter, readBook,
} from "@skoob/core/db";
import { activeGateReview, readBranch } from "@skoob/core";
import { createBookBranches, writtenPrefix, branchFilesToCopy, BranchError } from "./book-branches.js";

const describeDb = hasCatalogDatabase ? describe : describe.skip;
let pg: PgCatalogSchema;

/** 门面替身：书文件放内存里。 */
const files = new Map<string, Map<string, string>>();
const persistence = {
  listFiles: async (id: string) => [...(files.get(id)?.keys() ?? [])],
  readFile: async (id: string, path: string) => files.get(id)?.get(path) ?? null,
  putFile: async (id: string, path: string, content: string) => {
    (files.get(id) ?? files.set(id, new Map()).get(id)!).set(path, content);
  },
};
let actor = "alice";
const adopt = vi.fn(async (bookId: string) => ({ loopId: `loop-of-${bookId}` }));

function branches() {
  return createBookBranches({
    persistence: () => persistence as never,
    saveBookConfig: async (config) => {
      await saveBook({ id: String(config.id), title: String(config.title), genre: "玄幻", platform: "qidian", status: "active",
        targetChapters: 100, chapterWordCount: 2000, ...config } as never, actor);
    },
    adopt,
    upsertAgents: async (bookId, cards) => {
      for (const card of cards) {
        await upsertAgent({ name: card.name, origin: `book:${bookId}`, persona: String(card.persona ?? ""), growth: String(card.growth ?? "") });
      }
    },
    syncNarrativeMemory: async () => undefined,
    ensureGraph: async () => undefined,
    broadcast: vi.fn(),
  });
}

async function writeChapter(bookId: string, n: number, text: string) {
  const path = `chapters/${String(n).padStart(4, "0")}_第${n}章.md`;
  await persistence.putFile(bookId, path, text);
  await upsertChapter(bookId, { number: n, title: `第${n}章`, status: "ready-for-review", wordCount: text.length, objectPath: path, contentSha256: "", meta: {} });
}

describe("支线纯函数", () => {
  it("已写成的连续章节：缺一章就到此为止", () => {
    const row = (n: number, path = `c${n}`) => ({ number: n, title: "", status: "", wordCount: 10, objectPath: path, contentSha256: "", meta: {} });
    expect(writtenPrefix([row(1), row(2), row(4)]).map((c) => c.number)).toEqual([1, 2]);
    expect(writtenPrefix([row(2)])).toEqual([]);
  });
  it("拉支线复制的文件：设定 + 前 N 章与章纲，不带运行期产物", () => {
    const all = ["story/book_rules.md", "story/runtime/chapter-0001.plan.md", "story/runtime/chapter-0003.plan.md", "story/runtime/x.json",
      "story/snapshots/0/a.md", "chapters/0001_a.md", "chapters/0003_c.md", "chapters/index.json", "story/state/manifest.json", "story/cover.png"];
    expect(branchFilesToCopy(all, new Set(["chapters/0001_a.md"]), 2).sort()).toEqual(
      ["chapters/0001_a.md", "story/book_rules.md", "story/runtime/chapter-0001.plan.md", "story/state/manifest.json"].sort());
  });
});

describeDb("支线拉出与并入", () => {
  beforeAll(async () => { pg = await createPgCatalogSchema("book_branches"); }, 60_000);
  beforeEach(async () => {
    await pg.truncateAll();
    files.clear();
    vi.clearAllMocks();
    actor = "alice";
    await pg.pool.query(
      `INSERT INTO book(slug,title,config,owner_user_id) VALUES('canon','正史书',$1,'alice')`,
      [JSON.stringify({ creationLoop: { loopId: "canon-loop", strategy: "simulate" }, tianyanSimDir: "/tmp/canon-sim" })],
    );
    await persistence.putFile("canon", "story/book_rules.md", "规则");
    await persistence.putFile("canon", "story/current_state.md", "第2章后的状态");
    await writeChapter("canon", 1, "第一章正文");
    await writeChapter("canon", 2, "第二章正文");
    const hero = await upsertAgent({ name: "林砚", origin: "book:canon", persona: "隐忍" });
    await setAgentProfileExtraKey(hero.uid, "memoryDigest", { runIds: ["r1"] });
  });
  afterAll(async () => { if (pg) await pg.cleanup(); });

  it("拉支线：复制设定与前 2 章，角色分身带记忆，仿真目录不共用，接续流程", async () => {
    const { branchBookId, forkChapter } = await branches().createBranch("canon", "alice");
    expect(forkChapter).toBe(2);
    expect(await persistence.readFile(branchBookId, "story/book_rules.md")).toBe("规则");
    expect(writtenPrefix(await listChapters(branchBookId)).map((c) => c.number)).toEqual([1, 2]);
    const branchBook = await readBook(branchBookId);
    expect(branchBook?.ownerUserId).toBe("alice");
    expect((branchBook?.config as { tianyanSimDir?: string }).tianyanSimDir).toBeUndefined();
    const child = (await listAgents({ origin: `book:${branchBookId}` })).find((a) => a.name === "林砚")!;
    expect(child.parentUid).toBeTruthy();
    expect((await getAgent(child.uid))?.profileExtra?.memoryDigest).toEqual({ runIds: ["r1"] });
    expect(adopt).toHaveBeenCalledWith(branchBookId, { preserveRuntime: true });
    expect(await readBranch(branchBookId)).toMatchObject({ canonBookId: "canon", forkChapter: 2, status: "open" });
  });

  it("只有一位写作者：支线写到第 4 章后直接快进并入；角色回流", async () => {
    const b = branches();
    const { branchBookId } = await b.createBranch("canon", "alice");
    await writeChapter(branchBookId, 3, "支线第三章");
    await writeChapter(branchBookId, 4, "支线第四章");
    await persistence.putFile(branchBookId, "story/current_state.md", "第4章后的状态");
    const child = (await listAgents({ origin: `book:${branchBookId}` })).find((a) => a.name === "林砚")!;
    await upsertAgent({ uid: child.uid, name: "林砚", origin: `book:${branchBookId}`, persona: "隐忍，第四章后学会了反击" });

    const result = await b.requestMerge(branchBookId, "alice");
    expect(result).toMatchObject({ merged: true });
    const canonChapters = await listChapters("canon");
    expect(writtenPrefix(canonChapters).map((c) => c.number)).toEqual([1, 2, 3, 4]);
    expect(canonChapters.find((c) => c.number === 4)?.status).toBe("approved");
    expect(await persistence.readFile("canon", "story/current_state.md")).toBe("第4章后的状态");
    const hero = (await listAgents({ origin: "book:canon" })).find((a) => a.name === "林砚")!;
    expect(hero.persona).toBe("隐忍，第四章后学会了反击");
    expect(adopt).toHaveBeenLastCalledWith("canon", expect.objectContaining({ replaceExisting: true, preserveRuntime: true }));
    expect((await readBranch(branchBookId))?.status).toBe("merged");
  });

  it("正史已经往前写了 → 拒绝并入（只支持快进），支线保持 open", async () => {
    const b = branches();
    const { branchBookId } = await b.createBranch("canon", "alice");
    await writeChapter(branchBookId, 3, "支线第三章");
    await writeChapter("canon", 3, "正史自己的第三章");
    await expect(b.requestMerge(branchBookId, "alice")).rejects.toThrow(/快进/u);
    expect((await readBranch(branchBookId))?.status).toBe("open");
  });

  it("多位写作者：共创者拉支线，其他成员是围观者；并入走编剧室评审", async () => {
    await acceptBookInvite((await createBookInvite({ bookId: "canon", createdBy: "alice" })).token, "bob");
    actor = "bob";
    const b = branches();
    const { branchBookId } = await b.createBranch("canon", "bob");
    expect(await bookRole(branchBookId, "bob")).toBe("owner");
    expect(await bookRole(branchBookId, "alice")).toBe("viewer");
    await writeChapter(branchBookId, 3, "bob 的第三章");
    await expect(b.requestMerge(branchBookId, "alice")).rejects.toBeInstanceOf(BranchError);
    const result = await b.requestMerge(branchBookId, "bob");
    expect(result).toHaveProperty("reviewId");
    const review = await activeGateReview("canon", "canon-loop", `merge:${branchBookId}`);
    expect(review).toMatchObject({ penHolder: "bob", status: "objection" });
    // 评审通过后编剧室回调 applyMerge
    expect(await b.applyMerge(review!)).toMatch(/第 3–3 章/u);
    expect(writtenPrefix(await listChapters("canon")).map((c) => c.number)).toEqual([1, 2, 3]);
  });
});
