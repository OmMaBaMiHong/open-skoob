import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { assertSafeRelativePath } from "../utils/chapter-file.js";
import { MemoryScopeSchema, type MemoryScope, type MemorySource } from "@skoob/memory/contracts";
import { AgentMemoryStore } from "@skoob/memory/storage/agent-memory-store";

const SOURCE_REF_PREFIX = "book-file:";
const INTERNAL_PATH_PREFIX = ".skoob-memory/sources/sha256/";

export interface BookMemorySourceRead {
  readonly source: MemorySource;
  readonly content: Uint8Array | null;
}

export type BookMemoryObjectWriter = (path: string, bytes: Uint8Array) => Promise<void>;
export type BookMemoryObjectReader = (path: string) => Promise<Uint8Array | null>;

export function bookMemorySourceRefForPath(logicalPath: string): string {
  assertBookMemorySourcePath(logicalPath);
  return `${SOURCE_REF_PREFIX}${logicalPath}`;
}

export function bookMemoryPathFromSourceRef(sourceRef: string): string | null {
  if (!sourceRef.startsWith(SOURCE_REF_PREFIX)) return null;
  const logicalPath = sourceRef.slice(SOURCE_REF_PREFIX.length);
  assertBookMemorySourcePath(logicalPath);
  return logicalPath;
}

export function bookMemoryContentPathForHash(contentHash: string): string {
  if (!/^[a-f0-9]{64}$/u.test(contentHash)) throw new Error("BOOK_MEMORY_SOURCE_HASH_INVALID");
  return `${INTERNAL_PATH_PREFIX}${contentHash}`;
}

export function isBookMemoryInternalPath(relPath: string): boolean {
  return relPath.startsWith(INTERNAL_PATH_PREFIX);
}

/** Rejects user-addressable paths reserved for immutable source objects. */
export function assertBookMemorySourcePath(relPath: string): void {
  assertSafeRelativePath(relPath, "书内路径");
  if (isBookMemoryInternalPath(relPath)) throw new Error("BOOK_MEMORY_INTERNAL_PATH");
}

/**
 * Book files use immutable object content and a transactional PG head pointer.
 * The book owner row stays locked across object upload and pointer, event, and
 * outbox writes so book deletion cannot finish ahead of an in-flight upload.
 */
export class BookMemorySourceStore {
  constructor(private readonly memory: AgentMemoryStore) {}

