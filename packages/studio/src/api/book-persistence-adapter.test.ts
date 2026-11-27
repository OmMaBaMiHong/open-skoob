import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AgentMemoryStore,
  __setS3ForTest,
  bookMemoryContentPathForHash,
  requirePool,
  saveBook,
  readBookFile, readBookFileSnapshot, readBookFileBytes, putBookFile, listBookFiles, contentDigest, listChapters,
} from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createBookPersistence } from "./book-persistence-adapter.js";
import { setBookPersistence } from "@skoob/core";
import { createBookFs } from "../../../core/src/state/book-fs.js";
import { runAsUser } from "./auth-context.js";
import { BookEvidenceReader } from "./general-agent/book-evidence-reader.js";
import { readLegacyContinuation } from "./legacy-book-continuation.js";

let objects: ReturnType<typeof fakeS3>;
beforeEach(() => {
  objects = fakeS3();
  __setS3ForTest(objects as never);
});
afterEach(() => { __setS3ForTest(null); });

async function ownedBook(ownerId = randomUUID()): Promise<{ id: string; ownerId: string }> {
  const id = `book-memory-${randomUUID()}`;
  await saveBook({ id, title: "来源清单测试" }, ownerId);
  return { id, ownerId };
}

describe("createBookPersistence memory source adapter", () => {
  it("keeps source-backed chapters readable through the actual OMP book tools", async () => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    const path = "chapters/0001_first.md";
    await adapter.saveChapters(book.id, [{
      meta: { number: 1, title: "第一章", status: "draft", wordCount: 3, fileName: "0001_first.md" } as never,
      objectPath: path, contentSha256: "",
    }]);
    await adapter.putFile(book.id, path, "原工具可读正文");
    const reader = await BookEvidenceReader.create(book.ownerId, { bookId: book.id, chapter: 1 });
    await expect(reader.invoke("skoob_read_chapter", { chapter: 1 })).resolves.toMatchObject({
      text: "原工具可读正文", source: path, sha256: contentDigest("原工具可读正文"),
    });
  });

  it("restores existing chapters from PG sources through the original continuation flow", async () => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    await adapter.putFile(book.id, "story/author_intent.md", "已有创作意图");
    await adapter.putFile(book.id, "story/outline/story_frame.md", "已有世界观");
    await adapter.putFile(book.id, "story/outline/volume_map.md", "已有全书大纲");
    await adapter.putFile(book.id, "chapters/0001_first.md", "必须保留的已写正文");
    await adapter.saveChapters(book.id, [{
      meta: { number: 1, title: "第一章", status: "ready-for-review", wordCount: 3, fileName: "0001_first.md" } as never,
      objectPath: "", contentSha256: "",
    }]);
    const continuation = await readLegacyContinuation(book.id, randomUUID(), adapter);
    expect(continuation.restoredSteps).toContainEqual({
      id: "chapter_write-1", output: { content: "必须保留的已写正文", title: "第一章", wordCount: 3 },
      sourceFiles: ["chapters/0001_first.md"], requiresReview: true,
    });
  });

  it("promotes an actual staging book through bookFs.rename and continues source-backed writing", async () => {
    const ownerId=randomUUID(); const target=`promoted-${randomUUID()}`;const staging=`.tmp-creation-foundation-${randomUUID()}`;
    const adapter=createBookPersistence({memorySources:true});setBookPersistence(adapter);
    await runAsUser(ownerId,async()=>{
      await adapter.saveBook({id:staging,title:'暂存创建'} as never);
      await adapter.putFile(staging,'story/outline/story_frame.md','已确认世界观');
      await createBookFs().rename(`/virtual/books/${staging}`,`/virtual/books/${target}`);
      expect((await adapter.loadBook(target))?.id).toBe(target);
      await expect(adapter.readFile(target,'story/outline/story_frame.md')).resolves.toBe('已确认世界观');
      await adapter.putFile(target,'story/outline/story_frame.md','下一步修订');
      const snapshot=await adapter.readFileSnapshot!(target,'story/outline/story_frame.md');
      expect(snapshot).toMatchObject({content:'下一步修订',revisionId:expect.any(String),contentSha256:contentDigest('下一步修订')});
      await expect(adapter.loadBook(staging)).resolves.toBeNull();
    });
  });

  it("rolls back the source head and outbox when the matching chapter pointer cannot be updated", async () => {
    const book=await ownedBook();const adapter=createBookPersistence({memorySources:true});
    const path='chapters/0001_first.md';const meta={number:1,title:'第一章',fileName:'0001_first.md'} as never;
    await adapter.saveChapters(book.id,[{meta,objectPath:path,contentSha256:''}]);
    await adapter.putFile(book.id,path,'已保存正文');
    const before=await readBookFileSnapshot(book.id,path);
    const suffix=randomUUID().replaceAll('-','');const fn=`fail_chapter_${suffix}`;
    await requirePool().query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.book_id=TG_ARGV[0] THEN RAISE EXCEPTION 'chapter pointer failed'; END IF; RETURN NEW; END $$`);
    await requirePool().query(`CREATE TRIGGER ${fn} BEFORE UPDATE ON book_chapter FOR EACH ROW EXECUTE FUNCTION ${fn}('${book.id}')`);
    try {await expect(adapter.putFile(book.id,path,'未提交正文')).rejects.toThrow('chapter pointer failed');}
    finally {await requirePool().query(`DROP TRIGGER ${fn} ON book_chapter`);await requirePool().query(`DROP FUNCTION ${fn}()`);}
    expect(await readBookFileSnapshot(book.id,path)).toEqual(before);
    expect((await listChapters(book.id))[0]?.contentSha256).toBe(before.contentSha256);
    // A1 起 source_changed 任务由维护通道延迟补偿（deferIndex），保存路径不再同步入队。
    await new AgentMemoryStore(requirePool()).reconcileSourceJobs();
    const jobs=await requirePool().query('SELECT 1 FROM agent_memory_jobs WHERE owner_id=$1',[book.ownerId]);
    expect(jobs.rowCount).toBe(1);
  });

  it("keeps one persisted source authority across adapter restart and legacy core callers", async () => {
    const book = await ownedBook();
    const enabled = createBookPersistence({ memorySources: true });
    const restarted = createBookPersistence();
    const path = "story/world.md";
    await putBookFile(book.id, path, "旧世界观");
    await enabled.putFile(book.id, path, "新版世界观");
    await expect(restarted.readFile(book.id, path)).resolves.toBe("新版世界观");
    await expect(readBookFile(book.id, path)).resolves.toBe("新版世界观");
    await putBookFile(book.id, path, "原入口继续修订");
    await expect(enabled.readFile(book.id, path)).resolves.toBe("原入口继续修订");
    await expect(readBookFileBytes(book.id, path)).resolves.toEqual(new TextEncoder().encode("原入口继续修订"));
    expect((await listBookFiles(book.id)).some(p => p.startsWith(".skoob-memory/"))).toBe(false);
    await restarted.deleteFile(book.id, path);
    await expect(enabled.readFile(book.id, path)).resolves.toBeNull();
  });

  it("preserves staging files and ownerless legacy books without inventing an owner", async () => {
    const adapter = createBookPersistence({ memorySources: true });
    const id = `staging-${randomUUID()}`;
    await adapter.putFile(id, "story/world.md", "转正之前的内容");
    await expect(adapter.readFile(id, "story/world.md")).resolves.toBe("转正之前的内容");
    await saveBook({ id, title: "尚未归属" });
    await adapter.putFile(id, "story/world.md", "历史书继续保存");
    await expect(adapter.readFile(id, "story/world.md")).resolves.toBe("历史书继续保存");
    const row = await requirePool().query("SELECT owner_user_id FROM book WHERE slug=$1", [id]);
    expect(row.rows[0].owner_user_id).toBeNull();
  });

  it("keeps runtime previews out of permanent memory while persisting story sources", async () => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    await adapter.putFile(book.id, "story/world.md", "世界观");
    for (let i=0;i<3;i++) await adapter.putFile(book.id, ".runtime/creation-preview.json", JSON.stringify({i}));
    await adapter.putFileBytes(book.id, "exports/book.epub", new Uint8Array([255,0,10]));
    const refs = await requirePool().query("SELECT source_ref FROM agent_memory_sources WHERE owner_id=$1",[book.ownerId]);
    expect(refs.rows.map(r=>r.source_ref)).toEqual(["book-file:story/world.md"]);
    await expect(adapter.readFile(book.id, ".runtime/creation-preview.json")).resolves.toBe('{"i":2}');
    await expect(adapter.readFileBytes(book.id, "exports/book.epub")).resolves.toEqual(new Uint8Array([255,0,10]));
  });

  it.each([
    "chapters/index.json",
    "story/runtime/chapter-0001.detail-cache.json",
    "story/runtime/theater-groups.json",
    "story/runtime/chapter-0001.plan.md",
    "story/snapshots/1/current_state.md",
    "story/state/characters.json",
    "story/tianyan/ontology.md",
    "story/outline/runtime/detail.json",
  ])("preserves %s in original storage without admitting it as permanent story evidence", async (path) => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    await adapter.putFile(book.id, path, "原业务保存的内容");
    const state = await requirePool().query("SELECT memory_source_version FROM book WHERE slug=$1", [book.id]);
    expect(state.rows[0].memory_source_version).toBe(0);
    await adapter.putFile(book.id, "story/world.md", "正式世界观");
    await adapter.putFile(book.id, path, "原业务继续更新的内容");
    await expect(adapter.readFile(book.id, path)).resolves.toBe("原业务继续更新的内容");
    const sources = await requirePool().query("SELECT source_ref FROM agent_memory_sources WHERE owner_id=$1", [book.ownerId]);
    expect(sources.rows.map(row => row.source_ref)).toEqual(["book-file:story/world.md"]);
    expect(objects.store.has(`books/${book.id}/${path}`)).toBe(true);
    await adapter.deleteFile(book.id, path);
    await expect(adapter.readFile(book.id, path)).resolves.toBeNull();
  });

  it("reads an excluded path from its own object even when a stale pre-policy pointer exists (2026-10-07 写放大治理)", async () => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    await adapter.putFile(book.id, "story/world.md", "正式世界观");
    const path = "story/runtime/chapter-0001.plan.md";
    const content = "历史适配器已追踪的计划";
    const contentHash = contentDigest(content);
    const contentRef = bookMemoryContentPathForHash(contentHash);
    objects.store.set(`books/${book.id}/${contentRef}`, new TextEncoder().encode(content));
    await new AgentMemoryStore(requirePool()).recordSource({
      ownerId: book.ownerId, domain: "book", domainId: book.id, branchKey: "main",
    }, { commandKey: randomUUID(), sourceRef: `book-file:${path}`, contentHash, contentRef });
    const restarted = createBookPersistence();
    // 排除路径（runtime/状态类派生数据）读本体、不理会指针——过期指针影子
    // 曾把整份 run-log 每次追加都复制成无引用哈希对象（200GB 事故源头）。
    await expect(restarted.readFile(book.id, path)).resolves.toBeNull();
    await restarted.putFile(book.id, path, "继续保存的计划");
    await expect(restarted.readFile(book.id, path)).resolves.toBe("继续保存的计划");
    const snapshot = await readBookFileSnapshot(book.id, path);
    expect(snapshot).toMatchObject({ content: "继续保存的计划", revisionId: null });
    await restarted.deleteFile(book.id, path);
    await expect(restarted.readFile(book.id, path)).resolves.toBeNull();
    // 指针墓碑化：listFiles 不再幻影列出排除路径。
    const files = await restarted.listFiles(book.id);
    expect(files).not.toContain(path);
  });

  it("commits chapter source references with the body and keeps later metadata saves from replacing them", async () => {
    const book = await ownedBook();
    const adapter = createBookPersistence({ memorySources: true });
    const meta = {number:1,title:"第一章",status:"draft",wordCount:2,fileName:"0001_first.md"} as never;
    await adapter.saveChapters(book.id, [{meta,objectPath:"chapters/0001_first.md",contentSha256:"old"}]);
    await adapter.putFile(book.id, "chapters/0001_first.md", "新正文");
    let chapter = (await listChapters(book.id))[0]!;
    expect(chapter.contentSha256).toBe(contentDigest("新正文"));
    expect(chapter.objectPath).toBe("chapters/0001_first.md");
    await adapter.saveChapters(book.id, [{meta,objectPath:"chapters/0001_first.md",contentSha256:"old"}]);
    chapter = (await listChapters(book.id))[0]!;
    expect(chapter.contentSha256).toBe(contentDigest("新正文"));
    expect(chapter.objectPath).toBe("chapters/0001_first.md");
    const snapshot=await readBookFileSnapshot(book.id,'chapters/0001_first.md');
    expect(new TextDecoder().decode(objects.store.get(snapshot.objectPath))).toBe(snapshot.content);
  });

  it("keeps the replacement chapter reference when renaming then tombstoning the old path", async () => {
    const book=await ownedBook();const adapter=createBookPersistence({memorySources:true});setBookPersistence(adapter);
    await adapter.saveChapters(book.id,[{meta:{number:1,title:'第一章',fileName:'0001_old.md'} as never,objectPath:'chapters/0001_old.md',contentSha256:''}]);
    await adapter.putFile(book.id,'chapters/0001_old.md','重命名前的正文');
    await createBookFs().rename(`/virtual/books/${book.id}/chapters/0001_old.md`,`/virtual/books/${book.id}/chapters/0001_new.md`);
    await expect(adapter.readFile(book.id,'chapters/0001_old.md')).resolves.toBeNull();
    await expect(adapter.readFile(book.id,'chapters/0001_new.md')).resolves.toBe('重命名前的正文');
    expect((await listChapters(book.id))[0]).toMatchObject({objectPath:'chapters/0001_new.md',contentSha256:contentDigest('重命名前的正文')});
    const saved=await requirePool().query('SELECT source_ref FROM book_chapter WHERE book_id=$1',[book.id]);
    expect(saved.rows[0].source_ref).toBe('book-file:chapters/0001_new.md');
  });

  it("keeps default persistence on the legacy logical object path", async () => {
    const book = await ownedBook();
    const legacy = createBookPersistence();

    await legacy.putFile(book.id, "story/legacy.md", "旧路径正文");

    await expect(legacy.readFile(book.id, "story/legacy.md")).resolves.toBe("旧路径正文");
    await expect(legacy.listFiles(book.id)).resolves.toContain("story/legacy.md");
    expect([...objects.store.keys()]).toContain(`books/${book.id}/story/legacy.md`);
  });

  it("falls back per untracked path, merges legacy files, and hides immutable objects", async () => {
    const book = await ownedBook();
    const legacy = createBookPersistence();
    const current = createBookPersistence({ memorySources: true });
    await legacy.putFile(book.id, "story/legacy.md", "历史内容");

    await current.putFile(book.id, "chapters/0001.md", "第一章：新正文");

    await expect(current.readFile(book.id, "story/legacy.md")).resolves.toBe("历史内容");
    await expect(current.readFile(book.id, "chapters/0001.md")).resolves.toBe("第一章：新正文");
    const listed = await current.listFiles(book.id);
    expect(listed).toEqual(expect.arrayContaining(["story/legacy.md", "chapters/0001.md"]));
    expect(listed.some((path) => path.startsWith(".skoob-memory/"))).toBe(false);
  });

  it("preserves arbitrary binary bytes on the optional byte path", async () => {
    const book = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const bytes = new Uint8Array([0, 255, 1, 128, 13, 10]);

    await current.putFileBytes(book.id, "exports/book.epub", bytes);

    await expect(current.readFileBytes(book.id, "exports/book.epub")).resolves.toEqual(bytes);
  });

  it("retains successive immutable versions and creates no extra source job for same content", async () => {
    const book = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const logicalPath = "story/outline/story_frame.md";

    await current.putFile(book.id, logicalPath, "第一版");
    await current.putFile(book.id, logicalPath, "第二版");
    await current.putFile(book.id, logicalPath, "第二版");

    await expect(current.readFile(book.id, logicalPath)).resolves.toBe("第二版");
    const keys = [...objects.store.keys()].filter((key) => key.startsWith(`books/${book.id}/.skoob-memory/`));
    expect(keys).toHaveLength(2);
    const rows = await requirePool().query(
      "SELECT count(*)::int AS count FROM agent_memory_source_revisions WHERE owner_id=$1 AND source_ref=$2",
      [book.ownerId, `book-file:${logicalPath}`],
    );
    // A1 起任务由 reconcileSourceJobs 补偿生成，只对当前 head 建一条；
    // 重复写同一内容不产生新修订也不追加任务。
    await new AgentMemoryStore(requirePool()).reconcileSourceJobs();
    const jobs = await requirePool().query(
      "SELECT count(*)::int AS count FROM agent_memory_jobs WHERE owner_id=$1 AND target_key=$2 AND kind='source_changed'",
      [book.ownerId, `book-file:${logicalPath}`],
    );
    expect(rows.rows[0].count).toBe(2);
    expect(jobs.rows[0].count).toBe(1);
  });

  it("keeps the current visible content when the PG pointer/outbox transaction fails", async () => {
    const book = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const logicalPath = "story/outline.md";
    await current.putFile(book.id, logicalPath, "当前可见版本");

    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `book_memory_fail_${suffix}`;
    const triggerName = `book_memory_fail_trigger_${suffix}`;
    await requirePool().query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.owner_id = TG_ARGV[0] THEN RAISE EXCEPTION 'injected book memory outbox failure'; END IF;
        RETURN NEW;
      END $$`);
    try {
      // A1 起任务入队已延迟，事务失败注入改到仍同步写入的修订表上，
      // 验证的是同一件事：记忆源事务失败时可见内容保持原样。
      await requirePool().query(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON agent_memory_source_revisions
        FOR EACH ROW EXECUTE FUNCTION ${functionName}('${book.ownerId}')`);
      await expect(current.putFile(book.id, logicalPath, "未提交版本")).rejects.toThrow("injected book memory outbox failure");
    } finally {
      await requirePool().query(`DROP TRIGGER IF EXISTS ${triggerName} ON agent_memory_source_revisions`);
      await requirePool().query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }

    await expect(current.readFile(book.id, logicalPath)).resolves.toBe("当前可见版本");
  });

  it("keeps tombstones from resurrecting deleted legacy files", async () => {
    const book = await ownedBook();
    const legacy = createBookPersistence();
    const current = createBookPersistence({ memorySources: true });
    const logicalPath = "story/old-outline.md";
    await legacy.putFile(book.id, logicalPath, "旧版遗留正文");

    await current.deleteFile(book.id, logicalPath);
    // Simulate an old replica or restore writing the stale legacy key back later.
    objects.store.set(`books/${book.id}/${logicalPath}`, new TextEncoder().encode("过期副本复现"));

    await expect(current.readFile(book.id, logicalPath)).resolves.toBeNull();
    await expect(current.listFiles(book.id)).resolves.not.toContain(logicalPath);
    expect(await readBookFileSnapshot(book.id, logicalPath)).toMatchObject({content:null,revisionId:expect.any(String)});
  });

  it("isolates files by the persisted owner and blocks direct access to reserved objects", async () => {
    const first = await ownedBook();
    const second = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const logicalPath = "story/private.md";
    await current.putFile(first.id, logicalPath, "只属于第一本书");

    await expect(current.readFile(second.id, logicalPath)).resolves.toBeNull();
    const listed = await current.listFiles(first.id);
    const internal = [...objects.store.keys()].find((key) => key.startsWith(`books/${first.id}/.skoob-memory/`))!
      .slice(`books/${first.id}/`.length);
    expect(listed).toContain(logicalPath);
    expect(listed).not.toContain(internal);
    await expect(current.readFile(first.id, internal)).rejects.toThrow("BOOK_MEMORY_INTERNAL_PATH");
    await expect(current.putFileBytes(first.id, internal, new Uint8Array([1, 2, 3])))
      .rejects.toThrow("BOOK_MEMORY_INTERNAL_PATH");
    await expect(current.deleteFile(first.id, internal)).rejects.toThrow("BOOK_MEMORY_INTERNAL_PATH");
  });

  it("purges every source branch in the same transaction as book deletion", async () => {
    const book = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const memory = new AgentMemoryStore(requirePool());
    await current.putFile(book.id, "story/main.md", "主线来源");
    const branchScope = {
      ownerId: book.ownerId,
      domain: "book" as const,
      domainId: book.id,
      branchKey: "alternate-ending",
    };
    const hash = "a".repeat(64);
    await memory.recordSource(branchScope, {
      commandKey: randomUUID(),
      sourceRef: "book-file:story/alternate.md",
      contentHash: hash,
      contentRef: bookMemoryContentPathForHash(hash),
    });

    await current.deleteBook(book.id);

    await expect(memory.listScopes(book.ownerId, { domain: "book", domainId: book.id })).resolves.toEqual([]);
  });

  it("purges tracked memory after disabling the adapter so a recreated book cannot revive it", async () => {
    const book = await ownedBook();
    const current = createBookPersistence({ memorySources: true });
    const legacy = createBookPersistence();
    const memory = new AgentMemoryStore(requirePool());
    const scope = { ownerId: book.ownerId, domain: "book" as const, domainId: book.id, branchKey: "main" };
    await current.putFile(book.id, "story/deleted.md", "应随作品删除的内容");
    // A1 起索引 scope 由补偿通道创建，先跑一遍对账再取 collection_key。
    await memory.reconcileSourceJobs();
    const source = (await memory.listSources(scope))[0]!;
    const candidate = await memory.propose(scope, {
      commandKey: randomUUID(), logicalKey: "deleted-summary", kind: "summary", content: "旧摘要",
      expectedRevision: null,
      audit: { actorId: "test", reason: "derive fixture", policyVersion: "test-v1" },
      evidence: [{ type: "source", sourceRef: source.sourceRef, revisionId: source.revisionId, contentHash: source.contentHash! }],
    });
    await memory.accept(scope, {
      commandKey: randomUUID(), revisionId: candidate.revisionId,
      audit: { actorId: "test", reason: "accept fixture", policyVersion: "test-v1" },
    });
    const { collection_key: collectionKey } = (await requirePool().query(
      "SELECT collection_key FROM agent_memory_index_scopes WHERE owner_id=$1", [book.ownerId],
    )).rows[0];

    await legacy.deleteBook(book.id);
    await saveBook({ id: book.id, title: "同ID重新创建" }, book.ownerId);

    await expect(memory.listScopes(book.ownerId, { domain: "book", domainId: book.id })).resolves.toEqual([]);
    await expect(memory.readSource(scope, source.sourceRef)).resolves.toBeNull();
    expect((await memory.snapshot(scope, ["deleted-summary"])).memories).toEqual([]);
    for (const table of ["agent_memory_events", "agent_memory_items", "agent_memory_revisions",
      "agent_memory_sources", "agent_memory_source_revisions", "agent_memory_index_projections", "agent_memory_index_scopes"]) {
      expect((await requirePool().query(`SELECT 1 FROM ${table} WHERE owner_id=$1`, [book.ownerId])).rowCount).toBe(0);
    }
    // Keep only the old generation's cleanup receipt so the worker can remove
    // its external index without deleting a subsequently recreated book's index.
    expect((await requirePool().query(`SELECT kind,target_key,target_revision,scope,collection_key,status
      FROM agent_memory_jobs WHERE owner_id=$1`, [book.ownerId])).rows).toEqual([{
      kind: "scope_purged", target_key: "__scope__", target_revision: collectionKey,
      scope, collection_key: collectionKey, status: "queued",
    }]);
    await current.putFile(book.id, "story/deleted.md", "同ID作品的新内容");
    // A1 起索引 scope 由补偿通道生成，写入后对账一次再断言新一代 collection_key。
    await memory.reconcileSourceJobs();
    expect((await requirePool().query(
      "SELECT collection_key FROM agent_memory_index_scopes WHERE owner_id=$1", [book.ownerId],
    )).rows[0].collection_key).not.toBe(collectionKey);
    expect((await memory.snapshot(scope, ["deleted-summary"])).memories).toEqual([]);
  });
});
