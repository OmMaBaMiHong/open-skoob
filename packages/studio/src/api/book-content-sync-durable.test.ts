import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getBookPersistence, setBookPersistence } from "@skoob/core";
import { requirePool } from "@skoob/core/db";
import { BookContentProjectionStore } from "@skoob/core/db";
import { chapterChunksMatchBody, startBookContentSync, type BookContentSync } from "./book-content-sync.js";

let id: string;
const stops: BookContentSync[] = [];
let files: Map<string, string>;
let journal: BookContentProjectionStore;
beforeEach(async () => {
  const db = requirePool();
  expect((await db.query("SELECT current_schema() AS name")).rows[0].name).toBe("skoob_test");
  id = `sync-${randomUUID()}`;
  await db.query("INSERT INTO book(slug,title,config,owner_user_id) VALUES($1,'sync fixture','{}','sync-owner')", [id]);
  files = new Map();
  setBookPersistence({
    async listFiles() { return [...files.keys()]; },
    async readFile(_book: string, path: string) { return files.get(path) ?? null; },
    async putFile(_book: string, path: string, text: string) { files.set(path, text); },
    async deleteFile(_book: string, path: string) { files.delete(path); },
  } as never);
  journal = new BookContentProjectionStore(db, 0);
  vi.spyOn(journal, "listBooks").mockResolvedValue([id]);
});
afterEach(async () => {
  for (const sync of stops.splice(0)) sync.stop();
  await requirePool().query("DELETE FROM book_content_projections WHERE book_id=$1", [id]);
  await requirePool().query("DELETE FROM agent_memory_sources WHERE scope->>'domainId'=$1", [id]);
  await requirePool().query("DELETE FROM book WHERE slug=$1", [id]);
  await requirePool().query("DELETE FROM book_deletion WHERE slug=$1", [id]);
});
function start(extra: Partial<Parameters<typeof startBookContentSync>[0]> = {}) {
  const deps = {
    journal, reconcileMs: 3600_000, debounceMs: 3600_000, replacesChapterChunks: true,
    graphIdOf: vi.fn(async () => "graph"), chapterTitleOf: vi.fn(async () => "title"),
    setChapter: vi.fn(async () => undefined), clearChapterSource: vi.fn(async () => undefined),
    writeRoleProfile: vi.fn(async () => undefined), deleteChapterChunks: vi.fn(async () => undefined),
    ingestChapter: vi.fn(async () => undefined), runAsBookOwner: vi.fn(async (_book: string, run: () => Promise<unknown>) => run()),
    ...extra,
  };
  const sync = startBookContentSync(deps as Parameters<typeof startBookContentSync>[0]); stops.push(sync);
  return { sync, deps };
}

it("does not recreate graph or RAG indexes for a deleted or deleting work", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nsource body");
  await requirePool().query("INSERT INTO book_deletion(slug) VALUES($1)", [id]);
  const { sync, deps } = start();
  expect(await sync.resyncBook(id)).toEqual({ chapters: 0, roles: 0, failed: 0 });
  expect(deps.setChapter).not.toHaveBeenCalled();
  expect(deps.ingestChapter).not.toHaveBeenCalled();
  expect(await journal.list(id)).toEqual([]);
});

it("opening a cloud cache does not rebuild indexes or call models before execution admission", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nsource body");
  await requirePool().query("UPDATE book SET execution_transfer=$2 WHERE slug=$1", [id,
    JSON.stringify({ direction: "incoming", status: "ready", expiresAt: 0 })]);
  const { sync, deps } = start();
  await sync.reconcile();
  await sync.resyncBook(id);
  expect(deps.setChapter).not.toHaveBeenCalled();
  expect(deps.ingestChapter).not.toHaveBeenCalled();
  expect(await journal.list(id)).toEqual([]);
  await requirePool().query("UPDATE book SET execution_transfer=execution_transfer || jsonb_build_object('expiresAt',$2::bigint) WHERE slug=$1", [id, Date.now() + 60_000]);
  await sync.reconcile();
  expect(deps.ingestChapter).toHaveBeenCalledOnce();
});

it("discovers missed notifications and records success under the book owner", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nsource body");
  files.set("story/roles/主要角色/角色.md", "role profile");
  const { sync, deps } = start();
  await sync.reconcile();
  expect(deps.ingestChapter).toHaveBeenCalledOnce();
  expect(deps.writeRoleProfile).toHaveBeenCalledOnce();
  expect(deps.runAsBookOwner).toHaveBeenCalledWith(id, expect.any(Function));
  expect((await sync.status(id)).map(row => row.status)).toEqual(["succeeded", "succeeded"]);
  expect((await sync.status(id))[0]).toMatchObject({ successVersion: expect.any(String), succeededAt: expect.any(String), bodySha: expect.any(String) });
  await sync.reconcile();
  expect(deps.ingestChapter).toHaveBeenCalledOnce();
  expect(deps.writeRoleProfile).toHaveBeenCalledOnce();
});