  private async transaction<T>(action: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await this.memory.pool.connect();
    try {
      await db.query("BEGIN");
      const result = await action(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  }

  private bookScope(scope: MemoryScope): MemoryScope {
    const parsed = MemoryScopeSchema.parse(scope);
    if (parsed.domain !== "book") throw new Error("BOOK_MEMORY_SCOPE_REQUIRED");
    return parsed;
  }

  /** 无锁存在性/属主预检：上传**之前**拒绝缺失或非本属主的书（不白写对象存储）。 */
  private async assertBookLive(db: PoolClient, scope: MemoryScope): Promise<void> {
    const live = await db.query(
      "SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2",
      [scope.domainId, scope.ownerId],
    );
    if (!live.rowCount) throw new Error("MEMORY_SCOPE_NOT_FOUND");
  }

  /**
   * FOR SHARE 书行共享锁：与 deleteBook 的 FOR UPDATE 构成「删除等待在途
   * 上传」的串行化（防前缀清点漏掉并发上传的对象）。FOR SHARE 相互不阻塞，
   * 同书并发写不受影响——它不是拥堵元凶，保留（契约测试在案）。
   */
  private async lockBook(db: PoolClient, scope: MemoryScope): Promise<void> {
    const live = await db.query(
      "SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2 FOR SHARE",
      [scope.domainId, scope.ownerId],
    );
    if (!live.rowCount) throw new Error("MEMORY_SCOPE_NOT_FOUND");
  }

  async put(
    scope: MemoryScope,
    logicalPath: string,
    input: Uint8Array,
    writeObject: BookMemoryObjectWriter,
  ): Promise<MemorySource> {
    // 粒度按业务定（2026-10-06 拥堵治理）：自管短事务版——
    // ①无锁预检属主（上传前拒绝，不白写对象存储）；
    // ②事务外上传不可变对象（不持任何锁，失败=无痕）；
    // ③短事务写指针（纯 SQL 毫秒级）。不再持有锁跨公网 IO。
    const precheck = this.memory.pool;
    const live = await precheck.query(
      "SELECT 1 FROM book WHERE slug=$1 AND owner_user_id=$2",
      [scope.domainId, scope.ownerId],
    );
    if (!live.rowCount) throw new Error("MEMORY_SCOPE_NOT_FOUND");
    const prepared = await this.prepareSourcePut(scope, logicalPath, input, writeObject);
    return this.transaction((db) => {
      void this.assertBookLive(db, prepared.scope);
      return this.memory.recordSourceInTransaction(db, prepared.scope, {
        commandKey: randomUUID(),
        sourceRef: prepared.sourceRef,
        contentHash: prepared.contentHash,
        contentRef: prepared.contentRef,
        audit: { actorId: "book-source-adapter", reason: "persist source", policyVersion: "book-source-v1" },
      });
    });
  }

  /** 事务外准备：算哈希 + 上传不可变对象。失败不留任何 DB 痕迹。 */
  async prepareSourcePut(
    scope: MemoryScope,
    logicalPath: string,
    input: Uint8Array,
    writeObject: BookMemoryObjectWriter,
  ): Promise<{ scope: MemoryScope; sourceRef: string; contentHash: string; contentRef: string }> {
    const bookScope = this.bookScope(scope);
    const sourceRef = bookMemorySourceRefForPath(logicalPath);
    const bytes = new Uint8Array(input);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const contentRef = bookMemoryContentPathForHash(contentHash);
    await writeObject(contentRef, new Uint8Array(bytes));
    return { scope: bookScope, sourceRef, contentHash, contentRef };
  }

  /**
   * Caller owns BEGIN/COMMIT. 对象必须在调本方法**之前**已上传完成
   * （见 prepareSourcePut）——本方法只在短事务里写指针行，不做任何 IO。
   */
  async putPreparedInTransaction(
    db: PoolClient,
    prepared: { scope: MemoryScope; sourceRef: string; contentHash: string; contentRef: string },
    options: { deferIndex?: boolean } = {},
  ): Promise<MemorySource> {
    await this.assertBookLive(db, prepared.scope);
    return this.memory.recordSourceInTransaction(db, prepared.scope, {
      commandKey: randomUUID(),
      sourceRef: prepared.sourceRef,
      contentHash: prepared.contentHash,
      contentRef: prepared.contentRef,
      audit: { actorId: "book-source-adapter", reason: "persist source", policyVersion: "book-source-v1" },
    }, options);
  }

  /**
   * Caller owns BEGIN/COMMIT；**保留 FOR SHARE**（契约测试在案）：与 deleteBook
   * 的 FOR UPDATE 构成「删除等待在途上传」的串行化。FOR SHARE 相互不阻塞，
   * 同书并发写不受影响——不要把它和 withBookWrite 的 FOR UPDATE 混为一谈。
   */
  async putInTransaction(
    db: PoolClient,
    scope: MemoryScope,
    logicalPath: string,
    input: Uint8Array,
    writeObject: BookMemoryObjectWriter,
    options: { deferIndex?: boolean } = {},
  ): Promise<MemorySource> {
    const bookScope = this.bookScope(scope);
    const sourceRef = bookMemorySourceRefForPath(logicalPath);
    const bytes = new Uint8Array(input);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    const contentRef = bookMemoryContentPathForHash(contentHash);

    await this.lockBook(db, bookScope);
    await writeObject(contentRef, new Uint8Array(bytes));
    return this.memory.recordSourceInTransaction(db, bookScope, {
      commandKey: randomUUID(),
      sourceRef,
      contentHash,
      contentRef,
      audit: { actorId: "book-source-adapter", reason: "persist source", policyVersion: "book-source-v1" },
    }, options);
  }

  async read(
    scope: MemoryScope,
    logicalPath: string,
    readObject: BookMemoryObjectReader,
  ): Promise<BookMemorySourceRead | null> {
    const source = await this.memory.readSource(scope, bookMemorySourceRefForPath(logicalPath));
    if (!source) return null;
    if (source.deleted) {
      if (source.contentHash !== null || source.contentRef !== null) throw new Error("BOOK_MEMORY_SOURCE_POINTER_INVALID");
      return { source, content: null };
    }
    if (!source.contentHash || source.contentRef !== bookMemoryContentPathForHash(source.contentHash)) {
      throw new Error("BOOK_MEMORY_SOURCE_POINTER_INVALID");
    }

    const content = await readObject(source.contentRef);
    if (!content) throw new Error("BOOK_MEMORY_SOURCE_CONTENT_UNAVAILABLE");
    const bytes = new Uint8Array(content);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    if (contentHash !== source.contentHash) throw new Error("BOOK_MEMORY_SOURCE_HASH_MISMATCH");
    return { source, content: bytes };
  }

  async delete(scope: MemoryScope, logicalPath: string): Promise<MemorySource> {
    return this.transaction((db) => this.deleteInTransaction(db, scope, logicalPath));
  }

  /** Caller owns BEGIN/COMMIT; this records only the source tombstone, never object deletion. */
  async deleteInTransaction(db: PoolClient, scope: MemoryScope, logicalPath: string, options: { deferIndex?: boolean } = {}): Promise<MemorySource> {
    const bookScope = this.bookScope(scope);
    const sourceRef = bookMemorySourceRefForPath(logicalPath);
    await this.assertBookLive(db, bookScope);
    return this.memory.recordSourceInTransaction(db, bookScope, {
      commandKey: randomUUID(),
      sourceRef,
      contentHash: null,
      contentRef: null,
      audit: { actorId: "book-source-adapter", reason: "delete source", policyVersion: "book-source-v1" },
    }, options);
  }

  list(scope: MemoryScope): Promise<ReadonlyArray<MemorySource>> {
    return this.memory.listSources(scope);
  }
}
