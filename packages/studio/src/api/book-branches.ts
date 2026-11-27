/**
 * 支线（多人共创 3c）：不同意正史走向的人不吵，去写支线；写好了申请并入正史，走编剧室评审。
 * 设计见 docs/plans/2026-10-01-personal-agent-and-co-creation.md 第 3 步。
 *
 * ── 边界（最小可行，刻意收窄）──
 *
 * 1. **只能从正史最新一章拉支线**。剧情状态文件（伏笔、人物当前态、章节摘要……）只存最新态、
 *    没有按章快照；从更早的章节拉，复制过去的状态会和正文对不上。
 * 2. **只做「快进」并入**：正史仍停在分叉那一章时，支线写的第 N+1..M 章接到正史后面。
 *    正史已经往前写了就拒绝，提示先把正史的后续也存成支线再决定——不做自动改写合并。
 * 3. 并入后正史的创作流程**重建**（旧流程取消、事件保留）：已有章节零 token 搬进新流程，
 *    从第 M+1 章继续，并保留原来的策略 / 母本 / 图谱。
 *
 * 支线本身是一本新书：作者是支线作者（唯一写作者，所以支线里不走编剧室闸门），
 * 正史的其他成员带进来当围观者。角色是正史角色的分身（parent_id 指回去，带着记忆与境界）；
 * 并入时分身的画像与记忆回流到正史的角色，支线里新出场的角色加进正史名册。
 */
import type { Hono } from "hono";
import type { BookPersistence, GateReview } from "@skoob/core";
import {
  closeLoopGateReviews, listBranches, moveBranch, needsRoomGate, bookWriters, openGateReview, readBranch, recordBranch,
} from "@skoob/core";
import {
  addBookMember, bookRole, canWriteBook, listAgents, listBookCast, listBookMembers, listChapters, readBook,
  setAgentParent, setAgentProfileExtraKey, upsertChapter, type AgentRecord, type ChapterRow,
} from "@skoob/core/db";
import { identityOf } from "./auth-context.js";
import { isSafeBookId } from "./safety.js";
import { displayName, postRoomNote } from "./book-member-routes.js";
import { MERGE_STEP_PREFIX } from "./writers-room.js";

export interface BranchDeps {
  readonly persistence: () => BookPersistence;
  /** 建书行（以当前请求身份为发起人）。 */
  readonly saveBookConfig: (config: Record<string, unknown>) => Promise<void>;
  /** 作品接续：把已有设定与章节搬进创作流程（见 creation-loop-routes adoptBook）。 */
  readonly adopt: (bookId: string, options: { loopId?: string; replaceExisting?: boolean; preserveRuntime: boolean }) => Promise<{ loopId: string } | { busy: true }>;
  /** 落角色卡（与建书同一条：名册 + 图谱 + 绑定）。 */
  readonly upsertAgents: (bookId: string, cards: ReadonlyArray<Record<string, unknown> & { name: string }>, source: string) => Promise<void>;
  readonly syncNarrativeMemory: (bookId: string, chapter: number) => Promise<void>;
  readonly ensureGraph: (bookId: string, title: string) => Promise<void>;
  readonly broadcast: (event: string, data: unknown) => void;
}

/** 已写成的连续章节（与接续同一口径：有正文路径、有字数、从第 1 章起连续）。 */
export function writtenPrefix(chapters: ReadonlyArray<ChapterRow>): ChapterRow[] {
  const written = chapters.filter((c) => c.objectPath && c.wordCount > 0).sort((a, b) => a.number - b.number);
  const out: ChapterRow[] = [];
  for (const c of written) {
    if (c.number !== out.length + 1) break;
    out.push(c);
  }
  return out;
}

const SKIP_PREFIXES = ["story/runtime/", "story/snapshots/", "story/index/", "story/agents/runs/", ".runtime/"];
const BINARY = /\.(png|jpe?g|webp|gif|epub|pdf|zip)$/iu;
const planPath = (n: number) => `story/runtime/chapter-${String(n).padStart(4, "0")}.plan.md`;

/** 拉支线时要复制的书文件：设定与状态 + 前 N 章（及其章纲），不带运行期产物。 */
export function branchFilesToCopy(files: ReadonlyArray<string>, chapterPaths: ReadonlySet<string>, forkChapter: number): string[] {
  const plans = new Set(Array.from({ length: forkChapter }, (_, i) => planPath(i + 1)));
  return files.filter((path) => {
    if (BINARY.test(path)) return false;
    if (path.startsWith("chapters/")) return chapterPaths.has(path);
    if (plans.has(path)) return true;
    if (path === "chapters/index.json") return false;
    return !SKIP_PREFIXES.some((prefix) => path.startsWith(prefix));
  });
}

