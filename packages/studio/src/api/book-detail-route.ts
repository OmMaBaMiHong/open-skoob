import { basename, join } from "node:path";
import type { Hono } from "hono";
import { chapterFileName, getBookPersistence, readFile, readdir, listBookSessions, type StateManager, type WorkflowSnapshot } from "@skoob/core";
import { readBookWorkbenchAssets, listChapterCatalog, requirePool, workbenchCursor } from "@skoob/core/db";
import { identityOf } from "./auth-context.js";

interface BookDetailDeps {
  root: string;
  state: Pick<StateManager, "bookDir" | "loadBookConfig" | "loadChapterIndex" | "getNextChapterNumber">;
  workflowSnapshot: (loopId: string) => Promise<WorkflowSnapshot>;
  listBookTruthFiles: (bookDir: string) => Promise<unknown[]>;
  loadBookTianyanSummary: (bookDir: string, bookId: string, userId: string | null) => Promise<unknown>;
}

export function registerBookDetailRoute(app: Hono, deps: BookDetailDeps): void {
  app.get("/api/v1/books/:id", async c => {
    const id = c.req.param("id");
    try {
      if (c.req.query("view") === "workbench-assets") {
        const assets = await readBookWorkbenchAssets(id);
        return assets ? c.json(assets) : c.json({ error: `Book "${id}" not found` }, 404);
      }

      const book = await deps.state.loadBookConfig(id);
      const loop = (book as { creationLoop?: { loopId?: string } }).creationLoop;
      const bookDir = deps.state.bookDir(id);
      const [chapters, nextChapter, snapshot, truth, tianyan, sessions] = await Promise.all([
        deps.state.loadChapterIndex(id),
        deps.state.getNextChapterNumber(id),
        loop?.loopId ? deps.workflowSnapshot(loop.loopId).catch(() => null) : null,
        deps.listBookTruthFiles(bookDir).catch(() => []),
        identityOf(c).then(({ userId }) => deps.loadBookTianyanSummary(bookDir, id, userId)).catch(() => null),
        listBookSessions(deps.root, id).catch(() => []),
      ]);
      const detail = snapshot?.steps?.length ? { ...book, creationLoop: { ...loop, snapshot } } : book;
      return c.json({ book: detail, chapters, nextChapter, truth, tianyan, sessions });
    } catch {
      return c.json({ error: `Book "${id}" not found` }, 404);
    }
  });
  app.get("/api/v1/books/:id/chapters", async c => {
    const id = c.req.param("id");
    // A snapshot read after this cursor includes every catalog commit through it.
    const cursor = await workbenchCursor(requirePool(), id);
    return c.json({ chapters: await listChapterCatalog(id), cursor });
  });
  app.get("/api/v1/books/:id/chapters/:num", async c => {
    const id = c.req.param("id");
    const num = parseInt(c.req.param("num"), 10);
    const dir = join(deps.state.bookDir(id), "chapters");
    try {
      const [stored] = await getBookPersistence().listChapters(id, num);
      // A restored legacy manuscript can have files before the index is rebuilt.
      const entry = stored?.meta ?? (await deps.state.loadChapterIndex(id)).find(ch => ch.number === num);
      const prefix = String(num).padStart(4, "0");
      const matchesChapter = (name: string) => basename(name) === name && name.startsWith(prefix) && name.endsWith(".md");
      const savedName = stored?.objectPath.startsWith("chapters/") ? stored.objectPath.slice("chapters/".length) : undefined;
      let filename = [savedName, entry?.fileName, entry && chapterFileName(num, entry.title)].find(name => name && matchesChapter(name));
      let content = filename ? await getBookPersistence().readFile(id, `chapters/${filename}`) : null;
      if (content === null) {
        // Old title-only indices and renamed manuscripts still resolve through the directory.
        filename = (await readdir(dir)).find(matchesChapter);
        if (filename) content = await readFile(join(dir, filename), "utf-8");
      }
      if (content !== null) return c.json({ chapterNumber: num, filename, content, summary: entry?.summary ?? null, hook: entry?.hook ?? null,
        title: entry?.title ?? null, status: entry?.status ?? null, wordCount: entry?.wordCount ?? null, updatedAt: entry?.updatedAt ?? null });
      if (entry) return c.json({ chapterNumber: num, filename: null, content: null, summary: entry.summary ?? null, hook: entry.hook ?? null });
      return c.json({ error: "Chapter not found" }, 404);
    } catch {
      return c.json({ error: "Chapter not found" }, 404);
    }
  });
}
