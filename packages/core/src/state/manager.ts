import { open, mkdir as realMkdir } from "./book-fs.js";
import * as realFsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
/*
 * 书内的读写一律走门面：形状还是 fs，底下是 PG + 对象存储。
 * `books/<id>/` 这条磁盘链路整体删掉了——本机盘不再是书稿的存放处。
 * （写锁的 `open` 例外：那是本机进程互斥用的句柄，不是书的内容。
 *   跨实例的锁在 PG 上，见 setBookLockBackend。）
 */
import { createBookFs, type BookFs } from "./book-fs.js";
import { randomUUID, createHash } from "node:crypto";
import { join, resolve, dirname, basename } from "node:path";
import type { BookConfig } from "../models/book.js";
import type { ChapterMeta } from "../models/chapter.js";
import { getBookPersistence, type BookPersistence, hasBookPersistence } from "./book-persistence.js";
import { bootstrapStructuredStateFromMarkdown, resolveDurableStoryProgress } from "./state-bootstrap.js";

const BOOK_LOCK_HEARTBEAT_MS = 30_000;
const BOOK_LOCK_LEASE_MS = 3 * 60_000;
const BOOK_LOCK_RELEASE_RETRIES = 4;

interface BookLockMetadata {
  readonly version: 1;
  readonly pid: number;
  readonly token: string;
  readonly startedAt: number;
  heartbeatAt: number;
}

interface ProcessBookLock {
  readonly metadata: BookLockMetadata;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  heartbeatTask?: Promise<void>;
}

// Studio creates a PipelineRunner per request. Lock ownership therefore has to
// be shared by every StateManager in this process, not stored on one instance.
const processBookLocks = new Map<string, ProcessBookLock>();

import { acquireDistributedBookLock, type BookLockLease } from "./book-lock-port.js";

export class BookWriteLockError extends Error {
  readonly code = "BOOK_BUSY";

  constructor(
    readonly bookId: string,
    readonly lockPath: string,
    lockData?: string,
  ) {
    super(
      `Book "${bookId}" is locked by an active Skoob write${lockData ? ` (${lockData})` : ""}. ` +
      "Wait for it to finish or stop the running task, then retry. Stale locks are recovered automatically.",
    );
    this.name = "BookWriteLockError";
  }
}

export class StateManager {
  /**
   * 本进程已从对象存储拉过哪些书。
   *
   * 只是省掉重复拉取的备忘，不是缓存有效性判据——真正需要保证「拿到的是
   * 最新版」的时刻只有一个：拿到写锁的那一刻（那时会 force 重拉）。
   */
  private readonly materializedBooks = new Set<string>();

  /**
   * 书内文件的读写口。见 book-fs.ts。
   *
   * 公开是给 PipelineRunner 用的：它也写这本书，必须走同一个口。
   * 两边各建一个的话，「路径怎么切成 bookId + 键」就有了两份实现。
   */
  private bookFs: BookFs | undefined;

  get fs(): BookFs {
    // 懒建：projectRoot 是构造参数属性，字段初始化器里还读不到它。
    this.bookFs ??= createBookFs(join(this.projectRoot, "books"));
    return this.bookFs;
  }

  constructor(private readonly projectRoot: string) {}

  /**
   * 书存在哪。
   *
   * 只有一个答案：宿主接上的那个（生产 = PG + 对象存储，用例 = 进程内内存）。
   * 原来还有一条「没接就退回本机 books/ 目录」的回落——那正是磁盘这条链路的
   * 入口：忘了调 setBookPersistence 不会报错，书静静地只落在本机，
   * 换台机器什么都没有。回落删掉，没接就是内存，语义诚实。
   */
  private books(): BookPersistence {
    return getBookPersistence();
  }

  private static defaultAuthorIntent(language: "zh" | "en"): string {
    return language === "zh"
      ? "# 作者意图\n\n（在这里描述这本书的长期创作方向。）\n"
      : "# Author Intent\n\n(Describe the long-horizon vision for this book here.)\n";
  }

  private static defaultCurrentFocus(language: "zh" | "en"): string {
    return language === "zh"
      ? "# 当前聚焦\n\n## 当前重点\n\n（描述接下来 1-3 章最需要优先推进的内容。）\n"
      : "# Current Focus\n\n## Active Focus\n\n(Describe what the next 1-3 chapters should prioritize.)\n";
  }

  async ensureControlDocuments(bookId: string, authorIntent?: string): Promise<void> {
    const language = await this.resolveControlDocumentLanguage(bookId);
    await this.ensureControlDocumentsAt(this.bookDir(bookId), language, authorIntent);
  }