it("returns from save before indexing and recovers after restart in the debounce window", async () => {
  const first = start();
  await getBookPersistence().putFile(id, "chapters/0001_a.md", "# chapter\n\nsource body");
  expect(first.deps.ingestChapter).not.toHaveBeenCalled();
  first.sync.stop();
  const second = start();
  await second.sync.reconcile();
  expect(second.deps.ingestChapter).toHaveBeenCalledOnce();
  second.sync.stop();
  const third = start();
  await third.sync.reconcile();
  expect(third.deps.ingestChapter).not.toHaveBeenCalled();
  files.set("chapters/0001_a.md", "# renamed heading\n\nsource body");
  await third.sync.reconcile();
  expect(third.deps.setChapter).toHaveBeenCalledOnce();
  expect(third.deps.ingestChapter).not.toHaveBeenCalled();
});

it("retries first ingest failure without deleting the last usable chunks", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nnew body");
  const ingestChapter = vi.fn().mockRejectedValueOnce(new Error("embedding unavailable")).mockResolvedValue(undefined);
  const { sync, deps } = start({ ingestChapter });
  await sync.reconcile();
  expect(deps.deleteChapterChunks).not.toHaveBeenCalled();
  expect((await sync.status(id))[0]).toMatchObject({ status: "failed", successVersion: null, lastError: "embedding unavailable", failedAt: expect.any(String) });
  await sync.reconcile();
  expect(ingestChapter).toHaveBeenCalledTimes(2);
  expect((await sync.status(id))[0]).toMatchObject({ status: "succeeded", lastError: null, attempts: 2 });
  await sync.reconcile();
  expect(ingestChapter).toHaveBeenCalledTimes(2);
});

it("retains last success version after a newer source fails", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nold body");
  const ingestChapter = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("new body failed"));
  const { sync } = start({ ingestChapter });
  await sync.reconcile();
  const prior = (await sync.status(id))[0]!;
  files.set("chapters/0001_a.md", "# chapter\n\nchanged body");
  await sync.reconcile();
  expect((await sync.status(id))[0]).toMatchObject({ status: "failed", successVersion: prior.successVersion, bodySha: prior.bodySha, succeededAt: prior.succeededAt, lastError: "new body failed" });
});

it("retries a failed role projection and does not repeat a completed profile", async () => {
  files.set("story/roles/次要角色/角色.md", "profile");
  const writeRoleProfile = vi.fn().mockRejectedValueOnce(new Error("graph unavailable")).mockResolvedValue(undefined);
  const { sync } = start({ writeRoleProfile });
  await sync.reconcile();
  expect((await sync.status(id))[0]).toMatchObject({ status: "failed", lastError: "graph unavailable" });
  await sync.reconcile();
  await sync.reconcile();
  expect(writeRoleProfile).toHaveBeenCalledTimes(2);
  expect((await sync.status(id))[0]?.status).toBe("succeeded");
});

it("manual resync still repairs an externally removed RAG projection", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nbody");
  const chunksUpToDate = vi.fn(async () => false);
  const { sync, deps } = start({ chunksUpToDate });
  await sync.reconcile();
  await sync.resyncBook(id);
  expect(deps.ingestChapter).toHaveBeenCalledTimes(2);
  chunksUpToDate.mockResolvedValue(true);
  await sync.resyncBook(id);
  expect(deps.ingestChapter).toHaveBeenCalledTimes(2);
});

it("uses committed source tombstones to repair deletions missed before any projection journal row", async () => {
  await requirePool().query(`INSERT INTO agent_memory_sources(slug,owner_id,scope_key,source_ref,scope)
    VALUES($1,'sync-owner',$2,'book-file:chapters/0001_deleted.md',$3)`, [randomUUID(),id,JSON.stringify({ domain: "book", domainId: id, branchKey: "main" })]);
  const { sync, deps } = start();
  await sync.reconcile();
  expect(deps.deleteChapterChunks).toHaveBeenCalledWith(id, 1);
  expect(deps.clearChapterSource).toHaveBeenCalledWith("graph", 1);
  expect((await sync.status(id))[0]?.status).toBe("succeeded");
});

it("serializes competing workers and stops scheduling further reconciliation", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nbody");
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = start({ ingestChapter: vi.fn(async () => { started(); await gate; }) });
  const second = start();
  const running = first.sync.reconcile();
  await entered;
  await second.sync.reconcile();
  expect(second.deps.ingestChapter).not.toHaveBeenCalled();
  release(); await running;
  await second.sync.reconcile();
  expect(second.deps.ingestChapter).not.toHaveBeenCalled();
  second.sync.stop();
  files.set("chapters/0002_b.md", "# second\n\nbody");
  await second.sync.reconcile();
  expect(second.deps.ingestChapter).not.toHaveBeenCalled();
});

it("does not reserve the only business pool connection while indexing", async () => {
  const primary = requirePool();
  const PoolClass = primary.constructor as new (options: typeof primary.options) => typeof primary;
  const single = new PoolClass({ ...primary.options, max: 1 });
  journal = new BookContentProjectionStore(single, 0);
  vi.spyOn(journal, "listBooks").mockResolvedValue([id]);
  files.set("chapters/0001_a.md", "# chapter\n\nbody");
  const { sync } = start({ ingestChapter: vi.fn(async () => { await single.query("SELECT 1"); }) });
  try {
    await sync.reconcile();
    expect((await sync.status(id))[0]?.status).toBe("succeeded");
  } finally { sync.stop(); await single.end(); }
});


