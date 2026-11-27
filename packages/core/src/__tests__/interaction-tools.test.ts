import { mkdtemp, mkdir, readFile, rm, writeFile } from "../state/book-fs.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createLogger, type LogSink } from "../index.js";
import {
  buildChapterFileLookup,
  createInteractionToolsFromDeps,
} from "../interaction/project-tools.js";
import { bookFs } from "../state/book-fs.js";

let projectRoot: string;

function noopBookLock() {
  return vi.fn(async () => async () => undefined);
}

describe("interaction tools", () => {
  beforeAll(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "core-interaction-tools-"));
    await bookFs.mkdir(join(projectRoot, "books", "harbor", "story"), { recursive: true });
  });

  it("takes the book lock before deterministic text edit transactions", async () => {
    const root = await mkdtemp(join(tmpdir(), "core-interaction-lock-"));
    try {
      await bookFs.mkdir(join(root, "books", "harbor", "story"), { recursive: true });
      await bookFs.mkdir(join(root, "books", "harbor", "chapters"), { recursive: true });
      await bookFs.writeFile(join(root, "books", "harbor", "story", "story_bible.md"), "Alpha leads.\n", "utf-8");
      await bookFs.writeFile(join(root, "books", "harbor", "chapters", "0001_Start.md"), "# Start\n\nAlpha meets Gamma.\n", "utf-8");
      await bookFs.writeFile(join(root, "books", "harbor", "chapters", "index.json"), JSON.stringify([{
        number: 1,
        title: "Start",
        status: "audit-failed",
        wordCount: 20,
        createdAt: "2026-04-10T00:00:00.000Z",
        updatedAt: "2026-04-10T00:00:00.000Z",
        auditIssues: [],
        lengthWarnings: [],
      }]), "utf-8");

      let releases = 0;
      const acquireBookLock = vi.fn(async () => async () => {
        releases += 1;
      });
      const pipeline = {
      };
      const state = {
        ensureControlDocuments: vi.fn(async () => {}),
        bookDir: vi.fn((bookId: string) => join(root, "books", bookId)),
        loadBookConfig: vi.fn(),
        loadChapterIndex: vi.fn(async () => JSON.parse(await bookFs.readFile(join(root, "books", "harbor", "chapters", "index.json"), "utf-8"))),
        saveChapterIndex: vi.fn(async (_bookId: string, index) => {
          await bookFs.writeFile(join(root, "books", "harbor", "chapters", "index.json"), JSON.stringify(index, null, 2), "utf-8");
        }),
        listBooks: vi.fn(async () => ["harbor"]),
        acquireBookLock,
      };
      const tools = createInteractionToolsFromDeps(pipeline as never, state as never);

      await tools.renameEntity("harbor", "Alpha", "Beta");
      await tools.patchChapterText("harbor", 1, "Gamma", "Delta");

      expect(acquireBookLock).toHaveBeenNthCalledWith(1, "harbor");
      expect(acquireBookLock).toHaveBeenNthCalledWith(2, "harbor");
      expect(releases).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("writes current_focus and author_intent into canonical story paths", async () => {
    const tools = createInteractionToolsFromDeps(
      {
        writeNextChapter: vi.fn(async () => ({
          chapterNumber: 1,
          title: "Draft",
          wordCount: 1000,
          revised: false,
          status: "ready-for-review" as const,
          auditResult: { passed: true, issues: [], summary: "ok" },
        })),
        reviseDraft: vi.fn(async () => ({
          chapterNumber: 3,
          wordCount: 1200,
          fixedIssues: [],
          applied: true,
          status: "ready-for-review" as const,
        })),
      },
      {
        ensureControlDocuments: vi.fn(async () => {}),
        bookDir: vi.fn((bookId: string) => join(projectRoot, "books", bookId)),
        loadBookConfig: vi.fn(async () => ({
          id: "harbor",
          title: "Harbor",
          platform: "other" as const,
          genre: "other",
          status: "outlining" as const,
          targetChapters: 200,
          chapterWordCount: 3000,
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:00:00.000Z",
        })),
        loadChapterIndex: vi.fn(async () => []),
        saveChapterIndex: vi.fn(async () => undefined),
        listBooks: vi.fn(async () => ["harbor"]),
        acquireBookLock: noopBookLock(),
      },
    );

    await tools.updateCurrentFocus("harbor", "# Current Focus\n\nBring focus back.\n");
    await tools.updateAuthorIntent("harbor", "# Author Intent\n\nWrite a harbor mystery.\n");

    await expect(bookFs.readFile(join(projectRoot, "books", "harbor", "story", "current_focus.md"), "utf-8"))
      .resolves.toContain("Bring focus back");
    await expect(bookFs.readFile(join(projectRoot, "books", "harbor", "story", "author_intent.md"), "utf-8"))
      .resolves.toContain("harbor mystery");
  });

  it("rejects truth-file writes outside the canonical truth-file allowlist", async () => {
    const tools = createInteractionToolsFromDeps(
      {
        writeNextChapter: vi.fn(async () => ({
          chapterNumber: 1,
          title: "Draft",
          wordCount: 1000,
          revised: false,
          status: "ready-for-review" as const,
          auditResult: { passed: true, issues: [], summary: "ok" },
        })),
        reviseDraft: vi.fn(async () => ({
          chapterNumber: 3,
          wordCount: 1200,
          fixedIssues: [],
          applied: true,
          status: "ready-for-review" as const,
        })),
      },
      {
        ensureControlDocuments: vi.fn(async () => {}),
        bookDir: vi.fn((bookId: string) => join(projectRoot, "books", bookId)),
        loadBookConfig: vi.fn(async () => ({
          id: "harbor",
          title: "Harbor",
          platform: "other" as const,
          genre: "other",
          status: "outlining" as const,
          targetChapters: 200,
          chapterWordCount: 3000,
          createdAt: "2026-04-10T00:00:00.000Z",
          updatedAt: "2026-04-10T00:00:00.000Z",
        })),
        loadChapterIndex: vi.fn(async () => []),
        saveChapterIndex: vi.fn(async () => undefined),
        listBooks: vi.fn(async () => ["harbor"]),
        acquireBookLock: noopBookLock(),
      },
    );

    await expect(tools.writeTruthFile("harbor", "runtime/agent_notes.md", "notes"))
      .rejects.toThrow("Invalid truth file name");
  });

  it("builds a reusable chapter lookup from a single directory listing", () => {
    const lookup = buildChapterFileLookup([
      "0001_First.md",
      "0002_Second.md",
      "notes.txt",
      "0002_Second.backup",
    ]);

    expect(lookup.get(1)).toBe("0001_First.md");
    expect(lookup.get(2)).toBe("0002_Second.md");
    expect(lookup.size).toBe(2);
  });
});