  async ensureControlDocumentsAt(
    bookDir: string,
    language: "zh" | "en",
    authorIntent?: string,
  ): Promise<void> {
    const storyDir = join(bookDir, "story");
    const runtimeDir = join(storyDir, "runtime");
    const outlineDir = join(storyDir, "outline");
    const rolesMajorDir = join(storyDir, "roles", "主要角色");
    const rolesMinorDir = join(storyDir, "roles", "次要角色");

    await this.fs.mkdir(storyDir, { recursive: true });
    await this.fs.mkdir(runtimeDir, { recursive: true });
    await this.fs.mkdir(outlineDir, { recursive: true });
    await this.fs.mkdir(rolesMajorDir, { recursive: true });
    await this.fs.mkdir(rolesMinorDir, { recursive: true });

    await this.writeIfMissing(
      join(storyDir, "author_intent.md"),
      authorIntent?.trim()
        ? authorIntent.trimEnd() + "\n"
        : StateManager.defaultAuthorIntent(language),
    );

    await this.writeIfMissing(
      join(storyDir, "current_focus.md"),
      StateManager.defaultCurrentFocus(language),
    );

    // Ensure style_guide includes writing methodology even without reference text
    const styleGuidePath = join(storyDir, "style_guide.md");
    try {
      const existing = await this.fs.readFile(styleGuidePath, "utf-8");
      if (!existing.includes("写作方法论") && !existing.includes("Writing Methodology")) {
        const { buildWritingMethodologySection } = await import("../utils/writing-methodology.js");
        await this.fs.writeFile(styleGuidePath, `${existing}\n\n${buildWritingMethodologySection(language)}`, "utf-8");
      }
    } catch {
      const { buildWritingMethodologySection } = await import("../utils/writing-methodology.js");
      await this.fs.writeFile(styleGuidePath, buildWritingMethodologySection(language), "utf-8");
    }
  }

  async loadControlDocuments(bookId: string): Promise<{
    authorIntent: string;
    currentFocus: string;
    runtimeDir: string;
  }> {
    await this.ensureControlDocuments(bookId);

    const storyDir = join(this.bookDir(bookId), "story");
    const runtimeDir = join(storyDir, "runtime");
    const [authorIntent, currentFocus] = await Promise.all([
      this.fs.readFile(join(storyDir, "author_intent.md"), "utf-8"),
      this.fs.readFile(join(storyDir, "current_focus.md"), "utf-8"),
    ]);

    return { authorIntent, currentFocus, runtimeDir };
  }

  private async resolveControlDocumentLanguage(bookId: string): Promise<"zh" | "en"> {
    try {
      const parsed = (await this.books().loadBook(bookId)) as { language?: unknown } | null;
      return parsed?.language === "zh" ? "zh" : "en";
    } catch {
      return "en";
    }
  }

  async acquireBookLock(bookId: string): Promise<() => Promise<void>> {
    /*
     * 先拿**跨机器**的锁，再拿本机文件锁。
     *
     * 顺序不能反：文件锁只在这台机器上有意义，先拿到它并不能阻止另一台
     * 机器同时开工。两层都要，是因为它们挡的不是同一件事——
     * 分布式锁挡「别的实例」，文件锁挡「同一台机器上的另一个进程」
     * （那条路径已经带心跳与陈旧回收，久经使用，不动它）。
     */
    const distributed = await acquireDistributedBookLock(bookId);
    if (!distributed) {
      throw new BookWriteLockError(bookId, `pg:book_write_lock/${bookId}`, "held by another instance");
    }

    try {
      const release = await this.acquireLocalBookLock(bookId, distributed);
      /*
       * 拿到锁之后、动手之前重拉一次。
       *
       * 上一个写这本书的可能是**另一个实例**：它写完同步到了对象存储，
       * 而我们本地那份还停在更早的状态。不重拉就会基于旧内容往下写，
       * 把别人的章节覆盖掉。
       */
      await this.materializeBookFiles(bookId, true).catch(() => undefined);
      return release;
    } catch (error) {
      // 本机锁没拿到就得把分布式锁还回去，否则这本书会被锁死到租约过期。
      await distributed.release().catch(() => undefined);
      throw error;
    }
  }