it("restores the old body after chunk deletion succeeded but graph cleanup failed", async () => {
  const path = "chapters/0001_a.md";
  files.set(path, "# chapter\n\nold body");
  let indexed = false;
  const ingestChapter = vi.fn(async () => { indexed = true; });
  const { sync } = start({
    ingestChapter,
    chunksUpToDate: async () => indexed,
    deleteChapterChunks: async () => { indexed = false; },
    clearChapterSource: async () => { throw new Error("graph cleanup failed"); },
  });
  await sync.reconcile();
  files.delete(path);
  await sync.reconcile();
  expect(indexed).toBe(false);
  expect((await sync.status(id))[0]?.status).toBe("failed");
  files.set(path, "# chapter\n\nold body");
  await sync.reconcile();
  expect(indexed).toBe(true);
  expect(ingestChapter).toHaveBeenCalledTimes(2);
  expect((await sync.status(id))[0]?.status).toBe("succeeded");
});

it.each(["failed", "running"])("repairs committed chunks after a %s linking attempt across restart without embedding again", async (status) => {
  files.set("chapters/0001_a.md", "# chapter\n\nbody");
  let indexed = false;
  const ingestChapter = vi.fn(async () => { indexed = true; throw new Error("link unavailable"); });
  const first = start({ ingestChapter, chunksUpToDate: async () => indexed });
  await first.sync.reconcile();
  expect((await first.sync.status(id))[0]?.status).toBe("failed");
  if (status === "running") await requirePool().query("UPDATE book_content_projections SET status='running' WHERE book_id=$1", [id]);
  first.sync.stop();
  const repairChapterChunks = vi.fn(async () => undefined);
  const next = start({ ingestChapter, chunksUpToDate: async () => indexed, repairChapterChunks });
  await next.sync.reconcile();
  expect(ingestChapter).toHaveBeenCalledOnce();
  expect(repairChapterChunks).toHaveBeenCalledWith(id, { number: 1, title: "title", graphId: "graph" });
  expect((await next.sync.status(id))[0]?.status).toBe("succeeded");
  await next.sync.reconcile();
  expect(repairChapterChunks).toHaveBeenCalledOnce();
});

it("updates the verified chunk title and graph ownership without embedding unchanged text", async () => {
  files.set("chapters/0001_a.md", "# chapter\n\nbody");
  let indexed = false;
  const ingestChapter = vi.fn(async () => { indexed = true; });
  const title = vi.fn(async () => "first title");
  const graph = vi.fn(async () => "first graph");
  const repairChapterChunks = vi.fn(async () => undefined);
  const { sync } = start({ ingestChapter, chapterTitleOf: title, graphIdOf: graph,
    chunksUpToDate: async () => indexed, repairChapterChunks });
  await sync.reconcile();
  title.mockResolvedValue("renamed title");
  await sync.reconcile();
  expect(repairChapterChunks).toHaveBeenLastCalledWith(id, { number: 1, title: "renamed title", graphId: "first graph" });
  graph.mockResolvedValue("new graph");
  await sync.reconcile();
  expect(repairChapterChunks).toHaveBeenLastCalledWith(id, { number: 1, title: "renamed title", graphId: "new graph" });
  expect(ingestChapter).toHaveBeenCalledOnce();
  expect((await sync.status(id))[0]?.status).toBe("succeeded");
});


it.each(["exact", "legacy"])("reindexes appended paragraphs against %s prior chunks using the production matcher", async (priorKind) => {
  const path = "chapters/0001_a.md";
  const oldBody = "existing paragraph";
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  let indexed = { texts: [oldBody], sha: priorKind === "exact" ? hash(oldBody) : "ch1" };
  files.set(path, `# chapter\n\n${oldBody}`);
  const ingestChapter = vi.fn(async (_book: string, chapter: { content: string }) => {
    indexed = { texts: [chapter.content], sha: hash(chapter.content) };
  });
  const { sync } = start({ ingestChapter,
    chunksUpToDate: async (_book, _chapter, _raw, sha) => chapterChunksMatchBody(indexed, sha) });
  await sync.reconcile();
  expect(ingestChapter).toHaveBeenCalledTimes(priorKind === "exact" ? 0 : 1);
  const newBody = `${oldBody}\n\nnew paragraph that must be searchable`;
  files.set(path, `# chapter\n\n${newBody}`);
  await sync.reconcile();
  expect(indexed).toEqual({ texts: [newBody], sha: hash(newBody) });
  expect(ingestChapter).toHaveBeenCalledTimes(priorKind === "exact" ? 1 : 2);
  expect((await sync.status(id))[0]).toMatchObject({ status: "succeeded", bodySha: hash(newBody) });
  await sync.reconcile();
  expect(ingestChapter).toHaveBeenCalledTimes(priorKind === "exact" ? 1 : 2);
});