/** 并入时从支线带回正史的状态文件：快进时支线第 M 章的状态就是正史的合法后继。 */
const MERGE_STATE_FILES = [
  "story/current_state.md", "story/pending_hooks.md", "story/chapter_summaries.md",
  "story/subplot_board.md", "story/emotional_arcs.md", "story/particle_ledger.md",
];

function cardOf(a: AgentRecord): Record<string, unknown> & { name: string } {
  return {
    name: a.name, type: a.agentType, tier: a.tier, persona: a.persona, bio: a.bio, appearance: a.appearance,
    goal: a.goal, conflict: a.conflict, abilities: a.abilities, relationships: a.relationships, growth: a.growth,
    plot_weight: a.plotWeight, flow_tags: a.flowTags,
  };
}

async function castOf(bookId: string): Promise<ReadonlyArray<AgentRecord>> {
  const bound = await listBookCast(bookId).catch(() => []);
  return bound.length ? bound : listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []);
}

export class BranchError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}

export function createBookBranches(deps: BranchDeps) {
  const copyFile = async (from: string, to: string, path: string): Promise<boolean> => {
    const content = await deps.persistence().readFile(from, path);
    if (content === null) return false;
    await deps.persistence().putFile(to, path, content);
    return true;
  };

  /** 从正史最新一章拉一条支线。返回支线书 id。 */
  const createBranch = async (canonId: string, userId: string, title?: string): Promise<{ branchBookId: string; forkChapter: number }> => {
    if (!await canWriteBook(canonId, userId)) throw new BranchError(403, "只有这本书的发起人或共创者能拉支线");
    const canon = await readBook(canonId);
    if (!canon) throw new BranchError(404, "作品不存在");
    const chapters = writtenPrefix(await listChapters(canonId));
    const fork = chapters.length;
    const branchBookId = `${canonId.slice(0, 80)}-支线-${Date.now().toString(36)}`;
    const branchTitle = (title ?? "").trim() || `${canon.title}·支线（第 ${fork} 章后）`;

    // 1. 书行：沿用正史的配置（母本、篇幅、策略），去掉流程，图谱换成自己的。
    // 仿真目录不能共用（支线的推演会写进正史的目录），图谱也换成自己的。
    const { creationLoop: _loop, tianyanSimDir: _simDir, ...config } = canon.config as Record<string, unknown> & { creationLoop?: unknown; tianyanSimDir?: unknown };
    const loop = (canon.config as { creationLoop?: { strategy?: string; approvalPolicy?: string } }).creationLoop;
    await deps.saveBookConfig({
      ...config, id: branchBookId, title: branchTitle, tianyanGraphId: branchBookId,
      // 接续读 creationLoop 里的策略来保留运行配置；先写一个没有 loopId 的壳。
      creationLoop: { strategy: loop?.strategy ?? "fast", approvalPolicy: loop?.approvalPolicy ?? "review" },
    });
    await recordBranch({ branchBookId, canonBookId: canonId, forkChapter: fork, createdBy: userId });

    // 2. 书文件（经门面写：图谱章节引用与 RAG 由 book-content-sync 自动跟上）。
    const files = branchFilesToCopy(await deps.persistence().listFiles(canonId), new Set(chapters.map((c) => c.objectPath)), fork);
    for (const path of files) await copyFile(canonId, branchBookId, path);

    // 3. 章节索引：正文路径显式带上（接续只认有路径的章节）。
    for (const c of chapters) await upsertChapter(branchBookId, c);

    // 4. 图谱根节点 + 角色分身（带记忆与境界，parent_id 指回正史的角色）。
    await deps.ensureGraph(branchBookId, branchTitle).catch(() => undefined);
    const cast = await castOf(canonId);
    if (cast.length) {
      await deps.upsertAgents(branchBookId, cast.map(cardOf), `branch:${canonId}@${fork}`);
      const children = new Map((await castOf(branchBookId)).map((a) => [a.name, a]));
      for (const parent of cast) {
        const child = children.get(parent.name);
        if (!child) continue;
        await setAgentParent(child.uid, parent.uid).catch(() => undefined);
        for (const key of ["memoryDigest", "realm"] as const) {
          const value = parent.profileExtra?.[key];
          if (value !== undefined) await setAgentProfileExtraKey(child.uid, key, value).catch(() => undefined);
        }
        await setAgentProfileExtraKey(child.uid, "branch", {
          fromUid: parent.uid, fromName: parent.name, fromBook: canonId, fromTitle: canon.title, mode: "canon-branch", forkChapter: fork, at: new Date().toISOString(),
        }).catch(() => undefined);
      }
    }

    // 5. 正史的其他成员带进来当围观者（支线也是全体资产；写只归支线作者）。
    for (const m of await listBookMembers(canonId)) {
      if (m.userId !== userId) await addBookMember(branchBookId, m.userId, "viewer", userId).catch(() => undefined);
    }

    // 6. 叙事记忆 + 接续：从第 N+1 章继续。
    if (fork > 0) await deps.syncNarrativeMemory(branchBookId, fork).catch(() => undefined);
    const adopted = await deps.adopt(branchBookId, { preserveRuntime: true });
    if ("busy" in adopted) throw new BranchError(409, "支线建好了，但接续流程正忙，请稍后在支线里点「接续」");

    await postRoomNote(canonId, `${await displayName(userId)} 从第 ${fork} 章拉出支线《${branchTitle}》。`, deps.broadcast).catch(() => undefined);
    return { branchBookId, forkChapter: fork };
  };

  /** 支线作者申请并入正史：多写作者的正史走编剧室评审，只有一个写作者时直接并入。 */
  const requestMerge = async (branchBookId: string, userId: string): Promise<{ merged: true; message: string } | { reviewId: number }> => {
    const branch = await readBranch(branchBookId);
    if (!branch) throw new BranchError(404, "这本书不是支线");
    if (await bookRole(branchBookId, userId) !== "owner") throw new BranchError(403, "只有支线作者能申请并入");
    if (branch.status !== "open") throw new BranchError(409, "这条支线已经在并入中或已并入");
    if (!await canWriteBook(branch.canonBookId, userId)) throw new BranchError(403, "你已经不是正史的写作者，不能申请并入");
    const check = await mergeCheck(branch.branchBookId, branch.canonBookId, branch.forkChapter);
    const canon = await readBook(branch.canonBookId);
    const loopId = (canon?.config.creationLoop as { loopId?: string } | undefined)?.loopId ?? "";
    if (!needsRoomGate(await bookWriters(branch.canonBookId))) {
      return { merged: true, message: await applyMergeNow(branch.branchBookId) };
    }
    const review = await openGateReview({
      bookId: branch.canonBookId, loopId, stepId: `${MERGE_STEP_PREFIX}${branch.branchBookId}`, unitKey: "", penHolder: userId,
    });
    await postRoomNote(branch.canonBookId,
      `${await displayName(userId)} 申请把支线《${check.branchTitle}》第 ${branch.forkChapter + 1}–${check.lastChapter} 章并入正史。异议窗口内没人反对就并入。`,
      deps.broadcast).catch(() => undefined);
    deps.broadcast("room:gate", { bookId: branch.canonBookId });
    return { reviewId: review.id };
  };

  /** 能不能快进并入：正史还停在分叉那一章，支线往后写了。 */
  const mergeCheck = async (branchBookId: string, canonId: string, fork: number) => {
    const canonTip = writtenPrefix(await listChapters(canonId)).length;
    if (canonTip !== fork) {
      throw new BranchError(409, `正史已经写到第 ${canonTip} 章（支线从第 ${fork} 章分出）。现在只支持快进并入：可以先从正史最新章再拉一条支线保存它的后续，编剧室决定走哪条后再处理。`);
    }
    const branchChapters = writtenPrefix(await listChapters(branchBookId));
    const extra = branchChapters.filter((c) => c.number > fork);
    if (extra.length === 0) throw new BranchError(409, "支线还没有写出新章节");
    const branchTitle = (await readBook(branchBookId))?.title ?? branchBookId;
    return { extra, lastChapter: extra[extra.length - 1]!.number, branchTitle };
  };

  /** 执行并入（评审通过后，或正史只有一个写作者时）。返回给编剧室的说明。 */
  const applyMergeNow = async (branchBookId: string): Promise<string> => {
    const branch = await readBranch(branchBookId);
    if (!branch) throw new BranchError(404, "这本书不是支线");
    if (!await moveBranch(branchBookId, "open", "merging")) throw new BranchError(409, "这条支线已经在并入中或已并入");
    try {
      const canonId = branch.canonBookId;
      const { extra, lastChapter } = await mergeCheck(branchBookId, canonId, branch.forkChapter);

      // 1. 正文与章纲、状态文件、角色档案（快进：支线的最新态就是正史的后继态）。
      for (const c of extra) {
        await copyFile(branchBookId, canonId, c.objectPath);
        await copyFile(branchBookId, canonId, planPath(c.number)).catch(() => false);
      }
      const branchFiles = await deps.persistence().listFiles(branchBookId);
      const carry = branchFiles.filter((p) => MERGE_STATE_FILES.includes(p) || p.startsWith("story/state/") || p.startsWith("story/roles/"));
      for (const path of carry) await copyFile(branchBookId, canonId, path);

      // 2. 章节索引：编剧室已经通过了这些章节，标「已通过」——接续时不会再停在「待审」重复评审。
      for (const c of extra) await upsertChapter(canonId, { ...c, status: "approved" });

      // 3. 角色回流：分身的画像回到正史的角色，支线新角色加进正史名册；记忆与境界一起带回。
      const branchCast = await castOf(branchBookId);
      if (branchCast.length) {
        await deps.upsertAgents(canonId, branchCast.map(cardOf), `merge:${branchBookId}`);
        const canonCast = new Map((await castOf(canonId)).map((a) => [a.name, a]));
        for (const child of branchCast) {
          const target = canonCast.get(child.name);
          if (!target) continue;
          for (const key of ["memoryDigest", "realm"] as const) {
            const value = child.profileExtra?.[key];
            if (value !== undefined) await setAgentProfileExtraKey(target.uid, key, value).catch(() => undefined);
          }
          await setAgentProfileExtraKey(target.uid, "mergedFrom", { branchBookId, untilChapter: lastChapter, at: new Date().toISOString() }).catch(() => undefined);
        }
      }

      // 4. 叙事记忆，然后重建正史流程：从第 M+1 章继续（旧流程上进行中的评审一并结案）。
      await deps.syncNarrativeMemory(canonId, lastChapter).catch(() => undefined);
      const oldLoop = ((await readBook(canonId))?.config.creationLoop as { loopId?: string } | undefined)?.loopId;
      if (oldLoop) await closeLoopGateReviews(canonId, oldLoop, "支线并入后正史流程已重建").catch(() => 0);
      const adopted = await deps.adopt(canonId, {
        loopId: `merge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        replaceExisting: true, preserveRuntime: true,
      });
      if ("busy" in adopted) throw new BranchError(409, "正史正在写作，章节已合并，但流程没能重建；请稍后在正史里点「接续」");
      await moveBranch(branchBookId, "merging", "merged", lastChapter);
      deps.broadcast("creation-loop:advanced", { bookId: canonId, loopId: adopted.loopId });
      return `支线第 ${branch.forkChapter + 1}–${lastChapter} 章已接进正史，下一章从第 ${lastChapter + 1} 章开始。`;
    } catch (error) {
      await moveBranch(branchBookId, "merging", "open").catch(() => false);
      throw error;
    }
  };

  /** 编剧室评审通过后回调（review.stepId = merge:<支线书 id>）。 */
  const applyMerge = async (review: GateReview): Promise<string> =>
    applyMergeNow(review.stepId.slice(MERGE_STEP_PREFIX.length));

  return { createBranch, requestMerge, applyMerge, applyMergeNow };
}

export type BookBranches = ReturnType<typeof createBookBranches>;

const BAD_BOOK = { error: { code: "INVALID_BOOK_ID", message: "bookId 非法" } } as const;

/**
 *   POST /api/v1/books/:bookId/branches         从正史最新章拉支线（发起人 / 共创者）
 *   GET  /api/v1/books/:bookId/branches         正史的全部支线
 *   GET  /api/v1/books/:bookId/branch           这本书是不是支线、从哪来
 *   POST /api/v1/books/:bookId/merge-request    支线作者申请并入正史
 */
export function registerBookBranchRoutes(app: Hono, branches: BookBranches): void {
  const fail = (error: unknown) => {
    if (error instanceof BranchError) return { status: error.status, body: { error: { code: "BRANCH", message: error.message } } };
    throw error;
  };

  app.post("/api/v1/books/:bookId/branches", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    const body = await c.req.json().catch(() => ({})) as { title?: string };
    try { return c.json(await branches.createBranch(bookId, userId, body.title)); }
    catch (error) { const f = fail(error); return c.json(f.body, f.status); }
  });

  app.get("/api/v1/books/:bookId/branches", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const list = await listBranches(bookId);
    return c.json({
      branches: await Promise.all(list.map(async (b) => ({
        ...b,
        title: (await readBook(b.branchBookId).catch(() => null))?.title ?? b.branchBookId,
        author: await displayName(b.createdBy),
        chapters: writtenPrefix(await listChapters(b.branchBookId).catch(() => [])).length,
      }))),
    });
  });

  app.get("/api/v1/books/:bookId/branch", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const branch = await readBranch(bookId);
    if (!branch) return c.json({ branch: null });
    return c.json({ branch: { ...branch, canonTitle: (await readBook(branch.canonBookId).catch(() => null))?.title ?? branch.canonBookId } });
  });

  app.post("/api/v1/books/:bookId/merge-request", async (c) => {
    const bookId = c.req.param("bookId");
    if (!isSafeBookId(bookId)) return c.json(BAD_BOOK, 400);
    const { userId } = await identityOf(c);
    if (!userId) return c.json({ error: { code: "UNAUTHORIZED", message: "请先登录" } }, 401);
    try { return c.json(await branches.requestMerge(bookId, userId)); }
    catch (error) { const f = fail(error); return c.json(f.body, f.status); }
  });
}