  private async acquireLocalBookLock(
    bookId: string,
    distributed: BookLockLease,
  ): Promise<() => Promise<void>> {
    /*
     * 锁文件放**系统临时目录**，不放书里。
     *
     * 它是本机进程互斥用的句柄（跨实例的锁在 PG 上，见 setBookLockBackend），
     * 不是书的内容——书稿已经不落盘了，往一个不存在的目录里 open 只会 ENOENT。
     * 路径按 projectRoot 摘要区分：同一台机器上跑两个项目根不该互相锁。
     */
    const lockDir = join(tmpdir(), "skoob-book-locks", createHash("sha256").update(this.projectRoot).digest("hex").slice(0, 12));
    await realMkdir(lockDir, { recursive: true });
    const lockPath = join(lockDir, `${encodeURIComponent(bookId)}.write.lock`);
    const lockKey = this.normalizeLockKey(lockPath);
    const existingOwner = processBookLocks.get(lockKey);
    if (existingOwner) {
      throw new BookWriteLockError(bookId, lockPath, this.describeLock(existingOwner.metadata));
    }

    const now = Date.now();
    const owner: ProcessBookLock = {
      metadata: {
        version: 1,
        pid: process.pid,
        token: randomUUID(),
        startedAt: now,
        heartbeatAt: now,
      },
    };
    // Reserve synchronously before the first filesystem await so two
    // StateManager instances in this process cannot race through EEXIST and
    // mistake the other one's live file for a stale same-process lock.
    processBookLocks.set(lockKey, owner);

    try {
      let acquired = false;
      for (let attempt = 0; attempt < 4 && !acquired; attempt++) {
        try {
          await this.createLockFile(lockPath, owner.metadata);
          acquired = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "EEXIST") {
            throw error;
          }

          let snapshot: Awaited<ReturnType<StateManager["readLockSnapshot"]>>;
          try {
            snapshot = await this.readLockSnapshot(lockPath);
          } catch (snapshotError) {
            if ((snapshotError as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
              continue;
            }
            throw snapshotError;
          }
          if (!this.isStaleLock(snapshot.metadata, snapshot.mtimeMs)) {
            throw new BookWriteLockError(bookId, lockPath, snapshot.raw);
          }
          await this.removeStaleLock(lockPath, snapshot.raw);
        }
      }

      if (!acquired) {
        throw new BookWriteLockError(bookId, lockPath);
      }

      this.startLockHeartbeat(lockPath, lockKey, owner);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        if (owner.heartbeatTimer) clearInterval(owner.heartbeatTimer);
        await owner.heartbeatTask;
        if (processBookLocks.get(lockKey)?.metadata.token === owner.metadata.token) {
          processBookLocks.delete(lockKey);
        }
        try {
          const snapshot = await this.readLockSnapshot(lockPath);
          if (snapshot.metadata?.token === owner.metadata.token) {
            await this.unlinkWithRetry(lockPath);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            console.warn(`[skoob] Failed to release book lock ${lockPath}: ${String(error)}`);
          }
        } finally {
          /*
           * 收工前把这次写出来的东西全部同步上去。
           *
           * 挂在这里而不是只挂在「写索引」那一处：改设定、跑审计这类不写
           * 章节的操作也会产出文件，索引不动就永远同步不上去。释放锁是
           * 「这次写作结束」的确定时刻，一次收口最省心。
           *
           * 放在还锁**之前**：下一个拿到锁的实例会重拉一次，那时内容必须
           * 已经在对象存储里，否则它基于旧内容接着写。
           */
          await this.syncBookObjects(bookId, this.bookDir(bookId)).catch((error: unknown) => {
            console.warn(`[skoob] 收工同步失败（${bookId}）：${String(error)}`);
          });
          // 分布式锁**一定要还**，哪怕上面出了岔子——
          // 不还的话这本书要被锁到租约过期（3 分钟）才有人能接手。
          await distributed.release().catch(() => undefined);
        }
      };
    } catch (error) {
      if (processBookLocks.get(lockKey)?.metadata.token === owner.metadata.token) {
        processBookLocks.delete(lockKey);
      }
      throw error;
    }
  }

  private normalizeLockKey(lockPath: string): string {
    const absolute = resolve(lockPath);
    return process.platform === "win32" ? absolute.toLowerCase() : absolute;
  }

  private serializeLock(metadata: BookLockMetadata): string {
    return JSON.stringify(metadata);
  }

  private describeLock(metadata: BookLockMetadata): string {
    return `pid:${metadata.pid} started:${new Date(metadata.startedAt).toISOString()}`;
  }

  private async createLockFile(lockPath: string, metadata: BookLockMetadata): Promise<void> {
    const handle = await open(lockPath, "wx");
    try {
      await handle.writeFile(this.serializeLock(metadata), "utf-8");
    } catch (error) {
      await handle.close().catch(() => undefined);
      await this.unlinkWithRetry(lockPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
  }

  private parseLockMetadata(lockData: string): Partial<BookLockMetadata> | undefined {
    try {
      const parsed = JSON.parse(lockData) as Record<string, unknown>;
      const pid = typeof parsed.pid === "number" ? parsed.pid : undefined;
      const startedAt = typeof parsed.startedAt === "number" ? parsed.startedAt : undefined;
      const heartbeatAt = typeof parsed.heartbeatAt === "number" ? parsed.heartbeatAt : startedAt;
      return {
        ...(parsed.version === 1 ? { version: 1 as const } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(typeof parsed.token === "string" ? { token: parsed.token } : {}),
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(heartbeatAt !== undefined ? { heartbeatAt } : {}),
      };
    } catch {
      const pid = this.extractLockPid(lockData);
      const timestampMatch = lockData.match(/ts:(\d+)/);
      const startedAt = timestampMatch ? Number.parseInt(timestampMatch[1] ?? "", 10) : undefined;
      if (pid === undefined && startedAt === undefined) return undefined;
      return {
        ...(pid !== undefined ? { pid } : {}),
        ...(Number.isFinite(startedAt) ? { startedAt, heartbeatAt: startedAt } : {}),
      };
    }
  }

  private async readLockSnapshot(lockPath: string): Promise<{
    readonly raw: string;
    readonly metadata?: Partial<BookLockMetadata>;
    readonly mtimeMs: number;
  }> {
    const [raw, lockStat] = await Promise.all([
      this.fs.readFile(lockPath, "utf-8"),
      this.fs.stat(lockPath),
    ]);
    return { raw, metadata: this.parseLockMetadata(raw), mtimeMs: lockStat.mtimeMs };
  }

  private isStaleLock(metadata: Partial<BookLockMetadata> | undefined, mtimeMs: number): boolean {
    if (metadata?.pid === process.pid) {
      // No processBookLocks owner existed before this acquisition reserved its
      // slot, so a same-pid file here can only be orphaned from an older task.
      return true;
    }
    if (metadata?.pid !== undefined && !this.isProcessAlive(metadata.pid)) {
      return true;
    }
    const heartbeatAt = metadata?.heartbeatAt ?? mtimeMs;
    const hasLeaseMetadata = metadata?.version === 1 && typeof metadata.token === "string";
    return hasLeaseMetadata && Date.now() - heartbeatAt > BOOK_LOCK_LEASE_MS;
  }

  private async removeStaleLock(lockPath: string, expectedRaw: string): Promise<void> {
    const currentRaw = await this.fs.readFile(lockPath, "utf-8").catch(() => undefined);
    if (currentRaw === undefined) return;
    if (currentRaw !== expectedRaw) {
      return;
    }
    await this.unlinkWithRetry(lockPath);
  }

  private startLockHeartbeat(lockPath: string, lockKey: string, owner: ProcessBookLock): void {
    const refresh = async () => {
      if (processBookLocks.get(lockKey)?.metadata.token !== owner.metadata.token) return;
      const handle = await open(lockPath, "r+");
      try {
        const currentRaw = await handle.readFile("utf-8");
        if (this.parseLockMetadata(currentRaw)?.token !== owner.metadata.token) return;
        owner.metadata.heartbeatAt = Date.now();
        const serialized = Buffer.from(this.serializeLock(owner.metadata), "utf-8");
        await handle.write(serialized, 0, serialized.length, 0);
        await handle.truncate(serialized.length);
      } finally {
        await handle.close();
      }
    };
    owner.heartbeatTimer = setInterval(() => {
      if (owner.heartbeatTask) return;
      const task = refresh()
        .catch((error) => {
          console.warn(`[skoob] Failed to refresh book lock ${lockPath}: ${String(error)}`);
        })
        .finally(() => {
          if (owner.heartbeatTask === task) owner.heartbeatTask = undefined;
        });
      owner.heartbeatTask = task;
    }, BOOK_LOCK_HEARTBEAT_MS);
    owner.heartbeatTimer.unref?.();
  }

  private async unlinkWithRetry(lockPath: string): Promise<void> {
    for (let attempt = 0; attempt < BOOK_LOCK_RELEASE_RETRIES; attempt++) {
      try {
        await this.fs.unlink(lockPath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") return;
        const retryable = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (!retryable || attempt === BOOK_LOCK_RELEASE_RETRIES - 1) throw error;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (attempt + 1)));
      }
    }
  }

  private extractLockPid(lockData: string): number | undefined {
    const match = lockData.match(/pid:(\d+)/);
    if (!match) return undefined;
    const pid = Number.parseInt(match[1] ?? "", 10);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH") {
        return false;
      }
      return true;
    }
  }

  get booksDir(): string {
    return join(this.projectRoot, "books");
  }

  bookDir(bookId: string): string {
    return join(this.booksDir, bookId);
  }

  stateDir(bookId: string): string {
    return join(this.bookDir(bookId), "story", "state");
  }

  async loadProjectConfig(): Promise<Record<string, unknown>> {
    const configPath = join(this.projectRoot, "skoob.json");
    const raw = await this.fs.readFile(configPath, "utf-8");
    return JSON.parse(raw);
  }

  async saveProjectConfig(config: Record<string, unknown>): Promise<void> {
    const configPath = join(this.projectRoot, "skoob.json");
    await this.fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf-8");
  }

  /**
   * 读书配置。**数据库是唯一真相源**。
   *
   * 本地 `books/<id>/book.json` 只是物化副本：读不到就从库里补写一份，
   * 库里也没有才算这本书不存在。以前反过来——磁盘是真相源、库里什么都没有，
   * 换台机器书就没了。
   */
  async loadBookConfig(bookId: string): Promise<BookConfig> {
    const stored = await this.books().loadBook(bookId);
    if (!stored) throw new Error(`Book not found: ${bookId}`);
    // 顺手物化一份：智能体生成时要读一堆书内文件，让它们照常读本地。
    await this.materializeBookConfig(bookId, stored).catch((e: unknown) => console.error('[PROBE-materialize]', e));
    // 冷启动（换机器/换容器/清了磁盘）时把正文与设定拉回来，否则读到空目录。
    await this.materializeBookFiles(bookId).catch(() => undefined);
    return stored;
  }

  /**
   * 写书配置：**先落库**，再物化到本地。
   *
   * 顺序不能反。落库失败就该抛——写本地成功、落库失败等于用户以为存住了，
   * 其实换台机器什么都没有。
   */
  async saveBookConfig(bookId: string, config: BookConfig): Promise<void> {
    // The selected book key is authoritative; a title-derived draft id must not
    // send persistence to another book while materialization uses this one.
    const stored = { ...config, id: bookId };
    await this.books().saveBook(stored);
    await this.materializeBookConfig(bookId, stored).catch((e: unknown) => console.error("[PROBE-mat]", e));
  }

  /**
   * 按目录写 book.json —— **只是物化本地副本**，不是持久化。
   *
   * 保留它是因为智能体与流水线在生成过程中会读本地文件（每章要读世界观、
   * 大纲、角色卡、当前状态十几个），全走网络会让生成明显变慢。
   * 但它不再是真相源：本地整个删掉，从库里能重建。
   */
  /**
   * 按目录键写书配置 → **直接落 PG book 表**（键 = 目录名；暂存目录即暂存 id）。
   * 不再有"book.json 文件"——路径只是历史键名，这里显式按库的键写入。
   */
  async saveBookConfigAt(bookDir: string, config: BookConfig): Promise<void> {
    await this.books().saveBook({ ...config, id: basename(bookDir) } as BookConfig);
  }

  /** 按目录键读书配置；没有返回 null。 */
  async readBookConfigAt(bookDir: string): Promise<BookConfig | null> {
    return (await this.books().loadBook(basename(bookDir)).catch(() => null)) ?? null;
  }

  /** 这本书的配置在不在库里（暂存目录同样适用）。 */
  async hasBookConfigAt(bookDir: string): Promise<boolean> {
    return (await this.readBookConfigAt(bookDir)) !== null;
  }

  /**
   * 把本地章节正文同步进对象存储的**当前版本**前缀。
   *
   * 只传内容变了的：整本重传对 500 章的书是每写一章传 500 个文件。
   * 变没变按内容摘要判断，摘要记在持久化层（book_chapter.content_sha256）。
   *
   * 与书稿快照（manuscripts/）的分工：那是按时间戳的整本副本，用来回滚；
   * 这里是「第 N 章现在长什么样」，可直接寻址——正文是平台最该能直接取到的
   * 东西，不该先列一遍快照找最新时间戳。
   */
  private async syncBookObjects(bookId: string, bookDir: string): Promise<void> {
    const persistence = this.books();
    const digestOf = (text: string): string =>
      createHash("sha256").update(text, "utf-8").digest("hex");

    /* ① 正文：按 book_chapter.content_sha256 判断变没变，只传变了的。 */
    const chaptersDir = join(bookDir, "chapters");
    const chapterFiles = (await this.fs.readdir(chaptersDir).catch(() => []))
      .filter((name) => name.endsWith(".md"));
    const known = new Map(
      (await persistence.listChapters(bookId).catch(() => []))
        .map((row) => [row.meta.number, row]),
    );
    for (const name of chapterFiles) {
      const number = Number(name.slice(0, 4));
      if (!Number.isInteger(number)) continue;
      const content = await this.fs.readFile(join(chaptersDir, name), "utf-8").catch(() => null);
      if (content === null) continue;
      const digest = digestOf(content);
      const row = known.get(number);
      if (row?.contentSha256 === digest) continue;   // 没变，不传
      const relPath = `chapters/${name}`;
      await persistence.putFile(bookId, relPath, content);
      if (row) {
        await persistence.saveChapters(bookId, [...known.values()].map((r) => (
          r.meta.number === number ? { ...r, objectPath: relPath, contentSha256: digest } : r
        )));
        known.set(number, { ...row, objectPath: relPath, contentSha256: digest });
      }
    }

    /*
     * ② 设定文档：世界观、大纲、卷纲、角色卡、伏笔池……
     *
     * 它们和正文一样是**写出来就没法重建**的东西，此前只在本地。
     * 跳过 runtime/（每章的上下文 trace，可重跑）、snapshots/（本地历史）、
     * state/ 与 memory.db（派生索引，从 markdown 重建）——那些是中间物，
     * 存一遍是白花钱。
     */
    const skipDirs = new Set(["runtime", "snapshots", "state", "tianyan"]);
    const storyRoot = join(bookDir, "story");
    const walk = async (rel: string): Promise<void> => {
      const entries = await this.fs.readdirTypes(join(storyRoot, rel)).catch(() => []);
      for (const entry of entries) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) await walk(child);
          continue;
        }
        if (!entry.name.endsWith(".md") && !entry.name.endsWith(".json")) continue;
        const content = await this.fs.readFile(join(storyRoot, child), "utf-8").catch(() => null);
        if (content === null) continue;
        const relPath = `story/${child}`;
        // 内容没变就不传：一本书的设定文档十几个，每写一章全传一遍是浪费。
        const existing = await persistence.readFile(bookId, relPath).catch(() => null);
        if (existing !== null && digestOf(existing) === digestOf(content)) continue;
        await persistence.putFile(bookId, relPath, content);
      }
    };
    await walk("");
  }

  private async materializeBookConfig(bookId: string, config: BookConfig): Promise<void> {
    // 接了真相源（PG + 对象存储）就不再写本机副本（2026-09-24）：所有书稿读写已统一走门面，
    // 本机那份没有读者，只会过期、跟真相源各说各话。没接（本地开发/单测）照旧落盘。
    if (hasBookPersistence()) return;
    // 本地 book.json 只是**引擎读缓存**（流水线按文件读，真 fs 直写不经门面）；
    // 真相在 PG book 表（saveBookConfig/saveBookConfigAt 落库）。
    const target = join(this.bookDir(bookId), "book.json");
    await realFsPromises.mkdir(dirname(target), { recursive: true });
    await realFsPromises.writeFile(target, JSON.stringify(config, null, 2), "utf-8");
  }

  /**
   * 把这本书的正文与设定从对象存储拉回本地。
   *
   * ── 本地盘是缓存，不是真相 ──
   *
   * 真相是 PG（书的配置、章节登记）+ 对象存储（正文与设定的内容）。本地那份
   * 存在只为一件事：**流水线要按文件读**。每轮对话 context-transform 要读全部
   * story/*.md（实测 21 个），每个都走一次对象存储是 20 倍的往返；而且
   * book.json 有 60 多处读改写，对象存储没有 compare-and-swap，并发就是丢更新。
   *
   * 所以不是「要不要本地」，而是「本地必须能重建」——换台机器、换个容器、
   * 清空磁盘之后照样跑得起来。从前缺的就是这一步：内容一直在往 MinIO 同步
   * （syncBookObjects），却没有任何路径把它拉回来，于是第二个实例看到的是空目录。
   *
   * @param force 强制重拉。拿到写锁时用——上一次写这本书的可能是别的实例。
   */
  async materializeBookFiles(bookId: string, force = false): Promise<void> {
    // 同上：接了真相源就不再把对象存储拉成本机副本。以前「本地有就不覆盖」，
    // 一旦拉过，之后的修订/编辑永远同步不下来，读本机盘的地方看到的都是旧版（2026-09-24）。
    if (hasBookPersistence()) return;
    if (!force && this.materializedBooks.has(bookId)) return;
    const persistence = this.books();

    const objects = await persistence.listFiles(bookId).catch(() => []);
    if (objects.length === 0) {
      // 没有远端副本：要么是刚建的新书，要么没配对象存储。本地怎样就怎样。
      this.materializedBooks.add(bookId);
      return;
    }

    const bookDir = this.bookDir(bookId);
    for (const relPath of objects) {
      const target = join(bookDir, relPath);
      /*
       * 已存在就不覆盖（force 也一样）。
       *
       * 本地那份可能比远端新——同步是「写完之后」发生的，进程被杀时会留下
       * 一个只在本地的最新版本。覆盖它就是拿旧内容盖掉新内容，而这类丢失
       * 事后完全查不出来。真正防并发写的是书锁，不是这里。
       *
       * 存在性检查与写入都必须走**真实磁盘**：这个函数的职责就是把远端
       * 内容物化成本地副本，走门面会被路由回持久层——查的是远端自己，
       * 写的也是远端，本地副本永远出不来。
       */
      try {
        await realFsPromises.access(target);
        continue;
      } catch {
        // 本地没有：拉。
      }
      const content = await persistence.readFile(bookId, relPath).catch(() => null);
      if (content === null) continue;
      await realFsPromises.mkdir(dirname(target), { recursive: true });
      await realFsPromises.writeFile(target, content, "utf-8");
    }
    this.materializedBooks.add(bookId);
  }

  async ensureRuntimeState(bookId: string, fallbackChapter = 0): Promise<void> {
    await bootstrapStructuredStateFromMarkdown({
      bookDir: this.bookDir(bookId),
      fallbackChapter,
    });
  }

  /**
   * 书列表来自数据库。
   *
   * 原来是扫 `books/` 目录、逐个 stat book.json —— 作品库要列出 N 本书就得
   * 摸 N 次磁盘，而且**换台机器就是空的**。
   */
  async listBooks(): Promise<ReadonlyArray<string>> {
    return this.books().listBooks();
  }

  async getNextChapterNumber(bookId: string): Promise<number> {
    const durableChapter = await resolveDurableStoryProgress({
      bookDir: this.bookDir(bookId),
    });
    // Ensure structured state is bootstrapped (side-effect: creates missing
    // JSON files), but do NOT trust its chapter number for progress — only
    // the contiguous durable artifact chain is authoritative.
    await bootstrapStructuredStateFromMarkdown({
      bookDir: this.bookDir(bookId),
      fallbackChapter: durableChapter,
    });
    return durableChapter + 1;
  }

  async getPersistedChapterCount(bookId: string): Promise<number> {
    const chaptersDir = join(this.bookDir(bookId), "chapters");
    const chapterNumbers = new Set<number>();

    try {
      const files = await this.fs.readdir(chaptersDir);
      for (const file of files) {
        const match = file.match(/^(\d+)_.*\.md$/);
        if (!match) continue;
        chapterNumbers.add(parseInt(match[1]!, 10));
      }
    } catch {
      return 0;
    }

    return chapterNumbers.size;
  }

  /**
   * 章节索引来自数据库。
   *
   * 库里为空时才回落「扫本地章节文件重建」——那是给**刚从别处拿到一份本地
   * 副本、还没入库**的情况留的一条恢复路，不是常规读取路径。
   */
  async loadChapterIndex(bookId: string): Promise<ReadonlyArray<ChapterMeta>> {
    const stored = await this.books().listChapters(bookId).catch(() => []);
    if (stored.length > 0) return stored.map((row) => row.meta);
    const rebuilt = await this.rebuildChapterIndexFromFiles(bookId);
    return rebuilt.length > 0 ? rebuilt : [];
  }

  private async rebuildChapterIndexFromFiles(bookId: string): Promise<ReadonlyArray<ChapterMeta>> {
    return this.rebuildChapterIndexFromFilesAt(this.bookDir(bookId));
  }

  private async rebuildChapterIndexFromFilesAt(bookDir: string): Promise<ReadonlyArray<ChapterMeta>> {
    const chaptersDir = join(bookDir, "chapters");
    let files: string[];
    try {
      files = await this.fs.readdir(chaptersDir);
    } catch {
      return [];
    }

    const rows = await Promise.all(files.flatMap(async (file) => {
      const match = file.match(/^(\d+)[_-]?(.*?)\.md$/);
      if (!match) return [];
      const number = parseInt(match[1]!, 10);
      if (!Number.isFinite(number) || number <= 0) return [];
      const filePath = join(chaptersDir, file);
      const [metadata, content] = await Promise.all([
        this.fs.stat(filePath).catch(() => null),
        this.fs.readFile(filePath, "utf-8").catch(() => ""),
      ]);
      const timestamp = (metadata?.mtime ?? new Date()).toISOString();
      const rawTitle = match[2]?.replace(/^_+/, "").replace(/_/g, " ").trim();
      return [{
        number,
        title: rawTitle || `第${number}章`,
        status: "ready-for-review" as const,
        wordCount: content.replace(/\s+/g, "").length,
        createdAt: timestamp,
        updatedAt: timestamp,
        auditIssues: [],
        lengthWarnings: [],
      }];
    }));

    return rows
      .flat()
      .sort((a, b) => a.number - b.number);
  }

  /**
   * 写章节索引：**先落库**，再物化到本地。
   *
   * 与 saveBookConfig 同理，顺序不能反：写本地成功、落库失败等于用户以为
   * 存住了，其实换台机器什么都没有。
   */
  async saveChapterIndex(
    bookId: string,
    index: ReadonlyArray<ChapterMeta>,
    options: { readonly allowEmptyWithChapterFiles?: boolean } = {},
  ): Promise<void> {
    const bookDir = this.bookDir(bookId);
    const safeIndex = index.length === 0 && !options.allowEmptyWithChapterFiles
      ? await this.rebuildChapterIndexFromFilesAt(bookDir).then((r) => (r.length > 0 ? r : index))
      : index;
    await this.books().saveChapters(
      bookId,
      safeIndex.map((meta) => ({ meta, objectPath: "", contentSha256: "" })),
    );
    await this.saveChapterIndexAt(bookDir, safeIndex, { allowEmptyWithChapterFiles: true });
    /*
     * 索引和内容一起进库。
     *
     * 这里挂的是「写完章节」这条路径。但它不是唯一会产出内容的路径——改了
     * 世界观、跑了一次审计（audit_drift.md）却没写章节时，索引不动，同步
     * 也就不会发生，那些文件永远留在本地。实测这本书就有一个这样的文件。
     * 所以**释放写锁时还会再同步一次**（见 acquireBookLock），那才是
     * 「这次写作全部结束」的确定时刻。
     */
    await this.syncBookObjects(bookId, bookDir).catch(() => undefined);
  }

  /** 按目录写 index.json —— **只是物化本地副本**，理由见 saveBookConfigAt。 */
  async saveChapterIndexAt(
    bookDir: string,
    index: ReadonlyArray<ChapterMeta>,
    options: { readonly allowEmptyWithChapterFiles?: boolean } = {},
  ): Promise<void> {
    const chaptersDir = join(bookDir, "chapters");
    await this.fs.mkdir(chaptersDir, { recursive: true });
    const safeIndex = index.length === 0 && !options.allowEmptyWithChapterFiles
      ? await this.rebuildChapterIndexFromFilesAt(bookDir).then((rebuilt) => rebuilt.length > 0 ? rebuilt : index)
      : index;
    await this.fs.writeFile(
      join(chaptersDir, "index.json"),
      JSON.stringify(safeIndex, null, 2),
      "utf-8",
    );
  }

  async snapshotState(bookId: string, chapterNumber: number): Promise<void> {
    await this.snapshotStateAt(this.bookDir(bookId), chapterNumber);
  }

  async snapshotStateAt(bookDir: string, chapterNumber: number): Promise<void> {
    const storyDir = join(bookDir, "story");
    const snapshotDir = join(storyDir, "snapshots", String(chapterNumber));
    await this.fs.mkdir(snapshotDir, { recursive: true });

    const files = [
      "current_state.md", "particle_ledger.md", "pending_hooks.md",
      "chapter_summaries.md", "subplot_board.md", "emotional_arcs.md", "character_matrix.md",
    ];
    await Promise.all(
      files.map(async (f) => {
        try {
          const content = await this.fs.readFile(join(storyDir, f), "utf-8");
          await this.fs.writeFile(join(snapshotDir, f), content, "utf-8");
        } catch {
          // file doesn't exist yet
        }
      }),
    );

    const stateDir = join(bookDir, "story", "state");
    const snapshotStateDir = join(snapshotDir, "state");
    try {
      const stateFiles = await this.fs.readdir(stateDir);
      if (stateFiles.length > 0) {
        await this.fs.mkdir(snapshotStateDir, { recursive: true });
        await Promise.all(
          stateFiles.map(async (fileName) => {
            const content = await this.fs.readFile(join(stateDir, fileName), "utf-8");
            await this.fs.writeFile(join(snapshotStateDir, fileName), content, "utf-8");
          }),
        );
      }
    } catch {
      // state directory missing — skip
    }
  }

  async isCompleteBookDirectory(bookDir: string): Promise<boolean> {
    // 配置在 PG book 表；其余仍是门面键。
    if (!(await this.hasBookConfigAt(bookDir))) return false;
    const requiredSingle = [
      join(bookDir, "story", "outline", "story_frame.md"),
      join(bookDir, "story", "outline", "volume_map.md"),
      join(bookDir, "story", "book_rules.md"),
      join(bookDir, "story", "current_state.md"),
      join(bookDir, "story", "pending_hooks.md"),
      join(bookDir, "chapters", "index.json"),
    ];

    for (const requiredPath of requiredSingle) {
      try {
        await this.fs.stat(requiredPath);
      } catch (error) {
        console.log("[PROBE] missing:", requiredPath, (error as Error).message.slice(0, 90));
        return false;
      }
    }

    return true;
  }

  async restoreState(bookId: string, chapterNumber: number): Promise<boolean> {
    const storyDir = join(this.bookDir(bookId), "story");
    const snapshotDir = join(storyDir, "snapshots", String(chapterNumber));

    const files = [
      "current_state.md", "particle_ledger.md", "pending_hooks.md",
      "chapter_summaries.md", "subplot_board.md", "emotional_arcs.md", "character_matrix.md",
    ];
    try {
      // current_state.md and pending_hooks.md are required;
      // particle_ledger.md is optional (numericalSystem=false genres don't have it)
      // the rest are optional (may not exist in older snapshots)
      const requiredFiles = ["current_state.md", "pending_hooks.md"];
      const optionalFiles = files.filter((f) => !requiredFiles.includes(f));

      await Promise.all(
        requiredFiles.map(async (f) => {
          const content = await this.fs.readFile(join(snapshotDir, f), "utf-8");
          await this.fs.writeFile(join(storyDir, f), content, "utf-8");
        }),
      );

      await Promise.all(
        optionalFiles.map(async (f) => {
          const targetPath = join(storyDir, f);
          try {
            const content = await this.fs.readFile(join(snapshotDir, f), "utf-8");
            await this.fs.writeFile(targetPath, content, "utf-8");
          } catch {
            await this.fs.rm(targetPath, { force: true });
          }
        }),
      );

      const stateDir = this.stateDir(bookId);
      let restoredStructuredState = false;
      try {
        const snapshotStateDir = join(snapshotDir, "state");
        const stateFiles = await this.fs.readdir(snapshotStateDir);
        if (stateFiles.length > 0) {
          restoredStructuredState = true;
          await this.fs.mkdir(stateDir, { recursive: true });
          await Promise.all(
            stateFiles.map(async (fileName) => {
              const content = await this.fs.readFile(join(snapshotStateDir, fileName), "utf-8");
              await this.fs.writeFile(join(stateDir, fileName), content, "utf-8");
            }),
          );
        }
      } catch {
        // snapshot structured state missing — skip
      }
      if (!restoredStructuredState) {
        await this.fs.rm(stateDir, { recursive: true, force: true });
      }

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Roll back state to the snapshot at `targetChapter`, removing all chapters
   * after it and their associated files (chapter markdown, snapshots, runtime).
   * Used by review reject to undo a bad chapter and everything that followed.
   *
   * Returns the list of chapter numbers that were discarded.
   */
  async rollbackToChapter(
    bookId: string,
    targetChapter: number,
  ): Promise<ReadonlyArray<number>> {
    const restored = await this.restoreState(bookId, targetChapter);
    if (!restored) {
      throw new Error(`Cannot restore snapshot for chapter ${targetChapter} in "${bookId}"`);
    }

    const bookDir = this.bookDir(bookId);
    const chaptersDir = join(bookDir, "chapters");
    const index = await this.loadChapterIndex(bookId);

    const kept: ChapterMeta[] = [];
    const discarded: number[] = [];

    for (const entry of index) {
      if (entry.number <= targetChapter) {
        kept.push(entry);
      } else {
        discarded.push(entry.number);
      }
    }

    // Delete chapter markdown files for discarded chapters
    try {
      const files = await this.fs.readdir(chaptersDir);
      for (const file of files) {
        const match = file.match(/^(\d+)_.*\.md$/);
        if (!match) continue;
        const num = parseInt(match[1]!, 10);
        if (num > targetChapter) {
          await this.fs.unlink(join(chaptersDir, file)).catch(() => {});
        }
      }
    } catch {
      // chapters directory missing
    }

    // Delete snapshots for discarded chapters
    const snapshotsDir = join(bookDir, "story", "snapshots");
    try {
      const snapshots = await this.fs.readdir(snapshotsDir);
      for (const snap of snapshots) {
        const num = parseInt(snap, 10);
        if (Number.isFinite(num) && num > targetChapter) {
          await this.fs.rm(join(snapshotsDir, snap), { recursive: true, force: true });
        }
      }
    } catch {
      // snapshots directory missing
    }

    // Delete runtime artifacts for discarded chapters
    const runtimeDir = join(bookDir, "story", "runtime");
    try {
      const runtimeFiles = await this.fs.readdir(runtimeDir);
      for (const file of runtimeFiles) {
        const match = file.match(/^chapter-(\d+)\./);
        if (!match) continue;
        const num = parseInt(match[1]!, 10);
        if (num > targetChapter) {
          await this.fs.unlink(join(runtimeDir, file)).catch(() => {});
        }
      }
    } catch {
      // runtime directory missing
    }

    // Also check story/drafts/ for discarded chapter files
    const draftsDir = join(bookDir, "story", "drafts");
    try {
      const draftFiles = await this.fs.readdir(draftsDir);
      for (const file of draftFiles) {
        const match = file.match(/^(\d+)_.*\.md$/);
        if (!match) continue;
        const num = parseInt(match[1]!, 10);
        if (num > targetChapter) {
          await this.fs.unlink(join(draftsDir, file)).catch(() => {});
        }
      }
    } catch {
      // drafts directory missing
    }

    // Drop any persisted sqlite acceleration index so discarded chapters
    // cannot leak back into retrieval after the markdown/state rollback.
    await Promise.all([
      this.fs.rm(join(bookDir, "story", "memory.db"), { force: true }),
      this.fs.rm(join(bookDir, "story", "memory.db-shm"), { force: true }),
      this.fs.rm(join(bookDir, "story", "memory.db-wal"), { force: true }),
    ]);

    await this.saveChapterIndex(bookId, kept);
    return discarded;
  }

  private async writeIfMissing(path: string, content: string): Promise<void> {
    try {
      await this.fs.stat(path);
    } catch {
      await this.fs.writeFile(path, content, "utf-8");
    }
  }
}
