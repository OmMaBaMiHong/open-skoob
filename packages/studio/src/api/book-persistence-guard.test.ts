/**
 * 不许绕过落库。
 *
 * StateManager 有两组方法，长得很像但语义完全不同：
 *   saveBookConfig(bookId, cfg)      先落库，再物化本地   ← 该用这个
 *   saveBookConfigAt(bookDir, cfg)   **只**物化本地副本
 *
 * 实测踩过：建书骨架与运行期状态回写都调了 `...At`，于是书建出来了、
 * 本地有 book.json、**PG 里一条都没有** —— 作品库空的，换台机器什么都没有。
 * 冒烟测试才发现。这条用例把它钉死在编译期之外的第二道关上。
 *
 * runner.ts 里那几处是例外：它们写的是 staging 临时目录（建书中途的暂存区，
 * 之后整体提升为正式书），本来就不该落库。
 */
import { describe, expect, it } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

const API_DIR = new URL(".", import.meta.url).pathname;

async function studioSources(): Promise<ReadonlyArray<{ file: string; text: string }>> {
  const names = (await readdir(API_DIR)).filter(
    (n) => n.endsWith(".ts") && !n.endsWith(".test.ts"),
  );
  return Promise.all(names.map(async (file) => ({
    file, text: await readFile(join(API_DIR, file), "utf-8"),
  })));
}

describe("书的写入必须落库", () => {
  it("studio 里不许调 saveBookConfigAt —— 它只写本地", async () => {
    const offenders = (await studioSources())
      .filter((s) => /\bsaveBookConfigAt\s*\(/u.test(s.text))
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it("studio 里不许调 saveChapterIndexAt —— 同理", async () => {
    const offenders = (await studioSources())
      .filter((s) => /\bsaveChapterIndexAt\s*\(/u.test(s.text))
      .map((s) => s.file);
    expect(offenders).toEqual([]);
  });

  it("启动时必须接上持久化 —— 少了这一行书只活在进程内存里", async () => {
    const server = (await studioSources()).find((s) => s.file === "server.ts");
    expect(server?.text).toContain("setBookPersistence(createBookPersistence())");
  });

  /*
   * graphId 用书 id，是确定的。以前它只在「建根节点成功」那一支里落盘，
   * 于是「节点已存在」（重名的书、跑到一半重来）既跳过建节点、也跳过落盘，
   * 书就永远没有 tianyanGraphId —— 之后每一步仿真都报
   * 「cannot recover simulation base」，整本书卡死。《记忆猎手》就是这么废的，
   * 冒烟测试又撞了一次。
   */
  it("graphId 在建图**之前**就落盘 —— 节点已存在也不能漏", async () => {
    const server = (await studioSources()).find((s) => s.file === "server.ts");
    const text = server?.text ?? "";
    const persistIndex = text.indexOf('persistBookField(orchestratedBookId, { tianyanGraphId: orchestratedBookId })');
    const createIndex = text.indexOf("graphBuilder.createGraph(`novel-${orchestratedBookId}`");
    expect(persistIndex).toBeGreaterThan(0);
    expect(createIndex).toBeGreaterThan(0);
    expect(persistIndex).toBeLessThan(createIndex);
  });
});
