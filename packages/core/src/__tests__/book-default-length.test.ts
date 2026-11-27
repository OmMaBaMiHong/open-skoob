import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), release: vi.fn() }));
vi.mock("../db/pool.js", () => ({ requirePool: () => ({ connect: async () => db }), queryStrict: vi.fn() }));
vi.mock("../db/book-execution-transfer.js", () => ({ assertBookExecutionWritable: vi.fn() }));
import { saveBook } from "../db/book-store.js";

beforeEach(() => {
  db.query.mockReset().mockImplementation(async (sql: string, values: unknown[] = []) => ({ rows: sql.includes("INSERT INTO book (") ? [{
    slug: values[0], title: values[1], genre: values[2], platform: values[3], status: values[4], language: values[5],
    target_chapters: values[6], chapter_word_count: values[7], creation_mode: values[8], config: JSON.parse(String(values[9])),
    owner_user_id: values[10], created_at: new Date(0), updated_at: new Date(0),
  }] : [], rowCount: 0 }));
});

it("uses the shared chapter target only when no explicit book target exists", async () => {
  expect((await saveBook({ id: "new-book", language: "zh" })).chapterWordCount).toBe(2000);
  expect((await saveBook({ id: "old-book", chapterWordCount: 3000, language: "zh" })).chapterWordCount).toBe(3000);
});
